import { createHash, timingSafeEqual } from 'node:crypto';
import { decodeBase64, encodeBase64 } from '@std/encoding/base64';
import { encodeBase64Url } from '@std/encoding/base64url';
import type { Datastore, Wiki, WikiTemplateRow } from '../data.d.ts';
import type { ProxyMode, RequestProxyMeta } from '../proxy.ts';
import { normalizeRateLimitIp, resolveClientIpFromHeaders } from '../proxy.ts';
import type { PairingIpRateLimiter } from './pairing.ts';
import {
	computeBodySha256B64Url,
	type DeviceProofClaims,
	isValidVaultAdminKeyB64,
	type JtiReplayCache,
	verifyVaultAdminProof,
} from '../device_proof.ts';
import type { SseBroker } from '../sse.ts';
import type { VapidKeys } from '../webpush.ts';
import type { DnsResolverFn } from '../watcher_runner.ts';

export const utfenc = new TextEncoder();
export const utfdec = new TextDecoder();

export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
export const DEVICE_SECRET_MIN_LEN = 16;
export const DEVICE_SECRET_MAX_LEN = 256;
export const MAX_DEVICE_META_CT_BYTES = 2048;
export const DEVICE_LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;
export const MAX_KEY_ENVELOPE_BYTES = 32768;
export const MAX_PRF_SLOTS = 8;
export const MAX_PRF_LABEL_CT_BYTES = 256;
const PRF_SLOT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PRF_TRANSPORT_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_AUTHCODE_LENGTH = 512;

export class BodyTooLargeError extends Error {}
export class BodyReadTimeoutError extends Error {}
export class BodyConcurrencyLimitError extends Error {}

export const DEFAULT_BODY_READ_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_INFLIGHT_BODY_BYTES = 128 * 1024 * 1024;

export class InflightBodyBudget {
	#inFlightBytes = 0;
	readonly maxBytes: number;

	constructor(maxBytes = DEFAULT_MAX_INFLIGHT_BODY_BYTES) {
		this.maxBytes = Math.max(1, Math.floor(maxBytes));
	}

	get inFlightBytes(): number {
		return this.#inFlightBytes;
	}

	tryAcquire(bytes: number): boolean {
		const n = Math.max(0, Math.floor(bytes));
		if (n === 0) return true;
		if (this.#inFlightBytes + n > this.maxBytes) return false;
		this.#inFlightBytes += n;
		return true;
	}

	release(bytes: number): void {
		const n = Math.max(0, Math.floor(bytes));
		this.#inFlightBytes = Math.max(0, this.#inFlightBytes - n);
	}
}

export const defaultInflightBodyBudget = new InflightBodyBudget();

export interface ReadBodyOptions {
	timeoutMs?: number;
	budget?: InflightBodyBudget;
}

export interface RateLimitCheckResult {
	allowed: boolean;
	remaining: number;
	retryAfterSeconds: number;
}

/**
 * Fixed-window per-IP rate limiter with IPv6 /64 normalization,
 * prune-expired-first cleanup, and true LRU eviction.
 */
export class IpWindowRateLimiter {
	#buckets = new Map<string, { count: number; resetAt: number }>();
	readonly maxRequests: number;
	readonly windowMs: number;
	readonly maxKeys: number;

	constructor(maxRequests: number, windowMs: number, maxKeys = 4096) {
		this.maxRequests = Math.max(1, Math.floor(maxRequests));
		this.windowMs = Math.max(1, Math.floor(windowMs));
		this.maxKeys = Math.max(1, Math.floor(maxKeys));
	}

	#normalizeKey(rawIp: string): string {
		const trimmed = typeof rawIp === 'string' ? rawIp.trim() : '';
		return normalizeRateLimitIp(trimmed) || (trimmed === 'local' ? 'local' : 'invalid');
	}

