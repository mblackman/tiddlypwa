/*\
title: $:/plugins/mblackman/tiddlypwa/trash_widget.js
type: application/javascript
module-type: widget

Soft-delete Recycle Bin / Trash management widget for TiddlyPWA (RFC 4.2).

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	const Widget = require('$:/core/modules/widgets/widget.js').widget;

	const TRASH_RETENTION_DAYS_TITLE = '$:/config/TiddlyPWA/TrashRetentionDays';
	const STATUS_TRASH_COUNT_TITLE = '$:/status/TiddlyPWATrashCount';

	const DEFAULT_RETENTION_DAYS = 30;
	const MAX_RETENTION_DAYS = 90;
	const DAY_MS = 24 * 60 * 60 * 1000;
	const SAFE_PREVIEW_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

	/**
	 * @typedef {Object} TrashItem
	 * @property {Uint8Array} [thash]
	 * @property {string} b64thash
	 * @property {string} title
	 * @property {string[]} [tags]
	 * @property {string} [type]
	 * @property {number} deletedAt
	 * @property {number} expiresAt
	 * @property {number} byteSize
	 * @property {boolean} [hasBody]
	 * @property {boolean} [bodyStripped]
	 */

	/**
	 * @typedef {Object} TrashPreview
	 * @property {string} b64thash
	 * @property {string} title
	 * @property {string} [type]
	 * @property {string[]} [tags]
	 * @property {string} [text]
	 * @property {Record<string, unknown>} [fields]
	 * @property {boolean} [bodyTruncated]
	 */

	/**
	 * @typedef {Object} RestoreTrashResult
	 * @property {boolean} ok
	 * @property {string} [restoredTitle]
	 * @property {boolean} [conflict]
	 * @property {string} [existingTitle]
	 * @property {string} [error]
	 */

	/**
	 * @typedef {Object} PurgeTrashResult
	 * @property {number} purgedCount
	 * @property {number} [freedBytes]
	 */

	/**
	 * Sync adaptor contract wired by `plugins/tiddlypwa/main.js` (`PWAStorage`).
	 * @typedef {Object} SyncAdaptorTrashApi
	 * @property {() => Promise<TrashItem[]>} [listTrashItems]
	 * @property {(b64thash: string) => Promise<TrashPreview | null>} [previewTrashItem]
	 * @property {(b64thash: string, options?: { asCopy?: boolean }) => Promise<RestoreTrashResult>} [restoreTrashItem]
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
	 * @template {keyof HTMLElementTagNameMap} K
	 * @param {Document} doc - Owner document.
	 * @param {K} tag - Tag name.
	 * @param {string} [className] - CSS class list.
	 * @param {string} [text] - Text content.
	 * @returns {HTMLElementTagNameMap[K]}
	 */
	function createEl(doc, tag, className, text) {
		const el = doc.createElement(tag);
		if (className) el.className = className;
		if (text !== undefined) el.textContent = text;
		return el;
	}

	/**
	 * Safely returns `$tw.syncadaptor` typed for Trash API calls.
	 * @returns {SyncAdaptorTrashApi | null}
	 */
	function getSyncAdaptor() {
		if (typeof $tw !== 'undefined' && $tw.syncadaptor && typeof $tw.syncadaptor === 'object') {
			return /** @type {SyncAdaptorTrashApi} */ ($tw.syncadaptor);
		}
		return null;
	}

	/**
	 * Reads `$:/config/TiddlyPWA/TrashRetentionDays` from the wiki.
	 * @param {$tw.Wiki} wiki - TiddlyWiki store.
	 * @returns {number}
	 */
	function readRetentionDays(wiki) {
		const raw = wiki.getTiddlerText(TRASH_RETENTION_DAYS_TITLE, String(DEFAULT_RETENTION_DAYS)).trim();
		const parsed = Number(raw);
		if (!Number.isFinite(parsed)) return DEFAULT_RETENTION_DAYS;
		return Math.min(MAX_RETENTION_DAYS, Math.max(0, Math.round(parsed)));
	}

	/**
	 * Formats a timestamp (epoch ms) into a compact local date/time string.
	 * @param {number} epochMs - Epoch milliseconds.
	 * @returns {string}
	 */
	function formatTimestamp(epochMs) {
		if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs <= 0) {
			return 'Unknown date';
		}
		try {
			return new Date(epochMs).toLocaleString();
		} catch (_err) {
			return new Date(epochMs).toISOString();
		}
	}

	/**
	 * Formats days remaining until automatic payload purge.
	 * @param {number} expiresAt - Expiration timestamp in epoch ms.
	 * @param {number} nowMs - Current timestamp in epoch ms.
	 * @returns {string}
	 */
	function formatExpiryRemaining(expiresAt, nowMs) {
		if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) {
			return '';
		}
		const remainingMs = expiresAt - nowMs;
		if (remainingMs <= 0) return 'Expiring soon';
		const days = Math.ceil(remainingMs / DAY_MS);
		return days === 1 ? '1 day left' : `${days} days left`;
	}

	/**
	 * Normalizes tags into an array of strings.
	 * @param {unknown} tags - Raw tags value.
	 * @returns {string[]}
	 */
	function normalizeTags(tags) {
		if (Array.isArray(tags)) {
			return tags.filter((t) => typeof t === 'string' && t.length > 0);
		}
		if (typeof tags === 'string' && tags.trim().length > 0) {
			return tags.trim().split(/\s+/);
		}
		return [];
	}

	/**
	 * Soft-delete Recycle Bin / Trash widget (`<$tiddlypwa-trash/>`).
	 */
	class TrashWidget extends Widget {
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
			/** @type {boolean} */
			this.isLoading = false;
			/** @type {boolean} */
			this.isBusy = false;
			/** @type {boolean} */
			this.apiAvailable = true;
			/** @type {TrashItem[]} */
			this.items = [];
			/** @type {string} */
			this.searchQuery = '';
			/** @type {string | null} */
			this.previewHash = null;
			/** @type {TrashPreview | null} */
			this.previewData = null;
			/** @type {boolean} */
			this.previewLoading = false;
			/** @type {string | null} */
			this.previewError = null;
			/** @type {string | null} */
			this.confirmPurgeHash = null;
			/** @type {boolean} */
			this.confirmEmptyAll = false;
			/** @type {string | null} */
			this.conflictHash = null;
			/** @type {string | null} */
			this.conflictTitle = null;
			/** @type {string} */
			this.feedbackMessage = '';
			/** @type {'info' | 'success' | 'warning'} */
			this.feedbackKind = 'info';
			/** @type {string | null} */
			this.restoredLinkTitle = null;
		}

		/**
		 * Computes widget attributes.
		 */
		execute() {
			// No required attributes; interacts with `$tw.syncadaptor` Trash API and config tiddlers.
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
		 * Loads trashed items from `$tw.syncadaptor.listTrashItems()`.
		 */
		async loadTrashItems() {
			const gen = ++this.loadGeneration;
			this.isLoading = true;
			const adaptor = getSyncAdaptor();
			if (!adaptor || typeof adaptor.listTrashItems !== 'function') {
				this.apiAvailable = false;
				this.items = [];
				this.isLoading = false;
				this.renderContent();
				return;
			}

			this.apiAvailable = true;
			try {
				const rawItems = await adaptor.listTrashItems();
				if (gen !== this.loadGeneration || !this.rootEl) return;
				const list = Array.isArray(rawItems) ? rawItems.slice() : [];
				list.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
				this.items = list;
				if (this.previewHash && !this.items.some((item) => item.b64thash === this.previewHash)) {
					this.previewHash = null;
					this.previewData = null;
					this.previewError = null;
				}
				if (this.confirmPurgeHash && !this.items.some((item) => item.b64thash === this.confirmPurgeHash)) {
					this.confirmPurgeHash = null;
				}
				if (this.conflictHash && !this.items.some((item) => item.b64thash === this.conflictHash)) {
					this.conflictHash = null;
					this.conflictTitle = null;
				}
			} catch (err) {
				if (gen !== this.loadGeneration || !this.rootEl) return;
				this.feedbackKind = 'warning';
				this.feedbackMessage = `Could not load Trash items: ${err instanceof Error ? err.message : String(err)}`;
				this.restoredLinkTitle = null;
			} finally {
				if (gen === this.loadGeneration && this.rootEl) {
					this.isLoading = false;
					this.renderContent();
				}
			}
		}

		/**
		 * Toggles and lazily loads the preview for a trashed tiddler.
		 * @param {TrashItem} item - Item to preview.
		 */
		async handleTogglePreview(item) {
			if (this.previewHash === item.b64thash) {
				this.previewHash = null;
				this.previewData = null;
				this.previewError = null;
				this.previewLoading = false;
				this.renderContent();
				return;
			}

			const adaptor = getSyncAdaptor();
			if (!adaptor || typeof adaptor.previewTrashItem !== 'function') {
				this.feedbackKind = 'warning';
				this.feedbackMessage = 'Trash preview API is not available.';
				this.restoredLinkTitle = null;
				this.renderContent();
				return;
			}

			const targetHash = item.b64thash;
			this.previewHash = targetHash;
			this.previewData = null;
			this.previewError = null;
			this.previewLoading = true;
			this.renderContent();

			try {
				const preview = await adaptor.previewTrashItem(targetHash);
				if (this.previewHash !== targetHash || !this.rootEl) return;
				this.previewLoading = false;
				if (!preview) {
					this.previewError = 'Preview payload is no longer available.';
				} else {
					this.previewData = preview;
				}
			} catch (err) {
				if (this.previewHash !== targetHash || !this.rootEl) return;
				this.previewLoading = false;
				this.previewError = `Could not decrypt preview: ${err instanceof Error ? err.message : String(err)}`;
			}
			this.renderContent();
		}

		/**
		 * Restores a trashed tiddler (either directly or as a copy).
		 * @param {TrashItem} item - Item to restore.
		 * @param {boolean} asCopy - Whether to restore under a non-colliding copy title.
		 */
		async handleRestore(item, asCopy) {
			if (this.isBusy) return;
			if (item.bodyStripped) {
				this.feedbackKind = 'warning';
				this.feedbackMessage =
					`Cannot restore "${item.title}": only metadata was retained because the binary body exceeded the 512 KiB trash cap.`;
				this.restoredLinkTitle = null;
				this.renderContent();
				return;
			}
			const adaptor = getSyncAdaptor();
			if (!adaptor || typeof adaptor.restoreTrashItem !== 'function') {
				this.feedbackKind = 'warning';
				this.feedbackMessage = 'Trash restore API is not available.';
				this.restoredLinkTitle = null;
				this.renderContent();
				return;
			}

			this.isBusy = true;
			this.confirmEmptyAll = false;
			this.confirmPurgeHash = null;
			this.renderContent();

			try {
				const result = await adaptor.restoreTrashItem(item.b64thash, { asCopy: Boolean(asCopy) });
				if (result && result.conflict) {
					this.conflictHash = item.b64thash;
					this.conflictTitle = result.existingTitle || item.title;
					this.feedbackKind = 'warning';
					this.feedbackMessage =
						`A tiddler named "${this.conflictTitle}" already exists. Use "Restore as Copy" to keep both.`;
					this.restoredLinkTitle = null;
				} else if (result && result.ok) {
					const restoredTitle = result.restoredTitle || item.title;
					this.conflictHash = null;
					this.conflictTitle = null;
					this.feedbackKind = 'success';
					this.feedbackMessage = `Restored "${restoredTitle}".`;
					this.restoredLinkTitle = restoredTitle;
					if (this.previewHash === item.b64thash) {
						this.previewHash = null;
						this.previewData = null;
					}
				} else if (result && result.error === 'EBODYSTRIPPED') {
					this.feedbackKind = 'warning';
					this.feedbackMessage =
						`Cannot restore "${item.title}": only metadata was retained because the binary body exceeded the 512 KiB trash cap.`;
					this.restoredLinkTitle = null;
				} else {
					this.feedbackKind = 'warning';
					this.feedbackMessage = (result && result.error) || `Could not restore "${item.title}".`;
					this.restoredLinkTitle = null;
				}
			} catch (err) {
				this.feedbackKind = 'warning';
				this.feedbackMessage = `Could not restore "${item.title}": ${err instanceof Error ? err.message : String(err)}`;
				this.restoredLinkTitle = null;
			} finally {
				this.isBusy = false;
			}

			await this.loadTrashItems();
		}

		/**
		 * Permanently purges either a single item or the entire Trash bin.
		 * @param {string[] | undefined} b64thashes - Specific hashes to purge, or undefined for all.
		 */
		async handlePurge(b64thashes) {
			if (this.isBusy) return;
			const adaptor = getSyncAdaptor();
			if (!adaptor || typeof adaptor.purgeTrashItems !== 'function') {
				this.feedbackKind = 'warning';
				this.feedbackMessage = 'Trash purge API is not available.';
				this.restoredLinkTitle = null;
				this.renderContent();
				return;
			}

			this.isBusy = true;
			this.confirmEmptyAll = false;
			this.confirmPurgeHash = null;
			this.renderContent();

			try {
				const result = await adaptor.purgeTrashItems(b64thashes);
				const count = result && typeof result.purgedCount === 'number' ? result.purgedCount : 0;
				const freed = result && typeof result.freedBytes === 'number' ? result.freedBytes : 0;
				this.feedbackKind = 'success';
				if (b64thashes === undefined) {
					this.feedbackMessage = count > 0
						? `Emptied Trash: permanently deleted ${count} item${count === 1 ? '' : 's'}${
							freed > 0 ? ` (${formatBytes(freed)} freed)` : ''
						}.`
						: 'Trash is already empty.';
				} else {
					this.feedbackMessage = `Permanently deleted ${count} item${count === 1 ? '' : 's'}${
						freed > 0 ? ` (${formatBytes(freed)} freed)` : ''
					}.`;
				}
				this.restoredLinkTitle = null;
				if (b64thashes === undefined || (this.previewHash && b64thashes.includes(this.previewHash))) {
					this.previewHash = null;
					this.previewData = null;
					this.previewError = null;
				}
			} catch (err) {
				this.feedbackKind = 'warning';
				this.feedbackMessage = `Could not purge Trash: ${err instanceof Error ? err.message : String(err)}`;
				this.restoredLinkTitle = null;
			} finally {
				this.isBusy = false;
			}

			await this.loadTrashItems();
		}

		/**
		 * Returns items matching the active search filter.
		 * @returns {TrashItem[]}
		 */
		getFilteredItems() {
			const q = this.searchQuery.trim().toLowerCase();
			if (!q) return this.items;
			return this.items.filter((item) => {
				if ((item.title || '').toLowerCase().includes(q)) return true;
				if ((item.type || '').toLowerCase().includes(q)) return true;
				const tags = normalizeTags(item.tags);
				for (const tag of tags) {
					if (tag.toLowerCase().includes(q)) return true;
				}
				return false;
			});
		}

		/**
		 * Renders the preview drawer element for the currently selected item.
		 * @param {Document} doc - Owner document.
		 * @param {TrashItem} item - Item being previewed.
		 * @returns {HTMLElement}
		 */
		renderPreviewDrawer(doc, item) {
			const drawer = createEl(doc, 'div', 'tiddlypwa-trash-preview');
			drawer.setAttribute('data-testid', 'trash-preview-drawer');

			if (this.previewLoading) {
				drawer.appendChild(createEl(doc, 'div', 'tiddlypwa-text-muted', 'Decrypting preview...'));
				return drawer;
			}
			if (this.previewError) {
				drawer.appendChild(createEl(doc, 'div', 'tiddlypwa-callout-warning', this.previewError));
				return drawer;
			}
			const data = this.previewData;
			if (!data) {
				drawer.appendChild(createEl(doc, 'div', 'tiddlypwa-text-muted', 'No preview available.'));
				return drawer;
			}

			const mime = (data.type || item.type || 'text/vnd.tiddlywiki').toLowerCase();
			const isMetadataOnly = Boolean(data.bodyTruncated || item.bodyStripped);
			if (isMetadataOnly) {
				drawer.appendChild(
					createEl(
						doc,
						'div',
						'tiddlypwa-callout-info',
						'Only metadata was retained: the binary body exceeded the 512 KiB trash retention cap and was omitted. Restore is disabled; you can inspect or copy the retained metadata below, or permanently delete this entry.',
					),
				);
			}

			if (SAFE_PREVIEW_IMAGE_TYPES.has(mime) && typeof data.text === 'string' && data.text.length > 0) {
				const img = doc.createElement('img');
				img.className = 'tiddlypwa-trash-preview-image';
				img.alt = data.title || item.title;
				img.src = `data:${mime};base64,${data.text}`;
				drawer.appendChild(img);
			} else if (typeof data.text === 'string' && data.text.length > 0) {
				const pre = createEl(doc, 'pre', 'tiddlypwa-trash-preview-text', data.text);
				drawer.appendChild(pre);
			} else {
				drawer.appendChild(
					createEl(
						doc,
						'div',
						'tiddlypwa-text-muted',
						isMetadataOnly ? '(Binary body omitted; metadata only)' : '(Empty body)',
					),
				);
			}

			const metadataObj = Object.create(null);
			if (data.fields && typeof data.fields === 'object') {
				for (const [k, v] of Object.entries(data.fields)) {
					if (k === 'text') continue;
					metadataObj[k] = v;
				}
			} else {
				metadataObj.title = data.title || item.title;
				metadataObj.type = data.type || item.type || 'text/vnd.tiddlywiki';
				if (Array.isArray(data.tags) && data.tags.length > 0) {
					metadataObj.tags = data.tags;
				}
			}

			if (isMetadataOnly) {
				const metaPre = createEl(
					doc,
					'pre',
					'tiddlypwa-trash-preview-text',
					JSON.stringify(metadataObj, null, 2),
				);
				metaPre.setAttribute('data-testid', 'trash-preview-metadata');
				drawer.appendChild(metaPre);
			}

			if (data.fields && typeof data.fields === 'object') {
				const extraKeys = Object.keys(data.fields).filter((k) =>
					k !== 'title' && k !== 'text' && k !== 'type' && k !== 'tags'
				);
				if (extraKeys.length > 0) {
					const meta = createEl(doc, 'div', 'tiddlypwa-trash-preview-fields tiddlypwa-text-muted');
					meta.textContent = `Fields: ${extraKeys.join(', ')}`;
					drawer.appendChild(meta);
				}
			}

			if (isMetadataOnly) {
				const copyMetaBtn = createEl(
					doc,
					'button',
					'tc-btn-small tiddlypwa-trash-copy-meta-btn',
					'Copy Metadata',
				);
				copyMetaBtn.setAttribute('type', 'button');
				copyMetaBtn.setAttribute('data-testid', 'trash-copy-metadata-btn');
				copyMetaBtn.addEventListener('click', () => {
					const serialized = JSON.stringify(metadataObj, null, 2);
					if (
						typeof navigator !== 'undefined' && navigator.clipboard &&
						typeof navigator.clipboard.writeText === 'function'
					) {
						navigator.clipboard.writeText(serialized).then(
							() => {
								this.feedbackKind = 'success';
								this.feedbackMessage = `Copied metadata for "${item.title}" to clipboard.`;
								this.restoredLinkTitle = null;
								this.renderContent();
							},
							() => {
								this.feedbackKind = 'warning';
								this.feedbackMessage = `Could not access clipboard to copy metadata for "${item.title}".`;
								this.restoredLinkTitle = null;
								this.renderContent();
							},
						);
					} else {
						this.feedbackKind = 'info';
						this.feedbackMessage = `Metadata JSON is shown in the preview drawer for "${item.title}".`;
						this.restoredLinkTitle = null;
						this.renderContent();
					}
				});
				drawer.appendChild(copyMetaBtn);
			}

			return drawer;
		}

		/**
		 * Renders the full Trash UI into `this.rootEl`.
		 */
		renderContent() {
			const root = this.rootEl;
			if (!root) return;
			const doc = this.document;
			const activeSearchFocused = doc.activeElement &&
				doc.activeElement.getAttribute &&
				doc.activeElement.getAttribute('data-testid') === 'trash-search-input';
			const selectionStart = activeSearchFocused && 'selectionStart' in doc.activeElement
				? /** @type {HTMLInputElement} */ (doc.activeElement).selectionStart
				: null;

			root.textContent = '';

			const totalBytes = this.items.reduce((sum, item) => sum + (item.byteSize || 0), 0);
			const retentionDays = readRetentionDays(this.wiki);
			const nowMs = Date.now();

			// Header row
			const header = createEl(doc, 'div', 'tiddlypwa-trash-header');
			const titleWrap = createEl(doc, 'div', 'tiddlypwa-trash-title-wrap');
			titleWrap.appendChild(createEl(doc, 'h3', 'tiddlypwa-trash-heading', 'Recycle Bin / Trash'));
			const summaryBadge = createEl(
				doc,
				'span',
				'tiddlypwa-trash-summary tiddlypwa-text-muted',
				`${this.items.length} item${this.items.length === 1 ? '' : 's'} (${formatBytes(totalBytes)})`,
			);
			summaryBadge.setAttribute('data-testid', 'trash-summary');
			titleWrap.appendChild(summaryBadge);
			header.appendChild(titleWrap);

			const headerActions = createEl(doc, 'div', 'tiddlypwa-trash-header-actions');
			const refreshBtn = createEl(doc, 'button', 'tc-btn-small tiddlypwa-trash-refresh-btn', 'Refresh');
			refreshBtn.setAttribute('type', 'button');
			refreshBtn.setAttribute('data-testid', 'trash-refresh-btn');
			refreshBtn.disabled = this.isLoading || this.isBusy;
			refreshBtn.addEventListener('click', () => {
				this.loadTrashItems();
			});
			headerActions.appendChild(refreshBtn);

			const emptyBtn = createEl(doc, 'button', 'tiddlypwa-btn-danger tiddlypwa-trash-empty-btn', 'Empty Trash');
			emptyBtn.setAttribute('type', 'button');
			emptyBtn.setAttribute('data-testid', 'trash-empty-btn');
			emptyBtn.disabled = !this.apiAvailable || this.items.length === 0 || this.isBusy;
			emptyBtn.addEventListener('click', () => {
				this.confirmEmptyAll = true;
				this.confirmPurgeHash = null;
				this.renderContent();
			});
			headerActions.appendChild(emptyBtn);
			header.appendChild(headerActions);
			root.appendChild(header);

			// Two-step Empty Trash confirmation banner
			if (this.confirmEmptyAll) {
				const confirmBar = createEl(doc, 'div', 'tiddlypwa-callout-danger tiddlypwa-trash-confirm-bar');
				confirmBar.setAttribute('data-testid', 'trash-empty-confirm-bar');
				confirmBar.setAttribute('role', 'alert');
				confirmBar.appendChild(
					createEl(
						doc,
						'span',
						'',
						`Permanently delete all ${this.items.length} trashed item${
							this.items.length === 1 ? '' : 's'
						}? This cannot be undone and propagates to synced devices.`,
					),
				);
				const confirmBtns = createEl(doc, 'div', 'tiddlypwa-trash-confirm-actions');
				const yesBtn = createEl(doc, 'button', 'tiddlypwa-btn-danger', 'Confirm Empty Trash');
				yesBtn.setAttribute('type', 'button');
				yesBtn.setAttribute('data-testid', 'trash-empty-confirm-btn');
				yesBtn.addEventListener('click', () => {
					this.handlePurge(undefined);
				});
				confirmBtns.appendChild(yesBtn);

				const cancelBtn = createEl(doc, 'button', 'tiddlypwa-btn-secondary', 'Cancel');
				cancelBtn.setAttribute('type', 'button');
				cancelBtn.setAttribute('data-testid', 'trash-empty-cancel-btn');
				cancelBtn.addEventListener('click', () => {
					this.confirmEmptyAll = false;
					this.renderContent();
				});
				confirmBtns.appendChild(cancelBtn);
				confirmBar.appendChild(confirmBtns);
				root.appendChild(confirmBar);
			}

			// Retention days control
			const configRow = createEl(doc, 'label', 'tiddlypwa-storage-control-row tiddlypwa-trash-retention-row');
			configRow.appendChild(
				createEl(
					doc,
					'span',
					'tiddlypwa-storage-control-label',
					'Trash retention window in days (0 disables soft-delete retention, max 90):',
				),
			);
			const retentionInput = doc.createElement('input');
			retentionInput.type = 'number';
			retentionInput.min = '0';
			retentionInput.max = String(MAX_RETENTION_DAYS);
			retentionInput.step = '1';
			retentionInput.className = 'tiddlypwa-storage-number-input';
			retentionInput.value = String(retentionDays);
			retentionInput.setAttribute('data-testid', 'trash-retention-days');
			retentionInput.addEventListener('change', () => {
				const parsed = Number(retentionInput.value);
				const clamped = Number.isFinite(parsed)
					? Math.min(MAX_RETENTION_DAYS, Math.max(0, Math.round(parsed)))
					: DEFAULT_RETENTION_DAYS;
				retentionInput.value = String(clamped);
				this.wiki.addTiddler({
					title: TRASH_RETENTION_DAYS_TITLE,
					text: String(clamped),
				});
				this.renderContent();
			});
			configRow.appendChild(retentionInput);
			root.appendChild(configRow);

			// Feedback callout
			if (this.feedbackMessage) {
				const calloutClass = this.feedbackKind === 'success'
					? 'tiddlypwa-callout-success'
					: this.feedbackKind === 'warning'
					? 'tiddlypwa-callout-warning'
					: 'tiddlypwa-callout-info';
				const feedback = createEl(doc, 'div', `${calloutClass} tiddlypwa-trash-feedback`);
				feedback.setAttribute('data-testid', 'trash-feedback');
				feedback.setAttribute('role', 'status');
				feedback.appendChild(createEl(doc, 'span', '', this.feedbackMessage));
				if (this.restoredLinkTitle) {
					const openLink = createEl(doc, 'a', 'tc-tiddlylink tiddlypwa-trash-open-link', ' Open tiddler');
					openLink.setAttribute('href', `#${encodeURIComponent(this.restoredLinkTitle)}`);
					const targetTitle = this.restoredLinkTitle;
					openLink.addEventListener('click', (evt) => this.navigateToTiddler(targetTitle, evt));
					feedback.appendChild(openLink);
				}
				root.appendChild(feedback);
			}

			// Search bar
			const searchWrap = createEl(doc, 'div', 'tiddlypwa-trash-search-wrap');
			const searchInput = doc.createElement('input');
			searchInput.type = 'search';
			searchInput.className = 'tiddlypwa-trash-search-input';
			searchInput.placeholder = 'Search deleted tiddlers by title, tag, or type...';
			searchInput.value = this.searchQuery;
			searchInput.setAttribute('aria-label', 'Search trashed tiddlers');
			searchInput.setAttribute('data-testid', 'trash-search-input');
			searchInput.addEventListener('input', () => {
				this.searchQuery = searchInput.value;
				this.renderContent();
			});
			searchWrap.appendChild(searchInput);
			root.appendChild(searchWrap);

			if (activeSearchFocused) {
				searchInput.focus();
				if (selectionStart !== null) {
					try {
						searchInput.setSelectionRange(selectionStart, selectionStart);
					} catch (_err) {
						// Ignore selection range errors on unsupported input types.
					}
				}
			}

			// Body states
			if (!this.apiAvailable) {
				const unavail = createEl(
					doc,
					'p',
					'tiddlypwa-text-muted',
					'Trash storage API is not available in this wiki session.',
				);
				unavail.setAttribute('data-testid', 'trash-unavailable');
				root.appendChild(unavail);
				return;
			}

			if (this.isLoading && this.items.length === 0) {
				root.appendChild(createEl(doc, 'p', 'tiddlypwa-text-muted', 'Loading trashed tiddlers...'));
				return;
			}

			if (this.items.length === 0) {
				const emptyMsg = retentionDays > 0
					? `Trash is empty. Deleted tiddlers are kept here for ${retentionDays} day${
						retentionDays === 1 ? '' : 's'
					} before their encrypted payloads are permanently stripped.`
					: 'Trash is empty. Soft-delete retention is currently disabled (0 days).';
				const emptyEl = createEl(doc, 'p', 'tiddlypwa-text-muted', emptyMsg);
				emptyEl.setAttribute('data-testid', 'trash-empty-state');
				root.appendChild(emptyEl);
				return;
			}

			const filtered = this.getFilteredItems();
			if (filtered.length === 0) {
				const noMatch = createEl(
					doc,
					'p',
					'tiddlypwa-text-muted',
					`No trashed tiddlers match "${this.searchQuery.trim()}".`,
				);
				noMatch.setAttribute('data-testid', 'trash-no-matches');
				root.appendChild(noMatch);
				return;
			}

			// Trash items list
			const listEl = createEl(doc, 'div', 'tiddlypwa-trash-list');
			listEl.setAttribute('data-testid', 'trash-list');

			for (const item of filtered) {
				const card = createEl(doc, 'div', 'tiddlypwa-trash-item');
				card.setAttribute('data-testid', 'trash-item');
				card.setAttribute('data-b64thash', item.b64thash);

				const itemTop = createEl(doc, 'div', 'tiddlypwa-trash-item-top');
				const info = createEl(doc, 'div', 'tiddlypwa-trash-item-info');

				const titleRow = createEl(doc, 'div', 'tiddlypwa-trash-item-title-row');
				titleRow.appendChild(createEl(doc, 'strong', 'tiddlypwa-trash-item-title', item.title || '(Untitled)'));
				titleRow.appendChild(createEl(doc, 'code', 'tiddlypwa-trash-item-type', item.type || 'text/vnd.tiddlywiki'));
				info.appendChild(titleRow);

				const expiryText = formatExpiryRemaining(item.expiresAt, nowMs);
				const metaParts = [
					`Deleted ${formatTimestamp(item.deletedAt)}`,
					formatBytes(item.byteSize),
				];
				if (expiryText) metaParts.push(expiryText);
				if (item.bodyStripped) metaParts.push('only metadata retained (binary body >512 KiB omitted)');
				info.appendChild(createEl(doc, 'div', 'tiddlypwa-trash-item-meta tiddlypwa-text-muted', metaParts.join(' | ')));

				if (item.bodyStripped) {
					const strippedNote = createEl(
						doc,
						'div',
						'tiddlypwa-trash-item-note tiddlypwa-text-muted',
						'Only metadata was retained because the binary body exceeded 512 KiB. Restore is unavailable; inspect/copy metadata via Preview or permanently delete.',
					);
					strippedNote.setAttribute('data-testid', 'trash-body-stripped-note');
					info.appendChild(strippedNote);
				}

				const tags = normalizeTags(item.tags);
				if (tags.length > 0) {
					const tagRow = createEl(doc, 'div', 'tiddlypwa-trash-item-tags');
					for (const tag of tags) {
						tagRow.appendChild(createEl(doc, 'span', 'tc-tag-label tiddlypwa-trash-tag', tag));
					}
					info.appendChild(tagRow);
				}
				itemTop.appendChild(info);

				const actions = createEl(doc, 'div', 'tiddlypwa-trash-item-actions');
				const isPreviewOpen = this.previewHash === item.b64thash;
				const previewBtn = createEl(
					doc,
					'button',
					'tc-btn-small tiddlypwa-trash-preview-btn',
					isPreviewOpen ? 'Hide Preview' : 'Preview',
				);
				previewBtn.setAttribute('type', 'button');
				previewBtn.setAttribute('data-testid', 'trash-preview-btn');
				previewBtn.disabled = this.isBusy;
				previewBtn.addEventListener('click', () => {
					this.handleTogglePreview(item);
				});
				actions.appendChild(previewBtn);

				const restoreBtn = createEl(doc, 'button', 'tiddlypwa-btn-primary tiddlypwa-trash-restore-btn', 'Restore');
				restoreBtn.setAttribute('type', 'button');
				restoreBtn.setAttribute('data-testid', 'trash-restore-btn');
				restoreBtn.disabled = this.isBusy || Boolean(item.bodyStripped);
				if (item.bodyStripped) {
					restoreBtn.setAttribute(
						'title',
						'Restore unavailable: only metadata was retained (binary body exceeded 512 KiB cap).',
					);
				}
				restoreBtn.addEventListener('click', () => {
					this.handleRestore(item, false);
				});
				actions.appendChild(restoreBtn);

				const copyBtn = createEl(
					doc,
					'button',
					'tiddlypwa-btn-secondary tiddlypwa-trash-restore-copy-btn',
					'Restore as Copy',
				);
				copyBtn.setAttribute('type', 'button');
				copyBtn.setAttribute('data-testid', 'trash-restore-copy-btn');
				copyBtn.disabled = this.isBusy || Boolean(item.bodyStripped);
				if (item.bodyStripped) {
					copyBtn.setAttribute(
						'title',
						'Restore as Copy unavailable: only metadata was retained (binary body exceeded 512 KiB cap).',
					);
				}
				copyBtn.addEventListener('click', () => {
					this.handleRestore(item, true);
				});
				actions.appendChild(copyBtn);

				const delBtn = createEl(doc, 'button', 'tiddlypwa-btn-danger tiddlypwa-trash-delete-btn', 'Delete Forever');
				delBtn.setAttribute('type', 'button');
				delBtn.setAttribute('data-testid', 'trash-delete-btn');
				delBtn.disabled = this.isBusy;
				delBtn.addEventListener('click', () => {
					this.confirmPurgeHash = item.b64thash;
					this.confirmEmptyAll = false;
					this.renderContent();
				});
				actions.appendChild(delBtn);

				itemTop.appendChild(actions);
				card.appendChild(itemTop);

				// Inline collision prompt if restore collided
				if (this.conflictHash === item.b64thash) {
					const conflictBar = createEl(doc, 'div', 'tiddlypwa-callout-warning tiddlypwa-trash-conflict-bar');
					conflictBar.setAttribute('data-testid', 'trash-conflict-bar');
					conflictBar.appendChild(
						createEl(
							doc,
							'span',
							'',
							`"${this.conflictTitle || item.title}" already exists in your wiki. Restore as a copy instead?`,
						),
					);
					const resolveCopyBtn = createEl(doc, 'button', 'tiddlypwa-btn-primary', 'Restore as Copy');
					resolveCopyBtn.setAttribute('type', 'button');
					resolveCopyBtn.addEventListener('click', () => {
						this.handleRestore(item, true);
					});
					conflictBar.appendChild(resolveCopyBtn);
					card.appendChild(conflictBar);
				}

				// Inline delete-forever confirmation
				if (this.confirmPurgeHash === item.b64thash) {
					const itemConfirm = createEl(doc, 'div', 'tiddlypwa-callout-danger tiddlypwa-trash-confirm-bar');
					itemConfirm.setAttribute('data-testid', 'trash-item-confirm-bar');
					itemConfirm.appendChild(
						createEl(doc, 'span', '', `Permanently delete "${item.title || '(Untitled)'}"? This cannot be undone.`),
					);
					const confirmBtns = createEl(doc, 'div', 'tiddlypwa-trash-confirm-actions');
					const yesDelBtn = createEl(doc, 'button', 'tiddlypwa-btn-danger', 'Confirm Delete');
					yesDelBtn.setAttribute('type', 'button');
					yesDelBtn.setAttribute('data-testid', 'trash-item-confirm-btn');
					yesDelBtn.addEventListener('click', () => {
						this.handlePurge([item.b64thash]);
					});
					confirmBtns.appendChild(yesDelBtn);

					const cancelDelBtn = createEl(doc, 'button', 'tiddlypwa-btn-secondary', 'Cancel');
					cancelDelBtn.setAttribute('type', 'button');
					cancelDelBtn.addEventListener('click', () => {
						this.confirmPurgeHash = null;
						this.renderContent();
					});
					confirmBtns.appendChild(cancelDelBtn);
					itemConfirm.appendChild(confirmBtns);
					card.appendChild(itemConfirm);
				}

				// Lazy preview drawer
				if (isPreviewOpen) {
					card.appendChild(this.renderPreviewDrawer(doc, item));
				}

				listEl.appendChild(card);
			}

			root.appendChild(listEl);
		}

		/**
		 * Renders the widget container into the DOM and loads Trash items asynchronously.
		 * @param {HTMLElement} parent - Parent container element.
		 * @param {Node | null} nextSibling - Reference sibling node.
		 */
		render(parent, nextSibling) {
			this.parentDomNode = parent;
			this.computeAttributes();
			this.execute();

			const doc = this.document;
			const root = createEl(doc, 'div', 'tiddlypwa-trash-widget');
			root.setAttribute('data-testid', 'trash-widget-root');
			root.appendChild(createEl(doc, 'div', 'tiddlypwa-text-muted', 'Loading trashed tiddlers...'));

			this.rootEl = root;
			parent.insertBefore(root, nextSibling);
			this.domNodes.push(root);

			this.loadTrashItems();
		}

		/**
		 * Selectively refreshes when Trash count or retention configuration changes.
		 * @param {Record<string, unknown>} changedTiddlers - Map of changed tiddler titles.
		 * @returns {boolean}
		 */
		refresh(changedTiddlers) {
			if (changedTiddlers[STATUS_TRASH_COUNT_TITLE] || changedTiddlers[TRASH_RETENTION_DAYS_TITLE]) {
				if (this.rootEl) {
					this.loadTrashItems();
				} else {
					this.refreshSelf();
				}
				return true;
			}
			return false;
		}
	}

	exports['tiddlypwa-trash'] = TrashWidget;
})();
