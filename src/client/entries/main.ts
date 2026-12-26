/**
 * Thin TiddlyWiki 5 `syncadaptor` entrypoint (`src/client/entries/main.ts`).
 * Bundled by `scripts/build_client.ts` into `output/plugins/tiddlypwa/main.js`.
 * Composes all strict TypeScript domain modules under `src/client/` while isolating
 * TW5 core patches behind `src/client/tw5/tw5-bridge.ts`.
 */

import * as blobManager from '../blobs/blob-manager.ts';
import * as conflictManager from '../conflicts/conflict-manager.ts';
import { afterUnlock, runGetStatus } from '../crypto/bootstrap-flow.ts';
import * as sessionMod from '../crypto/session.ts';
import * as pluginLifecycle from '../plugins/plugin-lifecycle.ts';
import * as devicesSharing from '../pwa/devices-sharing.ts';
import * as pairingClient from '../pwa/pairing-client.ts';
import * as pushWatcher from '../pwa/push-watcher-client.ts';
import { BlobLruCache, DEFAULT_BLOB_CACHE_MAX_BYTES } from '../shared/blob_cache.ts';
import type { KeyEnvelopeV2, PrfKeySlot } from '../shared/crypto_envelope.ts';
import { b64encSync } from '../shared/encoding.ts';
import * as pluginManager from '../shared/plugin_manager.ts';
import {
	type BiometricSessionRecord,
	type BlobCacheEntry,
	type BlobRegistryEntry,
	type BootstrapModalLike,
	type ConflictMeta,
	type DeviceIdentity,
	getTw,
	isSkinnyFields,
	type MergeEngineLike,
	PROTECTED_APP_PLUGIN_TITLES,
	type PwaStorageHost,
	setTw,
	toBufferSource,
	type Tw5Runtime,
	type Tw5RuntimeWiki,
	utfenc,
	type VaultLockControllerLike,
	type WakeLockControllerLike,
} from '../shared/runtime.ts';
import { getScopePathname, type IdbStore, type PrimarySyncServerRecord } from '../storage/idb-store.ts';
import * as tiddlerStore from '../storage/tiddler-store.ts';
import * as syncOrchestrator from '../sync/sync-orchestrator.ts';
import type { BroadcastEvent, SseClient, TabCoordinator } from '../sync/tab-coord.ts';
import {
	installServiceWorkerMessageBridge,
	installTw5CorePatches,
	suppressSyncerBeforeUnload,
	type Tw5Tiddler,
} from '../tw5/tw5-bridge.ts';

declare const $tw: Tw5Runtime | undefined;
declare function require(id: string): Record<string, unknown>;
declare const exports: { adaptorClass?: unknown };

function safeRequire<T>(id: string): T | null {
	try {
		return require(id) as unknown as T;
	} catch (_e) {
		return null;
	}
}

