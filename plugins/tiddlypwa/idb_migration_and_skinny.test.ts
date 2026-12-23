/// <reference lib="dom" />
import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { isV1RecordDirty, upgradeWikiDb } from '../../src/client/storage/idb-store.ts';
import {
	encryptTiddlerFields,
	initialRead,
	loadTiddlerImpl,
	parseEncryptedTiddler,
	saveTiddlerImpl,
} from '../../src/client/storage/tiddler-store.ts';
import {
	estimateRecordBodyBytes,
	hydrateAllSkinnyBlobs,
	isBinaryContentType,
	purgeBlobCache,
	registerBinaryBlob,
	shouldLazyLoadRecord,
	SKINNY_IMAGE_PLACEHOLDER_URI,
} from '../../src/client/blobs/blob-manager.ts';
import { BlobLruCache } from '../../src/client/shared/blob_cache.ts';
import { encodeBinaryBytes, encodeData } from '../../src/client/shared/encoding.ts';
import type { PwaStorageHost } from '../../src/client/shared/runtime.ts';

const EXPECTED_SKINNY_PLACEHOLDER_URI =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function makeMockUpgradeEnv(v1Seed: {
	tiddlers: Array<[string, Record<string, unknown>]>;
}) {
	const stores = new Map<string, Map<unknown, unknown>>();
	const indexes = new Map<string, Set<string>>();
	stores.set('metadata', new Map());
	stores.set('session', new Map());
	stores.set('syncservers', new Map());
	stores.set('tiddlers', new Map(v1Seed.tiddlers));
	indexes.set('tiddlers', new Set());

	const makeStoreHandle = (name: string) => {
		const map = stores.get(name)!;
		const idxSet = indexes.get(name) ?? new Set<string>();
		return {
			indexNames: { contains: (n: string) => idxSet.has(n) },
			createIndex: (n: string) => {
				idxSet.add(n);
				indexes.set(name, idxSet);
			},
			put: (val: unknown, key?: unknown) => {
				const rec = val as Record<string, unknown>;
				const k = key !== undefined
					? key
					: (rec?.thash instanceof Uint8Array ? Array.from(rec.thash).join(',') : rec?.thash);
				map.set(k, val);
			},
			clear: () => map.clear(),
			openCursor: () => {
				const entries = Array.from(map.entries());
				let i = 0;
				const req: { result: unknown; onsuccess: (() => void) | null } = { result: null, onsuccess: null };
				const step = () => {
					if (i >= entries.length) {
						req.result = null;
						req.onsuccess?.();
						return;
					}
					const [k, v] = entries[i++];
					req.result = {
						key: k,
						value: v,
						update: (nv: unknown) => map.set(k, nv),
						continue: () => queueMicrotask(step),
					};
					req.onsuccess?.();
				};
				queueMicrotask(step);
				return req;
			},
		};
	};

	const db = {
		objectStoreNames: { contains: (n: string) => stores.has(n) },
		createObjectStore: (n: string) => {
			if (!stores.has(n)) stores.set(n, new Map());
			if (!indexes.has(n)) indexes.set(n, new Set());
			return makeStoreHandle(n);
		},
		deleteObjectStore: (n: string) => stores.delete(n),
	};
	const tx = {
		objectStore: (n: string) => makeStoreHandle(n),
	};
	return { db: db as unknown as IDBDatabase, tx: tx as unknown as IDBTransaction, stores };
}

