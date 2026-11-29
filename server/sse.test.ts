import { assert, assertEquals, assertFalse, assertStringIncludes } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { SseBroker } from './sse.ts';

const TEST_ADMIN_SALT = 'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o';
const TEST_ADMIN_HASH = 'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ';

function createApp(
	basepath = '',
	options?: {
		allowCustomAppUpload?: boolean;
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
			allowCustomAppUpload: options?.allowCustomAppUpload ?? true,
			corsOrigin: options?.corsOrigin,
			maxSsePerWiki: options?.maxSsePerWiki,
			maxSseTotal: options?.maxSseTotal,
			sseHeartbeatMs: options?.sseHeartbeatMs ?? 0,
		},
	);
}

async function apiPost(
	app: TiddlyPWASyncApp,
	data: Record<string, unknown>,
	extraHeaders?: Record<string, string>,
	basepath = '',
): Promise<Response> {
	return await app.handle(
		new Request(`http://example.com${basepath}/tid.dly`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				...extraHeaders,
			},
			body: JSON.stringify({ tiddlypwa: 1, ...data }),
		}),
	);
}

const TEST_DEV_ID = 'dev_sse_test_01';
const TEST_DEV_SECRET = 'secret-sse-test-0001';

async function createWiki(app: TiddlyPWASyncApp, basepath = ''): Promise<string> {
	const resp = await apiPost(app, { op: 'create', atoken: 'test' }, undefined, basepath);
	assertEquals(resp.status, 201);
	const json = (await resp.json()) as { token: string };
	return json.token;
}

