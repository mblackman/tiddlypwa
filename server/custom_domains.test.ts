import { assert, assertEquals, assertExists, assertThrows } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { encodeBase64Url } from '@std/encoding/base64url';
import { TiddlyPWASyncApp } from './app.ts';
import { ADMIN_OPS } from './routes/admin.ts';
import { SQLiteDatastore } from './sqlite.ts';
import { buildTestDeviceHeaders, postSignedRpc, registerTestDevice } from './test_device_helper.ts';
import { buildProxySnippets, endpointUrl, wikiLaunchUrl, wikiOriginForCustomDomain } from '../src/admin/pure.ts';

const TEST_ADMIN_SALT = 'dGlkZGx5cHdhLWUyZS1hZG1pbi1zYWx0LTAxMjM0NTY';
const TEST_ADMIN_HASH = '3Baw0uplpPBQDIFmBYTVbsuVYuboLKVUlnf0wP-63PQ';
const TEST_ADMIN_TOKEN = 'tiddlypwa-e2e-admin-password';

async function makeApp(
	options?: ConstructorParameters<typeof TiddlyPWASyncApp>[5],
	basepath = '',
) {
	const db = new SQLiteDatastore();
	const app = new TiddlyPWASyncApp(
		db,
		TEST_ADMIN_SALT,
		TEST_ADMIN_HASH,
		basepath,
		'mailto:test@example.com',
		options,
	);
	await app.loadDefaultApp('server/default_app');
	return { db, app };
}

async function adminRpc(
	app: TiddlyPWASyncApp,
	op: string,
	payload: Record<string, unknown> = {},
	opts: { url?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
	const url = opts.url || 'http://admin.example.com/api/admin/rpc';
	return await app.handle(
		new Request(url, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				...(opts.headers || {}),
			},
			body: JSON.stringify({
				tiddlypwa: 1,
				op,
				atoken: TEST_ADMIN_TOKEN,
				...payload,
			}),
		}),
	);
}

Deno.test('SQLite v14->v15 migration adds custom_domain unique index and clearWikiAuth preserves custom_domain', () => {
	const db = new SQLiteDatastore();
	try {
		assertEquals(db.query<[number]>('PRAGMA user_version')[0][0], 15);
		const tok1 = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const tok2 = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		db.createWiki(tok1, 'Notes', 'notes.example.com');
		db.createWiki(tok2, 'Work', null);

		const found = db.getWikiByDomain('NOTES.EXAMPLE.COM');
		assertExists(found);
		assertEquals(found.token, tok1);
		assertEquals(found.custom_domain, 'notes.example.com');
		assertEquals(db.listCustomDomains(), ['notes.example.com']);

		// Duplicate domain fails cleanly with conflict
		assertEquals(db.updateWikiDomain(tok2, 'notes.example.com'), { ok: false, reason: 'conflict' });
		assertEquals(db.updateWikiDomain(tok2, 'work.example.com'), { ok: true });
		assertEquals(db.listCustomDomains(), ['notes.example.com', 'work.example.com']);

		// clearWikiAuth must preserve custom_domain
		db.updateWikiAuthcode(tok1, 'auth-123');
		db.clearWikiAuth(tok1);
		const afterReauth = db.getWiki(tok1);
		assertEquals(afterReauth?.custom_domain, 'notes.example.com');
		assertEquals(afterReauth?.reauth_required, 1);

		// Clearing domain allows reuse
		assertEquals(db.updateWikiDomain(tok1, null), { ok: true });
		assertEquals(db.getWikiByDomain('notes.example.com'), undefined);
		assertEquals(db.updateWikiDomain(tok2, 'notes.example.com'), { ok: true });
	} finally {
		db.close();
	}
});