	#ensureCapacity(nowMs: number): void {
		if (this.#buckets.size < this.maxKeys) return;
		for (const [k, bucket] of this.#buckets) {
			if (bucket.resetAt <= nowMs) {
				this.#buckets.delete(k);
			}
		}
		while (this.#buckets.size >= this.maxKeys) {
			let evictKey: string | undefined;
			for (const [k, bucket] of this.#buckets) {
				if (bucket.count < this.maxRequests) {
					evictKey = k;
					break;
				}
			}
			if (evictKey === undefined) {
				evictKey = this.#buckets.keys().next().value;
			}
			if (evictKey === undefined) break;
			this.#buckets.delete(evictKey);
		}
	}

	/**
	 * Checks limit and consumes one request if allowed.
	 */
	check(rawIp: string, nowMs = Date.now()): RateLimitCheckResult {
		const key = this.#normalizeKey(rawIp);
		const existing = this.#buckets.get(key);
		if (existing) {
			// Refresh LRU order via delete + re-insert
			this.#buckets.delete(key);
			if (existing.resetAt <= nowMs) {
				this.#buckets.set(key, { count: 1, resetAt: nowMs + this.windowMs });
				return {
					allowed: true,
					remaining: Math.max(0, this.maxRequests - 1),
					retryAfterSeconds: 0,
				};
			}
			if (existing.count >= this.maxRequests) {
				this.#buckets.set(key, existing);
				const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000));
				return { allowed: false, remaining: 0, retryAfterSeconds };
			}
			existing.count++;
			this.#buckets.set(key, existing);
			return {
				allowed: true,
				remaining: Math.max(0, this.maxRequests - existing.count),
				retryAfterSeconds: 0,
			};
		}
		this.#ensureCapacity(nowMs);
		this.#buckets.set(key, { count: 1, resetAt: nowMs + this.windowMs });
		return {
			allowed: true,
			remaining: Math.max(0, this.maxRequests - 1),
			retryAfterSeconds: 0,
		};
	}

	allow(rawIp: string, nowMs = Date.now()): boolean {
		return this.check(rawIp, nowMs).allowed;
	}

	/**
	 * Read-only check whether the IP is currently rate-limited (does not increment count).
	 */
	isLimited(rawIp: string, nowMs = Date.now()): { limited: boolean; remaining: number; retryAfterSeconds: number } {
		const key = this.#normalizeKey(rawIp);
		const existing = this.#buckets.get(key);
		if (!existing) {
			return { limited: false, remaining: this.maxRequests, retryAfterSeconds: 0 };
		}
		if (existing.resetAt <= nowMs) {
			this.#buckets.delete(key);
			return { limited: false, remaining: this.maxRequests, retryAfterSeconds: 0 };
		}
		if (existing.count >= this.maxRequests) {
			const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000));
			return { limited: true, remaining: 0, retryAfterSeconds };
		}
		return {
			limited: false,
			remaining: Math.max(0, this.maxRequests - existing.count),
			retryAfterSeconds: 0,
		};
	}

	/**
	 * Records an event (such as an auth failure) against the IP window.
	 */
	record(rawIp: string, nowMs = Date.now()): RateLimitCheckResult {
		const key = this.#normalizeKey(rawIp);
		const existing = this.#buckets.get(key);
		if (existing) {
			this.#buckets.delete(key);
			if (existing.resetAt <= nowMs) {
				const bucket = { count: 1, resetAt: nowMs + this.windowMs };
				this.#buckets.set(key, bucket);
				return {
					allowed: bucket.count < this.maxRequests,
					remaining: Math.max(0, this.maxRequests - bucket.count),
					retryAfterSeconds: bucket.count >= this.maxRequests ? Math.max(1, Math.ceil(this.windowMs / 1000)) : 0,
				};
			}
			existing.count++;
			this.#buckets.set(key, existing);
			const limited = existing.count >= this.maxRequests;
			return {
				allowed: !limited,
				remaining: Math.max(0, this.maxRequests - existing.count),
				retryAfterSeconds: limited ? Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)) : 0,
			};
		}
		this.#ensureCapacity(nowMs);
		const bucket = { count: 1, resetAt: nowMs + this.windowMs };
		this.#buckets.set(key, bucket);
		return {
			allowed: bucket.count < this.maxRequests,
			remaining: Math.max(0, this.maxRequests - bucket.count),
			retryAfterSeconds: bucket.count >= this.maxRequests ? Math.max(1, Math.ceil(this.windowMs / 1000)) : 0,
		};
	}

	reset(rawIp: string): void {
		this.#buckets.delete(this.#normalizeKey(rawIp));
	}

	clear(): void {
		this.#buckets.clear();
	}

	get size(): number {
		return this.#buckets.size;
	}
}

