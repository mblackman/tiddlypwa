/// <reference lib="dom" />
import { assert, assertEquals, assertRejects } from '@std/assert';
import {
	MAX_PUSH_BATCH_DECODED_BYTES,
	MAX_PUSH_BATCH_ITEMS,
	type PushChangePayload,
	runChunkedSyncPush,
	runPagedSyncPull,
	slicePushBatches,
} from '../../src/client/sync/sync-engine.ts';
import { refreshUnsyncedCount } from '../../src/client/sync/sync-orchestrator.ts';
import { FetchError, type PwaStorageHost, setTw } from '../../src/client/shared/runtime.ts';
import { META_KEY, PRIMARY_SERVER_KEY, SESSION_KEY, upgradeWikiDb } from '../../src/client/storage/idb-store.ts';

function makeMockUpgradeEnv(v1Seed: {
	metadata: Array<[number, Record<string, unknown>]>;
	session: Array<[number, Record<string, unknown>]>;
	syncservers: Array<[number, Record<string, unknown>]>;
	tiddlers: Array<[string, Record<string, unknown>]>;
}) {
	const stores = new Map<string, Map<unknown, unknown>>();
	const indexes = new Map<string, Set<string>>();
	stores.set('metadata', new Map(v1Seed.metadata));
	stores.set('session', new Map(v1Seed.session));
	stores.set('syncservers', new Map(v1Seed.syncservers));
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
			clear: () => {
				map.clear();
			},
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
		deleteObjectStore: (n: string) => {
			stores.delete(n);
		},
	};
	const tx = {
		objectStore: (n: string) => makeStoreHandle(n),
	};
	return { db: db as unknown as IDBDatabase, tx: tx as unknown as IDBTransaction, stores, indexes };
}

Deno.test('IDB v1 -> v2 in-place upgrade splits blobs, preserves dirty offline edits, and collapses singleton stores', async () => {
	const t1 = new Date(1_700_000_000_000);
	const t2 = new Date(1_700_000_010_000);
	const dirtyHash = new Uint8Array([1, 2, 3, 4]);
	const cleanHash = new Uint8Array([5, 6, 7, 8]);
	const sbiv = new Uint8Array(12).fill(9);
	const sbct = new Uint8Array(1024).fill(7);

	const env = makeMockUpgradeEnv({
		metadata: [
			[1, { salt: new Uint8Array([1]) }],
			[2, { salt: new Uint8Array([2]), keyEnvelopeVersion: 3 }],
		],
		session: [[1, { mode: 'biometric_prf', slotId: 'slot-1' }]],
		syncservers: [
			[1, { url: 'https://primary.example/tid.dly', token: 'tok-primary', lastSync: t1 }],
			[2, { url: 'https://secondary.example/tid.dly', token: 'tok-secondary', lastSync: t1 }],
		],
		tiddlers: [
			[
				Array.from(dirtyHash).join(','),
				{
					thash: dirtyHash,
					iv: new Uint8Array(12),
					ct: new Uint8Array(32),
					sbiv,
					sbct,
					mtime: t2,
					baseMtime: t1,
					deleted: false,
					serverSyncState: {
						'https://primary.example/tid.dly::tok-primary': { baseMtime: t1, syncedLocalMtime: null },
					},
				},
			],
			[
				Array.from(cleanHash).join(','),
				{
					thash: cleanHash,
					iv: new Uint8Array(12),
					ct: new Uint8Array(24),
					mtime: t1,
					baseMtime: t1,
					deleted: false,
					serverSyncState: {
						'https://primary.example/tid.dly::tok-primary': { baseMtime: t1, syncedLocalMtime: t1.getTime() },
					},
				},
			],
		],
	});

	upgradeWikiDb(env.db, env.tx, 1);
	await new Promise((r) => setTimeout(r, 20));

	// Legacy syncservers dropped; primary server migrated to syncserver['primary'] with lastSeq: 0
	assertEquals(env.stores.has('syncservers'), false);
	assertEquals(env.stores.get('syncserver')?.get(PRIMARY_SERVER_KEY), {
		url: 'https://primary.example/tid.dly',
		token: 'tok-primary',
		lastSeq: 0,
		lastSync: t1,
	});

	// Singleton metadata and session collapsed cleanly
	assertEquals(env.stores.get('metadata')?.size, 1);
	assertEquals((env.stores.get('metadata')?.get(META_KEY) as Record<string, unknown>).keyEnvelopeVersion, 3);
	assertEquals(env.stores.get('session')?.size, 1);
	assertEquals((env.stores.get('session')?.get(SESSION_KEY) as Record<string, unknown>).slotId, 'slot-1');

	// Indexes created
	assert(env.indexes.get('tiddlers')?.has('by_dirty'));
	assert(env.indexes.get('tiddlers')?.has('by_deleted'));
	assert(env.indexes.get('tiddlers')?.has('by_mtime'));

	// Dirty record preserved with dirty: 1, baseMtime kept, blob moved to blobs store, serverSyncState dropped
	const migratedDirty = env.stores.get('tiddlers')?.get(Array.from(dirtyHash).join(',')) as Record<string, unknown>;
	assertEquals(migratedDirty.dirty, 1);
	assertEquals(migratedDirty.deleted, 0);
	assertEquals(migratedDirty.hasBlob, true);
	assertEquals(migratedDirty.blobSize, 1024);
	assertEquals('sbiv' in migratedDirty, false);
	assertEquals('sbct' in migratedDirty, false);
	assertEquals('serverSyncState' in migratedDirty, false);

	const movedBlob = env.stores.get('blobs')?.get(Array.from(dirtyHash).join(',')) as Record<string, unknown>;
	assertEquals(movedBlob.sbiv, sbiv);
	assertEquals(movedBlob.sbct, sbct);
	assertEquals(movedBlob.size, 1024);

	// Clean record marked dirty: 0
	const migratedClean = env.stores.get('tiddlers')?.get(Array.from(cleanHash).join(',')) as Record<string, unknown>;
	assertEquals(migratedClean.dirty, 0);
	assertEquals(migratedClean.deleted, 0);
});

