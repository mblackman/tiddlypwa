/// <reference lib="dom" />
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createConflictTiddler, resolveConflictSync } from '../../src/client/conflicts/conflict-manager.ts';
import { updatePairUrl } from '../../src/client/crypto/session.ts';
import {
	approveActivePairing,
	cancelActivePairing,
	cancelInWikiSelfPairing,
	extractHalftokenFromPathname,
	formatPairingCountdown,
	lookupPairingCodeForApproval,
	onPairingRequestEvent,
	parsePairingInput,
	runNewDevicePairingFlow,
	startInWikiSelfPairing,
	startPairingSession,
	submitManualPairingTicket,
} from '../../src/client/pwa/pairing-client.ts';
import {
	buildSseUrl,
	startRealtimeMonitorInner,
	stopRealtimeMonitor,
} from '../../src/client/pwa/push-watcher-client.ts';
import { setTw } from '../../src/client/shared/runtime.ts';
import {
	type PushChangePayload,
	runChunkedSyncPush,
	type SyncPushResponse,
	type SyncRpcCaller,
} from '../../src/client/sync/sync-engine.ts';
import { createMockIndexedDbFactory, createTiddlyPwaMockDb, MockIDBKeyRange } from './test_helpers/mock_idb.ts';

// ============================================================================
// Shared Minimal Host & TW5 Helpers for Direct src/client Module Tests
// ============================================================================

class SimpleTiddler {
	fields: Record<string, any>;
	constructor(fields: Record<string, any>) {
		this.fields = { ...fields };
	}
	getFieldString(name: string): string {
		const v = this.fields[name];
		if (v === undefined || v === null) return '';
		if (Array.isArray(v)) return v.map((x) => (/\s/.test(String(x)) ? `[[${x}]]` : String(x))).join(' ');
		if (v instanceof Date) return v.toISOString();
		return String(v);
	}
}

function createSimpleTw() {
	const tiddlers = new Map<string, SimpleTiddler>();
	const parseStringArray = (val: unknown): string[] => {
		if (Array.isArray(val)) return val.map(String);
		if (typeof val !== 'string' || !val.trim()) return [];
		const out: string[] = [];
		const re = /\[\[([^\]]+)\]\]|(\S+)/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(val)) !== null) out.push(m[1] ?? m[2]);
		return out;
	};
	const stringifyList = (arr: unknown): string => {
		if (!Array.isArray(arr)) return String(arr || '');
		return arr.map((x) => (/\s/.test(String(x)) ? `[[${x}]]` : String(x))).join(' ');
	};
	const wiki: any = {
		tiddlers,
		getTiddler: (title: string) => tiddlers.get(title),
		tiddlerExists: (title: string) => tiddlers.has(title),
		getTiddlerText: (title: string, def = '') => {
			const t = tiddlers.get(title);
			return t && typeof t.fields.text === 'string' ? t.fields.text : def;
		},
		addTiddler(fields: Record<string, unknown> | SimpleTiddler) {
			const tid = fields instanceof SimpleTiddler ? fields : new SimpleTiddler(fields);
			tiddlers.set(String(tid.fields.title), tid);
		},
		deleteTiddler(title: string) {
			tiddlers.delete(title);
		},
		findDraft: (title: string) => (tiddlers.has(`Draft of '${title}'`) ? `Draft of '${title}'` : undefined),
		filterTiddlers: (f: string) => {
			if (f.includes('$:/tags/TiddlyPWA/Conflict')) {
				return [...tiddlers.values()]
					.filter((t) => parseStringArray(t.fields.tags).includes('$:/tags/TiddlyPWA/Conflict'))
					.map((t) => String(t.fields.title));
			}
			return [];
		},
	};
	const $tw: any = {
		Tiddler: SimpleTiddler,
		wiki,
		utils: {
			parseStringArray,
			stringifyList,
		},
	};
	return { $tw, wiki, tiddlers };
}

function idbReqPromise<T>(req: { onsuccess: any; onerror: any; result: T; error: unknown }): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

// ============================================================================
// 0. Shared Mock IDB Verification (mock_idb.ts)
// ============================================================================

Deno.test('mock_idb.ts: supports keyPath, secondary indexes, count, clear, cursors, key ranges, and factory upgrade', async () => {
	const { indexedDB } = createMockIndexedDbFactory();
	const db: any = await new Promise((resolve, reject) => {
		const req = indexedDB.open('unit-test-db', 1);
		req.onupgradeneeded = (evt: any) => {
			const d = evt.target.result;
			const store = d.createObjectStore('items', { keyPath: 'id' });
			store.createIndex('by_dirty', 'dirty');
			store.createIndex('by_seq', 'seq');
		};
		req.onsuccess = (evt: any) => resolve(evt.target.result);
		req.onerror = (evt: any) => reject(evt.target.error);
	});

	// Populate records via readwrite transaction
	await new Promise<void>((resolve, reject) => {
		const tx = db.transaction('items', 'readwrite');
		const s = tx.objectStore('items');
		s.put({ id: 'a', dirty: 1, seq: 10 });
		s.put({ id: 'b', dirty: 0, seq: 20 });
		s.put({ id: 'c', dirty: 1, seq: 30 });
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
	});

	// Query by secondary index + count + key range + cursor
	const txRead = db.transaction('items', 'readonly');
	const store = txRead.objectStore('items');
	assertEquals(await idbReqPromise(store.count()), 3);
	assertEquals(await idbReqPromise(store.index('by_dirty').count(1)), 2);
	const dirtyItems: any[] = await idbReqPromise(store.index('by_dirty').getAll(1));
	assertEquals(dirtyItems.map((r) => r.id).sort(), ['a', 'c']);
	const ranged: any[] = await idbReqPromise(
		store.index('by_seq').getAll(MockIDBKeyRange.bound(15, 30)),
	);
	assertEquals(ranged.map((r) => r.id), ['b', 'c']);

	// Cursor iteration in reverse order
	const cursorIds: string[] = [];
	await new Promise<void>((resolve, reject) => {
		const req = store.openCursor(undefined, 'prev');
		req.onsuccess = (evt: any) => {
			const cursor = evt.target.result;
			if (!cursor) return resolve();
			cursorIds.push(cursor.value.id);
			cursor.continue();
		};
		req.onerror = (evt: any) => reject(evt.target.error);
	});
	assertEquals(cursorIds, ['c', 'b', 'a']);

	// Clear store
	await new Promise<void>((resolve, reject) => {
		const tx = db.transaction('items', 'readwrite');
		tx.objectStore('items').clear();
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
	});
	assertEquals(await idbReqPromise(db.transaction('items').objectStore('items').count()), 0);
});