export interface DefaultAppFile {
	etag: string;
	rawsize: number;
	ctype: string;
	body: Uint8Array;
	rawBody?: Uint8Array;
}

export interface ServerContext {
	readonly db: Datastore;
	readonly dbPath?: string;
	readonly startedAt: number;
	readonly adminpwsalt: Uint8Array;
	readonly adminpwhash: Uint8Array;
	readonly basepath: string;
	readonly effectiveBasepath: string;
	readonly vapidSubject: string;
	readonly trustProxy: boolean;
	readonly trustProxyHops: number;
	readonly proxyMode: ProxyMode;
	readonly trustForwardedHost: boolean;
	readonly trustForwardedPrefix: boolean;
	readonly trustedProxyIps: readonly string[];
	readonly strictHostRouting: boolean;
	readonly disableAdmin: boolean;
	readonly adminHost: string | null;
	readonly maxBodyBytes: number;
	readonly corsOrigin: string;
	readonly corsUsesOrigin: boolean;
	readonly corsMode: 'same-origin' | 'wildcard' | 'allowlist';
	readonly corsAllowedOrigins: readonly string[];
	readonly requestMeta?: RequestProxyMeta;
	readonly domainWiki?: Wiki | null;
	readonly sseBroker: SseBroker;
	readonly jtiReplayCache: JtiReplayCache;
	readonly pairingRateLimiter: PairingIpRateLimiter;
	readonly defaultAppFiles: Map<string, DefaultAppFile>;
	defaultAppVersion: string;
	envBaseTemplate: WikiTemplateRow | null;
	resolveDefaultTemplateId(): string;
	readonly pushFetchFn?: typeof fetch;
	readonly watcherFetchFn?: typeof fetch;
	readonly resolveDnsFn?: DnsResolverFn;
	readonly watcherTimeoutMs?: number;
	corsHeaders(extra?: Record<string, string>): Record<string, string>;
	preflightResp(methods: string): Response;
	ensureVapidKeys(): Promise<VapidKeys>;
	checkDeviceAuth(
		wiki: Wiki,
		data?: Record<string, unknown>,
		headers?: Headers,
		options?: { allowUnregistered?: boolean },
	): Promise<
		| {
			ok: true;
			deviceId?: string;
			proofClaims?: DeviceProofClaims;
			deviceRevoked?: boolean;
			wipeRequested?: boolean;
		}
		| { ok: false; response: Response }
	>;
	mintPairingTicket(token: string): { ticket: string; expiresAt: number };
	consumePairingTicket(ticket: unknown, token: string): boolean;
	isAdminVerifySaturated(): boolean;
	adminPasswordCorrect(atoken: string): Promise<boolean>;
}

export function getClientIp(
	headers: Headers | undefined,
	trustProxy: boolean,
	info?: Deno.ServeHandlerInfo,
	trustProxyHops = 1,
	options?: { proxyMode?: ProxyMode; trustedProxyIps?: readonly string[] },
): string {
	const remote = info?.remoteAddr as Deno.NetAddr | undefined;
	return resolveClientIpFromHeaders(
		headers,
		trustProxy,
		remote ? { remoteAddr: { hostname: remote.hostname } } : undefined,
		trustProxyHops,
		options,
	).ip;
}

export function normalizeBasepath(raw: string): string {
	let bp = raw.trim();
	while (bp.endsWith('/')) bp = bp.slice(0, -1);
	if (!bp) return '';
	if (!bp.startsWith('/')) bp = '/' + bp;
	return bp;
}

export function stripWeak(x: string | null): string | null {
	return x && (x.startsWith('W/') ? x.slice(2) : x);
}

