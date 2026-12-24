import { decodeBase64, encodeBase64 } from '@std/encoding/base64';
import { buildShareViewerCsp, renderShareViewerPage } from './pages.ts';
import { normalizeRateLimitIp, type ProxyMode, resolveClientIpFromHeaders } from './proxy.ts';

export const SHARE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const SHARE_IV_BYTES = 12;
export const MAX_SHARE_CIPHERTEXT_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_OWNER_META_BYTES = 4 * 1024; // 4 KiB
export const MAX_ACTIVE_SHARES_PER_WIKI = 100;
export const MIN_SHARE_TTL_SECONDS = 300; // 5 minutes
export const DEFAULT_SHARE_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const MAX_SHARE_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
export const MAX_SHARE_VIEWS = 10_000;
export const DEFAULT_SHARE_RATE_LIMIT_MAX = 60;
export const DEFAULT_SHARE_RATE_LIMIT_WINDOW_MS = 60_000;

const FORBIDDEN_PLAINTEXT_FIELDS = new Set([
	'title',
	'text',
	'html',
	'body',
	'content',
	'tags',
	'snapshot',
	'plaintext',
	'key',
]);

export type CreateShareInput = {
	share_id: string;
	token: string;
	iv: Uint8Array;
	ct: Uint8Array;
	owner_meta_iv?: Uint8Array | null;
	owner_meta_ct?: Uint8Array | null;
	meta_iv?: Uint8Array | null;
	meta_ct?: Uint8Array | null;
	created_at: number;
	expires_at: number;
	max_views?: number | null;
	size_bytes: number;
};

export type ShareMetaRecord = {
	share_id: string;
	token?: string;
	wiki_id?: string;
	owner_meta_iv?: Uint8Array | null;
	owner_meta_ct?: Uint8Array | null;
	meta_iv?: Uint8Array | null;
	meta_ct?: Uint8Array | null;
	created_at: number;
	expires_at: number;
	max_views?: number | null;
	view_count?: number;
	views_used?: number;
	revoked_at?: number | null;
	size_bytes?: number;
};

export type ConsumedShareRecord = ShareMetaRecord & {
	iv: Uint8Array;
	ct: Uint8Array;
	remaining_views?: number | null;
};

export type ConsumeShareEnvelope =
	| { ok: true; share: ConsumedShareRecord; remainingViews: number | null; burned?: boolean }
	| { ok: false; reason: string };

export interface ShareDatastore {
	createShare(
		share: CreateShareInput,
		maxActivePerWiki?: number,
	): void | { ok: boolean; reason?: 'duplicate' | 'limit' };
	getShareMeta(shareId: string, nowMs?: number): ShareMetaRecord | undefined;
	fetchAndConsumeShare?(shareId: string, nowMs?: number): ConsumedShareRecord | ConsumeShareEnvelope | undefined;
	consumeShareView?(shareId: string, nowMs?: number): ConsumedShareRecord | ConsumeShareEnvelope | undefined;
	listShares(token: string, nowMs?: number): ShareMetaRecord[];
	revokeShare(token: string, shareId: string, nowMs?: number): boolean;
	pruneExpiredShares?(nowMs: number): number;
}

export type ShareRouteContext = {
	db: ShareDatastore;
	corsHeaders?: (extra?: Record<string, string>) => Record<string, string>;
	basePath?: string;
	nowMs?: () => number;
	maxCiphertextBytes?: number;
	maxActiveSharesPerWiki?: number;
	rateLimiter?: ShareRateLimiter;
	trustProxyHeaders?: boolean;
	trustProxyHops?: number;
	proxyMode?: ProxyMode;
	trustedProxyIps?: readonly string[];
	expectedWikiToken?: string;
	clientIp?: string;
};

export type ShareRpcOverrides = {
	corsHeaders?: (extra?: Record<string, string>) => Record<string, string>;
};

export type ShareHttpOverrides = {
	basePath?: string;
	expectedWikiToken?: string;
	clientIp?: string;
};

