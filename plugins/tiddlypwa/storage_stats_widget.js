/*\
title: $:/plugins/mblackman/tiddlypwa/storage_stats_widget.js
type: application/javascript
module-type: widget

Storage telemetry and quota management widget for TiddlyPWA.

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	const Widget = require('$:/core/modules/widgets/widget.js').widget;

	const LAZY_ENABLED_TITLE = '$:/config/TiddlyPWA/LazyBlobEnabled';
	const LAZY_THRESHOLD_TITLE = '$:/config/TiddlyPWA/LazyBlobThresholdKB';
	const TRASH_RETENTION_DAYS_TITLE = '$:/config/TiddlyPWA/TrashRetentionDays';
	const STATUS_PERSISTED_TITLE = '$:/status/TiddlyPWAStoragePersisted';
	const STATUS_QUOTA_TITLE = '$:/status/TiddlyPWAStorageQuota';
	const STATUS_TRASH_COUNT_TITLE = '$:/status/TiddlyPWATrashCount';

	const DEFAULT_THRESHOLD_KB = 64;
	const DEFAULT_TRASH_RETENTION_DAYS = 30;
	const DEFAULT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
	const QUOTA_WARNING_PERCENT = 80;
	const TOP_TIDDLER_LIMIT = 10;

	/**
	 * @typedef {Object} StorageQuotaStats
	 * @property {number | null} usage
	 * @property {number | null} quota
	 * @property {number | null} percent
	 * @property {'yes' | 'no' | 'unavail'} persisted
	 * @property {boolean} overWarningThreshold
	 */

	/**
	 * @typedef {Object} StorageCategoryText
	 * @property {number} count
	 * @property {number} bytes
	 */

	/**
	 * @typedef {Object} StorageCategoryBinary
	 * @property {number} count
	 * @property {number} bytes
	 * @property {number} lazyCount
	 * @property {number} hydratedCount
	 */

	/**
	 * @typedef {Object} StorageCategoryTrash
	 * @property {number} count
	 * @property {number} bytes
	 */

	/**
	 * @typedef {Object} BlobCacheStats
	 * @property {number} entries
	 * @property {number} totalBytes
	 * @property {number} maxBytes
	 * @property {number} hits
	 * @property {number} misses
	 */

	/**
	 * @typedef {Object} LargestTiddlerItem
	 * @property {string} title
	 * @property {string} type
	 * @property {number} bytes
	 * @property {boolean} isBinary
	 * @property {boolean} isSkinny
	 */

	/**
	 * @typedef {Object} LazyConfigStats
	 * @property {boolean} enabled
	 * @property {number} thresholdBytes
	 */

	/**
	 * @typedef {Object} StorageStatsSnapshot
	 * @property {StorageQuotaStats} quota
	 * @property {{ text: StorageCategoryText, binary: StorageCategoryBinary, trash?: StorageCategoryTrash }} categories
	 * @property {StorageCategoryTrash} [trash]
	 * @property {BlobCacheStats} blobCache
	 * @property {LargestTiddlerItem[]} largestTiddlers
	 * @property {LazyConfigStats} lazyConfig
	 */

	/**
	 * @typedef {Object} PurgeCacheResult
	 * @property {number} [clearedEntries]
	 * @property {number} [freedBytes]
	 */

	/**
	 * @typedef {Object} PurgeTrashResult
	 * @property {number} [purgedCount]
	 * @property {number} [freedBytes]
	 */

	/**
	 * @typedef {Object} SyncAdaptorStorageApi
	 * @property {() => Promise<StorageStatsSnapshot> | StorageStatsSnapshot} [getStorageStats]
	 * @property {() => Promise<PurgeCacheResult> | PurgeCacheResult} [purgeBlobCache]
	 * @property {() => Promise<Array<{ byteSize?: number }>>} [listTrashItems]
	 * @property {(b64thashes?: string[]) => Promise<PurgeTrashResult>} [purgeTrashItems]
	 */

	/**
	 * Formats a byte count into a human-readable string using binary units.
	 * @param {number | null | undefined} bytes - Byte count.
	 * @returns {string}
	 */
	function formatBytes(bytes) {
		if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
			return '0 B';
		}
		const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
		let value = bytes;
		let unitIdx = 0;
		while (value >= 1024 && unitIdx < units.length - 1) {
			value /= 1024;
			unitIdx++;
		}
		const formatted = unitIdx === 0 ? String(Math.round(value)) : value >= 100 ? value.toFixed(0) : value.toFixed(1);
		return `${formatted} ${units[unitIdx]}`;
	}

	/**
	 * Creates a DOM element with optional className and textContent.
	 * @param {Document} doc - Owner document.
	 * @param {string} tag - Tag name.
	 * @param {string} [className] - CSS class list.
	 * @param {string} [text] - Text content.
	 * @returns {HTMLElement}
	 */
	function createEl(doc, tag, className, text) {
		const el = doc.createElement(tag);
		if (className) el.className = className;
		if (text !== undefined) el.textContent = text;
		return el;
	}

	/**
	 * Determines whether a MIME type represents a binary/media payload.
	 * @param {string} type - Normalized MIME type.
	 * @returns {boolean}
	 */
	function isBinaryMimeType(type) {
		if (!type) return false;
		const lower = type.toLowerCase();
		if (lower === 'image/svg+xml') return false;
		return (
			lower.startsWith('image/') ||
			lower.startsWith('audio/') ||
			lower.startsWith('video/') ||
			lower.startsWith('font/') ||
			lower === 'application/pdf' ||
			lower === 'application/octet-stream'
		);
	}

	/**
	 * Reads the configured lazy-blob settings from the wiki.
	 * @param {$tw.Wiki} wiki - TiddlyWiki store.
	 * @returns {{ enabled: boolean, thresholdKB: number, thresholdBytes: number }}
	 */
	function readLazyConfig(wiki) {
		const enabledRaw = wiki.getTiddlerText(LAZY_ENABLED_TITLE, 'yes').trim().toLowerCase();
		const enabled = enabledRaw !== 'no' && enabledRaw !== 'false' && enabledRaw !== '0';
		const thresholdRaw = wiki.getTiddlerText(LAZY_THRESHOLD_TITLE, String(DEFAULT_THRESHOLD_KB)).trim();
		const parsedKB = Number(thresholdRaw);
		const thresholdKB = Number.isFinite(parsedKB) && parsedKB >= 1 ? Math.round(parsedKB) : DEFAULT_THRESHOLD_KB;
		return {
			enabled,
			thresholdKB,
			thresholdBytes: thresholdKB * 1024,
		};
	}

	/**
	 * Reads Trash status count and retention days from wiki tiddlers.
	 * @param {$tw.Wiki} wiki - TiddlyWiki store.
	 * @returns {{ trashCount: number, retentionDays: number }}
	 */
	function readTrashConfig(wiki) {
		const countRaw = wiki.getTiddlerText(STATUS_TRASH_COUNT_TITLE, '0').trim();
		const parsedCount = Number(countRaw);
		const trashCount = Number.isFinite(parsedCount) && parsedCount >= 0 ? Math.round(parsedCount) : 0;

		const daysRaw = wiki.getTiddlerText(TRASH_RETENTION_DAYS_TITLE, String(DEFAULT_TRASH_RETENTION_DAYS)).trim();
		const parsedDays = Number(daysRaw);
		const retentionDays = Number.isFinite(parsedDays)
			? Math.min(90, Math.max(0, Math.round(parsedDays)))
			: DEFAULT_TRASH_RETENTION_DAYS;
		return { trashCount, retentionDays };
	}

	/**
	 * Estimates byte size of a tiddler payload for local fallback telemetry.
	 * @param {Record<string, unknown>} fields - Tiddler fields.
	 * @param {boolean} isBinary - Whether tiddler is binary.
	 * @returns {number}
	 */
	function estimateTiddlerBytes(fields, isBinary) {
		const blobSizeRaw = fields._blob_size;
		if (typeof blobSizeRaw === 'number' && Number.isFinite(blobSizeRaw) && blobSizeRaw >= 0) {
			return blobSizeRaw;
		}
		if (typeof blobSizeRaw === 'string' && blobSizeRaw.trim().length > 0) {
			const parsed = Number(blobSizeRaw);
			if (Number.isFinite(parsed) && parsed >= 0) {
				return parsed;
			}
		}
		const text = typeof fields.text === 'string' ? fields.text : '';
		if (text.length === 0) return 0;
		if (isBinary) {
			return Math.floor((text.length * 3) / 4);
		}
		if (typeof TextEncoder !== 'undefined') {
			return new TextEncoder().encode(text).length;
		}
		return text.length;
	}

	/**
	 * Computes fallback storage statistics directly from `$tw.wiki` and `navigator.storage`.
	 * @param {$tw.Wiki} wiki - TiddlyWiki store.
	 * @returns {Promise<StorageStatsSnapshot>}
	 */
	async function computeFallbackStats(wiki) {
		/** @type {number | null} */
		let usage = null;
		/** @type {number | null} */
		let quota = null;
		/** @type {number | null} */
		let percent = null;
		/** @type {'yes' | 'no' | 'unavail'} */
		let persisted = 'unavail';

		if (typeof navigator !== 'undefined' && navigator.storage) {
			try {
				if (typeof navigator.storage.persisted === 'function') {
					persisted = (await navigator.storage.persisted()) ? 'yes' : 'no';
				}
			} catch (_err) {
				persisted = 'unavail';
			}
			try {
				if (typeof navigator.storage.estimate === 'function') {
					const est = await navigator.storage.estimate();
					if (typeof est.usage === 'number' && Number.isFinite(est.usage)) {
						usage = est.usage;
					}
					if (typeof est.quota === 'number' && Number.isFinite(est.quota) && est.quota > 0) {
						quota = est.quota;
					}
					if (usage !== null && quota !== null && quota > 0) {
						percent = (usage / quota) * 100;
					}
				}
			} catch (_err) {
				usage = null;
				quota = null;
				percent = null;
			}
		}

		const lazyCfg = readLazyConfig(wiki);
		let textCount = 0;
		let textBytes = 0;
		let binaryCount = 0;
		let binaryBytes = 0;
		let lazyCount = 0;
		let hydratedCount = 0;
		/** @type {LargestTiddlerItem[]} */
		const allItems = [];

		wiki.each((tiddler, title) => {
			if (
				!tiddler ||
				!tiddler.fields ||
				title.startsWith('$:/temp/') ||
				title.startsWith('$:/state/') ||
				title.startsWith('$:/status/')
			) {
				return;
			}
			const fields = /** @type {Record<string, unknown>} */ (tiddler.fields);
			const type = typeof fields.type === 'string' && fields.type.trim() ? fields.type.trim() : 'text/vnd.tiddlywiki';
			const isBinary = isBinaryMimeType(type);
			const isSkinny = Object.prototype.hasOwnProperty.call(fields, '_is_skinny');
			const bytes = estimateTiddlerBytes(fields, isBinary);

			if (isBinary) {
				binaryCount++;
				binaryBytes += bytes;
				if (isSkinny) {
					lazyCount++;
				} else {
					hydratedCount++;
				}
			} else {
				textCount++;
				textBytes += bytes;
			}

			if (!title.startsWith('$:/')) {
				allItems.push({
					title,
					type,
					bytes,
					isBinary,
					isSkinny,
				});
			}
		});

		allItems.sort((a, b) => b.bytes - a.bytes);

		const { trashCount } = readTrashConfig(wiki);

		return {
			quota: {
				usage,
				quota,
				percent,
				persisted,
				overWarningThreshold: percent !== null && percent > QUOTA_WARNING_PERCENT,
			},
			categories: {
				text: { count: textCount, bytes: textBytes },
				binary: { count: binaryCount, bytes: binaryBytes, lazyCount, hydratedCount },
				trash: { count: trashCount, bytes: 0 },
			},
			blobCache: {
				entries: 0,
				totalBytes: 0,
				maxBytes: DEFAULT_CACHE_MAX_BYTES,
				hits: 0,
				misses: 0,
			},
			largestTiddlers: allItems.slice(0, TOP_TIDDLER_LIMIT),
			lazyConfig: {
				enabled: lazyCfg.enabled,
				thresholdBytes: lazyCfg.thresholdBytes,
			},
		};
	}

	/**
	 * Safely returns `$tw.syncadaptor` typed for storage telemetry calls.
	 * @returns {SyncAdaptorStorageApi | null}
	 */
	function getSyncAdaptor() {
		if (typeof $tw !== 'undefined' && $tw.syncadaptor && typeof $tw.syncadaptor === 'object') {
			return /** @type {SyncAdaptorStorageApi} */ ($tw.syncadaptor);
		}
		return null;
	}

	/**
	 * Storage telemetry and quota management widget (`<$tiddlypwa-storage-stats/>`).
	 */
	class StorageStatsWidget extends Widget {
		/**
		 * @param {object} parseTreeNode - Widget parse tree node.
		 * @param {object} options - Widget initialization options.
		 */
		constructor(parseTreeNode, options) {
			super(parseTreeNode, options);
			/** @type {HTMLElement | null} */
			this.rootEl = null;
			/** @type {number} */
			this.loadGeneration = 0;
			/** @type {string} */
			this.feedbackMessage = '';
			/** @type {'info' | 'success' | 'warning'} */
			this.feedbackKind = 'info';
			/** @type {boolean} */
			this.isLoading = false;
			/** @type {boolean} */
			this.confirmEmptyTrash = false;
		}

		/**
		 * Computes widget attributes.
		 */
		execute() {
			// No required attributes; reads live storage stats and wiki config tiddlers.
		}

		/**
		 * Navigates to a tiddler in the story river.
		 * @param {string} targetTitle - Tiddler title to open.
		 * @param {Event} event - Triggering DOM event.
		 */
		navigateToTiddler(targetTitle, event) {
			if (!targetTitle) return;
			event.preventDefault();
			this.dispatchEvent({
				type: 'tm-navigate',
				navigateTo: targetTitle,
				navigateFromTitle: this.getVariable('storyTiddler'),
				navigateFromNode: this,
				event,
			});
		}

		/**
		 * Queries storage stats from `$tw.syncadaptor.getStorageStats()` with local fallback.
		 * @returns {Promise<StorageStatsSnapshot>}
		 */
		async fetchStorageStats() {
			const adaptor = getSyncAdaptor();
			/** @type {StorageStatsSnapshot | null} */
			let stats = null;
			if (adaptor && typeof adaptor.getStorageStats === 'function') {
				try {
					const raw = await adaptor.getStorageStats();
					if (raw && typeof raw === 'object') {
						stats = raw;
					}
				} catch (_err) {
					// Fall through to local fallback computation.
				}
			}
			if (!stats) {
				stats = await computeFallbackStats(this.wiki);
			}
			const hasTrash = Boolean(stats.categories && stats.categories.trash) || Boolean(stats.trash);
			if (!hasTrash && adaptor && typeof adaptor.listTrashItems === 'function') {
				try {
					const trashItems = await adaptor.listTrashItems();
					if (Array.isArray(trashItems)) {
						const bytes = trashItems.reduce(
							(sum, item) =>
								sum + (typeof item.byteSize === 'number' && Number.isFinite(item.byteSize) ? item.byteSize : 0),
							0,
						);
						stats = {
							...stats,
							categories: {
								...stats.categories,
								trash: { count: trashItems.length, bytes },
							},
						};
					}
				} catch (_err) {
					// Ignore trash listing errors in storage telemetry.
				}
			}
			return stats;
		}

		/**
		 * Permanently empties all soft-deleted items from Trash to reclaim storage quota.
		 */
		async handleEmptyTrash() {
			const adaptor = getSyncAdaptor();
			this.confirmEmptyTrash = false;
			if (adaptor && typeof adaptor.purgeTrashItems === 'function') {
				try {
					const result = await adaptor.purgeTrashItems();
					const purged = result && typeof result.purgedCount === 'number' ? result.purgedCount : 0;
					const freed = result && typeof result.freedBytes === 'number' ? result.freedBytes : 0;
					this.feedbackKind = 'success';
					this.feedbackMessage = purged > 0
						? `Emptied Trash: permanently deleted ${purged} item${purged === 1 ? '' : 's'}${
							freed > 0 ? ` (${formatBytes(freed)} freed)` : ''
						}.`
						: 'Trash is already empty.';
				} catch (_err) {
					this.feedbackKind = 'warning';
					this.feedbackMessage = 'Could not empty Trash.';
				}
			} else {
				this.dispatchEvent({ type: 'tiddlypwa-empty-trash' });
				this.feedbackKind = 'info';
				this.feedbackMessage = 'Requested Trash cleanup.';
			}
			await this.loadAndRenderStats();
		}

		/**
		 * Clears the in-memory blob cache without deleting IndexedDB or synced data.
		 */
		async handlePurgeBlobCache() {
			const adaptor = getSyncAdaptor();
			if (adaptor && typeof adaptor.purgeBlobCache === 'function') {
				try {
					const result = await adaptor.purgeBlobCache();
					const cleared = result && typeof result.clearedEntries === 'number' ? result.clearedEntries : 0;
					const freed = result && typeof result.freedBytes === 'number' ? result.freedBytes : 0;
					this.feedbackKind = 'success';
					this.feedbackMessage = cleared > 0
						? `Cleared ${cleared} cached blob(s) (${
							formatBytes(freed)
						} freed). Local and synced wiki data is untouched.`
						: 'In-memory blob cache cleared. Local and synced wiki data is untouched.';
				} catch (_err) {
					this.feedbackKind = 'warning';
					this.feedbackMessage = 'Could not clear the in-memory blob cache.';
				}
			} else {
				this.dispatchEvent({ type: 'tiddlypwa-purge-blob-cache' });
				this.feedbackKind = 'success';
				this.feedbackMessage = 'In-memory blob cache cleared. Local and synced wiki data is untouched.';
			}
			await this.loadAndRenderStats();
		}

		/**
		 * Loads live stats asynchronously and renders them into `this.rootEl`.
		 */
		async loadAndRenderStats() {
			const gen = ++this.loadGeneration;
			this.isLoading = true;
			const stats = await this.fetchStorageStats();
			if (gen !== this.loadGeneration || !this.rootEl) {
				return;
			}
			this.isLoading = false;
			this.renderStatsContent(stats);
		}

		/**
		 * Renders the full storage telemetry UI into `this.rootEl`.
		 * @param {StorageStatsSnapshot} stats - Live storage statistics snapshot.
		 */
		renderStatsContent(stats) {
			const root = this.rootEl;
			if (!root) return;
			const doc = this.document;
			root.textContent = '';

			const quota = stats.quota || {
				usage: null,
				quota: null,
				percent: null,
				persisted: 'unavail',
				overWarningThreshold: false,
			};
			const categories = stats.categories || {
				text: { count: 0, bytes: 0 },
				binary: { count: 0, bytes: 0, lazyCount: 0, hydratedCount: 0 },
			};
			const { trashCount: statusTrashCount, retentionDays } = readTrashConfig(this.wiki);
			const trash = categories.trash || stats.trash || { count: statusTrashCount, bytes: 0 };
			const blobCache = stats.blobCache || {
				entries: 0,
				totalBytes: 0,
				maxBytes: DEFAULT_CACHE_MAX_BYTES,
				hits: 0,
				misses: 0,
			};
			const largestTiddlers = Array.isArray(stats.largestTiddlers)
				? stats.largestTiddlers.slice(0, TOP_TIDDLER_LIMIT)
				: [];
			const wikiLazyCfg = readLazyConfig(this.wiki);
			const lazyEnabled = stats.lazyConfig && typeof stats.lazyConfig.enabled === 'boolean'
				? stats.lazyConfig.enabled
				: wikiLazyCfg.enabled;
			const lazyThresholdKB = stats.lazyConfig && typeof stats.lazyConfig.thresholdBytes === 'number' &&
					stats.lazyConfig.thresholdBytes > 0
				? Math.max(1, Math.round(stats.lazyConfig.thresholdBytes / 1024))
				: wikiLazyCfg.thresholdKB;

			// Header row with Refresh button
			const header = createEl(doc, 'div', 'tiddlypwa-storage-header');
			header.appendChild(createEl(doc, 'h3', 'tiddlypwa-storage-heading', 'Storage Usage & Telemetry'));

			const refreshBtn = createEl(doc, 'button', 'tc-btn-small tiddlypwa-storage-refresh-btn', 'Refresh Stats');
			refreshBtn.setAttribute('type', 'button');
			refreshBtn.setAttribute('data-testid', 'storage-refresh-btn');
			refreshBtn.addEventListener('click', () => {
				this.dispatchEvent({ type: 'tiddlypwa-refresh-storage-stats' });
				this.loadAndRenderStats();
			});
			header.appendChild(refreshBtn);
			root.appendChild(header);

			// Quota warning banner (> 80%)
			const percentVal = typeof quota.percent === 'number' && Number.isFinite(quota.percent)
				? quota.percent
				: (typeof quota.usage === 'number' && typeof quota.quota === 'number' && quota.quota > 0
					? (quota.usage / quota.quota) * 100
					: null);
			const isOverWarning = Boolean(quota.overWarningThreshold) ||
				(percentVal !== null && percentVal > QUOTA_WARNING_PERCENT);

			if (isOverWarning) {
				const warn = createEl(doc, 'div', 'tiddlypwa-callout-warning tiddlypwa-storage-warning');
				warn.setAttribute('data-testid', 'storage-quota-warning');
				warn.setAttribute('role', 'alert');
				warn.appendChild(
					createEl(
						doc,
						'span',
						'',
						'Storage quota warning: browser storage usage exceeds 80% of available quota. Clear the in-memory blob cache, empty Trash, or archive large attachments to avoid write failures.',
					),
				);
				if (trash.count > 0 || trash.bytes > 0) {
					const warnActions = createEl(doc, 'div', 'tiddlypwa-storage-warning-actions');
					if (this.confirmEmptyTrash) {
						const confirmBtn = createEl(doc, 'button', 'tiddlypwa-btn-danger', 'Confirm Empty Trash');
						confirmBtn.setAttribute('type', 'button');
						confirmBtn.setAttribute('data-testid', 'storage-warning-empty-trash-confirm-btn');
						confirmBtn.addEventListener('click', () => {
							this.handleEmptyTrash();
						});
						warnActions.appendChild(confirmBtn);

						const cancelBtn = createEl(doc, 'button', 'tiddlypwa-btn-secondary', 'Cancel');
						cancelBtn.setAttribute('type', 'button');
						cancelBtn.addEventListener('click', () => {
							this.confirmEmptyTrash = false;
							this.renderStatsContent(stats);
						});
						warnActions.appendChild(cancelBtn);
					} else {
						const emptyTrashBtn = createEl(
							doc,
							'button',
							'tiddlypwa-btn-danger tiddlypwa-storage-empty-trash-btn',
							`Empty Trash (${formatBytes(trash.bytes)})`,
						);
						emptyTrashBtn.setAttribute('type', 'button');
						emptyTrashBtn.setAttribute('data-testid', 'storage-warning-empty-trash-btn');
						emptyTrashBtn.addEventListener('click', () => {
							this.confirmEmptyTrash = true;
							this.renderStatsContent(stats);
						});
						warnActions.appendChild(emptyTrashBtn);
					}
					warn.appendChild(warnActions);
				}
				root.appendChild(warn);
			}

			// Quota progress card
			const quotaCard = createEl(doc, 'div', 'tiddlypwa-storage-quota-card');
			const quotaTop = createEl(doc, 'div', 'tiddlypwa-storage-quota-top');

			const quotaText = (typeof quota.usage === 'number' && typeof quota.quota === 'number' && quota.quota > 0)
				? `${formatBytes(quota.usage)} of ${formatBytes(quota.quota)} (${(percentVal ?? 0).toFixed(1)}%)`
				: 'Storage quota estimate unavailable in this browser';
			quotaTop.appendChild(createEl(doc, 'div', 'tiddlypwa-storage-quota-summary', quotaText));

			const persistedState = quota.persisted === 'yes' || quota.persisted === 'no' ? quota.persisted : 'unavail';
			const persistedLabel = persistedState === 'yes'
				? 'Persisted: yes'
				: persistedState === 'no'
				? 'Persisted: no'
				: 'Persisted: unavail';
			const persistedBadge = createEl(
				doc,
				'span',
				`tiddlypwa-storage-badge tiddlypwa-storage-badge-${persistedState}`,
				persistedLabel,
			);
			persistedBadge.setAttribute('data-testid', 'storage-persisted-badge');
			persistedBadge.setAttribute('data-persisted', persistedState);
			quotaTop.appendChild(persistedBadge);
			quotaCard.appendChild(quotaTop);

			const clampedPct = percentVal !== null ? Math.min(100, Math.max(0, percentVal)) : 0;
			const track = createEl(doc, 'div', 'tiddlypwa-storage-progress-track');
			track.setAttribute('role', 'progressbar');
			track.setAttribute('aria-label', 'Browser storage quota utilization');
			track.setAttribute('aria-valuemin', '0');
			track.setAttribute('aria-valuemax', '100');
			track.setAttribute('aria-valuenow', String(Math.round(clampedPct)));

			const fillClass = isOverWarning
				? 'tiddlypwa-storage-progress-fill is-warning'
				: 'tiddlypwa-storage-progress-fill';
			const fill = createEl(doc, 'div', fillClass);
			fill.style.width = `${clampedPct.toFixed(1)}%`;
			track.appendChild(fill);
			quotaCard.appendChild(track);
			root.appendChild(quotaCard);

			// Per-category breakdown cards
			const grid = createEl(doc, 'div', 'tiddlypwa-storage-grid');

			// 1. Text tiddlers card
			const textCard = createEl(doc, 'div', 'tiddlypwa-storage-card');
			textCard.setAttribute('data-testid', 'storage-category-text');
			textCard.appendChild(createEl(doc, 'div', 'tiddlypwa-storage-card-label', 'Text Tiddlers'));
			textCard.appendChild(createEl(doc, 'div', 'tiddlypwa-storage-card-value', formatBytes(categories.text.bytes)));
			textCard.appendChild(
				createEl(
					doc,
					'div',
					'tiddlypwa-storage-card-meta',
					`${categories.text.count} tiddler${categories.text.count === 1 ? '' : 's'} (eagerly indexed)`,
				),
			);
			grid.appendChild(textCard);

			// 2. Binary blobs card
			const binaryCard = createEl(doc, 'div', 'tiddlypwa-storage-card');
			binaryCard.setAttribute('data-testid', 'storage-category-binary');
			binaryCard.appendChild(createEl(doc, 'div', 'tiddlypwa-storage-card-label', 'Binary Blobs'));
			binaryCard.appendChild(
				createEl(doc, 'div', 'tiddlypwa-storage-card-value', formatBytes(categories.binary.bytes)),
			);
			binaryCard.appendChild(
				createEl(
					doc,
					'div',
					'tiddlypwa-storage-card-meta',
					`${categories.binary.count} total (${categories.binary.lazyCount} lazy, ${categories.binary.hydratedCount} hydrated)`,
				),
			);
			grid.appendChild(binaryCard);

			// 3. In-memory LRU blob cache card
			const cacheCard = createEl(doc, 'div', 'tiddlypwa-storage-card');
			cacheCard.setAttribute('data-testid', 'storage-lru-cache');
			cacheCard.appendChild(createEl(doc, 'div', 'tiddlypwa-storage-card-label', 'In-Memory Blob Cache'));
			cacheCard.appendChild(
				createEl(
					doc,
					'div',
					'tiddlypwa-storage-card-value',
					`${formatBytes(blobCache.totalBytes)} / ${formatBytes(blobCache.maxBytes)}`,
				),
			);
			const totalLookups = (blobCache.hits || 0) + (blobCache.misses || 0);
			const hitRateText = totalLookups > 0
				? `${Math.round(((blobCache.hits || 0) / totalLookups) * 100)}% hit rate`
				: '0% hit rate';
			cacheCard.appendChild(
				createEl(
					doc,
					'div',
					'tiddlypwa-storage-card-meta',
					`${blobCache.entries} entries | ${blobCache.hits} hits / ${blobCache.misses} misses (${hitRateText})`,
				),
			);
			grid.appendChild(cacheCard);

			// 4. Trash (soft-deleted recycle bin) card
			const trashCard = createEl(doc, 'div', 'tiddlypwa-storage-card');
			trashCard.setAttribute('data-testid', 'storage-category-trash');
			trashCard.appendChild(createEl(doc, 'div', 'tiddlypwa-storage-card-label', 'Trash (Recycle Bin)'));
			trashCard.appendChild(createEl(doc, 'div', 'tiddlypwa-storage-card-value', formatBytes(trash.bytes)));
			const retentionNote = retentionDays > 0 ? `${retentionDays}d retention` : 'retention disabled';
			trashCard.appendChild(
				createEl(
					doc,
					'div',
					'tiddlypwa-storage-card-meta',
					`${trash.count} deleted tiddler${trash.count === 1 ? '' : 's'} (${retentionNote})`,
				),
			);
			grid.appendChild(trashCard);

			root.appendChild(grid);

			// Controls section
			const controls = createEl(doc, 'div', 'tiddlypwa-storage-controls');
			controls.appendChild(
				createEl(doc, 'h4', 'tiddlypwa-storage-subheading', 'Lazy Binary Hydration & Cache Controls'),
			);

			const toggleRow = createEl(doc, 'label', 'tiddlypwa-storage-control-row');
			const toggleInput = doc.createElement('input');
			toggleInput.type = 'checkbox';
			toggleInput.className = 'tiddlypwa-storage-checkbox';
			toggleInput.checked = lazyEnabled;
			toggleInput.setAttribute('data-testid', 'storage-lazy-toggle');
			toggleInput.addEventListener('change', () => {
				this.wiki.addTiddler({
					title: LAZY_ENABLED_TITLE,
					text: toggleInput.checked ? 'yes' : 'no',
				});
				this.loadAndRenderStats();
			});
			toggleRow.appendChild(toggleInput);
			toggleRow.appendChild(
				createEl(
					doc,
					'span',
					'tiddlypwa-storage-control-label',
					'Enable lazy binary blob hydration (keeps large attachments on disk until opened)',
				),
			);
			controls.appendChild(toggleRow);

			const thresholdRow = createEl(doc, 'label', 'tiddlypwa-storage-control-row tiddlypwa-storage-threshold-row');
			thresholdRow.appendChild(
				createEl(doc, 'span', 'tiddlypwa-storage-control-label', 'Lazy blob size threshold (KiB):'),
			);
			const thresholdInput = doc.createElement('input');
			thresholdInput.type = 'number';
			thresholdInput.min = '1';
			thresholdInput.step = '1';
			thresholdInput.className = 'tiddlypwa-storage-number-input';
			thresholdInput.value = String(lazyThresholdKB);
			thresholdInput.setAttribute('data-testid', 'storage-lazy-threshold');
			thresholdInput.addEventListener('change', () => {
				const parsed = Number(thresholdInput.value);
				const safeKB = Number.isFinite(parsed) && parsed >= 1 ? Math.round(parsed) : DEFAULT_THRESHOLD_KB;
				thresholdInput.value = String(safeKB);
				this.wiki.addTiddler({
					title: LAZY_THRESHOLD_TITLE,
					text: String(safeKB),
				});
				this.loadAndRenderStats();
			});
			thresholdRow.appendChild(thresholdInput);
			controls.appendChild(thresholdRow);

			const actionsRow = createEl(doc, 'div', 'tiddlypwa-storage-actions');
			const purgeBtn = createEl(
				doc,
				'button',
				'tiddlypwa-btn-secondary tiddlypwa-storage-action-btn',
				'Clear In-Memory Blob Cache',
			);
			purgeBtn.setAttribute('type', 'button');
			purgeBtn.setAttribute('data-testid', 'storage-purge-blob-cache-btn');
			purgeBtn.addEventListener('click', () => {
				this.handlePurgeBlobCache();
			});
			actionsRow.appendChild(purgeBtn);
			controls.appendChild(actionsRow);

			if (this.feedbackMessage) {
				const calloutClass = this.feedbackKind === 'success'
					? 'tiddlypwa-callout-success'
					: this.feedbackKind === 'warning'
					? 'tiddlypwa-callout-warning'
					: 'tiddlypwa-callout-info';
				const feedback = createEl(doc, 'div', `${calloutClass} tiddlypwa-storage-feedback`, this.feedbackMessage);
				feedback.setAttribute('data-testid', 'storage-feedback');
				feedback.setAttribute('role', 'status');
				controls.appendChild(feedback);
			}

			root.appendChild(controls);

			// Top 10 Largest Tiddlers table
			const tableSection = createEl(doc, 'div', 'tiddlypwa-storage-largest-section');
			tableSection.appendChild(createEl(doc, 'h4', 'tiddlypwa-storage-subheading', 'Top 10 Largest Tiddlers'));

			const tableWrap = createEl(doc, 'div', 'tiddlypwa-storage-table-wrap');
			const table = createEl(doc, 'table', 'tiddlypwa-storage-table');
			table.setAttribute('data-testid', 'storage-largest-tiddlers');

			const thead = createEl(doc, 'thead');
			const headRow = createEl(doc, 'tr');
			headRow.appendChild(createEl(doc, 'th', '', 'Title'));
			headRow.appendChild(createEl(doc, 'th', '', 'Type'));
			headRow.appendChild(createEl(doc, 'th', 'tiddlypwa-storage-col-num', 'Size'));
			headRow.appendChild(createEl(doc, 'th', '', 'State'));
			thead.appendChild(headRow);
			table.appendChild(thead);

			const tbody = createEl(doc, 'tbody');
			if (largestTiddlers.length === 0) {
				const emptyRow = createEl(doc, 'tr');
				const emptyCell = createEl(doc, 'td', 'tiddlypwa-text-muted', 'No user tiddlers found.');
				emptyCell.setAttribute('colspan', '4');
				emptyRow.appendChild(emptyCell);
				tbody.appendChild(emptyRow);
			} else {
				for (const item of largestTiddlers) {
					const row = createEl(doc, 'tr');

					const titleCell = createEl(doc, 'td', 'tiddlypwa-storage-cell-title');
					const link = createEl(doc, 'a', 'tc-tiddlylink tiddlypwa-storage-tiddler-link', item.title);
					link.setAttribute('href', `#${encodeURIComponent(item.title)}`);
					link.addEventListener('click', (evt) => this.navigateToTiddler(item.title, evt));
					titleCell.appendChild(link);
					row.appendChild(titleCell);

					const typeCell = createEl(doc, 'td', 'tiddlypwa-storage-cell-type');
					typeCell.appendChild(createEl(doc, 'code', '', item.type || 'text/vnd.tiddlywiki'));
					row.appendChild(typeCell);

					row.appendChild(createEl(doc, 'td', 'tiddlypwa-storage-col-num', formatBytes(item.bytes)));

					const stateCell = createEl(doc, 'td');
					const stateLabel = item.isSkinny ? 'Lazy' : item.isBinary ? 'Hydrated' : 'Eager';
					const stateClass = item.isSkinny
						? 'tiddlypwa-storage-state tiddlypwa-storage-state-lazy'
						: item.isBinary
						? 'tiddlypwa-storage-state tiddlypwa-storage-state-hydrated'
						: 'tiddlypwa-storage-state tiddlypwa-storage-state-eager';
					stateCell.appendChild(createEl(doc, 'span', stateClass, stateLabel));
					row.appendChild(stateCell);

					tbody.appendChild(row);
				}
			}
			table.appendChild(tbody);
			tableWrap.appendChild(table);
			tableSection.appendChild(tableWrap);
			root.appendChild(tableSection);
		}

		/**
		 * Renders the widget container into the DOM and initiates async stats loading.
		 * @param {HTMLElement} parent - Parent container element.
		 * @param {Node | null} nextSibling - Reference sibling node.
		 */
		render(parent, nextSibling) {
			this.parentDomNode = parent;
			this.computeAttributes();
			this.execute();

			const doc = this.document;
			const root = createEl(doc, 'div', 'tiddlypwa-storage-stats');
			root.setAttribute('data-testid', 'storage-stats-root');
			root.appendChild(createEl(doc, 'div', 'tiddlypwa-text-muted', 'Loading storage statistics...'));

			this.rootEl = root;
			parent.insertBefore(root, nextSibling);
			this.domNodes.push(root);

			this.loadAndRenderStats();
		}

		/**
		 * Selectively refreshes when storage status or lazy-blob configuration tiddlers change.
		 * @param {Record<string, unknown>} changedTiddlers - Map of changed tiddler titles.
		 * @returns {boolean}
		 */
		refresh(changedTiddlers) {
			if (
				changedTiddlers[STATUS_PERSISTED_TITLE] ||
				changedTiddlers[STATUS_QUOTA_TITLE] ||
				changedTiddlers[STATUS_TRASH_COUNT_TITLE] ||
				changedTiddlers[LAZY_ENABLED_TITLE] ||
				changedTiddlers[LAZY_THRESHOLD_TITLE] ||
				changedTiddlers[TRASH_RETENTION_DAYS_TITLE]
			) {
				if (this.rootEl) {
					this.loadAndRenderStats();
				} else {
					this.refreshSelf();
				}
				return true;
			}
			return false;
		}
	}

	exports['tiddlypwa-storage-stats'] = StorageStatsWidget;
})();
