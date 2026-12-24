import { createHmac } from 'node:crypto';
import { assertEquals, assertExists } from '@std/assert';
import { encodeBase64Url } from '@std/encoding/base64url';
import {
	attachRequestProofMeta,
	computeBodySha256B64Url,
	DEVICE_PROOF_MAX_SKEW_SEC,
	type DeviceProofClaims,
	getRequestProofMeta,
	importP256SpkiPublicKey,
	isValidP256EcdhSpkiPublicKey,
	isValidP256SpkiPublicKey,
	isValidVaultAdminKeyB64,
	JtiReplayCache,
	parseDeviceProofHeader,
	type RequestProofMeta,
	verifyDeviceProof,
	verifyVaultAdminProof,
} from './device_proof.ts';

const utfenc = new TextEncoder();

async function generateP256KeyPair(): Promise<{ keyPair: CryptoKeyPair; spkiB64: string }> {
	const keyPair = await crypto.subtle.generateKey(
		{ name: 'ECDSA', namedCurve: 'P-256' },
		false,
		['sign', 'verify'],
	);
	const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
	return { keyPair, spkiB64: encodeBase64Url(new Uint8Array(spki)) };
}

async function signClaims(privateKey: CryptoKey, claims: DeviceProofClaims): Promise<string> {
	const payloadB64 = encodeBase64Url(utfenc.encode(JSON.stringify(claims)));
	const sigBuf = await crypto.subtle.sign(
		{ name: 'ECDSA', hash: 'SHA-256' },
		privateKey,
		utfenc.encode(payloadB64),
	);
	return `${payloadB64}.${encodeBase64Url(new Uint8Array(sigBuf))}`;
}

function makeClaims(overrides: Partial<DeviceProofClaims> = {}): DeviceProofClaims {
	return {
		v: 1,
		dev: 'device-unit-test-01',
		htm: 'POST',
		htu: '/tid.dly',
		op: 'sync_pull',
		bhash: computeBodySha256B64Url('{"tiddlypwa":1,"op":"sync_pull"}'),
		iat: 1_700_000_000,
		jti: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
		...overrides,
	};
}

function makeExpectedMeta(claims: DeviceProofClaims): RequestProofMeta {
	return {
		method: claims.htm,
		pathname: claims.htu,
		op: claims.op,
		bodyHash: claims.bhash,
	};
}

Deno.test('device_proof: valid P-256 ECDSA proof verifies cleanly (including case-insensitive htm)', async () => {
	const { keyPair, spkiB64 } = await generateP256KeyPair();
	const cache = new JtiReplayCache();
	const claims = makeClaims({ htm: 'post' });
	const proof = await signClaims(keyPair.privateKey, claims);

	const res = await verifyDeviceProof(
		proof,
		spkiB64,
		{ ...makeExpectedMeta(claims), method: 'POST' },
		cache,
		claims.iat,
	);
	assertEquals(res.ok, true);
	if (res.ok) {
		assertEquals(res.claims.dev, claims.dev);
		assertEquals(res.claims.jti, claims.jti);
	}
});

Deno.test('device_proof: Ed25519 keys are strictly rejected (only P-256 ECDSA SPKI is accepted)', async () => {
	const edKeyPair = (await crypto.subtle.generateKey(
		{ name: 'Ed25519' },
		false,
		['sign', 'verify'],
	)) as CryptoKeyPair;
	const edSpki = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('spki', edKeyPair.publicKey)));

	assertEquals(await importP256SpkiPublicKey(edSpki), null);
	assertEquals(await isValidP256SpkiPublicKey(edSpki), false);

	const claims = makeClaims();
	const payloadB64 = encodeBase64Url(utfenc.encode(JSON.stringify(claims)));
	const edSig = await crypto.subtle.sign({ name: 'Ed25519' }, edKeyPair.privateKey, utfenc.encode(payloadB64));
	const edProof = `${payloadB64}.${encodeBase64Url(new Uint8Array(edSig))}`;

	const cache = new JtiReplayCache();
	const res = await verifyDeviceProof(edProof, edSpki, makeExpectedMeta(claims), cache, claims.iat);
	assertEquals(res, { ok: false, reason: 'EAUTH' });
});