type RateBucket = {
	count: number;
	resetAt: number;
};

export class ShareRateLimiter {
	#buckets = new Map<string, RateBucket>();
	readonly maxRequests: number;
	readonly windowMs: number;
	readonly maxKeys: number;

	constructor(
		maxRequests = DEFAULT_SHARE_RATE_LIMIT_MAX,
		windowMs = DEFAULT_SHARE_RATE_LIMIT_WINDOW_MS,
		maxKeys = 10_000,
	) {
		this.maxRequests = maxRequests;
		this.windowMs = windowMs;
		this.maxKeys = maxKeys;
	}

	check(key: string, nowMs = Date.now()): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
		const trimmed = typeof key === 'string' ? key.trim() : '';
		const normKey = normalizeRateLimitIp(trimmed) || trimmed || 'unknown';
		const existing = this.#buckets.get(normKey);
		if (!existing || existing.resetAt <= nowMs) {
			if (existing) {
				this.#buckets.delete(normKey);
			}
			if (this.#buckets.size >= this.maxKeys) {
				this.#pruneExpired(nowMs);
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
			this.#buckets.set(normKey, { count: 1, resetAt: nowMs + this.windowMs });
			return {
				allowed: true,
				remaining: Math.max(0, this.maxRequests - 1),
				retryAfterSeconds: 0,
			};
		}
		if (existing.count >= this.maxRequests) {
			const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000));
			return { allowed: false, remaining: 0, retryAfterSeconds };
		}
		existing.count++;
		return {
			allowed: true,
			remaining: Math.max(0, this.maxRequests - existing.count),
			retryAfterSeconds: 0,
		};
	}

	#pruneExpired(nowMs: number): void {
		for (const [k, bucket] of this.#buckets) {
			if (bucket.resetAt <= nowMs) {
				this.#buckets.delete(k);
			}
		}
	}
}

function decodeBase64Strict(value: unknown): Uint8Array | null {
	if (typeof value !== 'string' || value.length === 0) return null;
	try {
		const norm = value.replace(/-/g, '+').replace(/_/g, '/');
		const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
		return decodeBase64(padded);
	} catch (_e) {
		return null;
	}
}

function getCors(ctx: ShareRouteContext, extra?: Record<string, string>): Record<string, string> {
	if (ctx.corsHeaders) return ctx.corsHeaders(extra);
	return { ...(extra ?? {}) };
}

function getNow(ctx: ShareRouteContext): number {
	return ctx.nowMs ? ctx.nowMs() : Date.now();
}

function getViewCount(row: ShareMetaRecord): number {
	if (typeof row.view_count === 'number') return row.view_count;
	if (typeof row.views_used === 'number') return row.views_used;
	return 0;
}

function getOwnerMetaIv(row: ShareMetaRecord): Uint8Array | null {
	return row.owner_meta_iv ?? row.meta_iv ?? null;
}

function getOwnerMetaCt(row: ShareMetaRecord): Uint8Array | null {
	return row.owner_meta_ct ?? row.meta_ct ?? null;
}

function isShareActive(row: ShareMetaRecord | undefined, nowMs: number): row is ShareMetaRecord {
	if (!row) return false;
	if (row.revoked_at !== undefined && row.revoked_at !== null) return false;
	if (row.expires_at <= nowMs) return false;
	const maxViews = row.max_views ?? null;
	if (maxViews !== null && getViewCount(row) >= maxViews) return false;
	return true;
}

export function extractClientIp(
	req: Request,
	info?: { remoteAddr?: { hostname?: string } },
	trustProxyHeaders = false,
	trustProxyHops = 1,
	options?: { proxyMode?: ProxyMode; trustedProxyIps?: readonly string[] },
): string {
	const resolved = resolveClientIpFromHeaders(req.headers, trustProxyHeaders, info, trustProxyHops, options);
	if (resolved.source === 'local' && !info?.remoteAddr?.hostname) {
		return 'unknown';
	}
	return resolved.ip;
}