Deno.test('Bug #7: v1 -> v2 upgrade checks serverSyncState before baseMtime so synced v0.8.0 records migrate clean', async () => {
	const serverBaseTime = new Date(1_700_000_000_000);
	const localSaveTime = new Date(1_700_000_005_000);
	const laterEditTime = new Date(1_700_000_020_000);
	const serverKey = 'https://sync.example/tid.dly::tok-1';

	const syncedDivergedHash = new Uint8Array([10, 1, 1, 1]);
	const offlineEditedHash = new Uint8Array([10, 2, 2, 2]);
	const unsyncedTombstoneHash = new Uint8Array([10, 3, 3, 3]);
	const legacyNoStateDirtyHash = new Uint8Array([10, 4, 4, 4]);
	const legacyNoStateCleanHash = new Uint8Array([10, 5, 5, 5]);
	const neverSyncedHash = new Uint8Array([10, 6, 6, 6]);

	const env = makeMockUpgradeEnv({
		tiddlers: [
			// Synced v0.8.0 record: local mtime != server baseMtime, but syncedLocalMtime === mtime
			[
				Array.from(syncedDivergedHash).join(','),
				{
					thash: syncedDivergedHash,
					iv: new Uint8Array(12),
					ct: new Uint8Array(16),
					mtime: localSaveTime,
					baseMtime: serverBaseTime,
					deleted: false,
					serverSyncState: {
						[serverKey]: { baseMtime: serverBaseTime, syncedLocalMtime: localSaveTime.getTime() },
					},
				},
			],
			// Locally edited after sync: syncedLocalMtime !== mtime -> must stay dirty=1
			[
				Array.from(offlineEditedHash).join(','),
				{
					thash: offlineEditedHash,
					iv: new Uint8Array(12),
					ct: new Uint8Array(16),
					mtime: laterEditTime,
					baseMtime: serverBaseTime,
					deleted: false,
					serverSyncState: {
						[serverKey]: { baseMtime: serverBaseTime, syncedLocalMtime: localSaveTime.getTime() },
					},
				},
			],
			// Deleted/tombstoned unsynced v1 record -> must stay dirty=1 and deleted=1
			[
				Array.from(unsyncedTombstoneHash).join(','),
				{
					thash: unsyncedTombstoneHash,
					mtime: laterEditTime,
					baseMtime: serverBaseTime,
					deleted: true,
					serverSyncState: {
						[serverKey]: { baseMtime: serverBaseTime, syncedLocalMtime: localSaveTime.getTime() },
					},
				},
			],
			// Legacy v1 record without serverSyncState and mtime != baseMtime -> dirty=1
			[
				Array.from(legacyNoStateDirtyHash).join(','),
				{
					thash: legacyNoStateDirtyHash,
					iv: new Uint8Array(12),
					ct: new Uint8Array(16),
					mtime: localSaveTime,
					baseMtime: serverBaseTime,
					deleted: false,
				},
			],
			// Legacy v1 record without serverSyncState and mtime === baseMtime -> dirty=0
			[
				Array.from(legacyNoStateCleanHash).join(','),
				{
					thash: legacyNoStateCleanHash,
					iv: new Uint8Array(12),
					ct: new Uint8Array(16),
					mtime: serverBaseTime,
					baseMtime: serverBaseTime,
					deleted: false,
				},
			],
			// Never-synced v1 record (no serverSyncState, baseMtime: null) -> dirty=1
			[
				Array.from(neverSyncedHash).join(','),
				{
					thash: neverSyncedHash,
					iv: new Uint8Array(12),
					ct: new Uint8Array(16),
					mtime: localSaveTime,
					baseMtime: null,
					deleted: false,
				},
			],
		],
	});

	upgradeWikiDb(env.db, env.tx, 1);
	await new Promise((r) => setTimeout(r, 25));

	const tiddlers = env.stores.get('tiddlers')!;
	const getRec = (h: Uint8Array) => tiddlers.get(Array.from(h).join(',')) as Record<string, unknown>;

	assertEquals(
		getRec(syncedDivergedHash).dirty,
		0,
		'Synced v0.8.0 record with matching syncedLocalMtime must be clean',
	);
	assertEquals(getRec(offlineEditedHash).dirty, 1, 'Offline-edited v1 record must remain dirty');
	assertEquals(getRec(unsyncedTombstoneHash).dirty, 1, 'Unsynced deleted v1 tombstone must remain dirty');
	assertEquals(getRec(unsyncedTombstoneHash).deleted, 1, 'Deleted v1 tombstone must preserve deleted=1');
	assertEquals(
		getRec(legacyNoStateDirtyHash).dirty,
		1,
		'Legacy record without serverSyncState and mtime != baseMtime must be dirty',
	);
	assertEquals(
		getRec(legacyNoStateCleanHash).dirty,
		0,
		'Legacy record without serverSyncState and mtime === baseMtime must be clean',
	);
	assertEquals(getRec(neverSyncedHash).dirty, 1, 'Never-synced record with baseMtime null must be dirty');

	// Direct isV1RecordDirty checks for empty serverSyncState and multi-server sync state
	assertEquals(
		isV1RecordDirty({
			mtime: localSaveTime,
			baseMtime: serverBaseTime,
			serverSyncState: {},
		}),
		true,
		'Empty serverSyncState falls back to baseMtime comparison',
	);
	assertEquals(
		isV1RecordDirty({
			mtime: localSaveTime,
			baseMtime: serverBaseTime,
			serverSyncState: {
				's1::t1': { syncedLocalMtime: localSaveTime.getTime() },
				's2::t2': { syncedLocalMtime: null },
			},
		}),
		true,
		'Partially synced multi-server record remains dirty',
	);
});