Deno.test('device_proof: tampered bhash, htm, htu, op, or signature returns EAUTH', async () => {
	const { keyPair, spkiB64 } = await generateP256KeyPair();
	const { keyPair: otherKey } = await generateP256KeyPair();
	const cache = new JtiReplayCache();

	const claims = makeClaims();
	const proof = await signClaims(keyPair.privateKey, claims);
	const expected = makeExpectedMeta(claims);

	// Tampered bhash
	assertEquals(
		await verifyDeviceProof(
			proof,
			spkiB64,
			{ ...expected, bodyHash: computeBodySha256B64Url('tampered') },
			cache,
			claims.iat,
		),
		{ ok: false, reason: 'EAUTH' },
	);

	// Tampered htm
	assertEquals(
		await verifyDeviceProof(proof, spkiB64, { ...expected, method: 'GET' }, cache, claims.iat),
		{ ok: false, reason: 'EAUTH' },
	);

	// Tampered htu
	assertEquals(
		await verifyDeviceProof(proof, spkiB64, { ...expected, pathname: '/other/tid.dly' }, cache, claims.iat),
		{ ok: false, reason: 'EAUTH' },
	);

	// Tampered op
	assertEquals(
		await verifyDeviceProof(proof, spkiB64, { ...expected, op: 'sync_push' }, cache, claims.iat),
		{ ok: false, reason: 'EAUTH' },
	);

	// Wrong signing key
	const wrongKeyProof = await signClaims(otherKey.privateKey, claims);
	assertEquals(
		await verifyDeviceProof(wrongKeyProof, spkiB64, expected, cache, claims.iat),
		{ ok: false, reason: 'EAUTH' },
	);

	// Bit-flipped signature bytes
	const [payloadB64, sigB64] = proof.split('.');
	const flippedSig = sigB64.slice(0, -2) + (sigB64.endsWith('AA') ? 'BB' : 'AA');
	assertEquals(
		await verifyDeviceProof(`${payloadB64}.${flippedSig}`, spkiB64, expected, cache, claims.iat),
		{ ok: false, reason: 'EAUTH' },
	);

	// None of the failed verifications should have poisoned the JTI cache
	const validRes = await verifyDeviceProof(proof, spkiB64, expected, cache, claims.iat);
	assertEquals(validRes.ok, true);
});

Deno.test('device_proof: clock skew enforcement (+/- DEVICE_PROOF_MAX_SKEW_SEC)', async () => {
	const { keyPair, spkiB64 } = await generateP256KeyPair();
	const cache = new JtiReplayCache();
	const nowSec = 1_700_000_000;

	// Exact +60s boundary succeeds
	const plusBoundary = makeClaims({ iat: nowSec + DEVICE_PROOF_MAX_SKEW_SEC });
	const resPlusOk = await verifyDeviceProof(
		await signClaims(keyPair.privateKey, plusBoundary),
		spkiB64,
		makeExpectedMeta(plusBoundary),
		cache,
		nowSec,
	);
	assertEquals(resPlusOk.ok, true);

	// Exact -60s boundary succeeds
	const minusBoundary = makeClaims({ iat: nowSec - DEVICE_PROOF_MAX_SKEW_SEC });
	const resMinusOk = await verifyDeviceProof(
		await signClaims(keyPair.privateKey, minusBoundary),
		spkiB64,
		makeExpectedMeta(minusBoundary),
		cache,
		nowSec,
	);
	assertEquals(resMinusOk.ok, true);

	// +61s future skew fails with ETIMESYNC
	const futureSkew = makeClaims({ iat: nowSec + DEVICE_PROOF_MAX_SKEW_SEC + 1 });
	assertEquals(
		await verifyDeviceProof(
			await signClaims(keyPair.privateKey, futureSkew),
			spkiB64,
			makeExpectedMeta(futureSkew),
			cache,
			nowSec,
		),
		{ ok: false, reason: 'ETIMESYNC' },
	);

	// -61s past skew fails with ETIMESYNC
	const pastSkew = makeClaims({ iat: nowSec - DEVICE_PROOF_MAX_SKEW_SEC - 1 });
	assertEquals(
		await verifyDeviceProof(
			await signClaims(keyPair.privateKey, pastSkew),
			spkiB64,
			makeExpectedMeta(pastSkew),
			cache,
			nowSec,
		),
		{ ok: false, reason: 'ETIMESYNC' },
	);
});