export function getShareViewerHeaders(): Record<string, string> {
	return {
		'content-type': 'text/html; charset=utf-8',
		'cache-control': 'no-store',
		'referrer-policy': 'no-referrer',
		'x-robots-tag': 'noindex, nofollow',
		'x-content-type-options': 'nosniff',
		'x-frame-options': 'DENY',
		'cross-origin-opener-policy': 'same-origin',
		'content-security-policy': buildShareViewerCsp(),
	};
}

export function getShareApiHeaders(extra?: Record<string, string>): Record<string, string> {
	return {
		'cache-control': 'no-store',
		'referrer-policy': 'no-referrer',
		'x-robots-tag': 'noindex, nofollow',
		'x-content-type-options': 'nosniff',
		...(extra ?? {}),
	};
}

/**
 * Authenticated RPC handler for `op: 'share_create'`.
 * Caller (server/app.ts) must verify wiki token + authcode (and device auth if enabled) before calling.
 */
export function handleShareCreate(
	ctx: ShareRouteContext,
	token: string,
	data: Record<string, unknown>,
): Response {
	for (const key of Object.keys(data)) {
		if (FORBIDDEN_PLAINTEXT_FIELDS.has(key)) {
			return Response.json(
				{ error: 'EPROTO', detail: 'Plaintext share fields are forbidden' },
				{ headers: getCors(ctx), status: 400 },
			);
		}
	}

	const shareId = typeof data.shareId === 'string' ? data.shareId : '';
	if (!SHARE_ID_RE.test(shareId)) {
		return Response.json({ error: 'EPROTO' }, { headers: getCors(ctx), status: 400 });
	}

	const iv = decodeBase64Strict(data.iv);
	const ct = decodeBase64Strict(data.ct);
	if (!iv || iv.byteLength !== SHARE_IV_BYTES || !ct || ct.byteLength === 0) {
		return Response.json({ error: 'EPROTO' }, { headers: getCors(ctx), status: 400 });
	}

	const maxCtBytes = ctx.maxCiphertextBytes ?? MAX_SHARE_CIPHERTEXT_BYTES;
	if (ct.byteLength > maxCtBytes) {
		return Response.json({ error: 'ETOOLARGE' }, { headers: getCors(ctx), status: 413 });
	}

	let ownerMetaIv: Uint8Array | null = null;
	let ownerMetaCt: Uint8Array | null = null;
	const rawMetaIv = data.ownerMetaIv ?? data.metaIv;
	const rawMetaCt = data.ownerMetaCt ?? data.metaCt;
	if (rawMetaIv !== undefined || rawMetaCt !== undefined) {
		if (rawMetaIv !== null || rawMetaCt !== null) {
			ownerMetaIv = decodeBase64Strict(rawMetaIv);
			ownerMetaCt = decodeBase64Strict(rawMetaCt);
			if (
				!ownerMetaIv ||
				ownerMetaIv.byteLength !== SHARE_IV_BYTES ||
				!ownerMetaCt ||
				ownerMetaCt.byteLength === 0 ||
				ownerMetaCt.byteLength > MAX_OWNER_META_BYTES
			) {
				return Response.json({ error: 'EPROTO' }, { headers: getCors(ctx), status: 400 });
			}
		}
	}

	let ttlSeconds = DEFAULT_SHARE_TTL_SECONDS;
	if (data.ttlSeconds !== undefined && data.ttlSeconds !== null) {
		if (typeof data.ttlSeconds !== 'number' || !Number.isFinite(data.ttlSeconds)) {
			return Response.json({ error: 'EPROTO' }, { headers: getCors(ctx), status: 400 });
		}
		ttlSeconds = Math.floor(data.ttlSeconds);
		if (ttlSeconds < MIN_SHARE_TTL_SECONDS || ttlSeconds > MAX_SHARE_TTL_SECONDS) {
			return Response.json({ error: 'EPROTO' }, { headers: getCors(ctx), status: 400 });
		}
	}

	let maxViews: number | null = null;
	if (data.maxViews !== undefined && data.maxViews !== null) {
		if (
			typeof data.maxViews !== 'number' ||
			!Number.isInteger(data.maxViews) ||
			data.maxViews < 1 ||
			data.maxViews > MAX_SHARE_VIEWS
		) {
			return Response.json({ error: 'EPROTO' }, { headers: getCors(ctx), status: 400 });
		}
		maxViews = data.maxViews;
	}

	const nowMs = getNow(ctx);
	const maxActive = ctx.maxActiveSharesPerWiki ?? MAX_ACTIVE_SHARES_PER_WIKI;
	const activeShares = ctx.db.listShares(token, nowMs).filter((s) => isShareActive(s, nowMs));
	if (activeShares.length >= maxActive) {
		return Response.json({ error: 'ELIMIT' }, { headers: getCors(ctx), status: 429 });
	}

	const expiresAt = nowMs + ttlSeconds * 1000;
	try {
		const createRes = ctx.db.createShare(
			{
				share_id: shareId,
				token,
				iv,
				ct,
				owner_meta_iv: ownerMetaIv,
				owner_meta_ct: ownerMetaCt,
				meta_iv: ownerMetaIv,
				meta_ct: ownerMetaCt,
				created_at: nowMs,
				expires_at: expiresAt,
				max_views: maxViews,
				size_bytes: ct.byteLength,
			},
			maxActive,
		);
		if (createRes && typeof createRes === 'object' && 'ok' in createRes && !createRes.ok) {
			if (createRes.reason === 'duplicate') {
				return Response.json({ error: 'ECONFLICT' }, { headers: getCors(ctx), status: 409 });
			}
			if (createRes.reason === 'limit') {
				return Response.json({ error: 'ELIMIT' }, { headers: getCors(ctx), status: 429 });
			}
			return Response.json({ error: 'EPROTO' }, { headers: getCors(ctx), status: 400 });
		}
	} catch (err) {
		const msg = String((err as Error)?.message || err);
		if (/UNIQUE|PRIMARY KEY|CONSTRAINT|ALREADY EXISTS/i.test(msg)) {
			return Response.json({ error: 'ECONFLICT' }, { headers: getCors(ctx), status: 409 });
		}
		throw err;
	}

	return Response.json(
		{
			ok: true,
			shareId,
			createdAt: nowMs,
			expiresAt,
			maxViews,
			sizeBytes: ct.byteLength,
		},
		{ headers: getCors(ctx), status: 201 },
	);
}

