/**
 * Shared client constants, utility helpers, and typed `PwaStorageHost` interface
 * used across all decomposed TiddlyPWA client modules under `src/client/`.
 */

import type { BlobLruCache } from './blob_cache.ts';
import type { KeyEnvelopeV2, PrfKeySlot } from './crypto_envelope.ts';
import type { IdbStore, PrimarySyncServerRecord, TiddlerIdbRecord } from '../storage/idb-store.ts';
import type { BroadcastEvent, SseClient, TabCoordinator } from '../sync/tab-coord.ts';
import type { Tw5Global, Tw5Tiddler, Tw5Wiki } from '../tw5/tw5-bridge.ts';

export const SW_PROTOCOL_VERSION = 3;

export const KNOWN_ERRORS: Record<string, string> = {
	EAUTH: 'Wrong password, salt, and/or sync token',
	EPROTO: 'Protocol incompatibility',
	EDEVICEREVOKED: 'This device has been revoked (EDEVICEREVOKED)',
	ETARGETDEVICEREVOKED:
		'The browser requesting pairing used a previously revoked device ID. Refresh or retry pairing on that browser (ETARGETDEVICEREVOKED)',
	EDEVICEUNREGISTERED: 'This browser needs approval from a signed-in device before it can sync (EDEVICEUNREGISTERED)',
	ESTEPUPREQUIRED: 'Vault step-up verification is required for this action (ESTEPUPREQUIRED)',
	ETIMESYNC: 'Device clock is out of sync with the server (ETIMESYNC)',
	EREPLAY: 'Request replay detected (EREPLAY)',
	EUPGRADEREQUIRED: 'App update required to sync with this server (EUPGRADEREQUIRED)',
	EPAIRINGREQUIRED:
		'This browser must be paired from a signed-in device or an Admin Pair Link before syncing (EPAIRINGREQUIRED)',
	EFORBIDDEN: 'Operation forbidden on this server (EFORBIDDEN)',
	ETOOLARGE: 'Upload rejected: payload exceeds the server size limit (ETOOLARGE)',
};

export const PROTECTED_APP_PLUGIN_TITLES = new Set<string>([
	'$:/core',
	'$:/plugins/mblackman/tiddlypwa',
	'$:/plugins/mblackman/web-app-manifest',
	'$:/plugins/valpackett/tiddlypwa',
	'$:/plugins/valpackett/web-app-manifest',
	'$:/library/sjcl.js',
]);

export const TRASH_BINARY_MAX_BYTES = 512 * 1024;
export const DEFAULT_TRASH_RETENTION_DAYS = 30;
export const MAX_TRASH_RETENTION_DAYS = 90;
export const TRASH_DAY_MS = 24 * 60 * 60 * 1000;
export const PRESERVE_DRAFTS_SESSION_KEY = 'tiddlypwa:preserve-drafts';
export const LOCKED_REASON_SESSION_KEY = 'tiddlypwa:locked-reason';
export const MANUAL_LOCK_SESSION_KEY = 'tiddlypwa:manual-lock-required';
export const DEVICE_REVOKED_STORAGE_KEY = 'tiddlypwa:device-revoked';
export function getManualLockStorageKey(scopePath: string): string {
	return `${MANUAL_LOCK_SESSION_KEY}:${scopePath || '/'}`;
}
export function getDeviceRevokedStorageKey(scopePath: string): string {
	return `${DEVICE_REVOKED_STORAGE_KEY}:${scopePath || '/'}`;
}
export const KEEPALIVE_MAX_BYTES = 60 * 1024;
export const WAKE_LOCK_BULK_SYNC_THRESHOLD = 20;

export const utfenc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : (null as unknown as TextEncoder);

export function isEphemeralTitleForTrash(title: unknown): boolean {
	if (typeof title !== 'string' || !title) return true;
	return (
		title.startsWith('$:/temp/') ||
		title.startsWith('$:/state/') ||
		title.startsWith('$:/status/') ||
		title.startsWith("Draft of '")
	);
}

