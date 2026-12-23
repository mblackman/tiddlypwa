/**
 * IndexedDB v2 storage layer for TiddlyPWA.
 *
 * Schema v2 (`tiddlypwa:<scopePathname>`):
 * - `metadata`: singleton record at key `'meta'`
 * - `session`: singleton record at key `'current'`
 * - `syncserver`: singleton primary sync server at key `'primary'`
 * - `tiddlers` (`keyPath: 'thash'`): encrypted metadata & small text bodies only (no inline `sbiv`/`sbct`)
 *   - indexes: `by_dirty` (`dirty`: `0 | 1`), `by_deleted` (`deleted`: `0 | 1`), `by_mtime` (`mtime`)
 * - `blobs` (`keyPath: 'thash'`): separate encrypted binary/large bodies `{ thash, sbiv, sbct, size }`
 */

export const WIKI_DB_VERSION = 3;
export const PLUGINS_DB_VERSION = 1;
export const META_KEY = 'meta';
export const SESSION_KEY = 'current';
export const DEVICE_KEY = 'current';
export const PRIMARY_SERVER_KEY = 'primary';

export const REQUIRED_WIKI_STORES = [
	'metadata',
	'session',
	'device',
	'syncserver',
	'tiddlers',
	'blobs',
] as const;

export interface WikiDeviceRecord {
	deviceId: string;
	keyPair: CryptoKeyPair;
	publicKeySpkiB64: string;
	deviceName: string;
	platform: string;
	createdAt: number;
}

export interface WikiMetadataRecord {
	salt?: Uint8Array;
	keyEnvelope?: unknown;
	keyEnvelopeVersion?: number;
	[key: string]: unknown;
}

export interface WikiSessionRecord {
	mode?: string;
	enckeys?: CryptoKey[];
	mackey?: CryptoKey;
	pushKey?: CryptoKey | null;
	deviceMetaKey?: CryptoKey | null;
	shareMetaKey?: CryptoKey | null;
	watcherSignKey?: CryptoKey | null;
	watcherPubKeyB64?: string | null;
	[key: string]: unknown;
}

export interface PrimarySyncServerRecord {
	url: string;
	token: string;
	lastSeq: number;
	lastSync?: Date | string;
	[key: string]: unknown;
}

export interface BaseEncSnapshot {
	iv: Uint8Array | ArrayBuffer;
	ct: Uint8Array | ArrayBuffer;
	sbiv?: Uint8Array | ArrayBuffer;
	sbct?: Uint8Array | ArrayBuffer;
}

export interface TiddlerIdbRecord {
	thash: Uint8Array;
	iv?: Uint8Array | ArrayBuffer;
	ct?: Uint8Array | ArrayBuffer;
	hasBlob?: boolean;
	blobSize?: number;
	mtime: Date;
	deleted: 0 | 1;
	dirty: 0 | 1;
	syncedSeq: number;
	baseMtime?: Date | null;
	baseEnc?: BaseEncSnapshot;
	oversizedError?: boolean;
}

export interface BlobIdbRecord {
	thash: Uint8Array;
	sbiv: Uint8Array | ArrayBuffer;
	sbct: Uint8Array | ArrayBuffer;
	size: number;
}

export interface TiddlerWithBlobRecord extends TiddlerIdbRecord {
	sbiv?: Uint8Array | ArrayBuffer;
	sbct?: Uint8Array | ArrayBuffer;
}

export interface StorageCounters {
	dirtyCount: number;
	oversizedCount: number;
	trashCount: number;
	trashBytes: number;
}

/**
 * Returns the normalized scope pathname shared by SW, push, capture, plugins, and wiki IDBs.
 */
export function getScopePathname(loc: { href?: string; pathname?: string } | undefined = globalThis.location): string {
	try {
		if (loc?.href) {
			return new URL('.', loc.href).pathname;
		}
	} catch (_e) {
		// Fall through to pathname normalization
	}
	const raw = typeof loc?.pathname === 'string' && loc.pathname.length > 0 ? loc.pathname : '/';
	if (raw.endsWith('/')) return raw;
	const idx = raw.lastIndexOf('/');
	return idx >= 0 ? raw.slice(0, idx + 1) : '/';
}

