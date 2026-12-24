import { assert, assertEquals, assertFalse, assertStringIncludes } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { SseBroker } from './sse.ts';
import {
	buildTestDeviceHeaders,
	createTestDeviceIdentity,
	postSignedRpc,
	registerTestDevice,
	type TestDeviceIdentity,
} from './test_device_helper.ts';

const TEST_ADMIN_SALT = 'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o';
const TEST_ADMIN_HASH = 'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ';

function createApp(
	basepath = '',
	options?: {
		corsOrigin?: string;
		maxSsePerWiki?: number;
		maxSseTotal?: number;
		sseHeartbeatMs?: number;
	},
): TiddlyPWASyncApp {
	return new TiddlyPWASyncApp(
		new SQLiteDatastore(),
		TEST_ADMIN_SALT,
		TEST_ADMIN_HASH,
		basepath,
		undefined,
		{
			corsOrigin: options?.corsOrigin,
			maxSsePerWiki: options?.maxSsePerWiki,
			maxSseTotal: options?.maxSseTotal,
			sseHeartbeatMs: options?.sseHeartbeatMs ?? 0,
		},
	);
}

async function createWiki(app: TiddlyPWASyncApp, basepath = ''): Promise<string> {
	const resp = await app.handle(
		new Request(`http://example.com${basepath}/api/admin/rpc`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ tiddlypwa: 1, op: 'create', atoken: 'test' }),
		}),
	);
	assertEquals(resp.status, 201);
	const json = (await resp.json()) as { token: string };
	return json.token;
}

interface RegisteredTestDev {
	identity: TestDeviceIdentity;
	sseHeaders: (basepath?: string) => Promise<Record<string, string>>;
	post: (
		data: Record<string, unknown>,
		extraHeaders?: Record<string, string>,
		opts?: { includeStepUp?: boolean; basepath?: string },
	) => Promise<Response>;
}

async function registerDevice(
	app: TiddlyPWASyncApp,
	token: string,
	authcode: string,
	basepath = '',
): Promise<RegisteredTestDev> {
	const identity = await createTestDeviceIdentity();
	await registerTestDevice(app, token, authcode, identity, { url: `http://example.com${basepath}/tid.dly` });
	return {
		identity,
		sseHeaders: async (bp = basepath) =>
			(await buildTestDeviceHeaders(identity, {
				method: 'GET',
				pathname: `${bp}/api/events`,
				op: 'sse',
			})).headers,
		post: (data, extraHeaders, opts) =>
			postSignedRpc(app, identity, data, {
				url: `http://example.com${opts?.basepath ?? basepath}/tid.dly`,
				extraHeaders,
				includeStepUp: opts?.includeStepUp,
			}),
	};
}

class SseFrameReader {
	#reader: ReadableStreamDefaultReader<Uint8Array>;
	#decoder = new TextDecoder();
	#buffer = '';

	constructor(stream: ReadableStream<Uint8Array>) {
		this.#reader = stream.getReader();
	}

	async nextFrame(): Promise<string | null> {
		while (true) {
			const idx = this.#buffer.indexOf('\n\n');
			if (idx !== -1) {
				const frame = this.#buffer.slice(0, idx + 2);
				this.#buffer = this.#buffer.slice(idx + 2);
				return frame;
			}
			const { done, value } = await this.#reader.read();
			if (done) {
				if (this.#buffer.length > 0) {
					const rest = this.#buffer;
					this.#buffer = '';
					return rest;
				}
				return null;
			}
			this.#buffer += this.#decoder.decode(value, { stream: true });
		}
	}

	async close(): Promise<void> {
		await this.#reader.cancel();
	}
}

function parseSseEvent(frame: string): { event: string; data: Record<string, unknown> } {
	const lines = frame.trim().split('\n');
	let event = '';
	let dataStr = '';
	for (const line of lines) {
		if (line.startsWith('event: ')) event = line.slice(7);
		else if (line.startsWith('data: ')) dataStr = line.slice(6);
	}
	return { event, data: JSON.parse(dataStr) as Record<string, unknown> };
}

