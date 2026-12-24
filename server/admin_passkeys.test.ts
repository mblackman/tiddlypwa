import { createHash } from 'node:crypto';
import { assert, assertEquals } from '@std/assert';
import { decodeBase64Url, encodeBase64Url } from '@std/encoding/base64url';
import * as argon from 'argon2ian';
import { AdminSessionStore, CHALLENGE_MAX, CHALLENGE_MAX_PER_IP, resolveWebAuthnContext } from './admin_webauthn.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { renderHomePage } from './pages.ts';
import { b64urlToBuf, bufToB64url, formatBytes, isIpHost, maskToken, wikiLaunchUrl } from '../src/admin/pure.ts';
import { SQLiteDatastore } from './sqlite.ts';

const enc = new TextEncoder();

function createAdminApp(
	options?: {
		adminSessionIdleTtlMs?: number;
		adminSessionMaxLifetimeMs?: number;
		trustProxy?: boolean;
		adminHost?: string;
	},
) {
	const db = new SQLiteDatastore(':memory:');
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const adminToken = 'admin-breakglass-token-1234';
	const hash = argon.hash(enc.encode(adminToken), salt);
	const app = new TiddlyPWASyncApp(
		db,
		encodeBase64Url(salt),
		encodeBase64Url(hash),
		'',
		'mailto:test@example.com',
		options,
	);
	return { db, app, adminToken };
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const total = parts.reduce((acc, p) => acc + p.length, 0);
	const out = new Uint8Array(new ArrayBuffer(total));
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

// Minimal CBOR encoder for COSE ES256 key and WebAuthn "none" attestationObject.
function cborUint(major: number, val: number): Uint8Array {
	const m = major << 5;
	if (val < 24) return new Uint8Array([m | val]);
	if (val < 256) return new Uint8Array([m | 24, val]);
	if (val < 65536) return new Uint8Array([m | 25, (val >> 8) & 0xff, val & 0xff]);
	throw new Error('Value too large for test CBOR encoder');
}

function cborNegInt(val: number): Uint8Array {
	return cborUint(1, -1 - val);
}

function cborBytes(b: Uint8Array): Uint8Array {
	return concatBytes(cborUint(2, b.length), b);
}

function cborText(s: string): Uint8Array {
	const b = enc.encode(s);
	return concatBytes(cborUint(3, b.length), b);
}

function p1363ToDer(sig: Uint8Array): Uint8Array {
	const trim = (b: Uint8Array) => {
		let i = 0;
		while (i < b.length - 1 && b[i] === 0) i++;
		const slice = b.slice(i);
		return slice[0] & 0x80 ? concatBytes(new Uint8Array([0]), slice) : slice;
	};
	const r = trim(sig.slice(0, 32));
	const s = trim(sig.slice(32, 64));
	const body = concatBytes(new Uint8Array([0x02, r.length]), r, new Uint8Array([0x02, s.length]), s);
	return concatBytes(new Uint8Array([0x30, body.length]), body);
}

async function createSoftwareAuthenticator() {
	const keyPair = await crypto.subtle.generateKey(
		{ name: 'ECDSA', namedCurve: 'P-256' },
		true,
		['sign', 'verify'],
	);
	const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
	const x = decodeBase64Url(jwk.x!);
	const y = decodeBase64Url(jwk.y!);
	const credIdBytes = crypto.getRandomValues(new Uint8Array(32));
	const credId = encodeBase64Url(credIdBytes);
	let signCount = 0;

	// COSE_Key map (5 entries): { 1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y }
	const coseKey = concatBytes(
		cborUint(5, 5),
		cborUint(0, 1),
		cborUint(0, 2),
		cborUint(0, 3),
		cborNegInt(-7),
		cborNegInt(-1),
		cborUint(0, 1),
		cborNegInt(-2),
		cborBytes(x),
		cborNegInt(-3),
		cborBytes(y),
	);

	return {
		credId,
		async makeRegistrationResponse(
			challenge: string,
			rpID: string,
			origin: string,
			opts?: { uv?: boolean },
		) {
			const clientDataJSON = enc.encode(JSON.stringify({
				type: 'webauthn.create',
				challenge,
				origin,
				crossOrigin: false,
			}));
			const rpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(rpID)));
			const flags = new Uint8Array([opts?.uv === false ? 0x41 : 0x45]); // UP (0x01) | [UV (0x04)] | AT (0x40)
			const counter = new Uint8Array(4);
			const aaguid = new Uint8Array(16);
			const credIdLen = new Uint8Array([(credIdBytes.length >> 8) & 0xff, credIdBytes.length & 0xff]);
			const authData = concatBytes(rpIdHash, flags, counter, aaguid, credIdLen, credIdBytes, coseKey);

			// attestationObject = { "fmt": "none", "attStmt": {}, "authData": authData }
			const attestationObject = concatBytes(
				cborUint(5, 3),
				cborText('fmt'),
				cborText('none'),
				cborText('attStmt'),
				cborUint(5, 0),
				cborText('authData'),
				cborBytes(authData),
			);

			return {
				id: credId,
				rawId: credId,
				type: 'public-key' as const,
				clientExtensionResults: {},
				response: {
					clientDataJSON: encodeBase64Url(clientDataJSON),
					attestationObject: encodeBase64Url(attestationObject),
					transports: ['internal'],
				},
			};
		},
		async makeAuthenticationResponse(
			challenge: string,
			rpID: string,
			origin: string,
			opts?: { uv?: boolean; signCountOverride?: number },
		) {
			const nextCount = opts?.signCountOverride !== undefined ? opts.signCountOverride : (signCount += 1);
			const clientDataJSON = enc.encode(JSON.stringify({
				type: 'webauthn.get',
				challenge,
				origin,
				crossOrigin: false,
			}));
			const rpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(rpID)));
			const flags = new Uint8Array([opts?.uv === false ? 0x01 : 0x05]); // UP (0x01) | [UV (0x04)]
			const counter = new Uint8Array(4);
			new DataView(counter.buffer).setUint32(0, nextCount, false);
			const authData = concatBytes(rpIdHash, flags, counter);
			const clientDataHash = new Uint8Array(await crypto.subtle.digest('SHA-256', clientDataJSON));
			const sigRaw = new Uint8Array(
				await crypto.subtle.sign(
					{ name: 'ECDSA', hash: 'SHA-256' },
					keyPair.privateKey,
					concatBytes(authData, clientDataHash),
				),
			);
			const sigDer = p1363ToDer(sigRaw);

			return {
				id: credId,
				rawId: credId,
				type: 'public-key' as const,
				clientExtensionResults: {},
				response: {
					clientDataJSON: encodeBase64Url(clientDataJSON),
					authenticatorData: encodeBase64Url(authData),
					signature: encodeBase64Url(sigDer),
				},
			};
		},
	};
}

