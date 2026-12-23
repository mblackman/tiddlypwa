/**
 * Client-side WebCrypto helpers for:
 * - Non-extractable ECDSA P-256 device identity & 1-RTT body-bound PoP (`X-TiddlyPWA-Device-Proof`)
 * - Non-persisted `vaultAdminKey` HKDF derivation & server-enforced step-up MAC (`X-TiddlyPWA-Vault-Admin-Proof`)
 * - E2EE Ephemeral ECDH P-256 device-to-device pairing + 6-digit SAS derivation
 */

import { b64dec, b64urlEnc } from '../shared/encoding.ts';

function b64urlDec(str: string): Uint8Array<ArrayBuffer> {
	const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
	return b64dec(padded);
}

const utfenc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : (null as unknown as TextEncoder);
const utfdec = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : (null as unknown as TextDecoder);

export interface DeviceProofClaims {
	v: 1;
	dev: string;
	htm: string;
	htu: string;
	op: string;
	bhash: string;
	iat: number;
	jti: string;
}

export interface DeviceCryptoIdentity {
	deviceId: string;
	keyPair: CryptoKeyPair;
	publicKeySpkiB64: string;
	deviceName: string;
	platform: string;
	createdAt: number;
}

export async function sha256B64Url(input: string | Uint8Array): Promise<string> {
	const bytes = typeof input === 'string' ? utfenc.encode(input) : input;
	const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
	return await b64urlEnc(new Uint8Array(digest));
}

export async function generateDeviceKeyPair(): Promise<{
	keyPair: CryptoKeyPair;
	publicKeySpkiB64: string;
}> {
	const keyPair = await crypto.subtle.generateKey(
		{ name: 'ECDSA', namedCurve: 'P-256' },
		false,
		['sign', 'verify'],
	);
	const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
	const publicKeySpkiB64 = await b64urlEnc(new Uint8Array(spki));
	return { keyPair, publicKeySpkiB64 };
}

export async function buildDeviceProofHeader(
	identity: Pick<DeviceCryptoIdentity, 'deviceId' | 'keyPair'>,
	params: {
		method: string;
		pathname: string;
		op: string;
		bodyStr?: string;
		clockOffsetMs?: number;
	},
): Promise<{ header: string; claims: DeviceProofClaims }> {
	const bhash = params.bodyStr ? await sha256B64Url(params.bodyStr) : '';
	const jti = await b64urlEnc(crypto.getRandomValues(new Uint8Array(16)));
	const iat = Math.floor((Date.now() + (params.clockOffsetMs || 0)) / 1000);
	const claims: DeviceProofClaims = {
		v: 1,
		dev: identity.deviceId,
		htm: params.method.toUpperCase(),
		htu: params.pathname,
		op: params.op,
		bhash,
		iat,
		jti,
	};
	const payloadB64 = await b64urlEnc(utfenc.encode(JSON.stringify(claims)));
	const sigBuf = await crypto.subtle.sign(
		{ name: 'ECDSA', hash: 'SHA-256' },
		identity.keyPair.privateKey,
		utfenc.encode(payloadB64),
	);
	const sigB64 = await b64urlEnc(new Uint8Array(sigBuf));
	return {
		header: `${payloadB64}.${sigB64}`,
		claims,
	};
}

export async function deriveVaultAdminKeyB64(
	basebits: Uint8Array<ArrayBuffer>,
	_wikiSalt?: Uint8Array<ArrayBuffer> | null,
): Promise<string> {
	const ikm = await crypto.subtle.importKey('raw', basebits, 'HKDF', false, ['deriveBits']);
	const salt = utfenc.encode('tiddlypwa:vault-admin-salt:v2');
	const bits = await crypto.subtle.deriveBits(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt,
			info: utfenc.encode('tiddlypwa:vault-admin:v2'),
		},
		ikm,
		256,
	);
	const raw = new Uint8Array(bits);
	try {
		return await b64urlEnc(raw);
	} finally {
		raw.fill(0);
	}
}