Deno.test('Sync v2 slicePushBatches handles 6,000 items and >64 MiB multi-attachments cleanly', () => {
	// 1. 6,000 small tiddlers -> 24 batches of <= 250 items
	const sixThousand: PushChangePayload[] = Array.from({ length: 6000 }, (_, i) => ({
		thash: btoa(`h${i}`),
		mtime: new Date().toISOString(),
		deleted: false,
		_decodedBytes: 512,
	}));
	const itemBatches = slicePushBatches(sixThousand);
	assertEquals(itemBatches.length, 24);
	assert(itemBatches.every((b) => b.length <= MAX_PUSH_BATCH_ITEMS));
	assertEquals(itemBatches.reduce((sum, b) => sum + b.length, 0), 6000);

	// 2. 20 x 4 MiB attachments (= 80 MiB total) -> 10 batches of 2 items (<= 8 MiB each)
	const eightyMiB: PushChangePayload[] = Array.from({ length: 20 }, (_, i) => ({
		thash: btoa(`blob${i}`),
		mtime: new Date().toISOString(),
		deleted: false,
		_decodedBytes: 4 * 1024 * 1024,
	}));
	const byteBatches = slicePushBatches(eightyMiB);
	assertEquals(byteBatches.length, 10);
	assert(byteBatches.every((b) => b.reduce((s, x) => s + (x._decodedBytes ?? 0), 0) <= MAX_PUSH_BATCH_DECODED_BYTES));

	// 3. Single 12 MiB attachment (> 8 MiB budget) still ships in its own 1-item batch without deadlock
	const withHuge: PushChangePayload[] = [
		{ thash: 'a', mtime: new Date().toISOString(), deleted: false, _decodedBytes: 1024 },
		{ thash: 'b', mtime: new Date().toISOString(), deleted: false, _decodedBytes: 12 * 1024 * 1024 },
		{ thash: 'c', mtime: new Date().toISOString(), deleted: false, _decodedBytes: 1024 },
	];
	const hugeBatches = slicePushBatches(withHuge);
	assertEquals(hugeBatches.map((b) => b.map((x) => x.thash)), [['a'], ['b'], ['c']]);
});