async function postAdmin(
	app: TiddlyPWASyncApp,
	body: Record<string, unknown>,
	options?: { url?: string; bearerToken?: string; headers?: Record<string, string> },
) {
	const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(options?.headers || {}) };
	if (options?.bearerToken) {
		headers['Authorization'] = `Bearer ${options.bearerToken}`;
	}
	return await app.handle(
		new Request(options?.url || 'https://wiki.example.com/api/admin/rpc', {
			method: 'POST',
			headers,
			body: JSON.stringify({ tiddlypwa: 1, ...body }),
		}),
	);
}

Deno.test('Admin Passkey: registration, authentication, 30m bearer session, zero cookies, logout, and atoken fallback', async () => {
	const { db, app, adminToken } = createAdminApp();
	try {
		assertEquals(db.query<[number]>('PRAGMA user_version')[0][0], 15);

		// 1. Initially 0 passkeys
		const status0 = await postAdmin(app, { op: 'admin_passkey_status' });
		assertEquals(status0.status, 200);
		assertEquals(status0.headers.get('set-cookie'), null);
		assertEquals(await status0.json(), { passkeyCount: 0 });

		// 2. Register a passkey using atoken bootstrap
		const regOptResp = await postAdmin(app, { op: 'admin_passkey_register_options', atoken: adminToken });
		assertEquals(regOptResp.status, 200);
		const regOpt = await regOptResp.json();
		assert(typeof regOpt.challengeId === 'string');
		assertEquals(regOpt.options.rp.id, 'wiki.example.com');

		const authn = await createSoftwareAuthenticator();
		const regResponse = await authn.makeRegistrationResponse(
			regOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);

		const regVerResp = await postAdmin(app, {
			op: 'admin_passkey_register_verify',
			atoken: adminToken,
			challengeId: regOpt.challengeId,
			label: 'MacBook Touch ID',
			response: regResponse,
		});
		assertEquals(regVerResp.status, 201);
		assertEquals(regVerResp.headers.get('set-cookie'), null);
		const regVer = await regVerResp.json();
		assertEquals(regVer.ok, true);
		assertEquals(regVer.credId, authn.credId);
		assertEquals(regVer.label, 'MacBook Touch ID');

		// Status now reports 1 passkey
		const status1 = await postAdmin(app, { op: 'admin_passkey_status' });
		assertEquals(await status1.json(), { passkeyCount: 1 });

		// 3. Authenticate with Passkey (no atoken, no cookies) -> issues in-memory bearer token
		const authOptResp = await postAdmin(app, { op: 'admin_passkey_auth_options' });
		assertEquals(authOptResp.status, 200);
		const authOpt = await authOptResp.json();
		assertEquals(authOpt.options.rpId, 'wiki.example.com');

		const authResponse = await authn.makeAuthenticationResponse(
			authOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		const authVerResp = await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: authOpt.challengeId,
			response: authResponse,
		});
		assertEquals(authVerResp.status, 200);
		assertEquals(authVerResp.headers.get('set-cookie'), null);
		const authVer = await authVerResp.json();
		assert(typeof authVer.bearerToken === 'string' && authVer.bearerToken.length >= 32);
		assertEquals(authVer.label, 'MacBook Touch ID');

		// Challenge is single-use (replay rejected)
		const replayResp = await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: authOpt.challengeId,
			response: authResponse,
		});
		assertEquals(replayResp.status, 400);
		assertEquals((await replayResp.json()).error, 'ECHALLENGEEXPIRED');

		// 4. Use bearer token on admin RPCs (list, create, admin_passkey_list) with zero cookies
		const createResp = await postAdmin(
			app,
			{ op: 'create', note: 'Passkey Created Wiki' },
			{ bearerToken: authVer.bearerToken },
		);
		assertEquals(createResp.status, 201);
		assertEquals(createResp.headers.get('set-cookie'), null);
		const { token: wikiToken } = await createResp.json();
		assert(typeof wikiToken === 'string');

		const listResp = await postAdmin(app, { op: 'list' }, { bearerToken: authVer.bearerToken });
		assertEquals(listResp.status, 200);
		const { wikis } = await listResp.json();
		assertEquals(wikis.length, 1);
		assertEquals(wikis[0].note, 'Passkey Created Wiki');

		const pkListResp = await postAdmin(app, { op: 'admin_passkey_list' }, { bearerToken: authVer.bearerToken });
		assertEquals(pkListResp.status, 200);
		const { passkeys } = await pkListResp.json();
		assertEquals(passkeys.length, 1);
		assertEquals(passkeys[0].label, 'MacBook Touch ID');

		// 5. Logout revokes bearer token immediately
		const logoutResp = await postAdmin(app, { op: 'admin_logout' }, { bearerToken: authVer.bearerToken });
		assertEquals(logoutResp.status, 200);

		const afterLogoutResp = await postAdmin(app, { op: 'list' }, { bearerToken: authVer.bearerToken });
		assertEquals(afterLogoutResp.status, 401);
		assertEquals((await afterLogoutResp.json()).error, 'EAUTH');

		// 6. atoken fallback remains fully functional (including over raw IP where WebAuthn is unavailable)
		const ipAtokenResp = await postAdmin(
			app,
			{ op: 'list', atoken: adminToken },
			{ url: 'http://192.168.1.50:8080/api/admin/rpc' },
		);
		assertEquals(ipAtokenResp.status, 200);
		assertEquals((await ipAtokenResp.json()).wikis.length, 1);

		// Raw IP rejects WebAuthn with EWEBAUTHNIP
		const ipWebAuthnResp = await postAdmin(
			app,
			{ op: 'admin_passkey_auth_options' },
			{ url: 'http://192.168.1.50:8080/api/admin/rpc' },
		);
		assertEquals(ipWebAuthnResp.status, 400);
		assertEquals((await ipWebAuthnResp.json()).error, 'EWEBAUTHNIP');

		// Delete passkey via atoken
		const delResp = await postAdmin(app, {
			op: 'admin_passkey_delete',
			atoken: adminToken,
			credId: authn.credId,
		});
		assertEquals(delResp.status, 200);
		assertEquals(db.countAdminPasskeys(), 0);
	} finally {
		db.checkpointAndClose();
	}
});