function makeValidEnvelopeV2(): Record<string, unknown> {
	const salt = encodeBase64(new Uint8Array(32).fill(7));
	const iv = encodeBase64(new Uint8Array(12).fill(3));
	const wrappedDek = encodeBase64(new Uint8Array(48).fill(9));
	return {
		version: 2,
		kdf: { alg: 'argon2id', m: 65536, t: 3, p: 1 },
		passphraseSlot: { salt, iv, wrappedDek },
		recoverySlot: null,
	};
}

Deno.test('SseBroker unit: revisions, notify, caps, disconnect, and closeAll', async () => {
	const broker = new SseBroker({ maxPerWiki: 2, maxTotal: 3, heartbeatMs: 0 });
	assertEquals(broker.totalConnections, 0);
	assertEquals(broker.wikiConnectionCount('wiki-a'), 0);
	assertEquals(broker.getRevision('wiki-a'), 0);

	const sub1 = broker.subscribe('wiki-a');
	assert(sub1.ok);
	const sub2 = broker.subscribe('wiki-a');
	assert(sub2.ok);
	assertEquals(broker.totalConnections, 2);
	assertEquals(broker.wikiConnectionCount('wiki-a'), 2);

	const cappedWiki = broker.subscribe('wiki-a');
	assertFalse(cappedWiki.ok);
	assertEquals(cappedWiki.reason, 'per-wiki');

	const sub3 = broker.subscribe('wiki-b');
	assert(sub3.ok);
	assertEquals(broker.totalConnections, 3);

	const cappedTotal = broker.subscribe('wiki-c');
	assertFalse(cappedTotal.ok);
	assertEquals(cappedTotal.reason, 'total');

	const r1 = new SseFrameReader(sub1.stream);
	const r2 = new SseFrameReader(sub2.stream);
	const r3 = new SseFrameReader(sub3.stream);

	assertEquals(parseSseEvent((await r1.nextFrame())!), { event: 'connected', data: { rev: 0 } });
	assertEquals(parseSseEvent((await r2.nextFrame())!), { event: 'connected', data: { rev: 0 } });
	assertEquals(parseSseEvent((await r3.nextFrame())!), { event: 'connected', data: { rev: 0 } });

	const rev = broker.notify('wiki-a', 'client-1');
	assertEquals(rev, 1);
	assertEquals(broker.getRevision('wiki-a'), 1);
	assertEquals(parseSseEvent((await r1.nextFrame())!), { event: 'sync', data: { rev: 1, origin: 'client-1' } });
	assertEquals(parseSseEvent((await r2.nextFrame())!), { event: 'sync', data: { rev: 1, origin: 'client-1' } });

	const revExplicit = broker.notify('wiki-a', 'client-2', 5);
	assertEquals(revExplicit, 5);
	assertEquals(parseSseEvent((await r1.nextFrame())!), { event: 'sync', data: { rev: 5, origin: 'client-2' } });
	assertEquals(parseSseEvent((await r2.nextFrame())!), { event: 'sync', data: { rev: 5, origin: 'client-2' } });

	await r1.close();
	assertEquals(broker.wikiConnectionCount('wiki-a'), 1);
	assertEquals(broker.totalConnections, 2);

	broker.closeAll();
	assertEquals(broker.totalConnections, 0);
	assertEquals(broker.wikiConnectionCount('wiki-a'), 0);
	assertEquals(broker.wikiConnectionCount('wiki-b'), 0);
	assertEquals(await r2.nextFrame(), null);
	assertEquals(await r3.nextFrame(), null);
});