Deno.test('Sync v2 runChunkedSyncPush and runPagedSyncPull handle multi-batch push and resetRequired delta', async () => {
	const pushedBatches: number[] = [];
	let seq = 0;
	const pushRes = await runChunkedSyncPush({
		rpc: {
			postJson: <T>(body: Record<string, unknown>) => {
				const changes = body.changes as PushChangePayload[];
				pushedBatches.push(changes.length);
				const committed = changes.map((c) => ({ thash: c.thash, mtime: new Date().toISOString(), serverSeq: ++seq }));
				return Promise.resolve({ committed, conflicts: [], headSeq: seq } as T);
			},
		},
		token: 'tok',
		authcode: 'auth',
		saltB64: 'c2FsdA==',
		changes: Array.from({ length: 520 }, (_, i) => ({
			thash: btoa(`item-${i}`),
			mtime: new Date().toISOString(),
			deleted: false,
			_decodedBytes: 256,
		})),
	});
	assertEquals(pushedBatches, [250, 250, 20]);
	assertEquals(pushRes.committedByHash.size, 520);
	assertEquals(pushRes.headSeq, 520);

	// Test resetRequired draining up to snapshotSeq=5, followed by concurrent delta seq=6
	const seenPages: number[] = [];
	let drainedSnapshot: { count: number; seq: number } | null = null;
	let pullCall = 0;
	const pullRes = await runPagedSyncPull({
		rpc: {
			postJson: <T>(_body: Record<string, unknown>) => {
				pullCall++;
				if (pullCall === 1) {
					return Promise.resolve({
						appEtag: null,
						headSeq: 5,
						nextSeq: 2,
						hasMore: true,
						resetRequired: true,
						snapshotSeq: 5,
						liveThashes: ['A', 'B', 'C'],
						changes: [{
							thash: 'A',
							iv: null,
							ct: null,
							sbiv: null,
							sbct: null,
							hasBlob: false,
							blobSize: 0,
							mtime: new Date().toISOString(),
							deleted: false,
							serverSeq: 2,
						}],
					} as T);
				}
				if (pullCall === 2) {
					return Promise.resolve({
						appEtag: null,
						headSeq: 6, // concurrent write arrived!
						nextSeq: 5,
						hasMore: false,
						resetRequired: false,
						changes: [{
							thash: 'B',
							iv: null,
							ct: null,
							sbiv: null,
							sbct: null,
							hasBlob: false,
							blobSize: 0,
							mtime: new Date().toISOString(),
							deleted: false,
							serverSeq: 5,
						}],
					} as T);
				}
				return Promise.resolve({
					appEtag: null,
					headSeq: 6,
					nextSeq: 6,
					hasMore: false,
					resetRequired: false,
					changes: [{
						thash: 'D',
						iv: null,
						ct: null,
						sbiv: null,
						sbct: null,
						hasBlob: false,
						blobSize: 0,
						mtime: new Date().toISOString(),
						deleted: false,
						serverSeq: 6,
					}],
				} as T);
			},
		},
		token: 'tok',
		authcode: 'auth',
		saltB64: 'c2FsdA==',
		sinceSeq: 1,
		onPage: (page) => {
			seenPages.push(page.nextSeq);
		},
		onResetSnapshotDrained: (liveSet, snapSeq) => {
			drainedSnapshot = { count: liveSet.size, seq: snapSeq };
		},
	});
	assertEquals(seenPages, [2, 5, 6]);
	assertEquals(drainedSnapshot, { count: 3, seq: 5 });
	assertEquals(pullRes.finalSeq, 6);
	assertEquals(pullRes.resetPerformed, true);
});

