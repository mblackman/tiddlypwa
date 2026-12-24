import { assert, assertEquals, assertExists, assertThrows } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { encodeBase64Url } from '@std/encoding/base64url';
import { TiddlyPWASyncApp } from './app.ts';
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
		assertEquals((await app.handle(new Request(`http://work.example.com/api/shares/${shareId}`))).status, 404);

		// Correct notebook domain still gets the 1 view intact
		const viewerOk = await app.handle(new Request(`http://notes.example.com/s/${shareId}`));
		assertEquals(viewerOk.status, 200);
		await viewerOk.body?.cancel();

		const apiOk = await app.handle(new Request(`http://notes.example.com/api/shares/${shareId}`));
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