/**
 * Authenticated RPC handler for `op: 'share_list'`.
 */
export function handleShareList(ctx: ShareRouteContext, token: string): Response {
	const nowMs = getNow(ctx);
	const rows = ctx.db.listShares(token, nowMs).filter((row) => isShareActive(row, nowMs));
	const shares = rows.map((row) => {
		const metaIv = getOwnerMetaIv(row);
		const metaCt = getOwnerMetaCt(row);
		return {
			shareId: row.share_id,
			ownerMetaIv: metaIv ? encodeBase64(metaIv) : null,
			ownerMetaCt: metaCt ? encodeBase64(metaCt) : null,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			maxViews: row.max_views ?? null,
			viewCount: getViewCount(row),
			sizeBytes: row.size_bytes ?? null,
		};
	});
	return Response.json({ shares }, { headers: getCors(ctx), status: 200 });
}

/**
 * Authenticated RPC handler for `op: 'share_revoke'`.
 */
export function handleShareRevoke(
	ctx: ShareRouteContext,
	token: string,
	data: Record<string, unknown>,
): Response {
	const shareId = typeof data.shareId === 'string' ? data.shareId : '';
	if (!SHARE_ID_RE.test(shareId)) {
		return Response.json({ error: 'EPROTO' }, { headers: getCors(ctx), status: 400 });
	}
	const nowMs = getNow(ctx);
	const revoked = ctx.db.revokeShare(token, shareId, nowMs);
	return Response.json({ ok: true, shareId, revoked }, { headers: getCors(ctx), status: 200 });
}