Deno.test('Sync v2 runChunkedSyncPush: adaptive 413 ceiling learning, lazy materializeBatch, and progress updates', async () => {
	// 16 items x 256 KiB = 4 MiB total; proxy rejects any batch > 700 KiB decoded with HTTP 413.
	const items: PushChangePayload[] = Array.from({ length: 16 }, (_, i) => ({
		thash: btoa(`proxy-item-${i}`),
		mtime: '2026-12-23T00:00:00Z',
		deleted: false,
		_decodedBytes: 256 * 1024,
	}));

	let err413Count = 0;
	let seq = 0;
	const materializedSizes: number[] = [];
	const adjustedCaps: number[] = [];
	const progressEvents: Array<{ uploaded: number; total: number }> = [];

	const res = await runChunkedSyncPush({
		rpc: {
			postJson<T>(body: Record<string, unknown>): Promise<T> {
				const batch = body.changes as PushChangePayload[];
				const totalDecoded = batch.length * 256 * 1024;
				if (totalDecoded > 700 * 1024) {
					err413Count++;
					return Promise.reject(Object.assign(new Error('HTTP 413'), { status: 413, code: 'ETOOLARGE' }));
				}
				const committed = batch.map((c) => ({ thash: c.thash, mtime: String(c.mtime), serverSeq: ++seq }));
				return Promise.resolve({ committed, conflicts: [], headSeq: seq } as unknown as T);
			},
		},
		token: 'tok',
		authcode: 'auth',
		saltB64: 'c2FsdA==',
		changes: items,
		materializeBatch: (batch) => {
			materializedSizes.push(batch.length);
			return batch.map((c) => ({ ...c, iv: 'iv', ct: 'ct' }));
		},
		onMaxDecodedBytesAdjusted: (cap) => adjustedCaps.push(cap),
		onProgress: ({ uploaded, total }) => progressEvents.push({ uploaded, total }),
	});

	assertEquals(res.committedByHash.size, 16);
	assertEquals(res.quarantinedHashes, []);
	assert(adjustedCaps.length >= 1, 'Expected adaptive byte ceiling adjustment');
	assert(
		typeof res.learnedMaxDecodedBytes === 'number' && res.learnedMaxDecodedBytes <= 700 * 1024,
		`Learned cap should be <= 700 KiB, got ${res.learnedMaxDecodedBytes}`,
	);
	// Initial batch probes 16 -> 8 -> 4 -> 2 (3 rejections), then remaining batches fit without repeating 413 storms
	assert(err413Count <= 4, `Expected <= 4 total 413 probes with adaptive learning, got ${err413Count}`);
	assert(materializedSizes.every((n) => n <= 16));
	assertEquals(progressEvents[progressEvents.length - 1], { uploaded: 16, total: 16 });
});

Deno.test('Sync v2 runChunkedSyncPush: TimeoutError bisects multi-item batches without quarantining and propagates single-item timeout', async () => {
	const items: PushChangePayload[] = Array.from({ length: 4 }, (_, i) => ({
		thash: btoa(`timeout-item-${i}`),
		mtime: '2026-12-23T00:00:00Z',
		deleted: false,
		_decodedBytes: 512 * 1024,
	}));

	let seq = 0;
	const res = await runChunkedSyncPush({
		rpc: {
			postJson<T>(body: Record<string, unknown>): Promise<T> {
				const batch = body.changes as PushChangePayload[];
				if (batch.length > 2) {
					const err = Object.assign(new Error('Sync request timed out'), {
						name: 'TimeoutError',
						code: 'ETIMEOUT',
						isTimeout: true,
					});
					return Promise.reject(err);
				}
				const committed = batch.map((c) => ({ thash: c.thash, mtime: String(c.mtime), serverSeq: ++seq }));
				return Promise.resolve({ committed, conflicts: [], headSeq: seq } as unknown as T);
			},
		},
		token: 'tok',
		authcode: 'auth',
		saltB64: 'c2FsdA==',
		changes: items,
	});
	assertEquals(res.committedByHash.size, 4);
	assertEquals(res.quarantinedHashes, []);

	// Single-item timeout must propagate (never quarantine)
	await assertRejects(
		() =>
			runChunkedSyncPush({
				rpc: {
					postJson: () =>
						Promise.reject(
							Object.assign(new Error('Sync request timed out'), {
								name: 'TimeoutError',
								code: 'ETIMEOUT',
								isTimeout: true,
							}),
						),
				},
				token: 'tok',
				authcode: 'auth',
				saltB64: 'c2FsdA==',
				changes: [items[0]],
			}),
		Error,
		'timed out',
	);
});