// ============================================================================
// 1. src/client/sync/sync-engine.ts (QA-09: 413 recursive bisection guard)
// ============================================================================

Deno.test('sync-engine.ts (QA-09): multi-item 413 aggregate batch bisects cleanly and commits BOTH halves with 0 quarantined items', async () => {
	const changes: PushChangePayload[] = [
		{
			thash: 'h1',
			iv: 'iv1',
			ct: 'A'.repeat(4000),
			mtime: '2026-12-20T00:00:01Z',
			deleted: false,
			_decodedBytes: 3000,
		},
		{
			thash: 'h2',
			iv: 'iv2',
			ct: 'B'.repeat(4000),
			mtime: '2026-12-20T00:00:02Z',
			deleted: false,
			_decodedBytes: 3000,
		},
		{
			thash: 'h3',
			iv: 'iv3',
			ct: 'C'.repeat(4000),
			mtime: '2026-12-20T00:00:03Z',
			deleted: false,
			_decodedBytes: 3000,
		},
		{
			thash: 'h4',
			iv: 'iv4',
			ct: 'D'.repeat(4000),
			mtime: '2026-12-20T00:00:04Z',
			deleted: false,
			_decodedBytes: 3000,
		},
	];

	const attemptedBatchSizes: number[] = [];
	const acksSent: string[][] = [];
	const oversizedCallbacks: string[] = [];
	let seq = 10;

	const rpc: SyncRpcCaller = {
		postJson<T>(body: Record<string, unknown>): Promise<T> {
			const batch = body.changes as PushChangePayload[];
			attemptedBatchSizes.push(batch.length);
			// Simulate server aggregate body limit of 9,000 serialized chars: 4 items fail 413, 2 items succeed!
			const serializedLen = JSON.stringify(batch).length;
			if (serializedLen > 9000) {
				return Promise.reject(Object.assign(new Error('ETOOLARGE'), { status: 413, code: 'ETOOLARGE' }));
			}
			if (Array.isArray(body.ackPatches)) {
				acksSent.push(body.ackPatches as string[]);
			}
			const committed = batch.map((c) => ({
				thash: c.thash,
				mtime: String(c.mtime),
				serverSeq: ++seq,
			}));
			const res: SyncPushResponse = { committed, conflicts: [], headSeq: seq };
			return Promise.resolve(res as unknown as T);
		},
	};

	const result = await runChunkedSyncPush({
		rpc,
		token: 'tok',
		authcode: 'auth',
		saltB64: 'salt',
		changes,
		ackPatches: ['patch-1'],
		onItemOversized: (item) => {
			oversizedCallbacks.push(item.thash);
		},
	});

	assertEquals(attemptedBatchSizes, [4, 2, 2], '4-item batch must bisect into two 2-item halves');
	assertEquals(result.quarantinedHashes, [], 'Zero items may be quarantined for aggregate 413');
	assertEquals(oversizedCallbacks, []);
	assertEquals([...result.committedByHash.keys()].sort(), ['h1', 'h2', 'h3', 'h4']);
	assertEquals(result.headSeq, 14);
	// ackPatches must still be delivered on the first successful bisected half (and only once)
	assertEquals(acksSent, [['patch-1']]);
});

Deno.test('sync-engine.ts (QA-09): multi-item batch with 1 genuinely oversized item + 3 normal items commits all 3 normal items and quarantines ONLY the 1 oversized item', async () => {
	const changes: PushChangePayload[] = [
		{ thash: 'normal-1', iv: 'iv', ct: 'small-1', mtime: '2026-12-20T00:00:01Z', deleted: false, _decodedBytes: 100 },
		{
			thash: 'huge-bad',
			iv: 'iv',
			ct: 'X'.repeat(50_000),
			mtime: '2026-12-20T00:00:02Z',
			deleted: false,
			_decodedBytes: 100,
		},
		{ thash: 'normal-2', iv: 'iv', ct: 'small-2', mtime: '2026-12-20T00:00:03Z', deleted: false, _decodedBytes: 100 },
		{ thash: 'normal-3', iv: 'iv', ct: 'small-3', mtime: '2026-12-20T00:00:04Z', deleted: false, _decodedBytes: 100 },
	];

	const quarantinedByCallback: string[] = [];
	let seq = 20;

	const rpc: SyncRpcCaller = {
		postJson<T>(body: Record<string, unknown>): Promise<T> {
			const batch = body.changes as PushChangePayload[];
			if (batch.some((c) => c.thash === 'huge-bad')) {
				return Promise.reject(Object.assign(new Error('HTTP 413'), { status: 413 }));
			}
			const committed = batch.map((c) => ({
				thash: c.thash,
				mtime: String(c.mtime),
				serverSeq: ++seq,
			}));
			return Promise.resolve({ committed, conflicts: [], headSeq: seq } as unknown as T);
		},
	};

	const result = await runChunkedSyncPush({
		rpc,
		token: 'tok',
		authcode: 'auth',
		saltB64: 'salt',
		changes,
		onItemOversized: (item) => {
			quarantinedByCallback.push(item.thash);
		},
	});

	assertEquals([...result.committedByHash.keys()].sort(), ['normal-1', 'normal-2', 'normal-3']);
	assertEquals(result.quarantinedHashes, ['huge-bad']);
	assertEquals(quarantinedByCallback, ['huge-bad']);

	// Non-413 server errors (e.g. HTTP 500) must propagate immediately without quarantining
	const failRpc: SyncRpcCaller = {
		postJson: () => Promise.reject(Object.assign(new Error('HTTP 500'), { status: 500 })),
	};
	await assertRejects(() =>
		runChunkedSyncPush({
			rpc: failRpc,
			token: 'tok',
			authcode: 'auth',
			saltB64: 'salt',
			changes: [changes[0]],
		})
	);
});

