import { assert, assertEquals, assertExists, assertStringIncludes } from '@std/assert';
import { DatabaseSync } from 'node:sqlite';
import { brotliCompressSync } from 'node:zlib';
import { encodeBase64Url } from '@std/encoding/base64url';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { renderShareViewerPage } from './pages.ts';
import { resetPairingRateLimiterForTest } from './routes/pairing.ts';
import {
	buildTestDeviceHeaders,
	createTestDeviceIdentity,
	postSignedRpc,
	registerTestDevice,
} from './test_device_helper.ts';

function makeApp(opts?: { trustProxy?: boolean }) {
	const db = new SQLiteDatastore();
	const app = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		'mailto:noreply@example.com',
		opts,
	);
	return { db, app };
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

Deno.test('Bug #1: vault_admin_key is persisted and read back, blocking attacker-supplied key step-up bypass', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'bug1-stepup-wiki-token-12345678901234567890';
		const authcode = 'bug1-authcode-secret';
		db.createWiki(token, 'StepUpTest');

		const legitimateDev = await registerTestDevice(app, token, authcode);

		// Verify DB returns vault_admin_key via getWiki and getWikiByPrefix
		const wikiByToken = db.getWiki(token);
		assertEquals(wikiByToken?.vault_admin_key, legitimateDev.vaultAdminKey);
		const wikiByPrefix = db.getWikiByPrefix(token.slice(0, Math.floor(token.length / 2)));
		assertEquals(wikiByPrefix?.vault_admin_key, legitimateDev.vaultAdminKey);

		// Register a second device (compromised) with a DIFFERENT vaultAdminKey
		const attackerKey = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const attackerDev = await createTestDeviceIdentity('attacker-dev-12345678', attackerKey);
		const ticketResp = await postSignedRpc(
			app,
			legitimateDev,
			{
				op: 'create_pairing_ticket',
				token,
				authcode,
			},
			{ includeStepUp: true },
		);
		assertEquals(ticketResp.status, 200);
		const { ticket } = await ticketResp.json();
		await registerTestDevice(app, token, authcode, attackerDev, { pairingTicket: ticket });

		// Attacker tries a step-up-gated operation (device_revoke with wipeRequested: true) supplying their own attackerKey
		// and signing X-TiddlyPWA-Vault-Admin-Proof with attackerKey.
		const bypassResp = await postSignedRpc(
			app,
			attackerDev,
			{
				op: 'device_revoke',
				token,
				authcode,
				targetDeviceId: legitimateDev.deviceId,
				wipeRequested: true,
				vaultAdminKey: attackerKey,
			},
			{ includeStepUp: true },
		);
		assertEquals(bypassResp.status, 403);
		const bypassJson = await bypassResp.json();
		assertEquals(bypassJson.error, 'ESTEPUPREQUIRED');

		// Legitimate device with the bound vaultAdminKey succeeds
		const legitResp = await postSignedRpc(
			app,
			legitimateDev,
			{
				op: 'device_revoke',
				token,
				authcode,
				targetDeviceId: attackerDev.deviceId,
				wipeRequested: true,
			},
			{ includeStepUp: true },
		);
		assertEquals(legitResp.status, 200);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Bug #4: pairing IP rate limiter ignores spoofed X-Forwarded-For when trustProxy is false', async () => {
	resetPairingRateLimiterForTest();
	const { db, app } = makeApp({ trustProxy: false });
	try {
		const token = 'bug4-pairing-rate-limit-token-123456789012345';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		db.createWiki(token, 'RateLimitTest');
		const devB = await createTestDeviceIdentity('pairing-dev-b-12345678');
		const ephPubB = await createEcdhPubB64Url();
		const remoteInfo = {
			remoteAddr: { transport: 'tcp', hostname: '198.51.100.42', port: 44321 },
		} as Deno.ServeHandlerInfo;

		let got429 = false;
		for (let i = 0; i < 30; i++) {
			// Spoof a fresh X-Forwarded-For and X-Real-IP on every request
			const req = new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-Forwarded-For': `203.0.113.${i + 1}`,
					'X-Real-IP': `203.0.113.${i + 1}`,
				},
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'pairing_claim',
					halftoken,
					shortCode: 'AAAA-BBBB',
					deviceIdB: devB.deviceId,
					devicePubB: devB.publicKey,
					ephPubB,
				}),
			});
			const resp = await app.handle(req, remoteInfo);
			if (resp.status === 429) {
				got429 = true;
				const json = await resp.json();
				assertEquals(json.error, 'ERATELIMIT');
				break;
			}
		}
		assertEquals(got429, true);
	} finally {
		resetPairingRateLimiterForTest();
		app.shutdown();
		db.close();
	}
});