export function getWikiDbName(scopePath = getScopePathname()): string {
	return `tiddlypwa:${scopePath}`;
}

export function getPluginsDbName(scopePath = getScopePathname()): string {
	return `tiddlypwa-plugins:${scopePath}`;
}

export function getPushDbName(scopePath = getScopePathname()): string {
	return `tiddlypwa-push:${scopePath}`;
}

export function getCaptureDbName(scopePath = getScopePathname()): string {
	return `tiddlypwa-capture:${scopePath}`;
}

export function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

export function txComplete(tx: IDBTransaction): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
		tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
	});
}

export function attachVersionChangeHandler(
	db: IDBDatabase,
	onClose?: () => void,
): void {
	db.onversionchange = () => {
		try {
			db.close();
		} catch (_e) {
			// Ignore close errors during versionchange
		}
		try {
			onClose?.();
		} catch (_e) {
			// Ignore callback errors
		}
	};
}

export function deleteDatabaseSafe(
	name: string,
	blockedTimeoutMs = 3000,
	idbFactory: IDBFactory | undefined = globalThis.indexedDB,
): Promise<void> {
	return new Promise<void>((resolve) => {
		if (!idbFactory) return resolve();
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve();
		};
		try {
			const req = idbFactory.deleteDatabase(name);
			req.onsuccess = finish;
			req.onerror = finish;
			req.onblocked = () => {
				if (!timer) {
					timer = setTimeout(finish, blockedTimeoutMs);
				}
			};
		} catch (_e) {
			finish();
		}
	});
}

function toDate(val: unknown): Date {
	if (val instanceof Date) return Number.isFinite(val.getTime()) ? val : new Date(0);
	if (typeof val === 'number' || typeof val === 'string') {
		const d = new Date(val);
		if (Number.isFinite(d.getTime())) return d;
	}
	return new Date(0);
}

function toUint8Array(val: Uint8Array | ArrayBuffer): Uint8Array {
	return val instanceof Uint8Array ? val : new Uint8Array(val);
}

export function isV1RecordDirty(rec: Record<string, unknown>): boolean {
	const mtime = toDate(rec.mtime).getTime();
	const stateMap = rec.serverSyncState as Record<string, { syncedLocalMtime?: number | null }> | undefined;
	if (stateMap && typeof stateMap === 'object') {
		const entries = Object.values(stateMap);
		if (entries.length > 0) {
			return entries.some((entry) => entry?.syncedLocalMtime !== mtime);
		}
	}
	const baseMtimeRaw = rec.baseMtime;
	if (baseMtimeRaw === null || baseMtimeRaw === undefined) return true;
	const baseMs = toDate(baseMtimeRaw).getTime();
	return mtime !== baseMs;
}

function isTrashRecord(rec: TiddlerIdbRecord | null | undefined): boolean {
	return Boolean(rec && rec.deleted === 1 && rec.iv && rec.ct);
}

function trashRecordBytes(rec: TiddlerIdbRecord | null | undefined): number {
	if (!isTrashRecord(rec) || !rec) return 0;
	const ctLen = rec.ct ? rec.ct.byteLength : 0;
	const blobLen = rec.hasBlob ? (rec.blobSize || 0) : 0;
	return ctLen + blobLen;
}

function normalizeV1TiddlerToV2(
	raw: Record<string, unknown>,
): { tiddler: TiddlerIdbRecord; blob: BlobIdbRecord | null } {
	const thash = toUint8Array(raw.thash as Uint8Array | ArrayBuffer);
	const sbiv = raw.sbiv as Uint8Array | ArrayBuffer | undefined;
	const sbct = raw.sbct as Uint8Array | ArrayBuffer | undefined;
	const hasBlob = Boolean(sbiv && sbct);
	const blobSize = hasBlob && sbct ? sbct.byteLength : (typeof raw.blobSize === 'number' ? raw.blobSize : 0);
	const deleted: 0 | 1 = raw.deleted ? 1 : 0;
	const dirty: 0 | 1 = raw.dirty === 0 || raw.dirty === 1 ? (raw.dirty as 0 | 1) : (isV1RecordDirty(raw) ? 1 : 0);
	const mtime = toDate(raw.mtime);
	const baseMtime = raw.baseMtime === null || raw.baseMtime === undefined ? null : toDate(raw.baseMtime);
	const tiddler: TiddlerIdbRecord = {
		thash,
		...(raw.iv ? { iv: raw.iv as Uint8Array | ArrayBuffer } : {}),
		...(raw.ct ? { ct: raw.ct as Uint8Array | ArrayBuffer } : {}),
		...(hasBlob ? { hasBlob: true, blobSize } : {}),
		mtime,
		deleted,
		dirty,
		syncedSeq: typeof raw.syncedSeq === 'number' && Number.isInteger(raw.syncedSeq) && raw.syncedSeq >= 0
			? raw.syncedSeq
			: 0,
		baseMtime,
		...(raw.baseEnc ? { baseEnc: raw.baseEnc as BaseEncSnapshot } : {}),
	};
	const blob: BlobIdbRecord | null = hasBlob && sbiv && sbct ? { thash, sbiv, sbct, size: sbct.byteLength } : null;
	return { tiddler, blob };
}