export function adb<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		req.onerror = (evt) => {
			if (typeof evt.preventDefault === 'function') {
				evt.preventDefault();
			}
			reject((evt.target as IDBRequest).error);
		};
		req.onsuccess = (evt) => resolve((evt.target as IDBRequest<T>).result);
	});
}

/**
 * Async generator over an IndexedDB cursor request.
 * WARNING: DO NOT INTERMIX WITH OTHER AWAITS!
 */
export async function* adbiter<T = unknown>(
	req: IDBRequest<IDBCursorWithValue | null>,
): AsyncGenerator<T, void, unknown> {
	let res: (c: IDBCursorWithValue | null) => void = () => {};
	let rej: (err: unknown) => void = () => {};
	let cursor = await new Promise<IDBCursorWithValue | null>((resolve, reject) => {
		res = resolve;
		rej = reject;
		req.onerror = (evt) => rej((evt.target as IDBRequest).error);
		req.onsuccess = (evt) => res((evt.target as IDBRequest<IDBCursorWithValue | null>).result);
	});
	while (cursor) {
		yield cursor.value as T;
		const nextPromise = new Promise<IDBCursorWithValue | null>((resolve, reject) => {
			res = resolve;
			rej = reject;
		});
		cursor.continue();
		cursor = await nextPromise;
	}
}

export function formatBytes(bytes: number | null | undefined): string {
	if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 bytes';
	const sizes = ['bytes', '~KiB', '~MiB', '~GiB', '~TiB'];
	const i = Math.min(sizes.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(1024))));
	return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + sizes[i];
}