Deno.test('Custom domain host routing: root scope, bootstrap halftoken, device proof htu, SSE, tenant & share isolation', async () => {
	const { db, app } = await makeApp({ trustProxy: true, trustForwardedHost: true, adminHost: 'admin.example.com' });
	try {
		// Create two wikis via Admin RPC on admin.example.com
		const r1 = await adminRpc(app, 'create', { note: 'Personal', customDomain: 'Notes.Example.COM' });
		assertEquals(r1.status, 201);
		const w1 = await r1.json();
		assertEquals(w1.customDomain, 'notes.example.com');

		const r2 = await adminRpc(app, 'create', { note: 'Work', customDomain: 'work.example.com' });
		assertEquals(r2.status, 201);
		const w2 = await r2.json();

		// Duplicate custom domain on create returns 409 EDOMAINCONFLICT
		const dup = await adminRpc(app, 'create', { note: 'Dup', customDomain: 'notes.example.com' });
		assertEquals(dup.status, 409);
		assertEquals((await dup.json()).error, 'EDOMAINCONFLICT');

		// Invalid custom domain returns 400 EINVALIDDOMAIN
		const invalid = await adminRpc(app, 'create', { note: 'Bad', customDomain: '127.0.0.1' });
		assertEquals(invalid.status, 400);
		assertEquals((await invalid.json()).error, 'EINVALIDDOMAIN');

		// Colliding with ADMIN_HOST returns 409 EADMINHOSTCONFLICT
		const adminCollision = await adminRpc(app, 'admin_update_domain', {
			token: w1.token,
			customDomain: 'admin.example.com',
		});
		assertEquals(adminCollision.status, 409);
		assertEquals((await adminCollision.json()).error, 'EADMINHOSTCONFLICT');

		// 1. Root GET / on custom domain redirects to /app.html (preserving query string)
		const rootResp = await app.handle(
			new Request('http://127.0.0.1:8000/?safe=1', {
				headers: {
					'x-forwarded-host': 'notes.example.com',
					'x-forwarded-proto': 'https',
				},
			}),
		);
		assertEquals(rootResp.status, 302);
		assertEquals(rootResp.headers.get('location'), '/app.html?safe=1');

		// 2. GET /bootstrap.json on custom domain returns root endpoint and halftoken
		const bootResp = await app.handle(
			new Request('http://127.0.0.1:8000/bootstrap.json', {
				headers: { 'x-forwarded-host': 'notes.example.com', 'x-forwarded-proto': 'https' },
			}),
		);
		assertEquals(bootResp.status, 200);
		const bootData = await bootResp.json();
		assertEquals(bootData.endpoint, '/tid.dly');
		assertEquals(bootData.halftoken, w1.token.slice(0, Math.floor(w1.token.length / 2)));

		// 3. GET /app.html, /sw.js, /manifest.webmanifest served directly at root; /admin.js & /admin/app.js blocked
		const appResp = await app.handle(
			new Request('http://127.0.0.1:8000/app.html', {
				headers: { forwarded: 'host=notes.example.com;proto=https' },
			}),
		);
		assertEquals(appResp.status, 200);
		await appResp.body?.cancel();

		const swResp = await app.handle(
			new Request('http://notes.example.com/sw.js'),
		);
		assertEquals(swResp.status, 200);
		await swResp.body?.cancel();

		const manifestResp = await app.handle(
			new Request('http://notes.example.com/manifest.webmanifest'),
		);
		assertEquals(manifestResp.status, 200);
		await manifestResp.body?.cancel();

		assertEquals((await app.handle(new Request('http://notes.example.com/admin.js'))).status, 404);
		assertEquals((await app.handle(new Request('http://notes.example.com/admin/app.js'))).status, 404);
		assertEquals(
			(await app.handle(new Request(`http://notes.example.com/${bootData.halftoken}/app.html`))).status,
			404,
		);
		assertEquals(
			(await app.handle(new Request(`http://admin.example.com/${bootData.halftoken}/admin.js`))).status,
			404,
		);

		// 4. Fallback /:halftoken/app.html still works on admin/base host
		const fallbackResp = await app.handle(
			new Request(`http://admin.example.com/${bootData.halftoken}/app.html`),
		);
		assertEquals(fallbackResp.status, 200);
		await fallbackResp.body?.cancel();

		// 5. Admin RPCs are blocked with 404 on custom notebook domains AND unmapped hosts when ADMIN_HOST is set
		const adminOnNotebook = await adminRpc(app, 'list', {}, { url: 'http://notes.example.com/tid.dly' });
		assertEquals(adminOnNotebook.status, 404);
		const dedicatedAdminOnNotebook = await adminRpc(
			app,
			'list',
			{},
			{ url: 'http://notes.example.com/api/admin/rpc' },
		);
		assertEquals(dedicatedAdminOnNotebook.status, 404);
		const passkeyOnNotebook = await adminRpc(
			app,
			'admin_passkey_status',
			{},
			{ url: 'http://notes.example.com/api/admin/rpc' },
		);
		assertEquals(passkeyOnNotebook.status, 404);
		const adminOnOtherHost = await app.handle(new Request('http://other.example.com/'));
		assertEquals(adminOnOtherHost.status, 404);
		const adminOnAdminHost = await app.handle(new Request('http://admin.example.com/'));
		assertEquals(adminOnAdminHost.status, 200);
		await adminOnAdminHost.body?.cancel();

		// 6. /healthz works on ALL hosts (admin, notebook custom domain, and unmapped host)
		for (
			const hostUrl of [
				'http://admin.example.com/healthz',
				'http://notes.example.com/healthz',
				'http://other.example.com/healthz',
			]
		) {
			const hz = await app.handle(new Request(hostUrl));
			assertEquals(hz.status, 200);
			assertEquals((await hz.json()).ok, true);
		}

		// 7. Device registration, signed POST /tid.dly, SSE /api/events, and tenant isolation on custom domain
		const dev1 = await registerTestDevice(app, w1.token, 'auth-w1', undefined, {
			url: 'http://notes.example.com/tid.dly',
		});
		const dev2 = await registerTestDevice(app, w2.token, 'auth-w2', undefined, {
			url: 'http://work.example.com/tid.dly',
		});

		// Signed sync_pull for w1 on notes.example.com succeeds (htu = '/tid.dly')
		const pull1 = await postSignedRpc(app, dev1, {
			op: 'sync_pull',
			token: w1.token,
			authcode: 'auth-w1',
			sinceSeq: 0,
		}, { url: 'http://notes.example.com/tid.dly' });
		assertEquals(pull1.status, 200);

		// Tenant isolation: using w2's token on notes.example.com is rejected with 401 EAUTH
		const crossWikiRpc = await postSignedRpc(app, dev2, {
			op: 'sync_pull',
			token: w2.token,
			authcode: 'auth-w2',
			sinceSeq: 0,
		}, { url: 'http://notes.example.com/tid.dly' });
		assertEquals(crossWikiRpc.status, 401);
		assertEquals((await crossWikiRpc.json()).error, 'EAUTH');

		// Tenant isolation on pairing halftoken ops
		const w2Half = w2.token.slice(0, Math.floor(w2.token.length / 2));
		const crossPair = await app.handle(
			new Request('http://notes.example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'pairing_request_create', halftoken: w2Half }),
			}),
		);
		assertEquals(crossPair.status, 404);

		// Tenant isolation on SSE /api/events
		const sseHeadersW1 = await buildTestDeviceHeaders(dev1, {
			method: 'GET',
			pathname: '/api/events',
			op: 'sse',
		});
		const sseOk = await app.handle(
			new Request('http://notes.example.com/api/events', {
				headers: {
					'x-tiddlypwa-token': w1.token,
					'x-tiddlypwa-authcode': 'auth-w1',
					...sseHeadersW1.headers,
				},
			}),
		);
		assertEquals(sseOk.status, 200);
		await sseOk.body?.cancel();

		const sseHeadersW2 = await buildTestDeviceHeaders(dev2, {
			method: 'GET',
			pathname: '/api/events',
			op: 'sse',
		});
		const sseCross = await app.handle(
			new Request('http://notes.example.com/api/events', {
				headers: {
					'x-tiddlypwa-token': w2.token,
					'x-tiddlypwa-authcode': 'auth-w2',
					...sseHeadersW2.headers,
				},
			}),
		);
		assertEquals(sseCross.status, 401);

		// 8. Share tenant isolation: creating 1-view share on w1 works on notes.example.com,
		// returns 404 on work.example.com WITHOUT burning the 1 view!
		const shareId = 'share_custom_domain_test_1';
		const createShare = await postSignedRpc(app, dev1, {
			op: 'share_create',
			token: w1.token,
			authcode: 'auth-w1',
			shareId,
			iv: encodeBase64(new Uint8Array(12).fill(1)),
			ct: encodeBase64(new Uint8Array(32).fill(2)),
			maxViews: 1,
		}, { url: 'http://notes.example.com/tid.dly' });
		assertEquals(createShare.status, 201);

		// Cross-wiki viewer & API requests return 404 and MUST NOT burn the view
		assertEquals((await app.handle(new Request(`http://work.example.com/s/${shareId}`))).status, 404);
		assertEquals(
			(await app.handle(new Request(`http://work.example.com/api/shares/${shareId}`, { method: 'POST' }))).status,
			404,
		);

		// Correct notebook domain still gets the 1 view intact
		const viewerOk = await app.handle(new Request(`http://notes.example.com/s/${shareId}`));
		assertEquals(viewerOk.status, 200);
		await viewerOk.body?.cancel();

		const apiOk = await app.handle(new Request(`http://notes.example.com/api/shares/${shareId}`, { method: 'POST' }));
		assertEquals(apiOk.status, 200);
		const sharePayload = await apiOk.json();
		assertEquals(sharePayload.shareId, shareId);
		assertEquals(sharePayload.remainingViews, 0);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Scoped BASE_PATH + X-Forwarded-Prefix: subpath admin coexists cleanly with root custom notebook domain', async () => {
	const { db, app } = await makeApp({
		trustProxy: true,
		trustForwardedPrefix: true,
		adminHost: 'home.example.com',
	}, '/tiddlypwa');
	try {
		const created = await adminRpc(
			app,
			'create',
			{ note: 'RootDomain', customDomain: 'notes.example.com' },
			{ url: 'http://home.example.com/tiddlypwa/api/admin/rpc' },
		);
		assertEquals(created.status, 201);
		const { token } = await created.json();

		// Admin host requires /tiddlypwa
		assertEquals((await app.handle(new Request('http://home.example.com/'))).status, 404);
		const adminPage = await app.handle(new Request('http://home.example.com/tiddlypwa/'));
		assertEquals(adminPage.status, 200);
		const adminHtml = await adminPage.text();
		assert(adminHtml.includes('data-basepath="/tiddlypwa"'));

		// Proxy-stripped BASE_PATH with X-Forwarded-Prefix: /tiddlypwa also works
		const strippedAdmin = await app.handle(
			new Request('http://home.example.com/', {
				headers: { 'x-forwarded-prefix': '/tiddlypwa' },
			}),
		);
		assertEquals(strippedAdmin.status, 200);
		await strippedAdmin.body?.cancel();

		// Custom notebook domain ignores global /tiddlypwa BASE_PATH and serves at root /
		const bootRoot = await app.handle(new Request('http://notes.example.com/bootstrap.json'));
		assertEquals(bootRoot.status, 200);
		assertEquals((await bootRoot.json()).endpoint, '/tid.dly');

		// Custom domain with proxy-stripped X-Forwarded-Prefix: /sub computes /sub/app.html redirect and /sub/tid.dly endpoint + htu
		const subRedirect = await app.handle(
			new Request('http://notes.example.com/', {
				headers: { 'x-forwarded-prefix': '/sub' },
			}),
		);
		assertEquals(subRedirect.status, 302);
		assertEquals(subRedirect.headers.get('location'), '/sub/app.html');

		const subBoot = await app.handle(
			new Request('http://notes.example.com/bootstrap.json', {
				headers: { 'x-forwarded-prefix': '/sub' },
			}),
		);
		assertEquals(subBoot.status, 200);
		assertEquals((await subBoot.json()).endpoint, '/sub/tid.dly');

		// Signed RPC under proxy-stripped X-Forwarded-Prefix: /sub matches htu = '/sub/tid.dly'
		const dev = await registerTestDevice(app, token, 'auth-sub', undefined, {
			url: 'http://notes.example.com/tid.dly',
		});
		const subRpcPayload = JSON.stringify({
			tiddlypwa: 1,
			op: 'sync_pull',
			token,
			authcode: 'auth-sub',
			sinceSeq: 0,
		});
		const subHeaders = await buildTestDeviceHeaders(dev, {
			method: 'POST',
			pathname: '/sub/tid.dly',
			op: 'sync_pull',
			bodyStr: subRpcPayload,
		});
		const signedSub = await app.handle(
			new Request('http://notes.example.com/tid.dly', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-forwarded-prefix': '/sub',
					...subHeaders.headers,
				},
				body: subRpcPayload,
			}),
		);
		assertEquals(signedSub.status, 200);

		// Security: client-supplied X-Forwarded-Prefix MUST NOT strip path prefixes to bypass reverse-proxy ACLs
		const aclBypassAttempt = await app.handle(
			new Request('http://home.example.com/bypass/admin/app.js', {
				headers: { 'x-forwarded-prefix': '/bypass' },
			}),
		);
		assertEquals(aclBypassAttempt.status, 404);

		// Diagnostics: BASE_PATH without X-Forwarded-Prefix reports source = 'base-path'
		const statusRes = await adminRpc(app, 'admin_server_status', {}, {
			url: 'http://home.example.com/tiddlypwa/api/admin/rpc',
		});
		assertEquals(statusRes.status, 200);
		const statusJson = await statusRes.json();
		assertEquals(statusJson.proxyDiagnostics.effectiveBasepath, '/tiddlypwa');
		assertEquals(statusJson.proxyDiagnostics.sources.prefix, 'base-path');
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Multi-origin CORS_ORIGIN allowlist, custom domain auto-allow, share RPC CORS, and closed-DB /healthz', async () => {
	const { db, app } = await makeApp({
		corsOrigin: 'https://admin.example.com, https://extra.example.com/',
	});
	try {
		const created = await adminRpc(app, 'create', { note: 'Notes', customDomain: 'notes.example.com' });
		const { token } = await created.json();
		const dev = await registerTestDevice(app, token, 'auth-cors', undefined, {
			url: 'http://notes.example.com/tid.dly',
		});

		// Explicit allowlist origin echoed with Vary: Origin
		const rAllow = await app.handle(
			new Request('http://admin.example.com/healthz', { headers: { origin: 'https://extra.example.com' } }),
		);
		assertEquals(rAllow.headers.get('access-control-allow-origin'), 'https://extra.example.com');
		assertEquals(rAllow.headers.get('vary'), 'Origin');

		// Registered custom domain auto-allowed over HTTPS (and rejected over non-localhost HTTP)
		const rCustomHttps = await app.handle(
			new Request('http://notes.example.com/bootstrap.json', {
				headers: { origin: 'https://notes.example.com' },
			}),
		);
		assertEquals(rCustomHttps.headers.get('access-control-allow-origin'), 'https://notes.example.com');
		assertEquals(rCustomHttps.headers.get('vary'), 'Origin');

		const rCustomHttp = await app.handle(
			new Request('http://notes.example.com/bootstrap.json', {
				headers: { origin: 'http://notes.example.com' },
			}),
		);
		assertEquals(rCustomHttp.headers.get('access-control-allow-origin'), null);
		assertEquals(rCustomHttp.headers.get('vary'), 'Origin');

		// Unlisted and non-canonical origins omitted
		for (
			const badOrigin of [
				'https://evil.example.com',
				'https://notes.example.com/',
				'https://notes.example.com:443',
			]
		) {
			const rBad = await app.handle(
				new Request('http://notes.example.com/bootstrap.json', {
					headers: { origin: badOrigin },
				}),
			);
			assertEquals(rBad.headers.get('access-control-allow-origin'), null, `Expected reject for ${badOrigin}`);
		}

		// Invalid adminHost fails closed in constructor
		assertThrows(
			() =>
				new TiddlyPWASyncApp(db, TEST_ADMIN_SALT, TEST_ADMIN_HASH, '', 'mailto:test@example.com', {
					adminHost: '127.0.0.1',
				}),
			Error,
			'Invalid adminHost',
		);

		// share_create RPC receives per-request CORS header
		const rShareRpc = await postSignedRpc(app, dev, {
			op: 'share_create',
			token,
			authcode: 'auth-cors',
			shareId: 'share_cors_test_1234',
			iv: encodeBase64(new Uint8Array(12).fill(3)),
			ct: encodeBase64(new Uint8Array(16).fill(4)),
		}, {
			url: 'http://notes.example.com/tid.dly',
			extraHeaders: { origin: 'https://notes.example.com' },
		});
		assertEquals(rShareRpc.status, 201);
		assertEquals(rShareRpc.headers.get('access-control-allow-origin'), 'https://notes.example.com');

		// Closed DB still returns 503 { ok: false } on /healthz (no 500 crash from domain lookup or CORS)
		db.close();
		const closedHz = await app.handle(
			new Request('http://notes.example.com/healthz', {
				headers: { origin: 'https://notes.example.com' },
			}),
		);
		assertEquals(closedHz.status, 503);
		assertEquals((await closedHz.json()).ok, false);
	} finally {
		app.shutdown();
	}
});