Deno.test('GET /api/events: auth enforcement and query-string credential rejection', async () => {
	const app = createApp();
	const token = await createWiki(app);
	const halftoken = token.slice(0, Math.floor(token.length / 2));

	// Missing headers -> 401 EAUTH
	const noAuth = await app.handle(new Request('http://example.com/api/events'));
	assertEquals(noAuth.status, 401);
	assertEquals(await noAuth.json(), { error: 'EAUTH' });

	// Unknown token -> 401 EAUTH
	const badTok = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': 'nonexistent-token' },
		}),
	);
	assertEquals(badTok.status, 401);
	assertEquals(await badTok.json(), { error: 'EAUTH' });

	// Query-string credentials -> 400 EPROTO (even with valid headers)
	for (const param of ['token', 'authcode', 'halftoken', 'ticket', 'TOKEN']) {
		const qpResp = await app.handle(
			new Request(`http://example.com/api/events?${param}=secret`, {
				headers: { 'x-tiddlypwa-token': token },
			}),
		);
		assertEquals(qpResp.status, 400, `expected 400 for query param ${param}`);
		assertEquals(await qpResp.json(), { error: 'EPROTO' });
	}

	// Unregistered request (even before authcode is bound) is rejected with 403 EDEVICEREVOKED
	const unboundUnreg = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token },
		}),
	);
	assertEquals(unboundUnreg.status, 403);
	await unboundUnreg.body!.cancel();

	// Bind authcode and register device via device_register
	const dev = await registerDevice(app, token, 'secret-auth');

	// Registered device + valid token + authcode -> 200
	const boundOkResp = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'secret-auth', ...(await dev.sseHeaders()) },
		}),
	);
	assertEquals(boundOkResp.status, 200);
	await boundOkResp.body!.cancel();

	// Bind check: halftoken with authcode & device -> 200
	const bindResp = await dev.post({
		op: 'sync_pull',
		token,
		authcode: 'secret-auth',
		sinceSeq: 0,
	});
	assertEquals(bindResp.status, 200);
	await bindResp.text();

	// Token without authcode after binding -> 401 EAUTH
	const missingAuthcode = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, ...(await dev.sseHeaders()) },
		}),
	);
	assertEquals(missingAuthcode.status, 401);
	assertEquals(await missingAuthcode.json(), { error: 'EAUTH' });

	// Token with wrong authcode -> 401 EAUTH
	const wrongAuthcode = await app.handle(
		new Request('http://example.com/api/events', {
			headers: {
				'x-tiddlypwa-token': token,
				'x-tiddlypwa-authcode': 'wrong-auth',
				...(await dev.sseHeaders()),
			},
		}),
	);
	assertEquals(wrongAuthcode.status, 401);
	assertEquals(await wrongAuthcode.json(), { error: 'EAUTH' });

	// Valid token + authcode -> 200
	const validTokenResp = await app.handle(
		new Request('http://example.com/api/events', {
			headers: {
				'x-tiddlypwa-token': token,
				'x-tiddlypwa-authcode': 'secret-auth',
				...(await dev.sseHeaders()),
			},
		}),
	);
	assertEquals(validTokenResp.status, 200);
	await validTokenResp.body!.cancel();

	// Valid halftoken (21+ base64url chars) + authcode -> 200
	const validHalfResp = await app.handle(
		new Request('http://example.com/api/events', {
			headers: {
				'x-tiddlypwa-halftoken': halftoken,
				'x-tiddlypwa-authcode': 'secret-auth',
				...(await dev.sseHeaders()),
			},
		}),
	);
	assertEquals(validHalfResp.status, 200);
	await validHalfResp.body!.cancel();

	// Short halftoken (<21 chars) -> 401 EAUTH
	const shortHalf = await app.handle(
		new Request('http://example.com/api/events', {
			headers: {
				'x-tiddlypwa-halftoken': halftoken.slice(0, 10),
				'x-tiddlypwa-authcode': 'secret-auth',
			},
		}),
	);
	assertEquals(shortHalf.status, 401);
	assertEquals(await shortHalf.json(), { error: 'EAUTH' });

	// Halftoken with wrong authcode -> 401 EAUTH
	const wrongHalfAuth = await app.handle(
		new Request('http://example.com/api/events', {
			headers: {
				'x-tiddlypwa-halftoken': halftoken,
				'x-tiddlypwa-authcode': 'wrong-auth',
			},
		}),
	);
	assertEquals(wrongHalfAuth.status, 401);
	assertEquals(await wrongHalfAuth.json(), { error: 'EAUTH' });

	app.shutdown();
});

