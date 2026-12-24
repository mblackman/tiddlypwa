import { encodeBase64Url } from '@std/encoding/base64url';
import {
	getRequestProofMeta,
	isValidP256EcdhSpkiPublicKey,
	isValidP256SpkiPublicKey,
	type JtiReplayCache,
	verifyDeviceProof,
} from '../device_proof.ts';
import { normalizeRateLimitIp, type ProxyMode, resolveClientIpFromHeaders } from '../proxy.ts';
import {
	constantTimeEqual,
	DEVICE_ID_RE,
	getClientIp,
	parseDeviceEncryptedMeta,
	requireVaultAdminStepUp,
	requireWikiAndDeviceAuth,
	type ServerContext,
} from './context.ts';

export const PAIRING_SESSION_TTL_MS = 180_000;
export const PAIRING_APPROVED_TTL_MS = 60_000;
export const MAX_PAIRING_ATTEMPTS = 3;
export const MAX_ACTIVE_PAIRING_SESSIONS_PER_WIKI = 3;
export const MAX_ACTIVE_TRUSTED_PAIRING_SESSIONS_PER_WIKI = MAX_ACTIVE_PAIRING_SESSIONS_PER_WIKI;
export const MAX_ACTIVE_UNAUTH_PAIRING_REQUESTS_PER_WIKI = MAX_ACTIVE_PAIRING_SESSIONS_PER_WIKI;
const MAX_ENC_PAYLOAD_BYTES = 65_536;
const SHORT_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SHORT_CODE_UNBIASED_LIMIT = Math.floor(256 / SHORT_CODE_ALPHABET.length) * SHORT_CODE_ALPHABET.length;
const HALFTOKEN_RE = /^[A-Za-z0-9_-]{21,64}$/;

const PAIRING_IP_WINDOW_MS = 60_000;
const PAIRING_IP_MAX_REQS = 25;
export const PAIRING_FLOW_B_IP_MAX_REQS = 5;
const PAIRING_IP_MAX_KEYS = 4096;
const PAIRING_EXPIRED_SWEEP_INTERVAL_MS = 60_000;

const lastExpiredSweepByDb = new WeakMap<ServerContext['db'], number>();
const activeFlowBSessionsByDb = new WeakMap<
	ServerContext['db'],
	Map<string, { sessionId: string; expiresAt: number }>
>();

function maybeSweepExpiredPairingSessions(db: ServerContext['db'], nowMs: number): void {
	const lastSweep = lastExpiredSweepByDb.get(db) ?? 0;
	if (nowMs - lastSweep >= PAIRING_EXPIRED_SWEEP_INTERVAL_MS) {
		lastExpiredSweepByDb.set(db, nowMs);
		db.deleteExpiredPairingSessions(nowMs);
	}
}

export class PairingIpRateLimiter {
	#buckets = new Map<string, number[]>();
	#maxReqs: number;
	#windowMs: number;
	#maxKeys: number;

	constructor(
		maxReqs = PAIRING_IP_MAX_REQS,
		windowMs = PAIRING_IP_WINDOW_MS,
		maxKeys = PAIRING_IP_MAX_KEYS,
	) {
		this.#maxReqs = Math.max(1, Math.floor(maxReqs));
		this.#windowMs = Math.max(1, Math.floor(windowMs));
		this.#maxKeys = Math.max(1, Math.floor(maxKeys));
	}