Deno.test('device_proof: JTI replay returns EREPLAY and cache bounds/eviction work properly', async () => {
	const { keyPair, spkiB64 } = await generateP256KeyPair();
	const cache = new JtiReplayCache();
	const claims = makeClaims();
	const proof = await signClaims(keyPair.privateKey, claims);
	const expected = makeExpectedMeta(claims);

	// First verification succeeds
	const first = await verifyDeviceProof(proof, spkiB64, expected, cache, claims.iat);
	assertEquals(first.ok, true);

	// Immediate replay fails with EREPLAY
	const replay = await verifyDeviceProof(proof, spkiB64, expected, cache, claims.iat + 1);
	assertEquals(replay, { ok: false, reason: 'EREPLAY' });

	// Different device ID with same JTI is NOT a replay
	const otherDevClaims = { ...claims, dev: 'device-unit-test-02' };
	const otherDevProof = await signClaims(keyPair.privateKey, otherDevClaims);
	const otherDevRes = await verifyDeviceProof(
		otherDevProof,
		spkiB64,
		makeExpectedMeta(otherDevClaims),
		cache,
		claims.iat,
	);
	assertEquals(otherDevRes.ok, true);

	// Direct JtiReplayCache eviction and bounding tests
	const smallCache = new JtiReplayCache(3);
	assertEquals(smallCache.checkAndRecord('d:k1', 100, 10), true); // expires 110
	assertEquals(smallCache.checkAndRecord('d:k2', 100, 30), true); // expires 130
	assertEquals(smallCache.checkAndRecord('d:k3', 100, 30), true); // expires 130

	// Still active at t=105
	assertEquals(smallCache.checkAndRecord('d:k1', 105, 10), false);

	// At t=115, k1 is expired; inserting k4 prunes k1 without evicting active k2/k3
	assertEquals(smallCache.checkAndRecord('d:k4', 115, 30), true);
	assertEquals(smallCache.checkAndRecord('d:k2', 115, 30), false);
	assertEquals(smallCache.checkAndRecord('d:k3', 115, 30), false);

	// Inserting k5 when all 3 entries (k2, k3, k4) are still active evicts oldest (k2)
	assertEquals(smallCache.checkAndRecord('d:k5', 115, 30), true);
	// k2 was evicted so it can be recorded again (evicting k3)
	assertEquals(smallCache.checkAndRecord('d:k2', 115, 30), true);
	// k4 and k5 remain cached
	assertEquals(smallCache.checkAndRecord('d:k4', 115, 30), false);
	assertEquals(smallCache.checkAndRecord('d:k5', 115, 30), false);

	// clear() empties all entries
	smallCache.clear();
	assertEquals(smallCache.checkAndRecord('d:k4', 115, 30), true);
});

Deno.test('device_proof: malformed/bad SPKI public keys are rejected', async () => {
	const { spkiB64: validEcdsa } = await generateP256KeyPair();
	const ecdhKp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
	const validEcdh = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('spki', ecdhKp.publicKey)));
	const p384Kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, ['sign', 'verify']);
	const p384Spki = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('spki', p384Kp.publicKey)));

	assertEquals(await isValidP256SpkiPublicKey(validEcdsa), true);
	assertEquals(await isValidP256EcdhSpkiPublicKey(validEcdh), true);

	const badKeys: unknown[] = [
		'',
		null,
		undefined,
		12345,
		{},
		'short-key',
		'A'.repeat(257),
		'!!!not-valid-base64url!!!'.repeat(4),
		encodeBase64Url(crypto.getRandomValues(new Uint8Array(91))),
		p384Spki,
	];

	for (const bad of badKeys) {
		assertEquals(await isValidP256SpkiPublicKey(bad), false);
		assertEquals(await isValidP256EcdhSpkiPublicKey(bad), false);
	}

	// Verification with malformed SPKI key returns EAUTH
	const { keyPair } = await generateP256KeyPair();
	const claims = makeClaims();
	const proof = await signClaims(keyPair.privateKey, claims);
	const res = await verifyDeviceProof(
		proof,
		'not-a-valid-spki-key',
		makeExpectedMeta(claims),
		new JtiReplayCache(),
		claims.iat,
	);
	assertEquals(res, { ok: false, reason: 'EAUTH' });
});