Deno.test('GET /api/events: reverse-proxy headers, CORS_ORIGIN, OPTIONS preflight, and BASE_PATH', async () => {
	const app = createApp('/wiki', { corsOrigin: 'https://notes.example.com' });
	const token = await createWiki(app, '/wiki');
	const dev = await registerDevice(app, token, 'proxy-auth', '/wiki');

	// OPTIONS preflight
	const preflight = await app.handle(
		new Request('http://example.com/wiki/api/events', { method: 'OPTIONS' }),
	);
	assertEquals(preflight.status, 204);
	assertEquals(preflight.headers.get('access-control-allow-origin'), 'https://notes.example.com');
	assertEquals(preflight.headers.get('vary'), 'Origin');
	assertStringIncludes(preflight.headers.get('access-control-allow-methods') ?? '', 'GET');

	// Disallowed method -> 405
	const postResp = await app.handle(
		new Request('http://example.com/wiki/api/events', { method: 'POST' }),
	);
	assertEquals(postResp.status, 405);

	// GET with BASE_PATH
	const resp = await app.handle(
		new Request('http://example.com/wiki/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'proxy-auth', ...(await dev.sseHeaders()) },
		}),
	);
	assertEquals(resp.status, 200);
	assertEquals(resp.headers.get('content-type'), 'text/event-stream; charset=utf-8');
	assertEquals(resp.headers.get('cache-control'), 'no-cache, no-transform');
	assertEquals(resp.headers.get('x-accel-buffering'), 'no');
	assertEquals(resp.headers.get('access-control-allow-origin'), 'https://notes.example.com');
	assertEquals(resp.headers.get('vary'), 'Origin');

	await resp.body!.cancel();
	app.shutdown();
});

Deno.test('GET /api/events: zero-knowledge frames, X-Client-Id origin echo, and write triggers', async () => {
	const app = createApp('');
	const token = await createWiki(app);
	const authcode = 'zk-auth-secret-999';
	const dev = await registerDevice(app, token, authcode);

	const sseResp = await app.handle(
		new Request('http://example.com/api/events', {
			headers: {
				'x-tiddlypwa-token': token,
				'x-tiddlypwa-authcode': authcode,
				'x-client-id': 'listener-tab',
				...(await dev.sseHeaders()),
			},
		}),
	);
	assertEquals(sseResp.status, 200);
	const reader = new SseFrameReader(sseResp.body!);

	const connectedRaw = await reader.nextFrame();
	assert(connectedRaw !== null);
	const connectedEvt = parseSseEvent(connectedRaw);
	assertEquals(connectedEvt.event, 'connected');
	assertEquals(Object.keys(connectedEvt.data), ['rev']);
	assertEquals(connectedEvt.data.rev, 0);

	// Committed sync write with X-Client-Id header
	const thash = 'T3dP';
	const iv = 'QUFBQUFBQUFBQUFB';
	const ct = 'c2VjcmV0LXBsYWludGV4dA==';
	const syncWriteResp = await dev.post(
		{
			op: 'sync_push',
			token,
			authcode,
			browserToken: 'bt-ignored-when-header-present',
			changes: [{ thash, iv, ct, baseSeq: null }],
		},
		{ 'x-client-id': 'tab-alpha' },
	);
	assertEquals(syncWriteResp.status, 200);
	await syncWriteResp.text();

	const syncRaw1 = await reader.nextFrame();
	assert(syncRaw1 !== null);
	// Zero-knowledge assertion: no token, authcode, thash, or ciphertext in raw SSE frame
	assertFalse(syncRaw1.includes(token));
	assertFalse(syncRaw1.includes(authcode));
	assertFalse(syncRaw1.includes(thash));
	assertFalse(syncRaw1.includes(ct));

	const syncEvt1 = parseSseEvent(syncRaw1);
	assertEquals(syncEvt1.event, 'sync');
	assertEquals(Object.keys(syncEvt1.data).sort(), ['origin', 'rev']);
	assertEquals(syncEvt1.data, { rev: 1, origin: 'tab-alpha' });

	// Read-only sync (no changes) must NOT emit an SSE event
	const readOnlyResp = await dev.post({
		op: 'sync_pull',
		token,
		authcode,
		sinceSeq: 0,
	});
	assertEquals(readOnlyResp.status, 200);
	await readOnlyResp.text();
	assertEquals(app.sseBroker.getRevision(token), 1);

	// Sync write without X-Client-Id falls back to browserToken
	const syncWriteResp2 = await dev.post({
		op: 'sync_push',
		token,
		authcode,
		browserToken: 'bt-fallback',
		changes: [{ thash: 'VXdV', iv: 'QUFBQUFBQUFBQUFB', ct: 'MTExMQ==', baseSeq: null }],
	});
	assertEquals(syncWriteResp2.status, 200);
	await syncWriteResp2.text();

	const syncEvt2 = parseSseEvent((await reader.nextFrame())!);
	assertEquals(syncEvt2, { event: 'sync', data: { rev: 2, origin: 'bt-fallback' } });

	// update_key_envelope triggers SSE notify with X-Client-Id (server-enforced step-up)
	const envResp = await dev.post(
		{
			op: 'update_key_envelope',
			token,
			authcode,
			keyEnvelope: makeValidEnvelopeV2(),
			expectedVersion: 0,
		},
		{ 'x-client-id': 'key-rotator' },
		{ includeStepUp: true },
	);
	assertEquals(envResp.status, 200);
	await envResp.text();

	const syncEvt3 = parseSseEvent((await reader.nextFrame())!);
	assertEquals(syncEvt3, { event: 'sync', data: { rev: 3, origin: 'key-rotator' } });

	await reader.close();
	app.shutdown();
});