class MockTiddler {
	fields: Record<string, unknown>;
	constructor(fields: Record<string, unknown>) {
		this.fields = { ...fields };
	}
	getFieldString(name: string): string {
		const v = this.fields[name];
		return v === undefined || v === null ? '' : String(v);
	}
}

function keyStr(buf: ArrayBuffer | ArrayBufferView): string {
	const u8 = buf instanceof ArrayBuffer
		? new Uint8Array(buf)
		: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	return Array.from(u8).join(',');
}

function makeMockIdb(
	tiddlersMap: Map<string, Record<string, unknown>>,
	blobsMap: Map<string, Record<string, unknown>>,
): IDBDatabase {
	const stores: Record<string, Map<string, Record<string, unknown>>> = {
		tiddlers: tiddlersMap,
		blobs: blobsMap,
	};
	const makeReq = <T>(val: T) => {
		const req: {
			result: T;
			onsuccess: ((evt: { target: { result: T } }) => void) | null;
			onerror: (() => void) | null;
		} = {
			result: val,
			onsuccess: null,
			onerror: null,
		};
		queueMicrotask(() => req.onsuccess?.({ target: req }));
		return req;
	};
	return {
		objectStoreNames: {
			contains: (name: string) => name in stores,
		},
		transaction: (_names: string | string[], _mode?: string) => {
			const tx: {
				objectStore: (name: string) => unknown;
				oncomplete: (() => void) | null;
				onerror: (() => void) | null;
			} = {
				objectStore: (name: string) => {
					const map = stores[name];
					return {
						get: (k: ArrayBuffer | ArrayBufferView) => makeReq(map.get(keyStr(k))),
						getAll: () => makeReq(Array.from(map.values())),
						put: (rec: Record<string, unknown>) => {
							map.set(keyStr(rec.thash as ArrayBuffer | ArrayBufferView), rec);
							return makeReq(undefined);
						},
						delete: (k: ArrayBuffer | ArrayBufferView) => {
							map.delete(keyStr(k));
							return makeReq(undefined);
						},
					};
				},
				oncomplete: null,
				onerror: null,
			};
			setTimeout(() => tx.oncomplete?.(), 0);
			return tx;
		},
	} as unknown as IDBDatabase;
}

