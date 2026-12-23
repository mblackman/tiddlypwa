import { createHmac } from 'node:crypto';
import { decodeBase64Url, encodeBase64Url } from '@std/encoding/base64url';
import { computeBodySha256B64Url, type DeviceProofClaims } from './device_proof.ts';
import type { TiddlyPWASyncApp } from './app.ts';

const utfenc = new TextEncoder();

export interface TestDeviceIdentity {
	deviceId: string;
	keyPair: CryptoKeyPair;
	publicKey: string;
	vaultAdminKey: string;
}

export async function createTestDeviceIdentity(
	deviceId = 'test-dev-' + encodeBase64Url(crypto.getRandomValues(new Uint8Array(8))),
	vaultAdminKey = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32))),
): Promise<TestDeviceIdentity> {
	const keyPair = await crypto.subtle.generateKey(
		{ name: 'ECDSA', namedCurve: 'P-256' },
		false,
		['sign', 'verify'],
	);
	const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
	return {
		deviceId,
		keyPair,
		publicKey: encodeBase64Url(new Uint8Array(spki)),
		vaultAdminKey,
	};
}

export async function buildTestDeviceHeaders(
	identity: TestDeviceIdentity,
	opts: {
		method: string;
		pathname: string;
		op: string;
		bodyStr?: string;
		includeStepUp?: boolean;
		iatOffsetSec?: number;
	},
): Promise<{ headers: Record<string, string>; claims: DeviceProofClaims }> {
	const bhash = opts.bodyStr ? computeBodySha256B64Url(opts.bodyStr) : '';
	const claims: DeviceProofClaims = {
		v: 1,
		dev: identity.deviceId,
		htm: opts.method.toUpperCase(),
		htu: opts.pathname,
		op: opts.op,
		bhash,
		iat: Math.floor(Date.now() / 1000) + (opts.iatOffsetSec || 0),
		jti: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
	};
	const payloadB64 = encodeBase64Url(utfenc.encode(JSON.stringify(claims)));
	const sigBuf = await crypto.subtle.sign(
		{ name: 'ECDSA', hash: 'SHA-256' },
		identity.keyPair.privateKey,
		utfenc.encode(payloadB64),
	);
	const proof = `${payloadB64}.${encodeBase64Url(new Uint8Array(sigBuf))}`;
	const headers: Record<string, string> = {
		'X-TiddlyPWA-Device-Id': identity.deviceId,
		'X-TiddlyPWA-Device-Proof': proof,
	};
	if (opts.includeStepUp) {
		const msg = `stepup:v1:${claims.dev}:${claims.op}:${claims.bhash}:${claims.iat}:${claims.jti}`;
		const mac = createHmac('sha256', decodeBase64Url(identity.vaultAdminKey)).update(msg).digest();
		headers['X-TiddlyPWA-Vault-Admin-Proof'] = encodeBase64Url(mac);
	}
	return { headers, claims };
}

export async function postSignedRpc(
	app: TiddlyPWASyncApp,
	identity: TestDeviceIdentity,
	payload: Record<string, unknown>,
	opts: {
		url?: string;
		extraHeaders?: Record<string, string>;
		includeStepUp?: boolean;
		iatOffsetSec?: number;
	} = {},
): Promise<Response> {
	const url = opts.url || 'http://localhost/tid.dly';
	const pathname = new URL(url).pathname;
	const fullPayload: Record<string, unknown> = {
		tiddlypwa: 1,
		...payload,
		...(opts.includeStepUp && payload.vaultAdminKey === undefined ? { vaultAdminKey: identity.vaultAdminKey } : {}),
	};
	const bodyStr = JSON.stringify(fullPayload);
	const { headers } = await buildTestDeviceHeaders(identity, {
		method: 'POST',
		pathname,
		op: String(payload.op || ''),
		bodyStr,
		includeStepUp: opts.includeStepUp,
		iatOffsetSec: opts.iatOffsetSec,
	});
	return await app.handle(
		new Request(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...headers,
				...(opts.extraHeaders || {}),
			},
			body: bodyStr,
		}),
	);
}

export async function registerTestDevice(
	app: TiddlyPWASyncApp,
	token: string,
	authcode: string,
	identity?: TestDeviceIdentity,
	opts: { pairingTicket?: string; url?: string } = {},
): Promise<TestDeviceIdentity> {
	const id = identity || (await createTestDeviceIdentity());
	const resp = await postSignedRpc(
		app,
		id,
		{
			op: 'device_register',
			token,
			authcode,
			deviceId: id.deviceId,
			publicKey: id.publicKey,
			vaultAdminKey: id.vaultAdminKey,
			...(opts.pairingTicket ? { pairingTicket: opts.pairingTicket } : {}),
		},
		{ url: opts.url },
	);
	if (!resp.ok) {
		throw new Error(`registerTestDevice failed (${resp.status}): ${await resp.text()}`);
	}
	return id;
}