/**
 * Public `GET /s/:shareId` (and `HEAD /s/:shareId`) standalone viewer handler.
 * NEVER consumes a view count; returns 404 if missing, revoked, expired, or exhausted.
 */
export function handleShareViewerRequest(
	ctx: ShareRouteContext,
	req: Request,
	shareId: string,
	info?: { remoteAddr?: { hostname?: string } },
): Response {
	if (req.method !== 'GET' && req.method !== 'HEAD') {
		return new Response(null, {
			status: 405,
			headers: { ...getShareApiHeaders(), allow: 'GET, HEAD' },
		});
	}
	const nowMs = getNow(ctx);
	if (ctx.rateLimiter) {
		const clientIp = ctx.clientIp ??
			extractClientIp(req, info, Boolean(ctx.trustProxyHeaders), ctx.trustProxyHops ?? 1, {
				proxyMode: ctx.proxyMode,
				trustedProxyIps: ctx.trustedProxyIps,
			});
		const check = ctx.rateLimiter.check(clientIp, nowMs);
		if (!check.allowed) {
			return new Response(req.method === 'HEAD' ? null : 'Too Many Requests', {
				status: 429,
				headers: getShareApiHeaders({ 'retry-after': String(check.retryAfterSeconds) }),
			});
		}
	}
	if (!SHARE_ID_RE.test(shareId)) {
		return new Response('Not Found', { status: 404, headers: getShareApiHeaders() });
	}
	const meta = ctx.db.getShareMeta(shareId, nowMs);
	if (!isShareActive(meta, nowMs)) {
		return new Response('Not Found', { status: 404, headers: getShareApiHeaders() });
	}
	if (ctx.expectedWikiToken && (meta.token ?? meta.wiki_id) !== ctx.expectedWikiToken) {
		return new Response('Not Found', { status: 404, headers: getShareApiHeaders() });
	}

	const html = renderShareViewerPage({
		shareId: meta.share_id,
		expiresAt: meta.expires_at,
		maxViews: meta.max_views ?? null,
		viewCount: getViewCount(meta),
		basePath: ctx.basePath,
	});
	const headers = getShareViewerHeaders();
	return new Response(req.method === 'HEAD' ? null : html, { status: 200, headers });
}

/**
 * Public `POST /api/shares/:shareId` ciphertext fetch handler.
 * Enforces per-IP rate limiting and atomically consumes one view (burn-after-read).
 */