// ============================================================================
// 2. src/client/conflicts/conflict-manager.ts
// ============================================================================

Deno.test('conflict-manager.ts: createConflictTiddler & resolveConflictSync cover all actions and QA-02/QA-14 invariants', async () => {
	const { $tw, wiki } = createSimpleTw();
	const { db, stores, toKey } = createTiddlyPwaMockDb();
	setTw($tw);

	const alerts: string[] = [];
	const thashFor = (title: string) => new TextEncoder().encode(`hash:${title}`).buffer;

	const host: any = {
		wiki,
		db,
		mackey: {} as CryptoKey,
		blobRegistry: new Map(),
		blobCache: new Map(),
		titleToHashB64: new Map(),
		_localDeviceIdentity: {
			deviceId: 'dev-studio-1',
			deviceName: 'Mac Studio',
			platform: 'Chrome on macOS',
		},
		logger: {
			log() {},
			alert: (msg: string) => alerts.push(msg),
		},
		titlehash: (title: string) => Promise.resolve(thashFor(title)),
		syncAppBadge() {},
		broadcastTabEvent() {},
		bindBlobTitle() {},
		releaseBlobForTitle() {},
	};

	try {
		// 1. createConflictTiddler stamps originDeviceId, originDeviceLabel, canonicalSeq
		const cTid = createConflictTiddler(
			host,
			{ title: 'SpecDoc', text: 'local-v1', tags: ['Arch'] },
			'SpecDoc',
			'local',
			new Date('2026-12-21T08:00:00.000Z'),
			{
				kind: 'field-conflict',
				conflictingFields: ['text'],
				autoMergedFields: ['tags'],
				deleteSide: null,
				canonicalSeq: 42,
				base: { title: 'SpecDoc', text: 'base-v0' },
				local: { title: 'SpecDoc', text: 'local-v1', custom: 'L' },
				remote: { title: 'SpecDoc', text: 'remote-v1', custom: 'R' },
			},
		);
		const payload = JSON.parse(String(cTid.fields['tiddlypwa-conflict-payload']));
		assertEquals(payload.originDeviceId, 'dev-studio-1');
		assertEquals(payload.originDeviceLabel, 'Mac Studio');
		assertEquals(payload.canonicalSeq, 42);
		assertEquals(cTid.fields['tiddlypwa-conflict-of'], 'SpecDoc');
		assert($tw.utils.parseStringArray(cTid.fields.tags).includes('$:/tags/TiddlyPWA/Conflict'));

		// Seed baseEnc in Mock IDB to verify resolveConflictSync prunes it
		const specHash = new Uint8Array(thashFor('SpecDoc'));
		stores.tiddlers.set(toKey(specHash), {
			thash: specHash,
			baseEnc: { iv: new Uint8Array(12), ct: new Uint8Array(16) },
		});

		// 2. keep-local: applies payload.local, removes draft, prunes baseEnc
		wiki.addTiddler({ title: 'SpecDoc', text: 'remote-v1', custom: 'R' });
		wiki.addTiddler({ title: "Draft of 'SpecDoc'", 'draft.of': 'SpecDoc', text: 'wip' });
		wiki.addTiddler(cTid);
		await resolveConflictSync(host, {
			conflictTid: cTid,
			conflictTitle: String(cTid.fields.title),
			action: 'keep-local',
		});
		assertEquals(wiki.getTiddler('SpecDoc').fields.text, 'local-v1');
		assertEquals(wiki.getTiddler('SpecDoc').fields.custom, 'L');
		assertEquals(wiki.tiddlerExists("Draft of 'SpecDoc'"), false);
		assertEquals(wiki.tiddlerExists(String(cTid.fields.title)), false);
		assertEquals(stores.tiddlers.get(toKey(specHash)).baseEnc, undefined);

		// 3. keep-remote with unchanged canonical (canonical === payload.local) -> updates canonical to payload.remote
		wiki.addTiddler(cTid);
		await resolveConflictSync(host, {
			conflictTid: cTid,
			conflictTitle: String(cTid.fields.title),
			action: 'keep-remote',
		});
		assertEquals(wiki.getTiddler('SpecDoc').fields.text, 'remote-v1');
		assertEquals(wiki.getTiddler('SpecDoc').fields.custom, 'R');

		// 4. keep-remote with newer canonical v2 -> MUST preserve v2 (QA-02)
		wiki.addTiddler({ title: 'SpecDoc', text: 'canonical-v2-newer', custom: 'V2' });
		wiki.addTiddler(cTid);
		await resolveConflictSync(host, {
			conflictTid: cTid,
			conflictTitle: String(cTid.fields.title),
			action: 'keep-remote',
		});
		assertEquals(wiki.getTiddler('SpecDoc').fields.text, 'canonical-v2-newer');
		assertEquals(wiki.getTiddler('SpecDoc').fields.custom, 'V2');

		// 5. keep-current -> preserves live canonical v2 explicitly
		wiki.addTiddler(cTid);
		await resolveConflictSync(host, {
			conflictTid: cTid,
			conflictTitle: String(cTid.fields.title),
			action: 'keep-current',
		});
		assertEquals(wiki.getTiddler('SpecDoc').fields.text, 'canonical-v2-newer');

		// 6. restore-snapshot -> explicitly restores payload.remote (v1) even over v2
		wiki.addTiddler(cTid);
		await resolveConflictSync(host, {
			conflictTid: cTid,
			conflictTitle: String(cTid.fields.title),
			action: 'restore-snapshot',
		});
		assertEquals(wiki.getTiddler('SpecDoc').fields.text, 'remote-v1');
		assertEquals(wiki.getTiddler('SpecDoc').fields.custom, 'R');

		// 7. apply-merged (merged resolution) + invalid JSON rejection
		wiki.addTiddler(cTid);
		await resolveConflictSync(host, {
			conflictTid: cTid,
			conflictTitle: String(cTid.fields.title),
			action: 'apply-merged',
			mergedFields: '{invalid-json',
		});
		assertEquals(alerts.length, 1);
		assertEquals(
			wiki.tiddlerExists(String(cTid.fields.title)),
			true,
			'Invalid JSON must abort without deleting conflict',
		);

		await resolveConflictSync(host, {
			conflictTid: cTid,
			conflictTitle: String(cTid.fields.title),
			action: 'apply-merged',
			mergedFields: JSON.stringify({
				title: 'SpecDoc',
				text: 'merged-final',
				tags: ['Arch', 'Merged', '$:/tags/TiddlyPWA/Conflict'],
			}),
		});
		assertEquals(wiki.getTiddler('SpecDoc').fields.text, 'merged-final');
		assertEquals(wiki.getTiddler('SpecDoc').fields.tags, ['Arch', 'Merged']);

		// 8. delete-conflict: keep-edited & confirm-delete
		const delConflict = createConflictTiddler(
			host,
			{ title: 'TempNote', text: 'Edited before remote delete' },
			'TempNote',
			'local',
			new Date('2026-12-21T09:00:00.000Z'),
			{
				kind: 'delete-conflict',
				deleteSide: 'remote',
				conflictingFields: ['*'],
				autoMergedFields: [],
				base: { title: 'TempNote', text: 'Base' },
				local: { title: 'TempNote', text: 'Edited before remote delete' },
				remote: null,
			},
		);
		wiki.addTiddler(delConflict);
		await resolveConflictSync(host, {
			conflictTid: delConflict,
			conflictTitle: String(delConflict.fields.title),
			action: 'keep-edited',
		});
		assertEquals(wiki.getTiddler('TempNote').fields.text, 'Edited before remote delete');

		wiki.addTiddler(delConflict);
		await resolveConflictSync(host, {
			conflictTid: delConflict,
			conflictTitle: String(delConflict.fields.title),
			action: 'confirm-delete',
		});
		assertEquals(wiki.tiddlerExists('TempNote'), false);
		assertEquals(wiki.tiddlerExists(String(delConflict.fields.title)), false);
	} finally {
		setTw(null);
	}
});