Deno.test('Admin Passkey: bearer session expires after idle TTL and rejects tampered origin', async () => {
	const { db, app, adminToken } = createAdminApp({ adminSessionIdleTtlMs: 30 });
	try {
		const regOpt = await (await postAdmin(app, { op: 'admin_passkey_register_options', atoken: adminToken })).json();
		const authn = await createSoftwareAuthenticator();
		const regResp = await authn.makeRegistrationResponse(
			regOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		assertEquals(
			(await postAdmin(app, {
				op: 'admin_passkey_register_verify',
				atoken: adminToken,
				challengeId: regOpt.challengeId,
				response: regResp,
			})).status,
			201,
		);

		// Tampered origin must fail verification
		const badOpt = await (await postAdmin(app, { op: 'admin_passkey_auth_options' })).json();
		const badAuthResp = await authn.makeAuthenticationResponse(
			badOpt.options.challenge,
			'wiki.example.com',
			'https://evil.example.com',
		);
		const badVer = await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: badOpt.challengeId,
			response: badAuthResp,
		});
		assertEquals(badVer.status, 401);

		// Valid login succeeds, then expires after idle TTL
		const goodOpt = await (await postAdmin(app, { op: 'admin_passkey_auth_options' })).json();
		const goodAuthResp = await authn.makeAuthenticationResponse(
			goodOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		const { bearerToken } = await (await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: goodOpt.challengeId,
			response: goodAuthResp,
		})).json();
		assertEquals((await postAdmin(app, { op: 'list' }, { bearerToken })).status, 200);

		await new Promise((r) => setTimeout(r, 50));
		const expiredResp = await postAdmin(app, { op: 'list' }, { bearerToken });
		assertEquals(expiredResp.status, 401);
		assertEquals((await expiredResp.json()).error, 'EAUTH');
	} finally {
		db.checkpointAndClose();
	}
});

Deno.test('Admin Panel utilities: IPv4/IPv6 isIpHost detection, b64url round-trip, formatBytes, maskToken, and #token launch URLs', () => {
	const html = renderHomePage('5.4.1', '/notes');
	assertEquals(html.includes('/notes/admin/app.js'), true);
	assertEquals(html.includes('/notes/admin/app.css'), true);
	assertEquals(html.includes('?token='), false);

	assertEquals(isIpHost('192.168.1.50'), true);
	assertEquals(isIpHost('127.0.0.1'), true);
	assertEquals(isIpHost('::1'), true);
	assertEquals(isIpHost('[::1]'), true);
	assertEquals(isIpHost(''), true);
	assertEquals(isIpHost('localhost'), false);
	assertEquals(isIpHost('wiki.example.com'), false);

	// Bytes chosen so standard base64 contains '+', '/', and '=' padding
	const sample = new Uint8Array([0xfb, 0xff, 0xfe, 0x01]);
	const encoded = bufToB64url(sample);
	assertEquals(encoded, '-__-AQ');
	const decoded = b64urlToBuf(encoded);
	assertEquals(Array.from(decoded), Array.from(sample));

	assertEquals(formatBytes(0), '0 B');
	assertEquals(formatBytes(1024), '1.0 KiB');
	assertEquals(maskToken('abcdefghijklmnopqrstuvwxyz123456'), 'abcdefgh...3456');
	assertEquals(
		wikiLaunchUrl('https://wiki.example.com', '/sub', 'abcdef1234567890'),
		'https://wiki.example.com/sub/abcdef12/app.html#token=abcdef1234567890',
	);
});