function initMainModule(twRuntime: Tw5Runtime | undefined): void {
	if (!twRuntime || !twRuntime.browser) return;
	setTw(twRuntime);
	const $tw = twRuntime;

	installServiceWorkerMessageBridge($tw);
	installTw5CorePatches($tw, {
		requireFn: (id: string) => require(id),
		pluginManager,
	});

	if (
		typeof ReadableStream === 'function' &&
		!(ReadableStream.prototype as unknown as Record<symbol, unknown>)[Symbol.asyncIterator]
	) {
		(ReadableStream.prototype as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* (
			this: ReadableStream<Uint8Array>,
		) {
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

	const bootstrapMod = require('$:/plugins/mblackman/tiddlypwa/bootstrap.js') as {
		BootstrapModal: new () => BootstrapModalLike;
	};
	const defaultMergeEngine = safeRequire<MergeEngineLike>('$:/plugins/mblackman/tiddlypwa/merge_engine.js');
	const vaultLockMod = safeRequire<{
		VaultLockController?: new (opts: Record<string, unknown>) => VaultLockControllerLike;
		parseAutoLockConfig?: (raw: Record<string, unknown>) => Record<string, unknown>;
	}>('$:/plugins/mblackman/tiddlypwa/vault_lock.js');
	const wakeLockMod = safeRequire<
		syncOrchestrator.WakeLockModLike & {
			createWakeLockController?: (opts: { wiki: Tw5RuntimeWiki }) => WakeLockControllerLike;
		}
	>('$:/plugins/mblackman/tiddlypwa/wake_lock.js');
	const badgeMod = safeRequire<
		syncOrchestrator.BadgeModLike & { isAppBadgeSupported?: () => boolean }
	>('$:/plugins/mblackman/tiddlypwa/badge.js');
	const shareLinkMod = safeRequire<devicesSharing.ShareLinkModLike>('$:/plugins/mblackman/tiddlypwa/share_link.js');
	const injectedTabCoordMod = safeRequire<{
		TabCoordinator?: typeof TabCoordinator;
		SseClient?: typeof SseClient;
	}>('$:/plugins/mblackman/tiddlypwa/tab_coord.js');

	const getArgonWorker = () =>
		(require('$:/plugins/mblackman/tiddlypwa/argon2ian.js') as {
			ArgonWorker: {
				new (): {
					ready: Promise<unknown>;
					hash: (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) => Promise<Uint8Array<ArrayBuffer>>;
					terminate: () => void;
				};
				hashOnce: (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) => Promise<Uint8Array<ArrayBuffer>>;
				disposePrewarmed?: () => void;
			};
		}).ArgonWorker;

	class PWAStorage implements PwaStorageHost {
		supportsLazyLoading = true;
		modal?: BootstrapModalLike = new bootstrapMod.BootstrapModal();
		bootReleased = false;
		private _resolveBootGate: () => void = () => {};
		bootGate: Promise<void> = new Promise<void>((resolve) => {
			this._resolveBootGate = resolve;
		});

		wiki: Tw5RuntimeWiki;
		db: IDBDatabase | null | undefined = undefined;
		store: IdbStore | null = null;
		ready = false;
		isSyncing = false;
		wantResync = false;
		hadFetchError = false;
		wrappedSaverHandler = false;
		logger: { log: (...args: unknown[]) => void; alert: (...args: unknown[]) => void };

		salt?: Uint8Array<ArrayBuffer>;
		basebits?: Uint8Array<ArrayBuffer>;
		enckeys?: CryptoKey[];
		mackey?: CryptoKey;
		pushKey?: CryptoKey | null;
		deviceMetaKey?: CryptoKey | null;
		shareMetaKey?: CryptoKey | null;
		watcherSignKey?: CryptoKey | null;
		watcherPubKeyB64?: string | null;
		keyEnvelope?: KeyEnvelopeV2 | null;
		keyEnvelopeVersion?: number;
		biometricSession?: BiometricSessionRecord | null;
		pendingBiometricStep2?: Record<string, unknown> | null = null;
		_pendingPairingTicket?: string | null;
		_lastPairingTicket?: string | null;
		_lastPairingTicketExpiresAt?: number;
		syncAbort?: AbortController;

		tiddlersInFile: Set<string>;
		initialBundledPluginTitles: Set<string>;
		_pendingIdbWrites: Set<Promise<unknown>> = new Set();
		modifiedQueue: Set<string> = new Set();
		deletedQueue: Set<string> = new Set();
		ackedPatchIds: Set<string> = new Set();
		appliedPatchIds: Set<string> = new Set();
		blobRegistry: Map<string, BlobRegistryEntry> = new Map();
		titleBlobUrls: Map<string, string> = new Map();
		savedBlobSha: Map<string, string> = new Map();
		blobCache: BlobLruCache<BlobCacheEntry> = new BlobLruCache({
			maxBytes: DEFAULT_BLOB_CACHE_MAX_BYTES,
			onEvict: (_key, entry, byteSize) => this._handleBlobCacheEvict(entry, byteSize),
		});
		binaryByteSizes: Map<string, number> = new Map();
		titleToHashB64: Map<string, string> = new Map();
		hashB64ToTitle: Map<string, string> = new Map();
		titleToHashBuf: Map<string, ArrayBuffer> = new Map();
		syncedRuleSchedules: Map<string, string> = new Map();
		ruleSchedulesLoaded = false;
		syncedWatchers: Map<string, string> = new Map();
		watchersLoaded = false;
		_registeredDeviceServers: Set<string> = new Set();
		_deviceRegisterPromises?: Map<string, Promise<void>>;
		_localDeviceIdentity?: DeviceIdentity;
		_drainingCaptures?: Promise<{ drainedCount: number; createdTitles: string[]; failedIds: string[] }> | null;
		swRegistration?: ServiceWorkerRegistration | null;
		pushEndpoint?: string | null;
		syncedPushSubOnce?: boolean;
		deviceRevoked?: boolean;
		storyListHash?: ArrayBuffer;
		browserToken?: string;
		deferredPushClicks?: Array<Record<string, unknown>>;

		lastSyncError = '';
		lastServerCount = 0;
		lastUnsyncedCount = 0;
		unreadPushCount = 0;
		startedMonitor?: boolean;
		monitorUsingHalftoken?: boolean;
		isRealtimeLeader = false;
		realtimeState = '';
		_isLockingVault = false;
		private _isReloading = false;
		storageInfoTimer: ReturnType<typeof setTimeout> | null = null;
		syncTimer: ReturnType<typeof setTimeout> | null = null;
		unsyncedRefreshTimer: ReturnType<typeof setTimeout> | null = null;
		broadcastBatchTimer: ReturnType<typeof setTimeout> | null = null;
		_pendingBroadcastTitles: Set<string> = new Set();
		_pendingBroadcastDeleted: Set<string> = new Set();
		_syncDeferStartMs = 0;
		_learnedPushMaxDecodedBytes: Map<string, number> = new Map();
		wakeTimer?: ReturnType<typeof setTimeout>;
		visibilityTimer?: ReturnType<typeof setTimeout>;
		tabChangesReflTimer?: ReturnType<typeof setTimeout>;
		ruleSyncTimer?: ReturnType<typeof setTimeout>;
		watcherSyncTimer?: ReturnType<typeof setTimeout>;
		realtimePullTimer: ReturnType<typeof setTimeout> | null = null;

		mergeEngine: MergeEngineLike | null;
		tabCoord: TabCoordinator | null = null;
		tabCoordUnsub: (() => void) | null = null;
		tabCoordClientId = '';
		sseClient: SseClient | null = null;
		vaultLock: VaultLockControllerLike | null = null;
		wakeLock: WakeLockControllerLike | null = null;
		afterSyncOnceHook?: () => void;

		releaseBoot(): void {
			if (this.bootReleased) return;
			this.bootReleased = true;
			this._resolveBootGate();
		}

		constructor(options: { wiki: Tw5RuntimeWiki; mergeEngine?: MergeEngineLike }) {
			this.wiki = options.wiki;
			this.mergeEngine = options.mergeEngine || defaultMergeEngine;
			this.tiddlersInFile = new Set(this.wiki.getTiddlers({ includeSystem: true }));
			const prebootLoadedRaw = (globalThis as unknown as { __TIDDLYPWA_PREBOOT_LOADED_TITLES__?: string[] })
				.__TIDDLYPWA_PREBOOT_LOADED_TITLES__;
			const prebootLoadedAtInit = new Set(Array.isArray(prebootLoadedRaw) ? prebootLoadedRaw : []);
			this.initialBundledPluginTitles = new Set();
			for (const fileTitle of this.tiddlersInFile) {
				if (PROTECTED_APP_PLUGIN_TITLES.has(fileTitle) || prebootLoadedAtInit.has(fileTitle)) continue;
				const ft = this.wiki.getTiddler(fileTitle);
				if (
					ft?.fields &&
					((ft.fields.type === 'application/json' &&
						ft.fields['plugin-type'] &&
						ft.fields['plugin-type'] !== 'import' &&
						ft.fields['plugin-type'] !== 'info') ||
						(ft.fields.type === 'application/javascript' &&
							fileTitle.startsWith('$:/') &&
							((ft.fields['module-type'] && ft.fields['module-type'] !== 'pwa-watcher') ||
								ft.fields.library === 'yes')))
				) {
					this.initialBundledPluginTitles.add(fileTitle);
				}
			}
			this.logger = new $tw.utils.Logger('tiddlypwa-storage');
			this.wakeLock = wakeLockMod?.createWakeLockController
				? wakeLockMod.createWakeLockController({ wiki: this.wiki })
				: null;
			this.wiki.addTiddler({
				title: '$:/status/TiddlyPWABadgeSupported',
				text: badgeMod?.isAppBadgeSupported?.() ? 'yes' : 'no',
			});
			this.ensureTabCoordinator();
			this._registerWikiChangeListeners();
			this._registerLifecycleListeners();
			this._registerWidgetEventListeners();
		}

		private _registerWikiChangeListeners(): void {
			this.wiki.addEventListener('change', (changes) => {
				if (changes['$:/temp/TiddlyPWAPairIncludeKey']) this.updatePairUrl({ mintTicket: true });
				const currentPalette = this.wiki.getTiddlerText('$:/palette', '').trim();
				const hasThemeChange = Boolean(
					changes['$:/palette'] ||
						changes['$:/theme'] ||
						(currentPalette && changes[currentPalette]) ||
						Object.keys(changes).some((title) => {
							const tags = this.wiki.getTiddler(title)?.fields?.tags;
							return Array.isArray(tags) && tags.includes('$:/tags/Stylesheet');
						}),
				);
				if (
					changes['$:/SiteTitle'] ||
					changes['$:/SiteSubtitle'] ||
					hasThemeChange ||
					changes['$:/status/TiddlyPWABiometricConfigured'] ||
					changes['$:/config/TiddlyPWA/Capture/AllowLockedCapture']
				) {
					this.reflectSplashCache();
					if (hasThemeChange && typeof globalThis.requestAnimationFrame === 'function') {
						globalThis.requestAnimationFrame(() => this.reflectSplashCache());
					}
				}
				if (changes['$:/state/TiddlyPWA/WakeLockPinned']) this.syncWakeLockPin();
				if (
					changes['$:/config/TiddlyPWA/BadgeEnabled'] ||
					changes['$:/config/TiddlyPWA/BadgeIncludeUnsynced'] ||
					changes['$:/config/TiddlyPWA/BadgeSources']
				) {
					this.syncAppBadge();
				}
				if (changes['$:/config/TiddlyPWA/RealtimeSync']) {
					if (!this.isRealtimeSyncEnabled()) this.stopRealtimeMonitor('disabled');
					else if (this.db) this.startRealtimeMonitor();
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
		}

		private _handleBlobCacheEvict(entry: BlobCacheEntry, byteSize: number): void {
			if (!entry) return;
			const title = typeof entry.title === 'string' ? entry.title : '';
			if (!title) {
				if (entry.blobUrl) this.revokeBlobUrlIfUnreferenced(entry.blobUrl);
				return;
			}
			let isOpenInStory = false;
			if (this.wiki) {
				const storyTid = this.wiki.getTiddler('$:/StoryList');
				const storyList = storyTid?.fields?.list;
				if (Array.isArray(storyList)) {
					isOpenInStory = storyList.includes(title);
				} else if (typeof storyList === 'string' && storyList.trim()) {
					isOpenInStory = $tw.utils.parseStringArray(storyList).includes(title);
				}
			}
			const hasDraft = Boolean(
				this.wiki &&
					(this.wiki.findDraft?.(title) || this.wiki.tiddlerExists(`Draft of '${title}'`)),
			);
			const activeUrl = this.titleBlobUrls.get(title);
			if (activeUrl && entry.blobUrl && activeUrl !== entry.blobUrl) {
				this.revokeBlobUrlIfUnreferenced(entry.blobUrl);
				return;
			}
			if (isOpenInStory || hasDraft) {
				return;
			}
			const tid = this.wiki?.getTiddler(title);
			const isBackedByStorage = Boolean(
				this.titleToHashBuf.has(title) || this.titleToHashB64.has(title),
			);
			if (tid && tid.fields && !isSkinnyFields(tid.fields) && isBackedByStorage) {
				const effectiveSize = entry.rawBytes?.byteLength || byteSize || this.binaryByteSizes.get(title) || 0;
				const skinnyFields: Record<string, unknown> = { ...tid.fields };
				delete skinnyFields.text;
				delete skinnyFields._canonical_uri;
				skinnyFields._is_skinny = '';
				skinnyFields._blob_size = String(effectiveSize);
				if (typeof skinnyFields.type === 'string' && skinnyFields.type.toLowerCase().startsWith('image/')) {
					skinnyFields._canonical_uri = blobManager.SKINNY_IMAGE_PLACEHOLDER_URI;
				}
				this.binaryByteSizes.set(title, effectiveSize);
				this.releaseBlobForTitle(title);
				if ($tw.syncer?.titlesHaveBeenLazyLoaded) {
					delete $tw.syncer.titlesHaveBeenLazyLoaded[title];
				}
				if ($tw.syncer?.storeTiddler) {
					$tw.syncer.storeTiddler(skinnyFields);
				} else {
					this.wiki.addTiddler(new $tw.Tiddler(skinnyFields));
				}
			} else if (!tid) {
				this.releaseBlobForTitle(title);
			}
			if (entry.blobUrl) {
				this.revokeBlobUrlIfUnreferenced(entry.blobUrl);
			}
		}

		private _reconcileOnlineStatus(triggerSyncOnRecovery = false): void {
			const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
			const expected = isOnline ? 'yes' : 'no';
			const prev = this.wiki.getTiddlerText('$:/status/TiddlyPWAOnline', '');
			const syncState = this.wiki.getTiddlerText('$:/status/TiddlyPWASyncState', '');
			if (prev !== expected) {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAOnline', text: expected });
			}
			if (prev !== expected || (isOnline && syncState === 'offline')) {
				this.updateSyncUiStatus();
			}
			if (triggerSyncOnRecovery && isOnline && (prev === 'no' || syncState === 'offline') && this.db) {
				this.backgroundSync();
				if (this.isRealtimeSyncEnabled() && !this.startedMonitor) {
					this.startRealtimeMonitor();
				}
			}
		}

		private _registerLifecycleListeners(): void {
			globalThis.addEventListener('offline', () => {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAOnline', text: 'no' });
				this.updateSyncUiStatus();
			});
			globalThis.addEventListener('online', () => {
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWAOnline', text: 'yes' });
				this.updateSyncUiStatus();
				if (this.db) {
					clearTimeout(this.wakeTimer);
					this.wakeTimer = setTimeout(() => {
						this.backgroundSync();
						this.startRealtimeMonitor();
					}, 1500);
				}
			});
			const flushPendingSync = () => {
				this.markPreserveDraftsIfOpen();
				if (!this.isReady() || this._isReloading) return;
				try {
					const syncer = $tw.syncer as
						| {
							processTaskQueue?: () => void;
							tiddlerInfo?: Record<string, { timestampLastSaved?: number }>;
							throttleInterval?: number;
						}
						| undefined;
					if (syncer && typeof syncer.processTaskQueue === 'function') {
						if (syncer.tiddlerInfo && typeof syncer.tiddlerInfo === 'object') {
							for (const info of Object.values(syncer.tiddlerInfo)) {
								if (info && typeof info === 'object' && 'timestampLastSaved' in info) {
									info.timestampLastSaved = 0;
								}
							}
						}
						const origThrottle = syncer.throttleInterval;
						if (typeof origThrottle === 'number') syncer.throttleInterval = 0;
						try {
							syncer.processTaskQueue();
						} finally {
							if (typeof origThrottle === 'number') syncer.throttleInterval = origThrottle;
						}
					}
				} catch (_e) {
					// ignore syncer flush error during teardown
				}
				if (!navigator.onLine) return;
				clearTimeout(this.ruleSyncTimer);
				this.syncNotificationRules().catch(() => {});
				const syncerBusy = Boolean(
					$tw.syncer &&
						(($tw.syncer.numTasksInProgress || 0) > 0 || $tw.syncer.isDirty?.()),
				);
				if (this.syncTimer || syncerBusy) {
					if (this.syncTimer) clearTimeout(this.syncTimer);
					this.syncTimer = null;
					this.sync(false, { keepalive: true })?.catch(() => {});
				}
			};
			document.addEventListener('visibilitychange', () => {
				if (document.visibilityState === 'visible') {
					this._reconcileOnlineStatus(false);
					if (this.isReady()) this.syncAppBadge({ clearUnreadPush: true });
					clearTimeout(this.visibilityTimer);
					this.visibilityTimer = setTimeout(() => {
						this._reconcileOnlineStatus(false);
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
				this._reconcileOnlineStatus(true);
				if (this.isReady()) this.syncAppBadge({ clearUnreadPush: true });
			});
			const cleanupOnUnload = () => {
				if (this.isReady()) this.reflectSplashCache();
				this.cancelPendingPluginSnapshot();
				this.flushTabBroadcasts();
				flushPendingSync();
				if (this.realtimePullTimer) clearTimeout(this.realtimePullTimer);
				this.realtimePullTimer = null;
				this.startedMonitor = false;
				this.isRealtimeLeader = false;
				this.sseClient?.disconnect();
				this.sseClient = null;
				this.tabCoordUnsub?.();
				this.tabCoordUnsub = null;
				this.tabCoord?.close();
				this.tabCoord = null;
				this.vaultLock?.stop();
				this.vaultLock = null;
				this.wakeLock?.destroy().catch(() => {});
				this.wakeLock = null;
			};
			globalThis.addEventListener('pagehide', cleanupOnUnload);
		}

		private _registerWidgetEventListeners(): void {
			const on = (event: string, fn: (evt: Record<string, unknown>) => unknown) => {
				$tw.rootWidget.addEventListener(event, fn);
			};
			on('tiddlypwa-remember', () => {
				this.persistTrustedDeviceSession({ silent: false }).catch((e) => console.error('Failed to trust device:', e));
			});
			on('tiddlypwa-forget', () => {
				this.clearSessionRecord().catch(() => {});
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'no' });
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWATrustedDevice', text: 'no' });
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'no' });
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: 'no' });
				this.biometricSession = null;
				this.initVaultLock();
				this.broadcastTabEvent({ type: 'session-updated', remembered: false, biometric: false });
				this.broadcastTabEvent({ type: 'vault-locked' });
			});
			on('tiddlypwa-lock-now', () => this.lockVault({ reason: 'manual' }));
			on(
				'tiddlypwa-empty-trash',
				() => this.purgeTrashItems().catch((e) => console.error('Failed to empty trash:', e)),
			);
			on('tiddlypwa-enable-biometrics', () => this.handleEnableBiometrics());
			on('tiddlypwa-confirm-biometrics-step2', () => this.handleConfirmBiometricsStep2());
			on('tiddlypwa-disable-biometrics', () => this.handleDisableBiometrics());
			on('tiddlypwa-remove-prf-slot', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				return this.handleRemovePrfSlot(po?.slotId || String(evt?.param || ''));
			});
			on('tiddlypwa-rotate-passphrase', () => this.handleRotatePassphrase());
			on('tiddlypwa-generate-recovery-key', () => this.handleGenerateRecoveryKey());
			on('tiddlypwa-dismiss-recovery-key', () => {
				this.wiki.deleteTiddler('$:/temp/TiddlyPWARecoveryKeyDisplay');
				this.wiki.addTiddler({ title: '$:/status/TiddlyPWACryptoNotice', text: 'Recovery key dismissed from screen.' });
			});
			on('tiddlypwa-refresh-pair-url', () => this.updatePairUrl({ mintTicket: true }));
			on('tiddlypwa-enable-persistence', () => navigator.storage.persist().then(() => this.reflectStorageInfo()));
			on('tiddlypwa-purge-blob-cache', () => {
				this.purgeBlobCache();
				this.reflectStorageInfo(true);
			});
			on('tiddlypwa-refresh-storage-stats', () => this.reflectStorageInfo(true));
			on('tiddlypwa-drop-db', () => this.dropDb());
			on('tiddlypwa-add-sync-server', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				const url = po?.url;
				const token = po?.token;
				if (!url || !token) {
					this.logger.alert('A sync server must have a URL and a token!');
					return;
				}
				try {
					new URL(url, document.location.href);
				} catch (_e) {
					this.logger.alert('The URL must be valid!');
					return;
				}
				this.putPrimarySyncServer({ url, token, lastSeq: 0, lastSync: new Date(0) })
					.then(() => {
						this.backgroundSync();
						this.reflectSyncServers();
						this.broadcastTabEvent({ type: 'servers-updated' });
					})
					.catch((e) => this.logger.alert('Failed to save the sync server!', e));
			});
			on('tiddlypwa-delete-sync-server', () => {
				this.deletePrimarySyncServer()
					.then(() => {
						this.reflectSyncServers();
						this.broadcastTabEvent({ type: 'servers-updated' });
					})
					.catch((e) => this.logger.alert('Failed to delete the sync server!', e));
			});
			on('tiddlypwa-open-save-dialog', () => $tw.modal.display('$:/plugins/mblackman/tiddlypwa/sync-dialog', {}));
			on('tiddlypwa-reload-plugins', () => this._reloadAfterFlush(60_000));
			on('tiddlypwa-toggle-plugin-disabled', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				const targetTitle = po?.title || String(evt?.param || '');
				if (!targetTitle || PROTECTED_APP_PLUGIN_TITLES.has(targetTitle)) return;
				const flagTitle = `$:/config/Plugins/Disabled/${targetTitle}`;
				if (this.wiki.getTiddlerText(flagTitle, '').trim() === 'yes') this.wiki.deleteTiddler(flagTitle);
				else this.wiki.addTiddler({ title: flagTitle, text: 'yes' });
			});
			on('tiddlypwa-restore-bundled-plugin', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				const targetTitle = po?.title || String(evt?.param || '');
				if (targetTitle) {
					this.trackIdbWrite(this.restoreRemovedBundledPlugin(targetTitle).catch((e) => console.error(e)));
				}
			});
			on('tiddlypwa-rollback-plugin-snapshot', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				const snapId = po?.snapshotId || String(evt?.param || '');
				if (snapId) this.trackIdbWrite(this.rollbackToPluginSnapshot(snapId).catch((e) => console.error(e)));
			});
			on('tiddlypwa-open-safe-mode', () => {
				const safeUrl = new URL(location.href);
				safeUrl.searchParams.set('safe', '1');
				location.href = safeUrl.href;
			});
			const rootWidget = $tw.rootWidget as Tw5Runtime['rootWidget'] & {
				eventListeners?: Record<string, unknown>;
				__tiddlypwaOrigAddEventListener?: Tw5Runtime['rootWidget']['addEventListener'];
			};
			const browserRefreshHandler = () => {
				void this._reloadAfterFlush(60_000);
				return false;
			};
			if (rootWidget.eventListeners && typeof rootWidget.eventListeners === 'object') {
				delete rootWidget.eventListeners['tm-browser-refresh'];
			}
			const origRootAddEventListener = rootWidget.__tiddlypwaOrigAddEventListener ??
				rootWidget.addEventListener.bind(rootWidget);
			rootWidget.__tiddlypwaOrigAddEventListener = origRootAddEventListener;
			origRootAddEventListener('tm-browser-refresh', browserRefreshHandler);
			rootWidget.addEventListener = (type: string, listener: (evt: Record<string, unknown>) => void) => {
				if (type === 'tm-browser-refresh') return;
				origRootAddEventListener(type, listener);
			};
			on('tiddlypwa-browser-refresh', () => this._reloadAfterFlush(60_000));
			on('tiddlypwa-sync-cancel', () => this.syncAbort?.abort());
			on('tiddlypwa-sync-all', () => this.sync(true));
			on('tiddlypwa-sync', () => this.sync(false));
			on('tiddlypwa-enable-push', () => this.enablePushNotifications());
			on('tiddlypwa-disable-push', () => this.disablePushNotifications());
			on('tiddlypwa-test-push', () => this.sendTestPushNotification());
			on(
				'tm-pwa-schedule-notification',
				(evt) => this.scheduleAdhocNotification((evt?.paramObject as Record<string, unknown>) || {}),
			);
			on(
				'tm-pwa-cancel-notification',
				(evt) => this.cancelAdhocNotification((evt?.paramObject as Record<string, unknown>) || {}),
			);
			on('tm-pwa-run-watcher', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				return this.runWatcherNow(po?.watcherId || po?.['watcher-id'] || String(evt?.param || ''));
			});
			on('tiddlypwa-run-watcher', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				return this.runWatcherNow(po?.watcherId || po?.['watcher-id'] || String(evt?.param || ''));
			});
			on(
				'tiddlypwa-refresh-watchers',
				() =>
					this.syncWatchers().then(() => this.refreshServerWatchers()).catch((e) =>
						console.warn('Failed to refresh watchers:', e)
					),
			);
			on(
				'tiddlypwa-resolve-conflict',
				(evt) => this.resolveConflict((evt?.paramObject as Record<string, unknown>) || {}),
			);
			on('tiddlypwa-open-conflicts', () => this.openConflictsView());
			on(
				'tiddlypwa-export-single-file',
				(evt) => this.exportSingleFile((evt?.paramObject as Record<string, unknown>) || {}),
			);
			on(
				'tiddlypwa-devices-refresh',
				() => this.refreshDevicesList().catch((e) => console.warn('Failed to refresh devices:', e)),
			);
			on(
				'tiddlypwa-device-rename',
				(evt) =>
					this.renameDevice(typeof evt?.param === 'string' ? evt.param : undefined).catch((e) =>
						console.warn('Failed to rename device:', e)
					),
			);
			on('tiddlypwa-device-revoke', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				const targetId = String(po?.targetDeviceId || evt?.param || '');
				const wipeRequested = po?.wipeRequested === 'yes' || po?.wipeRequested === 'true';
				return this.revokeDevice(targetId, { wipeRequested }).catch((e) => console.warn('Failed to revoke device:', e));
			});
			on(
				'tiddlypwa-pair-start',
				() => pairingClient.startPairingSession(this).catch((e) => console.warn('Failed to start pairing:', e)),
			);
			on(
				'tiddlypwa-pair-lookup-code',
				() =>
					pairingClient.lookupPairingCodeForApproval(this).catch((e) =>
						console.warn('Failed to look up pairing code:', e)
					),
			);
			on('tiddlypwa-pair-approve', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				const includeDek = po?.includeDek !== 'no' && po?.includeDek !== 'false';
				return pairingClient.approveActivePairing(this, { includeDek }).catch((e) =>
					console.warn('Failed to approve pairing:', e)
				);
			});
			on('tiddlypwa-pair-cancel', () => pairingClient.cancelActivePairing(this));
			on(
				'tiddlypwa-pair-copy-link',
				() => pairingClient.copyActivePairingLink(this).catch((e) => console.warn('Failed to copy pairing link:', e)),
			);
			on(
				'tiddlypwa-self-pair-start',
				() => pairingClient.startInWikiSelfPairing(this).catch((e) => console.warn('Failed to start self-pairing:', e)),
			);
			on('tiddlypwa-self-pair-cancel', () => pairingClient.cancelInWikiSelfPairing(this));
			on(
				'tiddlypwa-self-pair-copy-code',
				() => pairingClient.copySelfPairingCode(this).catch((e) => console.warn('Failed to copy pairing code:', e)),
			);
			on(
				'tiddlypwa-self-pair-ticket',
				(evt) =>
					pairingClient
						.submitManualPairingTicket(this, typeof evt?.param === 'string' ? evt.param : undefined)
						.catch((e) => console.warn('Failed to apply pairing ticket:', e)),
			);
			on('tiddlypwa-open-devices', () => pairingClient.openDevicesView(this));
			on('tiddlypwa-open-share-dialog', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				return this.openShareDialog(String(evt?.param || po?.title || '')).catch((e) =>
					console.warn('Failed to open share dialog:', e)
				);
			});
			on(
				'tiddlypwa-share-create',
				(evt) =>
					this.createEncryptedShare((evt?.paramObject as Record<string, unknown>) || {}).catch((e) =>
						console.warn('Failed to create share link:', e)
					),
			);
			on(
				'tiddlypwa-share-list',
				() => this.refreshShareLinks().catch((e) => console.warn('Failed to list share links:', e)),
			);
			on('tiddlypwa-share-revoke', (evt) => {
				const po = evt?.paramObject as Record<string, string> | undefined;
				return this.revokeEncryptedShare(String(evt?.param || po?.shareId || '')).catch((e) =>
					console.warn('Failed to revoke share link:', e)
				);
			});
		}

		// --- Core utility & TW5 syncadaptor interface ---
		isReady(): boolean {
			return this.ready;
		}
		getScopePath(): string {
			return getScopePathname();
		}
		getPushDbName(): string {
			return `tiddlypwa-push:${this.getScopePath()}`;
		}
		getScopedCacheName(): string {
			return `tiddlypwa:v2:${this.getScopePath()}`;
		}
		firstChange(): Promise<void> {
			return new Promise<void>((resolve) => {
				const wiki = this.wiki;
				const handler = () => {
					wiki.removeEventListener?.('change', handler);
					resolve();
				};
				wiki.addEventListener('change', handler);
			});
		}
		missingFeaturesWarning(): [boolean, string] {
			const crit = [
				!isSecureContext &&
				'The app is not loaded from a secure context (HTTPS)! Cannot continue due to unavailable features. Please use a secure server.',
				typeof WebAssembly !== 'object' && 'WebAssembly is unavailable, we cannot unlock the wiki without it.',
				typeof indexedDB !== 'object' && 'IndexedDB is unavailable, we cannot even store anything here.',
				typeof DecompressionStream !== 'function' &&
				'Compression Streams are unavailable, we cannot unlock the wiki without that. Please upgrade your browser.',
				!this.db && 'Could not create a database. Are you in private browsing mode? TiddlyPWA does not work there.',
			].filter((x): x is string => Boolean(x));
			return [crit.length > 0, crit.map((x) => `<p class=tiddlypwa-form-error>${x}</p>`).join('\n')];
		}
		getStatus(
			cb: (err: unknown, isLoggedIn?: boolean, username?: null, isReadOnly?: boolean, isAnonymous?: boolean) => void,
		): void {
			this._getStatus()
				.then(() => cb(null, false, null, false, false))
				.catch((e) => {
					console.error(e);
					cb(e);
				})
				.finally(() => this.releaseBoot());
		}
		_getStatus(): Promise<void> {
			return runGetStatus(this, getArgonWorker);
		}
		afterUnlock(freshDb: boolean): void {
			afterUnlock(this, freshDb);
		}
		getTiddlerInfo(_tiddler: unknown): Record<string, unknown> {
			return {};
		}
		getTiddlerRevision(_title: string): null {
			return null;
		}
		getUpdatedTiddlers(
			_syncer: unknown,
			cb: (err: null, chg: { modifications: string[]; deletions: string[] }) => void,
		): void {
			const chg = { modifications: [...this.modifiedQueue], deletions: [...this.deletedQueue] };
			this.logger.log('Reflecting updates to wiki runtime');
			this.modifiedQueue.clear();
			this.deletedQueue.clear();
			cb(null, chg);
		}
		registerTitleHash(title: string, thash: ArrayBuffer, b64?: string): void {
			if (!title || typeof title !== 'string' || !thash) return;
			const b64Key = b64 || b64encSync(thash);
			this.titleToHashBuf.set(title, thash);
			this.titleToHashB64.set(title, b64Key);
			this.hashB64ToTitle.set(b64Key, title);
		}
		titlehash(x: string): Promise<ArrayBuffer> {
			return crypto.subtle.sign('HMAC', this.mackey!, utfenc.encode(x));
		}
		enckey(thash: ArrayBuffer | ArrayBufferView): CryptoKey {
			const view = toBufferSource(thash);
			return this.enckeys![view[0] % this.enckeys!.length];
		}
		openStartupStory(): void {
			const filter = this.wiki.getTiddlerText('$:/DefaultTiddlers', '');
			const list = filter ? this.wiki.filterTiddlers(filter) : [];
			if (list.length > 0) this.wiki.addTiddler({ title: '$:/StoryList', text: '', list });
		}
		trackIdbWrite<T>(promise: Promise<T>): Promise<T> {
			if (!this._pendingIdbWrites) this._pendingIdbWrites = new Set();
			const tracked = Promise.resolve(promise).catch(() => undefined as unknown as T);
			this._pendingIdbWrites.add(tracked);
			tracked.finally(() => this._pendingIdbWrites?.delete(tracked));
			return tracked;
		}
		async drainPendingWrites(): Promise<void> {
			for (let pass = 0; pass < 256; pass++) {
				if (!this._pendingIdbWrites || this._pendingIdbWrites.size === 0) break;
				await Promise.allSettled(Array.from(this._pendingIdbWrites));
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		private async _activateWaitingServiceWorker(timeoutMs = 4000): Promise<void> {
			if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !navigator.serviceWorker) {
				return;
			}
			const sw = navigator.serviceWorker;
			let reg: ServiceWorkerRegistration | null | undefined = this.swRegistration;
			if (!reg && typeof sw.getRegistration === 'function') {
				try {
					reg = await sw.getRegistration();
				} catch (_e) {
					reg = null;
				}
			}
			const waiting = reg?.waiting;
			if (!waiting || typeof waiting.postMessage !== 'function') return;
			await new Promise<void>((resolve) => {
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					sw.removeEventListener?.('controllerchange', onCheck);
					waiting.removeEventListener?.('statechange', onCheck);
					resolve();
				};
				const onCheck = () => {
					if (waiting.state === 'activated' || waiting.state === 'redundant') {
						finish();
					}
				};
				const timer = setTimeout(finish, timeoutMs);
				sw.addEventListener?.('controllerchange', onCheck);
				waiting.addEventListener?.('statechange', onCheck);
				try {
					waiting.postMessage({ op: 'skip-waiting' });
				} catch (_e) {
					finish();
				}
				onCheck();
			});
		}
		private async _reloadAfterFlush(timeoutMs = 60_000): Promise<void> {
			if (this._isReloading) return;
			this._isReloading = true;
			if (this.syncTimer) {
				clearTimeout(this.syncTimer);
				this.syncTimer = null;
			}
			let reloading = false;
			try {
				let drained: boolean | void = true;
				try {
					drained = await this.flushLocalWrites(timeoutMs);
				} catch (e) {
					console.warn('Failed to flush local writes before reload:', e);
				}
				if (drained === false) {
					this.logger.alert('Local saves are still finishing; wait a moment and click Reload again.');
					return;
				}
				this.syncAbort?.abort();
				await this._activateWaitingServiceWorker(2000);
				await new Promise((resolve) => setTimeout(resolve, 0));
				suppressSyncerBeforeUnload($tw);
				reloading = true;
				location.reload();
			} finally {
				if (!reloading) this._isReloading = false;
			}
		}
		getCaptureStore() {
			const g = globalThis as unknown as { TiddlyPWACaptureStore?: ReturnType<PwaStorageHost['getCaptureStore']> };
			return g.TiddlyPWACaptureStore ??
				safeRequire<NonNullable<ReturnType<PwaStorageHost['getCaptureStore']>>>(
					'$:/plugins/mblackman/tiddlypwa/capture_store.js',
				);
		}
		getShareTarget() {
			const g = globalThis as unknown as { TiddlyPWAShareTarget?: ReturnType<PwaStorageHost['getShareTarget']> };
			return g.TiddlyPWAShareTarget ??
				safeRequire<NonNullable<ReturnType<PwaStorageHost['getShareTarget']>>>(
					'$:/plugins/mblackman/tiddlypwa/share-target.js',
				);
		}
		getOsLaunch() {
			const g = globalThis as unknown as { TiddlyPWAOsLaunch?: ReturnType<PwaStorageHost['getOsLaunch']> };
			return g.TiddlyPWAOsLaunch ??
				safeRequire<NonNullable<ReturnType<PwaStorageHost['getOsLaunch']>>>(
					'$:/plugins/mblackman/tiddlypwa/os-launch.js',
				);
		}
		getTabCoordModule() {
			return injectedTabCoordMod;
		}

		// --- Storage CRUD & Trash delegates ---
		initDb(db: IDBDatabase, tx?: IDBTransaction | null, oldVersion = 0) {
			return tiddlerStore.initDb(db, tx, oldVersion);
		}
		deleteDatabaseSafe(name: string, blockedTimeoutMs = 3000) {
			return tiddlerStore.deleteDatabaseSafe(name, blockedTimeoutMs);
		}
		dropDb() {
			return tiddlerStore.dropDb(this);
		}
		getPrimarySyncServer() {
			return tiddlerStore.getPrimarySyncServer(this);
		}
		getSyncServers() {
			return tiddlerStore.getSyncServers(this);
		}
		putPrimarySyncServer(server: PrimarySyncServerRecord) {
			return tiddlerStore.putPrimarySyncServer(this, server);
		}
		deletePrimarySyncServer() {
			return tiddlerStore.deletePrimarySyncServer(this);
		}
		getSessionRecord() {
			return tiddlerStore.getSessionRecord(this);
		}
		putSessionRecord(record: Record<string, unknown>) {
			return tiddlerStore.putSessionRecord(this, record);
		}
		clearSessionRecord() {
			return tiddlerStore.clearSessionRecord(this);
		}
		getBlobRecord(thash: ArrayBuffer | ArrayBufferView) {
			return tiddlerStore.getBlobRecord(this, thash);
		}
		putBlobRecord(
			thash: ArrayBuffer | ArrayBufferView,
			sbiv: ArrayBuffer | Uint8Array,
			sbct: ArrayBuffer | Uint8Array,
		) {
			return tiddlerStore.putBlobRecord(this, thash, sbiv, sbct);
		}
		encryptTiddlerFields(fields: Record<string, unknown> | Tw5Tiddler, thash: ArrayBuffer) {
			return tiddlerStore.encryptTiddlerFields(this, fields, thash);
		}
		parseEncryptedTiddler(
			rec: { thash: ArrayBuffer | ArrayBufferView; iv: Uint8Array | ArrayBuffer; ct: ArrayBuffer | Uint8Array },
		) {
			return tiddlerStore.parseEncryptedTiddler(this, rec);
		}
		decryptRawTiddler(record: Record<string, unknown> | null | undefined, opts?: { registerForTitle?: boolean }) {
			return tiddlerStore.decryptRawTiddler(this, record, opts);
		}
		initialRead() {
			return tiddlerStore.initialRead(this);
		}
		_saveTiddler(tiddler: Tw5Tiddler) {
			const promise = tiddlerStore.saveTiddlerImpl(this, tiddler);
			this.trackIdbWrite(promise);
			return promise;
		}
		saveTiddler(tiddler: Tw5Tiddler, cb: (err: unknown, adaptorInfo?: string, revision?: number) => void) {
			return tiddlerStore.saveTiddler(this, tiddler, cb);
		}
		_loadTiddler(title: string) {
			return tiddlerStore.loadTiddlerImpl(this, title);
		}
		loadTiddler(title: string, cb: (err: unknown, tid?: Record<string, unknown> | null) => void) {
			return tiddlerStore.loadTiddler(this, title, cb);
		}
		_deleteTiddler(title: string) {
			const promise = tiddlerStore.deleteTiddlerImpl(this, title);
			this.trackIdbWrite(promise);
			return promise;
		}
		deleteTiddler(title: string, cb: (err: unknown) => void) {
			return tiddlerStore.deleteTiddler(this, title, cb);
		}
		getTrashRetentionDays() {
			return tiddlerStore.getTrashRetentionDays(this);
		}
		getDeletedTiddlersIndexed() {
			return tiddlerStore.getDeletedTiddlersIndexed(this);
		}
		updateTrashCount(forceRecompute = false) {
			return tiddlerStore.updateTrashCount(this, forceRecompute);
		}
		stripExpiredLocalTrashPayloads() {
			return tiddlerStore.stripExpiredLocalTrashPayloads(this);
		}
		listTrashItems() {
			return tiddlerStore.listTrashItems(this);
		}
		previewTrashItem(b64thash: string) {
			return tiddlerStore.previewTrashItem(this, b64thash);
		}
		restoreTrashItem(b64thash: string, options?: { asCopy?: boolean }) {
			return tiddlerStore.restoreTrashItem(this, b64thash, options);
		}
		purgeTrashItems(b64thashes?: string[]) {
			return tiddlerStore.purgeTrashItems(this, b64thashes);
		}

		// --- Crypto & Session delegates ---
		deriveKeysFromBasebits(basebits: Uint8Array | ArrayBuffer) {
			return sessionMod.deriveKeysFromBasebits(this, basebits, shareLinkMod);
		}
		persistTrustedDeviceSession(opts?: { silent?: boolean }) {
			return sessionMod.persistTrustedDeviceSession(this, opts);
		}
		withStepUpBasebits<T>(
			reason: string,
			fn: (basebits: Uint8Array<ArrayBuffer>) => Promise<T>,
		): Promise<T | null> {
			return sessionMod.withStepUpBasebits(this, getArgonWorker, reason, fn);
		}
		probeBiometricCapabilities() {
			return sessionMod.probeBiometricCapabilities(this);
		}
		reflectPrfSlots() {
			return sessionMod.reflectPrfSlots(this);
		}
		handleEnableBiometrics() {
			return sessionMod.handleEnableBiometrics(this, getArgonWorker);
		}
		handleConfirmBiometricsStep2() {
			return sessionMod.handleConfirmBiometricsStep2(this, getArgonWorker);
		}
		handleDisableBiometrics() {
			return sessionMod.handleDisableBiometrics(this);
		}
		handleRemovePrfSlot(slotId: string) {
			return sessionMod.handleRemovePrfSlot(this, slotId, getArgonWorker);
		}
		unlockWithBiometrics(sessionRecord: BiometricSessionRecord) {
			return sessionMod.unlockWithBiometrics(this, sessionRecord);
		}
		unlockWithSyncedPrfSlots(prfSlots: PrfKeySlot[]) {
			return sessionMod.unlockWithSyncedPrfSlots(this, prfSlots);
		}
		readAutoLockConfig() {
			return sessionMod.readAutoLockConfig(this, vaultLockMod);
		}
		initVaultLock() {
			return sessionMod.initVaultLock(this, vaultLockMod);
		}
		syncVaultLockConfig() {
			return sessionMod.syncVaultLockConfig(this, vaultLockMod);
		}
		lockVault(opts?: { reason?: string; fromBroadcast?: boolean }) {
			return sessionMod.lockVault(this, opts);
		}
		updatePairUrl(opts?: { mintTicket?: boolean }) {
			return sessionMod.updatePairUrl(this, opts);
		}
		saveMetadata() {
			return sessionMod.saveMetadata(this);
		}
		reflectCryptoStatus() {
			return sessionMod.reflectCryptoStatus(this);
		}
		verifyCurrentPassphrase(currentPassword: string) {
			return sessionMod.verifyCurrentPassphrase(this, currentPassword, getArgonWorker);
		}
		pushKeyEnvelopeToServers(newEnvelope: KeyEnvelopeV2) {
			return sessionMod.pushKeyEnvelopeToServers(this, newEnvelope);
		}
		handleRotatePassphrase() {
			return sessionMod.handleRotatePassphrase(this, getArgonWorker);
		}
		handleGenerateRecoveryKey() {
			return sessionMod.handleGenerateRecoveryKey(this, getArgonWorker);
		}
		verifyAuthWithServer(url: string, token: string) {
			return sessionMod.verifyAuthWithServer(this, url, token);
		}

		// --- Blob & Storage Telemetry delegates ---
		isBinaryContentType(type: unknown) {
			return blobManager.isBinaryContentType(type);
		}
		isLazyBlobEnabled() {
			return blobManager.isLazyBlobEnabled(this);
		}
		getLazyBlobThresholdBytes() {
			return blobManager.getLazyBlobThresholdBytes(this);
		}
		estimateRecordBodyBytes(tid: Record<string, unknown>, record?: Record<string, unknown>) {
			return blobManager.estimateRecordBodyBytes(tid, record);
		}
		shouldLazyLoadRecord(tid: Record<string, unknown>, record?: Record<string, unknown>) {
			return blobManager.shouldLazyLoadRecord(this, tid, record);
		}
		writeIdbInChunks<T>(
			items: readonly T[],
			writeItemFn: (store: IDBObjectStore, item: T) => void,
			chunkSize = 50,
		): Promise<number> {
			return blobManager.writeIdbInChunks(this, items, writeItemFn, chunkSize);
		}
		getStorageStats() {
			return blobManager.getStorageStats(this);
		}
		reflectStorageInfo(immediate = false) {
			return blobManager.reflectStorageInfo(this, immediate);
		}
		purgeBlobCache() {
			return blobManager.purgeBlobCache(this);
		}
		hydrateAllSkinnyBlobs(titles?: string[]) {
			return blobManager.hydrateAllSkinnyBlobs(this, titles);
		}
		revokeBlobUrlIfUnreferenced(blobUrl: string) {
			return blobManager.revokeBlobUrlIfUnreferenced(this, blobUrl);
		}
		bindBlobTitle(title: string, blobUrl: string) {
			return blobManager.bindBlobTitle(this, title, blobUrl);
		}
		releaseBlobForTitle(title: string) {
			return blobManager.releaseBlobForTitle(this, title);
		}
		revokeTempBlob(tid: Record<string, unknown> | null | undefined) {
			return blobManager.revokeTempBlob(this, tid);
		}
		registerBinaryBlob(
			title: string | null,
			decryptedBuf: ArrayBuffer | Uint8Array,
			mimeType?: string,
			cacheKey: string | null = null,
		) {
			return blobManager.registerBinaryBlob(this, title, decryptedBuf, mimeType, cacheKey);
		}
		hydrateWikiBlobsTemporarily<T>(fn: () => T): T {
			return blobManager.hydrateWikiBlobsTemporarily(this, fn);
		}
		exportSingleFile(variables?: Record<string, unknown>) {
			return blobManager.exportSingleFile(this, wakeLockMod?.WAKE_LOCK_REASONS ?? null, variables);
		}
		ensureSaverHydrationWrapper() {
			return blobManager.ensureSaverHydrationWrapper(this);
		}
		_fetchMissingBodyFromServer(thash: ArrayBuffer, b64thash: string) {
			return blobManager.fetchMissingBodyFromServer(this, thash, b64thash);
		}

		// --- Conflict Management delegates ---
		updateConflictCount(broadcast = true) {
			return conflictManager.updateConflictCount(this, broadcast);
		}
		openConflictsView() {
			return conflictManager.openConflictsView(this);
		}
		getMergeEngine() {
			return conflictManager.getMergeEngine(this, defaultMergeEngine);
		}
		isRecordCleanlySynced(existing: Record<string, unknown> | null | undefined) {
			return conflictManager.isRecordCleanlySynced(existing);
		}
		captureBaseEnc(
			existing: Record<string, unknown> | null | undefined,
			existingBlob?: { sbiv?: ArrayBuffer | Uint8Array; sbct?: ArrayBuffer | Uint8Array } | null,
		) {
			return conflictManager.captureBaseEnc(existing, existingBlob);
		}
		decryptBaseAncestor(record: Record<string, unknown>) {
			return conflictManager.decryptBaseAncestor(this, record);
		}
		pruneBaseAncestor(title: string) {
			return conflictManager.pruneBaseAncestor(this, title);
		}
		recordAutoMerge(title: string) {
			return conflictManager.recordAutoMerge(this, title);
		}
		resolveConflict(
			params?: { conflictTitle?: string; action?: string; mergedFields?: string | Record<string, unknown> },
		) {
			return conflictManager.resolveConflict(this, params);
		}
		checkDraftCollision(title: string, fullTid: Record<string, unknown>, mtime?: Date) {
			return conflictManager.checkDraftCollision(this, title, fullTid, mtime);
		}
		tiddlersAreEqual(a: Record<string, unknown>, b: Record<string, unknown>, opts?: { checkDraftTitle?: boolean }) {
			return conflictManager.tiddlersAreEqual(this, a, b, opts);
		}
		formatConflictTitle(baseTitle: string, date: Date | string | number) {
			return conflictManager.formatConflictTitle(this, baseTitle, date);
		}
		createConflictTiddler(
			sourceTid: Record<string, unknown>,
			originalTitle: string,
			source: string,
			date: Date | string | number,
			conflictMeta?: ConflictMeta | null,
		) {
			return conflictManager.createConflictTiddler(this, sourceTid, originalTitle, source, date, conflictMeta);
		}

		// --- Plugin Lifecycle delegates ---
		isBundledRuntimeTiddler(title: string, tiddler?: Tw5Tiddler | null) {
			return pluginLifecycle.isBundledRuntimeTiddler(this, title, tiddler);
		}
		openPluginsDb() {
			return pluginLifecycle.openPluginsDb(this);
		}
		recordBootLastChanged(title: string) {
			return pluginLifecycle.recordBootLastChanged(this, title);
		}
		mirrorBootPluginRecord(record: Record<string, unknown>, title?: string, opts?: { skipSnapshot?: boolean }) {
			return pluginLifecycle.mirrorBootPluginRecord(this, record, title, opts);
		}
		reconcileBootPluginRecords(liveBootRecords: pluginLifecycle.LiveBootRecordEntry[]) {
			return pluginLifecycle.reconcileBootPluginRecords(this, liveBootRecords);
		}
		removeBootPluginRecordByThash(thash: ArrayBuffer | ArrayBufferView) {
			return pluginLifecycle.removeBootPluginRecordByThash(this, thash);
		}
		getRemovedBundledPluginTitles() {
			return pluginLifecycle.getRemovedBundledPluginTitles(this);
		}
		syncRemovedBaseToPluginsDb(explicitList?: string[]) {
			return pluginLifecycle.syncRemovedBaseToPluginsDb(this, explicitList);
		}
		readPluginSnapshots() {
			return pluginLifecycle.readPluginSnapshots(this);
		}
		writePluginSnapshots(history: pluginManager.PluginSnapshot[]) {
			return pluginLifecycle.writePluginSnapshots(this, history);
		}
		collectBootTiddlersForSnapshot() {
			return pluginLifecycle.collectBootTiddlersForSnapshot(this);
		}
		capturePluginSnapshot(reason: string) {
			return pluginLifecycle.capturePluginSnapshot(this, reason);
		}
		schedulePluginSnapshot(reason: string, title?: string, opts?: { delayMs?: number; broadcast?: boolean }) {
			return pluginLifecycle.schedulePluginSnapshot(this, reason, title, opts);
		}
		flushPendingPluginSnapshot() {
			return pluginLifecycle.flushPendingPluginSnapshot(this);
		}
		cancelPendingPluginSnapshot() {
			return pluginLifecycle.cancelPendingPluginSnapshot(this);
		}
		restoreRemovedBundledPlugin(title: string) {
			return pluginLifecycle.restoreRemovedBundledPlugin(this, title);
		}
		rollbackToPluginSnapshot(snapId: string) {
			return pluginLifecycle.rollbackToPluginSnapshot(this, snapId);
		}
		applyPendingPrebootRecovery() {
			return pluginLifecycle.applyPendingPrebootRecovery(this);
		}
		reflectPluginStatus(preloadedSnapshots?: pluginManager.PluginSnapshot[]) {
			return pluginLifecycle.reflectPluginStatus(this, preloadedSnapshots);
		}

		// --- Push, Watchers, Captures, Tab Coord & SSE delegates ---
		initServiceWorker() {
			return pushWatcher.initServiceWorker(this);
		}
		openPushDb() {
			return pushWatcher.openPushDb(this);
		}
		persistPushKeyForServiceWorker() {
			return pushWatcher.persistPushKeyForServiceWorker(this);
		}
		reflectPushStatus() {
			return pushWatcher.reflectPushStatus(this);
		}
		encryptPushNotification(notifObj: Record<string, unknown>) {
			return pushWatcher.encryptPushNotification(this, notifObj);
		}
		enablePushNotifications() {
			return pushWatcher.enablePushNotifications(this);
		}
		disablePushNotifications() {
			return pushWatcher.disablePushNotifications(this);
		}
		sendTestPushNotification() {
			return pushWatcher.sendTestPushNotification(this);
		}
		parseRuleTriggerAt(rawVal: unknown, defaultTimeStr = '09:00', offsetMinutes = 0) {
			return pushWatcher.parseRuleTriggerAt(rawVal, defaultTimeStr, offsetMinutes);
		}
		scheduleNotificationRuleSync(delayMs = 250) {
			return pushWatcher.scheduleNotificationRuleSync(this, delayMs);
		}
		syncNotificationRules() {
			return pushWatcher.syncNotificationRules(this);
		}
		scheduleAdhocNotification(paramObject?: Record<string, unknown>) {
			return pushWatcher.scheduleAdhocNotification(this, paramObject);
		}
		cancelAdhocNotification(paramObject?: Record<string, unknown>) {
			return pushWatcher.cancelAdhocNotification(this, paramObject);
		}
		scheduleWatcherSync() {
			return pushWatcher.scheduleWatcherSync(this);
		}
		syncWatchers() {
			return pushWatcher.syncWatchers(this);
		}
		refreshServerWatchers() {
			return pushWatcher.refreshServerWatchers(this);
		}
		runWatcherNow(watcherId: string) {
			return pushWatcher.runWatcherNow(this, watcherId);
		}
		applySingleWatcherPatchSpec(spec: Record<string, unknown>) {
			return pushWatcher.applySingleWatcherPatchSpec(this, spec);
		}
		applyPendingWatcherPatches(pendingPatches: Array<Record<string, unknown>>) {
			return pushWatcher.applyPendingWatcherPatches(this, pendingPatches);
		}
		handleServiceWorkerPushClick(clickEvent: unknown) {
			if (!clickEvent) return;
			if (this.isReady()) {
				void this.drainPendingPushClicks();
				this.sync(false);
			}
		}
		handleServiceWorkerPushSnooze(snoozeMsg: Record<string, unknown> | null) {
			if (!snoozeMsg) return;
			if (this.isReady()) {
				void this.drainPendingPushSnoozes(
					(snoozeMsg.snoozeEvent as Record<string, unknown> | undefined) || snoozeMsg,
				);
			}
		}
		drainPendingPushSnoozes(directEvent?: Record<string, unknown> | null) {
			return pushWatcher.drainPendingPushSnoozes(this, directEvent);
		}
		drainPendingPushClicks(runAfterSync = false) {
			return pushWatcher.drainPendingPushClicks(this, runAfterSync);
		}
		handleServiceWorkerCaptureStaged(_data: unknown) {
			if (this.isReady()) void this.drainStagedCaptures();
		}
		drainStagedCaptures() {
			return pushWatcher.drainStagedCaptures(this);
		}
		stageWebClipFromHashParam(rawValue: string, compressed: boolean) {
			return pushWatcher.stageWebClipFromHashParam(this, rawValue, compressed);
		}
		ensureTabCoordinator() {
			return pushWatcher.ensureTabCoordinator(this);
		}
		broadcastTabEvent(event: BroadcastEvent) {
			return pushWatcher.broadcastTabEvent(this, event);
		}
		isRealtimeSyncEnabled() {
			return pushWatcher.isRealtimeSyncEnabled(this);
		}
		setRealtimeStatus(state: string, statusText: string, opts?: { broadcast?: boolean }) {
			return pushWatcher.setRealtimeStatus(this, state, statusText, opts);
		}
		_startRealtimeMonitor() {
			return pushWatcher.startRealtimeMonitorInner(this);
		}
		startRealtimeMonitor() {
			if (this.startedMonitor) return;
			if (this.db && (this.isSyncing || this.syncTimer !== null)) {
				void this.getPrimarySyncServer()
					.then((server) => {
						if (this.startedMonitor) return;
						const hasSyncedBefore = Boolean(
							server?.lastSync && new Date(server.lastSync).getTime() > 0,
						);
						if (!hasSyncedBefore && (this.isSyncing || this.syncTimer !== null)) {
							return;
						}
						pushWatcher.startRealtimeMonitor(this);
					})
					.catch(() => {
						if (!this.startedMonitor) pushWatcher.startRealtimeMonitor(this);
					});
				return;
			}
			return pushWatcher.startRealtimeMonitor(this);
		}
		stopRealtimeMonitor(reasonState = 'disabled') {
			return pushWatcher.stopRealtimeMonitor(this, reasonState);
		}

		// --- Devices & Share Links delegates ---
		ensureLocalDeviceIdentity() {
			return devicesSharing.ensureLocalDeviceIdentity(this);
		}
		buildSignedDeviceHeaders(opts: {
			method: string;
			url: string;
			op: string;
			bodyStr?: string;
			stepUpDek?: Uint8Array<ArrayBuffer> | null;
		}) {
			return devicesSharing.buildSignedDeviceHeaders(this, opts);
		}
		handleDeviceRevoked(opts?: { wipeRequested?: boolean }) {
			return devicesSharing.handleDeviceRevoked(this, opts);
		}
		handleUpgradeRequired() {
			return devicesSharing.handleUpgradeRequired(this);
		}
		ensureDeviceRegistered(server: PrimarySyncServerRecord) {
			return devicesSharing.ensureDeviceRegistered(this, server);
		}
		rpcToServer(
			server: PrimarySyncServerRecord,
			payload: Record<string, unknown>,
			opts?:
				| boolean
				| {
					retriedDeviceAuth?: boolean;
					retriedTimeSync?: boolean;
					retriedReplay?: boolean;
					suppressRevokeOnDeviceRegister?: boolean;
					stepUpDek?: Uint8Array<ArrayBuffer> | null;
				},
		) {
			return devicesSharing.rpcToServer(this, server, payload, opts);
		}
		ensureInitialKeyEnvelopeUploaded(server: PrimarySyncServerRecord) {
			return devicesSharing.ensureInitialKeyEnvelopeUploaded(this, server);
		}
		refreshDevicesList() {
			return devicesSharing.refreshDevicesList(this);
		}
		renameDevice(targetDeviceId?: string) {
			return devicesSharing.renameDevice(this, targetDeviceId);
		}
		revokeDevice(targetDeviceId: string, opts?: { wipeRequested?: boolean }) {
			return devicesSharing.revokeDevice(this, targetDeviceId, opts);
		}
		onPairingRequestEvent(sessionId: string) {
			return pairingClient.onPairingRequestEvent(this, sessionId);
		}
		openShareDialog(title: string) {
			return devicesSharing.openShareDialog(this, shareLinkMod, title);
		}
		createEncryptedShare(params?: Record<string, unknown>) {
			return devicesSharing.createEncryptedShare(this, shareLinkMod, params);
		}
		refreshShareLinks() {
			return devicesSharing.refreshShareLinks(this, shareLinkMod);
		}
		revokeEncryptedShare(shareId: string) {
			return devicesSharing.revokeEncryptedShare(this, shareLinkMod, shareId);
		}

		// --- Sync v2 Orchestration & UI Status delegates ---
		getServerSyncKey(server: PrimarySyncServerRecord | null | undefined) {
			return syncOrchestrator.getServerSyncKey(server);
		}
		updateSyncUiStatus(opts?: { syncing?: boolean; error?: string; serverCount?: number; unsyncedCount?: number }) {
			return syncOrchestrator.updateSyncUiStatus(this, opts);
		}
		syncWakeLockPin() {
			return syncOrchestrator.syncWakeLockPin(this, wakeLockMod);
		}
		syncAppBadge(opts?: { clearUnreadPush?: boolean }) {
			return syncOrchestrator.syncAppBadge(this, badgeMod, opts);
		}
		markPreserveDraftsIfOpen() {
			return syncOrchestrator.markPreserveDraftsIfOpen(this);
		}
		refreshUnsyncedCount(overrides?: Record<string, unknown>) {
			return syncOrchestrator.refreshUnsyncedCount(this, overrides);
		}
		scheduleRefreshUnsyncedCount(delayMs = 150) {
			return syncOrchestrator.scheduleRefreshUnsyncedCount(this, delayMs);
		}
		queueTabBroadcast(title: string, deleted = false) {
			if (!title) return;
			if (deleted) {
				this._pendingBroadcastTitles.delete(title);
				this._pendingBroadcastDeleted.add(title);
			} else {
				this._pendingBroadcastDeleted.delete(title);
				this._pendingBroadcastTitles.add(title);
			}
			if (this.broadcastBatchTimer) return;
			this.broadcastBatchTimer = setTimeout(() => {
				this.flushTabBroadcasts();
			}, 200);
		}
		flushTabBroadcasts() {
			if (this.broadcastBatchTimer) {
				clearTimeout(this.broadcastBatchTimer);
				this.broadcastBatchTimer = null;
			}
			if (this._pendingBroadcastTitles.size === 0 && this._pendingBroadcastDeleted.size === 0) return;
			const titles = Array.from(this._pendingBroadcastTitles);
			const deletedTitles = Array.from(this._pendingBroadcastDeleted);
			this._pendingBroadcastTitles.clear();
			this._pendingBroadcastDeleted.clear();
			this.broadcastTabEvent({ type: 'tiddlers-updated', titles, deletedTitles });
		}
		reflectSyncServers() {
			return syncOrchestrator.reflectSyncServers(this);
		}
		reflectSplashCache() {
			return syncOrchestrator.reflectSplashCache(this);
		}
		flushLocalWrites(timeoutMs = 10000) {
			return syncOrchestrator.flushLocalWrites(this, timeoutMs);
		}
		getDiagnostics() {
			return syncOrchestrator.getDiagnostics(this);
		}
		_syncOneUnlocked(
			server: PrimarySyncServerRecord,
			all = false,
			options?: { keepalive?: boolean; _deviceRetry?: boolean },
		) {
			return syncOrchestrator.syncOneUnlocked(this, wakeLockMod, server, all, options);
		}
		_syncManyUnlocked(all: boolean, options?: { keepalive?: boolean }) {
			return syncOrchestrator.syncManyUnlocked(this, wakeLockMod, all, options);
		}
		sync(all = false, options: { keepalive?: boolean } = {}): Promise<void> | undefined {
			this._syncDeferStartMs = 0;
			this.flushTabBroadcasts();
			this._reconcileOnlineStatus(false);
			if (this.isSyncing) {
				this.wantResync = true;
				return;
			}
			this.isSyncing = true;
			if (typeof document !== 'undefined' && document.body) {
				$tw.utils.addClass(document.body, 'tiddlypwa-syncing');
			}
			this.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncing', text: 'yes' });
			this.updateSyncUiStatus({ syncing: true });
			const coord = this.ensureTabCoordinator();
			if (coord && typeof coord.withSyncLock === 'function') {
				return coord.withSyncLock(() => this._syncManyUnlocked(all, options));
			}
			return navigator.locks.request(
				`tiddlypwa-sync:${this.getScopePath()}`,
				() => this._syncManyUnlocked(all, options),
			);
		}
		backgroundSync(): void {
			this._reconcileOnlineStatus(false);
			if (!navigator.onLine || !this.isReady() || this._isReloading) return;
			if (this.syncTimer) clearTimeout(this.syncTimer);
			const scheduleAttempt = (delayMs: number) => {
				this.syncTimer = setTimeout(() => {
					this.syncTimer = null;
					if (!navigator.onLine || !this.isReady() || this._isReloading) {
						this._syncDeferStartMs = 0;
						return;
					}
					const savesActive = Boolean(
						($tw.syncer && ($tw.syncer.numTasksInProgress || 0) > 0) ||
							(this._pendingIdbWrites && this._pendingIdbWrites.size > 0),
					);
					if (savesActive) {
						const now = Date.now();
						if (!this._syncDeferStartMs) this._syncDeferStartMs = now;
						if (now - this._syncDeferStartMs < 5000) {
							scheduleAttempt(500);
							return;
						}
					}
					this._syncDeferStartMs = 0;
					this.sync(false);
				}, delayMs);
			};
			scheduleAttempt(1000);
		}
	}

	exports.adaptorClass = PWAStorage;
}

initMainModule(typeof $tw !== 'undefined' ? $tw : getTw());
