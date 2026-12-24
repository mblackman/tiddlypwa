import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { decodeBase64Url, encodeBase64Url } from '@std/encoding/base64url';

const utfenc = new TextEncoder();
const utfdec = new TextDecoder();

export const DEVICE_PROOF_MAX_SKEW_SEC = 60;
export const DEVICE_PROOF_MAX_JTI_ENTRIES = 10_000;
export const DEVICE_PROOF_MAX_JTI_PER_SCOPE = 256;
export const DEVICE_PROOF_DEFAULT_JTI_TTL_SEC = DEVICE_PROOF_MAX_SKEW_SEC * 2 + 5;
const MAX_PUBKEY_CACHE_ENTRIES = 1024;
const JTI_RE = /^[A-Za-z0-9_-]{12,64}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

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

export interface RequestProofMeta {
	method: string;
	pathname: string;
	op: string;
	bodyHash: string;
}

const requestProofMetaMap = new WeakMap<Headers, RequestProofMeta>();

export function attachRequestProofMeta(headers: Headers, meta: RequestProofMeta): void {
	requestProofMetaMap.set(headers, meta);
}

export function getRequestProofMeta(headers?: Headers): RequestProofMeta | undefined {
	return headers ? requestProofMetaMap.get(headers) : undefined;
}

export function computeBodySha256B64Url(rawBody: Uint8Array | string): string {
	return encodeBase64Url(createHash('sha256').update(rawBody).digest());
}

export class JtiReplayCache {
	#entries = new Map<string, { exp: number; scope: string | undefined }>();
	#scopeEntries = new Map<string, Set<string>>();
	#maxEntries: number;
	#maxEntriesPerScope: number;

	constructor(
		maxEntries = DEVICE_PROOF_MAX_JTI_ENTRIES,
		maxEntriesPerScope = DEVICE_PROOF_MAX_JTI_PER_SCOPE,
	) {
		this.#maxEntries = Math.max(1, Math.floor(maxEntries));
		this.#maxEntriesPerScope = Math.max(1, Math.floor(maxEntriesPerScope));
	}

	#deleteKey(key: string, scope: string | undefined): void {
		this.#entries.delete(key);
		if (scope !== undefined) {
			const scopeSet = this.#scopeEntries.get(scope);
			if (scopeSet) {
				scopeSet.delete(key);
				if (scopeSet.size === 0) {
					this.#scopeEntries.delete(scope);
				}
			}
		}
	}

	/** Returns true if jti is fresh and recorded; false if already seen (replay). */
	checkAndRecord(
		key: string,
		nowSec: number,
		ttlSec = DEVICE_PROOF_DEFAULT_JTI_TTL_SEC,
		scopeKey?: string,
	): boolean {
		const existing = this.#entries.get(key);
		if (existing !== undefined) {
			if (existing.exp > nowSec) {
				return false;
			}
			this.#deleteKey(key, existing.scope);
		}

		const effectiveScope = scopeKey || undefined;

		// Enforce per-scope cap first so one noisy device/wiki cannot evict other devices' entries
		if (effectiveScope !== undefined) {
			let scopeSet = this.#scopeEntries.get(effectiveScope);
			if (scopeSet && scopeSet.size >= this.#maxEntriesPerScope) {
				for (const k of scopeSet) {
					const ent = this.#entries.get(k);
					if (!ent || ent.exp <= nowSec) {
						this.#deleteKey(k, effectiveScope);
					}
				}
				scopeSet = this.#scopeEntries.get(effectiveScope);
				while (scopeSet && scopeSet.size >= this.#maxEntriesPerScope) {
					const oldestInScope = scopeSet.values().next().value;
					if (oldestInScope === undefined) break;
					this.#deleteKey(oldestInScope, effectiveScope);
					scopeSet = this.#scopeEntries.get(effectiveScope);
				}
			}
		}

		// Enforce global cap: prune expired entries first, then evict oldest
		if (this.#entries.size >= this.#maxEntries) {
			for (const [k, ent] of this.#entries) {
				if (ent.exp <= nowSec) {
					this.#deleteKey(k, ent.scope);
				}
			}
			while (this.#entries.size >= this.#maxEntries) {
				const oldest = this.#entries.entries().next().value;
				if (oldest === undefined) break;
				this.#deleteKey(oldest[0], oldest[1].scope);
			}
		}

		this.#entries.set(key, { exp: nowSec + ttlSec, scope: effectiveScope });
		if (effectiveScope !== undefined) {
			let scopeSet = this.#scopeEntries.get(effectiveScope);
			if (!scopeSet) {
				scopeSet = new Set<string>();
				this.#scopeEntries.set(effectiveScope, scopeSet);
			}
			scopeSet.add(key);
		}
		return true;
	}

	clear(): void {
		this.#entries.clear();
		this.#scopeEntries.clear();
	}
}

const pubKeyCache = new Map<string, CryptoKey>();

export async function importP256SpkiPublicKey(spkiB64Url: string): Promise<CryptoKey | null> {
	if (typeof spkiB64Url !== 'string' || spkiB64Url.length < 64 || spkiB64Url.length > 256) {
		return null;
	}
	const cached = pubKeyCache.get(spkiB64Url);
	if (cached) return cached;
	try {
		const raw = decodeBase64Url(spkiB64Url);
		const key = await crypto.subtle.importKey(
			'spki',
			raw,
			{ name: 'ECDSA', namedCurve: 'P-256' },
			false,
			['verify'],
		);
		if (pubKeyCache.size >= MAX_PUBKEY_CACHE_ENTRIES) {
			const oldest = pubKeyCache.keys().next().value;
			if (oldest !== undefined) pubKeyCache.delete(oldest);
		}
		pubKeyCache.set(spkiB64Url, key);
		return key;
	} catch (_e) {
		return null;
	}
}