Deno.test('GET /api/events: heartbeat keepalive and zero leaked timers on disconnect', async () => {
	const app = createApp('', { sseHeartbeatMs: 30 });
	const token = await createWiki(app);
	const dev = await registerDevice(app, token, 'hb-auth');

	const resp = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'hb-auth', ...(await dev.sseHeaders()) },
		}),
	);
	assertEquals(resp.status, 200);
	assertEquals(app.sseBroker.totalConnections, 1);
	assertEquals(app.sseBroker.wikiConnectionCount(token), 1);

	const reader = new SseFrameReader(resp.body!);
	const connected = await reader.nextFrame();
	assertEquals(parseSseEvent(connected!), { event: 'connected', data: { rev: 0 } });

	const keepalive = await reader.nextFrame();
	assertEquals(keepalive, ': keepalive\n\n');

	await reader.close();
	assertEquals(app.sseBroker.totalConnections, 0);
	assertEquals(app.sseBroker.wikiConnectionCount(token), 0);
	app.shutdown();
});

Deno.test('GET /api/events: per-wiki and global caps enforce HTTP 429 ERATELIMIT', async () => {
	const app = createApp('', { maxSsePerWiki: 2, maxSseTotal: 3 });
	const wiki1 = await createWiki(app);
	const wiki2 = await createWiki(app);
	const dev1 = await registerDevice(app, wiki1, 'cap-auth-1');
	const dev2 = await registerDevice(app, wiki2, 'cap-auth-2');

	const openStream = async (tok: string, auth: string, dev: RegisteredTestDev) =>
		app.handle(
			new Request('http://example.com/api/events', {
				headers: { 'x-tiddlypwa-token': tok, 'x-tiddlypwa-authcode': auth, ...(await dev.sseHeaders()) },
			}),
		);

	const s1 = await openStream(wiki1, 'cap-auth-1', dev1);
	const s2 = await openStream(wiki1, 'cap-auth-1', dev1);
	assertEquals(s1.status, 200);
	assertEquals(s2.status, 200);

	// 3rd connection on wiki1 exceeds maxSsePerWiki (2)
	const perWikiRejected = await openStream(wiki1, 'cap-auth-1', dev1);
	assertEquals(perWikiRejected.status, 429);
	assertEquals(perWikiRejected.headers.get('retry-after'), '5');
	assertEquals(await perWikiRejected.json(), { error: 'ERATELIMIT' });

	// 1st connection on wiki2 succeeds (total = 3)
	const s3 = await openStream(wiki2, 'cap-auth-2', dev2);
	assertEquals(s3.status, 200);
	assertEquals(app.sseBroker.totalConnections, 3);

	// 2nd connection on wiki2 exceeds maxSseTotal (3)
	const totalRejected = await openStream(wiki2, 'cap-auth-2', dev2);
	assertEquals(totalRejected.status, 429);
	assertEquals(totalRejected.headers.get('retry-after'), '5');
	assertEquals(await totalRejected.json(), { error: 'ERATELIMIT' });

	// Closing one wiki1 stream frees a global slot
	await s1.body!.cancel();
	assertEquals(app.sseBroker.totalConnections, 2);

	const s4 = await openStream(wiki2, 'cap-auth-2', dev2);
	assertEquals(s4.status, 200);
	assertEquals(app.sseBroker.totalConnections, 3);

	await s2.body!.cancel();
	await s3.body!.cancel();
	await s4.body!.cancel();
	assertEquals(app.sseBroker.totalConnections, 0);
	app.shutdown();
});