Deno.test('device_proof: missing and malformed proof headers return null / EPROTO', async () => {
	const { spkiB64 } = await generateP256KeyPair();
	const cache = new JtiReplayCache();
	const validSig64 = encodeBase64Url(new Uint8Array(64));
	const baseClaims = makeClaims();
	const expected = makeExpectedMeta(baseClaims);

	const encodePayload = (obj: unknown) => encodeBase64Url(utfenc.encode(JSON.stringify(obj)));

	const malformedHeaders = [
		'',
		'too.short',
		'a'.repeat(4097),
		'nodotatall'.repeat(6),
		'three.dots.here.' + validSig64,
		'.' + validSig64,
		encodePayload(baseClaims) + '.',
		'***bad-b64***.' + validSig64,
		encodePayload(baseClaims) + '.' + encodeBase64Url(new Uint8Array(63)), // wrong sig length
		encodePayload(baseClaims) + '.' + encodeBase64Url(new Uint8Array(65)), // wrong sig length
		encodeBase64Url(utfenc.encode('{not-json')) + '.' + validSig64,
		encodePayload({ ...baseClaims, v: 2 }) + '.' + validSig64,
		encodePayload({ ...baseClaims, dev: 'short' }) + '.' + validSig64, // < 8 chars
		encodePayload({ ...baseClaims, dev: 'bad dev!@#' }) + '.' + validSig64,
		encodePayload({ ...baseClaims, jti: 'short' }) + '.' + validSig64, // < 12 chars
		encodePayload({ ...baseClaims, jti: 'bad jti!@#$%^&*()' }) + '.' + validSig64,
		encodePayload({ ...baseClaims, iat: '1700000000' }) + '.' + validSig64,
		encodePayload({ ...baseClaims, iat: Number.NaN }) + '.' + validSig64,
		encodePayload({ ...baseClaims, op: 123 }) + '.' + validSig64,
		encodePayload({ ...baseClaims, htm: null }) + '.' + validSig64,
		encodePayload({ ...baseClaims, htu: undefined }) + '.' + validSig64,
		encodePayload({ ...baseClaims, bhash: 42 }) + '.' + validSig64,
	];

	for (const header of malformedHeaders) {
		assertEquals(parseDeviceProofHeader(header), null);
		const res = await verifyDeviceProof(header, spkiB64, expected, cache, baseClaims.iat);
		assertEquals(res, { ok: false, reason: 'EPROTO' });
	}
});

Deno.test('device_proof: request proof meta WeakMap and vault admin HMAC step-up verification', () => {
	const headers = new Headers();
	assertEquals(getRequestProofMeta(undefined), undefined);
	assertEquals(getRequestProofMeta(headers), undefined);

	const meta: RequestProofMeta = {
		method: 'POST',
		pathname: '/tid.dly',
		op: 'device_revoke',
		bodyHash: computeBodySha256B64Url('body'),
	};
	attachRequestProofMeta(headers, meta);
	assertEquals(getRequestProofMeta(headers), meta);

	// Vault admin key validation
	const keyBytes = crypto.getRandomValues(new Uint8Array(32));
	const vaultAdminKeyB64 = encodeBase64Url(keyBytes);
	assertEquals(isValidVaultAdminKeyB64(vaultAdminKeyB64), true);
	assertEquals(isValidVaultAdminKeyB64(encodeBase64Url(new Uint8Array(16))), false);
	assertEquals(isValidVaultAdminKeyB64(''), false);
	assertEquals(isValidVaultAdminKeyB64(null), false);

	// Step-up HMAC verification
	const claims = makeClaims({ op: 'device_revoke', bhash: meta.bodyHash });
	const msg = `stepup:v1:${claims.dev}:${claims.op}:${claims.bhash}:${claims.iat}:${claims.jti}`;
	const validProof = encodeBase64Url(createHmac('sha256', keyBytes).update(msg).digest());

	assertExists(validProof);
	assertEquals(verifyVaultAdminProof(validProof, vaultAdminKeyB64, claims), true);
	assertEquals(verifyVaultAdminProof(null, vaultAdminKeyB64, claims), false);
	assertEquals(verifyVaultAdminProof('short', vaultAdminKeyB64, claims), false);
	assertEquals(
		verifyVaultAdminProof(validProof, encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))), claims),
		false,
	);
	assertEquals(verifyVaultAdminProof(validProof, vaultAdminKeyB64, { ...claims, op: 'other_op' }), false);
	assertEquals(verifyVaultAdminProof(validProof, vaultAdminKeyB64, { ...claims, jti: 'different_jti_123456' }), false);
});