export function handleShareApiRequest(
	ctx: ShareRouteContext,
	req: Request,
	shareId: string,
	info?: { remoteAddr?: { hostname?: string } },
): Response {
	if (req.method !== 'POST') {
		return new Response(null, {
			status: 405,
			headers: { ...getShareApiHeaders(), allow: 'POST' },
		});
	}

	const nowMs = getNow(ctx);
	if (ctx.rateLimiter) {
		const clientIp = ctx.clientIp ??
			extractClientIp(req, info, Boolean(ctx.trustProxyHeaders), ctx.trustProxyHops ?? 1, {
				proxyMode: ctx.proxyMode,
				trustedProxyIps: ctx.trustedProxyIps,
			});
		const check = ctx.rateLimiter.check(clientIp, nowMs);
		if (!check.allowed) {
			return Response.json(
				{ error: 'ERATELIMIT' },
				{
					status: 429,
					headers: getShareApiHeaders({ 'retry-after': String(check.retryAfterSeconds) }),
				},
			);
		}
	}

	if (!SHARE_ID_RE.test(shareId)) {
		return Response.json({ error: 'ENOTFOUND' }, { status: 404, headers: getShareApiHeaders() });
	}

	// Always perform a read-only existence/activity check before acquiring a write lock to consume a view.
	const meta = ctx.db.getShareMeta(shareId, nowMs);
	if (!isShareActive(meta, nowMs)) {
		return Response.json({ error: 'ENOTFOUND' }, { status: 404, headers: getShareApiHeaders() });
	}
	if (ctx.expectedWikiToken && (meta.token ?? meta.wiki_id) !== ctx.expectedWikiToken) {
		return Response.json({ error: 'ENOTFOUND' }, { status: 404, headers: getShareApiHeaders() });
	}

	const consumeFn = ctx.db.fetchAndConsumeShare ?? ctx.db.consumeShareView;
	if (typeof consumeFn !== 'function') {
		return Response.json({ error: 'EINTERNAL' }, { status: 500, headers: getShareApiHeaders() });
	}

	const rawConsumed = consumeFn.call(ctx.db, shareId, nowMs);
	let consumed: ConsumedShareRecord | undefined;
	if (rawConsumed && typeof rawConsumed === 'object' && 'ok' in rawConsumed) {
		if (!rawConsumed.ok) {
			return Response.json({ error: 'ENOTFOUND' }, { status: 404, headers: getShareApiHeaders() });
		}
		consumed = {
			...rawConsumed.share,
			remaining_views: rawConsumed.remainingViews,
		};
	} else {
		consumed = rawConsumed as ConsumedShareRecord | undefined;
	}
	if (!consumed || !consumed.iv || !consumed.ct) {
		return Response.json({ error: 'ENOTFOUND' }, { status: 404, headers: getShareApiHeaders() });
	}

	const maxViews = consumed.max_views ?? null;
	let remainingViews: number | null = null;
	if (typeof consumed.remaining_views === 'number') {
		remainingViews = Math.max(0, consumed.remaining_views);
	} else if (maxViews !== null) {
		remainingViews = Math.max(0, maxViews - getViewCount(consumed));
	}

	return Response.json(
		{
			shareId: consumed.share_id,
			iv: encodeBase64(consumed.iv),
			ct: encodeBase64(consumed.ct),
			expiresAt: consumed.expires_at,
			maxViews,
			remainingViews,
		},
		{ status: 200, headers: getShareApiHeaders() },
	);
}

/**
 * Convenience factory for wiring share HTTP and RPC handlers into `server/app.ts`.
 */
export function createShareRouteHandlers(ctx: ShareRouteContext) {
	const viewerPat = new URLPattern({ pathname: '/s/:shareId' });
	const apiPat = new URLPattern({ pathname: '/api/shares/:shareId' });
	const resolvedCtx: ShareRouteContext = {
		...ctx,
		rateLimiter: ctx.rateLimiter ?? new ShareRateLimiter(),
	};

	return {
		rateLimiter: resolvedCtx.rateLimiter!,
		handleRpc(
			op: string,
			token: string,
			data: Record<string, unknown>,
			overrides?: ShareRpcOverrides,
		): Response | null {
			const callCtx = overrides?.corsHeaders ? { ...resolvedCtx, corsHeaders: overrides.corsHeaders } : resolvedCtx;
			if (op === 'share_create') return handleShareCreate(callCtx, token, data);
			if (op === 'share_list') return handleShareList(callCtx, token);
			if (op === 'share_revoke') return handleShareRevoke(callCtx, token, data);
			return null;
		},
		handleHttp(
			req: Request,
			info?: { remoteAddr?: { hostname?: string } },
			overrides?: ShareHttpOverrides,
		): Response | null {
			const callCtx = overrides ? { ...resolvedCtx, ...overrides } : resolvedCtx;
			const viewerMatch = viewerPat.exec(req.url);
			if (viewerMatch?.pathname.groups.shareId) {
				return handleShareViewerRequest(callCtx, req, viewerMatch.pathname.groups.shareId, info);
			}
			const apiMatch = apiPat.exec(req.url);
			if (apiMatch?.pathname.groups.shareId) {
				return handleShareApiRequest(callCtx, req, apiMatch.pathname.groups.shareId, info);
			}
			return null;
		},
	};
}