export function constantTimeEqual(a: string, b: string): boolean {
	const da = createHash('sha256').update(a).digest();
	const db = createHash('sha256').update(b).digest();
	return timingSafeEqual(da, db) && a.length === b.length;
}

export function isValidAuthcode(x: unknown): x is string {
	return typeof x === 'string' && x.length > 0 && x.length <= MAX_AUTHCODE_LENGTH;
}

export function hashDeviceSecret(secret: string): string {
	return createHash('sha256').update(secret).digest('hex');
}

export function extractDeviceCredentials(
	data?: Record<string, unknown>,
	headers?: Headers,
): { deviceId: string | undefined; deviceSecret: string | undefined } {
	const headerId = headers?.get('x-tiddlypwa-device-id')?.trim();
	const bodyId = typeof data?.deviceId === 'string' ? data.deviceId.trim() : undefined;
	const headerSecret = headers?.get('x-tiddlypwa-device-secret') ?? undefined;
	const bodySecret = typeof data?.deviceSecret === 'string' ? data.deviceSecret : undefined;
	return {
		deviceId: headerId || bodyId || undefined,
		deviceSecret: headerSecret || bodySecret || undefined,
	};
}

export function extractOrigin(headers?: Headers, browserToken?: unknown): string {
	const headerClientId = headers?.get('x-client-id')?.trim();
	if (headerClientId) return headerClientId.slice(0, 128);
	if (typeof browserToken === 'string' && browserToken.trim()) {
		return browserToken.trim().slice(0, 128);
	}
	return '';
}

export function supportsEncoding(headers: Headers, enc: string): boolean {
	return !!headers.get('accept-encoding')?.split(',').find((x) => x.trim().split(';')[0] === enc);
}

export function processEtag(etag: Uint8Array, headers: Headers): [boolean, string] {
	const supportsBrotli = supportsEncoding(headers, 'br');
	return [supportsBrotli, '"' + encodeBase64Url(etag) + (supportsBrotli ? '-b' : '-x') + '"'];
}

async function readChunkWithTimeout(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	remainingMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
	if (remainingMs <= 0) {
		throw new BodyReadTimeoutError('Request body read timed out');
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const readPromise = reader.read();
		// Prevent unhandled rejection if timeout settles first and cancel later errors the stream
		readPromise.catch(() => {});
		return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
			timer = setTimeout(() => {
				reject(new BodyReadTimeoutError('Request body read timed out'));
			}, remainingMs);
			readPromise.then(resolve, reject);
		});
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

export async function readBytesBounded(
	req: Request,
	maxBytes: number,
	options?: ReadBodyOptions,
): Promise<Uint8Array> {
	const clHeader = req.headers.get('content-length');
	if (clHeader !== null) {
		const cl = Number(clHeader);
		if (Number.isFinite(cl) && cl > maxBytes) {
			await req.body?.cancel().catch(() => {});
			throw new BodyTooLargeError();
		}
	}
	if (!req.body) {
		return new Uint8Array(0);
	}
	const timeoutMs = options?.timeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS;
	const budget = options?.budget ?? defaultInflightBodyBudget;
	const deadline = Date.now() + timeoutMs;
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let acquired = 0;
	let finished = false;
	try {
		while (true) {
			const remainingMs = deadline - Date.now();
			const { done, value } = await readChunkWithTimeout(reader, remainingMs);
			if (done) {
				finished = true;
				break;
			}
			if (value && value.byteLength > 0) {
				if (total + value.byteLength > maxBytes) {
					throw new BodyTooLargeError();
				}
				if (!budget.tryAcquire(value.byteLength)) {
					throw new BodyConcurrencyLimitError('Concurrent request body buffer limit exceeded');
				}
				acquired += value.byteLength;
				total += value.byteLength;
				chunks.push(value);
			}
		}
		const buf = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			buf.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return buf;
	} finally {
		if (!finished) {
			await reader.cancel().catch(() => {});
		}
		try {
			reader.releaseLock();
		} catch (_e) {
			// ignore
		}
		if (acquired > 0) {
			budget.release(acquired);
		}
	}
}