Deno.test('Bug #5: v8->v12 migration preserves wiki_plugins and authenticated get_legacy_plugins/clear_legacy_plugins work', async () => {
	const dir = Deno.makeTempDirSync();
	const dbPath = `${dir}/legacy-v8.sqlite`;
	try {
		const token = 'bug5-legacy-plugins-wiki-12345678901234567890';
		const authcode = 'bug5-authcode';
		const samplePlugins = [
			{ title: '$:/plugins/example/alpha', text: '{"tiddlers":{}}', type: 'application/json', 'plugin-type': 'plugin' },
			{ title: '$:/plugins/example/beta', text: '{"tiddlers":{}}', type: 'application/json', 'plugin-type': 'plugin' },
		];
		const rawJsonBytes = new TextEncoder().encode(JSON.stringify(samplePlugins));
		const compressed = new Uint8Array(brotliCompressSync(rawJsonBytes));

		// Build a realistic v8 schema with wiki_plugins populated
		const raw = new DatabaseSync(dbPath);
		raw.exec(`
			CREATE TABLE wikis (
				token TEXT PRIMARY KEY NOT NULL,
				authcode TEXT,
				salt TEXT,
				note TEXT,
				watcher_pubkey TEXT,
				tombstone_horizon INTEGER NOT NULL DEFAULT 0,
				last_mtime INTEGER NOT NULL DEFAULT 0,
				key_envelope TEXT,
				key_envelope_version INTEGER NOT NULL DEFAULT 0,
				require_device_auth INTEGER NOT NULL DEFAULT 1
			) STRICT;
			CREATE TABLE server_config (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;
			CREATE TABLE files (etag BLOB PRIMARY KEY NOT NULL, rawsize INTEGER NOT NULL, ctype TEXT NOT NULL, body BLOB NOT NULL) STRICT;
			CREATE TABLE wikifiles (token TEXT NOT NULL, etag BLOB NOT NULL, name TEXT NOT NULL, PRIMARY KEY (token, name)) STRICT;
			CREATE TABLE wiki_plugins (
				token TEXT PRIMARY KEY NOT NULL,
				plugins_br BLOB NOT NULL,
				plugins_sha1 BLOB NOT NULL,
				count INTEGER NOT NULL,
				rawsize INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
			) STRICT;
			CREATE TABLE tiddlers (
				token TEXT NOT NULL,
				thash BLOB NOT NULL,
				iv BLOB,
				ct BLOB,
				sbiv BLOB,
				sbct BLOB,
				mtime INTEGER NOT NULL,
				deleted INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (token, thash),
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
			) STRICT;
			PRAGMA user_version = 8;
		`);
		raw.prepare(`INSERT INTO wikis (token, authcode, note) VALUES (?, ?, ?)`).run(token, authcode, 'LegacyV8');
		raw.prepare(
			`INSERT INTO wiki_plugins (token, plugins_br, plugins_sha1, count, rawsize, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		).run(
			token,
			compressed,
			new Uint8Array([1, 2, 3, 4]),
			samplePlugins.length,
			rawJsonBytes.byteLength,
			1700000000000,
		);
		raw.close();

		// Open with SQLiteDatastore -> migrates v8 -> v13
		const db = new SQLiteDatastore(dbPath);
		const app = new TiddlyPWASyncApp(
			db,
			'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
			'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		);
		try {
			assertEquals(db.query<[number]>('PRAGMA user_version')[0][0], 15);

			// Unauthenticated get_legacy_plugins must fail
			const unauthResp = await app.handle(
				new Request('http://localhost/tid.dly', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'get_legacy_plugins', token, authcode }),
				}),
			);
			assertEquals(unauthResp.status, 403);

			// Authenticated device can fetch legacy plugins (migrated wiki with existing authcode requires a pairing ticket)
			const dev = await registerTestDevice(app, token, authcode, undefined, {
				pairingTicket: app.mintPairingTicket(token).ticket,
			});
			const getResp = await postSignedRpc(app, dev, {
				op: 'get_legacy_plugins',
				token,
				authcode,
			});
			assertEquals(getResp.status, 200);
			const getJson = await getResp.json();
			assertEquals(getJson.count, 2);
			assertEquals(getJson.plugins.length, 2);
			assertEquals(getJson.plugins[0].title, '$:/plugins/example/alpha');
			assertEquals(getJson.plugins[1].title, '$:/plugins/example/beta');

			// Authenticated clear_legacy_plugins deletes the row
			const clearResp = await postSignedRpc(app, dev, {
				op: 'clear_legacy_plugins',
				token,
				authcode,
			});
			assertEquals(clearResp.status, 200);
			const clearJson = await clearResp.json();
			assertEquals(clearJson.ok, true);
			assertEquals(clearJson.cleared, true);

			// Subsequent get_legacy_plugins returns empty
			const getAfterResp = await postSignedRpc(app, dev, {
				op: 'get_legacy_plugins',
				token,
				authcode,
			});
			assertEquals(getAfterResp.status, 200);
			const getAfterJson = await getAfterResp.json();
			assertEquals(getAfterJson.count, 0);
			assertEquals(getAfterJson.plugins, []);

			// Second clear returns cleared: false
			const clearAgainResp = await postSignedRpc(app, dev, {
				op: 'clear_legacy_plugins',
				token,
				authcode,
			});
			assertEquals(clearAgainResp.status, 200);
			assertEquals((await clearAgainResp.json()).cleared, false);

			// Retired uploadplugins still returns 400 EPROTO
			const retiredResp = await postSignedRpc(app, dev, {
				op: 'uploadplugins',
				token,
				authcode,
			});
			assertEquals(retiredResp.status, 400);
			assertEquals((await retiredResp.json()).error, 'EPROTO');
		} finally {
			app.shutdown();
			db.checkpointAndClose();
		}
	} finally {
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('Bug #5 edge case: get_legacy_plugins and clear_legacy_plugins work safely when wiki_plugins table does not exist', async () => {
	const { db, app } = makeApp();
	try {
		// Simulate a DB that already migrated through old v10 and dropped wiki_plugins
		db.execute('DROP TABLE IF EXISTS wiki_plugins;');
		const token = 'bug5-no-table-wiki-token-12345678901234567890';
		const authcode = 'bug5-notable-auth';
		db.createWiki(token, 'NoTable');
		const dev = await registerTestDevice(app, token, authcode);

		const getResp = await postSignedRpc(app, dev, { op: 'get_legacy_plugins', token, authcode });
		assertEquals(getResp.status, 200);
		assertEquals(await getResp.json(), { plugins: [], count: 0 });

		const clearResp = await postSignedRpc(app, dev, { op: 'clear_legacy_plugins', token, authcode });
		assertEquals(clearResp.status, 200);
		assertEquals(await clearResp.json(), { ok: true, cleared: false });
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Bug #9: sync_push and sync_pull return numeric epoch ms in x-server-time header', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'bug9-server-time-wiki-12345678901234567890';
		const authcode = 'bug9-authcode';
		db.createWiki(token, 'TimeTest');
		const dev = await registerTestDevice(app, token, authcode);

		const before = Date.now();
		const pushResp = await postSignedRpc(app, dev, {
			op: 'sync_push',
			token,
			authcode,
			changes: [{ thash: 'T3dP', iv: 'QUFBQUFBQUFBQUFB', ct: '1111', baseSeq: null }],
		});
		assertEquals(pushResp.status, 200);
		const pushHeader = pushResp.headers.get('x-server-time');
		assertExists(pushHeader);
		const pushMs = Number(pushHeader);
		assertEquals(Number.isFinite(pushMs), true);
		assertEquals(pushMs >= before - 5000 && pushMs <= Date.now() + 5000, true);

		const pullResp = await postSignedRpc(app, dev, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(pullResp.status, 200);
		const pullHeader = pullResp.headers.get('x-server-time');
		assertExists(pullHeader);
		const pullMs = Number(pullHeader);
		assertEquals(Number.isFinite(pullMs), true);
		assertEquals(pullMs >= before - 5000 && pullMs <= Date.now() + 5000, true);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Bug #12: renderShareViewerPage includes inline data:, favicon link in head', () => {
	const html = renderShareViewerPage({
		shareId: 'abc12345',
		expiresAt: Date.now() + 60_000,
		maxViews: 5,
	});
	const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
	assertExists(headMatch);
	assertEquals(headMatch[1].includes('<link rel="icon" href="data:,">'), true);
});

Deno.test('Phase 3 H8: strict CORS isolation matrix across unset CORS_ORIGIN, admin routes, custom domains, and OPTIONS preflight', async () => {
	const db = new SQLiteDatastore(':memory:');
	const sameOriginApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		'mailto:noreply@example.com',
		{ adminHost: 'admin.example.com' },
	);
	const wildcardApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		'mailto:noreply@example.com',
		{ corsOrigin: '*', adminHost: 'admin.example.com' },
	);
	const allowlistApp = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		'mailto:noreply@example.com',
		{ corsOrigin: 'https://allowed.example.com', adminHost: 'admin.example.com' },
	);

	try {
		const tokenA = 'cors-wiki-a-token-123456789012345678901234';
		const tokenB = 'cors-wiki-b-token-123456789012345678901234';
		const halfA = tokenA.slice(0, Math.floor(tokenA.length / 2));
		db.createWiki(tokenA, 'Wiki A', 'wiki-a.example.com');
		db.createWiki(tokenB, 'Wiki B', 'wiki-b.example.com');
		const devA = await registerTestDevice(sameOriginApp, tokenA, 'cors-auth-a');
		const { headers: sseDevHeaders } = await buildTestDeviceHeaders(devA, {
			method: 'GET',
			pathname: '/api/events',
			op: 'sse',
		});

		// 1. Unset CORS_ORIGIN emits NO Access-Control-Allow-Origin on /tid.dly, /bootstrap.json, /healthz, /api/events, /api/admin/rpc
		const unsetRequests = [
			new Request('http://admin.example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token: tokenA, authcode: 'cors-auth-a' }),
			}),
			new Request('http://admin.example.com/tid.dly', {
				method: 'OPTIONS',
				headers: { origin: 'https://evil.example.com' },
			}),
			new Request(`http://admin.example.com/${halfA}/bootstrap.json`, {
				headers: { origin: 'https://evil.example.com' },
			}),
			new Request('http://admin.example.com/healthz', {
				headers: { origin: 'https://evil.example.com' },
			}),
			new Request('http://admin.example.com/api/events', {
				headers: {
					origin: 'https://evil.example.com',
					'x-tiddlypwa-token': tokenA,
					'x-tiddlypwa-authcode': 'cors-auth-a',
					...sseDevHeaders,
				},
			}),
			new Request('http://admin.example.com/api/admin/rpc', {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'admin_passkey_status' }),
			}),
		];
		for (const req of unsetRequests) {
			const resp = await sameOriginApp.handle(req);
			assertEquals(
				resp.headers.get('access-control-allow-origin'),
				null,
				`Unset CORS_ORIGIN must omit ACAO on ${req.method} ${req.url}`,
			);
			await resp.body?.cancel();
		}

		// 2. Admin endpoints NEVER emit Access-Control-Allow-Origin even when CORS_ORIGIN=* or allowlisted
		for (
			const [label, targetApp, testOrigin] of [
				['wildcard', wildcardApp, 'https://evil.example.com'],
				['allowlist', allowlistApp, 'https://allowed.example.com'],
			] as const
		) {
			const adminReqs = [
				new Request('http://admin.example.com/', { headers: { origin: testOrigin } }),
				new Request('http://admin.example.com/admin/app.js', { headers: { origin: testOrigin } }),
				new Request('http://admin.example.com/api/admin/rpc', {
					method: 'POST',
					headers: { 'content-type': 'application/json', origin: testOrigin },
					body: JSON.stringify({ tiddlypwa: 1, op: 'admin_passkey_status' }),
				}),
				new Request('http://admin.example.com/api/admin/rpc', {
					method: 'OPTIONS',
					headers: { origin: testOrigin },
				}),
				new Request('http://admin.example.com/api/admin/backup', {
					method: 'POST',
					headers: { 'content-type': 'application/json', origin: testOrigin },
					body: JSON.stringify({ atoken: 'wrong' }),
				}),
				new Request('http://admin.example.com/api/admin/backup', {
					method: 'OPTIONS',
					headers: { origin: testOrigin },
				}),
				new Request('http://admin.example.com/api/admin/templates', {
					method: 'POST',
					headers: { origin: testOrigin },
				}),
				new Request('http://admin.example.com/api/admin/templates', {
					method: 'OPTIONS',
					headers: { origin: testOrigin },
				}),
			];
			for (const req of adminReqs) {
				const resp = await targetApp.handle(req);
				assertEquals(
					resp.headers.get('access-control-allow-origin'),
					null,
					`Admin endpoint (${label}) must NEVER emit ACAO on ${req.method} ${req.url}`,
				);
				await resp.body?.cancel();
			}
		}

		// 3. Custom domain Origin: https://wiki-a.example.com allowed ONLY on wiki-a.example.com
		const wikiAOk = await allowlistApp.handle(
			new Request('http://wiki-a.example.com/bootstrap.json', {
				headers: { origin: 'https://wiki-a.example.com' },
			}),
		);
		assertEquals(wikiAOk.status, 200);
		assertEquals(wikiAOk.headers.get('access-control-allow-origin'), 'https://wiki-a.example.com');
		await wikiAOk.body?.cancel();

		// NOT echoed on /healthz (unmapped or admin host)
		for (const hzUrl of ['http://example.com/healthz', 'http://admin.example.com/healthz']) {
			const hzResp = await allowlistApp.handle(
				new Request(hzUrl, { headers: { origin: 'https://wiki-a.example.com' } }),
			);
			assertEquals(hzResp.status, 200);
			assertEquals(hzResp.headers.get('access-control-allow-origin'), null);
			await hzResp.body?.cancel();
		}

		// NOT echoed on wiki-b.example.com
		const wikiBResp = await allowlistApp.handle(
			new Request('http://wiki-b.example.com/bootstrap.json', {
				headers: { origin: 'https://wiki-a.example.com' },
			}),
		);
		assertEquals(wikiBResp.status, 200);
		assertEquals(wikiBResp.headers.get('access-control-allow-origin'), null);
		await wikiBResp.body?.cancel();

		// NOT echoed on ADMIN_HOST
		const adminHostResp = await allowlistApp.handle(
			new Request('http://admin.example.com/api/admin/rpc', {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: 'https://wiki-a.example.com' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'admin_passkey_status' }),
			}),
		);
		assertEquals(adminHostResp.headers.get('access-control-allow-origin'), null);
		await adminHostResp.body?.cancel();

		// Non-standard port https://wiki-a.example.com:8443 is NOT auto-allowed on wiki-a.example.com
		const nonStdPortResp = await allowlistApp.handle(
			new Request('http://wiki-a.example.com/bootstrap.json', {
				headers: { origin: 'https://wiki-a.example.com:8443' },
			}),
		);
		assertEquals(nonStdPortResp.status, 200);
		assertEquals(nonStdPortResp.headers.get('access-control-allow-origin'), null);
		await nonStdPortResp.body?.cancel();

		// 4. OPTIONS preflight returns explicit Access-Control-Allow-Headers (never '*')
		for (
			const preflightReq of [
				new Request('http://wiki-a.example.com/tid.dly', {
					method: 'OPTIONS',
					headers: { origin: 'https://wiki-a.example.com' },
				}),
				new Request('http://admin.example.com/api/events', {
					method: 'OPTIONS',
					headers: { origin: 'https://allowed.example.com' },
				}),
			]
		) {
			const preResp = await allowlistApp.handle(preflightReq);
			assertEquals(preResp.status, 204);
			const allowHeaders = preResp.headers.get('access-control-allow-headers') || '';
			assert(allowHeaders.length > 0, 'Expected explicit Access-Control-Allow-Headers');
			assertEquals(allowHeaders.includes('*'), false, 'Access-Control-Allow-Headers must not contain *');
			assertStringIncludes(allowHeaders, 'content-type');
			assertStringIncludes(allowHeaders, 'x-tiddlypwa-device-proof');
			assertStringIncludes(allowHeaders, 'x-tiddlypwa-token');
		}
	} finally {
		sameOriginApp.shutdown();
		wildcardApp.shutdown();
		allowlistApp.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('Phase 3 H4/H8: full security headers, CSP, HSTS, and bootstrap.json pendingSeedMeta redaction matrix', async () => {
	const db = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		'mailto:noreply@example.com',
		{ trustProxy: true, allowUnrestrictedAdminProxy: true },
	);
	try {
		await app.loadDefaultApp();
		const token = 'sec-headers-matrix-token-12345678901234567';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		db.createWiki(token, 'Security Headers Matrix');
		// Attach a pending wiki seed to verify unauthenticated bootstrap.json redacts pendingSeedMeta to null
		db.setPendingWikiSeed({
			token,
			template_id: 'tpl_secret_name',
			template_name: 'Confidential Corporate Template',
			sha256: 'a'.repeat(64),
			seed_br: new Uint8Array([1, 2, 3, 4]),
			raw_size: 4096,
			tiddler_count: 12,
			plugin_count: 3,
			theme_count: 1,
			created_at: Date.now(),
		});

		// 1. app.html under HTTP
		const appHtmlHttp = await app.handle(new Request(`http://example.com/${halftoken}/app.html`));
		assertEquals(appHtmlHttp.status, 200);
		const httpCsp = appHtmlHttp.headers.get('content-security-policy') || '';
		assertStringIncludes(httpCsp, "object-src 'none'");
		assertStringIncludes(httpCsp, "frame-ancestors 'none'");
		assertStringIncludes(httpCsp, "base-uri 'self'");
		assertStringIncludes(httpCsp, "form-action 'self'");
		assertEquals(httpCsp.includes('upgrade-insecure-requests'), false);
		assertEquals(appHtmlHttp.headers.get('x-frame-options'), 'DENY');
		assertEquals(appHtmlHttp.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(appHtmlHttp.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(appHtmlHttp.headers.get('x-robots-tag'), 'noindex, nofollow');
		assertEquals(appHtmlHttp.headers.get('cross-origin-resource-policy'), 'same-origin');
		assertEquals(appHtmlHttp.headers.get('strict-transport-security'), null);
		await appHtmlHttp.body?.cancel();

		// 2. app.html under HTTPS
		const appHtmlHttps = await app.handle(
			new Request(`http://example.com/${halftoken}/app.html`, {
				headers: { 'x-forwarded-proto': 'https' },
			}),
		);
		assertEquals(appHtmlHttps.status, 200);
		const httpsCsp = appHtmlHttps.headers.get('content-security-policy') || '';
		assertStringIncludes(httpsCsp, "object-src 'none'");
		assertStringIncludes(httpsCsp, "frame-ancestors 'none'");
		assertStringIncludes(httpsCsp, "base-uri 'self'");
		assertStringIncludes(httpsCsp, "form-action 'self'");
		assertStringIncludes(httpsCsp, 'upgrade-insecure-requests');
		assertEquals(appHtmlHttps.headers.get('x-frame-options'), 'DENY');
		assertEquals(appHtmlHttps.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(appHtmlHttps.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(appHtmlHttps.headers.get('x-robots-tag'), 'noindex, nofollow');
		assertEquals(appHtmlHttps.headers.get('cross-origin-resource-policy'), 'same-origin');
		assertEquals(appHtmlHttps.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
		await appHtmlHttps.body?.cancel();

		// 3. sw.js has strict CSP (default-src 'self', object-src 'none')
		const swResp = await app.handle(new Request(`http://example.com/${halftoken}/sw.js`));
		assertEquals(swResp.status, 200);
		const swCsp = swResp.headers.get('content-security-policy') || '';
		assertStringIncludes(swCsp, "default-src 'self'");
		assertStringIncludes(swCsp, "object-src 'none'");
		assertEquals(swResp.headers.get('strict-transport-security'), null);
		await swResp.body?.cancel();

		// 4. bootstrap.json headers + pendingSeedMeta === null
		const bootResp = await app.handle(new Request(`http://example.com/${halftoken}/bootstrap.json`));
		assertEquals(bootResp.status, 200);
		assertEquals(bootResp.headers.get('cache-control'), 'no-store');
		assertEquals(bootResp.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(bootResp.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(bootResp.headers.get('x-robots-tag'), 'noindex, nofollow');
		assertEquals(bootResp.headers.get('strict-transport-security'), null);
		const bootJson = await bootResp.json();
		assertEquals(bootJson.hasPendingSeed, true);
		assertEquals(bootJson.pendingSeedMeta, null);

		// 5. Admin / has X-Frame-Options: DENY, CSP frame-ancestors 'none', and HTTPS-only HSTS
		const adminHttp = await app.handle(new Request('http://example.com/'));
		assertEquals(adminHttp.status, 200);
		assertEquals(adminHttp.headers.get('x-frame-options'), 'DENY');
		assertStringIncludes(adminHttp.headers.get('content-security-policy') || '', "frame-ancestors 'none'");
		assertEquals(adminHttp.headers.get('strict-transport-security'), null);
		await adminHttp.body?.cancel();

		const adminHttps = await app.handle(
			new Request('http://example.com/', { headers: { 'x-forwarded-proto': 'https' } }),
		);
		assertEquals(adminHttps.status, 200);
		assertEquals(adminHttps.headers.get('x-frame-options'), 'DENY');
		assertStringIncludes(adminHttps.headers.get('content-security-policy') || '', "frame-ancestors 'none'");
		assertEquals(adminHttps.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
		await adminHttps.body?.cancel();

		// 6. /tid.dly responses have Cache-Control: no-store, nosniff, no-referrer (and HTTPS-only HSTS)
		const apiHttp = await app.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token, authcode: 'first-auth' }),
			}),
		);
		assertEquals(apiHttp.status, 200);
		assertEquals(apiHttp.headers.get('cache-control'), 'no-store');
		assertEquals(apiHttp.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(apiHttp.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(apiHttp.headers.get('strict-transport-security'), null);
		await apiHttp.body?.cancel();

		const apiHttps = await app.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token, authcode: 'first-auth' }),
			}),
		);
		assertEquals(apiHttps.status, 200);
		assertEquals(apiHttps.headers.get('cache-control'), 'no-store');
		assertEquals(apiHttps.headers.get('x-content-type-options'), 'nosniff');
		assertEquals(apiHttps.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(apiHttps.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
		await apiHttps.body?.cancel();
	} finally {
		app.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('Phase 3 H9-backup: POST /api/admin/backup succeeds in restricted-permission subprocess without /tmp write access', async () => {
	const rawTmpDir = Deno.makeTempDirSync({ prefix: 'tiddlypwa-h9-backup-' });
	const tmpDataDir = Deno.realPathSync(rawTmpDir);
	const cwd = Deno.realPathSync(Deno.cwd());
	const dbPath = `${tmpDataDir}/pwa.db`;
	const runnerPath = `${tmpDataDir}/run_backup_check.ts`;

	try {
		// Seed a real file-backed SQLite database inside tmpDataDir
		const seedDb = new SQLiteDatastore(dbPath);
		const wikiToken = 'h9-backup-restricted-token-123456789012345';
		seedDb.createWiki(wikiToken, 'Restricted Backup Wiki');
		seedDb.upsertTiddler(wikiToken, {
			thash: new Uint8Array([1, 2, 3, 4]),
			iv: new Uint8Array(12).fill(7),
			ct: new Uint8Array([9, 8, 7, 6, 5, 4]),
			mtime: new Date(1_700_000_000_000),
			deleted: false,
		});
		seedDb.checkpointAndClose();

		const sqliteUrl = new URL('./sqlite.ts', import.meta.url).href;
		const appUrl = new URL('./app.ts', import.meta.url).href;
		const runnerSrc = `
import { createHash } from 'node:crypto';
import { SQLiteDatastore } from ${JSON.stringify(sqliteUrl)};
import { TiddlyPWASyncApp } from ${JSON.stringify(appUrl)};

const dbPath = ${JSON.stringify(dbPath)};
const db = new SQLiteDatastore(dbPath);
const app = new TiddlyPWASyncApp(
	db,
	'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
	'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
);
try {
	const resp = await app.handle(
		new Request('http://localhost/api/admin/backup', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ atoken: 'test' }),
		}),
	);
	if (resp.status !== 200) {
		throw new Error('Expected HTTP 200, got ' + resp.status + ': ' + await resp.text());
	}
	const expectedSha = resp.headers.get('x-backup-sha256') || '';
	const contentLength = Number(resp.headers.get('content-length') || '0');
	const bytes = new Uint8Array(await resp.arrayBuffer());
	if (bytes.byteLength !== contentLength || bytes.byteLength < 100) {
		throw new Error('Unexpected backup byteLength: ' + bytes.byteLength + ' vs content-length ' + contentLength);
	}
	const header = new TextDecoder().decode(bytes.subarray(0, 15));
	if (header !== 'SQLite format 3') {
		throw new Error('Invalid SQLite header: ' + header);
	}
	const actualSha = createHash('sha256').update(bytes).digest('hex');
	if (actualSha !== expectedSha) {
		throw new Error('SHA-256 mismatch: expected ' + expectedSha + ', got ' + actualSha);
	}
} finally {
	app.shutdown();
	db.checkpointAndClose();
}
`;
		Deno.writeTextFileSync(runnerPath, runnerSrc);

		// Match docker-entrypoint.sh permissions: read cwd + tmpDataDir, write ONLY tmpDataDir (NO /tmp write!)
		const cmd = new Deno.Command(Deno.execPath(), {
			cwd,
			args: [
				'run',
				'--unstable-worker-options',
				`--config=${cwd}/deno.json`,
				`--allow-read=${cwd},${tmpDataDir}`,
				`--allow-write=${tmpDataDir}`,
				runnerPath,
			],
			stdout: 'piped',
			stderr: 'piped',
		});
		const out = await cmd.output();
		const stdout = new TextDecoder().decode(out.stdout);
		const stderr = new TextDecoder().decode(out.stderr);
		assertEquals(
			out.success,
			true,
			`Restricted backup subprocess failed (code ${out.code}):\nstdout: ${stdout}\nstderr: ${stderr}`,
		);

		// Verify zero leftover tiddlypwa-admin-backup-* temp files remain in tmpDataDir
		const leftovers: string[] = [];
		for (const entry of Deno.readDirSync(tmpDataDir)) {
			if (entry.name.startsWith('tiddlypwa-admin-backup-')) {
				leftovers.push(entry.name);
			}
		}
		assertEquals(leftovers, []);
	} finally {
		Deno.removeSync(tmpDataDir, { recursive: true });
	}
});