/**
 * Applies the IndexedDB schema creation (v0 -> v2) or in-place migration (v1 -> v2)
 * inside an active `onupgradeneeded` transaction.
 */
export function upgradeWikiDb(db: IDBDatabase, tx: IDBTransaction, oldVersion: number): void {
	if (oldVersion < 1) {
		if (!db.objectStoreNames.contains('metadata')) db.createObjectStore('metadata');
		if (!db.objectStoreNames.contains('session')) db.createObjectStore('session');
		if (!db.objectStoreNames.contains('device')) db.createObjectStore('device');
		if (!db.objectStoreNames.contains('syncserver')) db.createObjectStore('syncserver');
		if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'thash' });
		const tiddlers = db.objectStoreNames.contains('tiddlers')
			? tx.objectStore('tiddlers')
			: db.createObjectStore('tiddlers', { keyPath: 'thash' });
		if (!tiddlers.indexNames.contains('by_dirty')) tiddlers.createIndex('by_dirty', 'dirty');
		if (!tiddlers.indexNames.contains('by_deleted')) tiddlers.createIndex('by_deleted', 'deleted');
		if (!tiddlers.indexNames.contains('by_mtime')) tiddlers.createIndex('by_mtime', 'mtime');
		return;
	}

	if (oldVersion < 2) {
		if (!db.objectStoreNames.contains('metadata')) db.createObjectStore('metadata');
		if (!db.objectStoreNames.contains('session')) db.createObjectStore('session');
		const syncserverStore = db.objectStoreNames.contains('syncserver')
			? tx.objectStore('syncserver')
			: db.createObjectStore('syncserver');
		const blobsStore = db.objectStoreNames.contains('blobs')
			? tx.objectStore('blobs')
			: db.createObjectStore('blobs', { keyPath: 'thash' });
		const tiddlersStore = db.objectStoreNames.contains('tiddlers')
			? tx.objectStore('tiddlers')
			: db.createObjectStore('tiddlers', { keyPath: 'thash' });

		if (!tiddlersStore.indexNames.contains('by_dirty')) tiddlersStore.createIndex('by_dirty', 'dirty');
		if (!tiddlersStore.indexNames.contains('by_deleted')) tiddlersStore.createIndex('by_deleted', 'deleted');
		if (!tiddlersStore.indexNames.contains('by_mtime')) tiddlersStore.createIndex('by_mtime', 'mtime');

		// 1. Collapse v1 autoIncrement `metadata` into singleton key 'meta'
		const metaStore = tx.objectStore('metadata');
		const metaCursorReq = metaStore.openCursor();
		let lastMeta: unknown = undefined;
		let hadMeta = false;
		metaCursorReq.onsuccess = () => {
			const cursor = metaCursorReq.result;
			if (cursor) {
				lastMeta = cursor.value;
				hadMeta = true;
				cursor.continue();
			} else if (hadMeta) {
				metaStore.clear();
				metaStore.put(lastMeta, META_KEY);
			}
		};

		// 2. Collapse v1 autoIncrement `session` into singleton key 'current'
		const sesStore = tx.objectStore('session');
		const sesCursorReq = sesStore.openCursor();
		let lastSession: unknown = undefined;
		let hadSession = false;
		sesCursorReq.onsuccess = () => {
			const cursor = sesCursorReq.result;
			if (cursor) {
				lastSession = cursor.value;
				hadSession = true;
				cursor.continue();
			} else if (hadSession) {
				sesStore.clear();
				sesStore.put(lastSession, SESSION_KEY);
			}
		};

		// 3. Migrate first active server from v1 `syncservers` -> v2 `syncserver` ('primary'), then drop `syncservers`
		if (db.objectStoreNames.contains('syncservers')) {
			const legacyServers = tx.objectStore('syncservers');
			const srvCursorReq = legacyServers.openCursor();
			let migratedServer: PrimarySyncServerRecord | null = null;
			srvCursorReq.onsuccess = () => {
				const cursor = srvCursorReq.result;
				if (cursor) {
					const val = cursor.value as Record<string, unknown> | undefined;
					if (!migratedServer && val && typeof val.url === 'string' && typeof val.token === 'string') {
						migratedServer = {
							url: val.url,
							token: val.token,
							lastSeq: 0,
							...(val.lastSync !== undefined ? { lastSync: val.lastSync as Date | string } : {}),
						};
					}
					cursor.continue();
				} else {
					if (migratedServer) {
						syncserverStore.put(migratedServer, PRIMARY_SERVER_KEY);
					}
					if (db.objectStoreNames.contains('syncservers')) {
						db.deleteObjectStore('syncservers');
					}
				}
			};
		}

		// 4. Cursor over v1 `tiddlers`: split inline blobs into `blobs`, normalize `deleted`/`dirty`, drop `serverSyncState`
		const tidCursorReq = tiddlersStore.openCursor();
		tidCursorReq.onsuccess = () => {
			const cursor = tidCursorReq.result;
			if (!cursor) return;
			const raw = cursor.value as Record<string, unknown>;
			if (raw && raw.thash) {
				const { tiddler, blob } = normalizeV1TiddlerToV2(raw);
				if (blob) {
					blobsStore.put(blob);
				}
				cursor.update(tiddler);
			}
			cursor.continue();
		};
	}

	if (oldVersion < 3) {
		if (!db.objectStoreNames.contains('device')) {
			db.createObjectStore('device');
		}
	}
}