Deno.test('resolveWebAuthnContext: proxy headers, Host injection, IPv6, localhost, and http rejection', () => {
	// trustProxy=false ignores X-Forwarded-*
	const direct = resolveWebAuthnContext(
		new Request('https://wiki.example.com/tid.dly', {
			headers: { 'x-forwarded-host': 'evil.example.com', 'x-forwarded-proto': 'http' },
		}),
		false,
	);
	assertEquals(direct, { ok: true, rpID: 'wiki.example.com', expectedOrigin: 'https://wiki.example.com' });

	// trustProxy=true + trustForwardedHost=true reads rightmost X-Forwarded-Host / X-Forwarded-Proto
	const proxied = resolveWebAuthnContext(
		new Request('http://127.0.0.1:8000/api/admin/rpc', {
			headers: {
				'x-forwarded-host': 'spoof.example.com, real.example.com',
				'x-forwarded-proto': 'http, https',
			},
		}),
		{ trustProxy: true, trustProxyHops: 1, trustForwardedHost: true },
	);
	assertEquals(proxied, { ok: true, rpID: 'real.example.com', expectedOrigin: 'https://real.example.com' });

	// Localhost over http is allowed
	const local = resolveWebAuthnContext(new Request('http://localhost:8000/tid.dly'), false);
	assertEquals(local, { ok: true, rpID: 'localhost', expectedOrigin: 'http://localhost:8000' });

	const subLocal = resolveWebAuthnContext(new Request('http://wiki.localhost:8000/tid.dly'), false);
	assertEquals(subLocal, { ok: true, rpID: 'wiki.localhost', expectedOrigin: 'http://wiki.localhost:8000' });

	// Non-localhost over plain HTTP is rejected with EWEBAUTHNINSECURE
	const insecure = resolveWebAuthnContext(new Request('http://wiki.example.com/tid.dly'), false);
	assertEquals(insecure, { ok: false, error: 'EWEBAUTHNINSECURE' });

	// Raw IPv4 and IPv6 are rejected with EWEBAUTHNIP
	assertEquals(
		resolveWebAuthnContext(new Request('http://192.168.1.50:8000/tid.dly'), false),
		{ ok: false, error: 'EWEBAUTHNIP' },
	);
	assertEquals(
		resolveWebAuthnContext(new Request('https://[::1]:8443/tid.dly'), false),
		{ ok: false, error: 'EWEBAUTHNIP' },
	);

	// Host header injection characters are rejected with EPROTO
	for (const badHost of ['user@wiki.example.com', 'wiki.example.com/path', 'wiki.example.com?q=1', 'bad host']) {
		const res = resolveWebAuthnContext(
			new Request('https://wiki.example.com/tid.dly', { headers: { host: badHost } }),
			false,
		);
		assertEquals(res, { ok: false, error: 'EPROTO' });
	}
});

Deno.test('Admin Passkey security: UV enforcement, signCount clone detection, stable userID, and delete revokes session', async () => {
	const { db, app, adminToken } = createAdminApp();
	try {
		// Register Passkey 1 (verify UV=0 registration is rejected)
		const regOpt0 = await (await postAdmin(app, { op: 'admin_passkey_register_options', atoken: adminToken })).json();
		const authn1 = await createSoftwareAuthenticator();
		const noUvReg = await authn1.makeRegistrationResponse(
			regOpt0.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
			{ uv: false },
		);
		const noUvRegResp = await postAdmin(app, {
			op: 'admin_passkey_register_verify',
			atoken: adminToken,
			challengeId: regOpt0.challengeId,
			response: noUvReg,
		});
		assertEquals(noUvRegResp.status, 400);
		assertEquals((await noUvRegResp.json()).error, 'EWEBAUTHNVERIFY');

		// Valid UV=1 registration for Passkey 1
		const regOpt1 = await (await postAdmin(app, { op: 'admin_passkey_register_options', atoken: adminToken })).json();
		assertEquals(regOpt1.options.user.id, regOpt0.options.user.id, 'Admin user.id must be stable across registrations');
		const regResp1 = await authn1.makeRegistrationResponse(
			regOpt1.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		assertEquals(
			(await postAdmin(app, {
				op: 'admin_passkey_register_verify',
				atoken: adminToken,
				challengeId: regOpt1.challengeId,
				label: 'Key 1',
				response: regResp1,
			})).status,
			201,
		);

		// Cross-kind misuse: passing reg challengeId to auth_verify fails
		const regOptCross = await (await postAdmin(app, { op: 'admin_passkey_register_options', atoken: adminToken }))
			.json();
		const crossAuth = await authn1.makeAuthenticationResponse(
			regOptCross.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		const crossResp = await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: regOptCross.challengeId,
			response: crossAuth,
		});
		assertEquals(crossResp.status, 400);
		assertEquals((await crossResp.json()).error, 'ECHALLENGEEXPIRED');

		// UV=0 assertion must be rejected with 401 EAUTH
		const authOptNoUv = await (await postAdmin(app, { op: 'admin_passkey_auth_options' })).json();
		const noUvAuth = await authn1.makeAuthenticationResponse(
			authOptNoUv.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
			{ uv: false },
		);
		const noUvAuthResp = await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: authOptNoUv.challengeId,
			response: noUvAuth,
		});
		assertEquals(noUvAuthResp.status, 401);
		assertEquals((await noUvAuthResp.json()).error, 'EAUTH');

		// Valid login with Key 1 (signCount advances to 5)
		const authOpt1 = await (await postAdmin(app, { op: 'admin_passkey_auth_options' })).json();
		const authResp1 = await authn1.makeAuthenticationResponse(
			authOpt1.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
			{ signCountOverride: 5 },
		);
		const login1 = await (await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: authOpt1.challengeId,
			response: authResp1,
		})).json();
		assert(typeof login1.bearerToken === 'string');

		// Rollback / cloned signCount (<= 5) must be rejected
		const authOptClone = await (await postAdmin(app, { op: 'admin_passkey_auth_options' })).json();
		const cloneAuth = await authn1.makeAuthenticationResponse(
			authOptClone.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
			{ signCountOverride: 4 },
		);
		const cloneResp = await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: authOptClone.challengeId,
			response: cloneAuth,
		});
		assertEquals(cloneResp.status, 401);
		assertEquals((await cloneResp.json()).error, 'EAUTH');

		// Register Passkey 2 using Passkey 1's Bearer token
		const regOpt2 = await (await postAdmin(
			app,
			{ op: 'admin_passkey_register_options' },
			{ bearerToken: login1.bearerToken },
		)).json();
		assertEquals(regOpt2.options.user.id, regOpt1.options.user.id);
		const authn2 = await createSoftwareAuthenticator();
		const regResp2 = await authn2.makeRegistrationResponse(
			regOpt2.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		assertEquals(
			(await postAdmin(
				app,
				{
					op: 'admin_passkey_register_verify',
					challengeId: regOpt2.challengeId,
					label: 'Key 2',
					response: regResp2,
				},
				{ bearerToken: login1.bearerToken },
			)).status,
			201,
		);

		// Log in with Key 2 as well
		const authOpt2 = await (await postAdmin(app, { op: 'admin_passkey_auth_options' })).json();
		const authResp2 = await authn2.makeAuthenticationResponse(
			authOpt2.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		const login2 = await (await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: authOpt2.challengeId,
			response: authResp2,
		})).json();

		// Malformed transports JSON in DB must not crash admin_passkey_list
		db.query('UPDATE admin_passkeys SET transports = :bad WHERE cred_id = :id', {
			bad: '{not-json',
			id: authn2.credId,
		});
		const listMalformed = await postAdmin(app, { op: 'admin_passkey_list' }, { bearerToken: login1.bearerToken });
		assertEquals(listMalformed.status, 200);

		// Deleting Key 1 immediately revokes Key 1's bearer session while leaving Key 2's session valid
		const delKey1 = await postAdmin(
			app,
			{ op: 'admin_passkey_delete', credId: authn1.credId },
			{ bearerToken: login2.bearerToken },
		);
		assertEquals(delKey1.status, 200);
		assertEquals((await postAdmin(app, { op: 'list' }, { bearerToken: login1.bearerToken })).status, 401);
		assertEquals((await postAdmin(app, { op: 'list' }, { bearerToken: login2.bearerToken })).status, 200);

		// Deleting unknown credId returns 404 EEXIST
		const delUnknown = await postAdmin(
			app,
			{ op: 'admin_passkey_delete', credId: 'non-existent-id' },
			{ bearerToken: login2.bearerToken },
		);
		assertEquals(delUnknown.status, 404);
		assertEquals((await delUnknown.json()).error, 'EEXIST');
	} finally {
		db.checkpointAndClose();
	}
});