export function arrayEq(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean {
	const av = a instanceof Uint8Array
		? a
		: ArrayBuffer.isView(a)
		? new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
		: new Uint8Array(a);
	const bv = b instanceof Uint8Array
		? b
		: ArrayBuffer.isView(b)
		? new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
		: new Uint8Array(b);
	if (av.byteLength !== bv.byteLength) return false;
	return av.every((val, i) => val === bv[i]);
}

export function toBufferSource(data: ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
	if (data instanceof Uint8Array && data.buffer instanceof ArrayBuffer) {
		return data as Uint8Array<ArrayBuffer>;
	}
	if (ArrayBuffer.isView(data)) {
		const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
		copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
		return copy;
	}
	return new Uint8Array(data);
}

export function isCurrentUrl(url: string): boolean {
	try {
		const u = new URL(url, location.origin);
		return u.origin === location.origin && u.pathname === location.pathname;
	} catch (_e) {
		return url === `${location.origin}${location.pathname}${location.search}`;
	}
}

export function isDraftTiddler(tid: unknown): boolean {
	if (!tid || typeof tid !== 'object') return false;
	const t = tid as { isDraft?: () => boolean; fields?: Record<string, unknown>; [key: string]: unknown };
	if (typeof t.isDraft === 'function' && t.isDraft()) return true;
	const fields = (t.fields && typeof t.fields === 'object' ? t.fields : t) as Record<string, unknown>;
	if (fields['draft.of']) return true;
	if (typeof fields.title === 'string' && fields.title.startsWith("Draft of '")) return true;
	return false;
}

export function isSkinnyFields(fields: Record<string, unknown> | null | undefined): boolean {
	if (!fields || typeof fields !== 'object') return false;
	return Object.prototype.hasOwnProperty.call(fields, '_is_skinny') &&
		fields._is_skinny !== false &&
		fields._is_skinny !== undefined;
}

export class FetchError extends Error {
	override cause: unknown;
	constructor(cause: unknown) {
		super('fetch failed');
		this.cause = cause;
		this.name = 'FetchError';
	}
}

export interface Tw5RuntimeWiki extends Tw5Wiki {
	getTiddlers(options?: { includeSystem?: boolean }): string[];
	filterTiddlers(filter: string): string[];
	getTiddlersWithTag(tag: string): string[];
	isBinaryTiddler(title: string): boolean;
	findDraft?(title: string): string | undefined;
	addEventListener(type: string, listener: (changes: Record<string, unknown>) => void): void;
	removeEventListener?(type: string, listener: (changes: Record<string, unknown>) => void): void;
	readPluginInfo?(titles: string[]): void;
	registerPluginTiddlers?(pluginType: string | null, titles?: string[]): void;
	unpackPluginTiddlers?(): void;
	renderTiddler?(outputType: string, title: string): string;
	renderText?(outputType: string, textType: string, text: string, options?: Record<string, unknown>): string;
	getTiddlerData?(title: string, defaultData?: Record<string, unknown>): Record<string, unknown>;
	compileFilter?(filter: string): unknown;
	getTiddlerAsJson?(title: string): string;
	setText?(title: string, field?: string, index?: string, value?: string): void;
}

export interface Tw5Runtime extends Tw5Global {
	wiki: Tw5RuntimeWiki;
	rootWidget: {
		addEventListener(type: string, listener: (evt: Record<string, unknown>) => void): void;
		dispatchEvent(evt: Record<string, unknown>): boolean;
	};
	notifier: {
		display(title: string, options?: Record<string, unknown>): void;
	};
	modal: {
		display(title: string, options?: Record<string, unknown>): void;
	};
	hooks: {
		invokeHook(name: string, ...args: unknown[]): unknown;
	};
	utils: Tw5Global['utils'] & {
		Logger: new (name: string) => { log: (...args: unknown[]) => void; alert: (...args: unknown[]) => void };
		parseDate: (str: string) => Date | null;
		parseStringArray: (str: unknown) => string[];
		stringifyList: (list: string[]) => string;
		stringifyDate: (d: Date) => string;
		htmlEncode: (s: string) => string;
		addClass: (el: Element, cls: string) => void;
		removeClass: (el: Element, cls: string) => void;
	};
}

let activeTw: Tw5Runtime | null = null;

export function setTw(tw: Tw5Runtime | null): void {
	activeTw = tw;
}

export function getTw(): Tw5Runtime {
	return activeTw ?? (globalThis as unknown as { $tw: Tw5Runtime }).$tw;
}

export interface BlobRegistryEntry {
	rawBytes: Uint8Array<ArrayBuffer>;
	mimeType: string;
	sha256B64: string;
}

export interface BlobCacheEntry {
	blobUrl: string;
	rawBytes: Uint8Array<ArrayBuffer>;
	mimeType: string;
	sha256B64: string;
	title: string;
}

export interface MergeEngineLike {
	mergeTiddler: (
		base: Record<string, unknown> | null,
		local: Record<string, unknown> | null,
		remote: Record<string, unknown> | null,
	) => {
		kind?: string;
		deleteSide?: string | null;
		conflictingFields?: string[];
		autoMergedFields?: string[];
		merged?: Record<string, unknown>;
	};
}

export interface DeviceIdentity {
	deviceId: string;
	keyPair: CryptoKeyPair;
	publicKeySpkiB64: string;
	deviceName?: string;
	name?: string;
	platform: string;
	createdAt?: number | string;
}

export interface BiometricSessionRecord {
	mode: 'biometric_prf';
	version?: number;
	slotId?: string;
	credId: ArrayBuffer | Uint8Array;
	prfSalt: Uint8Array<ArrayBuffer> | ArrayBuffer;
	iv: Uint8Array<ArrayBuffer> | ArrayBuffer;
	ciphertext: ArrayBuffer;
	slot?: PrfKeySlot;
	rpId?: string;
	createdAt?: Date;
}

export interface ConflictMeta {
	kind?: string;
	deleteSide?: string | null;
	conflictingFields?: string[];
	autoMergedFields?: string[];
	base?: Record<string, unknown> | null;
	local?: Record<string, unknown> | null;
	remote?: Record<string, unknown> | null;
}

export interface WakeLockControllerLike {
	setPinned?(pinned: boolean): Promise<void>;
	setReasonActive?(reason: string, active: boolean): Promise<void>;
	withWakeLock?<T>(reason: string, fn: () => Promise<T>): Promise<T>;
	acquireWakeLock?(reason: string): Promise<boolean>;
	releaseWakeLock?(reason: string): Promise<void>;
	destroy(): Promise<void>;
}

export interface VaultLockControllerLike {
	start(): void;
	stop(): void;
	configure?(cfg: Record<string, unknown>): void;
	updateConfig?(cfg: Record<string, unknown>): void;
	recordActivity(opts?: { remote?: boolean; at?: number }): void;
}

export interface BootstrapModalLike {
	showModal(): void;
	showModalDelayed(ms: number): void;
	close(): void;
	setProgress(val: number | null, text?: string): void;
	setFeedback(html: string): void;
	setBody(html: string): void;
	setFresh(): void;
	showForm(disabled?: boolean): void;
	hideForm(): void;
	showGiveUpButtonDelayed(ms: number, cb: () => void): void;
	abortGiveUpButton(): void;
	enableRecoveryKeyOption(): void;
	setPairedNotice(html: string): void;
	setIosInstallNotice?(html: string): void;
	setTrustDeviceDefault?(checked: boolean): void;
	setTrustDeviceVisible?(visible: boolean): void;
	isTrustDeviceChecked?(): boolean;
	enablePairWithExistingDevice?(onClick: () => void): void;
	showPairingPanel?(opts: Record<string, unknown>): void;
	hidePairingPanel?(opts?: { showForm?: boolean }): void;
	updateTokenValue?(value: string, locked?: boolean): void;
	getTokenValue?(): string;
	addTokenInput(
		onChange: (evt: { target: { value: string } }) => void,
		initial?: string | null,
		locked?: boolean,
	): void;
	setSaltValidator(fn: (raw: string) => string): void;
	addSaltInput(onChange: (evt: { target: { value: string } }) => void): void;
	formSubmitted(): Promise<string>;
	isRecoveryMode?(): boolean;
	showBiometricPrompt(onBio: () => Promise<void>, onFallback: () => void): void;
	clearBiometricPrompt(): void;
	[key: string]: unknown;
}

/**
 * Shared interface representing `PWAStorage` state & cross-module entry points.
 * Every domain module under `src/client/` accepts `host: PwaStorageHost`.
 */
export interface PwaStorageHost {
	wiki: Tw5RuntimeWiki;
	db: IDBDatabase | null | undefined;
	store: IdbStore | null;
	ready: boolean;
	isSyncing: boolean;
	wantResync: boolean;
	hadFetchError: boolean;
	wrappedSaverHandler: boolean;
	bootReleased: boolean;
	modal?: BootstrapModalLike;
	logger: { log: (...args: unknown[]) => void; alert: (...args: unknown[]) => void };

	// Crypto keys & envelope state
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
	pendingBiometricStep2?: Record<string, unknown> | null;
	_pendingPairingTicket?: string | null;
	_lastPairingTicket?: string | null;
	_lastPairingTicketExpiresAt?: number;
	_serverClockOffsetMs?: number;
	syncAbort?: AbortController;

	// Collections & caches
	tiddlersInFile: Set<string>;
	initialBundledPluginTitles: Set<string>;
	_pendingIdbWrites: Set<Promise<unknown>>;
	modifiedQueue: Set<string>;
	deletedQueue: Set<string>;
	ackedPatchIds: Set<string>;
	appliedPatchIds: Set<string>;
	blobRegistry: Map<string, BlobRegistryEntry>;
	titleBlobUrls: Map<string, string>;
	savedBlobSha: Map<string, string>;
	blobCache: BlobLruCache<BlobCacheEntry>;
	binaryByteSizes: Map<string, number>;
	titleToHashB64: Map<string, string>;
	hashB64ToTitle: Map<string, string>;
	titleToHashBuf: Map<string, ArrayBuffer>;
	syncedRuleSchedules: Map<string, string>;
	ruleSchedulesLoaded: boolean;
	syncedWatchers: Map<string, string>;
	watchersLoaded: boolean;
	_registeredDeviceServers: Set<string>;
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

	// Status & timers
	lastSyncError: string;
	lastServerCount: number;
	lastUnsyncedCount: number;
	unreadPushCount: number;
	startedMonitor?: boolean;
	monitorUsingHalftoken?: boolean;
	isRealtimeLeader: boolean;
	realtimeState: string;
	_isLockingVault: boolean;
	storageInfoTimer: ReturnType<typeof setTimeout> | null;
	syncTimer: ReturnType<typeof setTimeout> | null;
	unsyncedRefreshTimer?: ReturnType<typeof setTimeout> | null;
	broadcastBatchTimer?: ReturnType<typeof setTimeout> | null;
	_pendingBroadcastTitles?: Set<string>;
	_pendingBroadcastDeleted?: Set<string>;
	_syncDeferStartMs?: number;
	_learnedPushMaxDecodedBytes?: Map<string, number>;
	wakeTimer?: ReturnType<typeof setTimeout>;
	visibilityTimer?: ReturnType<typeof setTimeout>;
	tabChangesReflTimer?: ReturnType<typeof setTimeout>;
	ruleSyncTimer?: ReturnType<typeof setTimeout>;
	watcherSyncTimer?: ReturnType<typeof setTimeout>;
	realtimePullTimer: ReturnType<typeof setTimeout> | null;

	// Controllers & dependencies
	mergeEngine: MergeEngineLike | null;
	tabCoord: TabCoordinator | null;
	tabCoordUnsub: (() => void) | null;
	tabCoordClientId: string;
	sseClient: SseClient | null;
	vaultLock: VaultLockControllerLike | null;
	wakeLock: WakeLockControllerLike | null;
	afterSyncOnceHook?: () => void;

	// Cross-module methods
	releaseBoot(): void;
	isReady(): boolean;
	getScopePath(): string;
	getPushDbName(): string;
	getScopedCacheName(): string;
	openPushDb(): Promise<IDBDatabase>;
	deleteDatabaseSafe(name: string, blockedTimeoutMs?: number): Promise<void>;
	titlehash(title: string): Promise<ArrayBuffer>;
	enckey(thash: ArrayBuffer | ArrayBufferView): CryptoKey;
	registerTitleHash(title: string, thash: ArrayBuffer, b64: string): void;
	trackIdbWrite<T>(promise: Promise<T>): Promise<T>;
	drainPendingWrites(): Promise<void>;
	flushLocalWrites(timeoutMs?: number): Promise<boolean | void>;
	firstChange(): Promise<void>;

	// Storage accessors
	getPrimarySyncServer(): Promise<PrimarySyncServerRecord | null>;
	getSyncServers(): Promise<PrimarySyncServerRecord[]>;
	putPrimarySyncServer(server: PrimarySyncServerRecord): Promise<void>;
	deletePrimarySyncServer(): Promise<void>;
	getSessionRecord(): Promise<Record<string, unknown> | null>;
	putSessionRecord(record: Record<string, unknown>): Promise<void>;
	clearSessionRecord(): Promise<void>;
	getBlobRecord(
		thash: ArrayBuffer | ArrayBufferView,
	): Promise<{ sbiv: ArrayBuffer | Uint8Array; sbct: ArrayBuffer | Uint8Array } | null>;
	putBlobRecord(
		thash: ArrayBuffer | ArrayBufferView,
		sbiv: ArrayBuffer | Uint8Array,
		sbct: ArrayBuffer | Uint8Array,
	): Promise<void>;
	saveMetadata(): Promise<void>;

	// Crypto & session
	deriveKeysFromBasebits(basebits: Uint8Array | ArrayBuffer): Promise<void>;
	persistTrustedDeviceSession?(opts?: { silent?: boolean }): Promise<boolean>;
	withStepUpBasebits?<T>(reason: string, fn: (basebits: Uint8Array<ArrayBuffer>) => Promise<T>): Promise<T | null>;
	reflectCryptoStatus(): void;
	reflectPrfSlots(): Promise<void>;
	updatePairUrl(opts?: { mintTicket?: boolean }): Promise<void>;
	persistPushKeyForServiceWorker(): Promise<void>;
	lockVault(opts?: { reason?: string; fromBroadcast?: boolean }): Promise<void>;
	initialRead(): Promise<boolean>;

	// Blobs & storage telemetry
	isBinaryContentType(type: unknown): boolean;
	isLazyBlobEnabled(): boolean;
	getLazyBlobThresholdBytes(): number;
	estimateRecordBodyBytes(tid: Record<string, unknown>, record?: Partial<TiddlerIdbRecord>): number;
	shouldLazyLoadRecord(tid: Record<string, unknown>, record?: Partial<TiddlerIdbRecord>): boolean;
	registerBinaryBlob(
		title: string | null,
		decryptedBuf: ArrayBuffer | Uint8Array,
		mimeType?: string,
		cacheKey?: string | null,
	): Promise<string>;
	bindBlobTitle(title: string, blobUrl: string): void;
	releaseBlobForTitle(title: string): void;
	revokeBlobUrlIfUnreferenced(blobUrl: string): void;
	revokeTempBlob(tid: Record<string, unknown> | null | undefined): void;
	hydrateAllSkinnyBlobs(titles?: string[]): Promise<{ hydratedTitles: string[]; count: number }>;
	hydrateWikiBlobsTemporarily<T>(fn: () => T): T;
	exportSingleFile(variables?: Record<string, unknown>): Promise<void>;
	ensureSaverHydrationWrapper(): void;
	_fetchMissingBodyFromServer(
		thash: ArrayBuffer,
		b64thash: string,
	): Promise<{ sbiv: ArrayBuffer; sbct: ArrayBuffer } | null>;
	reflectStorageInfo(immediate?: boolean): void;
	getStorageStats(): Promise<Record<string, unknown>>;

	// Conflicts & tiddler crypto
	getMergeEngine(): MergeEngineLike | null;
	isRecordCleanlySynced(existing: Record<string, unknown> | null | undefined): boolean;
	captureBaseEnc(
		existing: Record<string, unknown> | null | undefined,
		existingBlob?: { sbiv?: ArrayBuffer | Uint8Array; sbct?: ArrayBuffer | Uint8Array } | null,
	): {
		iv: Uint8Array | ArrayBuffer;
		ct: ArrayBuffer | Uint8Array;
		sbiv?: Uint8Array | ArrayBuffer;
		sbct?: ArrayBuffer | Uint8Array;
	} | undefined;
	decryptBaseAncestor(record: Record<string, unknown>): Promise<Record<string, unknown> | null>;
	pruneBaseAncestor(title: string): Promise<void>;
	encryptTiddlerFields(fields: Record<string, unknown> | Tw5Tiddler, thash: ArrayBuffer): Promise<{
		iv: Uint8Array<ArrayBuffer>;
		ct: ArrayBuffer;
		sbiv?: Uint8Array<ArrayBuffer>;
		sbct?: ArrayBuffer;
	}>;
	parseEncryptedTiddler(
		rec: { thash: ArrayBuffer | ArrayBufferView; iv: Uint8Array | ArrayBuffer; ct: ArrayBuffer | Uint8Array },
	): Promise<Record<string, unknown>>;
	decryptRawTiddler(
		record: Record<string, unknown> | null | undefined,
		opts?: { registerForTitle?: boolean },
	): Promise<Record<string, unknown> | null>;
	tiddlersAreEqual(
		a: Record<string, unknown>,
		b: Record<string, unknown>,
		opts?: { checkDraftTitle?: boolean },
	): boolean;
	formatConflictTitle(baseTitle: string, date: Date | string | number): string;
	createConflictTiddler(
		sourceTid: Record<string, unknown>,
		originalTitle: string,
		source: string,
		date: Date | string | number,
		conflictMeta?: ConflictMeta | null,
	): Tw5Tiddler;
	updateConflictCount(broadcast?: boolean): void;
	recordAutoMerge(title: string): void;
	checkDraftCollision(title: string, fullTid: Record<string, unknown>, mtime?: Date): boolean;
	_loadTiddler(title: string): Promise<Record<string, unknown> | null>;
	_saveTiddler(tiddler: Tw5Tiddler): Promise<unknown>;

	// Plugins
	isBundledRuntimeTiddler(title: string, tiddler?: Tw5Tiddler | null): boolean;
	mirrorBootPluginRecord(
		record: Record<string, unknown>,
		title?: string,
		opts?: { skipSnapshot?: boolean },
	): Promise<void>;
	removeBootPluginRecordByThash(thash: ArrayBuffer | ArrayBufferView): Promise<void>;
	getRemovedBundledPluginTitles(): string[];
	syncRemovedBaseToPluginsDb(explicitList?: string[]): Promise<void>;
	schedulePluginSnapshot?(reason: string, title?: string, opts?: { delayMs?: number; broadcast?: boolean }): void;
	flushPendingPluginSnapshot?(): Promise<void>;
	cancelPendingPluginSnapshot?(): void;
	reconcileBootPluginRecords?(
		liveBootRecords: Array<{
			title: string;
			b64thash: string;
			record: {
				thash: ArrayBuffer | ArrayBufferView;
				iv: ArrayBuffer | ArrayBufferView;
				ct: ArrayBuffer | ArrayBufferView;
				sbiv?: ArrayBuffer | ArrayBufferView;
				sbct?: ArrayBuffer | ArrayBufferView;
			};
		}>,
	): Promise<{ repairedTitles: string[]; prunedCount: number }>;
	reflectPluginStatus(preloadedSnapshots?: unknown[]): Promise<void>;
	applyPendingPrebootRecovery(): Promise<void>;

	// PWA / Push / Watchers / Devices / Sync / Tabs
	ensureTabCoordinator(): TabCoordinator | null;
	broadcastTabEvent(event: BroadcastEvent): boolean;
	isRealtimeSyncEnabled(): boolean;
	setRealtimeStatus(state: string, statusText: string, opts?: { broadcast?: boolean }): void;
	startRealtimeMonitor(): void;
	stopRealtimeMonitor(reasonState?: string): void;
	_startRealtimeMonitor(): Promise<void>;
	ensureDeviceRegistered(server: PrimarySyncServerRecord): Promise<void>;
	ensureLocalDeviceIdentity(): Promise<DeviceIdentity>;
	buildSignedDeviceHeaders(opts: {
		method: string;
		url: string;
		op: string;
		bodyStr?: string;
		stepUpDek?: Uint8Array<ArrayBuffer> | null;
	}): Promise<Record<string, string>>;
	handleDeviceRevoked(opts?: { wipeRequested?: boolean }): Promise<void> | void;
	handleUpgradeRequired?(): void;
	rpcToServer(
		server: PrimarySyncServerRecord,
		payload: Record<string, unknown>,
		opts?: boolean | {
			retriedDeviceAuth?: boolean;
			retriedTimeSync?: boolean;
			retriedReplay?: boolean;
			suppressRevokeOnDeviceRegister?: boolean;
			stepUpDek?: Uint8Array<ArrayBuffer> | null;
		},
	): Promise<Record<string, unknown>>;
	ensureInitialKeyEnvelopeUploaded(server: PrimarySyncServerRecord): Promise<void>;
	sync(all?: boolean, options?: { keepalive?: boolean }): Promise<void> | undefined;
	backgroundSync(): void;
	updateSyncUiStatus(opts?: {
		syncing?: boolean;
		error?: string;
		serverCount?: number;
		unsyncedCount?: number;
		state?: string;
		message?: string;
	}): string;
	refreshUnsyncedCount(overrides?: Record<string, unknown>): Promise<string>;
	scheduleRefreshUnsyncedCount?(delayMs?: number): void;
	queueTabBroadcast?(title: string, deleted?: boolean): void;
	flushTabBroadcasts?(): void;
	reflectSyncServers(): Promise<void>;
	reflectPushStatus(): Promise<void>;
	reflectSplashCache(): void;
	updateTrashCount(forceRecompute?: boolean): Promise<{ count: number; bytes: number }>;
	syncAppBadge(opts?: { clearUnreadPush?: boolean }): void;
	syncWakeLockPin(): void;
	markPreserveDraftsIfOpen(): void;
	scheduleNotificationRuleSync(delayMs?: number): void;
	syncNotificationRules(): Promise<void>;
	scheduleWatcherSync(): void;
	syncWatchers(): Promise<void>;
	refreshServerWatchers(): Promise<void>;
	applySingleWatcherPatchSpec(spec: Record<string, unknown>): Tw5Tiddler[];
	applyPendingWatcherPatches(pendingPatches: Array<Record<string, unknown>>): Promise<void>;
	drainPendingPushClicks(runAfterSync?: boolean): Promise<void>;
	drainPendingPushSnoozes(directEvent?: Record<string, unknown> | null): Promise<number>;
	drainStagedCaptures(): Promise<{ drainedCount: number; createdTitles: string[]; failedIds: string[] }>;
	scheduleAdhocNotification(paramObject?: Record<string, unknown>): Promise<void>;
	getServerSyncKey(server: PrimarySyncServerRecord | null | undefined): string;
	writeIdbInChunks<T>(
		items: readonly T[],
		writeItemFn: (store: IDBObjectStore, item: T) => void,
		chunkSize?: number,
	): Promise<number>;
	capturePluginSnapshot(reason: string): Promise<void>;
	openStartupStory(): void;
	initServiceWorker(): Promise<void>;
	initVaultLock(): void;
	syncVaultLockConfig?(): void;
	probeBiometricCapabilities(): Promise<'yes' | 'unknown' | 'no'>;
	stripExpiredLocalTrashPayloads(): Promise<number>;
	stageWebClipFromHashParam(rawValue: string, compressed: boolean): Promise<boolean>;
	verifyAuthWithServer(
		url: string,
		token: string,
	): Promise<{
		ok: boolean;
		reason?: string;
		error?: unknown;
		deviceRegistered?: boolean;
		pairingRequired?: boolean;
		deviceRevoked?: boolean;
		wipeRequested?: boolean;
	}>;
	unlockWithBiometrics(sessionRecord: BiometricSessionRecord): Promise<boolean>;
	unlockWithSyncedPrfSlots(prfSlots: PrfKeySlot[]): Promise<boolean>;
	missingFeaturesWarning(): [boolean, string];
	initDb(db: IDBDatabase, tx?: IDBTransaction | null, oldVersion?: number): void;
	_deleteTiddler(title: string): Promise<void>;
	getCaptureStore(): {
		stageCaptureItem?: (item: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<unknown>;
	} | null;
	getShareTarget(): {
		drainStagedCaptures?: (
			opts: Record<string, unknown>,
		) => Promise<{ drainedCount: number; createdTitles: string[]; failedIds: string[] }>;
	} | null;
	getOsLaunch(): {
		parseActionFromUrl?: (search: string) => string | null;
		captureActionFromLocation?: (g: unknown) => void;
		flushPending?: (tw: unknown) => Promise<void>;
	} | null;
	getTabCoordModule?(): {
		TabCoordinator?: typeof TabCoordinator;
		SseClient?: typeof SseClient;
	} | null;
}