export async function buildVaultAdminProofHeader(
	vaultAdminKeyB64: string,
	claims: DeviceProofClaims,
): Promise<string> {
	const keyBytes = b64urlDec(vaultAdminKeyB64);
	try {
		const hmacKey = await crypto.subtle.importKey(
			'raw',
			keyBytes,
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign'],
		);
		const msg = `stepup:v1:${claims.dev}:${claims.op}:${claims.bhash}:${claims.iat}:${claims.jti}`;
		const sig = await crypto.subtle.sign('HMAC', hmacKey, utfenc.encode(msg));
		return await b64urlEnc(new Uint8Array(sig));
	} finally {
		keyBytes.fill(0);
	}
}

// --- E2EE Ephemeral ECDH P-256 Device-to-Device Pairing ---

export async function generateEphemeralEcdhKeyPair(): Promise<{
	keyPair: CryptoKeyPair;
	publicKeySpkiB64: string;
}> {
	const keyPair = await crypto.subtle.generateKey(
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		['deriveBits'],
	);
	const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
	const publicKeySpkiB64 = await b64urlEnc(new Uint8Array(spki));
	return { keyPair, publicKeySpkiB64 };
}

export async function derivePairingKeyAndSas(params: {
	myPrivateKey: CryptoKey;
	peerPublicKeySpkiB64: string;
	sessionId: string;
	qrSecretB64?: string | null;
}): Promise<{ aesKey: CryptoKey; sasCode: string }> {
	const peerPubBytes = b64urlDec(params.peerPublicKeySpkiB64);
	const peerPubKey = await crypto.subtle.importKey(
		'spki',
		peerPubBytes,
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		[],
	);
	const sharedBits = new Uint8Array(
		await crypto.subtle.deriveBits({ name: 'ECDH', public: peerPubKey }, params.myPrivateKey, 256),
	);
	try {
		const qrBytes = params.qrSecretB64 ? b64urlDec(params.qrSecretB64) : new Uint8Array(0);
		const combined = new Uint8Array(sharedBits.byteLength + qrBytes.byteLength);
		combined.set(sharedBits, 0);
		if (qrBytes.byteLength > 0) combined.set(qrBytes, sharedBits.byteLength);
		const ikm = await crypto.subtle.importKey('raw', combined, 'HKDF', false, ['deriveKey', 'deriveBits']);
		combined.fill(0);
		const salt = utfenc.encode(`tiddlypwa:pair-salt:v1:${params.sessionId}`);
		const aesKey = await crypto.subtle.deriveKey(
			{ name: 'HKDF', hash: 'SHA-256', salt, info: utfenc.encode('tiddlypwa:pair-aes:v1') },
			ikm,
			{ name: 'AES-GCM', length: 256 },
			false,
			['encrypt', 'decrypt'],
		);
		const sasBits = new Uint8Array(
			await crypto.subtle.deriveBits(
				{ name: 'HKDF', hash: 'SHA-256', salt, info: utfenc.encode('tiddlypwa:pair-sas:v1') },
				ikm,
				32,
			),
		);
		const num = ((sasBits[0] << 24) | (sasBits[1] << 16) | (sasBits[2] << 8) | sasBits[3]) >>> 0;
		const six = String(num % 1_000_000).padStart(6, '0');
		return { aesKey, sasCode: `${six.slice(0, 3)}-${six.slice(3)}` };
	} finally {
		sharedBits.fill(0);
	}
}

export async function encryptPairingPayload(
	aesKey: CryptoKey,
	aadStr: string,
	payload: Record<string, unknown>,
): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv, additionalData: utfenc.encode(aadStr) },
			aesKey,
			utfenc.encode(JSON.stringify(payload)),
		),
	);
	const out = new Uint8Array(12 + ct.byteLength);
	out.set(iv, 0);
	out.set(ct, 12);
	return await b64urlEnc(out);
}

export async function decryptPairingPayload(
	aesKey: CryptoKey,
	aadStr: string,
	encPayloadB64: string,
): Promise<Record<string, unknown>> {
	const raw = b64urlDec(encPayloadB64);
	if (raw.byteLength < 13) throw new Error('Invalid pairing payload');
	const iv = raw.subarray(0, 12);
	const ct = raw.subarray(12);
	const pt = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv, additionalData: utfenc.encode(aadStr) },
		aesKey,
		ct,
	);
	return JSON.parse(utfdec.decode(new Uint8Array(pt))) as Record<string, unknown>;
}