	/**
	 * Normalizes the client IP key and records a request if under the window limit.
	 * Uses prune-expired-first followed by true LRU eviction (via Map delete/re-insert).
	 */
	allow(rawIp: string, now = Date.now()): boolean {
		const trimmed = typeof rawIp === 'string' ? rawIp.trim() : '';
		const key = normalizeRateLimitIp(trimmed) || (trimmed === 'local' ? 'local' : 'invalid');
		const cutoff = now - this.#windowMs;
		const existing = this.#buckets.get(key);
		if (existing) {
			// Refresh LRU position via delete + re-insert
			this.#buckets.delete(key);
			const filtered = existing.filter((ts) => ts > cutoff);
			if (filtered.length >= this.#maxReqs) {
				this.#buckets.set(key, filtered);
				return false;
			}
			filtered.push(now);
			this.#buckets.set(key, filtered);
			return true;
		}
		if (this.#buckets.size >= this.#maxKeys) {
			// Prune expired buckets first without perturbing LRU order of active keys
			for (const [k, timestamps] of this.#buckets) {
				const active = timestamps.filter((ts) => ts > cutoff);
				if (active.length === 0) {
					this.#buckets.delete(k);
				} else if (active.length !== timestamps.length) {
					timestamps.length = 0;
					timestamps.push(...active);
				}
			}
			// Evict oldest unblocked entry first so throwaway IP floods cannot evict actively blocked IPs
			while (this.#buckets.size >= this.#maxKeys) {
				let evictKey: string | undefined;
				for (const [k, timestamps] of this.#buckets) {
					if (timestamps.length < this.#maxReqs) {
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
		this.#buckets.set(key, [now]);
		return true;
	}

	clear(): void {
		this.#buckets.clear();
	}

	get size(): number {
		return this.#buckets.size;
	}
}

const defaultPairingRateLimiter = new PairingIpRateLimiter();
const defaultPairingFlowBRateLimiter = new PairingIpRateLimiter(PAIRING_FLOW_B_IP_MAX_REQS, PAIRING_IP_WINDOW_MS);

function resolvePairingClientIp(
	ctx: ServerContext,
	headers?: Headers,
	info?: Deno.ServeHandlerInfo,
): string {
	const proxyCtx = ctx as ServerContext & {
		proxyMode?: ProxyMode;
		trustedProxyIps?: readonly string[];
	};
	const remote = info?.remoteAddr as Deno.NetAddr | undefined;
	return proxyCtx.proxyMode !== undefined || proxyCtx.trustedProxyIps !== undefined
		? resolveClientIpFromHeaders(
			headers,
			ctx.trustProxy,
			remote ? { remoteAddr: { hostname: remote.hostname } } : undefined,
			ctx.trustProxyHops,
			{ proxyMode: proxyCtx.proxyMode, trustedProxyIps: proxyCtx.trustedProxyIps },
		).ip
		: getClientIp(headers, ctx.trustProxy, info, ctx.trustProxyHops);
}

function normalizePairingIpKey(rawIp: string): string {
	const trimmed = typeof rawIp === 'string' ? rawIp.trim() : '';
	return normalizeRateLimitIp(trimmed) || (trimmed === 'local' ? 'local' : 'invalid');
}

function getFlowBSessionMap(db: ServerContext['db']): Map<string, { sessionId: string; expiresAt: number }> {
	let map = activeFlowBSessionsByDb.get(db);
	if (!map) {
		map = new Map();
		activeFlowBSessionsByDb.set(db, map);
	}
	return map;
}

export function checkPairingIpRateLimit(
	ctx: ServerContext,
	headers?: Headers,
	info?: Deno.ServeHandlerInfo,
): boolean {
	const limiter = (ctx as { pairingRateLimiter?: PairingIpRateLimiter }).pairingRateLimiter ??
		defaultPairingRateLimiter;
	return limiter.allow(resolvePairingClientIp(ctx, headers, info));
}

function checkFlowBCreateIpRateLimit(
	ctx: ServerContext,
	rawIp: string,
): boolean {
	const limiter = (ctx as { pairingFlowBRateLimiter?: PairingIpRateLimiter }).pairingFlowBRateLimiter ??
		defaultPairingFlowBRateLimiter;
	return limiter.allow(rawIp);
}

export function resetPairingRateLimiterForTest(): void {
	defaultPairingRateLimiter.clear();
	defaultPairingFlowBRateLimiter.clear();
}

function generateShortCode(): string {
	let out = '';
	const buf = new Uint8Array(16);
	while (out.length < 8) {
		crypto.getRandomValues(buf);
		for (let i = 0; i < buf.length && out.length < 8; i++) {
			if (buf[i] < SHORT_CODE_UNBIASED_LIMIT) {
				out += SHORT_CODE_ALPHABET[buf[i] % SHORT_CODE_ALPHABET.length];
			}
		}
	}
	return out;
}

export function normalizeShortCode(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
	return clean.length === 8 ? clean : null;
}

export function formatShortCode(code: string): string {
	return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

function lookupWikiByHalftoken(ctx: ServerContext, halftoken: unknown) {
	if (typeof halftoken !== 'string' || !HALFTOKEN_RE.test(halftoken)) return null;
	const wiki = ctx.db.getWikiByPrefix(halftoken);
	if (!wiki) return null;
	const expectedHalf = wiki.token.slice(0, Math.floor(wiki.token.length / 2));
	if (!constantTimeEqual(halftoken, expectedHalf)) return null;
	return wiki;
}

function isTargetDeviceConflict(
	ctx: ServerContext,
	token: string,
	deviceIdB: string,
	devicePubB: string,
): boolean {
	const existing = ctx.db.getWikiDevice(token, deviceIdB);
	if (!existing) return false;
	return (
		(existing.revoked_at !== null && existing.revoked_at !== undefined) ||
		!constantTimeEqual(devicePubB, existing.public_key)
	);
}

export async function handlePairingInit(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;

	const { ephPubA } = data;
	if (typeof ephPubA !== 'string' || !(await isValidP256EcdhSpkiPublicKey(ephPubA))) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const nowMs = Date.now();
	const sessionId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
	const shortCode = generateShortCode();
	const expiresAt = nowMs + PAIRING_SESSION_TTL_MS;

	const created = ctx.db.createPairingSession(
		{
			session_id: sessionId,
			token: auth.token,
			short_code: shortCode,
			flow_type: 'trusted_init',
			eph_pub_a: ephPubA,
			eph_pub_b: null,
			device_id_b: null,
			device_pub_b: null,
			device_hint: null,
			enc_payload: null,
			status: 'pending',
			created_at: nowMs,
			expires_at: expiresAt,
		},
		MAX_ACTIVE_TRUSTED_PAIRING_SESSIONS_PER_WIKI,
	);
	if (!created.ok) {
		return Response.json(
			{ error: created.reason === 'limit' ? 'ELIMIT' : 'EPROTO' },
			{ headers: ctx.corsHeaders(), status: created.reason === 'limit' ? 429 : 400 },
		);
	}
	return Response.json(
		{
			ok: true,
			sessionId,
			shortCode: formatShortCode(shortCode),
			expiresAt,
		},
		{ headers: { ...ctx.corsHeaders({ 'x-server-time': String(nowMs) }), 'cache-control': 'no-store' }, status: 200 },
	);
}

export async function handlePairingRequestCreate(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
	info?: Deno.ServeHandlerInfo,
): Promise<Response> {
	const rawIp = resolvePairingClientIp(ctx, headers, info);
	if (!checkPairingIpRateLimit(ctx, headers, info) || !checkFlowBCreateIpRateLimit(ctx, rawIp)) {
		return Response.json(
			{ error: 'ERATELIMIT' },
			{ headers: ctx.corsHeaders({ 'retry-after': '10' }), status: 429 },
		);
	}
	const wiki = lookupWikiByHalftoken(ctx, data.halftoken);
	if (!wiki) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	const { deviceIdB, devicePubB, ephPubB, deviceHint } = data;
	if (
		typeof deviceIdB !== 'string' || !DEVICE_ID_RE.test(deviceIdB) ||
		typeof devicePubB !== 'string' || !(await isValidP256SpkiPublicKey(devicePubB)) ||
		typeof ephPubB !== 'string' || !(await isValidP256EcdhSpkiPublicKey(ephPubB)) ||
		(deviceHint !== undefined && deviceHint !== null &&
			(typeof deviceHint !== 'string' || deviceHint.length > 128))
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const nowMs = Date.now();
	if (isTargetDeviceConflict(ctx, wiki.token, deviceIdB, devicePubB)) {
		return Response.json(
			{ error: 'ETARGETDEVICEREVOKED' },
			{ headers: { ...ctx.corsHeaders({ 'x-server-time': String(nowMs) }), 'cache-control': 'no-store' }, status: 409 },
		);
	}

	// Enforce max 1 active unapproved Flow B session per IP per wiki so a single IP
	// cannot occupy all wiki Flow B slots continuously.
	const ipKey = normalizePairingIpKey(rawIp);
	const flowBKey = `${wiki.token}:${ipKey}`;
	const flowBSessions = getFlowBSessionMap(ctx.db);
	const tracked = flowBSessions.get(flowBKey);
	if (tracked) {
		const activeRow = tracked.expiresAt > nowMs ? ctx.db.getPairingSession(tracked.sessionId) : undefined;
		if (
			activeRow &&
			activeRow.token === wiki.token &&
			activeRow.flow_type === 'new_device_init' &&
			activeRow.status === 'claimed' &&
			activeRow.expires_at > nowMs
		) {
			const retryAfter = String(Math.max(1, Math.ceil((activeRow.expires_at - nowMs) / 1000)));
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: ctx.corsHeaders({ 'retry-after': retryAfter }), status: 429 },
			);
		}
		flowBSessions.delete(flowBKey);
	}

	const sessionId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
	const shortCode = generateShortCode();
	const expiresAt = nowMs + PAIRING_SESSION_TTL_MS;

	const created = ctx.db.createPairingSession(
		{
			session_id: sessionId,
			token: wiki.token,
			short_code: shortCode,
			flow_type: 'new_device_init',
			eph_pub_a: null,
			eph_pub_b: ephPubB,
			device_id_b: deviceIdB,
			device_pub_b: devicePubB,
			device_hint: typeof deviceHint === 'string' ? deviceHint.trim().slice(0, 128) : null,
			enc_payload: null,
			status: 'claimed',
			created_at: nowMs,
			expires_at: expiresAt,
		},
		MAX_ACTIVE_UNAUTH_PAIRING_REQUESTS_PER_WIKI,
	);
	if (!created.ok) {
		return Response.json(
			{ error: created.reason === 'limit' ? 'ELIMIT' : 'EPROTO' },
			{ headers: ctx.corsHeaders(), status: created.reason === 'limit' ? 429 : 400 },
		);
	}
	if (flowBSessions.size >= PAIRING_IP_MAX_KEYS) {
		for (const [k, v] of flowBSessions) {
			if (v.expiresAt <= nowMs) flowBSessions.delete(k);
		}
		while (flowBSessions.size >= PAIRING_IP_MAX_KEYS) {
			const oldest = flowBSessions.keys().next().value;
			if (oldest === undefined) break;
			flowBSessions.delete(oldest);
		}
	}
	flowBSessions.set(flowBKey, { sessionId, expiresAt });
	// Pull-only by design: do NOT broadcast unsolicited SSE popup to Device A.
	return Response.json(
		{
			ok: true,
			sessionId,
			shortCode: formatShortCode(shortCode),
			expiresAt,
		},
		{ headers: { ...ctx.corsHeaders({ 'x-server-time': String(nowMs) }), 'cache-control': 'no-store' }, status: 200 },
	);
}

export async function handlePairingClaim(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
	info?: Deno.ServeHandlerInfo,
): Promise<Response> {
	if (!checkPairingIpRateLimit(ctx, headers, info)) {
		return Response.json(
			{ error: 'ERATELIMIT' },
			{ headers: ctx.corsHeaders({ 'retry-after': '10' }), status: 429 },
		);
	}
	const wiki = lookupWikiByHalftoken(ctx, data.halftoken);
	if (!wiki) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	const { sessionId, shortCode, deviceIdB, devicePubB, ephPubB, deviceHint } = data;
	if (
		typeof deviceIdB !== 'string' || !DEVICE_ID_RE.test(deviceIdB) ||
		typeof devicePubB !== 'string' || !(await isValidP256SpkiPublicKey(devicePubB)) ||
		typeof ephPubB !== 'string' || !(await isValidP256EcdhSpkiPublicKey(ephPubB)) ||
		(deviceHint !== undefined && deviceHint !== null &&
			(typeof deviceHint !== 'string' || deviceHint.length > 128))
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const nowMs = Date.now();
	let session = typeof sessionId === 'string' && sessionId.length >= 8
		? ctx.db.getPairingSession(sessionId)
		: undefined;
	if (!session && shortCode !== undefined) {
		const norm = normalizeShortCode(shortCode);
		if (norm) {
			session = ctx.db.getPairingSessionByCode(wiki.token, norm);
		}
	}
	if (!session || session.token !== wiki.token || session.expires_at <= nowMs) {
		if (session && session.token === wiki.token && session.expires_at <= nowMs) {
			maybeSweepExpiredPairingSessions(ctx.db, nowMs);
		}
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	if (session.attempts >= MAX_PAIRING_ATTEMPTS) {
		return Response.json({ error: 'ERATELIMIT' }, { headers: ctx.corsHeaders(), status: 429 });
	}
	if (session.flow_type !== 'trusted_init' || session.status !== 'pending') {
		ctx.db.incrementPairingAttempts(session.session_id);
		return Response.json({ error: 'ECONFLICT' }, { headers: ctx.corsHeaders(), status: 409 });
	}
	if (isTargetDeviceConflict(ctx, wiki.token, deviceIdB, devicePubB)) {
		return Response.json(
			{ error: 'ETARGETDEVICEREVOKED' },
			{ headers: { ...ctx.corsHeaders({ 'x-server-time': String(nowMs) }), 'cache-control': 'no-store' }, status: 409 },
		);
	}

	const cleanHint = typeof deviceHint === 'string' ? deviceHint.trim().slice(0, 128) : null;
	const claimed = ctx.db.claimPairingSession(session.session_id, {
		eph_pub_b: ephPubB,
		device_id_b: deviceIdB,
		device_pub_b: devicePubB,
		device_hint: cleanHint,
	});
	if (!claimed) {
		return Response.json({ error: 'ECONFLICT' }, { headers: ctx.corsHeaders(), status: 409 });
	}
	ctx.sseBroker.notifyPairingRequest(wiki.token, session.session_id, cleanHint);
	return Response.json(
		{
			ok: true,
			sessionId: session.session_id,
			ephPubA: session.eph_pub_a,
			expiresAt: session.expires_at,
		},
		{ headers: { ...ctx.corsHeaders({ 'x-server-time': String(nowMs) }), 'cache-control': 'no-store' }, status: 200 },
	);
}

export async function handlePairingStatus(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;

	const nowMs = Date.now();
	let session = typeof data.sessionId === 'string' && data.sessionId.length >= 8
		? ctx.db.getPairingSession(data.sessionId)
		: undefined;
	if (!session && data.shortCode !== undefined) {
		const norm = normalizeShortCode(data.shortCode);
		if (norm) {
			session = ctx.db.getPairingSessionByCode(auth.token, norm);
		}
	}
	if (!session || session.token !== auth.token || session.expires_at <= nowMs) {
		if (session && session.token === auth.token && session.expires_at <= nowMs) {
			maybeSweepExpiredPairingSessions(ctx.db, nowMs);
		}
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	return Response.json(
		{
			ok: true,
			sessionId: session.session_id,
			shortCode: formatShortCode(session.short_code),
			flowType: session.flow_type,
			status: session.status,
			ephPubA: session.eph_pub_a ?? null,
			ephPubB: session.eph_pub_b ?? null,
			deviceIdB: session.device_id_b ?? null,
			devicePubB: session.device_pub_b ?? null,
			deviceHint: session.device_hint ?? null,
			expiresAt: session.expires_at,
		},
		{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store' }, status: 200 },
	);
}

export async function handlePairingApprove(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;

	const { sessionId, encPayload, ephPubA, hasDekPayload, encMetaIv, encMetaCt } = data;
	const includeDek = hasDekPayload === true;
	const stepUp = requireVaultAdminStepUp(ctx, auth.wiki, data, auth.proofClaims, headers);
	if (!stepUp.ok) return stepUp.response;
	if (
		typeof sessionId !== 'string' || sessionId.length < 8 ||
		typeof encPayload !== 'string' || encPayload.length === 0 || encPayload.length > MAX_ENC_PAYLOAD_BYTES ||
		(ephPubA !== undefined && ephPubA !== null &&
			(typeof ephPubA !== 'string' || !(await isValidP256EcdhSpkiPublicKey(ephPubA))))
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const meta = parseDeviceEncryptedMeta(encMetaIv, encMetaCt, false);
	if (!meta.ok) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const nowMs = Date.now();
	let errResp: Response | null = null;
	let approvedDeviceId = '';

	ctx.db.transaction(() => {
		const session = ctx.db.getPairingSession(sessionId);
		if (!session || session.token !== auth.token || session.expires_at <= nowMs) {
			errResp = Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
			return;
		}
		if (session.status !== 'claimed' || !session.device_id_b || !session.device_pub_b) {
			errResp = Response.json({ error: 'ECONFLICT' }, { headers: ctx.corsHeaders(), status: 409 });
			return;
		}
		if (session.flow_type === 'new_device_init' && typeof ephPubA !== 'string') {
			errResp = Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			return;
		}
		const existingDevice = ctx.db.getWikiDevice(auth.token, session.device_id_b);
		if (existingDevice) {
			ctx.db.deletePairingSession(sessionId);
			errResp = Response.json(
				{ error: 'ECONFLICT' },
				{ headers: ctx.corsHeaders(), status: 409 },
			);
			return;
		}
		const upsertRes = ctx.db.upsertWikiDevice({
			token: auth.token,
			device_id: session.device_id_b,
			public_key: session.device_pub_b,
			enc_meta_iv: meta.iv,
			enc_meta_ct: meta.ct,
			push_endpoint: null,
			created_at: nowMs,
			last_seen_at: nowMs,
		});
		if (!upsertRes.ok) {
			if (upsertRes.reason === 'revoked') {
				ctx.db.deletePairingSession(sessionId);
			}
			errResp = Response.json(
				{ error: upsertRes.reason === 'revoked' ? 'ETARGETDEVICEREVOKED' : 'ELIMIT' },
				{ headers: ctx.corsHeaders(), status: upsertRes.reason === 'revoked' ? 409 : 400 },
			);
			return;
		}
		const ok = ctx.db.approvePairingSession(sessionId, {
			eph_pub_a: typeof ephPubA === 'string' ? ephPubA : null,
			enc_payload: encPayload,
			has_dek_payload: includeDek ? 1 : 0,
			expires_at: nowMs + PAIRING_APPROVED_TTL_MS,
		});
		if (!ok) {
			errResp = Response.json({ error: 'ECONFLICT' }, { headers: ctx.corsHeaders(), status: 409 });
			return;
		}
		approvedDeviceId = session.device_id_b;
	});

	if (errResp) return errResp;
	return Response.json(
		{ ok: true, sessionId, deviceId: approvedDeviceId },
		{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store' }, status: 200 },
	);
}

export async function handlePairingComplete(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
	info?: Deno.ServeHandlerInfo,
	pairingJtiCache?: JtiReplayCache,
): Promise<Response> {
	if (!checkPairingIpRateLimit(ctx, headers, info)) {
		return Response.json(
			{ error: 'ERATELIMIT' },
			{ headers: ctx.corsHeaders({ 'retry-after': '10' }), status: 429 },
		);
	}
	const wiki = lookupWikiByHalftoken(ctx, data.halftoken);
	if (!wiki) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	const { sessionId, deviceIdB } = data;
	if (
		typeof sessionId !== 'string' || sessionId.length < 8 ||
		typeof deviceIdB !== 'string' || !DEVICE_ID_RE.test(deviceIdB)
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const proofHeader = headers?.get('x-tiddlypwa-device-proof') || '';
	const proofMeta = getRequestProofMeta(headers);
	if (!proofHeader || !proofMeta) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}
	const nowMs = Date.now();
	const current = ctx.db.getPairingSession(sessionId);
	if (
		!current || current.token !== wiki.token || current.expires_at <= nowMs ||
		current.device_id_b !== deviceIdB || !current.device_pub_b
	) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	const replayCache = pairingJtiCache ??
		(ctx as { pairingJtiReplayCache?: JtiReplayCache }).pairingJtiReplayCache ??
		ctx.jtiReplayCache;
	const proofResult = await verifyDeviceProof(
		proofHeader,
		current.device_pub_b,
		proofMeta,
		replayCache,
	);
	if (!proofResult.ok) {
		const status = proofResult.reason === 'EPROTO' ? 400 : 401;
		const extra = proofResult.reason === 'ETIMESYNC' ? { 'x-server-time': String(nowMs) } : undefined;
		return Response.json({ error: proofResult.reason }, { headers: ctx.corsHeaders(extra), status });
	}
	if (proofResult.claims.dev !== deviceIdB) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}
	if (current.status !== 'approved') {
		return Response.json(
			{ ok: true, status: current.status, expiresAt: current.expires_at },
			{ headers: { ...ctx.corsHeaders({ 'x-server-time': String(nowMs) }), 'cache-control': 'no-store' }, status: 200 },
		);
	}
	const consumed = ctx.db.consumePairingSession(sessionId, deviceIdB, nowMs);
	if (!consumed || !consumed.enc_payload) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	return Response.json(
		{
			ok: true,
			status: 'approved',
			ephPubA: consumed.eph_pub_a ?? null,
			encPayload: consumed.enc_payload,
			hasDekPayload: Boolean(consumed.has_dek_payload),
		},
		{ headers: { ...ctx.corsHeaders({ 'x-server-time': String(nowMs) }), 'cache-control': 'no-store' }, status: 200 },
	);
}