Deno.test('Sync v2 runChunkedSyncPush: CORS-less proxy FetchError probes 1 item, learns cap when online, and fails fast when offline', async () => {
	const items: PushChangePayload[] = Array.from({ length: 6 }, (_, i) => ({
		thash: btoa(`cors-proxy-${i}`),
		mtime: '2026-12-23T00:00:00Z',
		deleted: false,
		_decodedBytes: 200 * 1024,
	}));

	// Case 1: proxy drops batches > 500 KiB without CORS headers (throws FetchError)
	let seq = 0;
	const res = await runChunkedSyncPush({
		rpc: {
			postJson<T>(body: Record<string, unknown>): Promise<T> {
				const batch = body.changes as PushChangePayload[];
				if (batch.length * 200 * 1024 > 500 * 1024) {
					return Promise.reject(new FetchError(new TypeError('Failed to fetch')));
				}
				const committed = batch.map((c) => ({ thash: c.thash, mtime: String(c.mtime), serverSeq: ++seq }));
				return Promise.resolve({ committed, conflicts: [], headSeq: seq } as unknown as T);
			},
		},
		token: 'tok',
		authcode: 'auth',
		saltB64: 'c2FsdA==',
		changes: items,
	});
	assertEquals(res.committedByHash.size, 6);
	assertEquals(res.quarantinedHashes, []);

	// Case 2: server is genuinely unreachable -> 1 probe fails fast (only 2 total calls: initial + 1-item probe)
	let offlineCalls = 0;
	await assertRejects(
		() =>
			runChunkedSyncPush({
				rpc: {
					postJson: () => {
						offlineCalls++;
						return Promise.reject(new FetchError(new TypeError('Failed to fetch')));
					},
				},
				token: 'tok',
				authcode: 'auth',
				saltB64: 'c2FsdA==',
				changes: items,
			}),
		FetchError,
	);
	assertEquals(offlineCalls, 2, 'Offline server must fail fast after 1 single-item probe');
});

Deno.test('refreshUnsyncedCount uses O(1) IdbStore counters with zero by_dirty.getAll scans when oversizedCount === 0', async () => {
	const tiddlers = new Map<string, { fields: Record<string, unknown> }>();
	const mockTw = {
		utils: {
			addClass() {},
			removeClass() {},
			stringifyList: (l: string[]) => l.join(' '),
		},
	};
	setTw(mockTw as unknown as Parameters<typeof setTw>[0]);

	let getDirtyCalls = 0;
	const fakeDb = {} as IDBDatabase;
	const host = {
		db: fakeDb,
		store: {
			db: fakeDb,
			countersHydrated: true,
			dirtyCount: 42,
			oversizedCount: 0,
			countDirtyFromIndex: () => Promise.resolve(42),
			getDirtyTiddlers: () => {
				getDirtyCalls++;
				return Promise.resolve([]);
			},
		},
		wiki: {
			getTiddlerText: (title: string, def = '') => String(tiddlers.get(title)?.fields.text ?? def),
			addTiddler: (t: Record<string, unknown>) => {
				tiddlers.set(String(t.title), { fields: t });
			},
			filterTiddlers: () => [],
		},
		getPrimarySyncServer: () => Promise.resolve({ url: 'https://srv/tid.dly', token: 'tok', lastSeq: 0 }),
		syncAppBadge() {},
		isSyncing: false,
		lastServerCount: 0,
		lastUnsyncedCount: 0,
		lastSyncError: '',
	} as unknown as PwaStorageHost;

	const state = await refreshUnsyncedCount(host);
	assertEquals(state, 'dirty');
	assertEquals(getDirtyCalls, 0, 'Must NOT call getDirtyTiddlers (by_dirty.getAll) when oversizedCount === 0');
	assertEquals(tiddlers.get('$:/status/TiddlyPWAUnsyncedCount')?.fields.text, '42');
});