Deno.test('Admin Passkey: absolute max lifetime cap, duplicate/limit errors, and auth_options rate limit', async () => {
	const { db, app, adminToken } = createAdminApp({
		adminSessionIdleTtlMs: 40,
		adminSessionMaxLifetimeMs: 80,
		trustProxy: true,
		adminHost: 'wiki.example.com',
	});
	try {
		// Unauthenticated protected op rejected
		const unauth = await postAdmin(app, { op: 'admin_passkey_list' });
		assertEquals(unauth.status, 400);

		const regOpt = await (await postAdmin(app, { op: 'admin_passkey_register_options', atoken: adminToken })).json();
		const authn = await createSoftwareAuthenticator();
		const regResp = await authn.makeRegistrationResponse(
			regOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		assertEquals(
			(await postAdmin(app, {
				op: 'admin_passkey_register_verify',
				atoken: adminToken,
				challengeId: regOpt.challengeId,
				response: regResp,
			})).status,
			201,
		);

		// Duplicate credential rejected with 409 EEXIST
		const dupOpt = await (await postAdmin(app, { op: 'admin_passkey_register_options', atoken: adminToken })).json();
		const dupReg = await authn.makeRegistrationResponse(
			dupOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		const dupResp = await postAdmin(app, {
			op: 'admin_passkey_register_verify',
			atoken: adminToken,
			challengeId: dupOpt.challengeId,
			response: dupReg,
		});
		assertEquals(dupResp.status, 409);
		assertEquals((await dupResp.json()).error, 'EEXIST');

		// Absolute max lifetime cap cannot be bypassed by sliding touches
		const authOpt = await (await postAdmin(app, { op: 'admin_passkey_auth_options' })).json();
		const authResp = await authn.makeAuthenticationResponse(
			authOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		const { bearerToken } = await (await postAdmin(app, {
			op: 'admin_passkey_auth_verify',
			challengeId: authOpt.challengeId,
			response: authResp,
		})).json();

		await new Promise((r) => setTimeout(r, 25));
		assertEquals((await postAdmin(app, { op: 'list' }, { bearerToken })).status, 200);
		await new Promise((r) => setTimeout(r, 25));
		assertEquals((await postAdmin(app, { op: 'list' }, { bearerToken })).status, 200);
		await new Promise((r) => setTimeout(r, 45));
		assertEquals((await postAdmin(app, { op: 'list' }, { bearerToken })).status, 401);

		// 32-passkey limit returns 429 ELIMIT
		for (let i = 0; i < 31; i++) {
			const res = db.addAdminPasskey({
				cred_id: `filler-${i}`,
				public_key: new Uint8Array([1, 2, 3]),
				sign_count: 0,
				transports: null,
				label: `Filler ${i}`,
				created_at: Date.now(),
				last_used_at: Date.now(),
			});
			assertEquals(res.ok, true);
		}
		const overOpt = await (await postAdmin(app, { op: 'admin_passkey_register_options', atoken: adminToken })).json();
		const extraAuthn = await createSoftwareAuthenticator();
		const overReg = await extraAuthn.makeRegistrationResponse(
			overOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		const overResp = await postAdmin(app, {
			op: 'admin_passkey_register_verify',
			atoken: adminToken,
			challengeId: overOpt.challengeId,
			response: overReg,
		});
		assertEquals(overResp.status, 429);
		assertEquals((await overResp.json()).error, 'ELIMIT');

		// Per-IP active challenge cap on unauthenticated admin_passkey_auth_options (CHALLENGE_MAX_PER_IP = 8)
		const attackerHeaders = { 'x-forwarded-for': '203.0.113.77' };
		for (let i = 0; i < CHALLENGE_MAX_PER_IP; i++) {
			const r = await postAdmin(app, { op: 'admin_passkey_auth_options' }, { headers: attackerHeaders });
			assertEquals(r.status, 200);
		}
		const throttled = await postAdmin(app, { op: 'admin_passkey_auth_options' }, { headers: attackerHeaders });
		assertEquals(throttled.status, 429);
		assertEquals((await throttled.json()).error, 'ERATELIMIT');
	} finally {
		db.checkpointAndClose();
	}
});

Deno.test('SQLite migration: upgrades v11 database cleanly to v13 with admin_passkeys table', async () => {
	const tmpDir = await Deno.makeTempDir();
	const dbPath = `${tmpDir}/v11_upgrade.sqlite`;
	try {
		// Create a DB and roll back user_version to 11 without admin_passkeys
		const db1 = new SQLiteDatastore(dbPath);
		db1.execute('DROP TABLE admin_passkeys; PRAGMA user_version = 11;');
		assertEquals(db1.query<[number]>('PRAGMA user_version')[0][0], 11);
		db1.checkpointAndClose();

		// Reopen -> migrates v11 -> v13
		const db2 = new SQLiteDatastore(dbPath);
		try {
			assertEquals(db2.query<[number]>('PRAGMA user_version')[0][0], 15);
			assertEquals(db2.countAdminPasskeys(), 0);
			const added = db2.addAdminPasskey({
				cred_id: 'migrated-cred',
				public_key: new Uint8Array([9, 8, 7]),
				sign_count: 1,
				transports: JSON.stringify(['internal']),
				label: 'Migrated Key',
				created_at: 1000,
				last_used_at: 1000,
			});
			assertEquals(added.ok, true);
			assertEquals(db2.getAdminPasskey('migrated-cred')?.label, 'Migrated Key');
			assertEquals(db2.renameAdminPasskey('migrated-cred', 'Renamed Key'), true);
			assertEquals(db2.getAdminPasskey('migrated-cred')?.label, 'Renamed Key');
		} finally {
			db2.checkpointAndClose();
		}
	} finally {
		await Deno.remove(tmpDir, { recursive: true });
	}
});

Deno.test('Admin Passkeys: rename, Signal API metadata in list, and admin_logout_all', async () => {
	const { app, db, adminToken } = createAdminApp();
	try {
		db.addAdminPasskey({
			cred_id: 'dGVzdC1jcmVkLTAx',
			public_key: new Uint8Array([1, 2, 3, 4]),
			sign_count: 5,
			transports: JSON.stringify(['internal']),
			label: 'Old Label',
			created_at: 1000,
			last_used_at: 2000,
		});

		const renameResp = await postAdmin(app, {
			op: 'admin_passkey_rename',
			atoken: adminToken,
			credId: 'dGVzdC1jcmVkLTAx',
			label: 'Work Laptop Touch ID',
		});
		assertEquals(renameResp.status, 200);
		assertEquals(await renameResp.json(), { ok: true, credId: 'dGVzdC1jcmVkLTAx', label: 'Work Laptop Touch ID' });

		const listResp = await postAdmin(app, { op: 'admin_passkey_list', atoken: adminToken });
		assertEquals(listResp.status, 200);
		const listBody = await listResp.json();
		assertEquals(listBody.rpId, 'wiki.example.com');
		assertEquals(typeof listBody.userId, 'string');
		assertEquals(listBody.userId.length > 16, true);
		assertEquals(listBody.passkeys[0].label, 'Work Laptop Touch ID');
		assertEquals(listBody.passkeys[0].signCount, 5);

		const logoutAllResp = await postAdmin(app, { op: 'admin_logout_all', atoken: adminToken });
		assertEquals(logoutAllResp.status, 200);
		assertEquals((await logoutAllResp.json()).ok, true);
	} finally {
		db.checkpointAndClose();
	}
});

Deno.test('M6: WebAuthn rpID and expectedOrigin are strictly pinned to ADMIN_HOST', async () => {
	// 1. Direct resolveWebAuthnContext pinning checks
	const matchingHttpsReq = new Request('http://127.0.0.1:8000/api/admin/rpc', {
		headers: {
			'host': 'admin.example.com',
			'x-forwarded-proto': 'https',
		},
	});
	assertEquals(
		resolveWebAuthnContext(
			matchingHttpsReq,
			{ trustProxy: true, trustProxyHops: 1 },
			1,
			undefined,
			'admin.example.com',
		),
		{ ok: true, rpID: 'admin.example.com', expectedOrigin: 'https://admin.example.com' },
	);

	// Mismatched host rejected with EPROTO
	const mismatchedHostReq = new Request('https://evil.example.com/api/admin/rpc', {
		headers: {
			'host': 'evil.example.com',
			'x-forwarded-host': 'evil.example.com',
			'x-forwarded-proto': 'https',
		},
	});
	assertEquals(
		resolveWebAuthnContext(
			mismatchedHostReq,
			{ trustProxy: true, trustProxyHops: 1, trustForwardedHost: true },
			1,
			undefined,
			'admin.example.com',
		),
		{ ok: false, error: 'EPROTO' },
	);

	// Non-HTTPS on non-localhost ADMIN_HOST rejected with EWEBAUTHNINSECURE
	const insecureReq = new Request('http://admin.example.com/api/admin/rpc', {
		headers: { 'host': 'admin.example.com' },
	});
	assertEquals(
		resolveWebAuthnContext(insecureReq, false, 1, undefined, 'admin.example.com'),
		{ ok: false, error: 'EWEBAUTHNINSECURE' },
	);

	// Localhost ADMIN_HOST allowed over HTTP
	const localhostReq = new Request('http://localhost:8000/api/admin/rpc', {
		headers: { 'host': 'localhost:8000' },
	});
	assertEquals(
		resolveWebAuthnContext(localhostReq, false, 1, undefined, 'localhost:8000'),
		{ ok: true, rpID: 'localhost', expectedOrigin: 'http://localhost:8000' },
	);

	// 2. End-to-end admin RPC enforcement with adminHost configured
	const { db, app, adminToken } = createAdminApp({
		trustProxy: true,
		adminHost: 'admin.example.com',
	});
	try {
		// Insecure HTTP to admin.example.com fails closed with 400 EWEBAUTHNINSECURE
		const insecureOpt = await postAdmin(
			app,
			{ op: 'admin_passkey_register_options', atoken: adminToken },
			{ url: 'http://admin.example.com/api/admin/rpc', headers: { 'x-forwarded-proto': 'http' } },
		);
		assertEquals(insecureOpt.status, 400);
		assertEquals((await insecureOpt.json()).error, 'EWEBAUTHNINSECURE');

		// Valid HTTPS to pinned ADMIN_HOST succeeds with pinned rpID
		const validOpt = await postAdmin(
			app,
			{ op: 'admin_passkey_register_options', atoken: adminToken },
			{ url: 'https://admin.example.com/api/admin/rpc', headers: { 'x-forwarded-proto': 'https' } },
		);
		assertEquals(validOpt.status, 200);
		assertEquals((await validOpt.json()).options.rp.id, 'admin.example.com');
	} finally {
		app.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('M6: live WebAuthn challenges are never FIFO-evicted at per-IP (8) or global (256) cap', async () => {
	const { db, app, adminToken } = createAdminApp({
		trustProxy: true,
		adminHost: 'wiki.example.com',
	});
	try {
		// Register a software authenticator passkey first
		const regOptResp = await postAdmin(app, { op: 'admin_passkey_register_options', atoken: adminToken });
		assertEquals(regOptResp.status, 200);
		const regOpt = await regOptResp.json();
		const authn = await createSoftwareAuthenticator();
		const regResp = await authn.makeRegistrationResponse(
			regOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		assertEquals(
			(await postAdmin(app, {
				op: 'admin_passkey_register_verify',
				atoken: adminToken,
				challengeId: regOpt.challengeId,
				response: regResp,
			})).status,
			201,
		);

		// 1. Legitimate admin creates an active auth challenge from victim IP
		const victimIp = '203.0.113.10';
		const victimOptResp = await postAdmin(
			app,
			{ op: 'admin_passkey_auth_options' },
			{ headers: { 'x-forwarded-for': victimIp } },
		);
		assertEquals(victimOptResp.status, 200);
		const victimOpt = await victimOptResp.json();

		// 2. Per-IP cap (CHALLENGE_MAX_PER_IP = 8): 7 more from same IP succeed, 9th fails closed with 429 ERATELIMIT
		for (let i = 1; i < CHALLENGE_MAX_PER_IP; i++) {
			const r = await postAdmin(
				app,
				{ op: 'admin_passkey_auth_options' },
				{ headers: { 'x-forwarded-for': victimIp } },
			);
			assertEquals(r.status, 200);
		}
		const perIpBlocked = await postAdmin(
			app,
			{ op: 'admin_passkey_auth_options' },
			{ headers: { 'x-forwarded-for': victimIp } },
		);
		assertEquals(perIpBlocked.status, 429);
		assertEquals((await perIpBlocked.json()).error, 'ERATELIMIT');

		// 3. Global cap (CHALLENGE_MAX = 256): fill remaining slots across distinct IPs
		let filled = CHALLENGE_MAX_PER_IP;
		for (let ipIdx = 0; filled < CHALLENGE_MAX; ipIdx++) {
			const ip = `198.51.${Math.floor(ipIdx / 250)}.${(ipIdx % 250) + 1}`;
			for (let j = 0; j < CHALLENGE_MAX_PER_IP && filled < CHALLENGE_MAX; j++) {
				const r = await postAdmin(
					app,
					{ op: 'admin_passkey_auth_options' },
					{ headers: { 'x-forwarded-for': ip } },
				);
				assertEquals(r.status, 200);
				filled++;
			}
		}

		// 257th active challenge from a fresh IP fails closed with 429 ERATELIMIT
		const globalBlocked = await postAdmin(
			app,
			{ op: 'admin_passkey_auth_options' },
			{ headers: { 'x-forwarded-for': '203.0.113.250' } },
		);
		assertEquals(globalBlocked.status, 429);
		assertEquals((await globalBlocked.json()).error, 'ERATELIMIT');

		// 4. Victim's original active challenge was NOT evicted and still verifies cleanly
		const victimAssertion = await authn.makeAuthenticationResponse(
			victimOpt.options.challenge,
			'wiki.example.com',
			'https://wiki.example.com',
		);
		const verifyResp = await postAdmin(
			app,
			{
				op: 'admin_passkey_auth_verify',
				challengeId: victimOpt.challengeId,
				response: victimAssertion,
			},
			{ headers: { 'x-forwarded-for': victimIp } },
		);
		assertEquals(verifyResp.status, 200);
		const verifyJson = await verifyResp.json();
		assert(typeof verifyJson.bearerToken === 'string' && verifyJson.bearerToken.length > 20);
	} finally {
		app.shutdown();
		db.checkpointAndClose();
	}
});

Deno.test('L1: AdminSessionStore hashes bearer tokens and does not retain raw tokens', () => {
	const store = new AdminSessionStore(60_000, 300_000);
	const now = 1_700_000_000_000;
	const s1 = store.mintSession('cred-hash-1', now);
	const s2 = store.mintSession('cred-hash-2', now);

	// Internal representation does not expose raw bearer tokens
	const inspected = Deno.inspect(store, { showHidden: true, depth: 5 });
	assertEquals(inspected.includes(s1.bearerToken), false);
	assertEquals(inspected.includes(s2.bearerToken), false);

	// Lookup hashes input rather than accepting raw SHA-256 hex digest directly
	const s1Sha256Hex = createHash('sha256').update(s1.bearerToken, 'utf8').digest('hex');
	assertEquals(store.verifyAndTouch(s1Sha256Hex, now + 100), false);
	assertEquals(store.verifyAndTouch(s1.bearerToken, now + 100), true);
	assert(store.getSessionExpiry(s1.bearerToken, now + 100) !== null);

	// revokeAllSessions(exceptToken) keeps only the matching hashed token
	const revoked = store.revokeAllSessions(s1.bearerToken);
	assertEquals(revoked, 1);
	assertEquals(store.verifyAndTouch(s2.bearerToken, now + 200), false);
	assertEquals(store.verifyAndTouch(s1.bearerToken, now + 200), true);

	// revokeSession invalidates via hash lookup
	assertEquals(store.revokeSession(s1.bearerToken), true);
	assertEquals(store.verifyAndTouch(s1.bearerToken, now + 300), false);
	assertEquals(store.getActiveSessionCount(now + 300), 0);
});

Deno.test('M6: admin_passkey_status rate limit, ECHALLENGEEXPIRED failure tracking, and loopback/adminListener global lockout exemption', async () => {
	const { db, app, adminToken } = createAdminApp({
		trustProxy: true,
		adminHost: 'wiki.example.com',
	});
	try {
		// 1. admin_passkey_status is rate-limited per IP (15/min)
		const statusIp = '203.0.113.40';
		for (let i = 0; i < 15; i++) {
			const r = await postAdmin(
				app,
				{ op: 'admin_passkey_status' },
				{ headers: { 'x-forwarded-for': statusIp } },
			);
			assertEquals(r.status, 200);
		}
		const statusBlocked = await postAdmin(
			app,
			{ op: 'admin_passkey_status' },
			{ headers: { 'x-forwarded-for': statusIp } },
		);
		assertEquals(statusBlocked.status, 429);
		assertEquals((await statusBlocked.json()).error, 'ERATELIMIT');
		assert(Number(statusBlocked.headers.get('retry-after')) >= 1);

		// Separate IP is unaffected by statusIp's rate limit
		const otherIpStatus = await postAdmin(
			app,
			{ op: 'admin_passkey_status' },
			{ headers: { 'x-forwarded-for': '203.0.113.41' } },
		);
		assertEquals(otherIpStatus.status, 200);

		// 2. admin_passkey_auth_verify 400 ECHALLENGEEXPIRED increments per-IP failure tracking
		const expiredProbeIp = '203.0.113.42';
		for (let i = 0; i < 5; i++) {
			const r = await postAdmin(
				app,
				{
					op: 'admin_passkey_auth_verify',
					challengeId: `expired-or-missing-challenge-${i}`,
					response: { id: 'cred-1' },
				},
				{ headers: { 'x-forwarded-for': expiredProbeIp } },
			);
			assertEquals(r.status, 400);
			assertEquals((await r.json()).error, 'ECHALLENGEEXPIRED');
		}
		const lockedAfterExpired = await postAdmin(
			app,
			{
				op: 'admin_passkey_auth_verify',
				challengeId: 'expired-or-missing-challenge-6',
				response: { id: 'cred-1' },
			},
			{ headers: { 'x-forwarded-for': expiredProbeIp } },
		);
		assertEquals(lockedAfterExpired.status, 429);
		assertEquals((await lockedAfterExpired.json()).error, 'ERATELIMIT');

		// 3. Trigger global failure lockout (30 total failures: 5 from expiredProbeIp above + 25 across 5 remote IPs)
		for (let ip = 1; ip <= 5; ip++) {
			const attackerIp = `198.51.100.${ip}`;
			for (let attempt = 0; attempt < 5; attempt++) {
				const r = await postAdmin(
					app,
					{ op: 'list' },
					{ bearerToken: 'invalid-bearer-token', headers: { 'x-forwarded-for': attackerIp } },
				);
				assertEquals(r.status, 401);
			}
		}

		// Fresh remote IP is blocked by global lockout
		const remoteBlocked = await postAdmin(
			app,
			{ op: 'list', atoken: adminToken },
			{ headers: { 'x-forwarded-for': '198.51.100.99' } },
		);
		assertEquals(remoteBlocked.status, 429);
		assertEquals((await remoteBlocked.json()).error, 'ERATELIMIT');

		// Loopback IPs (127.0.0.1 and ::1) are exempted from global lockout
		const loopbackV4Ok = await postAdmin(
			app,
			{ op: 'list', atoken: adminToken },
			{ headers: { 'x-forwarded-for': '127.0.0.1' } },
		);
		assertEquals(loopbackV4Ok.status, 200);

		const loopbackV6Ok = await postAdmin(
			app,
			{ op: 'list', atoken: adminToken },
			{ headers: { 'x-forwarded-for': '::1' } },
		);
		assertEquals(loopbackV6Ok.status, 200);

		// Dedicated adminListener is also exempted from global lockout even for remote IPs
		const adminListenerOk = await app.handle(
			new Request('https://wiki.example.com/api/admin/rpc', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-forwarded-for': '198.51.100.99',
				},
				body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: adminToken }),
			}),
			undefined,
			{ adminListener: true },
		);
		assertEquals(adminListenerOk.status, 200);
	} finally {
		app.shutdown();
		db.checkpointAndClose();
	}
});