Deno.test('Share rate limiter anti-spoofing uses rightmost trusted hop and admin_server_status emits proxyDiagnostics', async () => {
	const { db, app } = await makeApp({
		trustProxy: true,
		trustProxyHops: 2,
		trustForwardedHost: true,
		allowUnrestrictedAdminProxy: true,
	});
	try {
		const created = await adminRpc(app, 'create', { note: 'DiagWiki', customDomain: 'notes.example.com' });
		assertEquals(created.status, 201);

		// admin_server_status reports proxyDiagnostics + warning about missing ADMIN_HOST
		const statusResp = await adminRpc(
			app,
			'admin_server_status',
			{},
			{
				url: 'http://127.0.0.1:8000/api/admin/rpc',
				headers: {
					'x-forwarded-host': 'outer.example.com, admin.example.com',
					'x-forwarded-proto': 'https, https',
					'x-forwarded-for': '198.51.100.1, 203.0.113.9, 10.0.0.5',
				},
			},
		);
		assertEquals(statusResp.status, 200);
		const status = await statusResp.json();
		assertEquals(status.trustProxy, true);
		assertEquals(status.trustProxyHops, 2);
		assertEquals(status.customDomainCount, 1);
		assertEquals(status.proxyDiagnostics.effectiveHost, 'outer.example.com');
		assertEquals(status.proxyDiagnostics.effectiveProto, 'https');
		assertEquals(status.proxyDiagnostics.effectiveClientIp, '203.0.113.9');
		assertEquals(status.proxyDiagnostics.sources.clientIp, 'x-forwarded-for');
		assert(
			status.proxyDiagnostics.warnings.some((w: string) => w.includes('ADMIN_HOST')),
			'expected warning recommending ADMIN_HOST when custom domains are configured',
		);

		// Share rate limiter anti-spoofing: attacker rotating leftmost XFF entry with same trusted 2nd-from-right IP
		// still hits 429 ERATELIMIT on request 61
		let hit429 = false;
		for (let i = 0; i < 65; i++) {
			const res = await app.handle(
				new Request('http://127.0.0.1:8000/api/shares/nonexistent_share_1234', {
					method: 'POST',
					headers: {
						'x-forwarded-for': `192.0.2.${i}, 203.0.113.77, 10.0.0.1`,
					},
				}),
			);
			if (res.status === 429) {
				hit429 = true;
				break;
			}
		}
		assertEquals(hit429, true, 'Share rate limiter must ignore spoofed leftmost XFF entries');
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Admin pure helpers: wikiOriginForCustomDomain, wikiLaunchUrl, endpointUrl, and buildProxySnippets', () => {
	assertEquals(wikiOriginForCustomDomain('notes.example.com', 'http://localhost:8000'), 'https://notes.example.com');
	assertEquals(wikiOriginForCustomDomain('notes.localhost', 'http://localhost:8000'), 'http://notes.localhost:8000');
	assertEquals(
		wikiOriginForCustomDomain('notes.localhost:9000', 'http://localhost:8000'),
		'http://notes.localhost:9000',
	);
	assertEquals(wikiOriginForCustomDomain('notes.localhost', 'https://localhost:8443'), 'https://notes.localhost:8443');

	const tok = 'a'.repeat(43);
	assertEquals(
		wikiLaunchUrl('https://admin.example.com', '/tiddlypwa', tok, {
			customDomain: 'notes.example.com',
			safe: true,
			ticket: 't1',
		}),
		`https://notes.example.com/app.html?safe=1#token=${tok}&ticket=t1`,
	);
	assertEquals(
		endpointUrl('https://admin.example.com', '/tiddlypwa', 'notes.example.com'),
		'https://notes.example.com/tid.dly',
	);
	assertEquals(
		endpointUrl('http://localhost:8000', '', 'notes.localhost'),
		'http://notes.localhost:8000/tid.dly',
	);

	const snippets = buildProxySnippets('notes.example.com:8443');
	assert(
		snippets.caddy.includes('notes.example.com:8443 {') &&
			snippets.caddy.includes('flush_interval -1') &&
			snippets.caddy.includes('header_up -X-Forwarded-Prefix'),
	);
	assert(
		snippets.nginx.includes('listen 8443 ssl http2;') &&
			snippets.nginx.includes('server_name notes.example.com;') &&
			!snippets.nginx.includes('server_name notes.example.com:8443;') &&
			snippets.nginx.includes('client_max_body_size 72m;') &&
			snippets.nginx.includes('proxy_set_header X-Forwarded-Prefix "";') &&
			snippets.nginx.includes('proxy_set_header Forwarded "";'),
	);
	assert(
		snippets.traefik.includes('Host(`notes.example.com`)') &&
			!snippets.traefik.includes('Host(`notes.example.com:8443`)') &&
			snippets.traefik.includes('flushInterval: "-1"'),
	);
});

Deno.test('Admin isolation: all 31 ADMIN_OPS and admin routes return 404 across custom domains, spoofed headers, invalid hosts, dot-segments, fail-closed proxy, and disableAdmin vs adminListener', async () => {
	assertEquals(ADMIN_OPS.size, 31, 'expected 31 ADMIN_OPS to be covered');

	const loopbackInfo: Deno.ServeHandlerInfo = {
		remoteAddr: { transport: 'tcp', hostname: '127.0.0.1', port: 44321 },
		completed: Promise.resolve(),
	};

	const assertAllAdminBlocked = async (
		app: TiddlyPWASyncApp,
		opts: {
			label: string;
			baseUrl: string;
			headers?: Record<string, string>;
			expectRootRedirectTo?: string;
			info?: Deno.ServeHandlerInfo;
		},
	) => {
		const hdrs = opts.headers ?? {};
		const info = opts.info ?? loopbackInfo;

		// GET / and HEAD /
		for (const method of ['GET', 'HEAD'] as const) {
			const rootRes = await app.handle(new Request(`${opts.baseUrl}/`, { method, headers: hdrs }), info);
			if (opts.expectRootRedirectTo) {
				assertEquals(rootRes.status, 302, `${opts.label}: ${method} / should redirect to notebook app`);
				assertEquals(
					rootRes.headers.get('location'),
					opts.expectRootRedirectTo,
					`${opts.label}: ${method} / redirect location`,
				);
			} else {
				assertEquals(rootRes.status, 404, `${opts.label}: ${method} / should be 404`);
			}
			await rootRes.body?.cancel();
		}

		// GET/HEAD /admin/app.js and /admin/app.css
		for (const assetPath of ['/admin/app.js', '/admin/app.css']) {
			for (const method of ['GET', 'HEAD'] as const) {
				const assetRes = await app.handle(
					new Request(`${opts.baseUrl}${assetPath}`, { method, headers: hdrs }),
					info,
				);
				assertEquals(assetRes.status, 404, `${opts.label}: ${method} ${assetPath}`);
				await assetRes.body?.cancel();
			}
		}

		// POST /api/admin/backup and POST /api/admin/templates
		const backupRes = await app.handle(
			new Request(`${opts.baseUrl}/api/admin/backup`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...hdrs },
				body: JSON.stringify({ atoken: TEST_ADMIN_TOKEN }),
			}),
			info,
		);
		assertEquals(backupRes.status, 404, `${opts.label}: POST /api/admin/backup`);

		const templatesRes = await app.handle(
			new Request(`${opts.baseUrl}/api/admin/templates`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-admin-token': TEST_ADMIN_TOKEN, ...hdrs },
				body: JSON.stringify({ atoken: TEST_ADMIN_TOKEN }),
			}),
			info,
		);
		assertEquals(templatesRes.status, 404, `${opts.label}: POST /api/admin/templates`);

		// All 31 ADMIN_OPS across POST /tid.dly, POST /anything/tid.dly, and POST /api/admin/rpc
		for (const rpcPath of ['/tid.dly', '/anything/tid.dly', '/api/admin/rpc']) {
			for (const op of ADMIN_OPS) {
				const res = await app.handle(
					new Request(`${opts.baseUrl}${rpcPath}`, {
						method: 'POST',
						headers: { 'content-type': 'application/json', ...hdrs },
						body: JSON.stringify({ tiddlypwa: 1, op, atoken: TEST_ADMIN_TOKEN }),
					}),
					info,
				);
				assertEquals(res.status, 404, `${opts.label}: POST ${rpcPath} op=${op}`);
			}
		}
	};

	// Scenarios (a)-(e): standard app with ADMIN_HOST + cloudflare proxy mode + custom wiki domain
	{
		const { db, app } = await makeApp({
			trustProxy: true,
			proxyMode: 'cloudflare',
			adminHost: 'admin.example.com',
		});
		try {
			const created = await adminRpc(app, 'create', { note: 'Isolated', customDomain: 'notes.example.com' });
			assertEquals(created.status, 201);

			// (a) Custom wiki domain
			await assertAllAdminBlocked(app, {
				label: '(a) custom domain',
				baseUrl: 'http://notes.example.com',
				expectRootRedirectTo: '/app.html',
			});

			// (b) Custom wiki domain under TRUST_PROXY=true + PROXY_MODE=cloudflare with spoofed headers
			await assertAllAdminBlocked(app, {
				label: '(b) cloudflare spoofed headers',
				baseUrl: 'http://127.0.0.1:8000',
				headers: {
					host: 'notes.example.com',
					'x-forwarded-host': 'admin.example.com',
					forwarded: 'host=admin.example.com;proto=https',
					'x-forwarded-prefix': '/secret',
					'x-forwarded-proto': 'https',
					'cf-connecting-ip': '198.51.100.20',
				},
				expectRootRedirectTo: '/app.html',
			});

			// (c) Unmapped host with ADMIN_HOST=admin.example.com set
			await assertAllAdminBlocked(app, {
				label: '(c) unmapped host',
				baseUrl: 'http://unmapped.example.com',
			});

			// (d) Trailing-dot custom domain, trailing-dot admin host, and comma-joined Host
			for (
				const badHost of [
					'notes.example.com.',
					'admin.example.com.',
					'notes.example.com,admin.example.com',
				]
			) {
				await assertAllAdminBlocked(app, {
					label: `(d) invalid host (${badHost})`,
					baseUrl: 'http://127.0.0.1:8000',
					headers: { host: badHost },
				});
			}

			// (e) Dot-segment paths (/./admin/app.js, /a/../admin/app.js, /./api/admin/rpc, plus percent-encoded)
			for (const hostBase of ['http://notes.example.com', 'http://unmapped.example.com']) {
				for (
					const dotAsset of [
						'/./admin/app.js',
						'/a/../admin/app.js',
						'/./admin/app.css',
						'/a/../admin/app.css',
						'/%2e/admin/app.js',
					]
				) {
					const rGet = await app.handle(new Request(`${hostBase}${dotAsset}`), loopbackInfo);
					assertEquals(rGet.status, 404, `(e) GET ${hostBase}${dotAsset}`);
					const rHead = await app.handle(
						new Request(`${hostBase}${dotAsset}`, { method: 'HEAD' }),
						loopbackInfo,
					);
					assertEquals(rHead.status, 404, `(e) HEAD ${hostBase}${dotAsset}`);
				}
				for (const dotRpc of ['/./api/admin/rpc', '/a/../api/admin/rpc', '/%2e/api/admin/rpc']) {
					for (const op of ADMIN_OPS) {
						const rRpc = await app.handle(
							new Request(`${hostBase}${dotRpc}`, {
								method: 'POST',
								headers: { 'content-type': 'application/json' },
								body: JSON.stringify({ tiddlypwa: 1, op, atoken: TEST_ADMIN_TOKEN }),
							}),
							loopbackInfo,
						);
						assertEquals(rRpc.status, 404, `(e) POST ${hostBase}${dotRpc} op=${op}`);
					}
				}
			}
		} finally {
			app.shutdown();
			db.close();
		}
	}

	// (f) TRUST_PROXY=true with ADMIN_HOST unset must fail closed
	{
		const { db, app } = await makeApp({ trustProxy: true });
		try {
			await assertAllAdminBlocked(app, {
				label: '(f) trustProxy without ADMIN_HOST (admin.example.com)',
				baseUrl: 'http://admin.example.com',
			});
			await assertAllAdminBlocked(app, {
				label: '(f) trustProxy without ADMIN_HOST (localhost)',
				baseUrl: 'http://localhost:8000',
			});
		} finally {
			app.shutdown();
			db.close();
		}
	}

	// (g) disableAdmin: true (public listener) vs handle(req, info, { adminListener: true })
	{
		const { db, app } = await makeApp({
			disableAdmin: true,
			adminHost: 'admin.example.com',
		});
		try {
			// Public listener blocks all admin even on ADMIN_HOST
			await assertAllAdminBlocked(app, {
				label: '(g) public listener (disableAdmin=true)',
				baseUrl: 'http://admin.example.com',
			});

			// Dedicated admin listener allows admin routes & RPC on ADMIN_HOST
			const adminHome = await app.handle(
				new Request('http://admin.example.com/'),
				loopbackInfo,
				{ adminListener: true },
			);
			assertEquals(adminHome.status, 200);
			await adminHome.body?.cancel();

			const adminHead = await app.handle(
				new Request('http://admin.example.com/', { method: 'HEAD' }),
				loopbackInfo,
				{ adminListener: true },
			);
			assertEquals(adminHead.status, 200);

			const adminJs = await app.handle(
				new Request('http://admin.example.com/admin/app.js'),
				loopbackInfo,
				{ adminListener: true },
			);
			assertEquals(adminJs.status, 200);
			await adminJs.body?.cancel();

			const adminCss = await app.handle(
				new Request('http://admin.example.com/admin/app.css'),
				loopbackInfo,
				{ adminListener: true },
			);
			assertEquals(adminCss.status, 200);
			await adminCss.body?.cancel();

			const adminList = await app.handle(
				new Request('http://admin.example.com/api/admin/rpc', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: TEST_ADMIN_TOKEN }),
				}),
				loopbackInfo,
				{ adminListener: true },
			);
			assertEquals(adminList.status, 200);
			assertEquals(Array.isArray((await adminList.json()).wikis), true);

			// Even on the dedicated admin listener, /tid.dly still rejects ADMIN_OPS with 404
			const adminViaTidDly = await app.handle(
				new Request('http://admin.example.com/tid.dly', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: TEST_ADMIN_TOKEN }),
				}),
				loopbackInfo,
				{ adminListener: true },
			);
			assertEquals(adminViaTidDly.status, 404);
		} finally {
			app.shutdown();
			db.close();
		}
	}
});