export async function readRawAndJsonBounded(
	req: Request,
	maxBytes: number,
	options?: ReadBodyOptions,
): Promise<{ data: unknown; bodyHash: string }> {
	if (!req.body) {
		const clHeader = req.headers.get('content-length');
		if (clHeader !== null) {
			const cl = Number(clHeader);
			if (Number.isFinite(cl) && cl > maxBytes) {
				throw new BodyTooLargeError();
			}
		}
		throw new SyntaxError('Empty request body');
	}
	const buf = await readBytesBounded(req, maxBytes, options);
	const bodyHash = computeBodySha256B64Url(buf);
	const data = JSON.parse(utfdec.decode(buf));
	return { data, bodyHash };
}

export async function readJsonBounded(
	req: Request,
	maxBytes: number,
	options?: ReadBodyOptions,
): Promise<unknown> {
	const { data } = await readRawAndJsonBounded(req, maxBytes, options);
	return data;
}

export function parseDeviceEncryptedMeta(
	encMetaIv: unknown,
	encMetaCt: unknown,
	required: boolean,
): { ok: true; iv: Uint8Array | null; ct: Uint8Array | null } | { ok: false } {
	const hasIv = encMetaIv !== undefined && encMetaIv !== null;
	const hasCt = encMetaCt !== undefined && encMetaCt !== null;
	if (!hasIv && !hasCt) {
		return required ? { ok: false } : { ok: true, iv: null, ct: null };
	}
	if (!hasIv || !hasCt || typeof encMetaIv !== 'string' || typeof encMetaCt !== 'string') {
		return { ok: false };
	}
	try {
		const iv = decodeBase64(encMetaIv);
		const ct = decodeBase64(encMetaCt);
		if (iv.byteLength !== 12 || ct.byteLength < 16 || ct.byteLength > MAX_DEVICE_META_CT_BYTES) {
			return { ok: false };
		}
		return { ok: true, iv, ct };
	} catch (_e) {
		return { ok: false };
	}
}

function isValidBase64ByteLength(val: unknown, expectedBytes: number): boolean {
	if (typeof val !== 'string' || val.length === 0 || val.length > 512) return false;
	try {
		return decodeBase64(val).byteLength === expectedBytes;
	} catch (_e) {
		return false;
	}
}

function isValidBase64ByteRange(val: unknown, minBytes: number, maxBytes: number): boolean {
	if (typeof val !== 'string' || val.length === 0 || val.length > 4096) return false;
	try {
		const len = decodeBase64(val).byteLength;
		return len >= minBytes && len <= maxBytes;
	} catch (_e) {
		return false;
	}
}

function validateEnvelopeSlot(slot: unknown): { salt: string; iv: string; wrappedDek: string } | null {
	if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return null;
	const s = slot as Record<string, unknown>;
	if (typeof s.salt !== 'string' || typeof s.iv !== 'string' || typeof s.wrappedDek !== 'string') {
		return null;
	}
	if (
		!isValidBase64ByteRange(s.salt, 16, 64) ||
		!isValidBase64ByteLength(s.iv, 12) ||
		!isValidBase64ByteLength(s.wrappedDek, 48)
	) {
		return null;
	}
	return { salt: s.salt, iv: s.iv, wrappedDek: s.wrappedDek };
}

