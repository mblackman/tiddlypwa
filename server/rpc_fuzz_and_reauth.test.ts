import { assert, assertEquals, assertExists } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { encodeBase64Url } from '@std/encoding/base64url';
import { TiddlyPWASyncApp } from './app.ts';
import { PAIRING_FLOW_B_IP_MAX_REQS, resetPairingRateLimiterForTest } from './routes/pairing.ts';
import { SQLiteDatastore } from './sqlite.ts';
import {
	buildTestDeviceHeaders,
	createTestDeviceIdentity,
	postSignedRpc,
	registerTestDevice,
	type TestDeviceIdentity,
} from './test_device_helper.ts';
import type { DnsResolverFn } from './watcher_runner.ts';

const ADMIN_SALT = 'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o';
const ADMIN_HASH = 'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ';
const ADMIN_PASSWORD = 'test';

function makeApp(opts?: { trustProxy?: boolean; resolveDnsFn?: DnsResolverFn }) {
	const db = new SQLiteDatastore();
	const app = new TiddlyPWASyncApp(
		db,
		ADMIN_SALT,
		ADMIN_HASH,
		'',
		'mailto:noreply@example.com',
		{ trustProxy: opts?.trustProxy, sseHeartbeatMs: 60_000 },
	);
	if (opts?.resolveDnsFn) {
		app.resolveDnsFn = opts.resolveDnsFn;
	}
	return { db, app };
}

async function adminRpc(app: TiddlyPWASyncApp, payload: Record<string, unknown>): Promise<Response> {
	return await app.handle(
		new Request('http://localhost/api/admin/rpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ tiddlypwa: 1, atoken: ADMIN_PASSWORD, ...payload }),
		}),
	);
}

async function createEcdhPubB64Url(): Promise<string> {
	const kp = await crypto.subtle.generateKey(
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		['deriveBits'],
	);
	const spki = await crypto.subtle.exportKey('spki', kp.publicKey);
	return encodeBase64Url(new Uint8Array(spki));
}

async function openSseStream(
	app: TiddlyPWASyncApp,
	token: string,
	authcode: string,
	dev: TestDeviceIdentity,
): Promise<{ resp: Response; reader: ReadableStreamDefaultReader<Uint8Array> }> {
	const { headers } = await buildTestDeviceHeaders(dev, {
		method: 'GET',
		pathname: '/api/events',
		op: 'sse',
	});
	const resp = await app.handle(
		new Request('http://localhost/api/events', {
			method: 'GET',
			headers: {
				'x-tiddlypwa-token': token,
				'x-tiddlypwa-authcode': authcode,
				...headers,
			},
		}),
	);
	assertEquals(resp.status, 200);
	assertExists(resp.body);
	const reader = resp.body.getReader();
	const first = await reader.read();
	assertEquals(first.done, false);
	return { resp, reader };
}

function makeValidEnvelopeV2() {
	return {
		version: 2,
		kdf: { alg: 'argon2id', m: 65536, t: 3, p: 1 },
		passphraseSlot: {
			salt: encodeBase64(new Uint8Array(16).fill(1)),
			iv: encodeBase64(new Uint8Array(12).fill(2)),
			wrappedDek: encodeBase64(new Uint8Array(48).fill(3)),
		},
		recoverySlot: null,
	};
}