async function registerDevice(
	app: TiddlyPWASyncApp,
	token: string,
	authcode: string,
	basepath = '',
	deviceId = TEST_DEV_ID,
	deviceSecret = TEST_DEV_SECRET,
): Promise<Record<string, string>> {
	const resp = await apiPost(
		app,
		{
			op: 'device_register',
			token,
			authcode,
			deviceId,
			deviceSecret,
		},
		undefined,
		basepath,
	);
	assertEquals(resp.status, 200);
	return {
		'x-tiddlypwa-device-id': deviceId,
		'x-tiddlypwa-device-secret': deviceSecret,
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
	const devHeaders = await registerDevice(app, token, 'secret-auth');

	// Registered device + valid token + authcode -> 200
	const boundOkResp = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'secret-auth', ...devHeaders },
		}),
	);
	assertEquals(boundOkResp.status, 200);
	await boundOkResp.body!.cancel();

	// Bind check: halftoken with authcode & device -> 200
	const bindResp = await apiPost(
		app,
		{
			op: 'sync',
			token,
			authcode: 'secret-auth',
			now: new Date().toISOString(),
			lastSync: new Date(0).toISOString(),
			clientChanges: [],
		},
		devHeaders,
	);
	assertEquals(bindResp.status, 200);
	await bindResp.text();

	// Token without authcode after binding -> 401 EAUTH
	const missingAuthcode = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, ...devHeaders },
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
				...devHeaders,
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
				...devHeaders,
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
				...devHeaders,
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
	const devHeaders = await registerDevice(app, token, 'proxy-auth', '/wiki');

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
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'proxy-auth', ...devHeaders },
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
	const app = createApp('', { allowCustomAppUpload: true });
	const token = await createWiki(app);
	const authcode = 'zk-auth-secret-999';
	const devHeaders = await registerDevice(app, token, authcode);

	const sseResp = await app.handle(
		new Request('http://example.com/api/events', {
			headers: {
				'x-tiddlypwa-token': token,
				'x-tiddlypwa-authcode': authcode,
				'x-client-id': 'listener-tab',
				...devHeaders,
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
	const ct = 'c2VjcmV0LXBsYWludGV4dA==';
	const syncWriteResp = await apiPost(
		app,
		{
			op: 'sync',
			token,
			authcode,
			browserToken: 'bt-ignored-when-header-present',
			now: new Date().toISOString(),
			lastSync: new Date(0).toISOString(),
			clientChanges: [{ thash, ct }],
		},
		{ 'x-client-id': 'tab-alpha', ...devHeaders },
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

	// Read-only sync (no clientChanges) must NOT emit an SSE event
	const readOnlyResp = await apiPost(
		app,
		{
			op: 'sync',
			token,
			authcode,
			browserToken: 'bt-readonly',
			now: new Date().toISOString(),
			lastSync: new Date(0).toISOString(),
			clientChanges: [],
		},
		devHeaders,
	);
	assertEquals(readOnlyResp.status, 200);
	await readOnlyResp.text();
	assertEquals(app.sseBroker.getRevision(token), 1);

	// Sync write without X-Client-Id falls back to browserToken
	const syncWriteResp2 = await apiPost(
		app,
		{
			op: 'sync',
			token,
			authcode,
			browserToken: 'bt-fallback',
			now: new Date().toISOString(),
			lastSync: new Date(0).toISOString(),
			clientChanges: [{ thash: 'VXdV', ct: 'MTExMQ==' }],
		},
		devHeaders,
	);
	assertEquals(syncWriteResp2.status, 200);
	await syncWriteResp2.text();

	const syncEvt2 = parseSseEvent((await reader.nextFrame())!);
	assertEquals(syncEvt2, { event: 'sync', data: { rev: 2, origin: 'bt-fallback' } });

	// update_key_envelope triggers SSE notify with X-Client-Id
	const envResp = await apiPost(
		app,
		{
			op: 'update_key_envelope',
			token,
			authcode,
			keyEnvelope: makeValidEnvelopeV2(),
			expectedVersion: 0,
		},
		{ 'x-client-id': 'key-rotator', ...devHeaders },
	);
	assertEquals(envResp.status, 200);
	await envResp.text();

	const syncEvt3 = parseSseEvent((await reader.nextFrame())!);
	assertEquals(syncEvt3, { event: 'sync', data: { rev: 3, origin: 'key-rotator' } });

	// uploadapp triggers SSE notify with X-Client-Id
	const uploadResp = await apiPost(
		app,
		{
			op: 'uploadapp',
			token,
			authcode,
			files: {
				'app.html': {
					body: '<!doctype html><html></html>',
					ctype: 'text/html',
				},
			},
		},
		{ 'x-client-id': 'app-uploader', ...devHeaders },
	);
	assertEquals(uploadResp.status, 200);
	await uploadResp.text();

	const syncEvt4 = parseSseEvent((await reader.nextFrame())!);
	assertEquals(syncEvt4, { event: 'sync', data: { rev: 4, origin: 'app-uploader' } });

	await reader.close();
	app.shutdown();
});

Deno.test('GET /api/events: heartbeat keepalive and zero leaked timers on disconnect', async () => {
	const app = createApp('', { sseHeartbeatMs: 30 });
	const token = await createWiki(app);
	const devHeaders = await registerDevice(app, token, 'hb-auth');

	const resp = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'hb-auth', ...devHeaders },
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
	const devH1 = await registerDevice(app, wiki1, 'cap-auth-1');
	const devH2 = await registerDevice(app, wiki2, 'cap-auth-2');

	const openStream = (tok: string, auth: string, h: Record<string, string>) =>
		app.handle(
			new Request('http://example.com/api/events', {
				headers: { 'x-tiddlypwa-token': tok, 'x-tiddlypwa-authcode': auth, ...h },
			}),
		);

	const s1 = await openStream(wiki1, 'cap-auth-1', devH1);
	const s2 = await openStream(wiki1, 'cap-auth-1', devH1);
	assertEquals(s1.status, 200);
	assertEquals(s2.status, 200);

	// 3rd connection on wiki1 exceeds maxSsePerWiki (2)
	const perWikiRejected = await openStream(wiki1, 'cap-auth-1', devH1);
	assertEquals(perWikiRejected.status, 429);
	assertEquals(perWikiRejected.headers.get('retry-after'), '5');
	assertEquals(await perWikiRejected.json(), { error: 'ERATELIMIT' });

	// 1st connection on wiki2 succeeds (total = 3)
	const s3 = await openStream(wiki2, 'cap-auth-2', devH2);
	assertEquals(s3.status, 200);
	assertEquals(app.sseBroker.totalConnections, 3);

	// 2nd connection on wiki2 exceeds maxSseTotal (3)
	const totalRejected = await openStream(wiki2, 'cap-auth-2', devH2);
	assertEquals(totalRejected.status, 429);
	assertEquals(totalRejected.headers.get('retry-after'), '5');
	assertEquals(await totalRejected.json(), { error: 'ERATELIMIT' });

	// Closing one wiki1 stream frees a global slot
	await s1.body!.cancel();
	assertEquals(app.sseBroker.totalConnections, 2);

	const s4 = await openStream(wiki2, 'cap-auth-2', devH2);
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
	const devH1 = await registerDevice(app, wiki1, 'a1');
	const devH2 = await registerDevice(app, wiki2, 'a2');

	const resp1 = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': wiki1, 'x-tiddlypwa-authcode': 'a1', ...devH1 },
		}),
	);
	const resp2 = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': wiki2, 'x-tiddlypwa-authcode': 'a2', ...devH2 },
		}),
	);
	const r1 = new SseFrameReader(resp1.body!);
	const r2 = new SseFrameReader(resp2.body!);
	assertEquals(parseSseEvent((await r1.nextFrame())!).event, 'connected');
	assertEquals(parseSseEvent((await r2.nextFrame())!).event, 'connected');

	// Write to wiki1
	const w1 = await apiPost(
		app,
		{
			op: 'sync',
			token: wiki1,
			authcode: 'a1',
			now: new Date().toISOString(),
			lastSync: new Date(0).toISOString(),
			clientChanges: [{ thash: 'T3dP', ct: 'MTExMQ==' }],
		},
		{ 'x-client-id': 'origin-w1', ...devH1 },
	);
	await w1.text();

	// Write to wiki2
	const w2 = await apiPost(
		app,
		{
			op: 'sync',
			token: wiki2,
			authcode: 'a2',
			now: new Date().toISOString(),
			lastSync: new Date(0).toISOString(),
			clientChanges: [{ thash: 'T3dP', ct: 'MjIyMg==' }],
		},
		{ 'x-client-id': 'origin-w2', ...devH2 },
	);
	await w2.text();

	assertEquals(parseSseEvent((await r1.nextFrame())!), { event: 'sync', data: { rev: 1, origin: 'origin-w1' } });
	assertEquals(parseSseEvent((await r2.nextFrame())!), { event: 'sync', data: { rev: 1, origin: 'origin-w2' } });

	await r1.close();
	await r2.close();
	app.shutdown();
});