Deno.test('STRICT_HOST_ROUTING=true returns 404 on unmapped hosts for bootstrap, SSE, shares, and tid.dly while /healthz returns 200', async () => {
	const { db, app } = await makeApp({
		strictHostRouting: true,
		adminHost: 'admin.example.com',
	});
	try {
		const created = await adminRpc(app, 'create', { note: 'StrictWiki', customDomain: 'notes.example.com' });
		assertEquals(created.status, 201);
		const { token } = await created.json();
		const halftoken = token.slice(0, Math.floor(token.length / 2));

		const dev = await registerTestDevice(app, token, 'auth-strict', undefined, {
			url: 'http://notes.example.com/tid.dly',
		});

		const shareId = 'share_strict_host_test_1';
		const createShare = await postSignedRpc(app, dev, {
			op: 'share_create',
			token,
			authcode: 'auth-strict',
			shareId,
			iv: encodeBase64(new Uint8Array(12).fill(5)),
			ct: encodeBase64(new Uint8Array(16).fill(6)),
		}, { url: 'http://notes.example.com/tid.dly' });
		assertEquals(createShare.status, 201);

		// Unmapped host returns 404 for /:halftoken/bootstrap.json
		assertEquals(
			(await app.handle(new Request(`http://unmapped.example.com/${halftoken}/bootstrap.json`))).status,
			404,
		);

		// Unmapped host returns 404 for /api/events (even with valid wiki + device proof headers)
		const sseHeaders = await buildTestDeviceHeaders(dev, {
			method: 'GET',
			pathname: '/api/events',
			op: 'sse',
		});
		assertEquals(
			(await app.handle(
				new Request('http://unmapped.example.com/api/events', {
					headers: {
						'x-tiddlypwa-token': token,
						'x-tiddlypwa-authcode': 'auth-strict',
						...sseHeaders.headers,
					},
				}),
			)).status,
			404,
		);

		// Unmapped host returns 404 for /s/:shareId and /api/shares/:shareId
		assertEquals((await app.handle(new Request(`http://unmapped.example.com/s/${shareId}`))).status, 404);
		assertEquals(
			(await app.handle(new Request(`http://unmapped.example.com/api/shares/${shareId}`, { method: 'POST' }))).status,
			404,
		);

		// Unmapped host returns 404 for /tid.dly and /:halftoken/tid.dly
		const unmappedRpc = await postSignedRpc(app, dev, {
			op: 'sync_pull',
			token,
			authcode: 'auth-strict',
			sinceSeq: 0,
		}, { url: 'http://unmapped.example.com/tid.dly' });
		assertEquals(unmappedRpc.status, 404);

		const unmappedHalfRpc = await postSignedRpc(app, dev, {
			op: 'sync_pull',
			token,
			authcode: 'auth-strict',
			sinceSeq: 0,
		}, { url: `http://unmapped.example.com/${halftoken}/tid.dly` });
		assertEquals(unmappedHalfRpc.status, 404);

		// /healthz STILL returns 200 on unmapped host
		const hzGet = await app.handle(new Request('http://unmapped.example.com/healthz'));
		assertEquals(hzGet.status, 200);
		assertEquals((await hzGet.json()).ok, true);
		const hzHead = await app.handle(new Request('http://unmapped.example.com/healthz', { method: 'HEAD' }));
		assertEquals(hzHead.status, 200);

		// Mapped custom domain and ADMIN_HOST still work
		const mappedBoot = await app.handle(new Request('http://notes.example.com/bootstrap.json'));
		assertEquals(mappedBoot.status, 200);
		const adminBoot = await app.handle(new Request(`http://admin.example.com/${halftoken}/bootstrap.json`));
		assertEquals(adminBoot.status, 200);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('POST /:halftoken/tid.dly rejects all ADMIN_OPS even on ADMIN_HOST and rejects mismatched halftoken vs payload', async () => {
	const { db, app } = await makeApp({ adminHost: 'admin.example.com' });
	try {
		const r1 = await adminRpc(app, 'create', { note: 'Wiki1' });
		assertEquals(r1.status, 201);
		const w1 = await r1.json();
		const w1Half = w1.token.slice(0, Math.floor(w1.token.length / 2));

		const r2 = await adminRpc(app, 'create', { note: 'Wiki2' });
		assertEquals(r2.status, 201);
		const w2 = await r2.json();
		const w2Half = w2.token.slice(0, Math.floor(w2.token.length / 2));

		const dev1 = await registerTestDevice(app, w1.token, 'auth-w1', undefined, {
			url: 'http://admin.example.com/tid.dly',
		});
		const dev2 = await registerTestDevice(app, w2.token, 'auth-w2', undefined, {
			url: 'http://admin.example.com/tid.dly',
		});

		// Rejects ALL 31 ADMIN_OPS with 404 even on ADMIN_HOST
		for (const op of ADMIN_OPS) {
			const res = await app.handle(
				new Request(`http://admin.example.com/${w1Half}/tid.dly`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op, atoken: TEST_ADMIN_TOKEN }),
				}),
			);
			assertEquals(res.status, 404, `POST /:halftoken/tid.dly must reject ADMIN_OP=${op} with 404`);
		}

		// Mismatched :halftoken vs payload token returns 401 EAUTH
		const mismatchToken = await postSignedRpc(app, dev2, {
			op: 'sync_pull',
			token: w2.token,
			authcode: 'auth-w2',
			sinceSeq: 0,
		}, { url: `http://admin.example.com/${w1Half}/tid.dly` });
		assertEquals(mismatchToken.status, 401);
		assertEquals((await mismatchToken.json()).error, 'EAUTH');

		// Missing payload token on /:halftoken/tid.dly returns 400 EPROTO
		const missingToken = await app.handle(
			new Request(`http://admin.example.com/${w1Half}/tid.dly`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tiddlypwa: 1, op: 'sync_pull', sinceSeq: 0 }),
			}),
		);
		assertEquals(missingToken.status, 400);
		assertEquals((await missingToken.json()).error, 'EPROTO');

		// Extended (22-char) or full (43-char) path segment vs payload token returns 401 EAUTH
		for (const badSegment of [w1.token.slice(0, 22), w1.token]) {
			const extendedSeg = await postSignedRpc(app, dev1, {
				op: 'sync_pull',
				token: w1.token,
				authcode: 'auth-w1',
				sinceSeq: 0,
			}, { url: `http://admin.example.com/${badSegment}/tid.dly` });
			assertEquals(extendedSeg.status, 401, `expected 401 for non-exact halftoken path length ${badSegment.length}`);
			assertEquals((await extendedSeg.json()).error, 'EAUTH');
		}

		// Mismatched :halftoken vs payload halftoken on pairing ops returns 404 EEXIST
		for (const pairingOp of ['pairing_request_create', 'pairing_claim', 'pairing_complete']) {
			const mismatchPairing = await app.handle(
				new Request(`http://admin.example.com/${w1Half}/tid.dly`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op: pairingOp, halftoken: w2Half }),
				}),
			);
			assertEquals(mismatchPairing.status, 404, `expected 404 for mismatched ${pairingOp}`);
			assertEquals((await mismatchPairing.json()).error, 'EEXIST');
		}

		// Control: matching :halftoken and payload token succeeds
		const matchingPull = await postSignedRpc(app, dev1, {
			op: 'sync_pull',
			token: w1.token,
			authcode: 'auth-w1',
			sinceSeq: 0,
		}, { url: `http://admin.example.com/${w1Half}/tid.dly` });
		assertEquals(matchingPull.status, 200);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Anti-prefix-extension halftoken invariants (B2) and custom-domain pairing IP rate limiting', async () => {
	const { db, app } = await makeApp({ adminHost: 'admin.example.com' });
	try {
		const created = await adminRpc(app, 'create', { note: 'HalfTokenWiki', customDomain: 'notes.example.com' });
		assertEquals(created.status, 201);
		const { token } = await created.json();

		const half21 = token.slice(0, Math.floor(token.length / 2));
		const prefix22 = token.slice(0, 22);
		const full43 = token;
		assertEquals(half21.length, 21);
		assertEquals(prefix22.length, 22);
		assertEquals(full43.length, 43);

		// Base domain control: exact 21-char halftoken works
		const baseBootOk = await app.handle(new Request(`http://admin.example.com/${half21}/bootstrap.json`));
		assertEquals(baseBootOk.status, 200);
		const baseScopeOk = await app.handle(new Request(`http://admin.example.com/${half21}/`));
		assertEquals(baseScopeOk.status, 302);

		// Both base domain and custom domain reject 22-char and 43-char halftokens on bootstrap, scope, and pairing RPCs
		for (const origin of ['http://admin.example.com', 'http://notes.example.com']) {
			for (const extended of [prefix22, full43]) {
				const bootRes = await app.handle(new Request(`${origin}/${extended}/bootstrap.json`));
				assertEquals(bootRes.status, 404, `GET ${origin}/<len=${extended.length}>/bootstrap.json must be 404`);

				const scopeRes = await app.handle(new Request(`${origin}/${extended}/`));
				assertEquals(scopeRes.status, 404, `GET ${origin}/<len=${extended.length}>/ must be 404`);

				for (const pairingOp of ['pairing_request_create', 'pairing_claim', 'pairing_complete']) {
					const rpcRes = await app.handle(
						new Request(`${origin}/tid.dly`, {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({ tiddlypwa: 1, op: pairingOp, halftoken: extended }),
						}),
					);
					assertEquals(
						rpcRes.status,
						404,
						`POST ${origin}/tid.dly op=${pairingOp} halftoken len=${extended.length} must be 404`,
					);
					assertEquals((await rpcRes.json()).error, 'EEXIST');
				}
			}

			// Control: exact 21-char halftoken passes halftoken lookup (returns 400 EPROTO for missing device fields, not 404)
			const exactControl = await app.handle(
				new Request(`${origin}/tid.dly`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'pairing_request_create', halftoken: half21 }),
				}),
			);
			assertEquals(exactControl.status, 400, `exact 21-char halftoken on ${origin} should pass lookup`);
			assertEquals((await exactControl.json()).error, 'EPROTO');
		}

		// Pairing IP rate limit increments on invalid halftoken guesses on custom domains (hits 429 ERATELIMIT after 25 misses)
		const attackerInfo: Deno.ServeHandlerInfo = {
			remoteAddr: { transport: 'tcp', hostname: '198.51.100.77', port: 51234 },
			completed: Promise.resolve(),
		};
		for (let i = 0; i < 25; i++) {
			const res = await app.handle(
				new Request('http://notes.example.com/tid.dly', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						tiddlypwa: 1,
						op: 'pairing_request_create',
						halftoken: prefix22,
					}),
				}),
				attackerInfo,
			);
			assertEquals(res.status, 404, `miss #${i + 1} should return 404 before rate limit triggers`);
			assertEquals((await res.json()).error, 'EEXIST');
		}

		const rateLimited = await app.handle(
			new Request('http://notes.example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'pairing_request_create',
					halftoken: prefix22,
				}),
			}),
			attackerInfo,
		);
		assertEquals(rateLimited.status, 429);
		assertEquals((await rateLimited.json()).error, 'ERATELIMIT');
		assertExists(rateLimited.headers.get('retry-after'));

		// A separate IP is unaffected by the attacker's rate limit bucket
		const otherInfo: Deno.ServeHandlerInfo = {
			remoteAddr: { transport: 'tcp', hostname: '198.51.100.78', port: 51235 },
			completed: Promise.resolve(),
		};
		const otherRes = await app.handle(
			new Request('http://notes.example.com/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'pairing_request_create',
					halftoken: prefix22,
				}),
			}),
			otherInfo,
		);
		assertEquals(otherRes.status, 404);
	} finally {
		app.shutdown();
		db.close();
	}
});