function validatePrfSlot(slot: unknown): Record<string, unknown> | null {
	if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return null;
	const s = slot as Record<string, unknown>;
	if (s.label !== undefined) return null;
	if (typeof s.slotId !== 'string' || !PRF_SLOT_ID_RE.test(s.slotId)) return null;
	if (
		typeof s.credId !== 'string' || !isValidBase64ByteRange(s.credId, 1, 1024) ||
		typeof s.prfSalt !== 'string' || !isValidBase64ByteLength(s.prfSalt, 32) ||
		typeof s.iv !== 'string' || !isValidBase64ByteLength(s.iv, 12) ||
		typeof s.wrappedDek !== 'string' || !isValidBase64ByteLength(s.wrappedDek, 48)
	) {
		return null;
	}
	if (typeof s.createdAt !== 'number' || !Number.isSafeInteger(s.createdAt) || s.createdAt < 0) {
		return null;
	}
	if (s.synced !== undefined && typeof s.synced !== 'boolean') return null;
	let transports: string[] | undefined;
	if (s.transports !== undefined) {
		if (!Array.isArray(s.transports) || s.transports.length > 8) return null;
		transports = [];
		for (const t of s.transports) {
			if (typeof t !== 'string' || !PRF_TRANSPORT_RE.test(t)) return null;
			transports.push(t);
		}
	}
	const hasLabelIv = s.labelIv !== undefined && s.labelIv !== null;
	const hasLabelCt = s.labelCt !== undefined && s.labelCt !== null;
	if (hasLabelIv !== hasLabelCt) return null;
	if (hasLabelIv) {
		if (
			typeof s.labelIv !== 'string' || !isValidBase64ByteLength(s.labelIv, 12) ||
			typeof s.labelCt !== 'string' || !isValidBase64ByteRange(s.labelCt, 16, MAX_PRF_LABEL_CT_BYTES)
		) {
			return null;
		}
	}
	const canonical: Record<string, unknown> = {
		slotId: s.slotId,
		credId: s.credId,
		prfSalt: s.prfSalt,
		iv: s.iv,
		wrappedDek: s.wrappedDek,
		createdAt: s.createdAt,
	};
	if (s.synced !== undefined) canonical.synced = s.synced;
	if (transports !== undefined) canonical.transports = transports;
	if (hasLabelIv) {
		canonical.labelIv = s.labelIv;
		canonical.labelCt = s.labelCt;
	}
	return canonical;
}

export function validateKeyEnvelopeV2(
	envelope: unknown,
): { valid: true; serialized: string; passphraseSalt: string } | { valid: false } {
	if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
		return { valid: false };
	}
	const env = envelope as Record<string, unknown>;
	if (env.version !== 2) return { valid: false };
	if (!env.kdf || typeof env.kdf !== 'object' || Array.isArray(env.kdf)) return { valid: false };
	const kdf = env.kdf as Record<string, unknown>;
	if (
		typeof kdf.m !== 'number' || !Number.isInteger(kdf.m) || kdf.m < 1024 || kdf.m > (1 << 22) ||
		typeof kdf.t !== 'number' || !Number.isInteger(kdf.t) || kdf.t < 1 || kdf.t > 100 ||
		typeof kdf.p !== 'number' || !Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > 16
	) {
		return { valid: false };
	}
	const passphraseSlot = validateEnvelopeSlot(env.passphraseSlot);
	if (!passphraseSlot) return { valid: false };
	let recoverySlot: { salt: string; iv: string; wrappedDek: string } | null = null;
	if (env.recoverySlot !== null && env.recoverySlot !== undefined) {
		recoverySlot = validateEnvelopeSlot(env.recoverySlot);
		if (!recoverySlot) return { valid: false };
	}
	let prfSlots: Record<string, unknown>[] | undefined;
	if (env.prfSlots !== undefined) {
		if (!Array.isArray(env.prfSlots) || env.prfSlots.length > MAX_PRF_SLOTS) return { valid: false };
		prfSlots = [];
		const seenSlotIds = new Set<string>();
		for (const rawSlot of env.prfSlots) {
			const cleanSlot = validatePrfSlot(rawSlot);
			if (!cleanSlot) return { valid: false };
			const sid = cleanSlot.slotId as string;
			if (seenSlotIds.has(sid)) return { valid: false };
			seenSlotIds.add(sid);
			prfSlots.push(cleanSlot);
		}
	}
	const canonical = {
		version: 2,
		kdf: {
			alg: typeof kdf.alg === 'string' && kdf.alg ? kdf.alg : 'argon2id',
			m: kdf.m,
			t: kdf.t,
			p: kdf.p,
		},
		passphraseSlot,
		recoverySlot,
		...(prfSlots !== undefined ? { prfSlots } : {}),
	};
	const serialized = JSON.stringify(canonical);
	if (utfenc.encode(serialized).byteLength > MAX_KEY_ENVELOPE_BYTES) {
		return { valid: false };
	}
	return { valid: true, serialized, passphraseSalt: passphraseSlot.salt };
}