Deno.test('GET /api/events: req.signal abort and app.shutdown() immediate teardown', async () => {
	const app = createApp('', { sseHeartbeatMs: 5000 });
	const token = await createWiki(app);
	const devH = await registerDevice(app, token, 'shut-auth');

	// 1. Client disconnect via AbortController
	const ac = new AbortController();
	const respAbort = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'shut-auth', ...devH },
			signal: ac.signal,
		}),
	);
	assertEquals(respAbort.status, 200);
	assertEquals(app.sseBroker.totalConnections, 1);

	const rAbort = new SseFrameReader(respAbort.body!);
	assertEquals(parseSseEvent((await rAbort.nextFrame())!).event, 'connected');

	ac.abort();
	assertEquals(app.sseBroker.totalConnections, 0);
	assertEquals(app.sseBroker.wikiConnectionCount(token), 0);
	assertEquals(await rAbort.nextFrame(), null);

	// 2. Server graceful shutdown tears down all active SSE streams immediately
	const resp1 = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'shut-auth', ...devH },
		}),
	);
	const resp2 = await app.handle(
		new Request('http://example.com/api/events', {
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'shut-auth', ...devH },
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
			headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': 'shut-auth', ...devH },
		}),
	);
	assertEquals(afterShutdown.status, 503);
});