Deno.test('GET /api/events: multi-wiki isolation', async () => {
	const app = createApp();
	const wiki1 = await createWiki(app);
	const wiki2 = await createWiki(app);
	const dev1 = await registerDevice(app, wiki1, 'a1');
	const dev2 = await registerDevice(app, wiki2, 'a2');

	const resp1 = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': wiki1, 'x-tiddlypwa-authcode': 'a1', ...(await dev1.sseHeaders()) },
		}),
	);
	const resp2 = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': wiki2, 'x-tiddlypwa-authcode': 'a2', ...(await dev2.sseHeaders()) },
		}),
	);
	const r1 = new SseFrameReader(resp1.body!);
	const r2 = new SseFrameReader(resp2.body!);
	assertEquals(parseSseEvent((await r1.nextFrame())!).event, 'connected');
	assertEquals(parseSseEvent((await r2.nextFrame())!).event, 'connected');

	// Write to wiki1
	const w1 = await dev1.post(
		{
			op: 'sync_push',
			token: wiki1,
			authcode: 'a1',
			changes: [{ thash: 'T3dP', iv: 'QUFBQUFBQUFBQUFB', ct: 'MTExMQ==', baseSeq: null }],
		},
		{ 'x-client-id': 'origin-w1' },
	);
	await w1.text();

	// Write to wiki2
	const w2 = await dev2.post(
		{
			op: 'sync_push',
			token: wiki2,
			authcode: 'a2',
			changes: [{ thash: 'T3dP', iv: 'QUFBQUFBQUFBQUFB', ct: 'MjIyMg==', baseSeq: null }],
		},
		{ 'x-client-id': 'origin-w2' },
	);
	await w2.text();

	assertEquals(parseSseEvent((await r1.nextFrame())!), { event: 'sync', data: { rev: 1, origin: 'origin-w1' } });
	assertEquals(parseSseEvent((await r2.nextFrame())!), { event: 'sync', data: { rev: 1, origin: 'origin-w2' } });

	await r1.close();
	await r2.close();
	app.shutdown();
});

Deno.test('GET /api/events: reader cancel cleanup and app.shutdown() immediate teardown', async () => {
	const app = createApp('', { sseHeartbeatMs: 5000 });
	const token = await createWiki(app);
	const dev = await registerDevice(app, token, 'shut-auth');

	// 1. Client disconnect via ReadableStream cancel()
	const respCancel = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'shut-auth', ...(await dev.sseHeaders()) },
		}),
	);
	assertEquals(respCancel.status, 200);
	assertEquals(app.sseBroker.totalConnections, 1);

	const rCancel = new SseFrameReader(respCancel.body!);
	assertEquals(parseSseEvent((await rCancel.nextFrame())!).event, 'connected');

	await rCancel.close();
	assertEquals(app.sseBroker.totalConnections, 0);
	assertEquals(app.sseBroker.wikiConnectionCount(token), 0);

	// 2. Server graceful shutdown tears down all active SSE streams immediately
	const resp1 = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'shut-auth', ...(await dev.sseHeaders()) },
		}),
	);
	const resp2 = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'shut-auth', ...(await dev.sseHeaders()) },
		}),
	);
	assertEquals(app.sseBroker.totalConnections, 2);

	const r1 = new SseFrameReader(resp1.body!);
	const r2 = new SseFrameReader(resp2.body!);
	assertEquals(parseSseEvent((await r1.nextFrame())!).event, 'connected');
	assertEquals(parseSseEvent((await r2.nextFrame())!).event, 'connected');

	app.shutdown();
	assertEquals(app.sseBroker.totalConnections, 0);
	assertEquals(app.sseBroker.wikiConnectionCount(token), 0);
	assertEquals(await r1.nextFrame(), null);
	assertEquals(await r2.nextFrame(), null);

	// After shutdown, new SSE connections get 503
	const afterShutdown = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'shut-auth', ...(await dev.sseHeaders()) },
		}),
	);
	assertEquals(afterShutdown.status, 503);
});