// ============================================================================
// 3. src/client/pwa/pairing-client.ts (Flow A, Flow B, validation & errors)
// ============================================================================

Deno.test('pairing-client.ts: Flow A (init/claim/approve/complete) & Flow B (request_create/short-code) E2EE pairing and validation', async () => {
	const { wiki: wikiA } = createSimpleTw();
	const { wiki: wikiB } = createSimpleTw();

	// In-memory pairing server state shared between Device A (trusted) and Device B (new)
	const sessions = new Map<string, any>();
	const byShortCode = new Map<string, any>();
	let seq = 1;

	const serverUrl = 'https://wiki.example.com/halftoken0123456789abc/tid.dly';
	const wikiToken = 'halftoken0123456789abc_secrethalf9876543210';
	const halftoken = extractHalftokenFromPathname('/halftoken0123456789abc/app.html')!;
	assertEquals(halftoken, 'halftoken0123456789abc');
	assertEquals(extractHalftokenFromPathname('/short/app.html'), null);

	const testSalt = new Uint8Array(32).fill(4);
	const testDek = new Uint8Array(32).fill(9);

	const hostA: any = {
		wiki: wikiA,
		salt: testSalt,
		keyEnvelope: { v: 2, slots: [] },
		keyEnvelopeVersion: 2,
		getPrimarySyncServer: () => Promise.resolve({ url: serverUrl, token: wikiToken, lastSeq: 1 }),
		withStepUpBasebits: async (_reason: string, fn: (dek: Uint8Array<ArrayBuffer>) => Promise<void>) => {
			await fn(testDek);
			return true;
		},
		rpcToServer: (_server: any, body: Record<string, any>) => {
			if (body.op === 'pairing_init') {
				const sessionId = `sess-${seq++}`;
				const shortCode = `ABCD${seq}XYZ`;
				const rec = {
					sessionId,
					shortCode,
					status: 'waiting',
					ephPubA: body.ephPubA,
					expiresAt: Date.now() + 60_000,
				};
				sessions.set(sessionId, rec);
				byShortCode.set(shortCode, rec);
				return Promise.resolve({ sessionId, shortCode, expiresAt: rec.expiresAt });
			}
			if (body.op === 'pairing_status') {
				const rec = body.sessionId ? sessions.get(body.sessionId) : byShortCode.get(body.shortCode);
				if (!rec) return Promise.resolve({ status: 'not_found' });
				return Promise.resolve({ ...rec });
			}
			if (body.op === 'pairing_approve') {
				const rec = sessions.get(body.sessionId);
				rec.status = 'approved';
				rec.encPayload = body.encPayload;
				if (body.ephPubA) rec.ephPubA = body.ephPubA;
				return Promise.resolve({ ok: true });
			}
			return Promise.reject(new Error(`Unexpected op: ${body.op}`));
		},
	};

	const hostB: any = {
		wiki: wikiB,
		_serverClockOffsetMs: 0,
		store: {
			getDevice: () => Promise.resolve(null),
			putDevice: () => Promise.resolve(),
		},
		getScopePath: () => '/halftoken0123456789abc/',
	};

	const origLocation = (globalThis as any).location;
	const origFetch = globalThis.fetch;
	const origSetTimeout = globalThis.setTimeout;
	(globalThis as any).location = {
		origin: 'https://wiki.example.com',
		pathname: '/halftoken0123456789abc/app.html',
		href: 'https://wiki.example.com/halftoken0123456789abc/app.html',
	};

	// Speed up the 2000ms poll interval in runNewDevicePairingFlow during tests
	(globalThis as any).setTimeout = (fn: (...args: any[]) => void, ms?: number, ...args: any[]) =>
		origSetTimeout(fn, ms === 2000 ? 5 : ms, ...args);

	let flowMode: 'flowA' | 'flowB' | 'error' | 'notFound' = 'flowA';
	globalThis.fetch = ((_url: any, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body || '{}'));
		if (flowMode === 'error') {
			return Promise.resolve(new Response(JSON.stringify({ error: 'EINVALIDCODE' }), { status: 400 }));
		}
		if (body.op === 'pairing_claim') {
			const rec = sessions.get(body.sessionId);
			if (!rec) return Promise.resolve(new Response(JSON.stringify({ error: 'ENOTFOUND' }), { status: 404 }));
			rec.status = 'claimed';
			rec.deviceIdB = body.deviceIdB;
			rec.devicePubB = body.devicePubB;
			rec.ephPubB = body.ephPubB;
			rec.deviceHint = body.deviceHint;
			// Notify Device A as if SSE pairing_request arrived
			onPairingRequestEvent(hostA, rec.sessionId);
			return Promise.resolve(
				new Response(
					JSON.stringify({
						sessionId: rec.sessionId,
						ephPubA: rec.ephPubA,
						expiresAt: rec.expiresAt,
					}),
					{ status: 200 },
				),
			);
		}
		if (body.op === 'pairing_request_create') {
			const sessionId = `sess-b-${seq++}`;
			const shortCode = 'PAIR9999';
			const rec = {
				sessionId,
				shortCode,
				status: 'claimed',
				deviceIdB: body.deviceIdB,
				devicePubB: body.devicePubB,
				ephPubB: body.ephPubB,
				deviceHint: body.deviceHint,
				expiresAt: Date.now() + 60_000,
			};
			sessions.set(sessionId, rec);
			byShortCode.set(shortCode, rec);
			return Promise.resolve(
				new Response(
					JSON.stringify({
						sessionId,
						shortCode,
						expiresAt: rec.expiresAt,
					}),
					{ status: 200 },
				),
			);
		}
		if (body.op === 'pairing_complete') {
			if (flowMode === 'notFound') {
				return Promise.resolve(new Response(JSON.stringify({ error: 'ENOTFOUND' }), { status: 404 }));
			}
			const rec = sessions.get(body.sessionId);
			if (rec?.status === 'approved') {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							status: 'approved',
							encPayload: rec.encPayload,
							ephPubA: rec.ephPubA,
						}),
						{ status: 200 },
					),
				);
			}
			return Promise.resolve(new Response(JSON.stringify({ status: rec?.status || 'waiting' }), { status: 200 }));
		}
		return Promise.resolve(new Response(JSON.stringify({ error: 'EUNKNOWN' }), { status: 400 }));
	}) as any;

	try {
		// --- Flow A: Trusted Device A initiates -> Device B claims QR -> SAS matches -> A approves with DEK -> B decrypts ---
		await startPairingSession(hostA);
		assertEquals(wikiA.getTiddlerText('$:/status/TiddlyPWAPairStatus'), 'waiting');
		const pairUrl = wikiA.getTiddlerText('$:/temp/TiddlyPWAPairUrl');
		const hashPart = pairUrl.split('#pair=')[1];
		const [sessionIdA, qrSecA] = hashPart.split('.').map(decodeURIComponent);

		const statusHtmlA: string[] = [];
		const flowAPromise = runNewDevicePairingFlow(hostB, {
			mode: 'qr_claim',
			sessionId: sessionIdA,
			qrSec: qrSecA,
			serverUrl,
			halftoken,
			onStatus: (html) => statusHtmlA.push(html),
		});

		// Wait for Device A to process the claim notification and compute SAS
		for (let i = 0; i < 40 && wikiA.getTiddlerText('$:/status/TiddlyPWAPairStatus') !== 'claimed'; i++) {
			await new Promise((r) => origSetTimeout(r, 5));
		}
		assertEquals(wikiA.getTiddlerText('$:/status/TiddlyPWAPairStatus'), 'claimed');
		const sasA = wikiA.getTiddlerText('$:/temp/TiddlyPWAPairSasCode');
		assert(/^\d{3}-\d{3}$/.test(sasA), `SAS code must be formatted as 6 digits (NNN-NNN), got "${sasA}"`);
		assert(statusHtmlA.some((h) => h.includes(sasA)), 'Device B must derive identical 6-digit SAS code');

		// Approve with Instant Unlock (DEK included)
		await approveActivePairing(hostA, { includeDek: true });
		assertEquals(wikiA.getTiddlerText('$:/status/TiddlyPWAPairStatus'), 'approved');

		const completedA = await flowAPromise;
		assert(completedA, 'Flow A must complete cleanly');
		assertEquals(completedA.wikiToken, wikiToken);
		assertEquals(completedA.salt, testSalt);
		assertEquals(completedA.dek, testDek);

		// --- Flow B: New Device B creates short-code -> Trusted Device A looks up code -> approves (device-only) -> B decrypts ---
		flowMode = 'flowB';
		const statusHtmlB: string[] = [];
		const flowBPromise = runNewDevicePairingFlow(hostB, {
			mode: 'new_device_init',
			serverUrl,
			halftoken,
			onStatus: (html) => statusHtmlB.push(html),
		});

		for (let i = 0; i < 40 && !byShortCode.has('PAIR9999'); i++) {
			await new Promise((r) => origSetTimeout(r, 5));
		}
		assert(statusHtmlB.some((h) => h.includes('PAIR9999')), 'Flow B status must render short code');

		// Device A enters the 8-char code, customizes device name, and approves without DEK
		wikiA.addTiddler({ title: '$:/temp/TiddlyPWAPairApproveCode', text: 'pair-9999' });
		await lookupPairingCodeForApproval(hostA);
		assertEquals(wikiA.getTiddlerText('$:/status/TiddlyPWAPairStatus'), 'claimed');
		wikiA.addTiddler({ title: '$:/temp/TiddlyPWAPairDeviceName', text: 'Work Firefox' });
		await approveActivePairing(hostA, { includeDek: false });

		const completedB = await flowBPromise;
		assert(completedB, 'Flow B must complete cleanly');
		assertEquals(completedB.wikiToken, wikiToken);
		assertEquals(completedB.dek, null);
		assertEquals(completedB.approvedDeviceName, 'Work Firefox');

		// --- Helper & Regression Checks ---
		assertEquals(parsePairingInput('https://example.com/abc/app.html#pair=sess12345678.sec999'), {
			kind: 'pair_url',
			sessionId: 'sess12345678',
			qrSec: 'sec999',
		});
		assertEquals(
			parsePairingInput('https://example.com/abc/app.html#token=tok123&ticket=ticket_value_0123456789'),
			{
				kind: 'ticket',
				ticket: 'ticket_value_0123456789',
				token: 'tok123',
			},
		);
		assertEquals(parsePairingInput('ab12 cd34'), { kind: 'short_code', code: 'AB12-CD34' });
		assertEquals(formatPairingCountdown(1000 + 125_000, 1000), '2:05');

		// updatePairUrl must NOT clobber an active E2EE #pair= session URL
		await startPairingSession(hostA);
		const activeUrl = wikiA.getTiddlerText('$:/temp/TiddlyPWAPairUrl');
		assert(activeUrl.includes('#pair='));
		await updatePairUrl({
			...hostA,
			db: {} as any,
			getSyncServers: () => Promise.resolve([{ url: serverUrl, token: wikiToken }]),
		});
		assertEquals(wikiA.getTiddlerText('$:/temp/TiddlyPWAPairUrl'), activeUrl);
		cancelActivePairing(hostA);

		// --- Validation & Error Handling ---
		// 1. Empty code lookup
		wikiA.deleteTiddler('$:/temp/TiddlyPWAPairApproveCode');
		await lookupPairingCodeForApproval(hostA);
		assert(wikiA.getTiddlerText('$:/status/TiddlyPWADevicesNotice').includes('Enter the 8-character'));

		// 2. Non-existent code lookup
		wikiA.addTiddler({ title: '$:/temp/TiddlyPWAPairApproveCode', text: 'NOPE0000' });
		await lookupPairingCodeForApproval(hostA);
		assert(wikiA.getTiddlerText('$:/status/TiddlyPWADevicesNotice').includes('No active pairing request'));

		// 3. Approve with no active claimed session
		cancelActivePairing(hostA);
		await approveActivePairing(hostA);
		assert(wikiA.getTiddlerText('$:/status/TiddlyPWADevicesNotice').includes('No claimed pairing request'));

		// 4. Start pairing with no sync server connected
		const noSrvHost: any = {
			wiki: createSimpleTw().wiki,
			getPrimarySyncServer: () => Promise.resolve(null),
		};
		await startPairingSession(noSrvHost);
		assertEquals(noSrvHost.wiki.getTiddlerText('$:/status/TiddlyPWADevicesNotice'), 'Connect a sync server first.');

		// 5. Server HTTP error during claim rejects cleanly
		flowMode = 'error';
		await assertRejects(
			() =>
				runNewDevicePairingFlow(hostB, {
					mode: 'qr_claim',
					sessionId: 'bad',
					qrSec: 'sec',
					serverUrl,
					halftoken,
					onStatus: () => {},
				}),
			Error,
			'EINVALIDCODE',
		);

		// 6. AbortSignal cancels polling cleanly and returns null
		flowMode = 'flowB';
		const ac = new AbortController();
		const abortedPromise = runNewDevicePairingFlow(hostB, {
			mode: 'new_device_init',
			serverUrl,
			halftoken,
			onStatus: () => ac.abort(),
			signal: ac.signal,
		});
		assertEquals(await abortedPromise, null);

		// 7. In-wiki self-pairing recovery: startInWikiSelfPairing + submitManualPairingTicket
		const wikiSelf = createSimpleTw().wiki;
		wikiSelf.addTiddler({ title: '$:/status/TiddlyPWADeviceReenrollRequired', text: 'yes' });
		let selfSyncTriggered = 0;
		let selfRealtimeStarted = 0;
		let selfRegisteredTicket: string | null = null;
		const hostSelf: any = {
			wiki: wikiSelf,
			store: {
				getDevice: () => Promise.resolve(null),
				putDevice: () => Promise.resolve(),
			},
			getPrimarySyncServer: () => Promise.resolve({ url: serverUrl, token: wikiToken }),
			getServerSyncKey: (s: any) => `${s.url}|${s.token}`,
			getScopePath: () => `/${halftoken}/`,
			ensureDeviceRegistered: () => {
				selfRegisteredTicket = hostSelf._pendingPairingTicket || null;
				return Promise.resolve();
			},
			updateSyncUiStatus: () => 'synced',
			startRealtimeMonitor: () => {
				selfRealtimeStarted++;
			},
			backgroundSync: () => {
				selfSyncTriggered++;
			},
		};
		// 7a. startInWikiSelfPairing generates code, Device A approves, clears reenroll flag & triggers sync
		const selfPairPromise = startInWikiSelfPairing(hostSelf);
		for (let i = 0; i < 40 && wikiSelf.getTiddlerText('$:/status/TiddlyPWASelfPairStatus') !== 'waiting'; i++) {
			await new Promise((r) => origSetTimeout(r, 5));
		}
		assertEquals(wikiSelf.getTiddlerText('$:/status/TiddlyPWASelfPairStatus'), 'waiting');
		const selfCode = wikiSelf.getTiddlerText('$:/temp/TiddlyPWASelfPairCode');
		assertEquals(selfCode, 'PAIR9999');
		wikiA.addTiddler({ title: '$:/temp/TiddlyPWAPairApproveCode', text: selfCode });
		await lookupPairingCodeForApproval(hostA);
		await approveActivePairing(hostA, { includeDek: false });
		await selfPairPromise;
		assertEquals(wikiSelf.getTiddlerText('$:/status/TiddlyPWADeviceReenrollRequired'), '');
		assertEquals(selfSyncTriggered, 1);
		assertEquals(selfRealtimeStarted, 1);

		// 7b. submitManualPairingTicket rejects invalid input and accepts pasted Admin Pair Link
		assertEquals(await submitManualPairingTicket(hostSelf, 'not-a-ticket'), false);
		wikiSelf.addTiddler({ title: '$:/status/TiddlyPWADeviceReenrollRequired', text: 'yes' });
		const okTicket = await submitManualPairingTicket(
			hostSelf,
			`https://wiki.example.com/${halftoken}/app.html#token=${wikiToken}&ticket=admin_ticket_0123456789abcdef`,
		);
		assertEquals(okTicket, true);
		assertEquals(selfRegisteredTicket, 'admin_ticket_0123456789abcdef');
		assertEquals(wikiSelf.getTiddlerText('$:/status/TiddlyPWADeviceReenrollRequired'), '');
		assertEquals(selfSyncTriggered, 2);
		cancelInWikiSelfPairing(hostSelf);
	} finally {
		cancelActivePairing(hostA);
		(globalThis as any).setTimeout = origSetTimeout;
		globalThis.fetch = origFetch;
		(globalThis as any).location = origLocation;
	}
});