Deno.test('H6: JTI skew-window replay stays rejected at +66s and expires to ETIMESYNC after +116s', async () => {
	const { keyPair, spkiB64 } = await generateP256KeyPair();
	const cache = new JtiReplayCache();
	const nowSec = 1_700_000_000;

	const claims = makeClaims({ iat: nowSec + 55 });
	const proof = await signClaims(keyPair.privateKey, claims);
	const expected = makeExpectedMeta(claims);

	// Initial verification at nowSec succeeds (skew is +55s <= 60s)
	const initial = await verifyDeviceProof(proof, spkiB64, expected, cache, nowSec);
	assertEquals(initial.ok, true);

	// Replay at nowSec + 66 must be rejected with EREPLAY (previously bypassed fixed 65s TTL)
	const replayAt66 = await verifyDeviceProof(proof, spkiB64, expected, cache, nowSec + 66);
	assertEquals(replayAt66, { ok: false, reason: 'EREPLAY' });

	// Replay at the exact upper boundary nowSec + 115 (|nowSec - iat| === 60) is still EREPLAY
	const replayAt115 = await verifyDeviceProof(proof, spkiB64, expected, cache, nowSec + 115);
	assertEquals(replayAt115, { ok: false, reason: 'EREPLAY' });

	// After nowSec + 116 (|nowSec - iat| === 61 > 60), proof is rejected as ETIMESYNC
	const afterSkew = await verifyDeviceProof(proof, spkiB64, expected, cache, nowSec + 116);
	assertEquals(afterSkew, { ok: false, reason: 'ETIMESYNC' });
});

Deno.test('H6: JTI replay cache enforces per-scope isolation against noisy-device flooding', () => {
	const nowSec = 1_700_000_000;

	// Default cache: flooding >300 JTIs for devNoisy cannot evict devVictim
	const cache = new JtiReplayCache();
	assertEquals(cache.checkAndRecord('devVictim:jti-victim-0001', nowSec, 125, 'devVictim'), true);
	for (let i = 0; i < 320; i++) {
		assertEquals(cache.checkAndRecord(`devNoisy:jti-noisy-${i}`, nowSec, 125, 'devNoisy'), true);
	}
	assertEquals(cache.checkAndRecord('devVictim:jti-victim-0001', nowSec + 1, 125, 'devVictim'), false);
	// Per-scope cap evicted devNoisy's oldest entries while retaining its newest
	assertEquals(cache.checkAndRecord('devNoisy:jti-noisy-0', nowSec + 1, 125, 'devNoisy'), true);
	assertEquals(cache.checkAndRecord('devNoisy:jti-noisy-319', nowSec + 1, 125, 'devNoisy'), false);

	// Tight global cap (300 < 320 flood): devNoisy is capped at 256 per scope so devVictim is never globally evicted
	const tightCache = new JtiReplayCache(300, 256);
	assertEquals(tightCache.checkAndRecord('devVictim:jti-victim-0002', nowSec, 125, 'devVictim'), true);
	for (let i = 0; i < 320; i++) {
		assertEquals(tightCache.checkAndRecord(`devNoisy:jti-tight-${i}`, nowSec, 125, 'devNoisy'), true);
	}
	assertEquals(tightCache.checkAndRecord('devVictim:jti-victim-0002', nowSec + 1, 125, 'devVictim'), false);
});