Deno.test('QA-06: Prototype-key RPC op names return HTTP 400 EPROTO with zero 500s', async () => {
	const { db, app } = makeApp();
	try {
		const protoKeys = [
			'toString',
			'constructor',
			'valueOf',
			'hasOwnProperty',
			'isPrototypeOf',
			'propertyIsEnumerable',
			'__proto__',
		];
		for (const op of protoKeys) {
			const resp = await app.handle(
				new Request('http://localhost/tid.dly', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op }),
				}),
			);
			assertEquals(resp.status, 400, `Expected 400 for op=${op}, got ${resp.status}`);
			assertEquals(await resp.json(), { error: 'EPROTO' });
		}
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('QA-07: sync_schedules rejects 1e308, negative, zero, out-of-range, and NaN triggerAt with 400 EPROTO', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'qa07-sched-token-0123456789abcdefghijk';
		const authcode = 'qa07-authcode';
		db.createWiki(token, 'QA07');
		const dev = await registerTestDevice(app, token, authcode);

		const badTriggerValues: unknown[] = [
			1e308,
			-1,
			0,
			-1000,
			8_640_000_000_000_001,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			'1700000000000',
			null,
		];

		for (const triggerAt of badTriggerValues) {
			const resp = await postSignedRpc(app, dev, {
				op: 'sync_schedules',
				token,
				authcode,
				upserts: [
					{
						scheduleId: 'sched-bad-1',
						triggerAt,
						payload: { mode: 'plain', notification: { title: 'Test' } },
					},
				],
			});
			assertEquals(resp.status, 400, `Expected 400 for triggerAt=${String(triggerAt)}, got ${resp.status}`);
			assertEquals(await resp.json(), { error: 'EPROTO' });
		}

		// Valid schedule succeeds
		const okResp = await postSignedRpc(app, dev, {
			op: 'sync_schedules',
			token,
			authcode,
			upserts: [
				{
					scheduleId: 'sched-good-1',
					triggerAt: Date.now() + 60_000,
					payload: { mode: 'plain', notification: { title: 'Good' } },
				},
			],
		});
		assertEquals(okResp.status, 200);
		assertEquals(await okResp.json(), { ok: true, upserted: 1, removed: 0 });
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('QA-18: sync_push rejects malformed live tiddlers and boolean mtime/baseMtime with 400 EPROTO', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'qa18-push-token-0123456789abcdefghijkl';
		const authcode = 'qa18-authcode';
		db.createWiki(token, 'QA18');
		const dev = await registerTestDevice(app, token, authcode);

		const validThash = encodeBase64(new Uint8Array(32).fill(5));
		const validIv = encodeBase64(new Uint8Array(12).fill(6));
		const validCt = encodeBase64(new Uint8Array(32).fill(7));

		const malformedChanges: Array<Record<string, unknown>> = [
			{ thash: validThash, deleted: false }, // missing iv & ct
			{ thash: validThash, deleted: false, iv: validIv }, // missing ct
			{ thash: validThash, deleted: false, ct: validCt }, // missing iv
			{ thash: validThash, deleted: false, iv: '', ct: validCt }, // empty iv
			{ thash: validThash, deleted: false, iv: validIv, ct: '' }, // empty ct
			{ thash: validThash, deleted: false, iv: 12345, ct: validCt }, // non-string iv
			{ thash: validThash, deleted: false, iv: validIv, ct: ['bad'] }, // non-string ct
			{ thash: validThash, deleted: false, iv: validIv, ct: validCt, sbiv: 42 }, // non-string sbiv
			{ thash: validThash, deleted: false, iv: validIv, ct: validCt, sbct: true }, // non-string sbct
			{ thash: validThash, deleted: false, iv: validIv, ct: validCt, mtime: true }, // boolean mtime
			{ thash: validThash, deleted: false, iv: validIv, ct: validCt, mtime: false }, // boolean mtime
			{ thash: validThash, deleted: false, iv: validIv, ct: validCt, baseMtime: true }, // boolean baseMtime
			{ thash: validThash, deleted: false, iv: validIv, ct: validCt, baseMtime: false }, // boolean baseMtime
		];

		for (const change of malformedChanges) {
			const resp = await postSignedRpc(app, dev, {
				op: 'sync_push',
				token,
				authcode,
				changes: [change],
			});
			assertEquals(resp.status, 400, `Expected 400 for change=${JSON.stringify(change)}, got ${resp.status}`);
			assertEquals(await resp.json(), { error: 'EPROTO' });
		}
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('QA-19: unsafe integers on sinceSeq, maxSeq, limit, baseSeq, and expectedVersion return 400 EPROTO', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'qa19-int-token-0123456789abcdefghijklm';
		const authcode = 'qa19-authcode';
		db.createWiki(token, 'QA19');
		const dev = await registerTestDevice(app, token, authcode);

		// sync_pull unsafe integer checks
		const badPullPayloads: Array<Record<string, unknown>> = [
			{ sinceSeq: 1e308 },
			{ sinceSeq: -1 },
			{ sinceSeq: 1.5 },
			{ sinceSeq: 0, maxSeq: 1e308 },
			{ sinceSeq: 0, maxSeq: -1 },
			{ sinceSeq: 0, maxSeq: 2.5 },
			{ sinceSeq: 0, limit: 1e308 },
			{ sinceSeq: 0, limit: 0 },
			{ sinceSeq: 0, limit: -5 },
			{ sinceSeq: 0, limit: 3.14 },
		];
		for (const extra of badPullPayloads) {
			const resp = await postSignedRpc(app, dev, {
				op: 'sync_pull',
				token,
				authcode,
				...extra,
			});
			assertEquals(resp.status, 400, `Expected 400 for sync_pull ${JSON.stringify(extra)}, got ${resp.status}`);
			assertEquals(await resp.json(), { error: 'EPROTO' });
		}

		// sync_push baseSeq unsafe integer checks
		const validThash = encodeBase64(new Uint8Array(32).fill(8));
		const validIv = encodeBase64(new Uint8Array(12).fill(9));
		const validCt = encodeBase64(new Uint8Array(32).fill(10));
		for (const baseSeq of [1e308, -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
			const resp = await postSignedRpc(app, dev, {
				op: 'sync_push',
				token,
				authcode,
				changes: [{ thash: validThash, iv: validIv, ct: validCt, baseSeq }],
			});
			assertEquals(resp.status, 400, `Expected 400 for baseSeq=${baseSeq}, got ${resp.status}`);
			assertEquals(await resp.json(), { error: 'EPROTO' });
		}

		// update_key_envelope expectedVersion unsafe integer checks
		const envelope = makeValidEnvelopeV2();
		for (const expectedVersion of [1e308, -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
			const resp = await postSignedRpc(
				app,
				dev,
				{
					op: 'update_key_envelope',
					token,
					authcode,
					keyEnvelope: envelope,
					expectedVersion,
				},
				{ includeStepUp: true },
			);
			assertEquals(resp.status, 400, `Expected 400 for expectedVersion=${expectedVersion}, got ${resp.status}`);
			assertEquals(await resp.json(), { error: 'EPROTO' });
		}
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('QA-04 & QA-05: Strict op=reauth clears state, disconnects SSE, enforces ticket, and recovers expired ticket via admin_pairing_ticket', async () => {
	const { db, app } = makeApp();
	try {
		// Create wiki via admin RPC
		const createResp = await adminRpc(app, { op: 'create', note: 'StrictReauthWiki' });
		assertEquals(createResp.status, 201);
		const { token } = await createResp.json();
		const authcode = 'reauth-initial-authcode';
		const dev1 = await registerTestDevice(app, token, authcode);

		// Seed push subscription and share so we verify reauth purges all three tables
		db.upsertPushSubscription({
			token,
			endpoint: 'https://push.example.invalid/reauth-sub',
			p256dh: 'p256dh-val',
			auth: 'auth-val',
			ua_hint: 'TestBrowser',
			created_at: Date.now(),
		});
		const shareRes = db.createShare({
			share_id: 'share_reauth_purge_00001',
			token,
			iv: new Uint8Array(12).fill(1),
			ct: new Uint8Array(32).fill(2),
			meta_iv: null,
			meta_ct: null,
			created_at: Date.now(),
			expires_at: Date.now() + 3_600_000,
			max_views: 3,
		});
		assertEquals(shareRes.ok, true);

		// Open active SSE stream for dev1
		const { reader } = await openSseStream(app, token, authcode, dev1);

		// Call strict op=reauth
		const reauthResp = await adminRpc(app, { op: 'reauth', token });
		assertEquals(reauthResp.status, 200);
		assertEquals(reauthResp.headers.get('cache-control'), 'no-store');
		const reauthJson = await reauthResp.json();
		assertEquals(typeof reauthJson.ticket, 'string');
		assert(reauthJson.ticket.length >= 16);
		assert(typeof reauthJson.expiresAt === 'number' && reauthJson.expiresAt > Date.now());

		// Active SSE stream must be disconnected
		const sseClosed = await reader.read();
		assertEquals(sseClosed.done, true);

		// wiki_devices, push_subscriptions, and shared_tiddlers must all be deleted
		assertEquals(db.listWikiDevices(token), []);
		assertEquals(db.listPushSubscriptions(token), []);
		assertEquals(db.listShares(token), []);

		// op=list reports reauthRequired: true and hasAuthcode: false
		const listBeforeResp = await adminRpc(app, { op: 'list' });
		assertEquals(listBeforeResp.status, 200);
		const listBeforeJson = await listBeforeResp.json();
		const wikiSummaryBefore = listBeforeJson.wikis.find((w: { token: string }) => w.token === token);
		assertExists(wikiSummaryBefore);
		assertEquals(wikiSummaryBefore.reauthRequired, true);
		assertEquals(wikiSummaryBefore.hasAuthcode, false);

		// Ticketless device_register must be blocked with 403 EPAIRINGREQUIRED even with 0 devices
		const newAuthcode = 'reauth-recovered-authcode';
		const dev2 = await createTestDeviceIdentity('reauth-dev-02');
		const blockedResp = await postSignedRpc(app, dev2, {
			op: 'device_register',
			token,
			authcode: newAuthcode,
			deviceId: dev2.deviceId,
			publicKey: dev2.publicKey,
			vaultAdminKey: dev2.vaultAdminKey,
		});
		assertEquals(blockedResp.status, 403);
		assertEquals(await blockedResp.json(), { error: 'EPAIRINGREQUIRED' });

		// Registration with the reauth ticket succeeds and clears reauthRequired
		const okResp = await postSignedRpc(app, dev2, {
			op: 'device_register',
			token,
			authcode: newAuthcode,
			deviceId: dev2.deviceId,
			publicKey: dev2.publicKey,
			vaultAdminKey: dev2.vaultAdminKey,
			pairingTicket: reauthJson.ticket,
		});
		assertEquals(okResp.status, 200);

		const listAfterResp = await adminRpc(app, { op: 'list' });
		const wikiSummaryAfter = (await listAfterResp.json()).wikis.find((w: { token: string }) => w.token === token);
		assertEquals(wikiSummaryAfter.reauthRequired, false);
		assertEquals(wikiSummaryAfter.hasAuthcode, true);

		// Expired-ticket recovery via admin_pairing_ticket
		const reauth2Resp = await adminRpc(app, { op: 'reauth', token });
		assertEquals(reauth2Resp.status, 200);
		const { ticket: expiringTicket } = await reauth2Resp.json();

		// Advance clock past 5-minute pairing ticket TTL so expiringTicket expires
		const realNow = Date.now;
		const futureOffsetMs = 6 * 60_000;
		Date.now = () => realNow() + futureOffsetMs;
		try {
			const dev3 = await createTestDeviceIdentity('reauth-dev-03');
			const expiredAttempt = await postSignedRpc(app, dev3, {
				op: 'device_register',
				token,
				authcode: 'reauth-after-expiry',
				deviceId: dev3.deviceId,
				publicKey: dev3.publicKey,
				vaultAdminKey: dev3.vaultAdminKey,
				pairingTicket: expiringTicket,
			});
			assertEquals(expiredAttempt.status, 403);
			assertEquals(await expiredAttempt.json(), { error: 'EPAIRINGREQUIRED' });

			// Mint recovery ticket via admin_pairing_ticket
			const recoveryResp = await adminRpc(app, { op: 'admin_pairing_ticket', token });
			assertEquals(recoveryResp.status, 200);
			assertEquals(recoveryResp.headers.get('cache-control'), 'no-store');
			const { ticket: recoveryTicket, expiresAt: recoveryExpiresAt } = await recoveryResp.json();
			assertEquals(typeof recoveryTicket, 'string');
			assert(recoveryExpiresAt > Date.now());

			// Recovery registration succeeds and clears reauthRequired
			const recoverReg = await postSignedRpc(app, dev3, {
				op: 'device_register',
				token,
				authcode: 'reauth-after-expiry',
				deviceId: dev3.deviceId,
				publicKey: dev3.publicKey,
				vaultAdminKey: dev3.vaultAdminKey,
				pairingTicket: recoveryTicket,
			});
			assertEquals(recoverReg.status, 200);

			// Recovery ticket is single-use
			const dev4 = await createTestDeviceIdentity('reauth-dev-04');
			const reuseResp = await postSignedRpc(app, dev4, {
				op: 'device_register',
				token,
				authcode: 'reauth-after-expiry',
				deviceId: dev4.deviceId,
				publicKey: dev4.publicKey,
				vaultAdminKey: dev4.vaultAdminKey,
				pairingTicket: recoveryTicket,
			});
			assertEquals(reuseResp.status, 403);
			assertEquals(await reuseResp.json(), { error: 'EPAIRINGREQUIRED' });
		} finally {
			Date.now = realNow;
		}

		const listFinal = await adminRpc(app, { op: 'list' });
		const wikiFinal = (await listFinal.json()).wikis.find((w: { token: string }) => w.token === token);
		assertEquals(wikiFinal.reauthRequired, false);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('op=delete disconnects active SSE streams and removes the wiki', async () => {
	const { db, app } = makeApp();
	try {
		const createResp = await adminRpc(app, { op: 'create', note: 'DeleteSseTest' });
		const { token } = await createResp.json();
		const authcode = 'delete-sse-authcode';
		const dev = await registerTestDevice(app, token, authcode);

		const { reader } = await openSseStream(app, token, authcode, dev);

		const delResp = await adminRpc(app, { op: 'delete', token });
		assertEquals(delResp.status, 200);

		const closed = await reader.read();
		assertEquals(closed.done, true);
		assertEquals(db.getWiki(token), undefined);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('QA-17: 3x unauthenticated pairing_request_create does NOT block authenticated pairing_init', async () => {
	resetPairingRateLimiterForTest();
	const { db, app } = makeApp({ trustProxy: true });
	try {
		const token = 'qa17-pairing-dos-token-0123456789abcdef0123';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		const authcode = 'qa17-authcode';
		db.createWiki(token, 'QA17');
		const devA = await registerTestDevice(app, token, authcode);

		// Saturate unauthenticated new_device_init slot cap (3 active sessions across 3 distinct client IPs)
		for (let i = 0; i < 3; i++) {
			const unauthDev = await createTestDeviceIdentity(`unauth-req-dev-0${i}`);
			const ephPubB = await createEcdhPubB64Url();
			const resp = await app.handle(
				new Request('http://localhost/tid.dly', {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'x-forwarded-for': `203.0.113.${i + 1}`,
					},
					body: JSON.stringify({
						tiddlypwa: 1,
						op: 'pairing_request_create',
						halftoken,
						deviceIdB: unauthDev.deviceId,
						devicePubB: unauthDev.publicKey,
						ephPubB,
						deviceHint: `Attacker ${i}`,
					}),
				}),
			);
			assertEquals(resp.status, 200);
		}

		// 4th unauthenticated request from a 4th distinct IP is capped at 429 ELIMIT
		const extraUnauthDev = await createTestDeviceIdentity('unauth-req-dev-04');
		const fourthResp = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-forwarded-for': '203.0.113.4',
				},
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'pairing_request_create',
					halftoken,
					deviceIdB: extraUnauthDev.deviceId,
					devicePubB: extraUnauthDev.publicKey,
					ephPubB: await createEcdhPubB64Url(),
				}),
			}),
		);
		assertEquals(fourthResp.status, 429);
		assertEquals(await fourthResp.json(), { error: 'ELIMIT' });

		// Authenticated Device A pairing_init STILL SUCCEEDS (independent trusted_init pool)
		const ephPubA = await createEcdhPubB64Url();
		const trustedInitResp = await postSignedRpc(app, devA, {
			op: 'pairing_init',
			token,
			authcode,
			ephPubA,
		});
		assertEquals(trustedInitResp.status, 200);
		assertEquals(trustedInitResp.headers.get('cache-control'), 'no-store');
		const trustedInitJson = await trustedInitResp.json();
		assertEquals(trustedInitJson.ok, true);
		assertExists(trustedInitJson.sessionId);
		assertExists(trustedInitJson.shortCode);
	} finally {
		resetPairingRateLimiterForTest();
		app.shutdown();
		db.close();
	}
});

Deno.test('QA-34: device_register rejects SSRF pushEndpoint URLs and accepts validated public HTTPS endpoints', async () => {
	const dnsMap: Record<string, string[]> = {
		'private-rebind.example': ['192.168.1.50'],
		'public-push.example': ['93.184.216.34'],
	};
	const resolveDnsFn: DnsResolverFn = (hostname) => Promise.resolve(dnsMap[hostname] ?? []);
	const { db, app } = makeApp({ resolveDnsFn });
	try {
		const token = 'qa34-ssrf-token-0123456789abcdefghijkl';
		const authcode = 'qa34-authcode';
		db.createWiki(token, 'QA34');

		const blockedEndpoints = [
			'http://127.0.0.1/push',
			'https://127.0.0.1/push',
			'https://169.254.169.254/latest/meta-data/',
			'https://10.0.0.1/push',
			'https://[::1]/push',
			'https://localhost/push',
			'ftp://public-push.example/push',
			'https://private-rebind.example/push',
		];

		for (const pushEndpoint of blockedEndpoints) {
			const dev = await createTestDeviceIdentity();
			const resp = await postSignedRpc(app, dev, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev.deviceId,
				publicKey: dev.publicKey,
				vaultAdminKey: dev.vaultAdminKey,
				pushEndpoint,
			});
			assertEquals(resp.status, 400, `Expected 400 for pushEndpoint=${pushEndpoint}, got ${resp.status}`);
			assertEquals(await resp.json(), { error: 'EPROTO' });
		}

		// Valid public HTTPS pushEndpoint succeeds
		const goodDev = await createTestDeviceIdentity('qa34-good-dev-01');
		const okResp = await postSignedRpc(app, goodDev, {
			op: 'device_register',
			token,
			authcode,
			deviceId: goodDev.deviceId,
			publicKey: goodDev.publicKey,
			vaultAdminKey: goodDev.vaultAdminKey,
			pushEndpoint: 'https://public-push.example/sub/123',
		});
		assertEquals(okResp.status, 200);
		assertEquals(db.getWikiDevice(token, goodDev.deviceId)?.push_endpoint, 'https://public-push.example/sub/123');
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('QA-35: GET /<halftoken>/ returns 302 redirect to ./app.html preserving query string', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'qa35-scope-redirect-token-0123456789abcdef0';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		db.createWiki(token, 'QA35');

		const r1 = await app.handle(new Request(`http://localhost/${halftoken}/`));
		assertEquals(r1.status, 302);
		assertEquals(r1.headers.get('location'), './app.html');
		assertEquals(r1.headers.get('cache-control'), 'no-cache');
		assertEquals(r1.headers.get('referrer-policy'), 'no-referrer');

		const r2 = await app.handle(new Request(`http://localhost/${halftoken}/?safe=1&action=journal`));
		assertEquals(r2.status, 302);
		assertEquals(r2.headers.get('location'), './app.html?safe=1&action=journal');

		const rMissing = await app.handle(new Request('http://localhost/nonexistenthalftoken12345/'));
		assertEquals(rMissing.status, 404);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('QA-22: DEFAULT_MAX_BODY_BYTES is 72 MiB and accepts a 50 MiB decoded single sync_push item', async () => {
	const { db, app } = makeApp();
	try {
		assertEquals(app.maxBodyBytes, 72 * 1024 * 1024);

		const token = 'qa22-large-body-token-0123456789abcdef';
		const authcode = 'qa22-authcode';
		db.createWiki(token, 'QA22');
		const dev = await registerTestDevice(app, token, authcode);

		// Build a single item with decoded total bytes right at 50 MiB (50 * 1024 * 1024)
		// thash(32) + iv(12) + ct(32) + sbiv(12) = 88 bytes; remaining = 50 MiB - 88 bytes
		const thashBytes = new Uint8Array(32).fill(0x22);
		const ivBytes = new Uint8Array(12).fill(0x23);
		const ctBytes = new Uint8Array(32).fill(0x24);
		const sbivBytes = new Uint8Array(12).fill(0x25);
		const exactFiftyMiB = 50 * 1024 * 1024;
		const sbctBytes = new Uint8Array(exactFiftyMiB - 88);
		sbctBytes[0] = 0xaa;
		sbctBytes[sbctBytes.length - 1] = 0x55;

		const okResp = await postSignedRpc(app, dev, {
			op: 'sync_push',
			token,
			authcode,
			changes: [
				{
					thash: encodeBase64(thashBytes),
					iv: encodeBase64(ivBytes),
					ct: encodeBase64(ctBytes),
					sbiv: encodeBase64(sbivBytes),
					sbct: encodeBase64(sbctBytes),
					baseSeq: null,
				},
			],
		});
		assertEquals(okResp.status, 200);
		const okJson = await okResp.json();
		assertEquals(okJson.committed.length, 1);
		assertEquals(okJson.conflicts, []);

		// Exceeding 50 MiB decoded single item (50 MiB + 16 bytes) returns 413 ETOOLARGE
		const overSbct = new Uint8Array(exactFiftyMiB);
		const overResp = await postSignedRpc(app, dev, {
			op: 'sync_push',
			token,
			authcode,
			changes: [
				{
					thash: encodeBase64(new Uint8Array(32).fill(0x33)),
					iv: encodeBase64(ivBytes),
					ct: encodeBase64(ctBytes),
					sbiv: encodeBase64(sbivBytes),
					sbct: encodeBase64(overSbct),
					baseSeq: null,
				},
			],
		});
		assertEquals(overResp.status, 413);
		assertEquals(await overResp.json(), { error: 'ETOOLARGE' });
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('get_key_envelope and admin_pairing_ticket RPC contracts', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'rpc-envelope-ticket-token-0123456789ab';
		const authcode = 'rpc-env-authcode';
		db.createWiki(token, 'EnvelopeAndTicket');
		const dev = await registerTestDevice(app, token, authcode);

		// Unauthenticated get_key_envelope fails with 403
		const unauthEnv = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'get_key_envelope', token, authcode }),
			}),
		);
		assertEquals(unauthEnv.status, 403);

		// Authenticated get_key_envelope on fresh wiki returns null / version 0
		const emptyEnv = await postSignedRpc(app, dev, { op: 'get_key_envelope', token, authcode });
		assertEquals(emptyEnv.status, 200);
		assertEquals(await emptyEnv.json(), { keyEnvelope: null, keyEnvelopeVersion: 0 });

		// Update envelope with step-up, then verify get_key_envelope returns it
		const v2Envelope = makeValidEnvelopeV2();
		const updResp = await postSignedRpc(
			app,
			dev,
			{
				op: 'update_key_envelope',
				token,
				authcode,
				keyEnvelope: v2Envelope,
				expectedVersion: 0,
			},
			{ includeStepUp: true },
		);
		assertEquals(updResp.status, 200);
		assertEquals(await updResp.json(), { ok: true, keyEnvelopeVersion: 1 });

		const fetchedEnv = await postSignedRpc(app, dev, { op: 'get_key_envelope', token, authcode });
		assertEquals(fetchedEnv.status, 200);
		assertEquals(await fetchedEnv.json(), { keyEnvelope: v2Envelope, keyEnvelopeVersion: 1 });

		// admin_pairing_ticket rejects bad admin password (401) and nonexistent wiki (404)
		const badAdmin = await app.handle(
			new Request('http://localhost/api/admin/rpc', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'admin_pairing_ticket', atoken: 'wrong', token }),
			}),
		);
		assertEquals(badAdmin.status, 401);

		const missingWiki = await adminRpc(app, {
			op: 'admin_pairing_ticket',
			token: 'missing-wiki-token-0123456789abcdefgh',
		});
		assertEquals(missingWiki.status, 404);
		assertEquals(await missingWiki.json(), { error: 'EEXIST' });
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('HTTP security-header contract matrix across all public and API endpoints', async () => {
	const { db, app } = makeApp();
	await app.loadDefaultApp();
	try {
		const token = 'sec-headers-matrix-token-0123456789abcdef01';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		const authcode = 'sec-headers-auth';
		db.createWiki(token, 'SecurityHeaders');
		const dev = await registerTestDevice(app, token, authcode);

		// Create an active share for /s/:id
		const shareId = 'share_headers_matrix_001';
		const shareRes = db.createShare({
			share_id: shareId,
			token,
			iv: new Uint8Array(12).fill(1),
			ct: new Uint8Array(48).fill(2),
			meta_iv: null,
			meta_ct: null,
			created_at: Date.now(),
			expires_at: Date.now() + 3_600_000,
			max_views: 5,
		});
		assertEquals(shareRes.ok, true);

		// 1. GET /
		const homeResp = await app.handle(new Request('http://localhost/'));
		assertEquals(homeResp.status, 200);
		assertEquals(homeResp.headers.get('content-type'), 'text/html;charset=utf-8');
		assertEquals(homeResp.headers.get('cache-control'), 'no-cache');
		assertEquals(homeResp.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(homeResp.headers.get('x-frame-options'), 'DENY');
		assertEquals(homeResp.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(homeResp.headers.get('cross-origin-opener-policy'), 'same-origin');
		assertEquals(homeResp.headers.get('cross-origin-resource-policy'), 'same-origin');
		assertEquals(homeResp.headers.get('access-control-allow-origin'), null);
		assertEquals(homeResp.headers.get('strict-transport-security'), null);
		const homeCsp = homeResp.headers.get('content-security-policy') || '';
		assert(homeCsp.includes("default-src 'none'") || homeCsp.includes("default-src 'self'"));
		assert(homeCsp.includes("frame-ancestors 'none'"));
		assertEquals(homeCsp.includes("'unsafe-inline'"), false);

		// 2. GET /:ht/app.html (normal and safe=1)
		const appHtmlResp = await app.handle(new Request(`http://localhost/${halftoken}/app.html`));
		assertEquals(appHtmlResp.status, 200);
		assertEquals(appHtmlResp.headers.get('cache-control'), 'no-cache');
		assertEquals(appHtmlResp.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(appHtmlResp.headers.get('x-frame-options'), 'DENY');
		assertEquals(appHtmlResp.headers.get('x-robots-tag'), 'noindex, nofollow');
		assertEquals(appHtmlResp.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(appHtmlResp.headers.get('cross-origin-opener-policy'), 'same-origin');
		assertEquals(appHtmlResp.headers.get('cross-origin-resource-policy'), 'same-origin');
		const appHtmlCsp = appHtmlResp.headers.get('content-security-policy') || '';
		assert(appHtmlCsp.includes("frame-ancestors 'none'"));
		assert(appHtmlCsp.includes("object-src 'none'"));
		assertEquals(appHtmlCsp.includes('upgrade-insecure-requests'), false);
		assertExists(appHtmlResp.headers.get('etag'));
		assert(appHtmlResp.headers.get('vary')?.includes('Accept-Encoding'));

		const safeAppHtmlResp = await app.handle(new Request(`http://localhost/${halftoken}/app.html?safe=1`));
		assertEquals(safeAppHtmlResp.status, 200);
		assertEquals(safeAppHtmlResp.headers.get('cache-control'), 'no-store');

		// 3. GET /:ht/sw.js
		const swResp = await app.handle(new Request(`http://localhost/${halftoken}/sw.js`));
		assertEquals(swResp.status, 200);
		assertEquals(swResp.headers.get('cache-control'), 'no-cache');
		assertEquals(swResp.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(swResp.headers.get('x-frame-options'), 'DENY');
		assertEquals(swResp.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(swResp.headers.get('cross-origin-opener-policy'), 'same-origin');
		assertEquals(
			swResp.headers.get('content-security-policy'),
			"default-src 'self'; script-src 'self'; connect-src 'self' blob: data:; object-src 'none';",
		);
		assertExists(swResp.headers.get('etag'));

		// 4. GET /:ht/manifest.webmanifest
		const manifestResp = await app.handle(new Request(`http://localhost/${halftoken}/manifest.webmanifest`));
		assertEquals(manifestResp.status, 200);
		assertEquals(manifestResp.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
		assertEquals(manifestResp.headers.get('cache-control'), 'no-cache');
		assertEquals(manifestResp.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(manifestResp.headers.get('referrer-policy'), 'no-referrer');

		// 5. GET /:ht/bootstrap.json
		const bootstrapResp = await app.handle(new Request(`http://localhost/${halftoken}/bootstrap.json`));
		assertEquals(bootstrapResp.status, 200);
		assertEquals(bootstrapResp.headers.get('cache-control'), 'no-store');

		// 6. GET /s/:id
		const shareViewerResp = await app.handle(new Request(`http://localhost/s/${shareId}`));
		assertEquals(shareViewerResp.status, 200);
		assertEquals(shareViewerResp.headers.get('content-type'), 'text/html; charset=utf-8');
		assertEquals(shareViewerResp.headers.get('cache-control'), 'no-store');
		assertEquals(shareViewerResp.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(shareViewerResp.headers.get('x-robots-tag'), 'noindex, nofollow');
		assertEquals(shareViewerResp.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(shareViewerResp.headers.get('x-frame-options'), 'DENY');
		assertEquals(shareViewerResp.headers.get('cross-origin-opener-policy'), 'same-origin');
		assert(shareViewerResp.headers.get('content-security-policy')?.includes("default-src 'none'"));

		// 7. GET /api/events
		const { resp: sseResp, reader } = await openSseStream(app, token, authcode, dev);
		assertEquals(sseResp.headers.get('content-type'), 'text/event-stream; charset=utf-8');
		assertEquals(sseResp.headers.get('cache-control'), 'no-cache, no-transform');
		assertEquals(sseResp.headers.get('x-accel-buffering'), 'no');
		assertEquals(sseResp.headers.get('access-control-expose-headers'), 'x-server-time');
		await reader.cancel();

		// 8. POST /tid.dly
		const apiResp = await postSignedRpc(app, dev, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(apiResp.status, 200);
		assertEquals(apiResp.headers.get('access-control-allow-origin'), null);
		assertEquals(apiResp.headers.get('cross-origin-resource-policy'), 'same-origin');
		assertEquals(apiResp.headers.get('cache-control'), 'no-store');
		assertEquals(apiResp.headers.get('access-control-expose-headers'), 'x-server-time');
		assert(Number.isFinite(Number(apiResp.headers.get('x-server-time'))));
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('H5: direct reauth_required = 1 rejects stale active device on all authenticated RPCs and SSE while verify_auth reports pairingRequired', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'h5-direct-reauth-token-0123456789abcdefghijk';
		const authcode = 'h5-direct-reauth-authcode';
		db.createWiki(token, 'DirectReauthEnforcement');
		const dev = await registerTestDevice(app, token, authcode);

		// Confirm registered device works normally before setting reauth_required = 1
		const preCheck = await postSignedRpc(app, dev, {
			op: 'device_list',
			token,
			authcode,
		});
		assertEquals(preCheck.status, 200);

		// Set reauth_required = 1 directly in SQLite while leaving the stale device row intact
		db.query('UPDATE wikis SET reauth_required = 1 WHERE token = :token', { token });
		assertEquals(db.getWiki(token)?.reauth_required, 1);
		assertEquals(db.getWikiDevice(token, dev.deviceId)?.revoked_at, null);

		const ephPubA = await createEcdhPubB64Url();
		const sampleThash = encodeBase64(new Uint8Array(32).fill(0x41));
		const authenticatedRpcs: Array<Record<string, unknown>> = [
			{ op: 'sync_push', token, authcode, changes: [] },
			{ op: 'sync_pull', token, authcode, sinceSeq: 0 },
			{ op: 'get_tiddlers', token, authcode, thashes: [sampleThash] },
			{ op: 'get_key_envelope', token, authcode },
			{ op: 'device_list', token, authcode },
			{ op: 'pairing_init', token, authcode, ephPubA },
			{ op: 'share_list', token, authcode },
			{ op: 'push_info', token, authcode },
			{ op: 'list_watchers', token, authcode },
		];

		for (const payload of authenticatedRpcs) {
			const resp = await postSignedRpc(app, dev, payload);
			assertEquals(
				resp.status,
				403,
				`Expected 403 for op=${String(payload.op)} under reauth_required=1, got ${resp.status}`,
			);
			assertEquals((await resp.json()).error, 'EDEVICEUNREGISTERED');
		}

		// GET /api/events must also reject the stale device
		const { headers: sseHeaders } = await buildTestDeviceHeaders(dev, {
			method: 'GET',
			pathname: '/api/events',
			op: 'sse',
		});
		const sseResp = await app.handle(
			new Request('http://localhost/api/events', {
				method: 'GET',
				headers: {
					'x-tiddlypwa-token': token,
					'x-tiddlypwa-authcode': authcode,
					...sseHeaders,
				},
			}),
		);
		assertEquals(sseResp.status, 403);
		assertEquals((await sseResp.json()).error, 'EDEVICEUNREGISTERED');

		// verify_auth (allowUnregistered: true) reports pairingRequired: true for both unregistered and stale devices
		const unregDev = await createTestDeviceIdentity('h5-unreg-dev-0001');
		const verifyUnreg = await postSignedRpc(app, unregDev, {
			op: 'verify_auth',
			token,
			authcode,
		});
		assertEquals(verifyUnreg.status, 200);
		const verifyUnregJson = await verifyUnreg.json();
		assertEquals(verifyUnregJson.ok, true);
		assertEquals(verifyUnregJson.deviceRegistered, false);
		assertEquals(verifyUnregJson.pairingRequired, true);

		const verifyStale = await postSignedRpc(app, dev, {
			op: 'verify_auth',
			token,
			authcode,
		});
		assertEquals(verifyStale.status, 200);
		const verifyStaleJson = await verifyStale.json();
		assertEquals(verifyStaleJson.ok, true);
		assertEquals(verifyStaleJson.deviceRegistered, false);
		assertEquals(verifyStaleJson.pairingRequired, true);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('M6: Flow B pairing_request_create enforces max 1 active unapproved session per IP per wiki and 5/min per IP', async () => {
	resetPairingRateLimiterForTest();
	const { db, app } = makeApp({ trustProxy: true });
	try {
		const token = 'm6-flow-b-dos-token-0123456789abcdef012345';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		db.createWiki(token, 'M6FlowB');

		const attackerIp = '203.0.113.88';
		const createFlowB = async (idx: number, ip: string) => {
			const devB = await createTestDeviceIdentity(`m6-flowb-dev-${idx}-001`);
			return await app.handle(
				new Request('http://localhost/tid.dly', {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'x-forwarded-for': ip,
					},
					body: JSON.stringify({
						tiddlypwa: 1,
						op: 'pairing_request_create',
						halftoken,
						deviceIdB: devB.deviceId,
						devicePubB: devB.publicKey,
						ephPubB: await createEcdhPubB64Url(),
						deviceHint: `Flow B ${idx}`,
					}),
				}),
			);
		};

		// 1. First request from attackerIp succeeds; second while 1st is active/unapproved returns 429 ERATELIMIT
		const first = await createFlowB(1, attackerIp);
		assertEquals(first.status, 200);
		const firstSessionId = (await first.json()).sessionId as string;

		const dupActive = await createFlowB(2, attackerIp);
		assertEquals(dupActive.status, 429);
		assertEquals(await dupActive.json(), { error: 'ERATELIMIT' });
		assert(Number(dupActive.headers.get('retry-after')) >= 1);

		// A different IP can still create its own Flow B session
		const otherIpResp = await createFlowB(99, '203.0.113.89');
		assertEquals(otherIpResp.status, 200);

		// 2. Once the active session is cleared, attackerIp can immediately create another Flow B session
		db.deletePairingSession(firstSessionId);
		const afterClear = await createFlowB(3, attackerIp);
		assertEquals(afterClear.status, 200);
		db.deletePairingSession((await afterClear.json()).sessionId as string);

		// 3. Fresh IP enforces PAIRING_FLOW_B_IP_MAX_REQS (5/min) even when prior sessions are cleared
		const burstIp = '203.0.113.90';
		for (let i = 0; i < PAIRING_FLOW_B_IP_MAX_REQS; i++) {
			const r = await createFlowB(10 + i, burstIp);
			assertEquals(r.status, 200, `Expected 200 for Flow B attempt ${i + 1}`);
			const sid = (await r.json()).sessionId as string;
			db.deletePairingSession(sid);
		}
		const sixthInWindow = await createFlowB(20, burstIp);
		assertEquals(sixthInWindow.status, 429);
		assertEquals(await sixthInWindow.json(), { error: 'ERATELIMIT' });
	} finally {
		resetPairingRateLimiterForTest();
		app.shutdown();
		db.close();
	}
});

Deno.test('M6: unapproved pairing_complete polling uses isolated pairingJtiReplayCache and cannot evict active sync JTIs', async () => {
	resetPairingRateLimiterForTest();
	const { db, app } = makeApp({ trustProxy: true });
	try {
		const token = 'm6-jti-isolation-token-0123456789abcdef012';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		const authcode = 'm6-jti-authcode';
		db.createWiki(token, 'M6JtiIso');

		const devA = await registerTestDevice(app, token, authcode);

		// 1. Active device devA performs a signed sync_pull; capture its exact request to test replay later
		const syncBodyStr = JSON.stringify({ tiddlypwa: 1, op: 'sync_pull', token, authcode, sinceSeq: 0 });
		const { headers: syncHeaders, claims: syncClaims } = await buildTestDeviceHeaders(devA, {
			method: 'POST',
			pathname: '/tid.dly',
			op: 'sync_pull',
			bodyStr: syncBodyStr,
		});
		const syncRes = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...syncHeaders },
				body: syncBodyStr,
			}),
		);
		assertEquals(syncRes.status, 200);
		assert(app.jtiReplayCache !== app.pairingJtiReplayCache);

		// 2. Unauthenticated new device devB creates a Flow B session and polls pairing_complete while unapproved
		const devB = await createTestDeviceIdentity('m6-jti-poll-dev-b');
		const reqCreate = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.70' },
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'pairing_request_create',
					halftoken,
					deviceIdB: devB.deviceId,
					devicePubB: devB.publicKey,
					ephPubB: await createEcdhPubB64Url(),
				}),
			}),
		);
		assertEquals(reqCreate.status, 200);
		const sessionId = (await reqCreate.json()).sessionId as string;

		const pollBodyStr = JSON.stringify({
			tiddlypwa: 1,
			op: 'pairing_complete',
			halftoken,
			sessionId,
			deviceIdB: devB.deviceId,
		});
		const { headers: pollHeaders, claims: pollClaims } = await buildTestDeviceHeaders(devB, {
			method: 'POST',
			pathname: '/tid.dly',
			op: 'pairing_complete',
			bodyStr: pollBodyStr,
		});
		const pollRes = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.70', ...pollHeaders },
				body: pollBodyStr,
			}),
		);
		assertEquals(pollRes.status, 200);
		assertEquals((await pollRes.json()).status, 'claimed');

		// Replaying the exact same pairing_complete proof is rejected via pairingJtiReplayCache
		const pollReplay = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.70', ...pollHeaders },
				body: pollBodyStr,
			}),
		);
		assertEquals(pollReplay.status, 401);
		assertEquals((await pollReplay.json()).error, 'EREPLAY');

		// Verify poll JTI was written to pairingJtiReplayCache and NOT to jtiReplayCache
		const nowSec = Math.floor(Date.now() / 1000);
		const pollKey = `${devB.deviceId}:${pollClaims.jti}`;
		assertEquals(app.pairingJtiReplayCache.checkAndRecord(pollKey, nowSec), false);
		assertEquals(app.jtiReplayCache.checkAndRecord(pollKey, nowSec), true);

		// 3. Saturate pairingJtiReplayCache beyond its global 10,000-entry cap; devA's sync JTI MUST NOT be evicted
		for (let i = 0; i < 10_050; i++) {
			app.pairingJtiReplayCache.checkAndRecord(`flood-dev-${i % 100}:jti-${i}`, nowSec, 125, `flood-dev-${i % 100}`);
		}
		assertEquals(
			app.jtiReplayCache.checkAndRecord(`${devA.deviceId}:${syncClaims.jti}`, nowSec),
			false,
			'Active sync JTI must remain present in jtiReplayCache after pairingJtiReplayCache saturation',
		);

		const syncReplay = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...syncHeaders },
				body: syncBodyStr,
			}),
		);
		assertEquals(syncReplay.status, 401);
		assertEquals((await syncReplay.json()).error, 'EREPLAY');
	} finally {
		resetPairingRateLimiterForTest();
		app.shutdown();
		db.close();
	}
});