Deno.test('Phase 3 H9: disconnect cleanup via completed promise and cancel() decrements totalConnections and clears timers', async () => {
	// 1. Unit level: completed promise resolves -> immediate teardown + timer cleanup (heartbeat + maxLifetime)
	const broker = new SseBroker({ heartbeatMs: 40, maxLifetimeMs: 60_000 });
	let resolveCompleted!: () => void;
	const completed = new Promise<void>((resolve) => {
		resolveCompleted = resolve;
	});
	const sub = broker.subscribe('wiki-completed', { completed });
	assert(sub.ok);
	assertEquals(broker.totalConnections, 1);
	assertEquals(broker.wikiConnectionCount('wiki-completed'), 1);

	const reader = new SseFrameReader(sub.stream);
	assertEquals(parseSseEvent((await reader.nextFrame())!), { event: 'connected', data: { rev: 0 } });

	resolveCompleted();
	await new Promise((r) => setTimeout(r, 0));
	assertEquals(broker.totalConnections, 0);
	assertEquals(broker.wikiConnectionCount('wiki-completed'), 0);
	assertEquals(await reader.nextFrame(), null);

	// 2. HTTP level via app.handle(req, info) with info.completed + explicit body.cancel()
	const app = createApp('', { sseHeartbeatMs: 40 });
	try {
		const token = await createWiki(app);
		const dev = await registerDevice(app, token, 'completed-auth');

		let resolveReqDone!: () => void;
		const reqCompleted = new Promise<void>((resolve) => {
			resolveReqDone = resolve;
		});
		const resp1 = await app.handle(
			new Request('http://example.com/api/events', {
				headers: {
					'x-tiddlypwa-token': token,
					'x-tiddlypwa-authcode': 'completed-auth',
					...(await dev.sseHeaders()),
				},
			}),
			{
				remoteAddr: { transport: 'tcp', hostname: '127.0.0.1', port: 44321 },
				completed: reqCompleted,
			} as Deno.ServeHandlerInfo,
		);
		assertEquals(resp1.status, 200);
		assertEquals(app.sseBroker.totalConnections, 1);
		const r1 = new SseFrameReader(resp1.body!);
		assertEquals(parseSseEvent((await r1.nextFrame())!).event, 'connected');

		resolveReqDone();
		await new Promise((r) => setTimeout(r, 0));
		assertEquals(app.sseBroker.totalConnections, 0);
		assertEquals(app.sseBroker.wikiConnectionCount(token), 0);
		assertEquals(await r1.nextFrame(), null);

		// Explicit stream cancel() also decrements immediately and clears heartbeat timer
		const resp2 = await app.handle(
			new Request('http://example.com/api/events', {
				headers: {
					'x-tiddlypwa-token': token,
					'x-tiddlypwa-authcode': 'completed-auth',
					...(await dev.sseHeaders()),
				},
			}),
			{
				remoteAddr: { transport: 'tcp', hostname: '127.0.0.1', port: 44322 },
				completed: new Promise<void>(() => {}),
			} as Deno.ServeHandlerInfo,
		);
		assertEquals(resp2.status, 200);
		assertEquals(app.sseBroker.totalConnections, 1);
		await resp2.body!.cancel();
		assertEquals(app.sseBroker.totalConnections, 0);
		assertEquals(app.sseBroker.wikiConnectionCount(token), 0);
	} finally {
		app.shutdown();
	}
});

