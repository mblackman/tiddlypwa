/// <reference lib="dom" />
import { assert, assertEquals } from '@std/assert';
import {
	MAX_PUSH_BATCH_DECODED_BYTES,
	MAX_PUSH_BATCH_ITEMS,
	type PushChangePayload,
	runChunkedSyncPush,
	runPagedSyncPull,
	slicePushBatches,
} from '../../src/client/sync/sync-engine.ts';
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
