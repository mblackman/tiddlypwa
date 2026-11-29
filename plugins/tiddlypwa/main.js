/*\
title: $:/plugins/mblackman/tiddlypwa/main.js
type: application/javascript
module-type: syncadaptor

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
/// <reference types="npm:tw5-typed" />
(function () {
	'use strict';

	if (!$tw.browser) return;

	// Do this early to make it work on login screen too
	if ('serviceWorker' in navigator) {
		navigator.serviceWorker.addEventListener('message', (evt) => {
			if (evt.data?.op == 'refresh') {
				$tw.wiki.addTiddler({ title: '$:/status/TiddlyPWAUpdateAvailable', text: 'yes' });
			} else if (evt.data?.op === 'push-click') {
				$tw.syncadaptor?.handleServiceWorkerPushClick?.(evt.data.clickEvent);
			} else if (evt.data?.op === 'capture-staged') {
				$tw.syncadaptor?.handleServiceWorkerCaptureStaged?.(evt.data);
			}
		});
	}

	// Patch this to make upgrading core by drag&drop reflect the version number in generated html
	$tw.utils.extractVersionInfo = () => $tw.wiki.getTiddler('$:/core')?.fields?.version || '';
	Object.defineProperty($tw, 'version', { get: $tw.utils.extractVersionInfo });

	// Allow re-importing/updating a plugin with the same version number during drag&drop imports,
	// while still suppressing older versions.
	if ($tw.modules?.titles?.['$:/core/modules/upgraders/plugins.js']) {
		try {
			const pluginUpgrader = require('$:/core/modules/upgraders/plugins.js');
			const origUpgrade = pluginUpgrader.upgrade;
			if (typeof origUpgrade === 'function') {
				pluginUpgrader.upgrade = function (wiki, titles, tiddlers) {
					const origCheckVersions = $tw.utils.checkVersions;
					$tw.utils.checkVersions = (vA, vB) => $tw.utils.compareVersions(vA, vB) === 1;
					try {
						return origUpgrade.call(this, wiki, titles, tiddlers);
					} finally {
						$tw.utils.checkVersions = origCheckVersions;
					}
				};
			}
		} catch (e) {
			console.warn('Could not patch plugin upgrader:', e);
		}
	}

	// Patch this to direct all actual plugins into the app wiki saving process,
	// while ignoring internal pseudo-plugins ($:/temp/info-plugin) and import payloads.
	const origDoesPluginRequireReload = $tw.wiki.doesPluginRequireReload;
	$tw.wiki.doesPluginRequireReload = function (title) {
		if (title === '$:/temp/info-plugin' || (typeof title === 'string' && title.startsWith('$:/temp/'))) {
			return false;
		}
		const tiddler = this.getTiddler(title);
		if (tiddler && tiddler.fields.type === 'application/json' && tiddler.fields['plugin-type']) {
			if (tiddler.fields['plugin-type'] === 'import' || tiddler.fields['plugin-type'] === 'info') {
				return false;
			}
			// In TiddlyPWA, plugins, themes, and languages cannot be synced via IndexedDB/server;
			// they must be saved into the app HTML file. Thus all genuine plugins require reload.
			return true;
		}
		if (tiddler && tiddler.fields.type === 'application/javascript' && tiddler.fields['module-type']) {
			if (tiddler.fields['module-type'] === 'pwa-watcher') {
				return false;
			}
			return true;
		}
		return origDoesPluginRequireReload ? origDoesPluginRequireReload.call(this, title) : false;
	};

	$tw.wiki.doesPluginInfoRequireReload = (x) => {
		if (!x || typeof x !== 'object' || !('tiddlers' in x)) return false;
		if (x['plugin-type'] === 'import' || x['plugin-type'] === 'info') return false;
		return true;
	};

	// As of mid 2023 only Firefox has this natively
	if (typeof ReadableStream === 'function' && !ReadableStream.prototype[Symbol.asyncIterator]) {
		ReadableStream.prototype[Symbol.asyncIterator] = async function* () {
			const reader = this.getReader();
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) return;
					yield value;
				}
			} finally {
				reader.releaseLock();
			}
		};
	}

	const knownErrors = {
		EAUTH: 'Wrong password, salt, and/or sync token',
		EPROTO: 'Protocol incompatibility',
		ETIMESYNC: 'The current time is too different between the server and the device',
		EDEVICEREVOKED: 'This device has been revoked (EDEVICEREVOKED)',
		EFORBIDDEN:
			'Plugin or app uploads are disabled on this server (check ALLOW_PLUGIN_UPLOAD / ALLOW_CUSTOM_APP_UPLOAD)',
		ETOOLARGE: 'Upload rejected: payload exceeds the server size limit (ETOOLARGE)',
	};

	const PROTECTED_APP_PLUGIN_TITLES = new Set([
		'$:/core',
		'$:/plugins/mblackman/tiddlypwa',
		'$:/plugins/mblackman/web-app-manifest',
		'$:/plugins/valpackett/tiddlypwa',
		'$:/plugins/valpackett/web-app-manifest',
		'$:/library/sjcl.js',
	]);

	const utfenc = new TextEncoder('utf-8');
	const { b64enc, b64encSync, b64urlEnc, b64dec, encodeData, encodeBinaryBytes, decodeData, decodeDataToBytes } =
		require(
			'$:/plugins/mblackman/tiddlypwa/encoding.js',
		);
	const { BootstrapModal } = require('$:/plugins/mblackman/tiddlypwa/bootstrap.js');
	const cryptoEnvelope = require('$:/plugins/mblackman/tiddlypwa/crypto_envelope.js');
	let defaultMergeEngine = null;
	try {
		const mod = require('$:/plugins/mblackman/tiddlypwa/merge_engine.js');
		if (mod && typeof mod.mergeTiddler === 'function') {
			defaultMergeEngine = mod;
		}
	} catch (_e) {
		defaultMergeEngine = null;
	}
	let tabCoordMod = null;
	try {
		const mod = require('$:/plugins/mblackman/tiddlypwa/tab_coord.js');
		if (mod && typeof mod.TabCoordinator === 'function' && typeof mod.SseClient === 'function') {
			tabCoordMod = mod;
		}
	} catch (_e) {
		tabCoordMod = null;
	}
	let vaultLockMod = null;
	try {
		const mod = require('$:/plugins/mblackman/tiddlypwa/vault_lock.js');
		if (mod && typeof mod.VaultLockController === 'function' && typeof mod.parseAutoLockConfig === 'function') {
			vaultLockMod = mod;
		}
	} catch (_e) {
		vaultLockMod = null;
	}
	let wakeLockMod = null;
	try {
		const mod = require('$:/plugins/mblackman/tiddlypwa/wake_lock.js');
		if (mod && typeof mod.createWakeLockController === 'function') {
			wakeLockMod = mod;
		}
	} catch (_e) {
		wakeLockMod = null;
	}
	let badgeMod = null;
	try {
		const mod = require('$:/plugins/mblackman/tiddlypwa/badge.js');
		if (mod && typeof mod.updateAppBadge === 'function' && typeof mod.buildSyncBadgeMessage === 'function') {
			badgeMod = mod;
		}
	} catch (_e) {
		badgeMod = null;
	}
	let shareLinkMod = null;
	try {
		const mod = require('$:/plugins/mblackman/tiddlypwa/share_link.js');
		if (mod && typeof mod.createShareLink === 'function' && typeof mod.deriveShareMetaKey === 'function') {
			shareLinkMod = mod;
		}
	} catch (_e) {
		shareLinkMod = null;
	}
	const TRASH_BINARY_MAX_BYTES = 512 * 1024;
	const DEFAULT_TRASH_RETENTION_DAYS = 30;
	const MAX_TRASH_RETENTION_DAYS = 90;
	const TRASH_DAY_MS = 24 * 60 * 60 * 1000;
	const PRESERVE_DRAFTS_SESSION_KEY = 'tiddlypwa:preserve-drafts';
	const LOCKED_REASON_SESSION_KEY = 'tiddlypwa:locked-reason';
	const KEEPALIVE_MAX_BYTES = 60 * 1024;
	const WAKE_LOCK_BULK_SYNC_THRESHOLD = 20;

	function isEphemeralTitleForTrash(title) {
		if (typeof title !== 'string' || !title) return true;
		return (
			title.startsWith('$:/temp/') ||
			title.startsWith('$:/state/') ||
			title.startsWith('$:/status/') ||
			title.startsWith("Draft of '")
		);
	}
	let blobCacheMod = null;
	try {
		const mod = require('$:/plugins/mblackman/tiddlypwa/blob_cache.js');
		if (
			mod &&
			typeof mod.BlobLruCache === 'function' &&
			typeof mod.processInChunks === 'function' &&
			typeof mod.isLazyBlobCandidate === 'function'
		) {
			blobCacheMod = mod;
		}
	} catch (_e) {
		blobCacheMod = null;
	}
	if (!blobCacheMod) {
		const FALLBACK_LAZY_THRESHOLD = 64 * 1024;
		const FALLBACK_CACHE_MAX_BYTES = 32 * 1024 * 1024;
		const fallbackIsBinaryMimeType = (type) => {
			if (typeof type !== 'string') return false;
			const mime = type.toLowerCase().split(';')[0].trim();
			if (!mime || mime.startsWith('text/') || mime === 'image/svg+xml') return false;
			return (
				mime.startsWith('image/') ||
				mime.startsWith('audio/') ||
				mime.startsWith('video/') ||
				mime.startsWith('font/') ||
				mime === 'application/pdf' ||
				mime === 'application/octet-stream'
			);
		};
		const fallbackEstimateByteSize = (fields) => {
			if (!fields || typeof fields !== 'object') return 0;
			if (typeof fields._blob_size === 'number' && Number.isFinite(fields._blob_size)) return fields._blob_size;
			if (typeof fields._blob_size === 'string' && fields._blob_size.trim() !== '') {
				const n = Number(fields._blob_size);
				if (Number.isFinite(n) && n >= 0) return n;
			}
			if (typeof fields.byteSize === 'number' && Number.isFinite(fields.byteSize)) return fields.byteSize;
			if (typeof fields.text === 'string') return fields.text.length;
			return 0;
		};
		class FallbackBlobLruCache {
			constructor({ maxBytes = FALLBACK_CACHE_MAX_BYTES } = {}) {
				this.maxBytes = maxBytes;
				this.entries = new Map();
				this.totalBytes = 0;
				this.hits = 0;
				this.misses = 0;
			}
			get(key) {
				const entry = this.entries.get(key);
				if (!entry) {
					this.misses += 1;
					return undefined;
				}
				this.hits += 1;
				this.entries.delete(key);
				this.entries.set(key, entry);
				return entry.value;
			}
			set(key, value, byteSize) {
				const size = typeof byteSize === 'number' && Number.isFinite(byteSize) && byteSize >= 0
					? Math.floor(byteSize)
					: 0;
				if (this.entries.has(key)) {
					this.totalBytes -= this.entries.get(key).byteSize;
					this.entries.delete(key);
				}
				if (size > this.maxBytes) return false;
				while (this.totalBytes + size > this.maxBytes && this.entries.size > 0) {
					const oldestKey = this.entries.keys().next().value;
					const oldest = this.entries.get(oldestKey);
					this.entries.delete(oldestKey);
					if (oldest) this.totalBytes -= oldest.byteSize;
				}
				this.entries.set(key, { value, byteSize: size });
				this.totalBytes += size;
				return true;
			}
			delete(key) {
				const existing = this.entries.get(key);
				if (!existing) return false;
				this.entries.delete(key);
				this.totalBytes -= existing.byteSize;
				return true;
			}
			clear() {
				const clearedEntries = this.entries.size;
				const freedBytes = this.totalBytes;
				this.entries.clear();
				this.totalBytes = 0;
				return { clearedEntries, freedBytes };
			}
			getStats() {
				return {
					entries: this.entries.size,
					totalBytes: this.totalBytes,
					maxBytes: this.maxBytes,
					hits: this.hits,
					misses: this.misses,
				};
			}
		}
		blobCacheMod = {
			DEFAULT_LAZY_BLOB_THRESHOLD: FALLBACK_LAZY_THRESHOLD,
			DEFAULT_BLOB_CACHE_MAX_BYTES: FALLBACK_CACHE_MAX_BYTES,
			BlobLruCache: FallbackBlobLruCache,
			isBinaryMimeType: fallbackIsBinaryMimeType,
			estimateTiddlerByteSize: fallbackEstimateByteSize,
			isLazyBlobCandidate: (fields, threshold = FALLBACK_LAZY_THRESHOLD) => {
				if (!fields || typeof fields !== 'object') return false;
				if (
					typeof fields.title === 'string' && (fields.title.startsWith('$:') || fields.title.startsWith("Draft of '"))
				) {
					return false;
				}
				if (fields['draft.of']) return false;
				if (!fallbackIsBinaryMimeType(fields.type)) return false;
				return fallbackEstimateByteSize(fields) >= threshold;
			},
			processInChunks: async (items, workerFn, options = {}) => {
				const results = new Array(items.length);
				const chunkSize = Math.max(1, options.chunkSize || 32);
				for (let i = 0; i < items.length; i += chunkSize) {
					const slice = items.slice(i, i + chunkSize);
					const vals = await Promise.all(slice.map((item, idx) => workerFn(item, i + idx)));
					for (let j = 0; j < vals.length; j++) results[i + j] = vals[j];
					if (typeof options.onChunkProgress === 'function') {
						options.onChunkProgress(Math.min(items.length, i + chunkSize), items.length);
					}
				}
				return results;
			},
		};
	}
	const {
		DEFAULT_LAZY_BLOB_THRESHOLD,
		DEFAULT_BLOB_CACHE_MAX_BYTES,
		BlobLruCache,
		processInChunks,
		isLazyBlobCandidate,
		isBinaryMimeType,
		estimateTiddlerByteSize,
	} = blobCacheMod;

	/**
	 * @typedef {Object} EncryptedTiddlerRecord
	 * @property {ArrayBuffer} thash HMAC-SHA-256 title hash (IndexedDB primary key)
	 * @property {Uint8Array|undefined} iv 12-byte AES-GCM IV for tiddler metadata JSON
	 * @property {ArrayBuffer|undefined} ct AES-GCM ciphertext for tiddler metadata JSON
	 * @property {Uint8Array|undefined} [sbiv] 12-byte AES-GCM IV for separate body ciphertext
	 * @property {ArrayBuffer|undefined} [sbct] AES-GCM ciphertext for separate body or binary payload
	 * @property {Date} mtime Local modification timestamp used for sync ordering
	 * @property {boolean} [deleted] Tombstone flag for deleted tiddlers
	 * @property {Date|null} [baseMtime] Last synced server mtime for conflict detection
	 * @property {{ iv: Uint8Array, ct: ArrayBuffer, sbiv?: Uint8Array, sbct?: ArrayBuffer }|undefined} [baseEnc] Encrypted common-ancestor snapshot captured on local divergence and pruned on clean sync/resolution
	 * @property {Record<string, { baseMtime: string|Date|null }>} [serverSyncState] Per-server sync watermarks
	 */

	/**
	 * @typedef {Object} SyncServerRecord
	 * @property {string} url Sync endpoint URL
	 * @property {string} token Per-wiki sync token
	 * @property {Date|string} [lastSync] Last completed sync watermark
	 */

	/**
	 * @typedef {Object} BiometricSessionRecord
	 * @property {'biometric_prf'} mode
	 * @property {ArrayBuffer} credId WebAuthn credential rawId
	 * @property {Uint8Array} prfSalt 32-byte PRF evaluation salt
	 * @property {Uint8Array} iv 12-byte AES-GCM IV wrapping basebits
	 * @property {ArrayBuffer} ciphertext AES-GCM encrypted master basebits
	 * @property {Date} createdAt
	 */

	/**
	 * @typedef {Object} VerifyAuthResult
	 * @property {boolean} ok
	 * @property {string} [reason]
	 * @property {unknown} [error]
	 */

	/**
	 * Wrap an IndexedDB request in a Promise.
	 * @template T
	 * @param {IDBRequest<T>} req
	 * @returns {Promise<T>}
	 */
	function adb(req) {
		return new Promise((resolve, reject) => {
			req.onerror = (evt) => {
				if (typeof evt.preventDefault === 'function') {
					evt.preventDefault();
				}
				reject(evt.target.error);
			};
			req.onsuccess = (evt) => resolve(evt.target.result);
		});
	}

	/**
	 * Async generator over an IndexedDB cursor request.
	 * WARNING! DO NOT INTERMIX WITH OTHER AWAITS!
	 * @param {IDBRequest<IDBCursorWithValue|null>} req
	 * @returns {AsyncGenerator<any, void, unknown>}
	 */
	async function* adbiter(req) {
		let res, rej;
		let cursor = await new Promise((resolve, reject) => {
			res = resolve;
			rej = reject;
			req.onerror = (evt) => rej(evt.target.error);
			req.onsuccess = (evt) => res(evt.target.result);
		});
		while (cursor) {
			yield cursor.value;
			const nextPromise = new Promise((resolve, reject) => {
				res = resolve;
				rej = reject;
			});
			cursor.continue();
			cursor = await nextPromise;
		}
	}

	function formatBytes(bytes) {
		if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 bytes';
		const sizes = ['bytes', '~KiB', '~MiB', '~GiB', '~TiB'];
		const i = Math.min(sizes.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(1024))));
		return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + sizes[i];
	}

	function arrayEq(a, b) {
		const av = new Uint8Array(a);
		const bv = new Uint8Array(b);
		if (av.byteLength !== bv.byteLength) return false;
		return av.every((val, i) => val === bv[i]);
	}

	function isCurrentUrl(url) {
		try {
			const u = new URL(url, location.origin);
			return u.origin === location.origin && u.pathname === location.pathname;
		} catch (_e) {
			return url === `${location.origin}${location.pathname}${location.search}`;
		}
	}

	function isDraftTiddler(tid) {
		if (!tid) return false;
		if (typeof tid.isDraft === 'function' && tid.isDraft()) return true;
		const fields = tid.fields || tid;
		if (fields['draft.of']) return true;
		if (typeof fields.title === 'string' && fields.title.startsWith("Draft of '")) return true;
		return false;
	}

	function isSkinnyFields(fields) {
		if (!fields || typeof fields !== 'object') return false;
		return Object.prototype.hasOwnProperty.call(fields, '_is_skinny') &&
			fields._is_skinny !== false &&
			fields._is_skinny !== undefined;
	}

	class FetchError extends Error {
		constructor(cause) {
			super('fetch failed');
			this.cause = cause;
			this.name = 'FetchError';
		}
	}

	class PWAStorage {
		supportsLazyLoading = true;
		modal = new BootstrapModal();
		// Resolved once stored tiddlers are loaded (or interactive UI is needed); boot-gate.js waits on it
		// before letting the core "story" and "render" startup tasks run.
		bootReleased = false;
		bootGate = new Promise((resolve) => {
			this._resolveBootGate = resolve;
		});

		releaseBoot() {
			if (this.bootReleased) return;
			this.bootReleased = true;
			this._resolveBootGate();
		}

		constructor(options) {
			this.wiki = options.wiki;
			this.mergeEngine = options.mergeEngine || defaultMergeEngine;
			this.tiddlersInFile = new Set(this.wiki.getTiddlers({ includeSystem: true }));
			this.logger = new $tw.utils.Logger('tiddlypwa-storage');
			this.monitorTimeout = 2000;
			this.modifiedQueue = new Set();
			this.deletedQueue = new Set();
			this.ackedPatchIds = new Set();
			this.appliedPatchIds = new Set();
			this.blobRegistry = new Map();
			this.titleBlobUrls = new Map();
			this.savedBlobSha = new Map();
			this.blobCache = new BlobLruCache({ maxBytes: DEFAULT_BLOB_CACHE_MAX_BYTES });
			this.binaryByteSizes = new Map();
			this.titleToHashB64 = new Map();
			this.hashB64ToTitle = new Map();
			this.titleToHashBuf = new Map();
			this.storageInfoTimer = null;
			this.lastSyncError = '';
			this.lastServerCount = 0;
			this.lastUnsyncedCount = 0;
			this.syncedRuleSchedules = new Map();
			this.ruleSchedulesLoaded = false;
			this.syncedWatchers = new Map();
			this.watchersLoaded = false;
			this.tabCoord = null;
			this.tabCoordUnsub = null;
			this.tabCoordClientId = '';
			this.sseClient = null;
			this.isRealtimeLeader = false;
			this.realtimeState = '';
			this.realtimePullTimer = null;
			this.vaultLock = null;
			this._isLockingVault = false;
			this.pendingBiometricStep2 = null;
			this.unreadPushCount = 0;
			this.wakeLock = wakeLockMod ? wakeLockMod.createWakeLockController({ wiki: this.wiki }) : null;
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWABadgeSupported',
				text: badgeMod?.isAppBadgeSupported?.() ? 'yes' : 'no',
			});
			this.changesChannel = new BroadcastChannel(`tiddlypwa-changes:${location.pathname}`);
			this.changesChannel.onmessage = async (evt) => {
				this.logger.log('Change from another tab');
				if (evt.data.del) {
					this.deletedQueue.add(evt.data.title);
				} else {
					const changedTitle = evt.data.title;
					const draftTitle = this.wiki.findDraft?.(changedTitle) || `Draft of '${changedTitle}'`;
					if (changedTitle && this.wiki.tiddlerExists(draftTitle) && this.db && this.mackey && this.enckeys) {
						try {
							const remoteTid = await this._loadTiddler(changedTitle);
							if (remoteTid) {
								this.checkDraftCollision(changedTitle, remoteTid, new Date());
							}
						} catch (e) {
							console.warn('Could not check cross-tab draft collision:', e);
						}
					}
					this.modifiedQueue.add(changedTitle);
				}
				$tw.syncer.syncFromServer(); // "server" being our local DB
				clearTimeout(this.tabChangesReflTimer);
				this.tabChangesReflTimer = setTimeout(() => {
					this.reflectSyncServers();
					this.reflectStorageInfo();
				}, 2000);
			};
			this.serversChannel = new BroadcastChannel(`tiddlypwa-servers:${location.pathname}`);
			this.serversChannel.onmessage = (_evt) => {
				this.reflectSyncServers();
			};
			this.sessionChannel = new BroadcastChannel(`tiddlypwa-session:${location.pathname}`);
			this.sessionChannel.onmessage = (evt) => {
				const payload = typeof evt.data === 'object' && evt.data !== null
					? evt.data
					: { remembered: Boolean(evt.data), biometric: false };
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWARemembered',
					text: payload.remembered ? 'yes' : 'no',
				});
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricConfigured',
					text: payload.biometric ? 'yes' : 'no',
				});
				if (!payload.biometric) {
					this.biometricSession = null;
				}
			};

			this.wiki.addEventListener('change', (changes) => {
				if (changes['$:/temp/TiddlyPWAPairIncludeKey']) {
					this.updatePairUrl();
				}
				if (
					changes['$:/SiteTitle'] ||
					changes['$:/SiteSubtitle'] ||
					changes['$:/palette'] ||
					changes['$:/status/TiddlyPWABiometricConfigured'] ||
					changes['$:/config/TiddlyPWA/Capture/AllowLockedCapture']
				) {
					this.reflectSplashCache();
				}
				if (changes['$:/state/TiddlyPWA/WakeLockPinned']) {
					this.syncWakeLockPin();
				}
				if (
					changes['$:/config/TiddlyPWA/BadgeEnabled'] ||
					changes['$:/config/TiddlyPWA/BadgeIncludeUnsynced'] ||
					changes['$:/config/TiddlyPWA/BadgeSources']
				) {
					this.syncAppBadge();
				}
				if (changes['$:/config/TiddlyPWA/RealtimeSync']) {
					if (!this.isRealtimeSyncEnabled()) {
						this.stopRealtimeMonitor('disabled');
					} else if (this.db) {
						this.startRealtimeMonitor();
					}
				}
				if (changes['$:/config/TiddlyPWA/LazyBlobEnabled'] || changes['$:/config/TiddlyPWA/LazyBlobThresholdKB']) {
					this.reflectStorageInfo();
				}
				if (
					changes['$:/config/TiddlyPWA/AutoLockIdleMinutes'] ||
					changes['$:/config/TiddlyPWA/AutoLockOnBackgroundSeconds'] ||
					changes['$:/config/TiddlyPWA/PrivacyVeilEnabled'] ||
					changes['$:/config/TiddlyPWA/PrivacyVeilOnBlur']
				) {
					this.syncVaultLockConfig();
				}
				if (changes['$:/config/TiddlyPWA/TrashRetentionDays']) {
					this.updateTrashCount().catch(() => {});
				}
				if (this.isReady()) {
					const hasRelevantChange = Object.keys(changes).some((title) =>
						title !== '$:/StoryList' &&
						title !== '$:/HistoryList' &&
						!title.startsWith('$:/state/') &&
						!title.startsWith('$:/status/') &&
						!title.startsWith('$:/temp/') &&
						!title.startsWith("Draft of '")
					);
					if (hasRelevantChange) {
						this.scheduleNotificationRuleSync();
						this.scheduleWatcherSync();
					}
				}
			});

			this.wiki.addTiddler({ title: '$:/status/TiddlyPWAOrigin', text: location.origin });

			this.wiki.addTiddler({ title: '$:/status/TiddlyPWAOnline', text: navigator.onLine ? 'yes' : 'no' });
			globalThis.addEventListener(
				'offline',
				(_evt) => {
					this.wiki.addTiddler({ title: '$:/status/TiddlyPWAOnline', text: 'no' });
					this.updateSyncUiStatus();
				},
			);
			globalThis.addEventListener(
				'online',
				(_evt) => {
					this.wiki.addTiddler({ title: '$:/status/TiddlyPWAOnline', text: 'yes' });
					this.updateSyncUiStatus();
					if (this.db) {
						clearTimeout(this.wakeTimer);
						this.wakeTimer = setTimeout(() => {
							this.backgroundSync();
							this.startRealtimeMonitor();
						}, 1500);
					}
				},
			);

			const flushPendingSync = () => {
				this.markPreserveDraftsIfOpen();
				if (!this.isReady() || !navigator.onLine) return;
				try {
					$tw.syncer?.processTaskQueue?.();
				} catch (_e) { /* ignore syncer flush error during teardown */ }
				clearTimeout(this.ruleSyncTimer);
				this.syncNotificationRules().catch(() => {});
				if (this.syncTimer || ($tw.syncer && Object.keys($tw.syncer.taskQueue || {}).length > 0)) {
					clearTimeout(this.syncTimer);
					this.syncTimer = null;
					this.sync(false, { keepalive: true });
				}
			};
			document.addEventListener('visibilitychange', (_evt) => {
				if (document.visibilityState === 'visible') {
					if (this.isReady()) {
						this.syncAppBadge({ clearUnreadPush: true });
					}
					clearTimeout(this.visibilityTimer);
					this.visibilityTimer = setTimeout(() => {
						this.backgroundSync();
						if (this.db && this.isRealtimeSyncEnabled() && !this.startedMonitor) {
							this.startRealtimeMonitor();
						}
					}, 1000);
				} else if (document.visibilityState === 'hidden') {
					flushPendingSync();
				}
			});
			globalThis.addEventListener('focus', () => {
				if (this.isReady()) {
					this.syncAppBadge({ clearUnreadPush: true });
				}
			});
			const cleanupOnUnload = () => {
				flushPendingSync();
				clearTimeout(this.realtimePullTimer);
				this.realtimePullTimer = null;
				this.startedMonitor = false;
				this.isRealtimeLeader = false;
				if (this.sseClient) {
					this.sseClient.disconnect();
					this.sseClient = null;
				}
				if (this.tabCoordUnsub) {
					this.tabCoordUnsub();
					this.tabCoordUnsub = null;
				}
				if (this.tabCoord) {
					this.tabCoord.close();
					this.tabCoord = null;
				}
				if (this.vaultLock) {
					this.vaultLock.stop();
					this.vaultLock = null;
				}
				if (this.wakeLock) {
					this.wakeLock.destroy().catch(() => {});
					this.wakeLock = null;
				}
			};
			globalThis.addEventListener('pagehide', cleanupOnUnload);
			globalThis.addEventListener('unload', cleanupOnUnload);

			$tw.rootWidget.addEventListener('tiddlypwa-remember', (_evt) => {
				if (!confirm('Are you sure you want to remember the password?')) {
					return;
				}
				this.db.transaction('session', 'readwrite').objectStore('session').put({
					enckeys: this.enckeys,
					mackey: this.mackey,
					pushKey: this.pushKey,
					deviceMetaKey: this.deviceMetaKey,
					shareMetaKey: this.shareMetaKey,
					watcherSignKey: this.watcherSignKey,
					watcherPubKeyB64: this.watcherPubKeyB64,
				})
					.onsuccess = (
						_evt,
					) => {
						this.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'yes' });
						this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'no' });
						this.biometricSession = null;
						$tw.notifier.display('$:/plugins/mblackman/tiddlypwa/notif-remembered');
						this.sessionChannel.postMessage({ remembered: true, biometric: false });
					};
			});

			$tw.rootWidget.addEventListener('tiddlypwa-forget', (_evt) => {
				this.db.transaction('session', 'readwrite').objectStore('session').openCursor().onsuccess = (evt) => {
					const cursor = evt.target.result;
					if (cursor) {
						cursor.delete();
						cursor.continue();
					}
				};
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'no' });
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'no' });
				this.biometricSession = null;
				this.sessionChannel.postMessage({ remembered: false, biometric: false });
				this.broadcastTabEvent({ type: 'vault-locked' });
			});

			$tw.rootWidget.addEventListener('tiddlypwa-lock-now', async (_evt) => {
				await this.lockVault({ reason: 'manual' });
			});

			$tw.rootWidget.addEventListener('tiddlypwa-empty-trash', async (_evt) => {
				try {
					await this.purgeTrashItems();
				} catch (e) {
					console.error('Failed to empty trash:', e);
				}
			});

			$tw.rootWidget.addEventListener('tiddlypwa-enable-biometrics', async (_evt) => {
				await this.handleEnableBiometrics();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-confirm-biometrics-step2', async (_evt) => {
				await this.handleConfirmBiometricsStep2();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-disable-biometrics', async (_evt) => {
				await this.handleDisableBiometrics();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-remove-prf-slot', async (evt) => {
				const slotId = evt?.paramObject?.slotId || evt?.param || '';
				await this.handleRemovePrfSlot(slotId);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-rotate-passphrase', async (_evt) => {
				await this.handleRotatePassphrase();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-generate-recovery-key', async (_evt) => {
				await this.handleGenerateRecoveryKey();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-dismiss-recovery-key', (_evt) => {
				this.wiki.deleteTiddler('$:/temp/TiddlyPWARecoveryKeyDisplay');
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWACryptoNotice',
					text: 'Recovery key dismissed from screen.',
				});
			});

			$tw.rootWidget.addEventListener('tiddlypwa-refresh-pair-url', async (_evt) => {
				await this.updatePairUrl();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-enable-persistence', (_evt) => {
				navigator.storage.persist().then(() => this.reflectStorageInfo());
			});

			$tw.rootWidget.addEventListener('tiddlypwa-purge-blob-cache', (_evt) => {
				this.purgeBlobCache();
				this.reflectStorageInfo(true);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-refresh-storage-stats', (_evt) => {
				this.reflectStorageInfo(true);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-drop-db', (_evt) => {
				this.dropDb();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-add-sync-server', (evt) => {
				const url = evt?.paramObject?.url;
				const token = evt?.paramObject?.token;
				if (!url || !token) {
					this.logger.alert('A sync server must have a URL and a token!');
					return;
				}
				try {
					new URL(url, document.location);
				} catch (_e) {
					this.logger.alert('The URL must be valid!');
					return;
				}
				adb(
					this.db.transaction('syncservers', 'readwrite').objectStore('syncservers').put({
						url,
						token,
						lastSync: new Date(0),
					}),
				).then((_x) => {
					this.reflectSyncServers();
					this.serversChannel.postMessage(true);
					this.backgroundSync();
				}).catch((e) => {
					this.logger.alert('Failed to save the sync server!', e);
				});
			});

			$tw.rootWidget.addEventListener('tiddlypwa-delete-sync-server', (evt) => {
				const key = evt?.paramObject?.key;
				adb(
					this.db.transaction('syncservers', 'readwrite').objectStore('syncservers').delete(parseInt(key)),
				).then((_x) => {
					this.reflectSyncServers();
					this.serversChannel.postMessage(true);
				}).catch((e) => {
					this.logger.alert('Failed to delete the sync server!', e);
				});
			});

			$tw.rootWidget.addEventListener('tiddlypwa-open-save-dialog', (_evt) => {
				$tw.modal.display('$:/plugins/mblackman/tiddlypwa/sync-dialog', {});
			});

			$tw.rootWidget.addEventListener('tiddlypwa-upload-app-wiki', (evt) => {
				this.uploadAppWiki(evt.paramObject);
			});

			// Override core's tm-browser-refresh listener so any core refresh buttons or shortcuts
			// reload through the Service Worker instead of calling location.reload(true).
			$tw.rootWidget.addEventListener('tm-browser-refresh', (_evt) => {
				location.reload();
				return false;
			});

			$tw.rootWidget.addEventListener('tiddlypwa-browser-refresh', (_evt) => {
				location.reload(); // tm-browser-refresh passes 'true' which skips the serviceworker. silly!
			});

			$tw.rootWidget.addEventListener('tiddlypwa-browser-refresh-force', (_evt) => {
				this.appWikiDirty = false;
				$tw.syncer.isDirty = () => false; // skip the onbeforeunload
				location.reload(); // tm-browser-refresh passes 'true' which skips the serviceworker. silly!
			});

			$tw.rootWidget.addEventListener('tiddlypwa-sync-cancel', (_evt) => {
				this.syncAbort?.abort();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-sync-all', (_evt) => {
				this.sync(true);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-sync', (_evt) => {
				this.sync(false);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-enable-push', (_evt) => {
				this.enablePushNotifications();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-disable-push', (_evt) => {
				this.disablePushNotifications();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-test-push', (_evt) => {
				this.sendTestPushNotification();
			});

			$tw.rootWidget.addEventListener('tm-pwa-schedule-notification', (evt) => {
				this.scheduleAdhocNotification(evt?.paramObject || {});
			});

			$tw.rootWidget.addEventListener('tm-pwa-cancel-notification', (evt) => {
				this.cancelAdhocNotification(evt?.paramObject || {});
			});

			$tw.rootWidget.addEventListener('tm-pwa-run-watcher', (evt) => {
				const watcherId = evt?.paramObject?.watcherId || evt?.paramObject?.['watcher-id'] || evt?.param;
				this.runWatcherNow(watcherId);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-run-watcher', (evt) => {
				const watcherId = evt?.paramObject?.watcherId || evt?.paramObject?.['watcher-id'] || evt?.param;
				this.runWatcherNow(watcherId);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-refresh-watchers', (_evt) => {
				this.syncWatchers().then(() => this.refreshServerWatchers()).catch((e) =>
					console.warn('Failed to refresh watchers:', e)
				);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-resolve-conflict', (evt) => {
				this.resolveConflict(evt?.paramObject || {});
			});

			$tw.rootWidget.addEventListener('tiddlypwa-open-conflicts', (_evt) => {
				this.openConflictsView();
			});

			$tw.rootWidget.addEventListener('tiddlypwa-export-single-file', (evt) => {
				this.exportSingleFile(evt?.paramObject || {});
			});

			$tw.rootWidget.addEventListener('tiddlypwa-devices-refresh', () => {
				this.refreshDevicesList().catch((e) => console.warn('Failed to refresh devices:', e));
			});

			$tw.rootWidget.addEventListener('tiddlypwa-device-rename', (evt) => {
				this.renameDevice(evt?.param || undefined).catch((e) => console.warn('Failed to rename device:', e));
			});

			$tw.rootWidget.addEventListener('tiddlypwa-device-revoke', (evt) => {
				this.revokeDevice(evt?.param || evt?.paramObject?.targetDeviceId).catch((e) =>
					console.warn('Failed to revoke device:', e)
				);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-open-share-dialog', (evt) => {
				this.openShareDialog(evt?.param || evt?.paramObject?.title).catch((e) =>
					console.warn('Failed to open share dialog:', e)
				);
			});

			$tw.rootWidget.addEventListener('tiddlypwa-share-create', (evt) => {
				this.createEncryptedShare(evt?.paramObject || {}).catch((e) => console.warn('Failed to create share link:', e));
			});

			$tw.rootWidget.addEventListener('tiddlypwa-share-list', () => {
				this.refreshShareLinks().catch((e) => console.warn('Failed to list share links:', e));
			});

			$tw.rootWidget.addEventListener('tiddlypwa-share-revoke', (evt) => {
				this.revokeEncryptedShare(evt?.param || evt?.paramObject?.shareId).catch((e) =>
					console.warn('Failed to revoke share link:', e)
				);
			});
		}

		firstChange() {
			return new Promise((resolve) => {
				const wiki = this.wiki;
				// This relies on the sequential ordering of handlers inside the event implementation
				this.wiki.addEventListener('change', /* not arrow */ function () {
					wiki.removeEventListener('change', this);
					resolve();
				});
			});
		}

		missingFeaturesWarning() {
			const crit = [
				!isSecureContext &&
				'The app is not loaded from a secure context (HTTPS)! Cannot continue due to unavailable features. Please use a secure server.',
				typeof WebAssembly !== 'object' && 'WebAssembly is unavailable, we cannot unlock the wiki without it.',
				typeof indexedDB !== 'object' &&
				'IndexedDB is unavailable, we cannot even store anything here.',
				typeof DecompressionStream !== 'function' &&
				'Compression Streams are unavailable, we cannot unlock the wiki without that. Please upgrade your browser.',
				!this.db && 'Could not create a database. Are you in private browsing mode? TiddlyPWA does not work there.',
			].filter((x) => !!x);
			// Don't really have tests for non-critical features right now as Compression Streams are already a huge support bound
			return [crit.length > 0, crit.map((x) => `<p class=tiddlypwa-form-error>${x}</p>`).join('\n')];
		}

		async initServiceWorker() {
			this.reflectPushStatus();
			try {
				const reg = await navigator.serviceWorker.register('sw.js');
				this.swRegistration = reg;
				await this.reflectPushStatus();
				try {
					await reg.update();
				} catch (_updateErr) {
					// Update check failure (e.g. temporary DNS failure or offline) is non-fatal;
					// existing active worker continues to serve offline content.
				}
			} catch (e) {
				console.error(e);
				if (!navigator.onLine) return;
				if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
				$tw.wiki.addTiddler({ title: '$:/status/TiddlyPWAWorkerError', text: e.message });
				$tw.notifier.display('$:/plugins/mblackman/tiddlypwa/notif-sw-error');
			}
		}

		getPushDbName() {
			const scopeUrl = new URL('.', location.href);
			return `tiddlypwa-push:${scopeUrl.pathname}`;
		}

		getScopedCacheName() {
			const scopeUrl = new URL('.', location.href);
			return `tiddlypwa:v2:${scopeUrl.pathname}`;
		}

		openPushDb() {
			return new Promise((resolve, reject) => {
				const req = indexedDB.open(this.getPushDbName(), 1);
				req.onupgradeneeded = (evt) => {
					const db = evt.target.result;
					if (!db.objectStoreNames.contains('state')) {
						db.createObjectStore('state');
					}
				};
				req.onsuccess = (evt) => resolve(evt.target.result);
				req.onerror = (evt) => reject(evt.target.error);
			});
		}

		async persistPushKeyForServiceWorker() {
			if (!this.pushKey || typeof indexedDB !== 'object') return;
			try {
				const db = await this.openPushDb();
				try {
					await new Promise((resolve, reject) => {
						const txn = db.transaction('state', 'readwrite');
						txn.objectStore('state').put({ key: this.pushKey }, 'pushKey');
						txn.oncomplete = () => resolve();
						txn.onerror = () => reject(txn.error);
					});
				} finally {
					db.close();
				}
			} catch (e) {
				console.warn('Could not persist pushKey for Service Worker:', e);
			}
		}

		async reflectPushStatus() {
			const supported = typeof globalThis !== 'undefined' &&
				'serviceWorker' in navigator &&
				'PushManager' in globalThis &&
				'Notification' in globalThis &&
				globalThis.isSecureContext;
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWAPushSupported',
				text: supported ? 'yes' : 'no',
			});
			if (!supported) {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushPermission', text: 'unsupported' });
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushSubscribed', text: 'no' });
				return;
			}
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWAPushPermission',
				text: Notification.permission,
			});
			try {
				const reg = this.swRegistration || await navigator.serviceWorker.getRegistration();
				const sub = reg?.pushManager ? await reg.pushManager.getSubscription() : null;
				this.pushEndpoint = sub?.endpoint || null;
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushSubscribed',
					text: sub ? 'yes' : 'no',
				});
				if (sub && !this.syncedPushSubOnce && this.db && this.mackey) {
					this.syncedPushSubOnce = true;
					this.persistPushKeyForServiceWorker();
					const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
					const subJson = sub.toJSON();
					for (const server of servers) {
						this.rpcToServer(server, {
							op: 'push_subscribe',
							subscription: subJson,
							uaHint: navigator.userAgent,
						}).catch(() => {});
					}
				}
			} catch (e) {
				console.warn('Failed to query push subscription state:', e);
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushSubscribed', text: 'no' });
			}
		}

		async encryptPushNotification(notifObj) {
			if (!this.pushKey) return null;
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const plainBytes = utfenc.encode(JSON.stringify(notifObj));
			const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.pushKey, plainBytes);
			return {
				mode: 'encrypted',
				iv: await b64enc(iv),
				ct: await b64enc(ct),
			};
		}

		async enablePushNotifications() {
			if (!this.db) return;
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushResult', text: 'Enabling push notifications…' });
			try {
				const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
				if (servers.length === 0) {
					this.wiki.addTiddler({
						title: '$:/status/TiddlyPWAPushResult',
						text: 'Please add a sync server first.',
					});
					return;
				}
				const perm = await Notification.requestPermission();
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushPermission', text: perm });
				if (perm !== 'granted') {
					this.wiki.addTiddler({
						title: '$:/status/TiddlyPWAPushResult',
						text: 'Notification permission was not granted.',
					});
					return;
				}

				const primaryServer = servers[0];
				const { vapidPublicKey } = await this.rpcToServer(primaryServer, {
					op: 'push_info',
				});
				if (!vapidPublicKey) {
					throw new Error('Server did not return a VAPID public key');
				}

				const vapidKeyBytes = b64dec(vapidPublicKey);
				const reg = this.swRegistration || await navigator.serviceWorker.ready;
				let existingSub = await reg.pushManager.getSubscription();
				if (existingSub && existingSub.options?.applicationServerKey) {
					const existingKey = new Uint8Array(existingSub.options.applicationServerKey);
					if (!arrayEq(existingKey, vapidKeyBytes)) {
						await existingSub.unsubscribe().catch(() => {});
						existingSub = null;
					}
				}
				const sub = existingSub || await reg.pushManager.subscribe({
					userVisibleOnly: true,
					applicationServerKey: vapidKeyBytes,
				});
				const subJson = sub.toJSON();
				this.pushEndpoint = sub.endpoint;

				await this.persistPushKeyForServiceWorker();

				for (const server of servers) {
					await this.rpcToServer(server, {
						op: 'push_subscribe',
						subscription: subJson,
						uaHint: navigator.userAgent,
					});
				}

				await this.reflectPushStatus();
				this.scheduleNotificationRuleSync();
				this.scheduleWatcherSync();
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushResult',
					text: 'Push notifications enabled on this device.',
				});
			} catch (e) {
				console.error('Failed to enable push notifications:', e);
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushResult',
					text: 'Error enabling push notifications: ' + (e.message || e),
				});
			}
		}

		async disablePushNotifications() {
			if (!this.db) return;
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushResult', text: 'Disabling push notifications…' });
			try {
				const reg = this.swRegistration || await navigator.serviceWorker.getRegistration();
				const sub = reg?.pushManager ? await reg.pushManager.getSubscription() : null;
				const endpoint = sub?.endpoint || this.pushEndpoint;

				const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
				for (const server of servers) {
					if (!endpoint) continue;
					await this.rpcToServer(server, {
						op: 'push_unsubscribe',
						endpoint,
					}).catch((e) => console.warn('Unsubscribe server error:', e));
				}

				if (sub) {
					await sub.unsubscribe();
				}
				this.pushEndpoint = null;
				await this.reflectPushStatus();
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushResult',
					text: 'Push notifications disabled on this device.',
				});
			} catch (e) {
				console.error('Failed to disable push notifications:', e);
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushResult',
					text: 'Error disabling push notifications: ' + (e.message || e),
				});
			}
		}

		async sendTestPushNotification() {
			if (!this.db) return;
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushResult', text: 'Sending test push notification…' });
			try {
				const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
				if (servers.length === 0) {
					this.wiki.addTiddler({
						title: '$:/status/TiddlyPWAPushResult',
						text: 'No sync server configured.',
					});
					return;
				}
				await this.persistPushKeyForServiceWorker();
				const payload = await this.encryptPushNotification({
					title: 'TiddlyPWA Push Active',
					body: 'End-to-end encrypted push notification verified on this device!',
					tag: 'tiddlypwa-test',
				});
				const primaryServer = servers[0];
				const res = await this.rpcToServer(primaryServer, {
					op: 'push_test',
					endpoint: this.pushEndpoint || undefined,
					payload: payload || undefined,
				});
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushResult',
					text: res.sent > 0
						? `Test notification sent (${res.sent} delivered).`
						: `Push test completed with 0 active deliveries (failed: ${res.failed || 0}).`,
				});
			} catch (e) {
				console.error('Failed to send test push notification:', e);
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushResult',
					text: 'Error sending test push: ' + (e.message || e),
				});
			}
		}

		parseRuleTriggerAt(rawVal, defaultTimeStr = '09:00', offsetMinutes = 0) {
			if (rawVal === undefined || rawVal === null) return null;
			const str = String(rawVal).trim();
			if (!str) return null;

			let hours = 9;
			let minutes = 0;
			const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(String(defaultTimeStr || '09:00').trim());
			if (timeMatch) {
				const h = Number(timeMatch[1]);
				const m = Number(timeMatch[2]);
				if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
					hours = h;
					minutes = m;
				}
			}

			let baseMs = NaN;
			const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
			const twDateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(str);
			if (isoDateOnly || twDateOnly) {
				const m = isoDateOnly || twDateOnly;
				const year = Number(m[1]);
				const month = Number(m[2]);
				const day = Number(m[3]);
				const localDate = new Date(year, month - 1, day, hours, minutes, 0, 0);
				baseMs = localDate.getTime();
			} else if (/^\d{14,17}$/.test(str)) {
				const parsed = $tw.utils.parseDate(str);
				if (parsed instanceof Date && !Number.isNaN(parsed.getTime())) {
					// Projectify and TW end-of-day dates use local 23:59:59.999 as a date-only sentinel.
					// If the timestamp has a specific time of day (not 23:59:59.999), fire at that exact time!
					const isEndOfDaySentinel = parsed.getHours() === 23 &&
						parsed.getMinutes() === 59 &&
						parsed.getSeconds() === 59 &&
						parsed.getMilliseconds() === 999;
					if (!isEndOfDaySentinel) {
						return Math.floor(parsed.getTime());
					}
					if (Number(offsetMinutes) === 0 && defaultTimeStr && String(defaultTimeStr).trim() !== '23:59') {
						const localDate = new Date(
							parsed.getFullYear(),
							parsed.getMonth(),
							parsed.getDate(),
							hours,
							minutes,
							0,
							0,
						);
						return Math.floor(localDate.getTime());
					}
					baseMs = parsed.getTime();
				}
			} else if (/^\d{10,13}$/.test(str)) {
				const num = Number(str);
				baseMs = str.length === 10 ? num * 1000 : num;
			} else {
				const parsed = new Date(str);
				baseMs = parsed.getTime();
			}

			if (!Number.isFinite(baseMs) || baseMs <= 0) return null;
			const offsetMs = (Number(offsetMinutes) || 0) * 60 * 1000;
			return Math.floor(baseMs + offsetMs);
		}

		async loadPersistedRuleSchedules() {
			if (this.ruleSchedulesLoaded || typeof indexedDB !== 'object') return;
			this.ruleSchedulesLoaded = true;
			try {
				const db = await this.openPushDb();
				try {
					const stored = await new Promise((resolve, reject) => {
						const txn = db.transaction('state', 'readonly');
						const req = txn.objectStore('state').get('ruleSchedules');
						req.onsuccess = () => resolve(req.result);
						req.onerror = () => reject(req.error);
					});
					if (stored && typeof stored === 'object') {
						for (const [k, v] of Object.entries(stored)) {
							if (typeof k === 'string' && typeof v === 'string') {
								this.syncedRuleSchedules.set(k, v);
							}
						}
					}
				} finally {
					db.close();
				}
			} catch (e) {
				console.warn('Could not load persisted rule schedules:', e);
			}
		}

		async savePersistedRuleSchedules() {
			if (typeof indexedDB !== 'object') return;
			try {
				const obj = Object.fromEntries(this.syncedRuleSchedules.entries());
				const db = await this.openPushDb();
				try {
					await new Promise((resolve, reject) => {
						const txn = db.transaction('state', 'readwrite');
						txn.objectStore('state').put(obj, 'ruleSchedules');
						txn.oncomplete = () => resolve();
						txn.onerror = () => reject(txn.error);
					});
				} finally {
					db.close();
				}
			} catch (e) {
				console.warn('Could not save persisted rule schedules:', e);
			}
		}

		scheduleNotificationRuleSync(delayMs = 250) {
			if (!this.isReady() || !navigator.onLine) return;
			clearTimeout(this.ruleSyncTimer);
			this.ruleSyncTimer = setTimeout(() => {
				this.syncNotificationRules().catch((e) => console.warn('Failed to sync notification rules:', e));
			}, delayMs);
		}

		async syncNotificationRules() {
			if (!this.isReady() || !this.db || !this.pushKey || !this.mackey) return;
			const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
			if (servers.length === 0) return;

			await this.loadPersistedRuleSchedules();

			const ruleTitles = this.wiki.filterTiddlers(
				'[all[tiddlers+shadows]tag[$:/tags/NotificationRule]!has[draft.of]]',
			);
			const nextMap = new Map();
			const upserts = [];
			const nowMs = Date.now();

			for (const ruleTitle of ruleTitles) {
				const ruleTiddler = this.wiki.getTiddler(ruleTitle);
				if (!ruleTiddler) continue;
				if (ruleTiddler.fields.disabled === 'yes' || ruleTiddler.fields.enabled === 'no') continue;

				const filter = ruleTiddler.fields.filter;
				if (typeof filter !== 'string' || !filter.trim()) continue;
				const ruleId = ruleTiddler.fields['rule-id'] || ruleTitle;
				const dateField = ruleTiddler.fields['date-field'] || 'due';
				const defaultTime = ruleTiddler.fields['default-time'] || '09:00';
				const offsetMinutes = Number(ruleTiddler.fields['offset-minutes'] || 0);
				const titleTemplate = ruleTiddler.fields['notify-title'] || ruleTiddler.fields['title-template'] ||
					'{{!!title}}';
				const bodyTemplate = ruleTiddler.fields['notify-body'] || ruleTiddler.fields['body-template'] || '';
				const tagTemplate = ruleTiddler.fields['notify-tag'] || ruleTiddler.fields['tag-template'] || '';
				const navTemplate = ruleTiddler.fields['navigate-to'];
				const openUrlTemplate = ruleTiddler.fields['open-url'];
				const urlField = ruleTiddler.fields['url-field'];
				const clickAction = ruleTiddler.fields['click-action'];
				let ruleActions;
				const rawRuleActions = ruleTiddler.fields['actions-json'] ?? ruleTiddler.fields.actions;
				if (typeof rawRuleActions === 'string' && rawRuleActions.trim()) {
					try {
						const parsed = JSON.parse(rawRuleActions);
						if (Array.isArray(parsed)) ruleActions = parsed;
					} catch (_e) {
						// Ignore invalid JSON actions
					}
				}
				const actionsSig = ruleActions ? JSON.stringify(ruleActions) : '';

				let matchedTitles = [];
				try {
					matchedTitles = this.wiki.filterTiddlers(filter);
				} catch (e) {
					console.warn(`Invalid filter in NotificationRule ${ruleTitle}:`, e);
					continue;
				}

				for (const targetTitle of matchedTitles) {
					const targetTiddler = this.wiki.getTiddler(targetTitle);
					if (!targetTiddler || isDraftTiddler(targetTiddler)) continue;
					const rawDate = targetTiddler.getFieldString(dateField);
					const triggerAt = this.parseRuleTriggerAt(rawDate, defaultTime, offsetMinutes);
					if (!triggerAt || triggerAt <= nowMs - 60000) continue;

					const renderedTitle = this.wiki.renderText(
						'text/plain',
						'text/vnd.tiddlywiki',
						titleTemplate,
						{ variables: { currentTiddler: targetTitle } },
					).trim() || targetTitle;
					const renderedBody = bodyTemplate
						? this.wiki.renderText(
							'text/plain',
							'text/vnd.tiddlywiki',
							bodyTemplate,
							{ variables: { currentTiddler: targetTitle } },
						).trim()
						: '';
					const renderedTag = tagTemplate
						? this.wiki.renderText(
							'text/plain',
							'text/vnd.tiddlywiki',
							tagTemplate,
							{ variables: { currentTiddler: targetTitle } },
						).trim()
						: '';
					const renderedOpenUrl = openUrlTemplate
						? this.wiki.renderText(
							'text/plain',
							'text/vnd.tiddlywiki',
							openUrlTemplate,
							{ variables: { currentTiddler: targetTitle } },
						).trim()
						: (urlField ? (targetTiddler.getFieldString(urlField) || '').trim() : '');
					const renderedNav = navTemplate !== undefined
						? this.wiki.renderText(
							'text/plain',
							'text/vnd.tiddlywiki',
							navTemplate,
							{ variables: { currentTiddler: targetTitle } },
						).trim()
						: (renderedOpenUrl ? '' : targetTitle);

					const scheduleId = await b64urlEnc(
						await this.titlehash(`rule:${ruleId}\0${targetTitle}\0${triggerAt}`),
					);
					const contentSig =
						`${triggerAt}\0${renderedTitle}\0${renderedBody}\0${renderedTag}\0${renderedNav}\0${renderedOpenUrl}\0${
							clickAction || ''
						}\0${actionsSig}`;
					nextMap.set(scheduleId, contentSig);

					if (this.syncedRuleSchedules.get(scheduleId) !== contentSig) {
						const payload = await this.encryptPushNotification({
							title: renderedTitle,
							body: renderedBody,
							tag: renderedTag || `rule-${scheduleId.slice(0, 12)}`,
							actions: ruleActions,
							data: {
								navigateTo: renderedNav || undefined,
								tiddlerTitle: targetTitle,
								openUrl: renderedOpenUrl || undefined,
								clickAction: clickAction || undefined,
								ruleTitle,
								ruleId,
							},
						});
						if (payload) {
							upserts.push({
								scheduleId,
								triggerAt,
								payload,
								targetEndpoint: null,
							});
						}
					}
				}
			}

			const removals = [];
			for (const oldId of this.syncedRuleSchedules.keys()) {
				if (!nextMap.has(oldId)) {
					removals.push(oldId);
				}
			}

			if (upserts.length === 0 && removals.length === 0) return;

			let allSucceeded = true;
			for (const server of servers) {
				try {
					await this.rpcToServer(server, {
						op: 'sync_schedules',
						upserts: upserts.length > 0 ? upserts : undefined,
						removals: removals.length > 0 ? removals : undefined,
					});
				} catch (e) {
					allSucceeded = false;
					console.warn('Error syncing notification rules with server:', e);
				}
			}

			if (allSucceeded) {
				this.syncedRuleSchedules = nextMap;
				await this.savePersistedRuleSchedules();
			}
		}

		async computeAdhocScheduleId(rawId) {
			const idStr = typeof rawId === 'string' && rawId.trim().length > 0
				? rawId.trim()
				: await b64urlEnc(crypto.getRandomValues(new Uint8Array(12)));
			if (this.mackey) {
				return await b64urlEnc(await this.titlehash('adhoc:' + idStr));
			}
			return idStr;
		}

		async scheduleAdhocNotification(paramObject = {}) {
			if (!this.db || !this.pushKey || !this.mackey) return;
			try {
				const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
				if (servers.length === 0) return;

				let triggerAt = NaN;
				const rawTriggerAt = paramObject.triggerAt ?? paramObject['trigger-at'] ?? paramObject.fireAt ??
					paramObject['fire-at'];
				const rawDelaySeconds = paramObject.delaySeconds ?? paramObject['delay-seconds'];
				const rawDelayMinutes = paramObject.delayMinutes ?? paramObject['delay-minutes'];
				if (rawTriggerAt !== undefined) {
					const raw = rawTriggerAt;
					if (/^\d{10,13}$/.test(String(raw).trim())) {
						const n = Number(String(raw).trim());
						triggerAt = String(raw).trim().length === 10 ? n * 1000 : n;
					} else if (/^\d{14,17}$/.test(String(raw).trim())) {
						const d = $tw.utils.parseDate(String(raw).trim());
						triggerAt = d instanceof Date ? d.getTime() : NaN;
					} else {
						triggerAt = new Date(raw).getTime();
					}
				} else if (rawDelaySeconds !== undefined) {
					triggerAt = Date.now() + Number(rawDelaySeconds) * 1000;
				} else if (rawDelayMinutes !== undefined) {
					triggerAt = Date.now() + Number(rawDelayMinutes) * 60 * 1000;
				}
				if (!Number.isFinite(triggerAt) || triggerAt <= 0) {
					console.warn('tm-pwa-schedule-notification: missing or invalid triggerAt / delaySeconds');
					return;
				}

				const rawId = paramObject.id ?? paramObject.scheduleId ?? paramObject['schedule-id'];
				const scheduleId = await this.computeAdhocScheduleId(rawId);
				const title = paramObject.title || 'TiddlyWiki Reminder';
				const body = paramObject.body || '';
				const tag = paramObject.tag || `adhoc-${scheduleId.slice(0, 12)}`;
				const scope = paramObject.scope === 'all' ? 'all' : 'device';
				const targetEndpoint = scope === 'all' ? null : (this.pushEndpoint || null);
				const navTarget = paramObject.navigateTo ?? paramObject['navigate-to'] ?? paramObject.tiddlerTitle ??
					paramObject['tiddler-title'];
				const openUrl = paramObject.openUrl ?? paramObject['open-url'];
				const clickAction = paramObject.clickAction ?? paramObject['click-action'];
				let actions;
				const rawActions = paramObject.actions ?? paramObject['actions-json'];
				if (Array.isArray(rawActions)) {
					actions = rawActions;
				} else if (typeof rawActions === 'string' && rawActions.trim()) {
					try {
						const parsed = JSON.parse(rawActions);
						if (Array.isArray(parsed)) actions = parsed;
					} catch (_e) {
						// Ignore invalid JSON actions
					}
				}

				let hookData;
				const rawHookData = paramObject.hookData ?? paramObject['hook-data'];
				if (rawHookData && typeof rawHookData === 'object') {
					hookData = rawHookData;
				} else if (typeof rawHookData === 'string' && rawHookData.trim()) {
					try {
						hookData = JSON.parse(rawHookData);
					} catch (_e) {
						hookData = rawHookData;
					}
				}

				const payload = await this.encryptPushNotification({
					title,
					body,
					tag,
					actions,
					data: {
						navigateTo: navTarget || undefined,
						tiddlerTitle: (paramObject.tiddlerTitle ?? paramObject['tiddler-title'] ?? navTarget) || undefined,
						openUrl: openUrl || undefined,
						clickAction: clickAction || undefined,
						hookData: hookData !== undefined ? hookData : undefined,
						scheduleId: rawId || scheduleId,
					},
				});
				if (!payload) return;

				for (const server of servers) {
					await this.rpcToServer(server, {
						op: 'sync_schedules',
						upserts: [{
							scheduleId,
							triggerAt: Math.floor(triggerAt),
							payload,
							targetEndpoint,
						}],
					});
				}
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushResult',
					text: this.pushEndpoint
						? `Scheduled "${title}" for ${new Date(triggerAt).toLocaleTimeString()}.`
						: `Scheduled "${title}", but Push Notifications are not enabled on this device yet! Click "Enable Push Notifications on This Device" first.`,
				});
			} catch (e) {
				console.error('Failed to schedule ad-hoc notification:', e);
			}
		}

		async cancelAdhocNotification(paramObject = {}) {
			const rawId = paramObject.id ?? paramObject.scheduleId ?? paramObject['schedule-id'];
			if (!this.db || !this.mackey || !rawId) return;
			try {
				const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
				if (servers.length === 0) return;
				const scheduleId = await this.computeAdhocScheduleId(rawId);
				for (const server of servers) {
					await this.rpcToServer(server, {
						op: 'sync_schedules',
						removals: [scheduleId],
					});
				}
			} catch (e) {
				console.error('Failed to cancel ad-hoc notification:', e);
			}
		}

		async loadPersistedWatchers() {
			if (this.watchersLoaded || typeof indexedDB !== 'object') return;
			this.watchersLoaded = true;
			try {
				const db = await this.openPushDb();
				try {
					const stored = await new Promise((resolve, reject) => {
						const txn = db.transaction('state', 'readonly');
						const req = txn.objectStore('state').get('syncedWatchers');
						req.onsuccess = () => resolve(req.result);
						req.onerror = () => reject(req.error);
					});
					if (stored && typeof stored === 'object') {
						for (const [k, v] of Object.entries(stored)) {
							if (typeof k === 'string' && typeof v === 'string') {
								this.syncedWatchers.set(k, v);
							}
						}
					}
				} finally {
					db.close();
				}
			} catch (e) {
				console.warn('Could not load persisted watchers:', e);
			}
		}

		async savePersistedWatchers() {
			if (typeof indexedDB !== 'object') return;
			try {
				const obj = Object.fromEntries(this.syncedWatchers.entries());
				const db = await this.openPushDb();
				try {
					await new Promise((resolve, reject) => {
						const txn = db.transaction('state', 'readwrite');
						txn.objectStore('state').put(obj, 'syncedWatchers');
						txn.oncomplete = () => resolve();
						txn.onerror = () => reject(txn.error);
					});
				} finally {
					db.close();
				}
			} catch (e) {
				console.warn('Could not save persisted watchers:', e);
			}
		}

		scheduleWatcherSync() {
			if (!this.isReady() || !navigator.onLine) return;
			clearTimeout(this.watcherSyncTimer);
			this.watcherSyncTimer = setTimeout(() => {
				this.syncWatchers().catch((e) => console.warn('Failed to sync pwa-watchers:', e));
			}, 1500);
		}

		async syncWatchers() {
			if (!this.isReady() || !this.db || !this.mackey || !this.watcherSignKey || !this.watcherPubKeyB64) {
				return;
			}
			const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
			if (servers.length === 0) return;

			await this.loadPersistedWatchers();

			const watcherTitles = this.wiki.filterTiddlers(
				'[all[tiddlers+shadows]module-type[pwa-watcher]!has[draft.of]]',
			);
			const nextMap = new Map();
			const watchersToUpload = [];
			const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

			for (const wTitle of watcherTitles) {
				const wTiddler = this.wiki.getTiddler(wTitle);
				if (!wTiddler) continue;
				if (wTiddler.fields.disabled === 'yes' || wTiddler.fields.enabled === 'no') continue;

				const codeSource = wTiddler.fields.text || '';
				if (!codeSource.trim()) continue;

				const watcherId = String(wTiddler.fields['watcher-id'] || wTitle).trim();
				const allowedHosts = String(wTiddler.fields['allowed-hosts'] || '').trim();
				const scheduleCron = String(wTiddler.fields['schedule-cron'] || '0 * * * *').trim();
				const timezone = String(wTiddler.fields.timezone || browserTimezone).trim() || 'UTC';
				const targetFilter = String(wTiddler.fields['target-filter'] || wTiddler.fields['config-filter'] || '').trim();
				const rawWatchedFields = $tw.utils.parseStringArray(wTiddler.fields['watched-fields'] || 'title') || ['title'];
				const sortedFieldNames = [...new Set(rawWatchedFields.length > 0 ? rawWatchedFields : ['title'])].sort();

				const watchedItems = [];
				if (targetFilter) {
					let matchedTitles = [];
					try {
						matchedTitles = this.wiki.filterTiddlers(targetFilter);
					} catch (e) {
						console.warn(`Invalid target-filter in pwa-watcher ${wTitle}:`, e);
						continue;
					}
					for (const itemTitle of matchedTitles) {
						const itemTid = this.wiki.getTiddler(itemTitle);
						if (!itemTid || isDraftTiddler(itemTid)) continue;
						const fields = {};
						for (const fName of sortedFieldNames) {
							fields[fName] = String(itemTid.getFieldString(fName) ?? '');
						}
						watchedItems.push({
							title: String(itemTitle),
							fields,
						});
					}
				}

				const codeHash = await b64urlEnc(await crypto.subtle.digest('SHA-256', utfenc.encode(codeSource)));
				const canonicalPayload = JSON.stringify({
					watcherId,
					codeHash,
					allowedHosts,
					scheduleCron,
					timezone,
					watchedItems,
				});
				const sigBuf = await crypto.subtle.sign(
					{ name: 'Ed25519' },
					this.watcherSignKey,
					utfenc.encode(canonicalPayload),
				);
				const signature = await b64urlEnc(sigBuf);

				nextMap.set(watcherId, signature);
				if (this.syncedWatchers.get(watcherId) !== signature) {
					watchersToUpload.push({
						watcherId,
						codeHash,
						codeSource,
						allowedHosts,
						scheduleCron,
						timezone,
						watchedItems,
						signature,
					});
				}
			}

			const removedWatcherIds = [];
			for (const oldId of this.syncedWatchers.keys()) {
				if (!nextMap.has(oldId)) {
					removedWatcherIds.push(oldId);
				}
			}

			if (watchersToUpload.length === 0 && removedWatcherIds.length === 0) return;

			let allSucceeded = true;
			for (const server of servers) {
				try {
					await this.rpcToServer(server, {
						op: 'sync_watchers',
						watcherPubKey: this.watcherPubKeyB64,
						watchers: watchersToUpload.length > 0 ? watchersToUpload : undefined,
						removedWatcherIds: removedWatcherIds.length > 0 ? removedWatcherIds : undefined,
					});
				} catch (e) {
					allSucceeded = false;
					console.warn('Error syncing pwa-watchers with server:', e);
				}
			}

			if (allSucceeded) {
				this.syncedWatchers = nextMap;
				await this.savePersistedWatchers();
			}
			await this.refreshServerWatchers();
		}

		async refreshServerWatchers() {
			if (!this.db || !this.mackey) return;
			try {
				for (const tidname of this.wiki.getTiddlersWithTag('$:/temp/TiddlyPWAWatcher')) {
					this.wiki.deleteTiddler(tidname);
				}
				const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
				if (servers.length === 0) {
					this.wiki.addTiddler({ title: '$:/status/TiddlyPWAWatcherCount', text: '0' });
					return;
				}
				const primaryServer = servers[0];
				const { watchers } = await this.rpcToServer(primaryServer, {
					op: 'list_watchers',
				});
				const list = Array.isArray(watchers) ? watchers : [];
				for (const w of list) {
					this.wiki.addTiddler({
						title: '$:/temp/TiddlyPWAWatchers/' + w.watcherId,
						tags: ['$:/temp/TiddlyPWAWatcher'],
						'watcher-id': w.watcherId,
						'schedule-cron': w.scheduleCron || '',
						timezone: w.timezone || 'UTC',
						'allowed-hosts': w.allowedHosts || '',
						'last-run': w.lastRunAt && w.lastRunAt > 0 ? new Date(w.lastRunAt).toLocaleString() : 'never',
						'last-error': w.lastError || '',
					});
				}
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAWatcherCount', text: String(list.length) });
			} catch (e) {
				console.warn('Could not refresh server watcher list:', e);
			}
		}

		async runWatcherNow(watcherId) {
			if (!this.db || !this.mackey || !watcherId) return;
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWAPushResult',
				text: `Running watcher "${watcherId}" on server…`,
			});
			try {
				await this.syncWatchers();
				const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
				if (servers.length === 0) return;
				const primaryServer = servers[0];
				const res = await this.rpcToServer(primaryServer, {
					op: 'run_watcher',
					watcherId: String(watcherId),
				});
				if (!res.ok) {
					throw new Error(res.error || 'Watcher execution failed');
				}
				await this.refreshServerWatchers();
				if (res.patchesStaged > 0) {
					this.backgroundSync();
				}
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushResult',
					text: `Watcher "${watcherId}" finished: ${res.notificationsSent || 0} notification(s) sent, ${
						res.patchesStaged || 0
					} patch(es) staged.`,
				});
			} catch (e) {
				console.error('Failed to run watcher on server:', e);
				await this.refreshServerWatchers();
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAPushResult',
					text: `Watcher "${watcherId}" error: ` + (e.message || e),
				});
			}
		}

		applySingleWatcherPatchSpec(spec) {
			const savedTiddlers = [];
			if (!spec || typeof spec !== 'object') return savedTiddlers;
			if (spec.patchTarget && typeof spec.patchTarget === 'object') {
				const targetTitle = spec.patchTarget.title;
				if (typeof targetTitle === 'string' && targetTitle.length > 0) {
					const existing = this.wiki.getTiddler(targetTitle);
					const baseFields = existing ? existing.fields : { title: targetTitle, created: new Date() };
					const nextFields = {
						...baseFields,
						...(typeof spec.patchTarget.fields === 'object' ? spec.patchTarget.fields : {}),
						title: targetTitle,
						modified: new Date(),
					};
					const tid = new $tw.Tiddler(nextFields);
					this.wiki.addTiddler(tid);
					savedTiddlers.push(tid);
				}
			}
			if (spec.createTiddler && typeof spec.createTiddler === 'object') {
				const newTitle = spec.createTiddler.title;
				if (typeof newTitle === 'string' && newTitle.length > 0) {
					const existing = this.wiki.getTiddler(newTitle);
					const extraFields = typeof spec.createTiddler.fields === 'object' && spec.createTiddler.fields
						? spec.createTiddler.fields
						: spec.createTiddler;
					const nextFields = {
						...(existing ? existing.fields : { created: new Date() }),
						...extraFields,
						title: newTitle,
						modified: new Date(),
					};
					delete nextFields.fields;
					const tid = new $tw.Tiddler(nextFields);
					this.wiki.addTiddler(tid);
					savedTiddlers.push(tid);
				}
			}
			return savedTiddlers;
		}

		recordAppliedPatchId(patchId) {
			if (this.appliedPatchIds.has(patchId)) return;
			this.appliedPatchIds.add(patchId);
			if (this.appliedPatchIds.size > 1000) {
				const oldest = this.appliedPatchIds.values().next().value;
				if (oldest !== undefined) this.appliedPatchIds.delete(oldest);
			}
		}

		async applyPendingWatcherPatches(pendingPatches) {
			if (!Array.isArray(pendingPatches) || pendingPatches.length === 0) return;
			for (const entry of pendingPatches) {
				if (!entry || typeof entry.patchId !== 'string') continue;
				if (this.appliedPatchIds.has(entry.patchId)) {
					this.ackedPatchIds.add(entry.patchId);
					continue;
				}
				try {
					if (entry.patch && typeof entry.patch === 'object') {
						const savedTiddlers = this.applySingleWatcherPatchSpec(entry.patch);
						for (const tid of savedTiddlers) {
							await this._saveTiddler(tid);
						}
					}
					this.recordAppliedPatchId(entry.patchId);
					this.ackedPatchIds.add(entry.patchId);
					if (entry.patch && typeof entry.patch === 'object') {
						try {
							$tw.hooks.invokeHook('th-pwa-watcher-action', entry);
						} catch (e) {
							console.error('Error in th-pwa-watcher-action hook:', e);
						}
					}
				} catch (e) {
					console.error('Failed to persist pending watcher patch:', entry.patchId, e);
				}
			}
		}

		handleServiceWorkerPushClick(clickEvent) {
			if (!clickEvent) return;
			if (this.isReady()) {
				this.drainPendingPushClicks();
				this.sync(false);
			}
		}

		getCaptureStore() {
			if (typeof globalThis !== 'undefined' && globalThis.TiddlyPWACaptureStore) {
				return globalThis.TiddlyPWACaptureStore;
			}
			try {
				return require('$:/plugins/mblackman/tiddlypwa/capture_store.js');
			} catch (_e) {
				return null;
			}
		}

		getShareTarget() {
			if (typeof globalThis !== 'undefined' && globalThis.TiddlyPWAShareTarget) {
				return globalThis.TiddlyPWAShareTarget;
			}
			try {
				return require('$:/plugins/mblackman/tiddlypwa/share-target.js');
			} catch (_e) {
				return null;
			}
		}

		getOsLaunch() {
			if (typeof globalThis !== 'undefined' && globalThis.TiddlyPWAOsLaunch) {
				return globalThis.TiddlyPWAOsLaunch;
			}
			try {
				return require('$:/plugins/mblackman/tiddlypwa/os-launch.js');
			} catch (_e) {
				return null;
			}
		}

		handleServiceWorkerCaptureStaged(_data) {
			if (this.isReady()) {
				void this.drainStagedCaptures();
			}
		}

		async drainStagedCaptures() {
			if (!this.isReady()) return { drainedCount: 0, createdTitles: [], failedIds: [] };
			if (this._drainingCaptures) return this._drainingCaptures;
			const run = (async () => {
				try {
					const shareTarget = this.getShareTarget();
					if (!shareTarget || typeof shareTarget.drainStagedCaptures !== 'function') {
						return { drainedCount: 0, createdTitles: [], failedIds: [] };
					}
					const res = await shareTarget.drainStagedCaptures({
						storeOptions: { pushKey: this.pushKey || undefined },
						registerBinaryBlob: async (title, rawBytes, mimeType) => {
							const encoded = await encodeBinaryBytes(rawBytes);
							return await this.registerBinaryBlob(title, encoded, mimeType);
						},
						onWebClip: (item) => {
							if ($tw.rootWidget && typeof $tw.rootWidget.dispatchEvent === 'function') {
								const unhandled = $tw.rootWidget.dispatchEvent({
									type: 'tm-pwa-clip-staged',
									param: JSON.stringify(item),
									paramObject: item,
								});
								return unhandled === false;
							}
							return false;
						},
					});
					if (res && res.drainedCount > 0) {
						this.backgroundSync();
					}
					return res;
				} catch (e) {
					console.warn('Failed to drain staged captures:', e);
					return { drainedCount: 0, createdTitles: [], failedIds: [] };
				} finally {
					this._drainingCaptures = null;
				}
			})();
			this._drainingCaptures = run;
			return await run;
		}

		async stageWebClipFromHashParam(rawValue, compressed) {
			const base64UrlToBytes = (str) => {
				let b64 = String(str).trim().replace(/-/g, '+').replace(/_/g, '/');
				while (b64.length % 4 !== 0) b64 += '=';
				const bin = atob(b64);
				const bytes = new Uint8Array(bin.length);
				for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
				return bytes;
			};
			let jsonText;
			const rawBytes = base64UrlToBytes(rawValue);
			if (compressed) {
				if (typeof DecompressionStream !== 'function') {
					throw new Error('DecompressionStream is not available for #clipz= fragment');
				}
				const ds = new DecompressionStream('deflate-raw');
				const writer = ds.writable.getWriter();
				const writePromise = writer.write(rawBytes).then(() => writer.close());
				const decompressedBuf = await new Response(ds.readable).arrayBuffer();
				await writePromise;
				jsonText = new TextDecoder().decode(decompressedBuf);
			} else {
				jsonText = new TextDecoder().decode(rawBytes);
			}
			const clipPayload = JSON.parse(jsonText);
			if (!clipPayload || typeof clipPayload !== 'object') return false;
			const captureStore = this.getCaptureStore();
			if (!captureStore || typeof captureStore.stageCaptureItem !== 'function') return false;
			const textParts = [];
			if (typeof clipPayload.selection === 'string' && clipPayload.selection.trim()) {
				textParts.push(clipPayload.selection.trim());
			}
			if (typeof clipPayload.text === 'string' && clipPayload.text.trim()) {
				textParts.push(clipPayload.text.trim());
			}
			const extraFields = {
				...(clipPayload.fields && typeof clipPayload.fields === 'object' ? clipPayload.fields : {}),
			};
			if (typeof clipPayload.author === 'string' && clipPayload.author.trim()) {
				extraFields.author = clipPayload.author.trim();
			}
			if (typeof clipPayload.published === 'string' && clipPayload.published.trim()) {
				extraFields.published = clipPayload.published.trim();
			}
			if (typeof clipPayload.site === 'string' && clipPayload.site.trim()) {
				extraFields.site = clipPayload.site.trim();
			}
			await captureStore.stageCaptureItem({
				source: 'web-clipper',
				title: typeof clipPayload.title === 'string' ? clipPayload.title : '',
				text: textParts.join('\n\n'),
				url: typeof clipPayload.url === 'string' ? clipPayload.url : '',
				tags: Array.isArray(clipPayload.tags) ? clipPayload.tags : ['Clipped', 'Inbox'],
				fields: extraFields,
			}, { pushKey: this.pushKey || undefined });
			return true;
		}

		async drainPendingPushClicks(runAfterSync = false) {
			if (!this.isReady() || typeof indexedDB !== 'object') return;
			let clicks = [];
			try {
				const db = await this.openPushDb();
				try {
					clicks = await new Promise((resolve, reject) => {
						const txn = db.transaction('state', 'readwrite');
						const store = txn.objectStore('state');
						const getReq = store.get('pendingClicks');
						let result = [];
						getReq.onsuccess = () => {
							result = Array.isArray(getReq.result) ? getReq.result : [];
							if (result.length > 0) {
								store.delete('pendingClicks');
							}
						};
						txn.oncomplete = () => resolve(result);
						txn.onerror = () => reject(txn.error);
					});
				} finally {
					db.close();
				}
			} catch (e) {
				console.warn('Failed to drain pending push clicks:', e);
				return;
			}

			if (Array.isArray(this.deferredPushClicks) && this.deferredPushClicks.length > 0 && runAfterSync) {
				clicks = [...this.deferredPushClicks, ...clicks];
				this.deferredPushClicks = [];
			}

			for (const click of clicks) {
				const action = click.action || 'default';
				const data = click.data || {};
				const actionSpec = data.actionPatches && typeof data.actionPatches === 'object'
					? data.actionPatches[action]
					: null;
				const navTitle = actionSpec?.navigateTo || data.navigateTo || data.tiddlerTitle;

				// If the target tiddler was created on another device and hasn't synced to this device yet,
				// defer the click action until the ongoing sync completes so navigation and "Mark Done" succeed.
				if (
					!runAfterSync &&
					navigator.onLine &&
					typeof navTitle === 'string' &&
					navTitle.length > 0 &&
					!this.wiki.tiddlerExists(navTitle) &&
					!this.wiki.isShadowTiddler(navTitle)
				) {
					if (!this.deferredPushClicks) this.deferredPushClicks = [];
					this.deferredPushClicks.push(click);
					continue;
				}

				if (actionSpec) {
					this.applySingleWatcherPatchSpec(actionSpec);
				}
				if (typeof navTitle === 'string' && navTitle.length > 0) {
					try {
						const story = new $tw.Story({ wiki: this.wiki });
						story.navigateTiddler(navTitle);
					} catch (e) {
						console.warn('Could not navigate to notification target tiddler:', e);
					}
				}
				try {
					$tw.hooks.invokeHook('th-pwa-notification-action', {
						...click,
						navigateTo: navTitle || null,
						openUrl: actionSpec?.openUrl || data.openUrl || null,
						clickAction: actionSpec?.clickAction || data.clickAction || null,
						hookData: actionSpec?.hookData ?? data.hookData ?? null,
					});
				} catch (e) {
					console.error('Error in th-pwa-notification-action hook:', e);
				}
			}
		}

		ensureTabCoordinator() {
			if (!tabCoordMod || typeof tabCoordMod.TabCoordinator !== 'function') {
				return null;
			}
			const clientId = this.browserToken || '';
			if (this.tabCoord && (!clientId || this.tabCoordClientId === clientId)) {
				return this.tabCoord;
			}
			if (this.tabCoord && !this.startedMonitor) {
				try {
					this.tabCoordUnsub?.();
				} catch (_e) { /* ignore */ }
				try {
					this.tabCoord.close();
				} catch (_e) { /* ignore */ }
				this.tabCoord = null;
				this.tabCoordUnsub = null;
			}
			if (!this.tabCoord) {
				this.tabCoordClientId = clientId;
				this.tabCoord = new tabCoordMod.TabCoordinator({
					wikiId: location.pathname,
					clientId,
				});
				this.tabCoordUnsub = this.tabCoord.subscribe((evt) => {
					this._handleTabCoordEvent(evt);
				});
			}
			return this.tabCoord;
		}

		broadcastTabEvent(event) {
			const coord = this.ensureTabCoordinator();
			if (coord && typeof coord.broadcast === 'function') {
				coord.broadcast(event);
				return true;
			}
			return false;
		}

		async _handleTabCoordEvent(evt) {
			if (!evt || typeof evt !== 'object') return;
			if (evt.origin && this.browserToken && evt.origin === this.browserToken) {
				return;
			}
			if (evt.type === 'tiddlers-updated') {
				const titles = Array.isArray(evt.titles) ? evt.titles : [];
				const deletedTitles = Array.isArray(evt.deletedTitles) ? evt.deletedTitles : [];
				for (const title of deletedTitles) {
					if (typeof title === 'string' && title) {
						this.deletedQueue.add(title);
					}
				}
				for (const title of titles) {
					if (typeof title !== 'string' || !title) continue;
					const draftTitle = this.wiki.findDraft?.(title) || `Draft of '${title}'`;
					if (this.wiki.tiddlerExists(draftTitle) && this.db && this.mackey && this.enckeys) {
						try {
							const remoteTid = await this._loadTiddler(title);
							if (remoteTid) {
								this.checkDraftCollision(title, remoteTid, new Date());
							}
						} catch (e) {
							console.warn('Could not check cross-tab draft collision:', e);
						}
					}
					this.modifiedQueue.add(title);
				}
				if (titles.length > 0 || deletedTitles.length > 0) {
					$tw.syncer.syncFromServer();
					clearTimeout(this.tabChangesReflTimer);
					this.tabChangesReflTimer = setTimeout(() => {
						this.reflectSyncServers();
						this.reflectStorageInfo();
					}, 2000);
				}
			} else if (evt.type === 'sync-status') {
				if (!this.isRealtimeLeader && this.isRealtimeSyncEnabled()) {
					if (evt.state === 'disabled') {
						this.setRealtimeStatus('disabled', evt.status || 'disabled');
					} else {
						const summary = evt.state === 'connected'
							? 'connected (via leader tab)'
							: `${evt.state || 'connected'} (via leader tab)`;
						this.setRealtimeStatus('follower', summary);
					}
				}
			} else if (evt.type === 'conflicts-updated') {
				this.updateConflictCount(false);
			} else if (evt.type === 'vault-activity') {
				if (this.vaultLock && typeof evt.at === 'number') {
					this.vaultLock.recordActivity({ remote: true, at: evt.at });
				}
			} else if (evt.type === 'vault-locked') {
				if (evt.reason) {
					await this.lockVault({ reason: evt.reason, fromBroadcast: true });
					return;
				}
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'no' });
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'no' });
				this.biometricSession = null;
			}
		}

		isRealtimeSyncEnabled() {
			const val = this.wiki.getTiddlerText('$:/config/TiddlyPWA/RealtimeSync', 'yes');
			return String(val).trim().toLowerCase() !== 'no';
		}

		setRealtimeStatus(state, statusText, { broadcast = false } = {}) {
			this.realtimeState = state;
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWARealtimeState', text: state });
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWARealtime', text: statusText });
			if (broadcast) {
				this.broadcastTabEvent({ type: 'sync-status', state, status: statusText });
			}
		}

		buildSseUrl(server) {
			const baseHref = typeof document !== 'undefined' && document.location ? document.location.href : location.href;
			const parsed = new URL(server.url, baseHref);
			parsed.search = '';
			parsed.hash = '';
			const token = typeof server.token === 'string' ? server.token : '';
			const halftoken = token.length >= 2 ? token.slice(0, Math.floor(token.length / 2)) : '';
			const dupSuffix = halftoken ? `/${halftoken}/tid.dly` : '';
			if (dupSuffix && parsed.pathname.endsWith(dupSuffix)) {
				parsed.pathname = parsed.pathname.slice(0, -dupSuffix.length) + '/api/events';
			} else if (parsed.pathname.endsWith('/tid.dly')) {
				parsed.pathname = parsed.pathname.slice(0, -'/tid.dly'.length) + '/api/events';
			} else {
				const base = parsed.pathname.endsWith('/') ? parsed.pathname.slice(0, -1) : parsed.pathname;
				parsed.pathname = `${base}/api/events`;
			}
			return parsed.href;
		}

		scheduleRealtimePull(delayMs = 250) {
			if (!navigator.onLine || !this.isReady()) return;
			clearTimeout(this.realtimePullTimer);
			this.realtimePullTimer = setTimeout(() => {
				this.realtimePullTimer = null;
				this.backgroundSync();
			}, delayMs);
		}

		async _startRealtimeMonitor() {
			if (!this.isRealtimeSyncEnabled()) {
				this.setRealtimeStatus('disabled', 'disabled', { broadcast: true });
				return;
			}
			if (!this.db) return;
			const servers = await adb(
				this.db.transaction('syncservers').objectStore('syncservers').getAll(),
			);
			if (servers.length === 0) {
				this.setRealtimeStatus('disabled', 'no sync servers', { broadcast: true });
				return;
			}
			if (!tabCoordMod || typeof tabCoordMod.SseClient !== 'function') {
				this.setRealtimeStatus('disabled', 'realtime client unavailable');
				return;
			}
			if (this.sseClient) {
				this.sseClient.disconnect();
				this.sseClient = null;
			}
			const server = servers[~~(Math.random() * servers.length)];
			if (this.deviceRevoked) {
				this.setRealtimeStatus('disabled', 'revoked (EDEVICEREVOKED)', { broadcast: true });
				return;
			}
			const sseUrl = this.buildSseUrl(server);
			const authcode = this.mackey ? await b64enc(await this.titlehash(server.token)).catch(() => null) : null;
			const getHeaders = () => {
				const headers = {
					'X-Client-Id': this.browserToken || '',
					...this.getDeviceAuthHeaders(),
				};
				const hasSyncedBefore = server.lastSync && new Date(server.lastSync).getTime() > 0;
				if (hasSyncedBefore && authcode) {
					headers['X-TiddlyPWA-Halftoken'] = server.token.slice(0, Math.floor(server.token.length / 2));
					headers['X-TiddlyPWA-Authcode'] = authcode;
					this.monitorUsingHalftoken = true;
				} else {
					headers['X-TiddlyPWA-Token'] = server.token;
					if (authcode) {
						headers['X-TiddlyPWA-Authcode'] = authcode;
					}
					this.monitorUsingHalftoken = false;
				}
				return headers;
			};

			this.setRealtimeStatus('connecting', `connecting to ${sseUrl}`, { broadcast: true });
			const serverKey = this.getServerSyncKey(server);
			this.sseClient = new tabCoordMod.SseClient({
				url: sseUrl,
				getHeaders,
				clientId: this.browserToken || '',
				fetchFn: async (input, init) => {
					if (!this._registeredDeviceServers?.has(serverKey) && !this.deviceRevoked) {
						try {
							await this.ensureDeviceRegistered(server);
						} catch (_e) {
							// If revoked, deviceRevoked is set; otherwise let fetch/SSE backoff retry
						}
					}
					if (this.deviceRevoked) {
						return new Response(JSON.stringify({ error: 'EDEVICEREVOKED' }), {
							status: 403,
							headers: { 'content-type': 'application/json' },
						});
					}
					let resp = await fetch(input, init);
					if (resp.status === 403) {
						const errCode = await resp.clone().json().then((d) => d?.error).catch(() => null);
						if (errCode === 'EDEVICEREVOKED') {
							if (this._registeredDeviceServers?.has(serverKey) && !this.deviceRevoked) {
								this._registeredDeviceServers.delete(serverKey);
								try {
									await this.ensureDeviceRegistered(server);
									if (!this.deviceRevoked) {
										resp = await fetch(input, init);
									}
								} catch (_e) {
									// handleDeviceRevoked already called if server confirmed revocation
								}
							} else {
								this.handleDeviceRevoked();
							}
						}
					}
					return resp;
				},
				onEvent: (evt) => {
					if (!evt) return;
					if (evt.event === 'sync') {
						if (evt.origin && this.browserToken && evt.origin === this.browserToken) {
							return;
						}
						this.scheduleRealtimePull();
					}
				},
				onStateChange: (state) => {
					if (!this.isRealtimeLeader) return;
					const statusMap = {
						connecting: `connecting to ${sseUrl}`,
						connected: `connected to ${sseUrl}`,
						disconnected: `disconnected from ${sseUrl}`,
						paused: 'paused (offline)',
					};
					const statusText = statusMap[state] || String(state);
					this.setRealtimeStatus(state, statusText, { broadcast: true });
				},
			});
			this.sseClient.connect();
		}

		startRealtimeMonitor() {
			if (!this.isRealtimeSyncEnabled()) {
				this.stopRealtimeMonitor('disabled');
				return;
			}
			if (this.startedMonitor) return;
			const coord = this.ensureTabCoordinator();
			if (!coord) {
				this.setRealtimeStatus('disabled', 'realtime coordination unavailable');
				return;
			}
			this.startedMonitor = true;
			this.isRealtimeLeader = false;
			this.setRealtimeStatus('follower', 'connected (via leader tab)');
			coord.startLeaderLoop(
				() => {
					this.isRealtimeLeader = true;
					this._startRealtimeMonitor();
				},
				() => {
					this.isRealtimeLeader = false;
					if (this.sseClient) {
						this.sseClient.disconnect();
						this.sseClient = null;
					}
					if (this.startedMonitor && this.isRealtimeSyncEnabled()) {
						this.setRealtimeStatus('follower', 'connected (via leader tab)');
					}
				},
			);
		}

		stopRealtimeMonitor(reasonState = 'disabled') {
			clearTimeout(this.realtimePullTimer);
			this.realtimePullTimer = null;
			this.startedMonitor = false;
			this.isRealtimeLeader = false;
			if (this.sseClient) {
				this.sseClient.disconnect();
				this.sseClient = null;
			}
			if (this.tabCoord) {
				this.tabCoord.stopLeaderLoop();
			}
			if (reasonState === 'disabled') {
				this.setRealtimeStatus('disabled', 'disabled', { broadcast: false });
			}
		}

		getServerSyncKey(server) {
			return `${server?.url || ''}|${server?.token || ''}`;
		}

		getBaseMtimeForServer(tid, serverKey) {
			const state = tid?.serverSyncState;
			if (state && typeof state === 'object') {
				if (Object.hasOwn(state, serverKey)) {
					return state[serverKey]?.baseMtime ?? null;
				}
				if (Object.keys(state).length > 0) {
					return null;
				}
			}
			return tid?.baseMtime ?? null;
		}

		isTiddlerDirtyForServer(tid, serverKey) {
			const mtimeMs = tid?.mtime instanceof Date ? tid.mtime.getTime() : 0;
			const state = tid?.serverSyncState;
			if (state && typeof state === 'object') {
				if (Object.hasOwn(state, serverKey)) {
					const entry = state[serverKey];
					return entry?.syncedLocalMtime == null || mtimeMs !== entry.syncedLocalMtime;
				}
				if (Object.keys(state).length > 0) {
					return true;
				}
			}
			return tid?.baseMtime === null ||
				(tid?.baseMtime instanceof Date && mtimeMs !== tid.baseMtime.getTime());
		}

		maxServerBaseMtimeMs(tid) {
			let maxMs = 0;
			if (tid?.baseMtime instanceof Date) {
				maxMs = tid.baseMtime.getTime();
			}
			const state = tid?.serverSyncState;
			if (state && typeof state === 'object') {
				for (const entry of Object.values(state)) {
					const bm = entry?.baseMtime;
					const ms = bm instanceof Date ? bm.getTime() : (bm ? new Date(bm).getTime() : 0);
					if (Number.isFinite(ms) && ms > maxMs) maxMs = ms;
				}
			}
			return maxMs;
		}

		updateSyncUiStatus({ syncing, error, serverCount, unsyncedCount } = {}) {
			if (serverCount !== undefined) this.lastServerCount = Number(serverCount) || 0;
			if (unsyncedCount !== undefined) this.lastUnsyncedCount = Number(unsyncedCount) || 0;
			if (error !== undefined) this.lastSyncError = error ? String(error) : '';

			const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
			const isSyncingNow = syncing !== undefined ? Boolean(syncing) : Boolean(this.isSyncing);
			let state = 'synced';
			if (isSyncingNow) {
				state = 'syncing';
			} else if (this.lastServerCount <= 0) {
				state = 'local-only';
			} else if (!isOnline) {
				state = 'offline';
			} else if (this.lastSyncError) {
				state = 'error';
			} else if (this.lastUnsyncedCount > 0) {
				state = 'dirty';
			}

			this.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncState', text: state });
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWALastSyncError', text: this.lastSyncError });
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWAUnsyncedCount', text: String(this.lastUnsyncedCount) });

			if (typeof document !== 'undefined' && document.body) {
				for (const cls of ['local-only', 'offline', 'syncing', 'dirty', 'error', 'synced']) {
					$tw.utils.removeClass(document.body, `tiddlypwa-sync-state-${cls}`);
				}
				$tw.utils.addClass(document.body, `tiddlypwa-sync-state-${state}`);
			}
			this.syncAppBadge();
			return state;
		}

		syncWakeLockPin() {
			if (!this.wakeLock || !wakeLockMod) return;
			const raw = this.wiki.getTiddlerText(wakeLockMod.PINNED_STATE_TIDDLER, 'no');
			const pinned = typeof raw === 'string' && raw.trim().toLowerCase() === 'yes';
			this.wakeLock.setReasonActive(wakeLockMod.WAKE_LOCK_REASONS.READING_PIN, pinned).catch(() => {});
		}

		syncAppBadge({ clearUnreadPush = false } = {}) {
			if (!badgeMod) return;
			if (clearUnreadPush) {
				this.unreadPushCount = 0;
			}
			const conflictCount = this.wiki.filterTiddlers('[tag[$:/tags/TiddlyPWA/Conflict]]').length;
			const unsyncedCount = Number(this.lastUnsyncedCount) || 0;
			const config = badgeMod.readBadgeConfigFromWiki(this.wiki);
			const counts = {
				conflictCount,
				unreadPushCount: this.unreadPushCount || 0,
				unsyncedCount,
			};
			badgeMod.updateAppBadge(counts, config).catch(() => {});
			try {
				const ctrl = navigator.serviceWorker?.controller;
				if (ctrl && typeof ctrl.postMessage === 'function') {
					ctrl.postMessage({
						...badgeMod.buildSyncBadgeMessage(counts, config, { clearUnreadPush }),
						appliedByClient: true,
					});
				}
			} catch (_e) {
				// Ignore SW messaging errors
			}
		}

		markPreserveDraftsIfOpen() {
			if (!this.isReady() || !this.wiki) return;
			try {
				let hasOpenDraft = false;
				for (const title of this.wiki.allTitles()) {
					const tid = this.wiki.getTiddler(title);
					if (tid && isDraftTiddler(tid.fields)) {
						hasOpenDraft = true;
						break;
					}
				}
				if (hasOpenDraft) {
					globalThis.sessionStorage?.setItem(PRESERVE_DRAFTS_SESSION_KEY, '1');
				} else {
					globalThis.sessionStorage?.removeItem(PRESERVE_DRAFTS_SESSION_KEY);
				}
			} catch (_e) {
				// Ignore sessionStorage errors
			}
		}

		async refreshUnsyncedCount(overrides = {}) {
			if (!this.db) {
				return this.updateSyncUiStatus({ ...overrides, serverCount: 0, unsyncedCount: 0 });
			}
			const [servers, tiddlers] = await Promise.all([
				adb(this.db.transaction('syncservers').objectStore('syncservers').getAll()).catch(() => []),
				adb(this.db.transaction('tiddlers').objectStore('tiddlers').getAll()).catch(() => []),
			]);
			const serverKeys = servers.map((s) => this.getServerSyncKey(s));
			let unsyncedCount = 0;
			if (serverKeys.length > 0) {
				for (const tid of tiddlers) {
					if (this.storyListHash && arrayEq(tid.thash, this.storyListHash)) continue;
					if (serverKeys.some((sk) => this.isTiddlerDirtyForServer(tid, sk))) {
						unsyncedCount++;
					}
				}
			}
			return this.updateSyncUiStatus({
				...overrides,
				serverCount: serverKeys.length,
				unsyncedCount,
			});
		}

		deviceStorageKey() {
			return `tiddlypwa-device:${location.pathname}`;
		}

		detectDefaultDevicePlatform() {
			const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
			const os = /Android/i.test(ua)
				? 'Android'
				: /iPhone|iPad|iPod/i.test(ua)
				? 'iOS'
				: /Mac OS X/i.test(ua)
				? 'macOS'
				: /Windows/i.test(ua)
				? 'Windows'
				: /Linux/i.test(ua)
				? 'Linux'
				: 'Web';
			const browser = /Edg\//i.test(ua)
				? 'Edge'
				: /Firefox\//i.test(ua)
				? 'Firefox'
				: /Chrome\//i.test(ua)
				? 'Chrome'
				: /Safari\//i.test(ua)
				? 'Safari'
				: 'Browser';
			return `${browser} on ${os}`;
		}

		ensureLocalDeviceIdentity() {
			if (this._localDeviceIdentity) return this._localDeviceIdentity;
			const key = this.deviceStorageKey();
			let stored = null;
			try {
				const raw = localStorage.getItem(key);
				if (raw) {
					const parsed = JSON.parse(raw);
					if (
						parsed && typeof parsed.deviceId === 'string' && parsed.deviceId.length >= 16 &&
						typeof parsed.deviceSecret === 'string' && parsed.deviceSecret.length >= 32
					) {
						stored = parsed;
					}
				}
			} catch (_e) {
				stored = null;
			}
			if (!stored) {
				const idBytes = new Uint8Array(16);
				const secBytes = new Uint8Array(32);
				crypto.getRandomValues(idBytes);
				crypto.getRandomValues(secBytes);
				const toB64Url = (u8) => b64encSync(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
				const platform = this.detectDefaultDevicePlatform();
				stored = {
					deviceId: toB64Url(idBytes),
					deviceSecret: toB64Url(secBytes),
					deviceName: platform,
					platform,
				};
				try {
					localStorage.setItem(key, JSON.stringify(stored));
				} catch (_e) {
					// ignore storage quota errors
				}
			}
			this._localDeviceIdentity = stored;
			if (this.wiki) {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceId', text: stored.deviceId });
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceName', text: stored.deviceName || stored.deviceId });
			}
			return stored;
		}

		getDeviceAuthHeaders() {
			const id = this.ensureLocalDeviceIdentity();
			return {
				'X-TiddlyPWA-Device-Id': id.deviceId,
				'X-TiddlyPWA-Device-Secret': id.deviceSecret,
			};
		}

		async encryptDeviceMeta(name, platform) {
			if (!this.deviceMetaKey) return { encMetaIv: null, encMetaCt: null };
			const iv = new Uint8Array(12);
			crypto.getRandomValues(iv);
			const plaintext = utfenc.encode(JSON.stringify({ name: String(name || ''), platform: String(platform || '') }));
			const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.deviceMetaKey, plaintext);
			return {
				encMetaIv: await b64enc(iv),
				encMetaCt: await b64enc(new Uint8Array(ctBuf)),
			};
		}

		async decryptDeviceMeta(ivB64, ctB64) {
			if (!this.deviceMetaKey || !ivB64 || !ctB64) return null;
			try {
				const iv = b64dec(ivB64);
				const ct = b64dec(ctB64);
				const ptBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, this.deviceMetaKey, ct);
				const parsed = JSON.parse(new TextDecoder('utf-8').decode(ptBuf));
				if (parsed && typeof parsed === 'object') {
					return {
						name: typeof parsed.name === 'string' ? parsed.name : '',
						platform: typeof parsed.platform === 'string' ? parsed.platform : '',
					};
				}
			} catch (_e) {
				// ignore decryption failure
			}
			return null;
		}

		async getPrimarySyncServer() {
			if (!this.db) return null;
			const servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll()).catch(() => []);
			return servers.length > 0 ? servers[0] : null;
		}

		async rpcToServer(server, payload, retriedDeviceAuth = false) {
			if (!server || !this.mackey) {
				throw new Error('Sync server or encryption keys not ready');
			}
			if (payload?.op !== 'device_register') {
				await this.ensureDeviceRegistered(server);
			}
			const authcode = await b64enc(await this.titlehash(server.token));
			let resp;
			try {
				resp = await fetch(server.url, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						...(this.browserToken ? { 'X-Client-Id': this.browserToken } : {}),
						...this.getDeviceAuthHeaders(),
					},
					body: JSON.stringify({
						tiddlypwa: 1,
						token: server.token,
						authcode,
						...payload,
					}),
				});
			} catch (e) {
				throw new FetchError(e);
			}
			const json = await resp.json().catch(() => ({}));
			if (!resp.ok) {
				const errCode = json?.error || `HTTP_${resp.status}`;
				if (errCode === 'EDEVICEREVOKED') {
					const serverKey = this.getServerSyncKey(server);
					if (
						payload?.op !== 'device_register' && !retriedDeviceAuth && this._registeredDeviceServers?.has(serverKey)
					) {
						this._registeredDeviceServers.delete(serverKey);
						await this.ensureDeviceRegistered(server);
						return await this.rpcToServer(server, payload, true);
					}
					this.handleDeviceRevoked();
				}
				const err = new Error(knownErrors[errCode] || errCode);
				err.code = errCode;
				err.status = resp.status;
				err.data = json;
				throw err;
			}
			return json;
		}

		handleDeviceRevoked() {
			this.deviceRevoked = true;
			this.stopRealtimeMonitor('disabled');
			if (this.wiki) {
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text:
						'This device has been revoked (EDEVICEREVOKED). Sync and realtime updates are stopped. Clear site data or re-pair to enroll a new device.',
				});
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWASyncError',
					text: knownErrors.EDEVICEREVOKED,
				});
			}
			this.updateSyncUiStatus?.({ state: 'error', message: knownErrors.EDEVICEREVOKED });
		}

		async ensureDeviceRegistered(server) {
			if (!server || !this.mackey || this.deviceRevoked) return;
			if (!this._registeredDeviceServers) this._registeredDeviceServers = new Set();
			if (!this._deviceRegisterPromises) this._deviceRegisterPromises = new Map();
			const serverKey = this.getServerSyncKey(server);
			if (this._registeredDeviceServers.has(serverKey)) return;
			const inFlight = this._deviceRegisterPromises.get(serverKey);
			if (inFlight) return await inFlight;
			const promise = (async () => {
				const id = this.ensureLocalDeviceIdentity();
				const { encMetaIv, encMetaCt } = await this.encryptDeviceMeta(
					id.deviceName || id.platform || 'Web Browser',
					id.platform || this.detectDefaultDevicePlatform(),
				);
				await this.rpcToServer(server, {
					op: 'device_register',
					deviceId: id.deviceId,
					deviceSecret: id.deviceSecret,
					...(encMetaIv && encMetaCt ? { encMetaIv, encMetaCt } : {}),
				});
				this._registeredDeviceServers.add(serverKey);
			})();
			this._deviceRegisterPromises.set(serverKey, promise);
			try {
				await promise;
			} finally {
				this._deviceRegisterPromises.delete(serverKey);
			}
		}

		async ensureInitialKeyEnvelopeUploaded(server) {
			if (!server || !this.keyEnvelope || this.keyEnvelopeVersion || !this.mackey) return;
			try {
				const res = await this.rpcToServer(server, {
					op: 'update_key_envelope',
					keyEnvelope: this.keyEnvelope,
					expectedVersion: 0,
				});
				if (typeof res?.keyEnvelopeVersion === 'number') {
					this.keyEnvelopeVersion = res.keyEnvelopeVersion;
					await this.saveMetadata();
					this.reflectCryptoStatus();
				}
			} catch (e) {
				if (e?.status === 409) {
					return;
				}
				throw e;
			}
		}

		async refreshDevicesList() {
			const server = await this.getPrimarySyncServer();
			if (!server) {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: 'No sync server configured.' });
				return;
			}
			if (typeof navigator !== 'undefined' && navigator.onLine === false) {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesOffline', text: 'yes' });
				return;
			}
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesOffline', text: 'no' });
			try {
				await this.ensureDeviceRegistered(server);
				const res = await this.rpcToServer(server, { op: 'device_list' });
				const currentId = this.ensureLocalDeviceIdentity().deviceId;
				for (const oldTitle of this.wiki.getTiddlersWithTag('$:/temp/TiddlyPWADeviceItem')) {
					this.wiki.deleteTiddler(oldTitle);
				}
				const devices = Array.isArray(res.devices) ? res.devices : [];
				for (const dev of devices) {
					const meta = await this.decryptDeviceMeta(dev.encMetaIv, dev.encMetaCt);
					const displayName = meta?.name || dev.deviceId;
					const platform = meta?.platform || '';
					const lastSeen = dev.lastSeenAt ? new Date(dev.lastSeenAt).toISOString() : '';
					this.wiki.addTiddler({
						title: `$:/temp/TiddlyPWADeviceItem/${dev.deviceId}`,
						tags: '$:/temp/TiddlyPWADeviceItem',
						'device-id': dev.deviceId,
						'device-name': displayName,
						'device-platform': platform,
						'device-online': dev.isOnline ? 'yes' : 'no',
						'device-last-seen': lastSeen,
						'device-revoked': dev.revokedAt ? 'yes' : 'no',
						'device-is-current': dev.deviceId === currentId ? 'yes' : 'no',
						'device-has-push': dev.hasPush ? 'yes' : 'no',
					});
					if (dev.deviceId === currentId && meta?.name) {
						this._localDeviceIdentity.deviceName = meta.name;
						this.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceName', text: meta.name });
					}
				}
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: '' });
			} catch (e) {
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text: `Failed to load devices: ${e?.message || e}`,
				});
			}
		}

		async renameDevice(targetDeviceId) {
			const server = await this.getPrimarySyncServer();
			if (!server) return;
			const newName = (this.wiki.getTiddlerText('$:/temp/TiddlyPWADeviceRenameInput', '') || '').trim();
			if (!newName) {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: 'Enter a device name first.' });
				return;
			}
			if (!this.deviceMetaKey) {
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text:
						'Device encryption key is missing from this older remembered session. Lock and unlock once with your passphrase (then re-enable Remember Password) to upgrade your session keys.',
				});
				return;
			}
			const id = this.ensureLocalDeviceIdentity();
			const targetId = targetDeviceId || id.deviceId;
			const platform = id.platform || this.detectDefaultDevicePlatform();
			const { encMetaIv, encMetaCt } = await this.encryptDeviceMeta(newName, platform);
			try {
				await this.ensureDeviceRegistered(server);
				await this.rpcToServer(server, {
					op: 'device_rename',
					targetDeviceId: targetId,
					encMetaIv,
					encMetaCt,
				});
				if (targetId === id.deviceId) {
					id.deviceName = newName;
					try {
						localStorage.setItem(this.deviceStorageKey(), JSON.stringify(id));
					} catch (_e) {
						// ignore
					}
					this.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceName', text: newName });
				}
				this.wiki.deleteTiddler('$:/temp/TiddlyPWADeviceRenameInput');
				await this.refreshDevicesList();
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: `Device renamed to "${newName}".` });
			} catch (e) {
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text: `Failed to rename device: ${e?.message || e}`,
				});
			}
		}

		async revokeDevice(targetDeviceId) {
			const server = await this.getPrimarySyncServer();
			if (!server || !targetDeviceId) return;
			try {
				await this.rpcToServer(server, {
					op: 'device_revoke',
					targetDeviceId,
				});
				if (targetDeviceId === this.ensureLocalDeviceIdentity().deviceId) {
					this.handleDeviceRevoked();
					return;
				}
				await this.refreshDevicesList();
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text: `Revoked device ${targetDeviceId}. Active SSE stream closed and future syncs blocked.`,
				});
			} catch (e) {
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text: `Failed to revoke device: ${e?.message || e}`,
				});
			}
		}

		buildShareBaseUrl(server) {
			const parsed = new URL(server.url, document.location.href);
			parsed.search = '';
			parsed.hash = '';
			const token = typeof server.token === 'string' ? server.token : '';
			const halftoken = token.length >= 2 ? token.slice(0, Math.floor(token.length / 2)) : '';
			const dupSuffix = halftoken ? `/${halftoken}/tid.dly` : '';
			if (dupSuffix && parsed.pathname.endsWith(dupSuffix)) {
				parsed.pathname = parsed.pathname.slice(0, -dupSuffix.length);
			} else if (parsed.pathname.endsWith('/tid.dly')) {
				parsed.pathname = parsed.pathname.slice(0, -'/tid.dly'.length);
			}
			return parsed.href.replace(/\/+$/, '');
		}

		async openShareDialog(title) {
			if (!title) return;
			this.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareTarget', text: title });
			this.wiki.deleteTiddler('$:/temp/TiddlyPWAShareUrl');
			this.wiki.deleteTiddler('$:/temp/TiddlyPWAShareError');
			if (!this.wiki.tiddlerExists('$:/temp/TiddlyPWAShareTtl')) {
				this.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareTtl', text: '604800' });
			}
			if (!this.wiki.tiddlerExists('$:/temp/TiddlyPWAShareMaxViews')) {
				this.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareMaxViews', text: '' });
			}
			$tw.modal.display('$:/plugins/mblackman/tiddlypwa/share-dialog');
			await this.refreshShareLinks().catch(() => {});
		}

		async createEncryptedShare(params = {}) {
			if (!shareLinkMod) {
				this.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareError', text: 'Share module unavailable.' });
				return null;
			}
			const server = await this.getPrimarySyncServer();
			if (!server) {
				this.wiki.addTiddler({
					title: '$:/temp/TiddlyPWAShareError',
					text: 'Configure a sync server first to create encrypted share links.',
				});
				return null;
			}
			const targetTitle = params.title || this.wiki.getTiddlerText('$:/temp/TiddlyPWAShareTarget', '').trim();
			const tiddler = targetTitle ? this.wiki.getTiddler(targetTitle) : null;
			if (!tiddler) {
				this.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareError', text: 'Tiddler not found.' });
				return null;
			}
			const rawTtl = params.ttlSeconds ?? this.wiki.getTiddlerText('$:/temp/TiddlyPWAShareTtl', '604800');
			const ttlSeconds = Number(rawTtl) || 604800;
			const rawMaxViews = params.maxViews !== undefined
				? params.maxViews
				: this.wiki.getTiddlerText('$:/temp/TiddlyPWAShareMaxViews', '').trim();
			const maxViews = rawMaxViews !== '' && rawMaxViews !== null && rawMaxViews !== undefined
				? Number(rawMaxViews)
				: null;
			const includeTags = params.includeTags !== undefined
				? Boolean(params.includeTags)
				: this.wiki.getTiddlerText('$:/temp/TiddlyPWAShareIncludeTags', 'no').trim() === 'yes';

			try {
				this.wiki.deleteTiddler('$:/temp/TiddlyPWAShareError');
				const result = await shareLinkMod.createShareLink({
					rpcRequest: (payload) => this.rpcToServer(server, payload),
					tiddler,
					wiki: this.wiki,
					shareMetaKey: this.shareMetaKey,
					baseUrl: this.buildShareBaseUrl(server),
					ttlSeconds,
					maxViews: Number.isFinite(maxViews) && maxViews > 0 ? maxViews : null,
					includeTags,
				});
				this.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareUrl', text: result.shareUrl });
				await this.refreshShareLinks().catch(() => {});
				return result;
			} catch (e) {
				this.wiki.addTiddler({
					title: '$:/temp/TiddlyPWAShareError',
					text: `Failed to create share link: ${e?.message || e}`,
				});
				return null;
			}
		}

		async refreshShareLinks() {
			if (!shareLinkMod) return [];
			const server = await this.getPrimarySyncServer();
			if (!server) return [];
			const shares = await shareLinkMod.listShareLinks({
				rpcRequest: (payload) => this.rpcToServer(server, payload),
				shareMetaKey: this.shareMetaKey,
			});
			for (const oldTitle of this.wiki.getTiddlersWithTag('$:/temp/TiddlyPWAShareItem')) {
				this.wiki.deleteTiddler(oldTitle);
			}
			for (const s of shares) {
				this.wiki.addTiddler({
					title: `$:/temp/TiddlyPWAShareItem/${s.shareId}`,
					tags: '$:/temp/TiddlyPWAShareItem',
					'share-id': s.shareId,
					'share-title': s.title || '(Encrypted)',
					'share-expires': s.expiresAt ? new Date(s.expiresAt).toISOString() : '',
					'share-views': s.maxViews ? `${s.viewCount}/${s.maxViews}` : String(s.viewCount ?? 0),
				});
			}
			return shares;
		}

		async revokeEncryptedShare(shareId) {
			if (!shareLinkMod || !shareId) return;
			const server = await this.getPrimarySyncServer();
			if (!server) return;
			await shareLinkMod.revokeShareLink({
				rpcRequest: (payload) => this.rpcToServer(server, payload),
				shareId,
			});
			await this.refreshShareLinks().catch(() => {});
		}

		async reflectSyncServers() {
			this.ensureLocalDeviceIdentity();
			this.startRealtimeMonitor();
			for (const tidname of this.wiki.getTiddlersWithTag('$:/temp/TiddlyPWAServer')) {
				this.wiki.deleteTiddler(tidname);
			}
			let cnt = 0;
			await new Promise((resolve) =>
				this.db.transaction('syncservers', 'readwrite').objectStore('syncservers').openCursor().onsuccess = (evt) => {
					const cursor = evt.target.result;
					if (!cursor) {
						return resolve();
					}
					let { url, token, lastSync } = cursor.value;
					if (typeof url === 'string' && typeof token === 'string' && token.length >= 2) {
						const halftoken = token.slice(0, Math.floor(token.length / 2));
						try {
							const parsedUrl = new URL(url, document.location);
							const dupSuffix = `/${halftoken}/tid.dly`;
							if (halftoken && parsedUrl.pathname.endsWith(dupSuffix)) {
								parsedUrl.pathname = parsedUrl.pathname.slice(0, -dupSuffix.length) + '/tid.dly';
								url = parsedUrl.href;
								cursor.update({ ...cursor.value, url });
							}
						} catch (_e) {
							// Leave invalid URLs as-is
						}
					}
					this.wiki.addTiddler({
						title: '$:/temp/TiddlyPWAServers/' + cursor.key,
						tags: ['$:/temp/TiddlyPWAServer'],
						key: cursor.key,
						url,
						token,
						lastSync: lastSync?.getTime() === 0 ? 'never' : lastSync?.toLocaleString(),
					});
					cnt++;
					cursor.continue();
				}
			);
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWAServerCount', text: cnt.toString() });
			await this.refreshUnsyncedCount({ serverCount: cnt });
			await this.updatePairUrl();
		}

		reflectStorageInfo(immediate = false) {
			clearTimeout(this.storageInfoTimer);
			if (immediate) {
				this.storageInfoTimer = null;
				return this._reflectStorageInfoNow();
			}
			this.storageInfoTimer = setTimeout(() => {
				this.storageInfoTimer = null;
				this._reflectStorageInfoNow().catch(() => {});
			}, 2000);
			return Promise.resolve();
		}

		async _reflectStorageInfoNow() {
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWAStoragePersisted',
				text: (navigator.storage?.persist) ? (await navigator.storage.persisted() ? 'yes' : 'no') : 'unavail',
			});
			const formatEstimate = ({ usage, quota }) =>
				`${formatBytes(usage)} of ${formatBytes(quota)} (${(usage / quota * 100).toFixed(2)}%)`;
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWAStorageQuota',
				text: (navigator.storage?.estimate) ? formatEstimate(await navigator.storage.estimate()) : 'unavail',
			});
		}

		reflectSplashCache() {
			try {
				const rawTitle = this.wiki.getTiddlerText('$:/SiteTitle', '').trim();
				const rawSub = this.wiki.getTiddlerText('$:/SiteSubtitle', '').trim();
				const title = rawTitle ? this.wiki.renderText('text/plain', 'text/vnd.tiddlywiki', rawTitle).trim() : '';
				const subtitle = rawSub ? this.wiki.renderText('text/plain', 'text/vnd.tiddlywiki', rawSub).trim() : '';
				const paletteName = this.wiki.getTiddlerText('$:/palette', '').trim();
				const paletteTid = paletteName ? this.wiki.getTiddler(paletteName) : null;
				const paletteData = paletteName ? this.wiki.getTiddlerData(paletteName, {}) : {};
				const cleanColor = (val) => {
					if (!val || typeof val !== 'string') return '';
					const v = val.trim();
					if (v.includes('<<') || v.includes('{{')) return '';
					return v;
				};
				const rawAllowLocked = this.wiki.getTiddlerText('$:/config/TiddlyPWA/Capture/AllowLockedCapture', 'yes')
					.trim()
					.toLowerCase();
				const allowLockedCapture = rawAllowLocked !== 'no' && rawAllowLocked !== 'false' && rawAllowLocked !== '0';
				const cache = {
					title: (title && title !== 'My TiddlyWiki') ? title : 'TiddlyPWA',
					subtitle: (subtitle && subtitle !== 'a reusable non-linear personal web notebook')
						? subtitle
						: 'Encrypted offline-first personal wiki',
					bg: cleanColor(paletteData['page-background']),
					surface: cleanColor(paletteData['tiddler-background']),
					fg: cleanColor(paletteData['foreground']),
					muted: cleanColor(paletteData['muted-foreground']),
					accent: cleanColor(paletteData['primary']),
					colorScheme: cleanColor(paletteTid?.fields?.['color-scheme']),
					layout: (typeof globalThis.innerWidth === 'number' && globalThis.innerWidth <= 720) ? 'mobile' : 'desktop',
					hasBiometric: Boolean(
						this.biometricSession || this.wiki.getTiddlerText('$:/status/TiddlyPWABiometricConfigured', 'no') === 'yes',
					),
					allowLockedCapture,
				};
				localStorage.setItem(`tiddlypwa-splash:${location.pathname}`, JSON.stringify(cache));
				localStorage.setItem(
					`tiddlypwa-allow-locked-capture:${location.pathname}`,
					allowLockedCapture ? 'yes' : 'no',
				);
			} catch (_e) {
				// Ignore localStorage quota or private browsing errors
			}
		}

		isReady() {
			return this.ready;
		}

		isBinaryContentType(type) {
			return Boolean(type && $tw.config?.contentTypeInfo?.[type]?.encoding === 'base64');
		}

		isLazyBlobEnabled() {
			const raw = this.wiki.getTiddlerText('$:/config/TiddlyPWA/LazyBlobEnabled', 'yes');
			const val = typeof raw === 'string' ? raw.trim().toLowerCase() : 'yes';
			return val !== 'no' && val !== 'false' && val !== '0';
		}

		getLazyBlobThresholdBytes() {
			const raw = this.wiki.getTiddlerText('$:/config/TiddlyPWA/LazyBlobThresholdKB', '64');
			const kb = typeof raw === 'string' ? Number(raw.trim()) : NaN;
			if (Number.isFinite(kb) && kb >= 0) {
				return Math.round(kb * 1024);
			}
			return DEFAULT_LAZY_BLOB_THRESHOLD;
		}

		estimateRecordBodyBytes(tid, record) {
			if (tid && typeof tid._blob_size === 'number' && Number.isFinite(tid._blob_size) && tid._blob_size >= 0) {
				return tid._blob_size;
			}
			if (tid && typeof tid._blob_size === 'string' && tid._blob_size.trim() !== '') {
				const parsed = Number(tid._blob_size);
				if (Number.isFinite(parsed) && parsed >= 0) return parsed;
			}
			if (record && record.sbct && typeof record.sbct.byteLength === 'number') {
				// Account for 5-byte framing header + 16-byte AES-GCM tag (padding is small)
				return Math.max(0, record.sbct.byteLength - 21);
			}
			return estimateTiddlerByteSize(tid);
		}

		shouldLazyLoadRecord(tid, record) {
			if (!tid || !record || !record.sbiv || !record.sbct) return false;
			if (!this.isLazyBlobEnabled()) return false;
			const estBytes = this.estimateRecordBodyBytes(tid, record);
			return isLazyBlobCandidate(
				{ ...tid, _blob_size: estBytes },
				this.getLazyBlobThresholdBytes(),
			);
		}

		/**
		 * Commit IndexedDB writes in chunked readwrite transactions to keep the UI responsive
		 * during large initial syncs and bulk pulls.
		 * @template T
		 * @param {readonly T[]} items
		 * @param {(store: IDBObjectStore, item: T) => void} writeItemFn
		 * @param {number} [chunkSize=50]
		 * @returns {Promise<number>} Number of transactions committed.
		 */
		async writeIdbInChunks(items, writeItemFn, chunkSize = 50) {
			if (!Array.isArray(items) || items.length === 0) return 0;
			const size = Math.max(1, Math.floor(chunkSize));
			let txCount = 0;
			for (let i = 0; i < items.length; i += size) {
				const slice = items.slice(i, i + size);
				const txn = this.db.transaction('tiddlers', 'readwrite');
				const store = txn.objectStore('tiddlers');
				for (const item of slice) {
					writeItemFn(store, item);
				}
				await new Promise((resolve, reject) => {
					txn.oncomplete = resolve;
					txn.onerror = () => reject(txn.error);
				});
				txCount += 1;
				if (i + size < items.length) {
					await new Promise((resolve) => setTimeout(resolve, 0));
				}
			}
			return txCount;
		}

		async getStorageStats() {
			let usage = null;
			let quota = null;
			let percent = null;
			/** @type {'yes' | 'no' | 'unavail'} */
			let persisted = 'unavail';
			try {
				if (navigator.storage?.persisted) {
					persisted = (await navigator.storage.persisted()) ? 'yes' : 'no';
				}
			} catch (_e) {
				persisted = 'unavail';
			}
			try {
				if (navigator.storage?.estimate) {
					const est = await navigator.storage.estimate();
					if (typeof est?.usage === 'number' && Number.isFinite(est.usage)) usage = est.usage;
					if (typeof est?.quota === 'number' && Number.isFinite(est.quota)) quota = est.quota;
					if (usage !== null && quota !== null && quota > 0) {
						percent = Math.round((usage / quota) * 10000) / 100;
					}
				}
			} catch (_e) {
				usage = null;
				quota = null;
				percent = null;
			}
			const overWarningThreshold = percent !== null && percent > 80;

			const categories = {
				text: { count: 0, bytes: 0 },
				binary: { count: 0, bytes: 0, lazyCount: 0, hydratedCount: 0 },
				trash: { count: 0, bytes: 0 },
			};
			try {
				const trashStats = await this.updateTrashCount();
				categories.trash.count = trashStats.count;
				categories.trash.bytes = trashStats.bytes;
			} catch (_e) {
				// Ignore trash stats error if DB not ready
			}
			const allEntries = [];
			for (const title of this.wiki.allTitles()) {
				if (
					title.startsWith('$:/temp/') ||
					title.startsWith('$:/state/') ||
					title.startsWith('$:/status/')
				) {
					continue;
				}
				const tid = this.wiki.getTiddler(title);
				if (!tid || !tid.fields || tid.fields['plugin-type']) continue;
				const type = tid.fields.type || 'text/vnd.tiddlywiki';
				const isBinary = this.isBinaryContentType(type) || isBinaryMimeType(type);
				const isSkinny = isSkinnyFields(tid.fields);
				let bytes = 0;
				if (isBinary) {
					const uri = tid.fields._canonical_uri;
					if (typeof uri === 'string' && this.blobRegistry.has(uri)) {
						bytes = this.blobRegistry.get(uri).rawBytes.byteLength;
					} else if (this.binaryByteSizes.has(title)) {
						bytes = this.binaryByteSizes.get(title);
					} else {
						bytes = estimateTiddlerByteSize(tid.fields);
					}
					categories.binary.count += 1;
					categories.binary.bytes += bytes;
					if (isSkinny) {
						categories.binary.lazyCount += 1;
					} else {
						categories.binary.hydratedCount += 1;
					}
				} else {
					bytes = typeof tid.fields.text === 'string' ? utfenc.encode(tid.fields.text).byteLength : 0;
					categories.text.count += 1;
					categories.text.bytes += bytes;
				}
				allEntries.push({ title, type, bytes, isBinary, isSkinny });
			}
			allEntries.sort((a, b) => b.bytes - a.bytes);
			const largestTiddlers = allEntries.slice(0, 10);

			return {
				quota: { usage, quota, percent, persisted, overWarningThreshold },
				categories,
				blobCache: this.blobCache.getStats(),
				largestTiddlers,
				lazyConfig: {
					enabled: this.isLazyBlobEnabled(),
					thresholdBytes: this.getLazyBlobThresholdBytes(),
				},
			};
		}

		purgeBlobCache() {
			const protectedTitles = new Set();
			for (const title of this.wiki.allTitles()) {
				const tid = this.wiki.getTiddler(title);
				if (isDraftTiddler(tid)) {
					protectedTitles.add(title);
					if (tid?.fields?.['draft.of']) {
						protectedTitles.add(tid.fields['draft.of']);
					}
				}
			}

			const cacheCleared = this.blobCache.clear();
			const thresholdBytes = this.getLazyBlobThresholdBytes();
			let revertedEntries = 0;
			let revertedBytes = 0;

			for (const title of this.wiki.allTitles()) {
				if (protectedTitles.has(title)) continue;
				const tid = this.wiki.getTiddler(title);
				if (!tid || !tid.fields || isSkinnyFields(tid.fields)) continue;
				const uri = tid.fields._canonical_uri;
				const hasBlobUrl = typeof uri === 'string' && uri.startsWith('blob:');
				const isBackedByStorage = hasBlobUrl || this.titleToHashBuf.has(title) || this.titleToHashB64.has(title);
				if (!isBackedByStorage) continue;

				const regEntry = hasBlobUrl ? this.blobRegistry.get(uri) : null;
				const byteSize = regEntry
					? regEntry.rawBytes.byteLength
					: (this.binaryByteSizes.get(title) ?? estimateTiddlerByteSize(tid.fields));
				if (!isLazyBlobCandidate({ ...tid.fields, _blob_size: byteSize }, thresholdBytes)) {
					continue;
				}

				const skinnyFields = { ...tid.fields };
				delete skinnyFields.text;
				delete skinnyFields._canonical_uri;
				skinnyFields._is_skinny = '';
				skinnyFields._blob_size = String(byteSize);
				this.binaryByteSizes.set(title, byteSize);
				this.releaseBlobForTitle(title);
				if ($tw.syncer?.titlesHaveBeenLazyLoaded) {
					delete $tw.syncer.titlesHaveBeenLazyLoaded[title];
				}
				if ($tw.syncer?.storeTiddler) {
					$tw.syncer.storeTiddler(skinnyFields);
				} else {
					this.wiki.addTiddler(new $tw.Tiddler(skinnyFields));
				}
				revertedEntries += 1;
				revertedBytes += byteSize;
			}

			for (const blobUrl of [...this.blobRegistry.keys()]) {
				this.revokeBlobUrlIfUnreferenced(blobUrl);
			}

			return {
				clearedEntries: Math.max(cacheCleared.clearedEntries, revertedEntries),
				freedBytes: Math.max(cacheCleared.freedBytes, revertedBytes),
			};
		}

		async hydrateAllSkinnyBlobs(titles) {
			const candidateTitles = Array.isArray(titles) ? titles : this.wiki.allTitles();
			const skinnyTitles = [];
			for (const title of candidateTitles) {
				const tid = this.wiki.getTiddler(title);
				if (tid && isSkinnyFields(tid.fields)) {
					skinnyTitles.push(title);
				}
			}
			if (skinnyTitles.length === 0) {
				return { hydratedTitles: [], count: 0 };
			}
			const hydratedTitles = [];
			await processInChunks(
				skinnyTitles,
				async (title) => {
					const hydrated = await this._loadTiddler(title);
					if (hydrated) {
						delete hydrated._is_skinny;
						delete hydrated._blob_size;
						if ($tw.syncer?.storeTiddler) {
							$tw.syncer.storeTiddler(hydrated);
						} else {
							this.wiki.addTiddler(new $tw.Tiddler(hydrated));
						}
						hydratedTitles.push(title);
					}
				},
				{ chunkSize: 16, concurrency: 4, yieldToEventLoop: true },
			);
			return { hydratedTitles, count: hydratedTitles.length };
		}

		revokeBlobUrlIfUnreferenced(blobUrl) {
			if (!blobUrl || !blobUrl.startsWith('blob:')) return;
			for (const activeUrl of this.titleBlobUrls.values()) {
				if (activeUrl === blobUrl) return;
			}
			this.blobRegistry.delete(blobUrl);
			try {
				URL.revokeObjectURL(blobUrl);
			} catch (_e) {
				// Ignore revoke failures in restricted environments
			}
		}

		bindBlobTitle(title, blobUrl) {
			if (!title || !blobUrl || !blobUrl.startsWith('blob:')) return;
			const prevUrl = this.titleBlobUrls.get(title);
			this.titleBlobUrls.set(title, blobUrl);
			if (prevUrl && prevUrl !== blobUrl) {
				this.revokeBlobUrlIfUnreferenced(prevUrl);
			}
		}

		releaseBlobForTitle(title) {
			if (!title) return;
			const prevUrl = this.titleBlobUrls.get(title);
			if (prevUrl) {
				this.titleBlobUrls.delete(title);
				this.revokeBlobUrlIfUnreferenced(prevUrl);
			}
		}

		revokeTempBlob(tid) {
			const uri = tid?._canonical_uri || tid?.fields?._canonical_uri;
			if (uri && typeof uri === 'string' && uri.startsWith('blob:')) {
				this.revokeBlobUrlIfUnreferenced(uri);
			}
		}

		async registerBinaryBlob(title, decryptedBuf, mimeType, cacheKey = null) {
			const rawBytes = await decodeDataToBytes(decryptedBuf);
			const sha256B64 = await b64enc(await crypto.subtle.digest('SHA-256', rawBytes));
			const effectiveMime = mimeType || 'application/octet-stream';
			if (title) {
				this.binaryByteSizes.set(title, rawBytes.byteLength);
				const prevUrl = this.titleBlobUrls.get(title);
				const prevEntry = prevUrl ? this.blobRegistry.get(prevUrl) : null;
				if (prevEntry && prevEntry.sha256B64 === sha256B64 && prevEntry.mimeType === effectiveMime) {
					const keyForCache = cacheKey || this.titleToHashB64.get(title);
					if (keyForCache) {
						this.blobCache.set(
							keyForCache,
							{ blobUrl: prevUrl, rawBytes: prevEntry.rawBytes, mimeType: effectiveMime, sha256B64, title },
							prevEntry.rawBytes.byteLength,
						);
					}
					return prevUrl;
				}
			}
			const blobUrl = URL.createObjectURL(new Blob([rawBytes], { type: effectiveMime }));
			this.blobRegistry.set(blobUrl, { rawBytes, mimeType: effectiveMime, sha256B64 });
			if (title) {
				this.bindBlobTitle(title, blobUrl);
			}
			const keyForCache = cacheKey || (title ? this.titleToHashB64.get(title) : null);
			if (keyForCache) {
				this.blobCache.set(
					keyForCache,
					{ blobUrl, rawBytes, mimeType: effectiveMime, sha256B64, title: title || '' },
					rawBytes.byteLength,
				);
			}
			return blobUrl;
		}

		updateConflictCount(broadcast = true) {
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWAConflictsCount',
				text: String(this.wiki.filterTiddlers('[tag[$:/tags/TiddlyPWA/Conflict]]').length),
			});
			this.syncAppBadge();
			if (broadcast) {
				this.broadcastTabEvent({ type: 'conflicts-updated' });
			}
		}

		openConflictsView() {
			this.wiki.addTiddler({ title: '$:/state/tab-1749438307', text: '$:/plugins/mblackman/tiddlypwa/config' });
			this.wiki.addTiddler({
				title: '$:/state/tab--84302341',
				text: '$:/plugins/mblackman/tiddlypwa/config-sync',
			});
			try {
				const story = new $tw.Story({ wiki: this.wiki });
				if (this.wiki.tiddlerExists('$:/ControlPanel') || this.wiki.isShadowTiddler('$:/ControlPanel')) {
					story.navigateTiddler('$:/ControlPanel');
				} else {
					story.navigateTiddler('$:/plugins/mblackman/tiddlypwa/config-conflicts');
				}
			} catch (_e) {
				this.wiki.addTiddler({
					title: '$:/StoryList',
					text: '',
					list: ['$:/ControlPanel'],
				});
			}
		}

		getMergeEngine() {
			if (this.mergeEngine && typeof this.mergeEngine.mergeTiddler === 'function') {
				return this.mergeEngine;
			}
			return defaultMergeEngine;
		}

		isRecordCleanlySynced(existing) {
			if (!existing || existing.deleted || !existing.iv || !existing.ct) return false;
			const mtimeMs = existing.mtime instanceof Date ? existing.mtime.getTime() : 0;
			if (!mtimeMs) return false;
			const state = existing.serverSyncState;
			if (state && typeof state === 'object' && Object.keys(state).length > 0) {
				return Object.values(state).some(
					(entry) => entry && entry.syncedLocalMtime != null && entry.syncedLocalMtime === mtimeMs,
				);
			}
			return existing.baseMtime instanceof Date && existing.baseMtime.getTime() === mtimeMs;
		}

		captureBaseEnc(existing) {
			if (!existing) return undefined;
			if (existing.baseEnc && existing.baseEnc.iv && existing.baseEnc.ct) {
				return existing.baseEnc;
			}
			if (this.isRecordCleanlySynced(existing)) {
				return {
					iv: existing.iv,
					ct: existing.ct,
					...(existing.sbiv && existing.sbct ? { sbiv: existing.sbiv, sbct: existing.sbct } : {}),
				};
			}
			return undefined;
		}

		async decryptBaseAncestor(record) {
			if (!record || !record.baseEnc || !record.baseEnc.iv || !record.baseEnc.ct) return null;
			return await this.decryptRawTiddler({
				thash: record.thash,
				iv: record.baseEnc.iv,
				ct: record.baseEnc.ct,
				sbiv: record.baseEnc.sbiv,
				sbct: record.baseEnc.sbct,
				deleted: false,
			});
		}

		async pruneBaseAncestor(title) {
			if (!title || !this.db || !this.mackey) return;
			try {
				const thash = await this.titlehash(title);
				await new Promise((resolve, reject) => {
					const txn = this.db.transaction('tiddlers', 'readwrite');
					const store = txn.objectStore('tiddlers');
					const getReq = store.get(thash);
					getReq.onsuccess = () => {
						const current = getReq.result;
						if (current && current.baseEnc !== undefined) {
							delete current.baseEnc;
							store.put(current);
						}
					};
					txn.oncomplete = () => resolve();
					txn.onerror = () => reject(txn.error);
				});
			} catch (e) {
				console.warn('Failed to prune base ancestor for', title, e);
			}
		}

		async encryptTiddlerFields(fields, thash) {
			const tiddler = fields instanceof $tw.Tiddler ? fields : new $tw.Tiddler(fields);
			const key = this.enckey(thash);
			const isBin = this.isBinaryContentType(tiddler.fields.type) ||
				(tiddler.fields.title ? this.wiki.isBinaryTiddler(tiddler.fields.title) : false);
			const textVal = typeof tiddler.fields.text === 'string' ? tiddler.fields.text : '';
			const isSepBody = Boolean(textVal) && (isBin || textVal.length > 256);
			const isBlobUrl = typeof tiddler.fields._canonical_uri === 'string' &&
				tiddler.fields._canonical_uri.startsWith('blob:');
			const blobEntry = isBlobUrl ? this.blobRegistry.get(tiddler.fields._canonical_uri) : null;
			const json = JSON.stringify(
				Object.keys(tiddler.fields).reduce((o, k) => {
					if (tiddler.fields[k] === undefined || tiddler.fields[k] === null) return o;
					if (k === '_is_skinny' || k === '_blob_size') return o;
					if (k === 'text' && isSepBody) return o;
					if (k === '_canonical_uri' && isBlobUrl) return o;
					o[k] = tiddler.getFieldString(k);
					return o;
				}, Object.create(null)),
			);
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const ct = await crypto.subtle.encrypt(
				{ name: 'AES-GCM', iv },
				key,
				await encodeData(json, false, 256),
			);
			let sbiv, sbct;
			if (isSepBody) {
				sbiv = crypto.getRandomValues(new Uint8Array(12));
				sbct = await crypto.subtle.encrypt(
					{ name: 'AES-GCM', iv: sbiv },
					key,
					await encodeData(textVal, isBin, 256),
				);
			} else if (blobEntry) {
				sbiv = crypto.getRandomValues(new Uint8Array(12));
				sbct = await crypto.subtle.encrypt(
					{ name: 'AES-GCM', iv: sbiv },
					key,
					await encodeBinaryBytes(blobEntry.rawBytes, 256),
				);
			}
			return { iv, ct, sbiv, sbct };
		}

		recordAutoMerge(title) {
			const prevCount = parseInt(this.wiki.getTiddlerText('$:/status/TiddlyPWAAutoMergeCount', '0'), 10) || 0;
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWAAutoMergeCount',
				text: String(prevCount + 1),
			});
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWALastAutoMerge',
				text: String(title || ''),
			});
		}

		resolveConflict({ conflictTitle, action, mergedFields } = {}) {
			if (!conflictTitle) return Promise.resolve();
			const initialConflictTid = this.wiki.getTiddler(conflictTitle);
			if (!initialConflictTid) {
				this.updateConflictCount();
				return Promise.resolve();
			}
			const initialOrigTitle = initialConflictTid.fields['tiddlypwa-conflict-of'];
			const skinnyToHydrate = [];
			if (isSkinnyFields(initialConflictTid.fields)) {
				skinnyToHydrate.push(conflictTitle);
			}
			if (initialOrigTitle) {
				const origTid = this.wiki.getTiddler(initialOrigTitle);
				if (origTid && isSkinnyFields(origTid.fields)) {
					skinnyToHydrate.push(initialOrigTitle);
				}
			}
			const runResolution = () => {
				const conflictTid = this.wiki.getTiddler(conflictTitle);
				if (!conflictTid) {
					this.updateConflictCount();
					return Promise.resolve();
				}
				return this._resolveConflictSync({ conflictTid, conflictTitle, action, mergedFields });
			};
			if (skinnyToHydrate.length > 0) {
				return this.hydrateAllSkinnyBlobs(skinnyToHydrate).then(() => runResolution());
			}
			return runResolution();
		}

		_resolveConflictSync({ conflictTid, conflictTitle, action, mergedFields }) {
			const origTitle = conflictTid.fields['tiddlypwa-conflict-of'];
			let payload = null;
			const rawPayload = conflictTid.fields['tiddlypwa-conflict-payload'];
			if (typeof rawPayload === 'string' && rawPayload.trim()) {
				try {
					payload = JSON.parse(rawPayload);
				} catch (_e) {
					payload = null;
				}
			}

			const stripConflictMetadata = (rawFields, targetTitle) => {
				const nextFields = Object.create(null);
				for (const [k, v] of Object.entries(rawFields || {})) {
					if (k === 'title' || k.startsWith('tiddlypwa-conflict-')) {
						continue;
					}
					nextFields[k] = v;
				}
				const cleanTags = $tw.utils.parseStringArray(rawFields?.tags || '').filter(
					(t) => t !== '$:/tags/TiddlyPWA/Conflict',
				);
				if (cleanTags.length > 0) {
					nextFields.tags = cleanTags;
				} else {
					delete nextFields.tags;
				}
				nextFields.title = targetTitle;
				nextFields.modified = new Date();
				return nextFields;
			};

			const applyResolvedFields = (targetTitle, nextFields) => {
				if (!targetTitle) return;
				const cachedHash = this.titleToHashB64.get(targetTitle);
				if (cachedHash) {
					this.blobCache.delete(cachedHash);
				}
				if (typeof nextFields._canonical_uri === 'string' && nextFields._canonical_uri.startsWith('blob:')) {
					if (this.blobRegistry.has(nextFields._canonical_uri)) {
						this.bindBlobTitle(targetTitle, nextFields._canonical_uri);
					} else {
						const existingTid = this.wiki.getTiddler(targetTitle);
						const existingUri = existingTid?.fields?._canonical_uri;
						if (
							typeof existingUri === 'string' && existingUri.startsWith('blob:') && this.blobRegistry.has(existingUri)
						) {
							nextFields._canonical_uri = existingUri;
						}
					}
				} else {
					this.releaseBlobForTitle(targetTitle);
				}
				this.wiki.addTiddler(new $tw.Tiddler(nextFields));
				const draftTitle = this.wiki.findDraft?.(targetTitle) || `Draft of '${targetTitle}'`;
				if (this.wiki.tiddlerExists(draftTitle)) {
					this.wiki.deleteTiddler(draftTitle);
				}
			};

			const deleteOriginalIfPresent = (targetTitle) => {
				if (!targetTitle) return;
				if (this.wiki.tiddlerExists(targetTitle)) {
					this.wiki.deleteTiddler(targetTitle);
				}
				this.releaseBlobForTitle(targetTitle);
				const draftTitle = this.wiki.findDraft?.(targetTitle) || `Draft of '${targetTitle}'`;
				if (this.wiki.tiddlerExists(draftTitle)) {
					this.wiki.deleteTiddler(draftTitle);
				}
			};

			if (action === 'keep-conflict') {
				if (origTitle) {
					applyResolvedFields(origTitle, stripConflictMetadata(conflictTid.fields, origTitle));
				}
			} else if (action === 'keep-local') {
				if (origTitle) {
					if (payload && payload.local && typeof payload.local === 'object') {
						applyResolvedFields(origTitle, stripConflictMetadata(payload.local, origTitle));
					} else if (payload && payload.local === null) {
						deleteOriginalIfPresent(origTitle);
					} else if (conflictTid.fields['tiddlypwa-conflict-source'] === 'local') {
						applyResolvedFields(origTitle, stripConflictMetadata(conflictTid.fields, origTitle));
					}
				}
			} else if (action === 'keep-remote') {
				if (origTitle) {
					if (payload && payload.remote && typeof payload.remote === 'object') {
						applyResolvedFields(origTitle, stripConflictMetadata(payload.remote, origTitle));
					} else if (payload && payload.remote === null) {
						deleteOriginalIfPresent(origTitle);
					} else if (conflictTid.fields['tiddlypwa-conflict-source'] === 'remote') {
						applyResolvedFields(origTitle, stripConflictMetadata(conflictTid.fields, origTitle));
					}
				}
			} else if (action === 'keep-edited') {
				if (origTitle) {
					const editedSource = (payload && payload.local && typeof payload.local === 'object')
						? payload.local
						: (payload && payload.remote && typeof payload.remote === 'object')
						? payload.remote
						: conflictTid.fields;
					applyResolvedFields(origTitle, stripConflictMetadata(editedSource, origTitle));
				}
			} else if (action === 'confirm-delete') {
				if (origTitle) {
					deleteOriginalIfPresent(origTitle);
				}
			} else if (action === 'apply-merged') {
				let parsed = null;
				if (typeof mergedFields === 'string' && mergedFields.trim()) {
					try {
						parsed = JSON.parse(mergedFields);
					} catch (e) {
						this.logger.alert('Invalid mergedFields JSON in apply-merged', e);
						return Promise.resolve();
					}
				} else if (mergedFields && typeof mergedFields === 'object') {
					parsed = mergedFields;
				}
				if (!parsed || typeof parsed !== 'object') {
					this.logger.alert('Missing mergedFields in apply-merged');
					return Promise.resolve();
				}
				const targetTitle = origTitle || parsed.title;
				if (targetTitle) {
					applyResolvedFields(targetTitle, stripConflictMetadata(parsed, targetTitle));
				}
			}
			// 'discard-conflict' keeps the canonical tiddler intact and deletes the conflict copy.
			this.wiki.deleteTiddler(conflictTitle);
			this.releaseBlobForTitle(conflictTitle);
			this.updateConflictCount();
			return origTitle ? this.pruneBaseAncestor(origTitle) : Promise.resolve();
		}

		checkDraftCollision(title, fullTid, mtime) {
			if (!title || !fullTid) return false;
			const draftTitle = this.wiki.findDraft?.(title) || `Draft of '${title}'`;
			if (!this.wiki.tiddlerExists(draftTitle)) return false;
			const baseTid = this.wiki.getTiddler(title);
			const baseIsFull = baseTid && !isSkinnyFields(baseTid.fields);
			const changedVsBase = !baseIsFull || !this.tiddlersAreEqual(baseTid.fields, fullTid);
			const draftTid = this.wiki.getTiddler(draftTitle);
			const draftFields = draftTid?.fields || {};
			const changedVsDraft = !this.tiddlersAreEqual(draftFields, fullTid, { checkDraftTitle: true });
			if (changedVsBase && changedVsDraft) {
				const localDraftClean = { ...draftFields, title };
				delete localDraftClean['draft.of'];
				delete localDraftClean['draft.title'];
				const baseFields = baseIsFull ? { ...baseTid.fields } : null;
				const engine = this.getMergeEngine();
				const mergeRes = engine ? engine.mergeTiddler(baseFields, localDraftClean, fullTid) : null;
				const conflictMeta = {
					kind: mergeRes?.kind && mergeRes.kind !== 'merged' ? mergeRes.kind : 'field-conflict',
					deleteSide: mergeRes?.deleteSide || null,
					conflictingFields: mergeRes?.conflictingFields?.length ? mergeRes.conflictingFields : ['text'],
					autoMergedFields: mergeRes?.autoMergedFields || [],
					base: baseFields,
					local: localDraftClean,
					remote: fullTid,
				};
				const conflictTid = this.createConflictTiddler(fullTid, title, 'remote', mtime || new Date(), conflictMeta);
				if (
					typeof conflictTid.fields._canonical_uri === 'string' && conflictTid.fields._canonical_uri.startsWith('blob:')
				) {
					this.bindBlobTitle(conflictTid.fields.title, conflictTid.fields._canonical_uri);
				}
				this.wiki.addTiddler(conflictTid);
				this.updateConflictCount();
				this.wiki.deleteTiddler('$:/temp/HideConflictBanner');
				this.logger.log(
					`Notice: "${title}" was updated on another device while you have a draft open! A remote conflict copy "${conflictTid.fields.title}" has been preserved.`,
				);
				return true;
			}
			return false;
		}

		hydrateWikiBlobsTemporarily(fn) {
			const origGetTiddler = this.wiki.getTiddler;
			const hydrated = new Map();
			for (const title of this.wiki.allTitles()) {
				const tid = origGetTiddler.call(this.wiki, title);
				const uri = tid?.fields?._canonical_uri;
				if (typeof uri === 'string' && uri.startsWith('blob:') && this.blobRegistry.has(uri)) {
					const entry = this.blobRegistry.get(uri);
					const nextFields = { ...tid.fields, text: b64encSync(entry.rawBytes) };
					delete nextFields._canonical_uri;
					delete nextFields._is_skinny;
					delete nextFields._blob_size;
					hydrated.set(title, new $tw.Tiddler(nextFields));
				}
			}
			this.wiki.getTiddler = function (title) {
				return hydrated.get(title) || origGetTiddler.call(this, title);
			};
			try {
				return fn();
			} finally {
				this.wiki.getTiddler = origGetTiddler;
			}
		}

		async exportSingleFile(variables = {}) {
			if (!$tw.saverHandler?.saveWiki) return;
			const runExport = async () => {
				await this.hydrateAllSkinnyBlobs();
				this.hydrateWikiBlobsTemporarily(() => {
					$tw.saverHandler.saveWiki({
						wiki: this.wiki,
						method: 'download',
						downloadType: 'text/plain',
						variables,
					});
				});
			};
			if (this.wakeLock && wakeLockMod) {
				await this.wakeLock.withWakeLock(wakeLockMod.WAKE_LOCK_REASONS.EXPORT, runExport);
			} else {
				await runExport();
			}
		}

		ensureSaverHydrationWrapper() {
			if (this.wrappedSaverHandler || !$tw.saverHandler?.saveWiki) return;
			this.wrappedSaverHandler = true;
			const origSaveWiki = $tw.saverHandler.saveWiki.bind($tw.saverHandler);
			$tw.saverHandler.saveWiki = (options = {}) => {
				if (options.method === 'download') {
					const hasSkinny = this.wiki.allTitles().some((title) => {
						const tid = this.wiki.getTiddler(title);
						return Boolean(tid && isSkinnyFields(tid.fields));
					});
					if (hasSkinny) {
						return this.hydrateAllSkinnyBlobs().then(() =>
							this.hydrateWikiBlobsTemporarily(() => origSaveWiki(options))
						);
					}
					return this.hydrateWikiBlobsTemporarily(() => origSaveWiki(options));
				}
				return origSaveWiki(options);
			};
		}

		/**
		 * Decrypt and parse a tiddler's encrypted metadata envelope.
		 * @param {{ thash: ArrayBuffer|ArrayBufferView, iv: Uint8Array, ct: ArrayBuffer }} record
		 * @returns {Promise<Record<string, any>>}
		 */
		async parseEncryptedTiddler({ thash, iv, ct }) {
			return JSON.parse(
				await decodeData(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, this.enckey(thash), ct)),
			);
		}

		/**
		 * Decrypt a stored IndexedDB tiddler record including any separate body or binary blob.
		 * @param {EncryptedTiddlerRecord|null|undefined} record
		 * @param {{ registerForTitle?: boolean }} [options]
		 * @returns {Promise<Record<string, any>|null>}
		 */
		async decryptRawTiddler(record, { registerForTitle = false } = {}) {
			if (!record || record.deleted || !record.ct || !record.iv) return null;
			try {
				const tid = await this.parseEncryptedTiddler(record);
				if (record.sbiv && record.sbct) {
					const decryptedBuf = await crypto.subtle.decrypt(
						{ name: 'AES-GCM', iv: record.sbiv },
						this.enckey(record.thash),
						record.sbct,
					);
					if (this.isBinaryContentType(tid.type)) {
						tid._canonical_uri = await this.registerBinaryBlob(
							registerForTitle ? tid.title : null,
							decryptedBuf,
							tid.type,
						);
					} else {
						tid.text = await decodeData(decryptedBuf);
					}
				}
				return tid;
			} catch (e) {
				this.logger.alert('Failed to decrypt conflicting tiddler payload', e);
				return null;
			}
		}

		tiddlersAreEqual(a, b, { checkDraftTitle = false } = {}) {
			if (!a || !b) return false;
			if (checkDraftTitle && a['draft.title'] && b.title && a['draft.title'] !== b.title) {
				return false;
			}
			const uriA = a._canonical_uri;
			const uriB = b._canonical_uri;
			const bothBlobs = typeof uriA === 'string' && uriA.startsWith('blob:') &&
				typeof uriB === 'string' && uriB.startsWith('blob:');
			if (bothBlobs) {
				const entryA = this.blobRegistry.get(uriA);
				const entryB = this.blobRegistry.get(uriB);
				if (entryA && entryB) {
					if (entryA.sha256B64 !== entryB.sha256B64) return false;
				} else if (uriA !== uriB) {
					return false;
				}
			}
			if ((a.text || '') !== (b.text || '')) return false;
			const ignored = new Set([
				'modified',
				'created',
				'revision',
				'revision-tag',
				'text',
				'title',
				'draft.of',
				'draft.title',
			]);
			if (bothBlobs) ignored.add('_canonical_uri');
			const normVal = (k, v) => {
				if (k === 'tags') return Array.isArray(v) ? $tw.utils.stringifyList(v) : String(v ?? '');
				if (v instanceof Date) return v.toISOString();
				return String(v ?? '');
			};
			const keysA = Object.keys(a).filter((k) => !ignored.has(k) && a[k] !== undefined && a[k] !== '');
			const keysB = Object.keys(b).filter((k) => !ignored.has(k) && b[k] !== undefined && b[k] !== '');
			if (keysA.length !== keysB.length) return false;
			return keysA.every((k) => normVal(k, a[k]) === normVal(k, b[k]));
		}

		formatConflictTitle(baseTitle, date) {
			const cleanBase = baseTitle.replace(/\s*\(Conflict\s+[^)]+\)$/, '');
			const pad = (n) => String(n).padStart(2, '0');
			const d = date instanceof Date ? date : new Date(date);
			const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${
				pad(d.getMinutes())
			}:${pad(d.getSeconds())}`;
			let candidate = `${cleanBase} (Conflict ${dateStr})`;
			let counter = 2;
			while (this.wiki.tiddlerExists(candidate)) {
				candidate = `${cleanBase} (Conflict ${dateStr} ${counter++})`;
			}
			return candidate;
		}

		createConflictTiddler(sourceTid, originalTitle, source, date, conflictMeta = null) {
			const conflictTitle = this.formatConflictTitle(originalTitle, date);
			const originalTags = $tw.utils.parseStringArray(sourceTid.tags || '');
			const newTags = Array.from(new Set([...originalTags, '$:/tags/TiddlyPWA/Conflict']));
			const d = date instanceof Date ? date : new Date(date);

			const conflictFields = {
				...sourceTid,
				title: conflictTitle,
				tags: $tw.utils.stringifyList(newTags),
				'tiddlypwa-conflict-of': originalTitle,
				'tiddlypwa-conflict-source': source,
				'tiddlypwa-conflict-date': d.toISOString(),
			};
			if (conflictMeta && typeof conflictMeta === 'object') {
				const kind = conflictMeta.kind || 'field-conflict';
				const conflictingFields = Array.isArray(conflictMeta.conflictingFields) ? conflictMeta.conflictingFields : [];
				const autoMergedFields = Array.isArray(conflictMeta.autoMergedFields) ? conflictMeta.autoMergedFields : [];
				const deleteSide = conflictMeta.deleteSide || null;
				conflictFields['tiddlypwa-conflict-kind'] = kind;
				if (kind === 'delete-conflict' || deleteSide) {
					conflictFields['tiddlypwa-conflict-delete-side'] = deleteSide || '';
				}
				conflictFields['tiddlypwa-conflict-fields'] = $tw.utils.stringifyList(conflictingFields);
				conflictFields['tiddlypwa-conflict-payload'] = JSON.stringify({
					kind,
					conflictingFields,
					autoMergedFields,
					deleteSide,
					base: conflictMeta.base || null,
					local: conflictMeta.local || null,
					remote: conflictMeta.remote || null,
				});
			}
			return new $tw.Tiddler(conflictFields);
		}

		async initialRead() {
			this.storyListHash = await this.titlehash('$:/StoryList');
			let preserveDrafts = false;
			try {
				preserveDrafts = globalThis.sessionStorage?.getItem(PRESERVE_DRAFTS_SESSION_KEY) === '1';
			} catch (_e) {
				preserveDrafts = false;
			}
			const toDecrypt = await adb(this.db.transaction('tiddlers').objectStore('tiddlers').getAll());
			this.logger.log('Titles to read: ', toDecrypt.length);
			console.time('initial decrypt');
			const decryptOne = async (record) => {
				const { thash, iv, ct, sbiv, sbct } = record;
				// not isReady yet, can safely addTiddler
				const tid = await this.parseEncryptedTiddler({ thash, ct, iv });
				if (isDraftTiddler(tid)) {
					this.db.transaction('tiddlers', 'readwrite').objectStore('tiddlers').delete(thash);
					if (!preserveDrafts) {
						return null;
					}
				}
				const b64thash = await b64enc(thash);
				if (tid?.title) {
					this.registerTitleHash(tid.title, thash, b64thash);
				}
				if (sbiv && sbct) {
					if (this.shouldLazyLoadRecord(tid, record)) {
						const estBytes = this.estimateRecordBodyBytes(tid, record);
						tid._is_skinny = '';
						tid._blob_size = String(estBytes);
						if (tid.title) {
							this.binaryByteSizes.set(tid.title, estBytes);
						}
					} else {
						const decryptedBuf = await crypto.subtle.decrypt(
							{ name: 'AES-GCM', iv: sbiv },
							this.enckey(thash),
							sbct,
						);
						if (this.isBinaryContentType(tid.type)) {
							const blobUrl = await this.registerBinaryBlob(tid.title, decryptedBuf, tid.type, b64thash);
							tid._canonical_uri = blobUrl;
							const entry = this.blobRegistry.get(blobUrl);
							if (entry) this.savedBlobSha.set(b64thash, entry.sha256B64);
						} else {
							tid.text = await decodeData(decryptedBuf);
						}
					}
				}
				return tid;
			};
			const records = toDecrypt.filter((r) => !r.deleted);
			if (records.length > 0) {
				this.modal?.setProgress?.(
					0,
					`Decrypting ${records.length.toLocaleString()} ${records.length === 1 ? 'tiddler' : 'tiddlers'}…`,
				);
			} else {
				this.modal?.setProgress?.(100, 'Preparing workspace…');
			}
			const toAdd = [];
			// Decrypt the first record alone so a wrong key fails fast, then decrypt the rest in
			// bounded-concurrency chunks with event-loop yielding so the UI remains responsive.
			if (records.length > 0) {
				try {
					const firstTid = await decryptOne(records[0]);
					if (firstTid) toAdd.push(firstTid);
					this.modal?.setProgress?.(Math.round(100 / records.length), 'Decrypting tiddlers…');
				} catch (e) {
					this.logger.log('Title decryption failed for first record:', await b64enc(records[0].thash));
					console.error(e);
					return false;
				}
			}
			if (records.length > 1) {
				try {
					const restTids = await processInChunks(
						records.slice(1),
						decryptOne,
						{
							chunkSize: 32,
							concurrency: 8,
							yieldToEventLoop: true,
							onChunkProgress: (completed) => {
								const pct = Math.round(100 * (completed + 1) / records.length);
								this.modal?.setProgress?.(pct, 'Decrypting tiddlers…');
							},
						},
					);
					for (const tid of restTids) {
						if (tid) toAdd.push(tid);
					}
				} catch (e) {
					this.logger.log('Title decryption failed during chunked initialRead');
					console.error(e);
					return false;
				}
			}
			console.timeEnd('initial decrypt');
			console.time('initial add');
			this.modal?.setProgress?.(100, 'Loading tiddlers…');
			// Waiting for one change event prevents unlocking before the adding is actually done
			const themHandlers = toAdd.length > 0 ? this.firstChange() : Promise.resolve();
			// Adds are batched all together SYNCHRONOUSLY to prevent event handlers from running on every add!
			// storeTiddler is basically addTiddler but store info to prevent syncer from creating save tasks later
			for (const tid of toAdd) $tw.syncer.storeTiddler(tid);
			if (preserveDrafts) {
				try {
					globalThis.sessionStorage?.removeItem(PRESERVE_DRAFTS_SESSION_KEY);
				} catch (_e) {
					// ignore
				}
			}
			const deletedRecords = toDecrypt.filter((r) => r.deleted);
			if (deletedRecords.length > 0 && this.tiddlersInFile.size > 0) {
				const deletedHashes = new Set(await Promise.all(deletedRecords.map((r) => b64enc(r.thash))));
				for (const fileTitle of this.tiddlersInFile) {
					const fileTid = this.wiki.getTiddler(fileTitle);
					const isBundledRuntime = fileTitle === '$:/core' ||
						!!fileTid?.fields?.['plugin-type'] ||
						!!fileTid?.fields?.['module-type'] ||
						(fileTitle.startsWith('$:/') && fileTid?.fields?.type === 'application/javascript');
					if (isBundledRuntime) continue;
					if (deletedHashes.has(await b64enc(await this.titlehash(fileTitle)))) {
						if ($tw.syncer?.tiddlerInfo) {
							delete $tw.syncer.tiddlerInfo[fileTitle];
						}
						this.wiki.deleteTiddler(fileTitle);
					}
				}
			}
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWAConflictsCount',
				text: String(this.wiki.filterTiddlers('[tag[$:/tags/TiddlyPWA/Conflict]]').length),
			});
			// If the page was already rendered from the app file (boot gate released early), the old
			// $:/DefaultTiddlers has been used, so reopen the startup story within this same change batch.
			// Otherwise the core "story" startup task will open the right tiddlers when the gate is released.
			if (this.bootReleased) this.openStartupStory();
			await themHandlers; // ha
			console.timeEnd('initial add');
			this.ready = true;
			// Let the core "story" and "render" startup tasks run now, rendering the page once with real content.
			this.releaseBoot();
			setTimeout(() => {
				try {
					$tw.__update_tiddlypwa_manifest__();
				} catch (e) {
					console.error(e);
				}
			}, 300);
			// Not needed to show the wiki, so keep them off the unlock path
			this.persistPushKeyForServiceWorker()
				.then(() => this.drainPendingPushClicks())
				.catch((e) => console.error(e));
			this.scheduleNotificationRuleSync();
			this.scheduleWatcherSync();
			this.backgroundSync();
			return true;
		}

		openStartupStory() {
			const defaultTiddlersFilter = this.wiki.getTiddlerText('$:/DefaultTiddlers', '');
			const list = defaultTiddlersFilter ? this.wiki.filterTiddlers(defaultTiddlersFilter) : [];
			if (list.length > 0) {
				this.wiki.addTiddler({
					title: '$:/StoryList',
					text: '',
					list,
				});
			}
		}

		initDb(db) {
			db.createObjectStore('metadata', { autoIncrement: true });
			db.createObjectStore('session', { autoIncrement: true });
			db.createObjectStore('syncservers', { autoIncrement: true });
			db.createObjectStore('tiddlers', { keyPath: 'thash' });
		}

		dropDb() {
			const instdesc = `(origin: ${location.origin}; path: ${location.pathname})`;
			if (!confirm(`Are you sure you want to DELETE the local data for this instance ${instdesc} of TiddlyPWA?`)) {
				return;
			}
			if (this.db) {
				this.db.close();
				this.db = undefined;
			}
			this.broadcastTabEvent({ type: 'vault-locked' });
			this.stopRealtimeMonitor('disabled');
			$tw.syncer.isDirty = () => false; // skip the onbeforeunload
			Promise.all([
				adb(indexedDB.deleteDatabase(`tiddlypwa:${location.pathname}`)),
				adb(indexedDB.deleteDatabase(this.getPushDbName())).catch(() => {}),
				typeof caches !== 'undefined' ? caches.delete(this.getScopedCacheName()).catch(() => {}) : Promise.resolve(),
			]).then((_) => location.reload())
				.catch((e) => this.logger.alert('Failed to delete database!', e));
		}

		/**
		 * Derive AES-GCM tiddler encryption keys, HMAC title key, push encryption key,
		 * and Ed25519 watcher signing key from 32-byte master key material via HKDF-SHA-256.
		 * @param {BufferSource} basebits
		 * @returns {Promise<void>}
		 */
		async deriveKeysFromBasebits(basebits) {
			const basekey = await crypto.subtle.importKey('raw', basebits, 'HKDF', false, ['deriveKey', 'deriveBits']);
			this.enckeys = await Promise.all(
				[...Array(8).keys()].map((i) =>
					crypto.subtle.deriveKey(
						{
							name: 'HKDF',
							hash: 'SHA-256',
							salt: utfenc.encode('tiddly.pwa.tiddlers.' + i),
							info: new Uint8Array(),
						},
						basekey,
						{ name: 'AES-GCM', length: 256 },
						false,
						['encrypt', 'decrypt'],
					)
				),
			);
			this.mackey = await crypto.subtle.deriveKey(
				{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.titles'), info: new Uint8Array() },
				basekey,
				{ name: 'HMAC', hash: 'SHA-256' },
				false,
				['sign'],
			);
			this.pushKey = await crypto.subtle.deriveKey(
				{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.push'), info: new Uint8Array() },
				basekey,
				{ name: 'AES-GCM', length: 256 },
				false,
				['encrypt', 'decrypt'],
			);
			this.deviceMetaKey = await crypto.subtle.deriveKey(
				{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.devices'), info: new Uint8Array() },
				basekey,
				{ name: 'AES-GCM', length: 256 },
				false,
				['encrypt', 'decrypt'],
			);
			this.shareMetaKey = shareLinkMod && typeof shareLinkMod.deriveShareMetaKey === 'function'
				? await shareLinkMod.deriveShareMetaKey(basekey)
				: await crypto.subtle.deriveKey(
					{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.shares'), info: new Uint8Array() },
					basekey,
					{ name: 'AES-GCM', length: 256 },
					false,
					['encrypt', 'decrypt'],
				);
			try {
				const edSeed = new Uint8Array(
					await crypto.subtle.deriveBits(
						{
							name: 'HKDF',
							hash: 'SHA-256',
							salt: utfenc.encode('tiddly.pwa.watchers.ed25519'),
							info: new Uint8Array(),
						},
						basekey,
						256,
					),
				);
				const pkcs8Prefix = new Uint8Array([
					0x30,
					0x2e,
					0x02,
					0x01,
					0x00,
					0x30,
					0x05,
					0x06,
					0x03,
					0x2b,
					0x65,
					0x70,
					0x04,
					0x22,
					0x04,
					0x20,
				]);
				const pkcs8 = new Uint8Array(48);
				pkcs8.set(pkcs8Prefix, 0);
				pkcs8.set(edSeed, 16);
				const tempKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
				const jwk = await crypto.subtle.exportKey('jwk', tempKey);
				this.watcherPubKeyB64 = jwk.x;
				this.watcherSignKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
			} catch (e) {
				console.warn('Ed25519 WebCrypto key derivation unavailable in this browser:', e);
				this.watcherPubKeyB64 = null;
				this.watcherSignKey = null;
			}
		}

		/**
		 * Probe WebAuthn PRF capability and publish status tiddlers.
		 * @returns {Promise<'yes' | 'unknown' | 'no'>}
		 */
		async probeBiometricCapabilities() {
			const available = Boolean(
				typeof globalThis !== 'undefined' && globalThis.PublicKeyCredential && globalThis.isSecureContext,
			);
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricAvailable',
				text: available ? 'yes' : 'no',
			});
			let prfSupported = 'unknown';
			if (!available) {
				prfSupported = 'no';
			} else if (typeof globalThis.PublicKeyCredential.getClientCapabilities === 'function') {
				try {
					const caps = await globalThis.PublicKeyCredential.getClientCapabilities();
					if (caps && typeof caps === 'object' && 'extension:prf' in caps) {
						prfSupported = caps['extension:prf'] ? 'yes' : 'no';
					}
				} catch (_e) {
					prfSupported = 'unknown';
				}
			}
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricPrfSupported',
				text: prfSupported,
			});
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricPendingStep2',
				text: this.pendingBiometricStep2 ? 'yes' : 'no',
			});
			return /** @type {'yes' | 'unknown' | 'no'} */ (prfSupported);
		}

		/**
		 * Reflect configured PRF / biometric slots into `$:/temp/TiddlyPWAPrfSlot` tiddlers.
		 * @returns {Promise<void>}
		 */
		async reflectPrfSlots() {
			const existingSlotTids = this.wiki.getTiddlersWithTag('$:/temp/TiddlyPWAPrfSlot');
			for (const t of existingSlotTids) {
				this.wiki.deleteTiddler(t);
			}
			const syncedSlots = Array.isArray(this.keyEnvelope?.prfSlots) ? this.keyEnvelope.prfSlots : [];
			const seenSlotIds = new Set();
			const entries = [];
			for (const slot of syncedSlots) {
				if (!slot || typeof slot.slotId !== 'string') continue;
				seenSlotIds.add(slot.slotId);
				let label = 'Synced Passkey';
				if (this.basebits && slot.labelIv && slot.labelCt) {
					try {
						const dec = await cryptoEnvelope.decryptPrfSlotLabel({ dek: this.basebits, slot });
						if (dec) label = dec;
					} catch (_e) {
						label = 'Synced Passkey';
					}
				}
				const createdAt = typeof slot.createdAt === 'number' ? slot.createdAt : 0;
				entries.push({
					slotId: slot.slotId,
					label,
					synced: slot.synced !== false,
					createdAt,
				});
			}
			if (this.biometricSession) {
				const localId = this.biometricSession.slotId || 'local-legacy';
				if (!seenSlotIds.has(localId)) {
					let label = 'This Device';
					if (this.basebits && this.biometricSession.slot?.labelIv && this.biometricSession.slot?.labelCt) {
						try {
							const dec = await cryptoEnvelope.decryptPrfSlotLabel({
								dek: this.basebits,
								slot: this.biometricSession.slot,
							});
							if (dec) label = dec;
						} catch (_e) {
							label = 'This Device';
						}
					}
					const createdAt = this.biometricSession.createdAt instanceof Date
						? this.biometricSession.createdAt.getTime()
						: (typeof this.biometricSession.createdAt === 'number' ? this.biometricSession.createdAt : 0);
					entries.push({
						slotId: localId,
						label,
						synced: false,
						createdAt,
					});
				}
			}
			for (const entry of entries) {
				const createdDisplay = entry.createdAt > 0 ? new Date(entry.createdAt).toLocaleDateString() : 'Unknown';
				this.wiki.addTiddler({
					title: `$:/temp/TiddlyPWAPrfSlot/${entry.slotId}`,
					tags: '$:/temp/TiddlyPWAPrfSlot',
					'slot-id': entry.slotId,
					label: entry.label,
					synced: entry.synced ? 'yes' : 'no',
					'created-at': String(entry.createdAt || 0).padStart(15, '0'),
					'created-display': createdDisplay,
				});
			}
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricConfigured',
				text: (this.biometricSession || syncedSlots.length > 0) ? 'yes' : 'no',
			});
		}

		/**
		 * Step 1 (or single-step) WebAuthn PRF registration.
		 * @returns {Promise<void>}
		 */
		async handleEnableBiometrics() {
			if (!this.basebits) {
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricNotice',
					text: 'Please log in with your master password (without Remember Password) before enabling biometrics.',
				});
				return;
			}
			if (!globalThis.PublicKeyCredential || !globalThis.isSecureContext) {
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricNotice',
					text: 'WebAuthn biometrics is not supported in this browser or context (HTTPS is required).',
				});
				return;
			}
			const label = (this.wiki.getTiddlerText('$:/temp/TiddlyPWAPrfSlotLabel', '') || '').trim() || 'This Device';
			const wantSynced = this.wiki.getTiddlerText('$:/temp/TiddlyPWAPrfSlotSynced', 'no').trim() === 'yes' &&
				Boolean(this.keyEnvelope && this.keyEnvelope.version === 2);
			try {
				const prfSalt = crypto.getRandomValues(new Uint8Array(32));
				const authenticatorSelection = wantSynced
					? { userVerification: 'required', residentKey: 'required' }
					: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' };
				const credential = await navigator.credentials.create({
					publicKey: {
						challenge: crypto.getRandomValues(new Uint8Array(32)),
						rp: { name: 'TiddlyPWA', id: globalThis.location.hostname },
						user: {
							id: crypto.getRandomValues(new Uint8Array(16)),
							name: 'tiddlypwa-user',
							displayName: 'TiddlyPWA User',
						},
						pubKeyCredParams: [
							{ alg: -7, type: 'public-key' },
							{ alg: -257, type: 'public-key' },
						],
						authenticatorSelection,
						extensions: {
							prf: {
								eval: {
									first: prfSalt,
								},
							},
						},
					},
				});
				if (!credential || !credential.rawId) {
					throw new Error('Credential creation returned no rawId');
				}
				const credId = new Uint8Array(credential.rawId);
				const transports = typeof credential.response?.getTransports === 'function'
					? credential.response.getTransports()
					: [];
				const extResults = credential.getClientExtensionResults ? credential.getClientExtensionResults() : null;
				const prfOutput = extResults?.prf?.results?.first;
				if (prfOutput) {
					await this._finishPrfEnrollment({
						credId,
						prfSalt,
						prfOutput: new Uint8Array(prfOutput),
						transports,
						label,
						synced: wantSynced,
					});
					return;
				}
				if (extResults?.prf?.enabled === true) {
					this.pendingBiometricStep2 = { credId, prfSalt, transports, label, synced: wantSynced };
					this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'yes' });
					this.wiki.addTiddler({
						title: '$:/status/TiddlyPWABiometricNotice',
						text: 'Passkey created. Tap "Tap Again to Finish Activation" to derive the encryption key.',
					});
					return;
				}
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricNotice',
					text: 'Your device or authenticator does not support the WebAuthn PRF extension for hardware encryption.',
				});
			} catch (e) {
				console.error('Failed to enable biometrics:', e);
				this.pendingBiometricStep2 = null;
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricNotice',
					text: 'Failed to enable biometrics: ' + (e.message || e),
				});
			}
		}

		/**
		 * Step 2 WebAuthn PRF confirmation (`credentials.get()`) for authenticators that return `prf.enabled` on `create()`.
		 * @returns {Promise<void>}
		 */
		async handleConfirmBiometricsStep2() {
			const pending = this.pendingBiometricStep2;
			if (!pending || !this.basebits) {
				this.pendingBiometricStep2 = null;
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
				return;
			}
			try {
				const assertion = await navigator.credentials.get({
					publicKey: {
						challenge: crypto.getRandomValues(new Uint8Array(32)),
						rpId: globalThis.location.hostname,
						allowCredentials: [{ id: pending.credId, type: 'public-key' }],
						userVerification: 'required',
						extensions: {
							prf: {
								eval: {
									first: pending.prfSalt,
								},
							},
						},
					},
				});
				const extResults = assertion?.getClientExtensionResults ? assertion.getClientExtensionResults() : null;
				const prfOutput = extResults?.prf?.results?.first;
				if (!prfOutput) {
					this.pendingBiometricStep2 = null;
					this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
					this.wiki.addTiddler({
						title: '$:/status/TiddlyPWABiometricNotice',
						text: 'Authenticator did not return PRF output on confirmation.',
					});
					return;
				}
				await this._finishPrfEnrollment({
					credId: pending.credId,
					prfSalt: pending.prfSalt,
					prfOutput: new Uint8Array(prfOutput),
					transports: pending.transports,
					label: pending.label,
					synced: pending.synced,
				});
			} catch (e) {
				console.error('Failed to confirm biometrics step 2:', e);
				this.pendingBiometricStep2 = null;
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricNotice',
					text: 'Biometric confirmation failed: ' + (e.message || e),
				});
			}
		}

		/**
		 * Finalize PRF enrollment: create AAD-bound slot, store locally in IDB, and optionally sync to v2 envelope.
		 * @param {{ credId: Uint8Array, prfSalt: Uint8Array, prfOutput: Uint8Array, transports?: string[], label?: string, synced?: boolean }} params
		 * @returns {Promise<void>}
		 */
		async _finishPrfEnrollment({ credId, prfSalt, prfOutput, transports = [], label = 'This Device', synced = false }) {
			const rpId = globalThis.location.hostname;
			const slot = await cryptoEnvelope.createPrfSlot({
				dek: this.basebits,
				credId,
				prfSalt,
				prfOutput,
				rpId,
				label,
				transports,
				synced,
			});
			const sessionRecord = {
				mode: 'biometric_prf',
				version: 2,
				slotId: slot.slotId,
				credId: credId.buffer.slice(credId.byteOffset, credId.byteOffset + credId.byteLength),
				prfSalt,
				iv: b64dec(slot.iv),
				ciphertext: b64dec(slot.wrappedDek).buffer,
				slot,
				rpId,
				createdAt: new Date(slot.createdAt),
			};
			if (synced && this.keyEnvelope && this.keyEnvelope.version === 2) {
				const updatedEnvelope = await cryptoEnvelope.addPrfSlot({
					envelope: this.keyEnvelope,
					dek: this.basebits,
					credId,
					prfSalt,
					prfOutput,
					rpId,
					label,
					transports,
					synced: true,
					slotId: slot.slotId,
					createdAt: slot.createdAt,
				});
				const confirmedVersion = await this.pushKeyEnvelopeToServers(updatedEnvelope);
				this.keyEnvelope = updatedEnvelope;
				this.keyEnvelopeVersion = confirmedVersion;
				await this.saveMetadata();
			}
			const sessionStore = this.db.transaction('session', 'readwrite').objectStore('session');
			sessionStore.clear();
			await adb(sessionStore.put(sessionRecord));
			this.biometricSession = sessionRecord;
			this.pendingBiometricStep2 = null;
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'yes' });
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'no' });
			this.wiki.deleteTiddler('$:/temp/TiddlyPWAPrfSlotLabel');
			this.sessionChannel.postMessage({ remembered: false, biometric: true });
			await this.reflectPrfSlots();
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricNotice',
				text: synced
					? 'Synced Passkey Unlock is now enabled and saved to your encrypted key envelope.'
					: 'Biometric Unlock is now enabled on this device.',
			});
		}

		/**
		 * Disable local device biometric unlock session.
		 * @returns {Promise<void>}
		 */
		async handleDisableBiometrics() {
			const sessionStore = this.db.transaction('session', 'readwrite').objectStore('session');
			sessionStore.clear();
			this.biometricSession = null;
			this.pendingBiometricStep2 = null;
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
			this.sessionChannel.postMessage({ remembered: false, biometric: false });
			this.broadcastTabEvent({ type: 'vault-locked' });
			await this.reflectPrfSlots();
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricNotice',
				text: 'Local Biometric Unlock has been disabled.',
			});
		}

		/**
		 * Remove a specific PRF slot from the v2 key envelope and/or local session.
		 * @param {string} slotId
		 * @returns {Promise<void>}
		 */
		async handleRemovePrfSlot(slotId) {
			if (!slotId) return;
			try {
				let removedSynced = false;
				if (this.keyEnvelope?.prfSlots?.some((s) => s.slotId === slotId)) {
					const updated = cryptoEnvelope.removePrfSlot({ envelope: this.keyEnvelope, slotId });
					const confirmedVersion = await this.pushKeyEnvelopeToServers(updated);
					this.keyEnvelope = updated;
					this.keyEnvelopeVersion = confirmedVersion;
					await this.saveMetadata();
					removedSynced = true;
				}
				if (
					this.biometricSession &&
					(this.biometricSession.slotId === slotId || (!this.biometricSession.slotId && slotId === 'local-legacy'))
				) {
					const sessionStore = this.db.transaction('session', 'readwrite').objectStore('session');
					sessionStore.clear();
					this.biometricSession = null;
					this.sessionChannel.postMessage({ remembered: false, biometric: false });
				}
				await this.reflectPrfSlots();
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricNotice',
					text: removedSynced ? 'Passkey slot removed and synced.' : 'Local biometric slot removed.',
				});
			} catch (e) {
				console.error('Failed to remove PRF slot:', e);
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricNotice',
					text: 'Failed to remove passkey slot: ' + (e.message || e),
				});
			}
		}

		/**
		 * Unlock the wiki using a local WebAuthn PRF-wrapped biometric session record
		 * (supports v2 AAD-bound slots and silently upgrades legacy v0.5.0 records).
		 * @param {BiometricSessionRecord} sessionRecord
		 * @returns {Promise<boolean>}
		 */
		async unlockWithBiometrics(sessionRecord) {
			const rpId = sessionRecord.rpId || globalThis.location.hostname;
			const assertion = await navigator.credentials.get({
				publicKey: {
					challenge: crypto.getRandomValues(new Uint8Array(32)),
					rpId,
					allowCredentials: [{
						id: sessionRecord.credId,
						type: 'public-key',
					}],
					userVerification: 'required',
					extensions: {
						prf: {
							eval: {
								first: sessionRecord.prfSalt,
							},
						},
					},
				},
			});
			const extResults = assertion?.getClientExtensionResults ? assertion.getClientExtensionResults() : null;
			const prfOutput = extResults?.prf?.results?.first;
			if (!prfOutput) {
				throw new Error('Authenticator did not return PRF key material');
			}
			const prfBytes = new Uint8Array(prfOutput);
			let basebits;
			let isLegacy = false;
			if (sessionRecord.version === 2 && sessionRecord.slot) {
				basebits = await cryptoEnvelope.unwrapDekWithPrfSlot({
					slot: sessionRecord.slot,
					prfOutput: prfBytes,
					rpId,
				});
			} else {
				isLegacy = true;
				basebits = await cryptoEnvelope.unwrapLegacyBiometricPrf({
					prfOutput: prfBytes,
					prfSalt: sessionRecord.prfSalt,
					iv: sessionRecord.iv,
					ciphertext: sessionRecord.ciphertext,
				});
			}
			this.basebits = basebits;
			await this.deriveKeysFromBasebits(basebits);
			const verified = await this.initialRead();
			if (!verified) {
				throw new Error('Biometric key verification failed');
			}
			if (isLegacy) {
				try {
					const credBytes = new Uint8Array(sessionRecord.credId);
					const upgradedSlot = await cryptoEnvelope.createPrfSlot({
						dek: basebits,
						credId: credBytes,
						prfSalt: sessionRecord.prfSalt,
						prfOutput: prfBytes,
						rpId,
						label: 'This Device',
						synced: false,
					});
					const upgradedRecord = {
						mode: 'biometric_prf',
						version: 2,
						slotId: upgradedSlot.slotId,
						credId: sessionRecord.credId,
						prfSalt: sessionRecord.prfSalt,
						iv: b64dec(upgradedSlot.iv),
						ciphertext: b64dec(upgradedSlot.wrappedDek).buffer,
						slot: upgradedSlot,
						rpId,
						createdAt: sessionRecord.createdAt || new Date(),
					};
					const sessionStore = this.db.transaction('session', 'readwrite').objectStore('session');
					sessionStore.clear();
					await adb(sessionStore.put(upgradedRecord));
					this.biometricSession = upgradedRecord;
				} catch (_e) {
					// Keep legacy session if silent upgrade fails
				}
			}
			return true;
		}

		/**
		 * Unlock the wiki using synced `prfSlots[]` from the v2 key envelope.
		 * @param {Array<object>} prfSlots
		 * @returns {Promise<boolean>}
		 */
		async unlockWithSyncedPrfSlots(prfSlots) {
			if (!Array.isArray(prfSlots) || prfSlots.length === 0) {
				throw new Error('No synced passkey slots configured');
			}
			const rpId = globalThis.location.hostname;
			const allowCredentials = [];
			const evalByCredential = {};
			const slotByB64Url = new Map();
			for (const slot of prfSlots) {
				const credBytes = b64dec(slot.credId);
				const credIdUrl = b64urlEnc(credBytes);
				allowCredentials.push({
					id: credBytes,
					type: 'public-key',
					...(Array.isArray(slot.transports) && slot.transports.length > 0 ? { transports: slot.transports } : {}),
				});
				evalByCredential[credIdUrl] = { first: b64dec(slot.prfSalt) };
				slotByB64Url.set(credIdUrl, slot);
			}
			const prfExt = prfSlots.length === 1
				? { eval: { first: b64dec(prfSlots[0].prfSalt) }, evalByCredential }
				: { evalByCredential };
			const assertion = await navigator.credentials.get({
				publicKey: {
					challenge: crypto.getRandomValues(new Uint8Array(32)),
					rpId,
					allowCredentials,
					userVerification: 'required',
					extensions: { prf: prfExt },
				},
			});
			const extResults = assertion?.getClientExtensionResults ? assertion.getClientExtensionResults() : null;
			const prfOutput = extResults?.prf?.results?.first;
			if (!prfOutput) {
				throw new Error('Authenticator did not return PRF key material');
			}
			const matchedUrl = assertion?.rawId ? b64urlEnc(new Uint8Array(assertion.rawId)) : '';
			const matchedSlot = slotByB64Url.get(matchedUrl) || prfSlots[0];
			const basebits = await cryptoEnvelope.unwrapDekWithPrfSlot({
				slot: matchedSlot,
				prfOutput: new Uint8Array(prfOutput),
				rpId,
			});
			this.basebits = basebits;
			await this.deriveKeysFromBasebits(basebits);
			const verified = await this.initialRead();
			if (!verified) {
				throw new Error('Synced passkey verification failed');
			}
			try {
				const credBytes = b64dec(matchedSlot.credId);
				const cachedRecord = {
					mode: 'biometric_prf',
					version: 2,
					slotId: matchedSlot.slotId,
					credId: credBytes.buffer.slice(credBytes.byteOffset, credBytes.byteOffset + credBytes.byteLength),
					prfSalt: b64dec(matchedSlot.prfSalt),
					iv: b64dec(matchedSlot.iv),
					ciphertext: b64dec(matchedSlot.wrappedDek).buffer,
					slot: matchedSlot,
					rpId,
					createdAt: new Date(matchedSlot.createdAt || Date.now()),
				};
				const sessionStore = this.db.transaction('session', 'readwrite').objectStore('session');
				sessionStore.clear();
				await adb(sessionStore.put(cachedRecord));
				this.biometricSession = cachedRecord;
			} catch (_e) {
				// Non-fatal if local cache write fails
			}
			return true;
		}

		/**
		 * Read Auto-Lock and Privacy Veil configuration from `$:/config/TiddlyPWA/*`.
		 * @returns {object}
		 */
		readAutoLockConfig() {
			const idleMinutes = this.wiki.getTiddlerText('$:/config/TiddlyPWA/AutoLockIdleMinutes', '0');
			const backgroundSeconds = this.wiki.getTiddlerText('$:/config/TiddlyPWA/AutoLockOnBackgroundSeconds', 'off');
			const privacyVeilEnabled = this.wiki.getTiddlerText('$:/config/TiddlyPWA/PrivacyVeilEnabled', 'no');
			const privacyVeilOnBlur = this.wiki.getTiddlerText('$:/config/TiddlyPWA/PrivacyVeilOnBlur', 'no');
			if (vaultLockMod) {
				return vaultLockMod.parseAutoLockConfig({
					idleMinutes,
					backgroundSeconds,
					privacyVeilEnabled,
					privacyVeilOnBlur,
				});
			}
			return {
				idleTimeoutMs: 0,
				backgroundGraceMs: null,
				privacyVeilEnabled: false,
				veilOnBlur: false,
			};
		}

		/**
		 * Initialize and start the VaultLockController after unlock.
		 * @returns {void}
		 */
		initVaultLock() {
			if (!vaultLockMod || typeof vaultLockMod.VaultLockController !== 'function') return;
			if (this.vaultLock) {
				this.vaultLock.stop();
				this.vaultLock = null;
			}
			const cfg = this.readAutoLockConfig();
			this.vaultLock = new vaultLockMod.VaultLockController({
				...cfg,
				onLock: (reason) => {
					this.lockVault({ reason });
				},
				onActivity: (at) => {
					this.broadcastTabEvent({ type: 'vault-activity', at });
				},
				isBusy: () => Boolean(this.isSyncing),
			});
			this.vaultLock.start();
			try {
				const prevReason = globalThis.sessionStorage?.getItem(LOCKED_REASON_SESSION_KEY);
				if (prevReason) {
					globalThis.sessionStorage.removeItem(LOCKED_REASON_SESSION_KEY);
					this.wiki.addTiddler({
						title: '$:/status/TiddlyPWALockNotice',
						text: prevReason === 'manual' ? 'Wiki was locked manually.' : `Wiki was auto-locked (${prevReason}).`,
					});
				}
			} catch (_e) {
				// ignore sessionStorage errors
			}
		}

		/**
		 * Live-update VaultLockController when `$:/config/TiddlyPWA/AutoLock*` or `PrivacyVeil*` change.
		 * @returns {void}
		 */
		syncVaultLockConfig() {
			if (!this.vaultLock) return;
			const cfg = this.readAutoLockConfig();
			this.vaultLock.configure(cfg);
		}

		/**
		 * Cryptographically hard-lock the vault: preserve open drafts in encrypted IDB,
		 * stop SSE, broadcast vault-locked to sibling tabs, zeroize in-memory keys and blobs,
		 * and reload cleanly to wipe JS heap and DOM.
		 * @param {{ reason?: string, fromBroadcast?: boolean }} [options]
		 * @returns {Promise<void>}
		 */
		async lockVault({ reason = 'manual', fromBroadcast = false } = {}) {
			if (this._isLockingVault) return;
			this._isLockingVault = true;
			try {
				if (this.vaultLock) {
					this.vaultLock.stop();
				}
				if (typeof document !== 'undefined' && document.documentElement?.classList) {
					document.documentElement.classList.add('tiddlypwa-veiled');
				}
				try {
					$tw.syncer?.processTaskQueue?.();
				} catch (_e) {
					// ignore syncer flush errors
				}
				if (this.db && this.mackey && this.enckeys) {
					const draftTitles = [];
					for (const title of this.wiki.allTitles()) {
						const tid = this.wiki.getTiddler(title);
						if (tid && isDraftTiddler(tid)) {
							draftTitles.push(title);
						}
					}
					for (const draftTitle of draftTitles) {
						const draftTid = this.wiki.getTiddler(draftTitle);
						if (draftTid) {
							try {
								await this._saveTiddler(draftTid);
							} catch (e) {
								console.warn('Could not persist draft before lock:', draftTitle, e);
							}
						}
					}
					const storyListTid = this.wiki.getTiddler('$:/StoryList');
					if (storyListTid) {
						try {
							await this._saveTiddler(storyListTid);
						} catch (_e) {
							// ignore storylist save error
						}
					}
				}
				try {
					globalThis.sessionStorage?.setItem(PRESERVE_DRAFTS_SESSION_KEY, '1');
					globalThis.sessionStorage?.setItem(LOCKED_REASON_SESSION_KEY, String(reason));
				} catch (_e) {
					// ignore sessionStorage errors
				}
				this.stopRealtimeMonitor('paused');
				if (this.syncAbort) {
					try {
						this.syncAbort.abort();
					} catch (_e) {
						// ignore abort errors
					}
				}
				if (!fromBroadcast) {
					this.broadcastTabEvent({ type: 'vault-locked', reason });
				}
				if (this.basebits instanceof Uint8Array) {
					this.basebits.fill(0);
				}
				this.basebits = null;
				this.enckeys = null;
				this.mackey = null;
				this.pushKey = null;
				this.deviceMetaKey = null;
				this.shareMetaKey = null;
				this.watcherSignKey = null;
				this.watcherPubKeyB64 = null;
				if (this.blobRegistry) {
					for (const uri of Array.from(this.blobRegistry.keys())) {
						try {
							URL.revokeObjectURL(uri);
						} catch (_e) {
							// ignore revoke errors
						}
					}
					this.blobRegistry.clear();
				}
				this.blobCache?.clear?.();
				this.appWikiDirty = false;
				if ($tw.syncer) {
					$tw.syncer.isDirty = () => false;
				}
				if ($tw.saverHandler) {
					$tw.saverHandler.isDirty = () => false;
				}
				if (Array.isArray($tw.unloadTasks)) {
					$tw.unloadTasks.length = 0;
				}
				globalThis.onbeforeunload = null;
				globalThis.location.reload();
			} catch (e) {
				this._isLockingVault = false;
				console.error('Failed to lock vault:', e);
			}
		}

		async updatePairUrl() {
			if (!this.db) return;
			let servers = [];
			try {
				servers = await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll());
			} catch (e) {
				console.warn('Could not read syncservers for pairing url', e);
			}
			if (servers.length === 0) {
				this.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairUrl', text: '' });
				return;
			}
			const primaryServer = servers[0];
			const appUrl = new URL(location.pathname, location.origin).href;
			const includeKey = this.wiki.getTiddlerText('$:/temp/TiddlyPWAPairIncludeKey') === 'yes';
			const params = new URLSearchParams();
			params.set('token', primaryServer.token);
			if (this.salt) {
				params.set('salt', await b64enc(this.salt));
			}
			if (includeKey && this.basebits) {
				params.set('key', await b64enc(this.basebits));
			}
			const pairUrl = appUrl + '#' + params.toString();
			this.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairUrl', text: pairUrl });
		}

		/**
		 * Persist salt and key envelope metadata to IndexedDB.
		 * @returns {Promise<void>}
		 */
		async saveMetadata() {
			if (!this.db) return;
			await adb(
				this.db.transaction('metadata', 'readwrite').objectStore('metadata').put({
					salt: this.salt,
					keyEnvelope: this.keyEnvelope || null,
					keyEnvelopeVersion: this.keyEnvelopeVersion || 0,
				}),
			);
		}

		/**
		 * Reflect current encryption format version and recovery key status into status tiddlers.
		 * @returns {void}
		 */
		reflectCryptoStatus() {
			const isV2 = Boolean(this.keyEnvelope && this.keyEnvelope.version === 2);
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWAEncryptionVersion',
				text: isV2 ? 'v2' : 'v1',
			});
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWARecoveryKeyConfigured',
				text: isV2 && this.keyEnvelope.recoverySlot ? 'yes' : 'no',
			});
		}

		/**
		 * Verify a user-entered passphrase against the currently unlocked DEK (basebits) in memory.
		 * @param {string} currentPassword
		 * @returns {Promise<boolean>}
		 */
		async verifyCurrentPassphrase(currentPassword) {
			if (!this.basebits || !currentPassword) return false;
			const AW = require('$:/plugins/mblackman/tiddlypwa/argon2ian.js').ArgonWorker;
			const argon = new AW();
			try {
				await argon.ready;
				if (this.keyEnvelope) {
					const kdf = this.keyEnvelope.kdf || cryptoEnvelope.DEFAULT_KDF_PARAMS;
					const slotSalt = b64dec(this.keyEnvelope.passphraseSlot.salt);
					const kekBytes = await argon.hash(utfenc.encode(currentPassword), slotSalt, {
						m: kdf.m,
						t: kdf.t,
						p: kdf.p,
					});
					const unwrapped = await cryptoEnvelope.unwrapDekWithKek({
						envelope: this.keyEnvelope,
						kekBytes,
					});
					return arrayEq(unwrapped, this.basebits);
				}
				if (!this.salt) return false;
				const derived = await argon.hash(utfenc.encode(currentPassword), this.salt, { m: 1 << 17, t: 2 });
				return arrayEq(derived, this.basebits);
			} catch (_e) {
				return false;
			} finally {
				argon.terminate();
			}
		}

		/**
		 * Push a new v2 key envelope to all configured sync servers using OCC before committing locally.
		 * @param {object} newEnvelope
		 * @returns {Promise<number>} Confirmed keyEnvelopeVersion.
		 */
		async pushKeyEnvelopeToServers(newEnvelope) {
			const servers = this.db ? await adb(this.db.transaction('syncservers').objectStore('syncservers').getAll()) : [];
			const expectedVersion = this.keyEnvelopeVersion || 0;
			if (servers.length === 0) {
				return expectedVersion + 1;
			}
			let confirmedVersion = expectedVersion + 1;
			for (const server of servers) {
				try {
					const okJson = await this.rpcToServer(server, {
						op: 'update_key_envelope',
						keyEnvelope: newEnvelope,
						expectedVersion,
					});
					if (typeof okJson.keyEnvelopeVersion === 'number') {
						confirmedVersion = okJson.keyEnvelopeVersion;
					}
				} catch (e) {
					if (e?.status === 409) {
						const conflictData = e.data || {};
						if (
							conflictData.keyEnvelope &&
							cryptoEnvelope.validateEnvelopeStructure(conflictData.keyEnvelope).valid &&
							typeof conflictData.keyEnvelopeVersion === 'number'
						) {
							this.keyEnvelope = conflictData.keyEnvelope;
							this.keyEnvelopeVersion = conflictData.keyEnvelopeVersion;
							this.salt = b64dec(conflictData.keyEnvelope.passphraseSlot.salt);
							await this.saveMetadata();
							this.reflectCryptoStatus();
						}
						throw new Error('Another device updated the encryption key envelope. Please try again.');
					}
					throw e;
				}
			}
			return confirmedVersion;
		}

		/**
		 * Handle passphrase rotation (and seamless v1 -> v2 upgrade) from the Control Panel.
		 * @returns {Promise<void>}
		 */
		async handleRotatePassphrase() {
			const setNotice = (text) => this.wiki.addTiddler({ title: '$:/status/TiddlyPWACryptoNotice', text });
			if (!this.basebits) {
				setNotice('Please unlock with your master password (without Remember Password) before rotating passphrases.');
				return;
			}
			const currentPass = this.wiki.getTiddlerText('$:/temp/TiddlyPWACurrentPassphrase') || '';
			const newPass = this.wiki.getTiddlerText('$:/temp/TiddlyPWANewPassphrase') || '';
			const confirmPass = this.wiki.getTiddlerText('$:/temp/TiddlyPWAConfirmPassphrase') || '';
			if (!currentPass) {
				setNotice('Please enter your current passphrase.');
				return;
			}
			if (!newPass) {
				setNotice('Please enter a new passphrase.');
				return;
			}
			if (newPass !== confirmPass) {
				setNotice('New passphrase and confirmation do not match.');
				return;
			}
			setNotice('Verifying current passphrase and rotating encryption key envelope…');
			try {
				const valid = await this.verifyCurrentPassphrase(currentPass);
				if (!valid) {
					setNotice('Current passphrase is incorrect.');
					return;
				}
				const newSalt = crypto.getRandomValues(new Uint8Array(32));
				const kdfParams = cryptoEnvelope.DEFAULT_KDF_PARAMS;
				const AW = require('$:/plugins/mblackman/tiddlypwa/argon2ian.js').ArgonWorker;
				const argon = new AW();
				let newKekBytes;
				try {
					await argon.ready;
					newKekBytes = await argon.hash(utfenc.encode(newPass), newSalt, {
						m: kdfParams.m,
						t: kdfParams.t,
						p: kdfParams.p,
					});
				} finally {
					argon.terminate();
				}
				const newEnvelope = this.keyEnvelope
					? await cryptoEnvelope.rotatePassphraseSlot({
						envelope: this.keyEnvelope,
						dek: this.basebits,
						newKekBytes,
						newPassphraseSalt: newSalt,
						kdfParams,
					})
					: await cryptoEnvelope.createV2Envelope({
						dek: this.basebits,
						kekBytes: newKekBytes,
						passphraseSalt: newSalt,
						kdfParams,
					});
				const newVersion = await this.pushKeyEnvelopeToServers(newEnvelope);
				this.keyEnvelope = newEnvelope;
				this.keyEnvelopeVersion = newVersion;
				this.salt = newSalt;
				await this.saveMetadata();
				this.wiki.deleteTiddler('$:/temp/TiddlyPWACurrentPassphrase');
				this.wiki.deleteTiddler('$:/temp/TiddlyPWANewPassphrase');
				this.wiki.deleteTiddler('$:/temp/TiddlyPWAConfirmPassphrase');
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWASalt', text: await b64enc(this.salt) });
				this.reflectCryptoStatus();
				await this.updatePairUrl();
				setNotice('Passphrase changed successfully.');
			} catch (e) {
				console.error('Passphrase rotation failed:', e);
				setNotice('Failed to rotate passphrase: ' + (e?.message || String(e)));
			}
		}

		/**
		 * Generate or rotate a Crockford Base32 recovery key and store its wrapped DEK slot.
		 * @returns {Promise<void>}
		 */
		async handleGenerateRecoveryKey() {
			const setNotice = (text) => this.wiki.addTiddler({ title: '$:/status/TiddlyPWACryptoNotice', text });
			if (!this.basebits) {
				setNotice(
					'Please unlock with your master password (without Remember Password) before generating a recovery key.',
				);
				return;
			}
			const currentPass = this.wiki.getTiddlerText('$:/temp/TiddlyPWARecoveryCurrentPassphrase') || '';
			setNotice('Generating recovery key…');
			try {
				let baseEnvelope = this.keyEnvelope;
				let upgradedSalt = null;
				if (!baseEnvelope) {
					if (!currentPass) {
						setNotice('Please enter your current passphrase to upgrade this v1 wiki to v2 and add a recovery key.');
						return;
					}
					const valid = await this.verifyCurrentPassphrase(currentPass);
					if (!valid) {
						setNotice('Current passphrase is incorrect.');
						return;
					}
					upgradedSalt = crypto.getRandomValues(new Uint8Array(32));
					const kdfParams = cryptoEnvelope.DEFAULT_KDF_PARAMS;
					const AW = require('$:/plugins/mblackman/tiddlypwa/argon2ian.js').ArgonWorker;
					const argon = new AW();
					let kekBytes;
					try {
						await argon.ready;
						kekBytes = await argon.hash(utfenc.encode(currentPass), upgradedSalt, {
							m: kdfParams.m,
							t: kdfParams.t,
							p: kdfParams.p,
						});
					} finally {
						argon.terminate();
					}
					baseEnvelope = await cryptoEnvelope.createV2Envelope({
						dek: this.basebits,
						kekBytes,
						passphraseSalt: upgradedSalt,
						kdfParams,
					});
				} else if (currentPass) {
					const valid = await this.verifyCurrentPassphrase(currentPass);
					if (!valid) {
						setNotice('Current passphrase is incorrect.');
						return;
					}
				}
				const { bytes: recoveryKeyBytes, formatted } = cryptoEnvelope.generateRecoveryKey();
				const updatedEnvelope = await cryptoEnvelope.addRecoverySlot({
					envelope: baseEnvelope,
					dek: this.basebits,
					recoveryKeyBytes,
				});
				const newVersion = await this.pushKeyEnvelopeToServers(updatedEnvelope);
				this.keyEnvelope = updatedEnvelope;
				this.keyEnvelopeVersion = newVersion;
				if (upgradedSalt) {
					this.salt = upgradedSalt;
				}
				await this.saveMetadata();
				this.wiki.deleteTiddler('$:/temp/TiddlyPWARecoveryCurrentPassphrase');
				this.wiki.addTiddler({ title: '$:/temp/TiddlyPWARecoveryKeyDisplay', text: formatted });
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWASalt', text: await b64enc(this.salt) });
				this.reflectCryptoStatus();
				await this.updatePairUrl();
				setNotice('Recovery key generated and synced. Save it somewhere safe now; it will not be shown again.');
			} catch (e) {
				console.error('Recovery key generation failed:', e);
				setNotice('Failed to generate recovery key: ' + (e?.message || String(e)));
			}
		}

		/**
		 * Verify the derived authcode against a sync server before completing unlock.
		 * @param {string} url
		 * @param {string} token
		 * @returns {Promise<VerifyAuthResult>}
		 */
		async verifyAuthWithServer(url, token) {
			if (!url || !token || !this.mackey) return { ok: true };
			try {
				const authcode = await b64enc(await this.titlehash(token));
				const resp = await fetch(url, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						...this.getDeviceAuthHeaders(),
					},
					body: JSON.stringify({
						tiddlypwa: 1,
						op: 'verify_auth',
						token,
						authcode,
					}),
				});
				if (resp.status === 401) {
					return { ok: false, reason: 'EAUTH' };
				}
				if (resp.status === 403) {
					const errJson = await resp.json().catch(() => ({}));
					return { ok: false, reason: errJson?.error || 'HTTP 403' };
				}
				if (!resp.ok) {
					return { ok: false, reason: `HTTP ${resp.status}` };
				}
				return { ok: true };
			} catch (e) {
				return { ok: false, reason: 'NETWORK', error: e };
			}
		}

		async _getStatus() {
			if (!this.browserToken) {
				this.browserToken = await b64enc(crypto.getRandomValues(new Uint8Array(12)));
			}
			this.ensureTabCoordinator();
			let pairToken = null;
			let pairSalt = null;
			let pairKey = null;
			let searchToken = null;
			let isPaired = false;
			if (location.search && location.search.length > 1) {
				try {
					const searchParams = new URLSearchParams(location.search);
					if (searchParams.has('token')) {
						searchToken = searchParams.get('token');
						searchParams.delete('token');
						const remaining = searchParams.toString();
						history.replaceState(
							null,
							'',
							location.pathname + (remaining ? '?' + remaining : '') + location.hash,
						);
					}
				} catch (e) {
					console.error('Failed to scrub URL search token param', e);
				}
			}
			if (location.hash.startsWith('#') && location.hash.length > 1) {
				try {
					const hashParams = new URLSearchParams(location.hash.slice(1));
					if (hashParams.has('token')) pairToken = hashParams.get('token');
					if (hashParams.has('salt')) pairSalt = hashParams.get('salt');
					if (hashParams.has('key')) pairKey = hashParams.get('key');
					if (pairToken || pairSalt || pairKey) {
						isPaired = true;
						history.replaceState(null, '', location.pathname + location.search);
						$tw.locationHash = '#';
						if ($tw.wiki && $tw.wiki.tiddlerExists('$:/info/url/hash')) {
							$tw.wiki.addTiddler({ title: '$:/info/url/hash', text: '' });
						}
					}
					const rawClipz = hashParams.get('clipz');
					const rawClip = hashParams.get('clip');
					if (rawClipz || rawClip) {
						history.replaceState(null, '', location.pathname + location.search);
						$tw.locationHash = '#';
						if ($tw.wiki && $tw.wiki.tiddlerExists('$:/info/url/hash')) {
							$tw.wiki.addTiddler({ title: '$:/info/url/hash', text: '' });
						}
						try {
							await this.stageWebClipFromHashParam(rawClipz || rawClip, Boolean(rawClipz));
						} catch (clipErr) {
							console.error('Failed to decode/stage #clipz=/#clip= fragment:', clipErr);
						}
					}
				} catch (e) {
					console.error('Failed to parse URL hash pairing params', e);
				}
			}
			try {
				const osLaunch = this.getOsLaunch();
				if (osLaunch && typeof osLaunch.parseActionFromUrl === 'function') {
					const earlyAction = osLaunch.parseActionFromUrl(location.search);
					// Preserve ?action=quick-capture for BootstrapModal scratchpad auto-focus while locked;
					// os-launch.js captures and scrubs it once mounted/unlocked.
					if (earlyAction && earlyAction !== 'quick-capture') {
						osLaunch.captureActionFromLocation(globalThis);
					}
				}
			} catch (e) {
				console.warn('Failed to capture early OS launch action:', e);
			}
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricAvailable',
				text: (typeof globalThis !== 'undefined' && globalThis.PublicKeyCredential && globalThis.isSecureContext)
					? 'yes'
					: 'no',
			});
			if (!this.db) {
				const req = indexedDB.open(`tiddlypwa:${location.pathname}`, 1);
				req.onupgradeneeded = (evt) => {
					this.initDb(evt.target.result);
				};
				try {
					this.db = await adb(req);
				} catch (e) {
					console.error(e);
				}
			}
			const freshDb = !this.db ||
				await new Promise((resolve) =>
					this.db.transaction('tiddlers').objectStore('tiddlers').openCursor().onsuccess = (evt) =>
						resolve(!evt.target.result)
				);
			if (this.db) {
				const meta = await adb(this.db.transaction('metadata').objectStore('metadata').getAll());
				if (meta.length > 0) {
					const lastMeta = meta[meta.length - 1];
					if (!this.salt && lastMeta.salt) {
						this.salt = lastMeta.salt;
					}
					if (!this.keyEnvelope && lastMeta.keyEnvelope) {
						this.keyEnvelope = lastMeta.keyEnvelope;
						this.keyEnvelopeVersion = lastMeta.keyEnvelopeVersion || 0;
					}
				}
			}
			if (this.db && !this.enckeys) {
				const ses = await adb(this.db.transaction('session').objectStore('session').getAll());
				if (ses.length > 0) {
					const lastSession = ses[ses.length - 1];
					if (lastSession.mode === 'biometric_prf') {
						this.biometricSession = lastSession;
						this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'yes' });
					} else if (lastSession.enckeys && lastSession.mackey) {
						this.enckeys = lastSession.enckeys;
						this.mackey = lastSession.mackey;
						this.pushKey = lastSession.pushKey || null;
						this.deviceMetaKey = lastSession.deviceMetaKey || null;
						this.shareMetaKey = lastSession.shareMetaKey || null;
						this.watcherSignKey = lastSession.watcherSignKey || null;
						this.watcherPubKeyB64 = lastSession.watcherPubKeyB64 || null;
					}
				}
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: this.enckeys ? 'yes' : 'no' });
			}
			if (pairKey && !this.enckeys) {
				try {
					const rawKey = b64dec(pairKey);
					if (rawKey && rawKey.byteLength === 32) {
						this.basebits = rawKey;
						if (pairSalt) {
							this.salt = b64dec(pairSalt);
						}
						await this.deriveKeysFromBasebits(this.basebits);
						let pairServerUrl = null;
						if (pairToken) {
							pairServerUrl = new URL('/tid.dly', document.location).href;
							try {
								const bResp = await fetch('bootstrap.json', { cache: 'no-store' });
								if (bResp.ok) {
									const bData = await bResp.json();
									if (typeof bData.endpoint === 'string' && bData.endpoint) {
										pairServerUrl = new URL(bData.endpoint, document.location).href;
									}
									if (bData.keyEnvelope && cryptoEnvelope.validateEnvelopeStructure(bData.keyEnvelope).valid) {
										this.keyEnvelope = bData.keyEnvelope;
										this.keyEnvelopeVersion = typeof bData.keyEnvelopeVersion === 'number'
											? bData.keyEnvelopeVersion
											: 0;
										if (!this.salt && bData.keyEnvelope.passphraseSlot?.salt) {
											this.salt = b64dec(bData.keyEnvelope.passphraseSlot.salt);
										}
									}
								}
							} catch (_e) {
								// Fallback to /tid.dly
							}
						}
						let authOk = true;
						if (freshDb && pairToken && pairServerUrl) {
							const authRes = await this.verifyAuthWithServer(pairServerUrl, pairToken);
							if (!authRes.ok && authRes.reason === 'EAUTH') {
								authOk = false;
							}
						}
						const ok = authOk && await this.initialRead();
						if (ok) {
							this.logger.log('Unlocked directly via instant-pairing key');
							this.modal.close();
							delete this.modal;
							if (freshDb && this.salt) {
								await this.saveMetadata();
							}
							if (pairToken && pairServerUrl) {
								const tx = this.db.transaction('syncservers', 'readwrite');
								const store = tx.objectStore('syncservers');
								const existingServers = await adb(store.getAll());
								const existingKeys = await adb(store.getAllKeys());
								for (let i = 0; i < existingServers.length; i++) {
									if (existingServers[i].token === pairToken) {
										await adb(store.delete(existingKeys[i]));
									}
								}
								await adb(
									store.put({
										url: pairServerUrl,
										token: pairToken,
										lastSync: new Date(0),
									}),
								);
								this.backgroundSync();
							}
							this.afterUnlock(freshDb);
							return;
						} else {
							this.enckeys = null;
							this.mackey = null;
							this.basebits = null;
						}
					}
				} catch (e) {
					console.error('Instant pairing key failed:', e);
					this.enckeys = null;
					this.mackey = null;
					this.basebits = null;
				}
			}
			const hasSyncedPrfSlots = Array.isArray(this.keyEnvelope?.prfSlots) && this.keyEnvelope.prfSlots.length > 0;
			if ((this.biometricSession || hasSyncedPrfSlots) && !this.enckeys) {
				let bioUnlocked = false;
				// Waiting on the user from here on: let the page render behind the prompt meanwhile
				this.releaseBoot();
				await new Promise((resolve) => {
					const doBiometric = async () => {
						this.modal.setProgress(null, 'Authenticating with biometrics…');
						try {
							if (this.biometricSession) {
								await this.unlockWithBiometrics(this.biometricSession);
							} else {
								await this.unlockWithSyncedPrfSlots(this.keyEnvelope.prfSlots);
							}
							bioUnlocked = true;
							this.modal.close();
							delete this.modal;
							resolve();
						} catch (e) {
							console.warn('Biometric unlock failed or cancelled:', e);
							const isCancel = e?.name === 'NotAllowedError' || e?.name === 'AbortError';
							const msg = isCancel
								? 'Biometric unlock was cancelled. Please use password.'
								: `Biometric unlock failed (${
									$tw.utils.htmlEncode(e?.message || 'hardware error')
								}). Please use password.`;
							this.modal.setFeedback(`<p class="tiddlypwa-form-error">${msg}</p>`);
							this.modal.clearBiometricPrompt();
							this.modal.showForm();
							resolve();
						}
					};
					this.modal.showBiometricPrompt(
						doBiometric,
						() => {
							this.modal.showForm();
							resolve();
						},
					);
				});
				if (bioUnlocked) {
					this.afterUnlock(false);
					return;
				}
			}
			if (!this.enckeys) {
				let bootstrapEndpoint;
				let serverState = null;
				let envelopeUpdatedFromBootstrap = false;
				const [weAreScrewed, missingWarning] = this.missingFeaturesWarning();
				const seemsLikeDocs = $tw.wiki.getTiddlersWithTag('TiddlyPWA Docs').length > 0;
				if (freshDb) {
					this.modal.setProgress(null, 'Checking sync server…');
					const giveUp = new AbortController();
					this.modal.showGiveUpButtonDelayed(6900, () => giveUp.abort());
					if (seemsLikeDocs) {
						this.modal.showModalDelayed(6900);
					}
					try {
						const resp = await fetch('bootstrap.json', {
							signal: giveUp.signal,
							cache: 'no-store',
						});
						const { state, endpoint, salt, keyEnvelope, keyEnvelopeVersion } = await resp.json();
						serverState = state;
						if (
							(endpoint && typeof endpoint !== 'string') || (state && typeof state !== 'string') ||
							(salt && typeof salt !== 'string')
						) {
							this.modal.setFeedback(
								'<p class="tiddlypwa-form-error">Server returned unexpected types in bootstrap.json.</p>',
							);
						}
						if (keyEnvelope && cryptoEnvelope.validateEnvelopeStructure(keyEnvelope).valid) {
							this.keyEnvelope = keyEnvelope;
							this.keyEnvelopeVersion = typeof keyEnvelopeVersion === 'number' ? keyEnvelopeVersion : 0;
							envelopeUpdatedFromBootstrap = true;
						}
						bootstrapEndpoint = endpoint && { url: endpoint };
						this.modal.abortGiveUpButton();
						this.modal.setFeedback('');
						let askToken = true, askSalt = true;
						if (state === 'docs') {
							this.modal.close();
							delete this.modal;
							if (this.db) {
								this.db.close();
								await adb(indexedDB.deleteDatabase(`tiddlypwa:${location.pathname}`));
							}
							this.db = undefined;
							$tw.syncer.isDirty = () => false; // skip the onbeforeunload
							this.wiki.addTiddler({ title: '$:/status/TiddlyPWADocsMode', text: 'yes' });
							return;
						}
						if (weAreScrewed) {
							this.modal.setBody('<p>Oops…</p>');
							this.modal.setFeedback(missingWarning);
							this.modal.showForm(true);
							return;
						}
						const safeEndpointHtml = $tw.utils.htmlEncode(endpoint || '');
						if (state === 'localonly') {
							this.modal.setBody(`
								<p>Welcome to your new local-only wiki!</p>
								<p>This wiki is not hosted on a sync server and will not automatically start to synchronize your data. However, you can always add sync servers later in the settings!</p>
								<p><strong>Make up a strong password</strong> to protect the content of the wiki.</p>
							`);
							askToken = false;
							this.modal.setFresh();
							this.wiki.addTiddler({ title: '$:/status/TiddlyPWAWasLocalOnly', text: 'yes' });
						} else if (state === 'fresh') {
							this.modal.setBody(`
								<p>Welcome to your new synchronized wiki!</p>
								<p>Paste the token given to you by the administrator of the sync server <code>${safeEndpointHtml}</code> and <strong>make up a strong password</strong>.</p>
								<p>The password will be used to encrypt your data, hiding the content from the server and, if you choose not to use the "remember password" option, against unauthorized users of this device.</p>
								<p>You will have to use that password to open this wiki on all synchronized devices/browsers.</p>
							`);
							this.modal.setFresh();
						} else if (state === 'existing') {
							this.modal.setBody(`
								<p>Welcome back to your synchronized wiki!</p>
								<p>Log in using your credentials below. You are using the sync server <code>${safeEndpointHtml}</code>.</p>
							`);
							askSalt = false;
							if (this.keyEnvelope?.passphraseSlot?.salt) {
								this.salt = b64dec(this.keyEnvelope.passphraseSlot.salt);
							} else if (salt) {
								this.salt = b64dec(salt);
							}
							if (this.keyEnvelope?.recoverySlot) {
								this.modal.enableRecoveryKeyOption();
							}
							// XXX: upstream: we should be able to await syncFromServer
							this.afterSyncOnceHook = async () => {
								await this.firstChange(); // Assume the changes will come batched, because well, we queue them up synchronously
								this.openStartupStory();
							};
						} else {
							this.modal.setBody(`
								<p>We are not quite sure what happened on the sync server...</p>
								<p>Try to log in using your credentials below anyway?</p>
							`);
						}
						if (isPaired) {
							this.modal.setPairedNotice(
								'📱 <strong>Device Paired</strong>: Sync server and token configured from pairing link. Enter your master password below.',
							);
						}
						if (pairToken) {
							if (!bootstrapEndpoint) bootstrapEndpoint = {};
							bootstrapEndpoint.token = pairToken;
						}
						if (pairSalt) {
							try {
								this.salt = b64dec(pairSalt);
								askSalt = false;
							} catch (e) {
								console.error('Failed to decode pairSalt', e);
							}
						}
						if (askToken) {
							if (!bootstrapEndpoint) {
								this.modal.setFeedback(
									`<p class="tiddlypwa-form-error">Server is misconfigured: missing endpoint for state '${
										$tw.utils.htmlEncode(state || '')
									}'.</p>`,
								);
							}
							let initialToken = bootstrapEndpoint?.token;
							if (!initialToken) {
								initialToken = searchToken;
							}
							if (initialToken) {
								bootstrapEndpoint.token = initialToken;
							}
							this.modal.addTokenInput(
								(e) => {
									if (!bootstrapEndpoint) bootstrapEndpoint = {};
									bootstrapEndpoint.token = e.target.value.trim();
								},
								initialToken,
								isPaired && !!pairToken,
							);
						}
						if (askSalt) {
							const validateSaltText = (rawSalt) => {
								const saltText = String(rawSalt || '').trim();
								if (saltText.length === 0) return '';
								if (saltText.length < 16) return 'The salt is too short';
								try {
									b64dec(saltText);
									return '';
								} catch (_e) {
									return 'Could not decode the salt';
								}
							};
							this.modal.setSaltValidator(validateSaltText);
							this.modal.addSaltInput((e) => {
								const saltText = e.target.value.trim();
								const errMsg = validateSaltText(saltText);
								if (saltText.length === 0) {
									this.salt = null;
									this.modal.setFeedback('');
								} else if (errMsg) {
									this.salt = null;
									this.modal.setFeedback(`<p class="tiddlypwa-form-error">${$tw.utils.htmlEncode(errMsg)}</p>`);
								} else {
									this.salt = b64dec(saltText);
									this.modal.setFeedback('');
								}
							});
						}
						this.modal.showForm();
					} catch (e) {
						console.error(e);
						this.modal.abortGiveUpButton();
						this.modal.setBody(`
							<p>Oops, looks like there is no information about the current server to be found!</p>
							<p>Oh well, synchronization can be set up later in the settings.</p>
						`);
						this.modal.showForm();
					}
				} else {
					// Returning device: best-effort check of bootstrap.json for any rotated v2 key envelope
					try {
						const ctrl = new AbortController();
						const timer = setTimeout(() => ctrl.abort(), 2500);
						try {
							const resp = await fetch('bootstrap.json', { signal: ctrl.signal, cache: 'no-store' });
							if (resp.ok) {
								const bData = await resp.json();
								if (
									bData.keyEnvelope &&
									cryptoEnvelope.validateEnvelopeStructure(bData.keyEnvelope).valid &&
									(!this.keyEnvelope ||
										(typeof bData.keyEnvelopeVersion === 'number' &&
											bData.keyEnvelopeVersion >= (this.keyEnvelopeVersion || 0)))
								) {
									this.keyEnvelope = bData.keyEnvelope;
									this.keyEnvelopeVersion = typeof bData.keyEnvelopeVersion === 'number' ? bData.keyEnvelopeVersion : 0;
									this.salt = b64dec(bData.keyEnvelope.passphraseSlot.salt);
									envelopeUpdatedFromBootstrap = true;
								}
							}
						} finally {
							clearTimeout(timer);
						}
					} catch (_e) {
						// Offline or local-only wiki: fall back cleanly to local IndexedDB metadata
					}
					if (this.keyEnvelope?.recoverySlot) {
						this.modal.enableRecoveryKeyOption();
					}
					this.modal.setBody('<p>Welcome back! Please enter your password.</p>');
					this.modal.showForm();
				}
				// Waiting on the user from here on: let the page render behind the prompt meanwhile
				this.releaseBoot();
				const AW = require('$:/plugins/mblackman/tiddlypwa/argon2ian.js').ArgonWorker;
				try {
					let checked = false;
					let createdNewV2 = false;
					while (!checked) {
						const secret = await this.modal.formSubmitted();
						const usingRecovery = typeof this.modal.isRecoveryMode === 'function' && this.modal.isRecoveryMode();
						this.modal.setProgress(null, usingRecovery ? 'Unwrapping recovery key…' : 'Deriving encryption keys…');
						if (!this.salt) {
							if (this.keyEnvelope?.passphraseSlot?.salt) {
								this.salt = b64dec(this.keyEnvelope.passphraseSlot.salt);
							} else {
								this.salt = crypto.getRandomValues(new Uint8Array(32));
								if (freshDb && !this.keyEnvelope && serverState !== 'existing') {
									createdNewV2 = true;
								}
							}
						}
						try {
							let basebits;
							if (this.keyEnvelope) {
								if (usingRecovery) {
									basebits = await cryptoEnvelope.unwrapDekWithRecoveryKey({
										envelope: this.keyEnvelope,
										recoveryKey: secret,
									});
								} else {
									const kdf = this.keyEnvelope.kdf || cryptoEnvelope.DEFAULT_KDF_PARAMS;
									const slotSalt = b64dec(this.keyEnvelope.passphraseSlot.salt);
									this.salt = slotSalt;
									console.time('hash');
									const kekBytes = await AW.hashOnce(utfenc.encode(secret), slotSalt, {
										m: kdf.m,
										t: kdf.t,
										p: kdf.p,
									});
									console.timeEnd('hash');
									basebits = await cryptoEnvelope.unwrapDekWithKek({
										envelope: this.keyEnvelope,
										kekBytes,
									});
								}
							} else if (createdNewV2) {
								const kdf = cryptoEnvelope.DEFAULT_KDF_PARAMS;
								basebits = crypto.getRandomValues(new Uint8Array(32));
								console.time('hash');
								const kekBytes = await AW.hashOnce(utfenc.encode(secret), this.salt, {
									m: kdf.m,
									t: kdf.t,
									p: kdf.p,
								});
								console.timeEnd('hash');
								this.keyEnvelope = await cryptoEnvelope.createV2Envelope({
									dek: basebits,
									kekBytes,
									passphraseSalt: this.salt,
									kdfParams: kdf,
								});
								this.keyEnvelopeVersion = 0;
							} else {
								console.time('hash');
								basebits = await AW.hashOnce(utfenc.encode(secret), this.salt, { m: 1 << 17, t: 2 });
								console.timeEnd('hash');
							}
							this.basebits = basebits;
							await this.deriveKeysFromBasebits(this.basebits);
							if (freshDb && bootstrapEndpoint?.url && bootstrapEndpoint?.token && serverState === 'existing') {
								this.modal.setProgress(null, 'Verifying credentials with sync server…');
								const authRes = await this.verifyAuthWithServer(bootstrapEndpoint.url, bootstrapEndpoint.token);
								if (!authRes.ok) {
									this.enckeys = null;
									this.mackey = null;
									this.basebits = null;
									if (createdNewV2) {
										this.keyEnvelope = null;
										this.keyEnvelopeVersion = 0;
										this.salt = null;
										createdNewV2 = false;
									}
									const errMsg = authRes.reason === 'EAUTH'
										? (usingRecovery ? 'Wrong recovery key or sync token!' : 'Wrong password or sync token!')
										: `Could not verify password with sync server (${
											$tw.utils.htmlEncode(authRes.reason)
										}). Check your connection and try again.`;
									this.modal.setFeedback(`<p class="tiddlypwa-form-error">${errMsg}</p>`);
									checked = false;
									continue;
								}
							}
							checked = await this.initialRead();
							if (!checked) {
								this.enckeys = null;
								this.mackey = null;
								this.basebits = null;
								if (createdNewV2) {
									this.keyEnvelope = null;
									this.keyEnvelopeVersion = 0;
									this.salt = null;
									createdNewV2 = false;
								}
								this.modal.setFeedback(
									`<p class="tiddlypwa-form-error">${usingRecovery ? 'Wrong recovery key!' : 'Wrong password!'}</p>`,
								);
							}
						} catch (e) {
							console.error('Unlock failed:', e);
							this.enckeys = null;
							this.mackey = null;
							this.basebits = null;
							if (createdNewV2) {
								this.keyEnvelope = null;
								this.keyEnvelopeVersion = 0;
								this.salt = null;
								createdNewV2 = false;
							}
							let errMsg;
							if (usingRecovery) {
								errMsg = 'Invalid or wrong recovery key!';
							} else if (this.keyEnvelope && e?.name === 'OperationError') {
								errMsg = 'Wrong password!';
							} else {
								errMsg = `Unlock failed: ${$tw.utils.htmlEncode(e?.message || String(e))}`;
							}
							this.modal.setFeedback(`<p class="tiddlypwa-form-error">${errMsg}</p>`);
							checked = false;
						}
					}
				} finally {
					AW.disposePrewarmed?.();
				}
				if (freshDb || envelopeUpdatedFromBootstrap) {
					await this.saveMetadata();
				}
				if (bootstrapEndpoint) {
					const { url, token } = bootstrapEndpoint;
					await adb(
						this.db.transaction('syncservers', 'readwrite').objectStore('syncservers').put({
							url,
							token,
							lastSync: new Date(0),
						}),
					);
					this.backgroundSync();
				}
			} else {
				this.modal.setProgress(0, 'Unlocking your wiki…');
				await this.initialRead();
			}
			this.afterUnlock(freshDb);
		}

		// Closes the unlock modal right away; the status reflections below only feed the settings UI,
		// so they run in the background instead of keeping the wiki hidden.
		afterUnlock(freshDb) {
			this.reflectSplashCache();
			if (this.modal) {
				this.modal.close();
				delete this.modal;
			}
			this.releaseBoot();
			this.initVaultLock();
			this.syncWakeLockPin();
			this.syncAppBadge({ clearUnreadPush: true });
			(async () => {
				await this.drainStagedCaptures();
				try {
					const osLaunch = this.getOsLaunch();
					if (osLaunch && typeof osLaunch.flushPending === 'function') {
						await osLaunch.flushPending($tw);
					}
				} catch (e) {
					console.warn('Failed to flush pending OS launch actions:', e);
				}
				await this.stripExpiredLocalTrashPayloads();
				await this.updateTrashCount();
				await this.reflectSyncServers();
				await this.updateTrashCount();
				await this.reflectStorageInfo();
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWASalt',
					text: await b64enc(this.salt),
				});
				await this.probeBiometricCapabilities();
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAMasterKeyInMemory',
					text: this.basebits ? 'yes' : 'no',
				});
				this.reflectCryptoStatus();
				await this.reflectPrfSlots();
				await this.updatePairUrl();
			})().catch((e) => console.error(e));
			this.ensureSaverHydrationWrapper();
			this.initServiceWorker(); // don't await
			if (freshDb && navigator.storage) navigator.storage.persist().then(() => this.reflectStorageInfo());
		}

		getStatus(cb) {
			this._getStatus().then((_) =>
				cb(
					null, // err
					false, // isLoggedIn
					null, // username
					false, // isReadOnly
					false, // isAnonymous
				)
			).catch((e) => {
				console.error(e);
				cb(e);
			}).finally(() => this.releaseBoot()); // whatever happened (docs mode, errors), never keep the page unrendered
		}

		getTiddlerInfo(_tiddler) {
			return {};
		}

		getTiddlerRevision(_title) {
			return null;
		}

		getUpdatedTiddlers(_syncer, cb) {
			const chg = {
				modifications: [...this.modifiedQueue],
				deletions: [...this.deletedQueue],
			};
			this.logger.log('Reflecting updates to wiki runtime');
			this.modifiedQueue.clear();
			this.deletedQueue.clear();
			cb(null, chg);
		}

		registerTitleHash(title, thash, b64) {
			if (!title || typeof title !== 'string' || !thash) return;
			const b64Key = b64 || b64encSync(thash);
			this.titleToHashBuf.set(title, thash);
			this.titleToHashB64.set(title, b64Key);
			this.hashB64ToTitle.set(b64Key, title);
		}

		markAppWikiDirty() {
			if (!this.origSyncerIsDirty && $tw.syncer && typeof $tw.syncer.isDirty === 'function') {
				const origIsDirty = $tw.syncer.isDirty.bind($tw.syncer);
				this.origSyncerIsDirty = origIsDirty;
				$tw.syncer.isDirty = () => this.appWikiDirty || origIsDirty();
			}
			this.appWikiDirty = true;
			$tw.syncer?.updateDirtyStatus?.();
		}

		/**
		 * Compute the HMAC-SHA-256 hash of a tiddler title (or token) using the derived MAC key.
		 * @param {string} x
		 * @returns {Promise<ArrayBuffer>}
		 */
		titlehash(x) {
			// keyed (hmac) because sync servers don't need to be able to compare contents between different users
			return crypto.subtle.sign('HMAC', this.mackey, utfenc.encode(x));
		}

		/**
		 * Select the AES-GCM encryption key shard for a given title hash.
		 * @param {ArrayBuffer|ArrayBufferView} thash
		 * @returns {CryptoKey}
		 */
		enckey(thash) {
			const byte0 = (thash instanceof Uint8Array || ArrayBuffer.isView(thash))
				? thash[0]
				: new DataView(thash.buffer || thash, thash.byteOffset || 0).getUint8(0);
			return this.enckeys[byte0 % this.enckeys.length];
		}

		/**
		 * Encrypt and store a tiddler (and optional separate body/binary blob) in IndexedDB.
		 * @param {import('tiddlywiki').Tiddler} tiddler
		 * @returns {Promise<void>}
		 */
		async _saveTiddler(tiddler) {
			const thash = await this.titlehash(tiddler.fields.title);
			const b64thash = await b64enc(thash);
			const key = this.enckey(thash);
			const isBin = this.isBinaryContentType(tiddler.fields.type) ||
				this.wiki.isBinaryTiddler(tiddler.fields.title);
			const isSepBody = tiddler.fields.text && (isBin || tiddler.fields.text.length > 256);
			const isBlobUrl = typeof tiddler.fields._canonical_uri === 'string' &&
				tiddler.fields._canonical_uri.startsWith('blob:');
			const blobEntry = isBlobUrl ? this.blobRegistry.get(tiddler.fields._canonical_uri) : null;
			const json = JSON.stringify(
				Object.keys(tiddler.fields).reduce((o, k) => {
					if (k === '_is_skinny' || k === '_blob_size') return o;
					if (k === 'text' && isSepBody) return o;
					if (k === '_canonical_uri' && isBlobUrl) return o;
					o[k] = tiddler.getFieldString(k);
					return o;
				}, Object.create(null)),
			);
			// "if you use nonces longer than 12 bytes, they get hashed into 12 bytes anyway" - soatok.blog
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const ct = await crypto.subtle.encrypt(
				{ name: 'AES-GCM', iv },
				key,
				await encodeData(json, false, 256),
			);
			let sbiv, sbct, newBlobSha;
			this.blobCache.delete(b64thash);
			if (isSepBody) {
				sbiv = crypto.getRandomValues(new Uint8Array(12));
				sbct = await crypto.subtle.encrypt(
					{ name: 'AES-GCM', iv: sbiv },
					key,
					await encodeData(tiddler.fields.text, isBin, 256),
				);
				this.savedBlobSha.delete(b64thash);
				if (isBin) {
					this.binaryByteSizes.set(tiddler.fields.title, estimateTiddlerByteSize(tiddler.fields));
				}
				if (!isBlobUrl) {
					this.releaseBlobForTitle(tiddler.fields.title);
				}
			} else if (blobEntry && this.savedBlobSha.get(b64thash) !== blobEntry.sha256B64) {
				sbiv = crypto.getRandomValues(new Uint8Array(12));
				sbct = await crypto.subtle.encrypt(
					{ name: 'AES-GCM', iv: sbiv },
					key,
					await encodeBinaryBytes(blobEntry.rawBytes, 256),
				);
				newBlobSha = blobEntry.sha256B64;
				this.binaryByteSizes.set(tiddler.fields.title, blobEntry.rawBytes.byteLength);
			}
			await new Promise((resolve, reject) => {
				const txn = this.db.transaction('tiddlers', 'readwrite');
				const store = txn.objectStore('tiddlers');
				const getReq = store.get(thash);
				getReq.onsuccess = () => {
					const existing = getReq.result;
					let finalSbiv = sbiv;
					let finalSbct = sbct;
					if (!isSepBody && !finalSbiv && isBlobUrl && existing) {
						finalSbiv = existing.sbiv;
						finalSbct = existing.sbct;
					}
					const baseMtime = existing ? (existing.baseMtime !== undefined ? existing.baseMtime : existing.mtime) : null;
					const baseEnc = this.captureBaseEnc(existing);
					const serverSyncState = existing?.serverSyncState ? structuredClone(existing.serverSyncState) : undefined;
					let minTime = Date.now();
					if (baseMtime instanceof Date && baseMtime.getTime() >= minTime) {
						minTime = baseMtime.getTime() + 1;
					}
					const maxServerBm = this.maxServerBaseMtimeMs(existing);
					if (maxServerBm >= minTime) {
						minTime = maxServerBm + 1;
					}
					if (existing?.mtime instanceof Date && existing.mtime.getTime() >= minTime) {
						minTime = existing.mtime.getTime() + 1;
					}
					store.put({
						thash, // The title hash is the primary key
						iv,
						ct,
						sbiv: finalSbiv,
						sbct: finalSbct,
						mtime: new Date(minTime), // Has to be unencrypted for sync conflict resolution
						// also, *not* using the tiddler's modified field allows for importing tiddlers last modified in the past
						baseMtime,
						...(baseEnc ? { baseEnc } : {}),
						...(serverSyncState ? { serverSyncState } : {}),
					});
				};
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
			if (newBlobSha) {
				this.savedBlobSha.set(b64thash, newBlobSha);
			}
			this.registerTitleHash(tiddler.fields.title, thash, b64thash);
			await this.reflectStorageInfo();
			await this.refreshUnsyncedCount();
		}

		saveTiddler(tiddler, cb) {
			if (isDraftTiddler(tiddler)) {
				return cb(null, '', 1);
			}
			if (isSkinnyFields(tiddler.fields)) {
				// This probably has prevented data loss in the Section Editor case #23
				return cb(null, '', 1);
			}
			if (tiddler.fields.title === '$:/Import') {
				// For some reason this is not in the default $:/config/SyncFilter but no one would want this actually stored.
				return cb(null, '', 1);
			}
			if (
				(tiddler.fields.type === 'application/json' && tiddler.fields['plugin-type']) ||
				(tiddler.fields.type === 'application/javascript' &&
					tiddler.fields['module-type'] &&
					tiddler.fields['module-type'] !== 'pwa-watcher')
			) {
				this.markAppWikiDirty(); // make the UI insist on a save which would be the app save
				return cb(null, '', 1);
			}
			this._saveTiddler(tiddler).then((_) => {
				cb(null, '', 1);
				if (tiddler.fields.title !== '$:/StoryList') {
					if (
						!this.broadcastTabEvent({ type: 'tiddlers-updated', titles: [tiddler.fields.title], deletedTitles: [] })
					) {
						this.changesChannel.postMessage({ title: tiddler.fields.title });
					}
					this.backgroundSync();
				}
			}).catch((e) => {
				console.error(e);
				cb(e);
			});
		}

		/**
		 * Fallback to fetch a missing encrypted binary body (sbiv/sbct) from configured sync servers
		 * when a record's body was evicted locally from IndexedDB.
		 * @param {ArrayBuffer} thash
		 * @param {string} b64thash
		 * @returns {Promise<{ sbiv: ArrayBuffer, sbct: ArrayBuffer }|null>}
		 */
		async _fetchMissingBodyFromServer(thash, b64thash) {
			if (!navigator.onLine || !this.db || !this.salt || typeof fetch !== 'function') return null;
			const servers = [];
			try {
				await new Promise((resolve) => {
					const req = this.db.transaction('syncservers').objectStore('syncservers').openCursor();
					req.onsuccess = (evt) => {
						const cursor = evt.target.result;
						if (!cursor) return resolve();
						servers.push(cursor.value);
						cursor.continue();
					};
					req.onerror = () => resolve();
				});
			} catch (_e) {
				return null;
			}
			for (const server of servers) {
				if (!server?.url || !server?.token) continue;
				try {
					await this.ensureDeviceRegistered(server);
					const resp = await fetch(server.url, {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							...(this.browserToken ? { 'X-Client-Id': this.browserToken } : {}),
							...this.getDeviceAuthHeaders(),
						},
						body: JSON.stringify({
							tiddlypwa: 1,
							op: 'sync',
							token: server.token,
							browserToken: this.browserToken,
							authcode: await b64enc(await this.titlehash(server.token)),
							salt: await b64enc(this.salt),
							now: new Date(),
							lastSync: new Date(0),
							clientChanges: [],
						}),
					});
					if (!resp.ok) {
						if (resp.status === 403) {
							const errCode = await resp.clone().json().then((d) => d?.error).catch(() => null);
							if (errCode === 'EDEVICEREVOKED') {
								this.handleDeviceRevoked();
							}
						}
						continue;
					}
					const respJson = await resp.json();
					const match = (respJson?.serverChanges || []).find(
						(chg) => chg && chg.thash === b64thash && chg.sbiv && chg.sbct && !chg.deleted,
					);
					if (match) {
						const sbiv = b64dec(match.sbiv).buffer;
						const sbct = b64dec(match.sbct).buffer;
						await new Promise((resolve, reject) => {
							const txn = this.db.transaction('tiddlers', 'readwrite');
							const store = txn.objectStore('tiddlers');
							const getReq = store.get(thash);
							getReq.onsuccess = () => {
								const existing = getReq.result;
								if (existing) {
									existing.sbiv = sbiv;
									existing.sbct = sbct;
									store.put(existing);
								}
							};
							txn.oncomplete = () => resolve();
							txn.onerror = () => reject(txn.error);
						});
						return { sbiv, sbct };
					}
				} catch (_e) {
					// Try next configured sync server
				}
			}
			return null;
		}

		/**
		 * Load and decrypt a tiddler by title from IndexedDB, using BlobLruCache for binary payloads
		 * and falling back to the sync server if a binary body was evicted locally.
		 * @param {string} title
		 * @returns {Promise<Record<string, any>|null>}
		 */
		async _loadTiddler(title) {
			const thash = await this.titlehash(title);
			const b64thash = await b64enc(thash);
			const obj = await adb(this.db.transaction('tiddlers').objectStore('tiddlers').get(thash));
			if (!obj || obj.deleted) return null;
			const tid = await this.parseEncryptedTiddler(obj);
			this.registerTitleHash(title, thash, b64thash);
			let sbiv = obj.sbiv;
			let sbct = obj.sbct;
			const isBinary = this.isBinaryContentType(tid.type);

			if (isBinary) {
				const cached = this.blobCache.get(b64thash);
				if (cached && cached.rawBytes) {
					let blobUrl = cached.blobUrl;
					if (!blobUrl || !this.blobRegistry.has(blobUrl)) {
						blobUrl = URL.createObjectURL(new Blob([cached.rawBytes], { type: cached.mimeType }));
						this.blobRegistry.set(blobUrl, {
							rawBytes: cached.rawBytes,
							mimeType: cached.mimeType,
							sha256B64: cached.sha256B64,
						});
						cached.blobUrl = blobUrl;
					}
					this.bindBlobTitle(tid.title, blobUrl);
					this.binaryByteSizes.set(tid.title, cached.rawBytes.byteLength);
					this.savedBlobSha.set(b64thash, cached.sha256B64);
					tid._canonical_uri = blobUrl;
					delete tid._is_skinny;
					delete tid._blob_size;
					return tid;
				}
			}

			if ((!sbiv || !sbct) && isBinary && !tid.text && !tid._canonical_uri) {
				const fetched = await this._fetchMissingBodyFromServer(thash, b64thash);
				if (fetched) {
					sbiv = fetched.sbiv;
					sbct = fetched.sbct;
				}
			}

			if (sbiv && sbct) {
				const decryptedBuf = await crypto.subtle.decrypt(
					{ name: 'AES-GCM', iv: sbiv },
					this.enckey(thash),
					sbct,
				);
				if (isBinary) {
					const blobUrl = await this.registerBinaryBlob(tid.title, decryptedBuf, tid.type, b64thash);
					tid._canonical_uri = blobUrl;
					const entry = this.blobRegistry.get(blobUrl);
					if (entry) this.savedBlobSha.set(b64thash, entry.sha256B64);
				} else {
					tid.text = await decodeData(decryptedBuf);
				}
			}
			delete tid._is_skinny;
			delete tid._blob_size;
			return tid;
		}

		loadTiddler(title, cb) {
			this._loadTiddler(title).then((tid) => {
				cb(null, tid);
				if (title === $tw.syncer.titleSyncFilter && tid && tid.text) {
					// XXX: syncer should itself monitor for changes and recompile
					$tw.syncer.filterFn = this.wiki.compileFilter(tid.text);
				}
			}).catch((e) => {
				console.error(e);
				cb(e);
			});
		}

		/**
		 * Read `$:/config/TiddlyPWA/TrashRetentionDays` (default 30, 0 disables soft-delete retention, max 90).
		 * @returns {number}
		 */
		getTrashRetentionDays() {
			const raw = this.wiki.getTiddlerText(
				'$:/config/TiddlyPWA/TrashRetentionDays',
				String(DEFAULT_TRASH_RETENTION_DAYS),
			)
				.trim();
			const parsed = Number(raw);
			if (!Number.isFinite(parsed)) return DEFAULT_TRASH_RETENTION_DAYS;
			return Math.min(MAX_TRASH_RETENTION_DAYS, Math.max(0, Math.round(parsed)));
		}

		/**
		 * Count soft-deleted tiddlers with retained ciphertexts in IndexedDB and update `$:/status/TiddlyPWATrashCount`.
		 * @returns {Promise<{ count: number, bytes: number }>}
		 */
		async updateTrashCount() {
			if (!this.db) return { count: 0, bytes: 0 };
			const all = await adb(this.db.transaction('tiddlers').objectStore('tiddlers').getAll());
			let count = 0;
			let bytes = 0;
			for (const rec of all) {
				if (rec && rec.deleted && rec.iv && rec.ct) {
					count += 1;
					bytes += (rec.ct?.byteLength || 0) + (rec.sbct?.byteLength || 0);
				}
			}
			const nextText = String(count);
			if (this.wiki.getTiddlerText('$:/status/TiddlyPWATrashCount', '') !== nextText) {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWATrashCount', text: nextText });
			}
			return { count, bytes };
		}

		/**
		 * Strip expired local soft-delete payloads past the configured retention window without bumping mtime.
		 * @returns {Promise<number>}
		 */
		async stripExpiredLocalTrashPayloads() {
			if (!this.db) return 0;
			const retentionDays = this.getTrashRetentionDays();
			const cutoffMs = retentionDays <= 0 ? Date.now() : Date.now() - retentionDays * TRASH_DAY_MS;
			const all = await adb(this.db.transaction('tiddlers').objectStore('tiddlers').getAll());
			const expired = all.filter((rec) => {
				if (!rec || !rec.deleted || (!rec.ct && !rec.sbct)) return false;
				const mtimeMs = rec.mtime instanceof Date ? rec.mtime.getTime() : new Date(rec.mtime).getTime();
				return Number.isFinite(mtimeMs) && mtimeMs < cutoffMs;
			});
			if (expired.length === 0) return 0;
			await this.writeIdbInChunks(expired, (store, rec) => {
				store.put({
					...rec,
					iv: undefined,
					ct: undefined,
					sbiv: undefined,
					sbct: undefined,
				});
			});
			return expired.length;
		}

		/**
		 * List all soft-deleted tiddlers currently recoverable from local IndexedDB Trash.
		 * @returns {Promise<Array<{ thash: Uint8Array, b64thash: string, title: string, tags: string[], type: string, deletedAt: number, expiresAt: number, byteSize: number, hasBody: boolean, bodyStripped: boolean }>>}
		 */
		async listTrashItems() {
			if (!this.db || !this.enckeys) return [];
			const retentionDays = this.getTrashRetentionDays();
			const retentionMs = (retentionDays > 0 ? retentionDays : DEFAULT_TRASH_RETENTION_DAYS) * TRASH_DAY_MS;
			const all = await adb(this.db.transaction('tiddlers').objectStore('tiddlers').getAll());
			const trashRecords = all.filter((rec) => rec && rec.deleted && rec.iv && rec.ct);
			if (trashRecords.length === 0) {
				if (this.wiki.getTiddlerText('$:/status/TiddlyPWATrashCount', '') !== '0') {
					this.wiki.addTiddler({ title: '$:/status/TiddlyPWATrashCount', text: '0' });
				}
				return [];
			}
			const decryptMeta = async (rec) => {
				try {
					const tid = await this.parseEncryptedTiddler(rec);
					const b64thash = await b64enc(rec.thash);
					const deletedAt = rec.mtime instanceof Date ? rec.mtime.getTime() : new Date(rec.mtime).getTime();
					const tags = Array.isArray(tid.tags)
						? tid.tags.filter((t) => typeof t === 'string' && t.length > 0)
						: (typeof tid.tags === 'string' && tid.tags.trim() ? $tw.utils.parseStringArray(tid.tags) || [] : []);
					const type = typeof tid.type === 'string' && tid.type ? tid.type : 'text/vnd.tiddlywiki';
					const byteSize = (rec.ct?.byteLength || 0) + (rec.sbct?.byteLength || 0);
					const hasBody = Boolean(rec.sbiv && rec.sbct) || (typeof tid.text === 'string' && tid.text.length > 0);
					const bodyStripped = Boolean(this.isBinaryContentType(type) && !(rec.sbiv && rec.sbct) && !tid.text);
					return {
						thash: new Uint8Array(rec.thash),
						b64thash,
						title: typeof tid.title === 'string' && tid.title ? tid.title : '(Untitled)',
						tags,
						type,
						deletedAt: Number.isFinite(deletedAt) ? deletedAt : 0,
						expiresAt: Number.isFinite(deletedAt) ? deletedAt + retentionMs : 0,
						byteSize,
						hasBody,
						bodyStripped,
					};
				} catch (_e) {
					return null;
				}
			};
			const results = await processInChunks(trashRecords, decryptMeta, {
				chunkSize: 24,
				concurrency: 6,
				yieldToEventLoop: true,
			});
			const items = results.filter(Boolean);
			items.sort((a, b) => b.deletedAt - a.deletedAt);
			const nextCountText = String(items.length);
			if (this.wiki.getTiddlerText('$:/status/TiddlyPWATrashCount', '') !== nextCountText) {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWATrashCount', text: nextCountText });
			}
			return items;
		}

		/**
		 * Lazily decrypt a single trashed tiddler's metadata and body for preview.
		 * @param {string} b64thash
		 * @returns {Promise<{ b64thash: string, title: string, type: string, tags: string[], text: string, fields: Record<string, unknown>, bodyTruncated: boolean } | null>}
		 */
		async previewTrashItem(b64thash) {
			if (!this.db || !this.enckeys || !b64thash) return null;
			const thashBytes = b64dec(b64thash);
			if (!thashBytes) return null;
			const rec = await adb(this.db.transaction('tiddlers').objectStore('tiddlers').get(thashBytes.buffer));
			if (!rec || !rec.deleted || !rec.iv || !rec.ct) return null;
			const tid = await this.parseEncryptedTiddler(rec);
			const type = typeof tid.type === 'string' && tid.type ? tid.type : 'text/vnd.tiddlywiki';
			let text = typeof tid.text === 'string' ? tid.text : '';
			let bodyTruncated = false;
			if (rec.sbiv && rec.sbct) {
				const decryptedBuf = await crypto.subtle.decrypt(
					{ name: 'AES-GCM', iv: rec.sbiv },
					this.enckey(rec.thash),
					rec.sbct,
				);
				if (this.isBinaryContentType(type)) {
					text = await b64enc(decryptedBuf);
				} else {
					text = await decodeData(decryptedBuf);
				}
			} else if (this.isBinaryContentType(type) && !text) {
				bodyTruncated = true;
			}
			const tags = Array.isArray(tid.tags)
				? tid.tags.filter((t) => typeof t === 'string' && t.length > 0)
				: (typeof tid.tags === 'string' && tid.tags.trim() ? $tw.utils.parseStringArray(tid.tags) || [] : []);
			return {
				b64thash,
				title: typeof tid.title === 'string' && tid.title ? tid.title : '(Untitled)',
				type,
				tags,
				text,
				fields: { ...tid, text },
				bodyTruncated,
			};
		}

		/**
		 * Restore a soft-deleted tiddler from Trash back into `$tw.wiki` and IndexedDB.
		 * @param {string} b64thash
		 * @param {{ asCopy?: boolean }} [options]
		 * @returns {Promise<{ ok: boolean, restoredTitle?: string, conflict?: boolean, existingTitle?: string, error?: string }>}
		 */
		async restoreTrashItem(b64thash, options = {}) {
			if (!this.db || !this.enckeys || !b64thash) {
				return { ok: false, error: 'Storage is not ready.' };
			}
			const thashBytes = b64dec(b64thash);
			if (!thashBytes) return { ok: false, error: 'Invalid trash item identifier.' };
			const rec = await adb(this.db.transaction('tiddlers').objectStore('tiddlers').get(thashBytes.buffer));
			if (!rec || !rec.deleted || !rec.iv || !rec.ct) {
				return { ok: false, error: 'Trash item not found or payload already purged.' };
			}
			const tid = await this.parseEncryptedTiddler(rec);
			const origTitle = typeof tid.title === 'string' && tid.title ? tid.title : 'Restored Tiddler';
			if (this.wiki.tiddlerExists(origTitle) && !options.asCopy) {
				return { ok: false, conflict: true, existingTitle: origTitle };
			}
			let targetTitle = origTitle;
			if (options.asCopy) {
				let candidate = `${origTitle} (Restored)`;
				let suffix = 2;
				while (this.wiki.tiddlerExists(candidate)) {
					candidate = `${origTitle} (Restored ${suffix++})`;
				}
				targetTitle = candidate;
			}
			const restoredFields = { ...tid, title: targetTitle };
			delete restoredFields._is_skinny;
			delete restoredFields._blob_size;
			if (rec.sbiv && rec.sbct) {
				const decryptedBuf = await crypto.subtle.decrypt(
					{ name: 'AES-GCM', iv: rec.sbiv },
					this.enckey(rec.thash),
					rec.sbct,
				);
				if (this.isBinaryContentType(restoredFields.type)) {
					const targetThash = await this.titlehash(targetTitle);
					const targetB64 = await b64enc(targetThash);
					const blobUrl = await this.registerBinaryBlob(targetTitle, decryptedBuf, restoredFields.type, targetB64);
					restoredFields._canonical_uri = blobUrl;
					delete restoredFields.text;
				} else {
					restoredFields.text = await decodeData(decryptedBuf);
				}
			}
			const newTiddler = new $tw.Tiddler(restoredFields);
			this.wiki.addTiddler(newTiddler);
			await this._saveTiddler(newTiddler);
			await this.updateTrashCount();
			if (!this.broadcastTabEvent({ type: 'tiddlers-updated', titles: [targetTitle], deletedTitles: [] })) {
				this.changesChannel.postMessage({ title: targetTitle });
			}
			this.backgroundSync();
			return { ok: true, restoredTitle: targetTitle };
		}

		/**
		 * Permanently purge selected (or all) soft-deleted tiddlers in Trash, stripping ciphertexts
		 * to bare tombstones and propagating via sync.
		 * @param {string[]} [b64thashes]
		 * @returns {Promise<{ purgedCount: number, freedBytes: number }>}
		 */
		async purgeTrashItems(b64thashes) {
			if (!this.db) return { purgedCount: 0, freedBytes: 0 };
			const targetSet = Array.isArray(b64thashes) ? new Set(b64thashes) : null;
			const all = await adb(this.db.transaction('tiddlers').objectStore('tiddlers').getAll());
			const toPurge = [];
			let freedBytes = 0;
			for (const rec of all) {
				if (!rec || !rec.deleted || (!rec.ct && !rec.iv && !rec.sbct && !rec.sbiv)) continue;
				if (targetSet) {
					const b64 = await b64enc(rec.thash);
					if (!targetSet.has(b64)) continue;
				}
				freedBytes += (rec.ct?.byteLength || 0) + (rec.sbct?.byteLength || 0);
				toPurge.push(rec);
			}
			if (toPurge.length === 0) {
				await this.updateTrashCount();
				return { purgedCount: 0, freedBytes: 0 };
			}
			const nowMs = Date.now();
			await this.writeIdbInChunks(toPurge, (store, rec) => {
				let minTime = nowMs;
				const prevMtime = rec.mtime instanceof Date ? rec.mtime.getTime() : new Date(rec.mtime).getTime();
				if (Number.isFinite(prevMtime) && prevMtime >= minTime) {
					minTime = prevMtime + 1;
				}
				const maxServerBm = this.maxServerBaseMtimeMs(rec);
				if (maxServerBm >= minTime) {
					minTime = maxServerBm + 1;
				}
				store.put({
					thash: rec.thash,
					iv: undefined,
					ct: undefined,
					sbiv: undefined,
					sbct: undefined,
					mtime: new Date(minTime),
					deleted: true,
					baseMtime: rec.baseMtime !== undefined ? rec.baseMtime : rec.mtime,
					...(rec.serverSyncState ? { serverSyncState: structuredClone(rec.serverSyncState) } : {}),
				});
			});
			await this.updateTrashCount();
			await this.reflectStorageInfo();
			await this.refreshUnsyncedCount();
			this.backgroundSync();
			return { purgedCount: toPurge.length, freedBytes };
		}

		/**
		 * Write an encrypted soft-delete (or bare) tombstone record for a deleted tiddler in IndexedDB.
		 * @param {string} title
		 * @returns {Promise<void>}
		 */
		async _deleteTiddler(title) {
			const thash = await this.titlehash(title);
			const b64thash = await b64enc(thash);
			this.registerTitleHash(title, thash, b64thash);
			this.savedBlobSha.delete(b64thash);
			this.blobCache.delete(b64thash);
			this.binaryByteSizes.delete(title);
			this.releaseBlobForTitle(title);
			const retentionDays = this.getTrashRetentionDays();
			const allowSoftTrash = retentionDays > 0 && !isEphemeralTitleForTrash(title);
			await new Promise((resolve, reject) => {
				const txn = this.db.transaction('tiddlers', 'readwrite');
				const store = txn.objectStore('tiddlers');
				const getReq = store.get(thash);
				getReq.onsuccess = () => {
					const existing = getReq.result;
					const baseMtime = existing ? (existing.baseMtime !== undefined ? existing.baseMtime : existing.mtime) : null;
					const baseEnc = this.captureBaseEnc(existing);
					const serverSyncState = existing?.serverSyncState ? structuredClone(existing.serverSyncState) : undefined;
					let minTime = Date.now();
					if (baseMtime instanceof Date && baseMtime.getTime() >= minTime) {
						minTime = baseMtime.getTime() + 1;
					}
					const maxServerBm = this.maxServerBaseMtimeMs(existing);
					if (maxServerBm >= minTime) {
						minTime = maxServerBm + 1;
					}
					if (existing?.mtime instanceof Date && existing.mtime.getTime() >= minTime) {
						minTime = existing.mtime.getTime() + 1;
					}
					const retainSoft = allowSoftTrash && Boolean(existing && existing.iv && existing.ct);
					const retainBody = retainSoft &&
						Boolean(existing.sbiv && existing.sbct) &&
						(existing.sbct.byteLength <= TRASH_BINARY_MAX_BYTES);
					store.put({
						thash,
						iv: retainSoft ? existing.iv : undefined,
						ct: retainSoft ? existing.ct : undefined,
						sbiv: retainBody ? existing.sbiv : undefined,
						sbct: retainBody ? existing.sbct : undefined,
						mtime: new Date(minTime),
						deleted: true,
						baseMtime,
						...(baseEnc ? { baseEnc } : {}),
						...(serverSyncState ? { serverSyncState } : {}),
					});
				};
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
			await this.updateTrashCount();
			await this.reflectStorageInfo();
			await this.refreshUnsyncedCount();
		}

		deleteTiddler(title, cb, _options) {
			if (typeof title === 'string' && title.startsWith("Draft of '")) {
				return cb(null);
			}
			this._deleteTiddler(title).then((_) => {
				if (this.tiddlersInFile.has(title)) {
					this.markAppWikiDirty();
					this.logger.alert(
						`You have deleted the tiddler <code>${
							$tw.utils.htmlEncode(title)
						}</code> which was in the app wiki file. If you want it gone, you must also save the app wiki; conversely, you can refresh the page to restore it.`,
					);
				}
				cb(null);
				if (!this.broadcastTabEvent({ type: 'tiddlers-updated', titles: [], deletedTitles: [title] })) {
					this.changesChannel.postMessage({ title, del: true });
				}
				this.backgroundSync();
			}).catch((e) => {
				console.error(e);
				cb(e);
			});
		}

		collectUserPluginTiddlers() {
			const plugins = [];
			const titles = typeof this.wiki.allTitles === 'function' ? this.wiki.allTitles() : [];
			for (const title of titles) {
				if (!title || title.startsWith('$:/temp/') || PROTECTED_APP_PLUGIN_TITLES.has(title)) continue;
				const tiddler = this.wiki.getTiddler(title);
				if (!tiddler || !tiddler.fields || tiddler.fields['draft.of']) continue;
				const fields = tiddler.fields;
				const isJsonPlugin = fields.type === 'application/json' &&
					fields['plugin-type'] &&
					fields['plugin-type'] !== 'import' &&
					fields['plugin-type'] !== 'info';
				const isJsModule = fields.type === 'application/javascript' &&
					title.startsWith('$:/') &&
					(
						(fields['module-type'] && fields['module-type'] !== 'pwa-watcher') ||
						fields.library === 'yes'
					);
				const isParserRule = title.startsWith('$:/config/WikiParserRules/');
				if (!isJsonPlugin && !isJsModule && !isParserRule) continue;
				const serialized = {};
				for (const key of Object.keys(fields)) {
					if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
					const val = fields[key];
					if (val === undefined || val === null) continue;
					serialized[key] = typeof tiddler.getFieldString === 'function' ? tiddler.getFieldString(key) : String(val);
				}
				plugins.push(serialized);
			}
			plugins.sort((a, b) => String(a.title).localeCompare(String(b.title)));
			return plugins;
		}

		async uploadAppWiki(variables = {}) {
			if (!this.wiki.getTiddler('$:/core') || !this.wiki.getTiddler('$:/plugins/mblackman/tiddlypwa')) {
				this.logger.alert(
					'You have deleted the TiddlyPWA plugin and tried to save the app HTML to the server! Refusing to self-destruct.',
				);
				return;
			}
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWAUploadResult', text: 'Upload in progress.' });
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWAUploading', text: 'yes' });
			// Unpack any newly imported, updated, or deleted plugins so their shadow tiddlers (such as sw.js and app-filter)
			// are up to date before rendering or collecting plugins.
			try {
				const prevPlugins = this.wiki.unregisterPluginTiddlers(null);
				this.wiki.readPluginInfo(Array.from(new Set([...prevPlugins, ...this.wiki.allTitles()])));
				this.wiki.registerPluginTiddlers();
				this.wiki.unpackPluginTiddlers();
			} catch (e) {
				console.warn('Failed to unpack plugin tiddlers before app wiki render:', e);
			}
			const userPlugins = this.collectUserPluginTiddlers();
			let cachedLegacyPayload = null;
			const getLegacyAppPayload = () => {
				if (cachedLegacyPayload) return cachedLegacyPayload;
				const effectiveVars = {
					...variables,
					publishFilter: variables.publishFilter ||
						this.wiki.getTiddlerText('$:/plugins/mblackman/tiddlypwa/app-filter'),
				};
				const apphtml = $tw.wiki.renderTiddler(
					'text/plain',
					$tw.wiki.getTiddlerText('$:/config/SaveWikiButton/Template', '$:/core/save/all'),
					{ variables: effectiveVars },
				);
				const swjs = $tw.wiki.renderTiddler('text/plain', '$:/plugins/mblackman/tiddlypwa/sw.js', {});
				cachedLegacyPayload = { apphtml, swjs };
				return cachedLegacyPayload;
			};
			try {
				const servers = (variables.uploadUrl && variables.uploadToken)
					? [{ url: variables.uploadUrl, token: variables.uploadToken }]
					: await adb(
						this.db.transaction('syncservers').objectStore('syncservers').getAll(),
					);
				const resps = await Promise.all(servers.map(async (server) => {
					const { url, token } = server;
					if (this.mackey) {
						await this.ensureDeviceRegistered(server);
					}
					const postOp = async (op, extraBody) =>
						await fetch(url, {
							method: 'POST',
							headers: {
								'Content-Type': 'application/json',
								...(this.browserToken ? { 'X-Client-Id': this.browserToken } : {}),
								...(this.mackey ? this.getDeviceAuthHeaders() : {}),
							},
							body: JSON.stringify({
								tiddlypwa: 1,
								op,
								token,
								authcode: this.mackey && await b64enc(await this.titlehash(token)),
								browserToken: this.browserToken,
								...extraBody,
							}),
						});
					if (variables.forceFullAppUpload === 'yes') {
						const legacy = getLegacyAppPayload();
						const resp = await postOp('uploadapp', {
							files: {
								'app.html': { body: legacy.apphtml, ctype: 'text/html;charset=utf-8' },
								'sw.js': { body: legacy.swjs, ctype: 'application/javascript' },
							},
						});
						return [url, resp, true];
					}
					let resp = await postOp('uploadplugins', { plugins: userPlugins });
					let usedLegacy = false;
					if (!resp.ok && resp.status === 400) {
						let errCode = '';
						try {
							const parsed = await resp.clone().json();
							errCode = parsed?.error || '';
						} catch (_e) {
							errCode = '';
						}
						if (errCode === 'EPROTO') {
							const legacy = getLegacyAppPayload();
							resp = await postOp('uploadapp', {
								files: {
									'app.html': { body: legacy.apphtml, ctype: 'text/html;charset=utf-8' },
									'sw.js': { body: legacy.swjs, ctype: 'application/javascript' },
								},
							});
							usedLegacy = true;
						}
					}
					return [url, resp, usedLegacy];
				}));
				const urls = [];
				const errorLines = [];
				let uploadedAny = false;
				let failedAny = false;
				let uploadedCurrent = false;
				for (const [url, resp, usedLegacy] of resps) {
					if (!resp.ok) {
						failedAny = true;
						let msg = `Server returned error ${resp.status}`;
						try {
							const { error } = await resp.json();
							if (error === 'EDEVICEREVOKED') {
								this.handleDeviceRevoked();
							}
							if (error) {
								msg = knownErrors[error] || error;
							}
						} catch (_e) {
							// non-JSON error body
						}
						const line = `${url}: ${msg}`;
						urls.push(line);
						errorLines.push(line);
						continue;
					}
					uploadedAny = true;
					const respData = await resp.json();
					const rawPrefix = typeof respData.urlprefix === 'string' ? respData.urlprefix : '';
					const cleanPrefix = rawPrefix.replace(/^\/+|\/+$/g, '');
					const endpointUrl = new URL(url, document.location);
					if (cleanPrefix && endpointUrl.pathname.endsWith(`/${cleanPrefix}/tid.dly`)) {
						endpointUrl.pathname = endpointUrl.pathname.slice(0, -(`/${cleanPrefix}/tid.dly`.length)) + '/tid.dly';
					}
					const href = new URL((cleanPrefix ? cleanPrefix + '/' : '') + 'app.html', endpointUrl).href;
					const isCurrent = isCurrentUrl(href);
					urls.push(
						href + (isCurrent ? ' {{$:/plugins/mblackman/tiddlypwa/cur-page-reload}}' : ''),
					);
					if (isCurrent) {
						uploadedCurrent = true;
						if (typeof caches !== 'undefined') {
							try {
								const cache = await caches.open(this.getScopedCacheName());
								const curPageUrl = new URL(location.pathname, location.origin).href;
								if (usedLegacy) {
									const apphtml = getLegacyAppPayload().apphtml;
									const etag = typeof respData.etag === 'string' && respData.etag
										? respData.etag
										: `"${await b64urlEnc(await crypto.subtle.digest('SHA-1', utfenc.encode(apphtml)))}-b"`;
									const makeResp = () =>
										new Response(apphtml, {
											headers: {
												'content-type': 'text/html;charset=utf-8',
												etag,
											},
										});
									let matchedCurrentPage = false;
									for (const req of await cache.keys()) {
										if (isCurrentUrl(req.url)) {
											await cache.put(req, makeResp());
											if (req.url === curPageUrl) matchedCurrentPage = true;
										}
									}
									if (!matchedCurrentPage) {
										await cache.put(curPageUrl, makeResp());
									}
									if (href !== curPageUrl && !isCurrentUrl(href)) {
										await cache.put(href, makeResp());
									}
								} else {
									let refreshedResp = null;
									try {
										const fresh = await fetch(curPageUrl, { cache: 'reload' });
										if (fresh.ok) {
											refreshedResp = fresh;
										}
									} catch (_fetchErr) {
										refreshedResp = null;
									}
									for (const req of await cache.keys()) {
										if (isCurrentUrl(req.url)) {
											if (refreshedResp) {
												await cache.put(req, refreshedResp.clone());
											} else {
												await cache.delete(req);
											}
										}
									}
									if (refreshedResp) {
										await cache.put(curPageUrl, refreshedResp.clone());
										if (href !== curPageUrl && !isCurrentUrl(href)) {
											await cache.put(href, refreshedResp.clone());
										}
									}
								}
							} catch (e) {
								this.logger.alert('Failed to update local cache!');
								console.error(e);
							}
						}
					}
				}
				const heading = failedAny ? (uploadedAny ? 'Upload finished with errors:' : 'Upload failed:') : 'Uploaded:';
				this.wiki.addTiddler({
					title: '$:/status/TiddlyPWAUploadResult',
					text: `${heading}\n\n* ` + urls.join('\n* '),
				});
				if (failedAny) {
					this.logger.alert(`${heading}\n${errorLines.join('\n')}`);
				}
				if (uploadedCurrent) {
					this.appWikiDirty = false;
					$tw.syncer?.updateDirtyStatus?.();
					if (variables.autoReload === 'yes') {
						$tw.syncer.isDirty = () => false;
						location.reload();
					}
				}
			} catch (e) {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAUploadResult', text: 'Upload error: ' + e });
				this.logger.alert('Upload error: ' + e);
				console.error(e);
			} finally {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAUploading', text: 'no' });
			}
		}

		/**
		 * Synchronize encrypted tiddler changes with a single remote sync server.
		 * Caller must hold the per-wiki navigator Web Lock.
		 * @param {SyncServerRecord} server
		 * @param {boolean} [all=false] When true, push all local records regardless of dirty state.
		 * @param {{ keepalive?: boolean }} [options]
		 * @returns {Promise<Date>} Updated sync watermark timestamp.
		 */
		async _syncOneUnlocked(server, all = false, options = {}) {
			const { url, token, lastSync = new Date(0) } = server;
			const serverKey = this.getServerSyncKey(server);
			this.logger.log('sync started', url, lastSync, all);
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncingWith', text: url });
			await this.ensureDeviceRegistered(server);
			await this.ensureInitialKeyEnvelopeUploaded(server);
			const changes = [];
			const it = adbiter(this.db.transaction('tiddlers').objectStore('tiddlers').openCursor());
			for await (const tid of it) {
				const isDirty = this.isTiddlerDirtyForServer(tid, serverKey);
				if (all || isDirty || (!tid.serverSyncState && tid.mtime > lastSync)) changes.push(tid);
			}
			const clientChanges = [];
			const localChangesByHash = new Map();
			let newestChg = new Date(0);
			for (const tid of changes) {
				const { thash, iv, ct, sbiv, sbct, mtime, deleted } = tid;
				if (arrayEq(thash, this.storyListHash)) continue;
				const b64hash = await b64enc(thash);
				const serverBaseMtime = this.getBaseMtimeForServer(tid, serverKey);
				const tidjson = {
					thash: b64hash,
					ct: ct && (await b64enc(ct)),
					iv: iv && (await b64enc(iv)),
					sbct: sbct && (await b64enc(sbct)),
					sbiv: sbiv && (await b64enc(sbiv)),
					mtime,
					deleted,
					...(deleted && iv && ct ? { retainPayload: true } : {}),
					baseMtime: serverBaseMtime instanceof Date
						? serverBaseMtime.toISOString()
						: (serverBaseMtime ? new Date(serverBaseMtime).toISOString() : null),
				};
				clientChanges.push(tidjson);
				localChangesByHash.set(b64hash, tid);
				this.logger.log('local change', tidjson.thash);
			}
			const isBulkSync = Boolean(
				all ||
					clientChanges.length >= WAKE_LOCK_BULK_SYNC_THRESHOLD ||
					clientChanges.some((c) => Boolean(c.sbct)),
			);
			const acquiredSyncWakeLock = isBulkSync && Boolean(this.wakeLock && wakeLockMod);
			if (acquiredSyncWakeLock) {
				this.wakeLock.acquireWakeLock(wakeLockMod.WAKE_LOCK_REASONS.SYNC).catch(() => {});
			}
			this.syncAbort = new AbortController();
			const timeoutSignal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(30000) : null;
			const syncSignal = (typeof AbortSignal.any === 'function' && timeoutSignal)
				? AbortSignal.any([this.syncAbort.signal, timeoutSignal])
				: this.syncAbort.signal;
			let syncTimeoutTimer = null;
			if (!AbortSignal.any || !timeoutSignal) {
				syncTimeoutTimer = setTimeout(() => this.syncAbort?.abort(), 30000);
			}
			let resp;
			let respJson;
			const ackPatchesPayload = this.ackedPatchIds.size > 0 ? [...this.ackedPatchIds] : undefined;
			const bodyStr = JSON.stringify({
				tiddlypwa: 1,
				op: 'sync',
				token,
				browserToken: this.browserToken,
				authcode: await b64enc(await this.titlehash(token)),
				salt: await b64enc(this.salt),
				now: new Date(), // only for a desync check
				lastSync,
				clientChanges,
				ackPatches: ackPatchesPayload,
			});
			const bodyBytes = utfenc.encode(bodyStr).byteLength;
			const wantKeepalive = Boolean(
				options?.keepalive || (typeof document !== 'undefined' && document.visibilityState === 'hidden'),
			);
			const useKeepalive = wantKeepalive && bodyBytes < KEEPALIVE_MAX_BYTES;
			try {
				resp = await fetch(url, {
					signal: syncSignal,
					method: 'POST',
					...(useKeepalive ? { keepalive: true } : {}),
					headers: {
						'Content-Type': 'application/json',
						...(this.browserToken ? { 'X-Client-Id': this.browserToken } : {}),
						...this.getDeviceAuthHeaders(),
					},
					body: bodyStr,
				});
				if (!resp.ok) {
					const errCode = await resp
						.json()
						.then(({ error }) => error)
						.catch((_e) => null);
					if (errCode === 'EDEVICEREVOKED') {
						if (!options?._deviceRetry && this._registeredDeviceServers?.has(serverKey)) {
							this._registeredDeviceServers.delete(serverKey);
							await this.ensureDeviceRegistered(server);
							if (this.keyEnvelope && this.keyEnvelopeVersion) {
								this.keyEnvelopeVersion = 0;
							}
							return await this._syncOneUnlocked(server, all, { ...options, _deviceRetry: true });
						}
						this.handleDeviceRevoked();
					}
					throw new Error(
						(errCode && (knownErrors[errCode] || errCode)) || 'Server returned error ' + resp.status,
					);
				}
				respJson = await resp.json();
				if (ackPatchesPayload) {
					for (const pId of ackPatchesPayload) {
						this.ackedPatchIds.delete(pId);
					}
				}
			} catch (e) {
				if (e.name === 'AbortError') throw e;
				if (e.message && Object.values(knownErrors).includes(e.message)) throw e;
				throw new FetchError(e); // so silly that fetch throws inconsistent stuff across browsers
			} finally {
				if (syncTimeoutTimer) clearTimeout(syncTimeoutTimer);
				if (acquiredSyncWakeLock) {
					this.wakeLock?.releaseWakeLock(wakeLockMod.WAKE_LOCK_REASONS.SYNC).catch(() => {});
				}
			}
			const serverTimeHdr = resp.headers.get('x-server-time');
			const { serverChanges, appEtag, conflicts, successes, pendingPatches, keyEnvelope, keyEnvelopeVersion } =
				respJson;
			if (
				keyEnvelope &&
				cryptoEnvelope.validateEnvelopeStructure(keyEnvelope).valid &&
				(!this.keyEnvelope ||
					(typeof keyEnvelopeVersion === 'number' && keyEnvelopeVersion > (this.keyEnvelopeVersion || 0)))
			) {
				this.keyEnvelope = keyEnvelope;
				this.keyEnvelopeVersion = typeof keyEnvelopeVersion === 'number' ? keyEnvelopeVersion : 0;
				this.salt = b64dec(keyEnvelope.passphraseSlot.salt);
				await this.saveMetadata();
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWASalt', text: await b64enc(this.salt) });
				this.reflectCryptoStatus();
				await this.reflectPrfSlots();
			}
			const conflictSet = new Set(conflicts || []);
			const successMap = new Map();
			if (successes) {
				for (const { thash, mtime } of successes) {
					successMap.set(thash, new Date(mtime));
				}
			}
			const toDecrypt = [];
			const titleHashesToDelete = new Set();
			const idbWrites = [];
			const conflictTiddlersToAdd = [];
			const conflictedTitlesInPass = new Set();
			const autoMergedHashes = new Set();
			let autoMergedInPass = false;

			for (const { thash, iv, ct, sbiv, sbct, mtime, deleted } of serverChanges) {
				const dhash = b64dec(thash);
				if (!dhash || arrayEq(dhash, this.storyListHash)) continue;
				const serverMtime = new Date(mtime);
				const remotetid = {
					thash: dhash.buffer,
					ct: ct && b64dec(ct).buffer,
					iv: iv && b64dec(iv).buffer,
					sbct: sbct && b64dec(sbct).buffer,
					sbiv: sbiv && b64dec(sbiv).buffer,
					mtime: serverMtime,
					baseMtime: serverMtime,
					deleted: !!deleted,
				};
				this.logger.log('remote change', thash);

				const ourtid = localChangesByHash.get(thash);
				const isServerConflict = conflictSet.has(thash);

				if (ourtid || isServerConflict) {
					const ourMtime = ourtid
						? (ourtid.mtime instanceof Date ? ourtid.mtime : new Date(ourtid.mtime))
						: new Date(0);
					this.logger.log(
						'conflict detected:',
						thash,
						'server:',
						remotetid.mtime,
						'local:',
						ourMtime,
						'serverConflict:',
						isServerConflict,
					);

					if (ourtid && ourtid.deleted && remotetid.deleted) {
						// Both deleted: no-op, retain deletion
						idbWrites.push(remotetid);
						titleHashesToDelete.add(thash);
					} else if (ourtid) {
						const baseDecrypted = await this.decryptBaseAncestor(ourtid);
						const localDecrypted = ourtid.deleted ? null : await this.decryptRawTiddler(ourtid);
						const remoteDecrypted = remotetid.deleted ? null : await this.decryptRawTiddler(remotetid);

						if (localDecrypted && remoteDecrypted && this.tiddlersAreEqual(localDecrypted, remoteDecrypted)) {
							this.logger.log('False conflict suppressed (identical payload):', thash);
							this.revokeTempBlob(baseDecrypted);
							this.revokeTempBlob(localDecrypted);
							this.revokeTempBlob(remoteDecrypted);
							idbWrites.push(remotetid);
							toDecrypt.push(remotetid);
						} else {
							const engine = this.getMergeEngine();
							const mergeResult = engine ? engine.mergeTiddler(baseDecrypted, localDecrypted, remoteDecrypted) : null;

							if (mergeResult && mergeResult.status === 'clean') {
								if (mergeResult.mergedFields === null) {
									this.revokeTempBlob(baseDecrypted);
									this.revokeTempBlob(localDecrypted);
									this.revokeTempBlob(remoteDecrypted);
									idbWrites.push(remotetid);
									titleHashesToDelete.add(thash);
								} else {
									const mergedTitle = mergeResult.mergedFields.title || localDecrypted?.title ||
										remoteDecrypted?.title || 'Untitled';
									const encMerged = await this.encryptTiddlerFields(mergeResult.mergedFields, dhash.buffer);
									const mergedMtime = new Date(
										Math.max(Date.now(), serverMtime.getTime() + 1, ourMtime.getTime() + 1),
									);
									const mergedRecord = {
										thash: dhash.buffer,
										iv: encMerged.iv,
										ct: encMerged.ct,
										sbiv: encMerged.sbiv,
										sbct: encMerged.sbct,
										mtime: mergedMtime,
										baseMtime: serverMtime,
										deleted: false,
										_isAutoMerged: true,
									};
									this.revokeTempBlob(baseDecrypted);
									this.revokeTempBlob(localDecrypted);
									this.revokeTempBlob(remoteDecrypted);
									idbWrites.push(mergedRecord);
									toDecrypt.push(mergedRecord);
									this.recordAutoMerge(mergedTitle);
									autoMergedHashes.add(thash);
									autoMergedInPass = true;
									this.logger.log('3-way auto-merge succeeded cleanly for:', mergedTitle);
								}
							} else {
								const isDeleteConflict = mergeResult?.kind === 'delete-conflict' ||
									(localDecrypted === null) !== (remoteDecrypted === null);
								const deleteSide = mergeResult?.deleteSide ||
									(isDeleteConflict ? (localDecrypted === null ? 'local' : 'remote') : null);
								const conflictKind = mergeResult?.kind && mergeResult.kind !== 'merged'
									? mergeResult.kind
									: (isDeleteConflict ? 'delete-conflict' : 'field-conflict');
								const conflictMeta = {
									kind: conflictKind,
									deleteSide,
									conflictingFields: mergeResult?.conflictingFields || (isDeleteConflict ? ['*'] : []),
									autoMergedFields: mergeResult?.autoMergedFields || [],
									base: baseDecrypted || null,
									local: localDecrypted || null,
									remote: remoteDecrypted || null,
								};
								const originalTitle = localDecrypted?.title || remoteDecrypted?.title ||
									baseDecrypted?.title || 'Untitled';

								if (isDeleteConflict) {
									if (localDecrypted && !remoteDecrypted) {
										// Local edit vs Remote delete: NEVER silently delete the edited version.
										this.logger.log('Delete-vs-edit conflict (remote deleted); preserving local edit as conflict');
										const conflictTid = this.createConflictTiddler(
											localDecrypted,
											originalTitle,
											'local',
											ourMtime,
											conflictMeta,
										);
										if (
											typeof conflictTid.fields._canonical_uri === 'string' &&
											conflictTid.fields._canonical_uri.startsWith('blob:')
										) {
											this.bindBlobTitle(conflictTid.fields.title, conflictTid.fields._canonical_uri);
										}
										conflictTiddlersToAdd.push(conflictTid);
										conflictedTitlesInPass.add(originalTitle);
										this.revokeTempBlob(baseDecrypted);
										if (isServerConflict || remotetid.mtime.getTime() > ourMtime.getTime()) {
											idbWrites.push(remotetid);
											titleHashesToDelete.add(thash);
										}
									} else if (!localDecrypted && remoteDecrypted) {
										// Local delete vs Remote edit: NEVER silently delete the edited version.
										this.logger.log('Delete-vs-edit conflict (local deleted); preserving remote edit as conflict');
										const conflictTid = this.createConflictTiddler(
											remoteDecrypted,
											originalTitle,
											'remote',
											remotetid.mtime,
											conflictMeta,
										);
										if (
											typeof conflictTid.fields._canonical_uri === 'string' &&
											conflictTid.fields._canonical_uri.startsWith('blob:')
										) {
											this.bindBlobTitle(conflictTid.fields.title, conflictTid.fields._canonical_uri);
										}
										conflictTiddlersToAdd.push(conflictTid);
										conflictedTitlesInPass.add(originalTitle);
										this.revokeTempBlob(baseDecrypted);
										if (isServerConflict || remotetid.mtime.getTime() > ourMtime.getTime()) {
											idbWrites.push(remotetid);
											toDecrypt.push(remotetid);
										}
									} else {
										this.revokeTempBlob(baseDecrypted);
										idbWrites.push(remotetid);
										if (remotetid.deleted) {
											titleHashesToDelete.add(thash);
										} else {
											toDecrypt.push(remotetid);
										}
									}
								} else if (isServerConflict || remotetid.mtime.getTime() >= ourMtime.getTime()) {
									// Server canonical version wins; preserve local edit in conflict copy
									this.logger.log('Server is canonical; preserving local conflict copy');
									if (localDecrypted) {
										const conflictTid = this.createConflictTiddler(
											localDecrypted,
											originalTitle,
											'local',
											ourMtime,
											conflictMeta,
										);
										if (
											typeof conflictTid.fields._canonical_uri === 'string' &&
											conflictTid.fields._canonical_uri.startsWith('blob:')
										) {
											this.bindBlobTitle(conflictTid.fields.title, conflictTid.fields._canonical_uri);
										}
										conflictTiddlersToAdd.push(conflictTid);
										conflictedTitlesInPass.add(originalTitle);
									}
									this.revokeTempBlob(baseDecrypted);
									this.revokeTempBlob(remoteDecrypted);
									idbWrites.push(remotetid);
									toDecrypt.push(remotetid);
								} else {
									// Local is newer and was accepted by server: local remains canonical, preserve remote copy
									this.logger.log('Local is newer; keeping local canonical and saving remote conflict copy');
									if (remoteDecrypted) {
										const conflictTid = this.createConflictTiddler(
											remoteDecrypted,
											originalTitle,
											'remote',
											remotetid.mtime,
											conflictMeta,
										);
										if (
											typeof conflictTid.fields._canonical_uri === 'string' &&
											conflictTid.fields._canonical_uri.startsWith('blob:')
										) {
											this.bindBlobTitle(conflictTid.fields.title, conflictTid.fields._canonical_uri);
										}
										conflictTiddlersToAdd.push(conflictTid);
										conflictedTitlesInPass.add(originalTitle);
									}
									this.revokeTempBlob(baseDecrypted);
									this.revokeTempBlob(localDecrypted);
								}
							}
						}
					} else {
						idbWrites.push(remotetid);
						if (remotetid.deleted) {
							titleHashesToDelete.add(thash);
						} else {
							toDecrypt.push(remotetid);
						}
					}
				} else {
					// Normal non-conflicting change from server
					idbWrites.push(remotetid);
					if (remotetid.deleted) {
						titleHashesToDelete.add(thash);
					} else {
						toDecrypt.push(remotetid);
					}
				}

				if (remotetid.mtime > newestChg) {
					newestChg = remotetid.mtime;
				}
			}

			// Batch commit canonical updates to IndexedDB in chunked readwrite transactions.
			// Use read-modify-write to avoid overwriting local edits made during the fetch.
			const skippedByNewerLocalEdit = new Set();
			if (idbWrites.length > 0) {
				await this.writeIdbInChunks(idbWrites, (store, tid) => {
					const isAutoMerged = Boolean(tid._isAutoMerged);
					const serverCanonicalMtime = isAutoMerged ? tid.baseMtime : tid.mtime;
					const getReq = store.get(tid.thash);
					getReq.onsuccess = () => {
						const current = getReq.result;
						const nextState = {};
						if (current?.serverSyncState && typeof current.serverSyncState === 'object') {
							for (const [sk, sv] of Object.entries(current.serverSyncState)) {
								nextState[sk] = {
									baseMtime: sv?.baseMtime ?? null,
									syncedLocalMtime: null,
								};
							}
						}
						// If a local edit happened during the fetch, its mtime will be newer
						// than what we snapshotted. Don't overwrite content - it'll sync next cycle,
						// but MUST advance baseMtime to the server's canonical mtime so the next
						// sync doesn't repeatedly fail OCC with a stale baseMtime (snowball loop).
						if (current && current.mtime instanceof Date) {
							const snapshotEntry = localChangesByHash.get(
								[...localChangesByHash.keys()].find((k) => arrayEq(localChangesByHash.get(k).thash, tid.thash)),
							);
							if (snapshotEntry && current.mtime.getTime() > snapshotEntry.mtime.getTime()) {
								nextState[serverKey] = { baseMtime: serverCanonicalMtime, syncedLocalMtime: null };
								current.serverSyncState = nextState;
								current.baseMtime = serverCanonicalMtime;
								if (!isAutoMerged && !tid.deleted && tid.iv && tid.ct) {
									current.baseEnc = {
										iv: tid.iv,
										ct: tid.ct,
										...(tid.sbiv && tid.sbct ? { sbiv: tid.sbiv, sbct: tid.sbct } : {}),
									};
								} else {
									delete current.baseEnc;
								}
								if (current.mtime.getTime() <= serverCanonicalMtime.getTime()) {
									current.mtime = new Date(serverCanonicalMtime.getTime() + 1);
								}
								store.put(current);
								skippedByNewerLocalEdit.add(tid);
								return;
							}
						}
						nextState[serverKey] = {
							baseMtime: serverCanonicalMtime,
							syncedLocalMtime: isAutoMerged ? null : (tid.mtime instanceof Date ? tid.mtime.getTime() : null),
						};
						const recordToStore = isAutoMerged ? { ...tid } : tid;
						if (isAutoMerged) {
							delete recordToStore._isAutoMerged;
						}
						delete recordToStore.baseEnc;
						recordToStore.serverSyncState = nextState;
						store.put(recordToStore);
					};
				});
			}

			if (respJson.tombstoneReset) {
				const serverChangedSet = new Set(serverChanges.map((c) => c.thash));
				const allLocal = await adb(this.db.transaction('tiddlers').objectStore('tiddlers').getAll());
				const resetTombstones = [];
				for (const localTid of allLocal) {
					if (localTid.deleted || (this.storyListHash && arrayEq(localTid.thash, this.storyListHash))) continue;
					const b64hash = await b64enc(localTid.thash);
					if (serverChangedSet.has(b64hash) || localChangesByHash.has(b64hash)) continue;
					if (this.isTiddlerDirtyForServer(localTid, serverKey)) continue;
					resetTombstones.push({ localTid, b64hash });
				}
				if (resetTombstones.length > 0) {
					await this.writeIdbInChunks(resetTombstones, (store, { localTid, b64hash }) => {
						const nowDate = new Date(
							Math.max(Date.now(), (localTid.mtime instanceof Date ? localTid.mtime.getTime() : 0) + 1),
						);
						const nextState = localTid.serverSyncState ? { ...localTid.serverSyncState } : {};
						nextState[serverKey] = { baseMtime: nowDate, syncedLocalMtime: nowDate.getTime() };
						store.put({
							thash: localTid.thash,
							iv: undefined,
							ct: undefined,
							sbiv: undefined,
							sbct: undefined,
							mtime: nowDate,
							deleted: true,
							baseMtime: nowDate,
							serverSyncState: nextState,
						});
						titleHashesToDelete.add(b64hash);
					});
				}
			}

			// Update baseMtime for successfully synced local changes that did not conflict.
			// Read-modify-write: only touch baseMtime, baseEnc, and per-server sync state, keeping local mtime monotonic.
			const nonConflictedLocalHashes = [];
			for (const [b64hash, tid] of localChangesByHash) {
				if (!conflictSet.has(b64hash) && !autoMergedHashes.has(b64hash)) {
					const newBaseMtime = successMap.get(b64hash) || tid.mtime;
					if (newBaseMtime > newestChg) newestChg = newBaseMtime;
					nonConflictedLocalHashes.push({ thash: tid.thash, newBaseMtime, oldMtime: tid.mtime, syncedTid: tid });
				}
			}
			if (nonConflictedLocalHashes.length > 0) {
				await this.writeIdbInChunks(nonConflictedLocalHashes, (store, { thash, newBaseMtime, oldMtime, syncedTid }) => {
					const getReq = store.get(thash);
					getReq.onsuccess = () => {
						const current = getReq.result;
						if (current) {
							const nextState = current.serverSyncState ? structuredClone(current.serverSyncState) : {};
							const oldMs = oldMtime instanceof Date ? oldMtime.getTime() : new Date(oldMtime).getTime();
							const curMs = current.mtime instanceof Date ? current.mtime.getTime() : 0;
							const unchangedDuringFetch = curMs === oldMs;
							nextState[serverKey] = {
								baseMtime: newBaseMtime,
								syncedLocalMtime: unchangedDuringFetch ? curMs : null,
							};
							current.serverSyncState = nextState;
							current.baseMtime = newBaseMtime;
							if (unchangedDuringFetch) {
								delete current.baseEnc;
							} else if (syncedTid && !syncedTid.deleted && syncedTid.iv && syncedTid.ct) {
								current.baseEnc = {
									iv: syncedTid.iv,
									ct: syncedTid.ct,
									...(syncedTid.sbiv && syncedTid.sbct ? { sbiv: syncedTid.sbiv, sbct: syncedTid.sbct } : {}),
								};
							} else {
								delete current.baseEnc;
							}
							store.put(current);
						}
					};
				});
			}

			if (autoMergedInPass) {
				if (this.isSyncing) {
					this.wantResync = true;
				} else {
					this.backgroundSync();
				}
			}

			// Add conflict copies to wiki runtime (which triggers syncer save and server replication)
			for (const conflictTid of conflictTiddlersToAdd) {
				this.wiki.addTiddler(conflictTid);
			}
			if (conflictTiddlersToAdd.length > 0) {
				this.updateConflictCount(true);
				this.wiki.deleteTiddler('$:/temp/HideConflictBanner');
				this.logger.log(`Sync conflict detected: ${conflictTiddlersToAdd.length} conflict copies preserved.`);
			}
			const syncedModifiedTitles = [];
			const syncedDeletedTitles = [];
			if (titleHashesToDelete.size > 0) {
				const unresolved = new Set();
				for (const h of titleHashesToDelete) {
					const cachedTitle = this.hashB64ToTitle.get(h);
					if (cachedTitle) {
						this.deletedQueue.add(cachedTitle);
						syncedDeletedTitles.push(cachedTitle);
					} else {
						unresolved.add(h);
					}
				}
				if (unresolved.size > 0) {
					for (const title of $tw.wiki.allTitles()) {
						const thashBuf = await this.titlehash(title);
						const h = await b64enc(thashBuf);
						if (unresolved.has(h)) {
							this.registerTitleHash(title, thashBuf, h);
							this.deletedQueue.add(title);
							syncedDeletedTitles.push(title);
						}
					}
				}
			}
			const eligibleToDecrypt = toDecrypt.filter((x) => !skippedByNewerLocalEdit.has(x));
			const decryptedResults = await processInChunks(
				eligibleToDecrypt,
				async (x) => {
					const tid = await this.parseEncryptedTiddler(x);
					const title = tid?.title;
					if (!title || isDraftTiddler(tid)) return null;
					const b64thash = await b64enc(x.thash);
					this.registerTitleHash(title, x.thash, b64thash);
					if (title === '$:/StoryList') return null;
					let resolvedTid = tid;
					if (x.sbiv && x.sbct) {
						this.blobCache.delete(b64thash);
						if (this.shouldLazyLoadRecord(tid, x)) {
							const estBytes = this.estimateRecordBodyBytes(tid, x);
							this.binaryByteSizes.set(title, estBytes);
							resolvedTid = { ...tid, _is_skinny: '', _blob_size: String(estBytes) };
						} else {
							resolvedTid = (await this.decryptRawTiddler(x, { registerForTitle: true })) || tid;
						}
					}
					return { x, title, resolvedTid };
				},
				{ chunkSize: 32, concurrency: 8, yieldToEventLoop: true },
			);
			for (const entry of decryptedResults) {
				if (!entry) continue;
				const { x, title, resolvedTid } = entry;
				const draftTitle = this.wiki.findDraft?.(title) || `Draft of '${title}'`;
				if (this.wiki.tiddlerExists(draftTitle) && !conflictedTitlesInPass.has(title)) {
					this.checkDraftCollision(title, resolvedTid, x.mtime);
				}
				if (
					!isSkinnyFields(resolvedTid) && typeof resolvedTid._canonical_uri === 'string' &&
					resolvedTid._canonical_uri.startsWith('blob:')
				) {
					this.bindBlobTitle(title, resolvedTid._canonical_uri);
				} else if (!isSkinnyFields(resolvedTid)) {
					this.releaseBlobForTitle(title);
				} else {
					this.releaseBlobForTitle(title);
					if ($tw.syncer?.titlesHaveBeenLazyLoaded) {
						delete $tw.syncer.titlesHaveBeenLazyLoaded[title];
					}
				}
				$tw.syncer.storeTiddler(resolvedTid);
				syncedModifiedTitles.push(title);
			}
			if (syncedModifiedTitles.length > 0 || syncedDeletedTitles.length > 0) {
				if (
					!this.broadcastTabEvent({
						type: 'tiddlers-updated',
						titles: syncedModifiedTitles,
						deletedTitles: syncedDeletedTitles,
					})
				) {
					for (const title of syncedDeletedTitles) {
						this.changesChannel.postMessage({ title, del: true });
					}
					for (const title of syncedModifiedTitles) {
						this.changesChannel.postMessage({ title });
					}
				}
			}
			if (appEtag && navigator.serviceWorker.controller) {
				const stripWeak = (x) => x && (x.startsWith('W/') ? x.slice(2) : x);
				const cache = await caches.open(this.getScopedCacheName());
				for (const req of await cache.keys()) {
					if (!isCurrentUrl(req.url)) continue;
					const resp = await cache.match(req);
					const cachedEtag = stripWeak(resp?.headers?.get('etag'));
					if (!cachedEtag || cachedEtag === stripWeak(appEtag)) continue;
					navigator.serviceWorker.controller.postMessage({ op: 'update', url: req.url });
				}
			}
			if (pendingPatches && Array.isArray(pendingPatches) && pendingPatches.length > 0) {
				await this.applyPendingWatcherPatches(pendingPatches);
			}
			this.logger.log('sync done', url);
			if (serverTimeHdr) {
				const sDate = new Date(serverTimeHdr);
				if (Number.isFinite(sDate.getTime()) && sDate > newestChg) {
					newestChg = sDate;
				}
			}
			if (lastSync > newestChg) {
				newestChg = lastSync;
			}
			return newestChg;
		}

		/**
		 * Synchronize with all configured sync servers sequentially while holding the wiki lock.
		 * @param {boolean} all
		 * @param {{ keepalive?: boolean }} [options]
		 * @returns {Promise<void>}
		 */
		async _syncManyUnlocked(all, options = {}) {
			let hadSuccess = false;
			let lastError = '';
			try {
				const servers = [];
				await new Promise((resolve) =>
					this.db.transaction('syncservers').objectStore('syncservers').openCursor().onsuccess = (evt) => {
						const cursor = evt.target.result;
						if (!cursor) {
							return resolve();
						}
						servers.push([cursor.key, cursor.value]);
						cursor.continue();
					}
				);
				for (const [key, server] of servers) {
					try {
						const wasFirstSync = !server.lastSync || new Date(server.lastSync).getTime() === 0;
						server.lastSync = await this._syncOneUnlocked(server, all, options);
						await adb(this.db.transaction('syncservers', 'readwrite').objectStore('syncservers').put(server, key));
						if (wasFirstSync && this.sseClient && !this.monitorUsingHalftoken && this.isRealtimeLeader) {
							this.sseClient.disconnect();
							this.sseClient = null;
							this._startRealtimeMonitor();
						}
						hadSuccess = true;
					} catch (e) {
						if (e.name === 'AbortError') {
							lastError = 'Sync cancelled or timed out';
						} else if (e.name === 'FetchError') {
							lastError = `Could not reach sync server "${server.url}"`;
							if (!this.hadFetchError) {
								this.logger.alert(
									`Could not sync with server "${server.url}"! You might be offline (or the server is).`,
								);
								console.error(e);
								this.hadFetchError = true;
							}
						} else {
							lastError = e?.message || String(e);
							this.logger.alert(`Could not sync with server "${server.url}"!`, e);
							console.error(e);
						}
					}
				}
				if (!lastError && hadSuccess) {
					this.hadFetchError = false;
				}
				$tw.syncer.syncFromServer(); // "server" being our local DB that we just updated, actually
				await this.reflectSyncServers();
				await this.updateTrashCount();
				await this.reflectStorageInfo();
				if (this.afterSyncOnceHook && hadSuccess) {
					this.afterSyncOnceHook();
					delete this.afterSyncOnceHook;
				}
				if (Array.isArray(this.deferredPushClicks) && this.deferredPushClicks.length > 0) {
					await this.firstChange();
				}
				await this.drainPendingPushClicks(true);
				this.scheduleNotificationRuleSync();
				this.scheduleWatcherSync();
			} finally {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncing', text: 'no' });
				$tw.utils.removeClass(document.body, 'tiddlypwa-syncing');
				this.isSyncing = false;
				await this.refreshUnsyncedCount({ syncing: false, error: lastError });
				if (this.wantResync) {
					this.wantResync = false;
					this.backgroundSync();
				}
			}
		}

		/**
		 * Trigger a full or incremental sync across all configured sync servers.
		 * @param {boolean} [all]
		 * @param {{ keepalive?: boolean }} [options]
		 * @returns {Promise<void>|undefined}
		 */
		sync(all, options = {}) {
			if (this.isSyncing) {
				this.wantResync = true;
				return;
			}
			this.isSyncing = true;
			$tw.utils.addClass(document.body, 'tiddlypwa-syncing');
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncing', text: 'yes' });
			this.updateSyncUiStatus({ syncing: true });
			const coord = this.ensureTabCoordinator();
			if (coord && typeof coord.withSyncLock === 'function') {
				return coord.withSyncLock(() => this._syncManyUnlocked(all, options));
			}
			return navigator.locks.request(`tiddlypwa:${location.pathname}`, (_lck) => this._syncManyUnlocked(all, options));
		}

		backgroundSync() {
			if (!navigator.onLine || !this.isReady()) return;
			// debounced to handle multiple saves in quick succession
			clearTimeout(this.syncTimer);
			this.syncTimer = setTimeout(() => {
				this.syncTimer = null;
				this.sync(false);
			}, 1000);
		}
	}

	exports.adaptorClass = PWAStorage;
})();