Deno.test('Phase 3 H9: slow-reader backpressure eviction closes unread subscriber after >32 notifications', async () => {
	const broker = new SseBroker({ heartbeatMs: 0, maxLifetimeMs: 0 });
	const slowSub = broker.subscribe('wiki-backpressure');
	const fastSub = broker.subscribe('wiki-backpressure');
	assert(slowSub.ok);
	assert(fastSub.ok);
	assertEquals(broker.totalConnections, 2);

	const fastReader = new SseFrameReader(fastSub.stream);
	assertEquals(parseSseEvent((await fastReader.nextFrame())!).event, 'connected');

	// Push 35 notifications while slowSub never reads; fastSub drains each frame
	for (let i = 1; i <= 35; i++) {
		broker.notify('wiki-backpressure', `origin-${i}`);
		const frame = await fastReader.nextFrame();
		assertEquals(parseSseEvent(frame!), { event: 'sync', data: { rev: i, origin: `origin-${i}` } });
	}

	// Slow reader must have been evicted once highWaterMark (32) saturated
	assertEquals(broker.totalConnections, 1);
	assertEquals(broker.wikiConnectionCount('wiki-backpressure'), 1);

	await fastReader.close();
	assertEquals(broker.totalConnections, 0);
	assertEquals(broker.wikiConnectionCount('wiki-backpressure'), 0);
	await slowSub.stream.cancel().catch(() => {});
});

Deno.test('Phase 3 H9: per-device SSE cap evicts oldest stream and keeps wikiConnectionCount at 4', async () => {
	// 1. Unit test on SseBroker with default maxPerDevice (4)
	const broker = new SseBroker({ maxPerWiki: 16, maxTotal: 64, heartbeatMs: 0, maxLifetimeMs: 0 });
	const readers: SseFrameReader[] = [];
	for (let i = 0; i < 5; i++) {
		const sub = broker.subscribe('wiki-devcap', { deviceId: 'dev-cap-01', clientId: `tab-${i}` });
		assert(sub.ok);
		readers.push(new SseFrameReader(sub.stream));
	}
	assertEquals(broker.wikiConnectionCount('wiki-devcap'), 4);
	assertEquals(broker.totalConnections, 4);

	// Oldest stream (index 0) was closed after emitting its initial connected frame
	assertEquals(parseSseEvent((await readers[0].nextFrame())!).event, 'connected');
	assertEquals(await readers[0].nextFrame(), null);

	// Remaining 4 streams (indices 1..4) stay active and receive notifications
	for (let i = 1; i < 5; i++) {
		assertEquals(parseSseEvent((await readers[i].nextFrame())!).event, 'connected');
	}
	broker.notify('wiki-devcap', 'sync-after-evict');
	for (let i = 1; i < 5; i++) {
		assertEquals(parseSseEvent((await readers[i].nextFrame())!), {
			event: 'sync',
			data: { rev: 1, origin: 'sync-after-evict' },
		});
	}
	for (const r of readers) {
		await r.close();
	}
	assertEquals(broker.totalConnections, 0);

	// 2. End-to-end HTTP test via GET /api/events with a single registered device opening 5 streams
	const app = createApp('', { maxSsePerWiki: 16, maxSseTotal: 64, sseHeartbeatMs: 0 });
	try {
		const token = await createWiki(app);
		const dev = await registerDevice(app, token, 'devcap-auth');
		const httpReaders: SseFrameReader[] = [];
		for (let i = 0; i < 5; i++) {
			const resp = await app.handle(
				new Request('http://example.com/api/events', {
					headers: {
						'x-tiddlypwa-token': token,
						'x-tiddlypwa-authcode': 'devcap-auth',
						...(await dev.sseHeaders()),
					},
				}),
			);
			assertEquals(resp.status, 200);
			httpReaders.push(new SseFrameReader(resp.body!));
		}
		assertEquals(app.sseBroker.wikiConnectionCount(token), 4);
		assertEquals(app.sseBroker.totalConnections, 4);
		assertEquals(parseSseEvent((await httpReaders[0].nextFrame())!).event, 'connected');
		assertEquals(await httpReaders[0].nextFrame(), null);
		for (let i = 1; i < 5; i++) {
			await httpReaders[i].close();
		}
		assertEquals(app.sseBroker.totalConnections, 0);
	} finally {
		app.shutdown();
	}
});