/**
 * Ghost-safe check + read-only open of an existing IDB database without creating it.
 */
async function openExistingDbReadOnly(
	name: string,
	idbFactory: IDBFactory,
): Promise<IDBDatabase | null> {
	if (typeof idbFactory.databases === 'function') {
		try {
			const dbs = await idbFactory.databases();
			if (!dbs.some((d) => d.name === name)) return null;
		} catch (_e) {
			// Fall through to abort-on-upgrade check
		}
	}
	return await new Promise<IDBDatabase | null>((resolve) => {
		let abortedNew = false;
		try {
			const req = idbFactory.open(name);
			req.onupgradeneeded = (evt) => {
				if (evt.oldVersion === 0) {
					abortedNew = true;
					try {
						req.transaction?.abort();
					} catch (_e) {
						// ignore
					}
				}
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => resolve(abortedNew ? null : null);
		} catch (_e) {
			resolve(null);
		}
	});
}

async function copyLegacyPathDbToScope(
	legacyDb: IDBDatabase,
	targetDb: IDBDatabase,
): Promise<void> {
	const readAllFrom = async <T>(storeName: string): Promise<T[]> => {
		if (!legacyDb.objectStoreNames.contains(storeName)) return [];
		return await idbRequest(legacyDb.transaction(storeName, 'readonly').objectStore(storeName).getAll()) as T[];
	};

	const metas = await readAllFrom<WikiMetadataRecord>('metadata');
	const sessions = await readAllFrom<WikiSessionRecord>('session');
	const servers = legacyDb.objectStoreNames.contains('syncserver')
		? await readAllFrom<PrimarySyncServerRecord>('syncserver')
		: await readAllFrom<Record<string, unknown>>('syncservers');
	const rawTiddlers = await readAllFrom<Record<string, unknown>>('tiddlers');
	const rawBlobs = await readAllFrom<BlobIdbRecord>('blobs');

	const tx = targetDb.transaction(['metadata', 'session', 'syncserver', 'tiddlers', 'blobs'], 'readwrite');
	if (metas.length > 0) {
		tx.objectStore('metadata').put(metas[metas.length - 1], META_KEY);
	}
	if (sessions.length > 0) {
		tx.objectStore('session').put(sessions[sessions.length - 1], SESSION_KEY);
	}
	const firstSrv = servers.find((s) => s && typeof s.url === 'string' && typeof s.token === 'string');
	if (firstSrv) {
		tx.objectStore('syncserver').put(
			{
				url: firstSrv.url as string,
				token: firstSrv.token as string,
				lastSeq: typeof firstSrv.lastSeq === 'number' ? firstSrv.lastSeq : 0,
				...(firstSrv.lastSync !== undefined ? { lastSync: firstSrv.lastSync as Date | string } : {}),
			},
			PRIMARY_SERVER_KEY,
		);
	}
	const tidStore = tx.objectStore('tiddlers');
	const blobStore = tx.objectStore('blobs');
	for (const raw of rawTiddlers) {
		if (!raw || !raw.thash) continue;
		const { tiddler, blob } = normalizeV1TiddlerToV2(raw);
		tidStore.put(tiddler);
		if (blob) blobStore.put(blob);
	}
	for (const b of rawBlobs) {
		if (b && b.thash && b.sbiv && b.sbct) {
			blobStore.put(b);
		}
	}
	await txComplete(tx);
}

export interface IdbStoreOptions {
	scopePath?: string;
	legacyPath?: string;
	indexedDB?: IDBFactory;
	onVersionChange?: () => void;
}

export class IdbStore {
	readonly scopePath: string;
	readonly legacyPath: string;
	readonly dbName: string;
	#idbFactory: IDBFactory;
	#onVersionChange?: () => void;
	db: IDBDatabase | null = null;
	dirtyCount = 0;
	oversizedCount = 0;
	trashCount = 0;
	trashBytes = 0;
	countersHydrated = false;

	constructor(options: IdbStoreOptions = {}) {
		this.scopePath = options.scopePath ?? getScopePathname();
		this.legacyPath = options.legacyPath ??
			(typeof globalThis.location?.pathname === 'string' ? globalThis.location.pathname : this.scopePath);
		this.dbName = getWikiDbName(this.scopePath);
		this.#idbFactory = options.indexedDB ?? globalThis.indexedDB;
		this.#onVersionChange = options.onVersionChange;
	}

	async open(): Promise<IDBDatabase> {
		if (this.db) return this.db;
		const idb = this.#idbFactory;
		if (!idb) throw new Error('IndexedDB is unavailable');

		// Check if we need a one-time migration from legacy `tiddlypwa:<location.pathname>` -> `tiddlypwa:<scopePath>`
		let legacyDbToMigrate: IDBDatabase | null = null;
		const legacyName = getWikiDbName(this.legacyPath);
		if (legacyName !== this.dbName) {
			const existingScoped = await openExistingDbReadOnly(this.dbName, idb);
			if (existingScoped) {
				existingScoped.close();
			} else {
				legacyDbToMigrate = await openExistingDbReadOnly(legacyName, idb);
			}
		}

		const openV2 = (): Promise<IDBDatabase> =>
			new Promise<IDBDatabase>((resolve, reject) => {
				const req = idb.open(this.dbName, WIKI_DB_VERSION);
				req.onupgradeneeded = (evt) => {
					const upgradeDb = req.result;
					const upgradeTx = req.transaction!;
					upgradeWikiDb(upgradeDb, upgradeTx, evt.oldVersion);
				};
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => reject(req.error);
			});

		let db = await openV2();
		const missingStore = REQUIRED_WIKI_STORES.some((s) => !db.objectStoreNames.contains(s));
		if (missingStore) {
			db.close();
			await deleteDatabaseSafe(this.dbName, 3000, idb);
			db = await openV2();
		}

		if (legacyDbToMigrate) {
			try {
				await copyLegacyPathDbToScope(legacyDbToMigrate, db);
			} finally {
				legacyDbToMigrate.close();
			}
			await deleteDatabaseSafe(legacyName, 1500, idb);
		}

		attachVersionChangeHandler(db, () => {
			if (this.db === db) {
				this.db = null;
			}
			this.#onVersionChange?.();
		});
		this.db = db;
		return db;
	}

	close(): void {
		if (this.db) {
			try {
				this.db.close();
			} catch (_e) {
				// ignore
			}
			this.db = null;
		}
	}

	#requireDb(): IDBDatabase {
		if (!this.db) throw new Error('IdbStore is not open');
		return this.db;
	}

	async getMetadata(): Promise<WikiMetadataRecord | null> {
		const db = this.#requireDb();
		const val = await idbRequest(db.transaction('metadata', 'readonly').objectStore('metadata').get(META_KEY));
		return (val as WikiMetadataRecord | undefined) ?? null;
	}

	async putMetadata(meta: WikiMetadataRecord): Promise<void> {
		const db = this.#requireDb();
		const tx = db.transaction('metadata', 'readwrite');
		tx.objectStore('metadata').put(meta, META_KEY);
		await txComplete(tx);
	}

	async getSession(): Promise<WikiSessionRecord | null> {
		const db = this.#requireDb();
		const val = await idbRequest(db.transaction('session', 'readonly').objectStore('session').get(SESSION_KEY));
		return (val as WikiSessionRecord | undefined) ?? null;
	}

	async putSession(session: WikiSessionRecord): Promise<void> {
		const db = this.#requireDb();
		const tx = db.transaction('session', 'readwrite');
		tx.objectStore('session').put(session, SESSION_KEY);
		await txComplete(tx);
	}

	async clearSession(): Promise<void> {
		const db = this.#requireDb();
		const tx = db.transaction('session', 'readwrite');
		tx.objectStore('session').clear();
		await txComplete(tx);
	}

	async getDevice(): Promise<WikiDeviceRecord | null> {
		const db = this.#requireDb();
		if (!db.objectStoreNames.contains('device')) return null;
		const val = await idbRequest(db.transaction('device', 'readonly').objectStore('device').get(DEVICE_KEY));
		return (val as WikiDeviceRecord | undefined) ?? null;
	}

	async putDevice(device: WikiDeviceRecord): Promise<void> {
		const db = this.#requireDb();
		const tx = db.transaction('device', 'readwrite');
		tx.objectStore('device').put(device, DEVICE_KEY);
		await txComplete(tx);
	}

	async clearDevice(): Promise<void> {
		const db = this.#requireDb();
		if (!db.objectStoreNames.contains('device')) return;
		const tx = db.transaction('device', 'readwrite');
		tx.objectStore('device').clear();
		await txComplete(tx);
	}

	async getPrimaryServer(): Promise<PrimarySyncServerRecord | null> {
		const db = this.#requireDb();
		const val = await idbRequest(
			db.transaction('syncserver', 'readonly').objectStore('syncserver').get(PRIMARY_SERVER_KEY),
		);
		return (val as PrimarySyncServerRecord | undefined) ?? null;
	}

	async putPrimaryServer(server: PrimarySyncServerRecord): Promise<void> {
		const db = this.#requireDb();
		const tx = db.transaction('syncserver', 'readwrite');
		tx.objectStore('syncserver').put(server, PRIMARY_SERVER_KEY);
		await txComplete(tx);
	}

	async deletePrimaryServer(): Promise<void> {
		const db = this.#requireDb();
		const tx = db.transaction('syncserver', 'readwrite');
		tx.objectStore('syncserver').delete(PRIMARY_SERVER_KEY);
		await txComplete(tx);
	}

	async getTiddler(thash: Uint8Array): Promise<TiddlerIdbRecord | null> {
		const db = this.#requireDb();
		const rec = await idbRequest(
			db.transaction('tiddlers', 'readonly').objectStore('tiddlers').get(thash as BufferSource),
		);
		return (rec as TiddlerIdbRecord | undefined) ?? null;
	}

	async getBlob(thash: Uint8Array): Promise<BlobIdbRecord | null> {
		const db = this.#requireDb();
		const rec = await idbRequest(
			db.transaction('blobs', 'readonly').objectStore('blobs').get(thash as BufferSource),
		);
		return (rec as BlobIdbRecord | undefined) ?? null;
	}

	async getTiddlerWithBlob(thash: Uint8Array): Promise<TiddlerWithBlobRecord | null> {
		const db = this.#requireDb();
		const tx = db.transaction(['tiddlers', 'blobs'], 'readonly');
		const tidReq = tx.objectStore('tiddlers').get(thash as BufferSource);
		const blobReq = tx.objectStore('blobs').get(thash as BufferSource);
		const [tid, blob] = await Promise.all([idbRequest(tidReq), idbRequest(blobReq)]) as [
			TiddlerIdbRecord | undefined,
			BlobIdbRecord | undefined,
		];
		if (!tid) return null;
		return blob ? { ...tid, sbiv: blob.sbiv, sbct: blob.sbct } : { ...tid };
	}

	async putBlob(thash: Uint8Array, sbiv: Uint8Array | ArrayBuffer, sbct: Uint8Array | ArrayBuffer): Promise<void> {
		const db = this.#requireDb();
		const tx = db.transaction(['tiddlers', 'blobs'], 'readwrite');
		const blobRec: BlobIdbRecord = { thash, sbiv, sbct, size: sbct.byteLength };
		tx.objectStore('blobs').put(blobRec);
		const tidStore = tx.objectStore('tiddlers');
		const getReq = tidStore.get(thash as BufferSource);
		getReq.onsuccess = () => {
			const existing = getReq.result as TiddlerIdbRecord | undefined;
			if (existing) {
				existing.hasBlob = true;
				existing.blobSize = sbct.byteLength;
				tidStore.put(existing);
			}
		};
		await txComplete(tx);
	}

	#applyCounterDelta(prev: TiddlerIdbRecord | null | undefined, next: TiddlerIdbRecord | null | undefined): void {
		if (!this.countersHydrated) return;
		const prevDirty = prev?.dirty === 1 ? 1 : 0;
		const nextDirty = next?.dirty === 1 ? 1 : 0;
		this.dirtyCount = Math.max(0, this.dirtyCount + (nextDirty - prevDirty));

		const prevOversized = prev?.dirty === 1 && prev?.oversizedError === true ? 1 : 0;
		const nextOversized = next?.dirty === 1 && next?.oversizedError === true ? 1 : 0;
		this.oversizedCount = Math.max(0, this.oversizedCount + (nextOversized - prevOversized));

		const prevTrash = isTrashRecord(prev) ? 1 : 0;
		const nextTrash = isTrashRecord(next) ? 1 : 0;
		this.trashCount = Math.max(0, this.trashCount + (nextTrash - prevTrash));
		this.trashBytes = Math.max(0, this.trashBytes + (trashRecordBytes(next) - trashRecordBytes(prev)));
	}

	async deleteTiddlerRecord(thash: Uint8Array): Promise<void> {
		const db = this.#requireDb();
		const tx = db.transaction(['tiddlers', 'blobs'], 'readwrite');
		const tidStore = tx.objectStore('tiddlers');
		const blobStore = tx.objectStore('blobs');
		let prev: TiddlerIdbRecord | undefined;
		if (this.countersHydrated) {
			const getReq = tidStore.get(thash as BufferSource);
			getReq.onsuccess = () => {
				prev = getReq.result as TiddlerIdbRecord | undefined;
				tidStore.delete(thash as BufferSource);
				blobStore.delete(thash as BufferSource);
			};
		} else {
			tidStore.delete(thash as BufferSource);
			blobStore.delete(thash as BufferSource);
		}
		await txComplete(tx);
		this.#applyCounterDelta(prev, null);
	}

	/**
	 * Streams all records from `tiddlers` ONLY (zero binary blobs loaded!) via a cursor,
	 * hydrating `dirtyCount`, `trashCount`, and `trashBytes` in a single pass.
	 */
	async streamTiddlersAndHydrateCounters(
		onRecord?: (rec: TiddlerIdbRecord) => void,
	): Promise<{ live: TiddlerIdbRecord[]; deleted: TiddlerIdbRecord[]; counters: StorageCounters }> {
		const db = this.#requireDb();
		const live: TiddlerIdbRecord[] = [];
		const deleted: TiddlerIdbRecord[] = [];
		let dirtyCount = 0;
		let oversizedCount = 0;
		let trashCount = 0;
		let trashBytes = 0;

		await new Promise<void>((resolve, reject) => {
			const tx = db.transaction('tiddlers', 'readonly');
			const req = tx.objectStore('tiddlers').openCursor();
			req.onsuccess = () => {
				const cursor = req.result;
				if (!cursor) return resolve();
				const rec = cursor.value as TiddlerIdbRecord;
				if (rec) {
					if (rec.dirty === 1) {
						dirtyCount++;
						if (rec.oversizedError === true) oversizedCount++;
					}
					if (rec.deleted === 1) {
						deleted.push(rec);
						if (isTrashRecord(rec)) {
							trashCount++;
							trashBytes += trashRecordBytes(rec);
						}
					} else {
						live.push(rec);
					}
					onRecord?.(rec);
				}
				cursor.continue();
			};
			req.onerror = () => reject(req.error);
		});

		this.dirtyCount = dirtyCount;
		this.oversizedCount = oversizedCount;
		this.trashCount = trashCount;
		this.trashBytes = trashBytes;
		this.countersHydrated = true;
		return { live, deleted, counters: { dirtyCount, oversizedCount, trashCount, trashBytes } };
	}

	/**
	 * O(dirty) indexed read of dirty tiddlers using `by_dirty` index (zero full-store scan).
	 */
	async getDirtyTiddlers(): Promise<TiddlerIdbRecord[]> {
		const db = this.#requireDb();
		const res = await idbRequest(
			db.transaction('tiddlers', 'readonly').objectStore('tiddlers').index('by_dirty').getAll(1),
		);
		return res as TiddlerIdbRecord[];
	}

	/**
	 * O(deleted) indexed read of deleted tiddlers using `by_deleted` index (zero full-store scan).
	 */
	async getDeletedTiddlers(): Promise<TiddlerIdbRecord[]> {
		const db = this.#requireDb();
		const res = await idbRequest(
			db.transaction('tiddlers', 'readonly').objectStore('tiddlers').index('by_deleted').getAll(1),
		);
		return res as TiddlerIdbRecord[];
	}

	async countDirtyFromIndex(): Promise<number> {
		const db = this.#requireDb();
		const count = await idbRequest(
			db.transaction('tiddlers', 'readonly').objectStore('tiddlers').index('by_dirty').count(1),
		);
		this.dirtyCount = count;
		return count;
	}

	async countTiddlers(): Promise<number> {
		const db = this.#requireDb();
		return await idbRequest(db.transaction('tiddlers', 'readonly').objectStore('tiddlers').count());
	}

	async hasAnyTiddlers(): Promise<boolean> {
		return (await this.countTiddlers()) > 0;
	}

	/**
	 * Reconciles committed push items in O(1) per item via read-modify-write in chunked transactions.
	 */
	async reconcileCommittedBatch(
		committed: Array<{ thash: Uint8Array; b64hash: string; mtime: Date; serverSeq: number }>,
		snapshotMap: Map<string, TiddlerIdbRecord>,
		chunkSize = 100,
	): Promise<void> {
		if (committed.length === 0) return;
		const db = this.#requireDb();
		for (let i = 0; i < committed.length; i += chunkSize) {
			const chunk = committed.slice(i, i + chunkSize);
			const tx = db.transaction('tiddlers', 'readwrite');
			const store = tx.objectStore('tiddlers');
			const deltas: Array<{ prev: TiddlerIdbRecord; next: TiddlerIdbRecord }> = [];
			for (const item of chunk) {
				const snap = snapshotMap.get(item.b64hash);
				if (!snap) continue;
				const req = store.get(item.thash as BufferSource);
				req.onsuccess = () => {
					const current = req.result as TiddlerIdbRecord | undefined;
					if (!current) return;
					const prevClone: TiddlerIdbRecord = { ...current };
					const oldMs = toDate(snap.mtime).getTime();
					const curMs = toDate(current.mtime).getTime();
					const unchangedDuringFetch = curMs === oldMs;
					current.syncedSeq = item.serverSeq;
					current.baseMtime = item.mtime;
					if (unchangedDuringFetch) {
						current.dirty = 0;
						delete current.baseEnc;
					} else if (!snap.deleted && snap.iv && snap.ct) {
						current.dirty = 1;
						current.baseEnc = { iv: snap.iv, ct: snap.ct };
					} else {
						current.dirty = 1;
						delete current.baseEnc;
					}
					store.put(current);
					deltas.push({ prev: prevClone, next: { ...current } });
				};
			}
			await txComplete(tx);
			for (const d of deltas) {
				this.#applyCounterDelta(d.prev, d.next);
			}
		}
	}
}