// ============================================================================
// 4. src/client/pwa/push-watcher-client.ts (QA-24 monitorGen race & QA-13 connected catch-up)
// ============================================================================

Deno.test('push-watcher-client.ts (QA-24): stopRealtimeMonitor during pending getSyncServers or titlehash leaks 0 SSE clients', async () => {
	let sseConstructed = 0;
	let sseConnected = 0;
	let sseDisconnected = 0;

	class SpySseClient {
		opts: any;
		constructor(opts: any) {
			this.opts = opts;
			sseConstructed++;
		}
		connect() {
			sseConnected++;
		}
		disconnect() {
			sseDisconnected++;
		}
	}

	const server = { url: 'https://sync.example.com/abc123/tid.dly', token: 'abc123def456', lastSeq: 1 };
	assertEquals(buildSseUrl(server as any), 'https://sync.example.com/api/events');

	// Case 1: stopRealtimeMonitor called while getSyncServers() is still pending
	let resolveServers!: (list: any[]) => void;
	const { wiki: wiki1 } = createSimpleTw();
	const host1: any = {
		wiki: wiki1,
		db: {},
		mackey: {} as CryptoKey,
		browserToken: 'tab-1',
		deviceRevoked: false,
		isRealtimeLeader: true,
		sseClient: null,
		getScopePath: () => '/',
		getSyncServers: () =>
			new Promise((r) => {
				resolveServers = r;
			}),
		titlehash: () => Promise.resolve(new Uint8Array(16).buffer),
		getServerSyncKey: () => 'srv-key',
		getTabCoordModule: () => ({ SseClient: SpySseClient }),
	};

	const p1 = startRealtimeMonitorInner(host1);
	stopRealtimeMonitor(host1);
	resolveServers([server]);
	await p1;

	assertEquals(sseConstructed, 0, 'Must leak 0 SSE clients when stopped during pending getSyncServers');
	assertEquals(sseConnected, 0);
	assertEquals(host1.sseClient, null);

	// Case 2: stopRealtimeMonitor called while titlehash() is still pending
	let resolveTitlehash!: (buf: ArrayBuffer) => void;
	const { wiki: wiki2 } = createSimpleTw();
	const host2: any = {
		wiki: wiki2,
		db: {},
		mackey: {} as CryptoKey,
		browserToken: 'tab-2',
		deviceRevoked: false,
		isRealtimeLeader: true,
		sseClient: null,
		getScopePath: () => '/',
		getSyncServers: () => Promise.resolve([server]),
		titlehash: () =>
			new Promise((r) => {
				resolveTitlehash = r;
			}),
		getServerSyncKey: () => 'srv-key',
		getTabCoordModule: () => ({ SseClient: SpySseClient }),
	};

	const p2 = startRealtimeMonitorInner(host2);
	// Let getSyncServers resolve so startRealtimeMonitorInner reaches await titlehash(...)
	await Promise.resolve();
	await Promise.resolve();
	stopRealtimeMonitor(host2);
	resolveTitlehash(new Uint8Array(16).buffer);
	await p2;

	assertEquals(sseConstructed, 0, 'Must leak 0 SSE clients when stopped during pending titlehash');
	assertEquals(sseConnected, 0);
	assertEquals(host2.sseClient, null);
	assertEquals(sseDisconnected, 0);
});