async function setupSkinnyTestHarness() {
	const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
	const wikiStore = new Map<string, MockTiddler>();
	const tiddlersMap = new Map<string, Record<string, unknown>>();
	const blobsMap = new Map<string, Record<string, unknown>>();
	const db = makeMockIdb(tiddlersMap, blobsMap);

	const prevTw = (globalThis as Record<string, unknown>).$tw;
	const titlesHaveBeenLazyLoaded: Record<string, boolean> = {};
	const mockTw = {
		Tiddler: MockTiddler,
		config: {
			contentTypeInfo: {
				'image/png': { encoding: 'base64' },
				'image/jpeg': { encoding: 'base64' },
				'application/pdf': { encoding: 'base64' },
			},
		},
		syncer: {
			titlesHaveBeenLazyLoaded,
			storeTiddler: (fields: Record<string, unknown>) => {
				const t = new MockTiddler(fields);
				wikiStore.set(String(fields.title), t);
			},
		},
	};
	(globalThis as Record<string, unknown>).$tw = mockTw;

	let fetchedFromServerCount = 0;
	let serverBlobPayload: { sbiv: ArrayBuffer; sbct: ArrayBuffer } | null = null;

	const host = {
		db,
		store: null,
		wiki: {
			allTitles: () => Array.from(wikiStore.keys()),
			getTiddler: (title: string) => wikiStore.get(title),
			getTiddlerText: (title: string, def = '') => {
				const t = wikiStore.get(title);
				return t && typeof t.fields.text === 'string' ? t.fields.text : def;
			},
			addTiddler: (t: MockTiddler | Record<string, unknown>) => {
				const tid = t instanceof MockTiddler ? t : new MockTiddler(t);
				wikiStore.set(String(tid.fields.title), tid);
			},
			isBinaryTiddler: (title: string) => {
				const t = wikiStore.get(title);
				return Boolean(t && isBinaryContentType(t.fields.type));
			},
			filterTiddlers: () => [],
		},
		logger: { log: () => {}, alert: () => {} },
		blobRegistry: new Map(),
		titleBlobUrls: new Map(),
		binaryByteSizes: new Map(),
		savedBlobSha: new Map(),
		titleToHashBuf: new Map(),
		titleToHashB64: new Map(),
		tiddlersInFile: new Set(),
		blobCache: new BlobLruCache({ maxBytes: 1024 * 1024 }),
		enckey: () => aesKey,
		titlehash: async (title: string) => {
			return await crypto.subtle.digest('SHA-256', new TextEncoder().encode(title));
		},
		registerTitleHash: (title: string, buf: ArrayBuffer, b64: string) => {
			host.titleToHashBuf.set(title, buf);
			host.titleToHashB64.set(title, b64);
		},
		isBinaryContentType: (type: unknown) => isBinaryContentType(type),
		estimateRecordBodyBytes: (tid: Record<string, unknown>, rec?: Record<string, unknown>) =>
			estimateRecordBodyBytes(tid, rec),
		shouldLazyLoadRecord: (tid: Record<string, unknown>, rec?: Record<string, unknown>) =>
			shouldLazyLoadRecord(host as unknown as PwaStorageHost, tid, rec),
		registerBinaryBlob: (
			title: string | null,
			buf: ArrayBuffer | Uint8Array,
			mime?: string,
			cacheKey?: string | null,
		) => registerBinaryBlob(host as unknown as PwaStorageHost, title, buf, mime, cacheKey ?? null),
		bindBlobTitle: () => {},
		releaseBlobForTitle: () => {},
		captureBaseEnc: () => undefined,
		reflectStorageInfo: () => {},
		refreshUnsyncedCount: () => Promise.resolve(),
		firstChange: () => Promise.resolve(),
		isBundledRuntimeTiddler: () => false,
		releaseBoot: () => {},
		persistPushKeyForServiceWorker: () => Promise.resolve(),
		drainPendingPushClicks: () => Promise.resolve(),
		drainPendingPushSnoozes: () => Promise.resolve(),
		scheduleNotificationRuleSync: () => {},
		scheduleWatcherSync: () => {},
		reflectPluginStatus: () => Promise.resolve(),
		applyPendingPrebootRecovery: () => Promise.resolve(),
		backgroundSync: () => {},
		_fetchMissingBodyFromServer: () => {
			fetchedFromServerCount += 1;
			return Promise.resolve(serverBlobPayload);
		},
		_loadTiddler: (title: string) => loadTiddlerImpl(host as unknown as PwaStorageHost, title),
	};

	const cleanup = () => {
		for (const url of host.blobRegistry.keys()) {
			try {
				URL.revokeObjectURL(url);
			} catch (_e) {
				// ignore
			}
		}
		if (prevTw === undefined) {
			delete (globalThis as Record<string, unknown>).$tw;
		} else {
			(globalThis as Record<string, unknown>).$tw = prevTw;
		}
	};

	return {
		host: host as unknown as PwaStorageHost,
		aesKey,
		wikiStore,
		tiddlersMap,
		blobsMap,
		getFetchedFromServerCount: () => fetchedFromServerCount,
		setServerBlobPayload: (p: { sbiv: ArrayBuffer; sbct: ArrayBuffer } | null) => {
			serverBlobPayload = p;
		},
		cleanup,
	};
}