export async function isValidP256SpkiPublicKey(spkiB64Url: unknown): Promise<boolean> {
	if (typeof spkiB64Url !== 'string') return false;
	return (await importP256SpkiPublicKey(spkiB64Url)) !== null;
}

export async function isValidP256EcdhSpkiPublicKey(spkiB64Url: unknown): Promise<boolean> {
	if (typeof spkiB64Url !== 'string' || spkiB64Url.length < 64 || spkiB64Url.length > 256) {
		return false;
	}
	try {
		const raw = decodeBase64Url(spkiB64Url);
		await crypto.subtle.importKey(
			'spki',
			raw,
			{ name: 'ECDH', namedCurve: 'P-256' },
			false,
			[],
		);
		return true;
	} catch (_e) {
		return false;
	}
}

export function parseDeviceProofHeader(
	proofHeader: string,
): { payloadB64: string; sigBytes: Uint8Array; claims: DeviceProofClaims } | null {
	if (typeof proofHeader !== 'string' || proofHeader.length < 32 || proofHeader.length > 4096) {
		return null;
	}
	const dotIdx = proofHeader.indexOf('.');
	if (dotIdx <= 0 || dotIdx !== proofHeader.lastIndexOf('.')) return null;
	const payloadB64 = proofHeader.slice(0, dotIdx);
	const sigB64 = proofHeader.slice(dotIdx + 1);
	if (!payloadB64 || !sigB64) return null;
	try {
		const payloadBytes = decodeBase64Url(payloadB64);
		const sigBytes = decodeBase64Url(sigB64);
		if (sigBytes.byteLength !== 64) return null;
		const parsed = JSON.parse(utfdec.decode(payloadBytes)) as Partial<DeviceProofClaims>;
		if (
			!parsed ||
			parsed.v !== 1 ||
			typeof parsed.dev !== 'string' || !DEVICE_ID_RE.test(parsed.dev) ||
			typeof parsed.htm !== 'string' ||
			typeof parsed.htu !== 'string' ||
			typeof parsed.op !== 'string' ||
			typeof parsed.bhash !== 'string' ||
			typeof parsed.iat !== 'number' || !Number.isFinite(parsed.iat) ||
			typeof parsed.jti !== 'string' || !JTI_RE.test(parsed.jti)
		) {
			return null;
		}
		return {
			payloadB64,
			sigBytes,
			claims: parsed as DeviceProofClaims,
		};
	} catch (_e) {
		return null;
	}
}

export type VerifyDeviceProofResult =
	| { ok: true; claims: DeviceProofClaims }
	| { ok: false; reason: 'EPROTO' | 'ETIMESYNC' | 'EREPLAY' | 'EAUTH' };

export async function verifyDeviceProof(
	proofHeader: string,
	expectedPublicKeySpkiB64: string,
	expected: RequestProofMeta,
	jtiCache: JtiReplayCache,
	nowSec = Math.floor(Date.now() / 1000),
): Promise<VerifyDeviceProofResult> {
	const parsed = parseDeviceProofHeader(proofHeader);
	if (!parsed) return { ok: false, reason: 'EPROTO' };
	const { payloadB64, sigBytes, claims } = parsed;

	if (
		claims.htm.toUpperCase() !== expected.method.toUpperCase() ||
		claims.htu !== expected.pathname ||
		claims.op !== expected.op ||
		claims.bhash !== expected.bodyHash
	) {
		return { ok: false, reason: 'EAUTH' };
	}

	if (Math.abs(nowSec - claims.iat) > DEVICE_PROOF_MAX_SKEW_SEC) {
		return { ok: false, reason: 'ETIMESYNC' };
	}

	const pubKey = await importP256SpkiPublicKey(expectedPublicKeySpkiB64);
	if (!pubKey) return { ok: false, reason: 'EAUTH' };

	let sigOk = false;
	try {
		sigOk = await crypto.subtle.verify(
			{ name: 'ECDSA', hash: 'SHA-256' },
			pubKey,
			new Uint8Array(sigBytes),
			utfenc.encode(payloadB64),
		);
	} catch (_e) {
		sigOk = false;
	}
	if (!sigOk) return { ok: false, reason: 'EAUTH' };

	const jtiTtlSec = Math.max(5, claims.iat + DEVICE_PROOF_MAX_SKEW_SEC + 5 - nowSec);
	if (!jtiCache.checkAndRecord(`${claims.dev}:${claims.jti}`, nowSec, jtiTtlSec, claims.dev)) {
		return { ok: false, reason: 'EREPLAY' };
	}

	return { ok: true, claims };
}

export function isValidVaultAdminKeyB64(key: unknown): key is string {
	if (typeof key !== 'string' || key.length < 40 || key.length > 64) return false;
	try {
		return decodeBase64Url(key).byteLength === 32;
	} catch (_e) {
		return false;
	}
}

export function verifyVaultAdminProof(
	proofHeader: string | null | undefined,
	vaultAdminKeyB64: string,
	claims: DeviceProofClaims,
): boolean {
	if (typeof proofHeader !== 'string' || proofHeader.length < 32 || proofHeader.length > 128) {
		return false;
	}
	try {
		const keyBytes = decodeBase64Url(vaultAdminKeyB64);
		if (keyBytes.byteLength !== 32) return false;
		const msg = `stepup:v1:${claims.dev}:${claims.op}:${claims.bhash}:${claims.iat}:${claims.jti}`;
		const expected = createHmac('sha256', keyBytes).update(msg).digest();
		const actual = decodeBase64Url(proofHeader.trim());
		if (actual.byteLength !== expected.byteLength) return false;
		return timingSafeEqual(expected, actual);
	} catch (_e) {
		return false;
	}
}