Deno.test('push-watcher-client.ts (QA-13): event: connected triggers catch-up pull on server ahead and on every reconnect', async () => {
	const { wiki } = createSimpleTw();
	const captured: { onEvent: ((evt: any) => void) | null } = { onEvent: null };
	let backgroundSyncCalls = 0;
	let primaryLastSeq = 5;

	class MockSseClient {
		opts: any;
		disconnected = false;
		constructor(opts: any) {
			this.opts = opts;
			captured.onEvent = opts.onEvent;
		}
		connect() {}
		disconnect() {
			this.disconnected = true;
		}
	}

	const server = { url: 'https://sync.example.com/tid.dly', token: 'tok-qa13', lastSeq: 5 };
	const origSetTimeout = globalThis.setTimeout;
	const origClearTimeout = globalThis.clearTimeout;
	const scheduledCallbacks: Array<() => void> = [];

	// Capture scheduleRealtimePull timers without leaving active Deno timers
	(globalThis as any).setTimeout = (fn: () => void, _ms?: number) => {
		scheduledCallbacks.push(fn);
		return scheduledCallbacks.length;
	};
	(globalThis as any).clearTimeout = (_id?: number) => {};

	const host: any = {
		wiki,
		db: {},
		mackey: {} as CryptoKey,
		browserToken: 'tab-self',
		deviceRevoked: false,
		isRealtimeLeader: true,
		sseClient: null,
		realtimePullTimer: null,
		getScopePath: () => '/',
		isReady: () => true,
		getSyncServers: () => Promise.resolve([server]),
		getPrimarySyncServer: () => Promise.resolve({ ...server, lastSeq: primaryLastSeq }),
		titlehash: () => Promise.resolve(new Uint8Array(16).buffer),
		getServerSyncKey: () => 'srv-key',
		getTabCoordModule: () => ({ SseClient: MockSseClient }),
		backgroundSync: () => {
			backgroundSyncCalls++;
		},
	};

	try {
		await startRealtimeMonitorInner(host);
		assert(captured.onEvent, 'Expected SseClient to register onEvent handler');

		// 1. Initial connected with rev === localSeq (5 === 5) -> NO redundant catch-up pull
		captured.onEvent({ event: 'connected', rev: 5 });
		await Promise.resolve();
		await Promise.resolve();
		assertEquals(scheduledCallbacks.length, 0, 'Initial connected at same rev must not trigger redundant pull');

		// 2. Reconnect connected (wasConnectedBefore === true) even at same rev -> MUST trigger catch-up pull (QA-13)
		captured.onEvent({ event: 'connected', rev: 5 });
		assertEquals(scheduledCallbacks.length, 1, 'Reconnect connected event must schedule catch-up pull');
		scheduledCallbacks.shift()!();
		assertEquals(backgroundSyncCalls, 1);

		// 3. Fresh monitor where initial connected has rev > localSeq (12 > 5) -> MUST trigger catch-up pull
		stopRealtimeMonitor(host);
		primaryLastSeq = 5;
		await startRealtimeMonitorInner(host);
		assert(captured.onEvent, 'Expected SseClient to register onEvent handler after restart');
		captured.onEvent({ event: 'connected', rev: 12 });
		await Promise.resolve();
		await Promise.resolve();
		assertEquals(scheduledCallbacks.length, 1, 'Initial connected with rev > localSeq must schedule catch-up pull');
		scheduledCallbacks.shift()!();
		assertEquals(backgroundSyncCalls, 2);

		// 4. event: sync from own browserToken is ignored; foreign origin triggers pull
		captured.onEvent({ event: 'sync', rev: 13, origin: 'tab-self' });
		assertEquals(scheduledCallbacks.length, 0, 'Own-origin sync event must be ignored');
		captured.onEvent({ event: 'sync', rev: 14, origin: 'tab-other' });
		assertEquals(scheduledCallbacks.length, 1, 'Foreign-origin sync event must schedule pull');
	} finally {
		stopRealtimeMonitor(host);
		host.tabCoord?.close?.();
		(globalThis as any).setTimeout = origSetTimeout;
		(globalThis as any).clearTimeout = origClearTimeout;
	}
});