export function parseStoredKeyEnvelope(raw: string | null | undefined): unknown {
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch (_e) {
		return null;
	}
}

export function lookupWiki(
	ctx: ServerContext,
	data: Record<string, unknown>,
	errCode: 'EAUTH' | 'EEXIST',
): { ok: true; wiki: Wiki; token: string } | { ok: false; response: Response } {
	const token = data.token;
	if (typeof token !== 'string' || !token) {
		return {
			ok: false,
			response: Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 }),
		};
	}
	const wiki = ctx.db.getWiki(token);
	if (!wiki) {
		return {
			ok: false,
			response: Response.json(
				{ error: errCode },
				{ headers: ctx.corsHeaders(), status: errCode === 'EAUTH' ? 401 : 404 },
			),
		};
	}
	return { ok: true, wiki, token };
}

export async function requireWikiAndDeviceAuth(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
	options: { allowUnregistered?: boolean } = {},
): Promise<
	| {
		ok: true;
		wiki: Wiki;
		token: string;
		authcode: string;
		deviceId?: string;
		proofClaims?: DeviceProofClaims;
		deviceRevoked?: boolean;
		wipeRequested?: boolean;
	}
	| { ok: false; response: Response }
> {
	const { authcode } = data;
	if (!isValidAuthcode(authcode)) {
		return {
			ok: false,
			response: Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 }),
		};
	}
	const found = lookupWiki(ctx, data, 'EAUTH');
	if (!found.ok) return found;
	if (found.wiki.authcode && !constantTimeEqual(authcode, found.wiki.authcode)) {
		return {
			ok: false,
			response: Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 }),
		};
	}
	const devCheck = await ctx.checkDeviceAuth(found.wiki, data, headers, options);
	if (!devCheck.ok) return devCheck;
	return {
		ok: true,
		wiki: found.wiki,
		token: found.token,
		authcode,
		deviceId: devCheck.deviceId,
		proofClaims: devCheck.proofClaims,
		deviceRevoked: devCheck.deviceRevoked,
		wipeRequested: devCheck.wipeRequested,
	};
}

export function requireVaultAdminStepUp(
	ctx: ServerContext,
	wiki: Wiki,
	data: Record<string, unknown>,
	proofClaims: DeviceProofClaims | undefined,
	headers?: Headers,
): { ok: true } | { ok: false; response: Response } {
	const stepUpHeader = headers?.get('x-tiddlypwa-vault-admin-proof')?.trim();
	if (!proofClaims) {
		return {
			ok: false,
			response: Response.json({ error: 'ESTEPUPREQUIRED' }, { headers: ctx.corsHeaders(), status: 403 }),
		};
	}
	let adminKey = wiki.vault_admin_key || null;
	if (!adminKey && isValidVaultAdminKeyB64(data.vaultAdminKey)) {
		if (!verifyVaultAdminProof(stepUpHeader, data.vaultAdminKey, proofClaims)) {
			return {
				ok: false,
				response: Response.json({ error: 'ESTEPUPREQUIRED' }, { headers: ctx.corsHeaders(), status: 403 }),
			};
		}
		ctx.db.bindWikiVaultAdminKeyIfUnset(wiki.token, data.vaultAdminKey);
		adminKey = ctx.db.getWiki(wiki.token)?.vault_admin_key || null;
	}
	if (!adminKey || !verifyVaultAdminProof(stepUpHeader, adminKey, proofClaims)) {
		return {
			ok: false,
			response: Response.json({ error: 'ESTEPUPREQUIRED' }, { headers: ctx.corsHeaders(), status: 403 }),
		};
	}
	return { ok: true };
}

export function encodeDeviceMetaFields(
	iv: Uint8Array | null | undefined,
	ct: Uint8Array | null | undefined,
): { encMetaIv: string | null; encMetaCt: string | null } {
	return {
		encMetaIv: iv ? encodeBase64(iv) : null,
		encMetaCt: ct ? encodeBase64(ct) : null,
	};
}