Deno.test('Bug #8: skinny image gets transparent PNG placeholder, strips on serialize, and hydrates to real blob URL', async () => {
	assertEquals(SKINNY_IMAGE_PLACEHOLDER_URI, EXPECTED_SKINNY_PLACEHOLDER_URI);
	const h = await setupSkinnyTestHarness();
	try {
		const title = 'LargePhoto.png';
		const thash = await h.host.titlehash(title);
		const rawImageBytes = new Uint8Array(70 * 1024).fill(0x42);

		// Encrypt metadata (no text, no _canonical_uri) and separate blob body into IDB
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const ct = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv },
			h.aesKey,
			await encodeData(JSON.stringify({ title, type: 'image/png' }), false, 256),
		);
		const sbiv = crypto.getRandomValues(new Uint8Array(12));
		const sbct = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: sbiv },
			h.aesKey,
			await encodeBinaryBytes(rawImageBytes, 256),
		);

		h.tiddlersMap.set(keyStr(thash), {
			thash: new Uint8Array(thash),
			iv,
			ct,
			hasBlob: true,
			blobSize: sbct.byteLength,
			mtime: new Date(),
			deleted: 0,
			dirty: 0,
			syncedSeq: 1,
		});
		h.blobsMap.set(keyStr(thash), {
			thash: new Uint8Array(thash),
			sbiv,
			sbct,
			size: sbct.byteLength,
		});

		// 1. initialRead loads large image as skinny WITH transparent PNG placeholder _canonical_uri
		const ok = await initialRead(h.host);
		assertEquals(ok, true);
		const skinnyTid = h.wikiStore.get(title);
		assert(skinnyTid, 'Expected skinny tiddler in wikiStore after initialRead');
		assertEquals(skinnyTid.fields._is_skinny, '');
		assertEquals(
			skinnyTid.fields._canonical_uri,
			EXPECTED_SKINNY_PLACEHOLDER_URI,
			'Skinny image/png tiddler must have 1x1 transparent PNG data URI placeholder',
		);

		// 2. Non-image binary (e.g. PDF) does NOT get image placeholder
		const pdfTitle = 'BigDoc.pdf';
		const pdfThash = await h.host.titlehash(pdfTitle);
		const pdfIv = crypto.getRandomValues(new Uint8Array(12));
		const pdfCt = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: pdfIv },
			h.aesKey,
			await encodeData(JSON.stringify({ title: pdfTitle, type: 'application/pdf' }), false, 256),
		);
		h.tiddlersMap.set(keyStr(pdfThash), {
			thash: new Uint8Array(pdfThash),
			iv: pdfIv,
			ct: pdfCt,
			hasBlob: true,
			blobSize: sbct.byteLength,
			mtime: new Date(),
			deleted: 0,
			dirty: 0,
			syncedSeq: 1,
		});
		await initialRead(h.host);
		const skinnyPdf = h.wikiStore.get(pdfTitle);
		assert(skinnyPdf);
		assertEquals(skinnyPdf.fields._is_skinny, '');
		assertEquals(skinnyPdf.fields._canonical_uri, undefined, 'Non-image skinny binary must not get PNG placeholder');

		// 3. encryptTiddlerFields strips SKINNY_IMAGE_PLACEHOLDER_URI so it is never persisted/synced
		const enc = await encryptTiddlerFields(
			h.host,
			{ title, type: 'image/png', _is_skinny: '', _canonical_uri: EXPECTED_SKINNY_PLACEHOLDER_URI },
			thash,
		);
		const decryptedEnc = await parseEncryptedTiddler(h.host, { thash, iv: enc.iv, ct: enc.ct });
		assertEquals(
			decryptedEnc._canonical_uri,
			undefined,
			'encryptTiddlerFields must strip skinny image placeholder URI',
		);

		// 4. saveTiddlerImpl also strips SKINNY_IMAGE_PLACEHOLDER_URI before persisting to IDB
		const saved = await saveTiddlerImpl(
			h.host,
			new MockTiddler({ title, type: 'image/png', _canonical_uri: EXPECTED_SKINNY_PLACEHOLDER_URI }) as never,
		);
		assert(saved);
		const decryptedSaved = await parseEncryptedTiddler(h.host, {
			thash,
			iv: saved.iv as Uint8Array,
			ct: saved.ct as ArrayBuffer,
		});
		assertEquals(
			decryptedSaved._canonical_uri,
			undefined,
			'saveTiddlerImpl must strip skinny image placeholder URI',
		);

		// 5. Hydration via loadTiddlerImpl replaces placeholder with real blob: URL
		const hydrated = await loadTiddlerImpl(h.host, title);
		assert(hydrated);
		assertEquals(hydrated._is_skinny, undefined);
		assert(
			typeof hydrated._canonical_uri === 'string' && hydrated._canonical_uri.startsWith('blob:'),
			`Expected real blob: URL after hydration, got ${String(hydrated._canonical_uri)}`,
		);
		assertNotEquals(hydrated._canonical_uri, EXPECTED_SKINNY_PLACEHOLDER_URI);

		// Put hydrated tiddler into wikiStore, then purgeBlobCache -> reverts to skinny WITH placeholder
		h.wikiStore.set(title, new MockTiddler(hydrated));
		purgeBlobCache(h.host);
		const reverted = h.wikiStore.get(title);
		assert(reverted);
		assertEquals(reverted.fields._is_skinny, '');
		assertEquals(
			reverted.fields._canonical_uri,
			EXPECTED_SKINNY_PLACEHOLDER_URI,
			'purgeBlobCache must restore placeholder URI on reverted skinny image',
		);

		// 6. hydrateAllSkinnyBlobs hydrates a tiddler carrying placeholder URI even if _is_skinny was stripped
		h.wikiStore.set(
			title,
			new MockTiddler({ title, type: 'image/png', _canonical_uri: EXPECTED_SKINNY_PLACEHOLDER_URI }),
		);
		const hydrateRes = await hydrateAllSkinnyBlobs(h.host, [title]);
		assertEquals(hydrateRes.count, 1);
		const rehydrated = h.wikiStore.get(title);
		assert(
			typeof rehydrated?.fields._canonical_uri === 'string' && rehydrated.fields._canonical_uri.startsWith('blob:'),
			'hydrateAllSkinnyBlobs must hydrate placeholder URI to real blob: URL',
		);

		// 7. loadTiddlerImpl treats placeholder URI stored in a record as unhydrated and fetches missing body from server
		const remoteTitle = 'RemotePhoto.png';
		const remoteThash = await h.host.titlehash(remoteTitle);
		const remoteIv = crypto.getRandomValues(new Uint8Array(12));
		const remoteCt = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: remoteIv },
			h.aesKey,
			await encodeData(
				JSON.stringify({ title: remoteTitle, type: 'image/png', _canonical_uri: EXPECTED_SKINNY_PLACEHOLDER_URI }),
				false,
				256,
			),
		);
		h.tiddlersMap.set(keyStr(remoteThash), {
			thash: new Uint8Array(remoteThash),
			iv: remoteIv,
			ct: remoteCt,
			hasBlob: false,
			mtime: new Date(),
			deleted: 0,
			dirty: 0,
			syncedSeq: 1,
		});
		h.setServerBlobPayload({ sbiv: sbiv.buffer as ArrayBuffer, sbct });
		const loadedRemote = await loadTiddlerImpl(h.host, remoteTitle);
		assertEquals(
			h.getFetchedFromServerCount(),
			1,
			'Placeholder _canonical_uri must be treated as unhydrated for server fetch',
		);
		assert(
			typeof loadedRemote?._canonical_uri === 'string' && loadedRemote._canonical_uri.startsWith('blob:'),
			'Server-fetched blob must replace placeholder URI with real blob: URL',
		);
	} finally {
		await new Promise((r) => setTimeout(r, 320));
		h.cleanup();
	}
});