Deno.test('Root-scope & long-prefix pairing: startInWikiSelfPairing prefers server.token halftoken over pathname segments', async () => {
	const wikiToken = 'real_halftoken_prefix_1234567890_second_half_xyz';
	const expectedHalftoken = wikiToken.slice(0, Math.floor(wikiToken.length / 2));
	const capturedBodies: Array<Record<string, unknown>> = [];

	const { wiki } = createSimpleTw();
	const host: any = {
		wiki,
		db: {},
		getPrimarySyncServer: () =>
			Promise.resolve({
				url: 'https://notes.example.com/tid.dly',
				token: wikiToken,
				lastSync: new Date(0),
			}),
		getScopePath: () => '/',
	};

	const origLocation = (globalThis as any).location;
	const origFetch = globalThis.fetch;
	(globalThis as any).location = {
		origin: 'https://notes.example.com',
		// Contains a >=21-char prefix segment that must NOT override the authoritative token halftoken
		pathname: '/very_long_reverse_proxy_subpath_prefix/app.html',
		href: 'https://notes.example.com/very_long_reverse_proxy_subpath_prefix/app.html',
	};
	globalThis.fetch = ((_url: any, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body || '{}'));
		capturedBodies.push(body);
		return Promise.resolve(new Response(JSON.stringify({ error: 'EABORTTEST' }), { status: 400 }));
	}) as typeof fetch;

	try {
		await startInWikiSelfPairing(host);
		assertEquals(capturedBodies.length, 1);
		assertEquals(capturedBodies[0].op, 'pairing_request_create');
		assertEquals(capturedBodies[0].halftoken, expectedHalftoken);
	} finally {
		(globalThis as any).location = origLocation;
		globalThis.fetch = origFetch;
	}
});
