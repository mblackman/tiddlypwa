import { decodeBase64Url } from '@std/encoding/base64url';
import type { Datastore } from '../data.d.ts';
import {
	canonicalizeWatchedItems,
	computeCodeHash,
	executeWatcherModule,
	sanitizeWatcherError,
	verifyWatcherSignature,
	type WatchedItem,
} from '../watcher_runner.ts';
import { constantTimeEqual, requireWikiAndDeviceAuth, type ServerContext } from './context.ts';

export const WATCHER_RUN_RATE_LIMIT_MAX = 6;
export const WATCHER_RUN_RATE_LIMIT_WINDOW_MS = 60_000;
export const WATCHER_RUN_RATE_LIMIT_MAX_KEYS = 4096;

export class WatcherRunRateLimiter {
	#buckets = new Map<string, { count: number; resetAt: number }>();
	readonly maxRequests: number;
	readonly windowMs: number;
	readonly maxKeys: number;

	constructor(
		maxRequests = WATCHER_RUN_RATE_LIMIT_MAX,
		windowMs = WATCHER_RUN_RATE_LIMIT_WINDOW_MS,
		maxKeys = WATCHER_RUN_RATE_LIMIT_MAX_KEYS,
	) {
		this.maxRequests = Math.max(1, Math.floor(maxRequests));
		this.windowMs = Math.max(1, Math.floor(windowMs));
		this.maxKeys = Math.max(1, Math.floor(maxKeys));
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

	check(wikiToken: string, nowMs = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
		const existing = this.#buckets.get(wikiToken);
		if (existing) {
			// Refresh LRU position via delete + re-insert
			this.#buckets.delete(wikiToken);
			if (existing.resetAt <= nowMs) {
				this.#buckets.set(wikiToken, { count: 1, resetAt: nowMs + this.windowMs });
				return { allowed: true, retryAfterSeconds: 0 };
			}
			if (existing.count >= this.maxRequests) {
				this.#buckets.set(wikiToken, existing);
				const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000));
				return { allowed: false, retryAfterSeconds };
			}
			existing.count++;
			this.#buckets.set(wikiToken, existing);
			return { allowed: true, retryAfterSeconds: 0 };
		}
		this.#ensureCapacity(nowMs);
		this.#buckets.set(wikiToken, { count: 1, resetAt: nowMs + this.windowMs });
		return { allowed: true, retryAfterSeconds: 0 };
	}

	get size(): number {
		return this.#buckets.size;
	}
}

const watcherRunLimiters = new WeakMap<Datastore, WatcherRunRateLimiter>();

function getWatcherRunRateLimiter(db: Datastore): WatcherRunRateLimiter {
	let limiter = watcherRunLimiters.get(db);
	if (!limiter) {
		limiter = new WatcherRunRateLimiter();
		watcherRunLimiters.set(db, limiter);
	}
	return limiter;
}

export async function handleSyncWatchers(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const { watcherPubKey, watchers, removedWatcherIds } = data;
	if (
		(watcherPubKey !== undefined && typeof watcherPubKey !== 'string') ||
		(watchers !== undefined && !Array.isArray(watchers)) ||
		(removedWatcherIds !== undefined && !Array.isArray(removedWatcherIds))
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const watcherList = Array.isArray(watchers) ? watchers : [];
	const removalList = Array.isArray(removedWatcherIds) ? removedWatcherIds : [];
	if (watcherList.length > 50 || removalList.length > 100) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const existingPubKey = auth.wiki.watcher_pubkey;
	if (typeof watcherPubKey === 'string' && watcherPubKey.length > 0) {
		try {
			const decodedPub = decodeBase64Url(watcherPubKey);
			if (decodedPub.byteLength !== 32) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
		} catch (_e) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		if (existingPubKey && !constantTimeEqual(existingPubKey, watcherPubKey)) {
			return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
		}
	}

	const effectivePubKey = existingPubKey || (typeof watcherPubKey === 'string' ? watcherPubKey : '');
	if (watcherList.length > 0 && !effectivePubKey) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const validRemovals: string[] = [];
	for (const id of removalList) {
		if (typeof id !== 'string' || id.length === 0 || id.length > 255) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		validRemovals.push(id);
	}

	const validWatchers: Array<{
		watcher_id: string;
		code_hash: string;
		code_source: string;
		allowed_hosts: string;
		schedule_cron: string;
		timezone: string;
		watched_items: string;
		signature: string;
	}> = [];

	for (const item of watcherList) {
		if (typeof item !== 'object' || !item) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		const rec = item as Record<string, unknown>;
		const watcherId = rec.watcherId;
		const codeHash = rec.codeHash;
		const codeSource = rec.codeSource;
		const allowedHosts = rec.allowedHosts ?? '';
		const scheduleCron = rec.scheduleCron;
		const timezone = typeof rec.timezone === 'string' && rec.timezone.trim() ? rec.timezone.trim() : 'UTC';
		const watchedItemsRaw = rec.watchedItems;
		const signature = rec.signature;

		if (
			typeof watcherId !== 'string' || watcherId.length === 0 || watcherId.length > 255 ||
			typeof codeHash !== 'string' || codeHash.length === 0 || codeHash.length > 128 ||
			typeof codeSource !== 'string' || codeSource.length === 0 || codeSource.length > 131072 ||
			typeof allowedHosts !== 'string' || allowedHosts.length > 2048 ||
			typeof scheduleCron !== 'string' || scheduleCron.length === 0 || scheduleCron.length > 128 ||
			timezone.length > 128 ||
			!Array.isArray(watchedItemsRaw) || watchedItemsRaw.length > 500 ||
			typeof signature !== 'string' || signature.length === 0 || signature.length > 256
		) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}

		const watchedItems: WatchedItem[] = [];
		for (const wi of watchedItemsRaw) {
			if (typeof wi !== 'object' || !wi) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			const wObj = wi as Record<string, unknown>;
			if (typeof wObj.title !== 'string' || typeof wObj.fields !== 'object' || !wObj.fields) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			const cleanFields: Record<string, string> = {};
			for (const [fk, fv] of Object.entries(wObj.fields as Record<string, unknown>)) {
				if (typeof fk === 'string') {
					cleanFields[fk] = String(fv ?? '');
				}
			}
			watchedItems.push({ title: wObj.title, fields: cleanFields });
		}

		const canonicalItems = canonicalizeWatchedItems(watchedItems);
		const watchedItemsJson = JSON.stringify(canonicalItems);
		if (watchedItemsJson.length > 262144) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}

		const actualHash = await computeCodeHash(codeSource);
		if (actualHash !== codeHash) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}

		const sigOk = await verifyWatcherSignature(
			effectivePubKey,
			{
				watcherId,
				codeHash,
				allowedHosts,
				scheduleCron,
				timezone,
				watchedItems: canonicalItems,
			},
			signature,
		);
		if (!sigOk) {
			return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
		}

		validWatchers.push({
			watcher_id: watcherId,
			code_hash: codeHash,
			code_source: codeSource,
			allowed_hosts: allowedHosts,
			schedule_cron: scheduleCron,
			timezone,
			watched_items: watchedItemsJson,
			signature,
		});
	}

	let authFailed = false;
	let protoFailed = false;
	ctx.db.transaction(() => {
		const freshWiki = ctx.db.getWiki(auth.token);
		if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(auth.authcode, freshWiki.authcode))) {
			authFailed = true;
			return;
		}
		if (freshWiki.watcher_pubkey) {
			if (
				(typeof watcherPubKey === 'string' && watcherPubKey.length > 0 &&
					!constantTimeEqual(freshWiki.watcher_pubkey, watcherPubKey)) ||
				!constantTimeEqual(freshWiki.watcher_pubkey, effectivePubKey)
			) {
				authFailed = true;
				return;
			}
		} else if (validWatchers.length > 0 && !effectivePubKey) {
			protoFailed = true;
			return;
		}
		if (!freshWiki.authcode) {
			ctx.db.bindWikiAuthcodeIfUnset(auth.token, auth.authcode);
		}
		if (!freshWiki.watcher_pubkey && effectivePubKey) {
			ctx.db.bindWikiWatcherPubKeyIfUnset(auth.token, effectivePubKey);
		}
		for (const remId of validRemovals) {
			ctx.db.deleteWatcherModule(auth.token, remId);
		}
		for (const w of validWatchers) {
			ctx.db.upsertWatcherModule({
				token: auth.token,
				...w,
			});
		}
	});
	if (authFailed) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}
	if (protoFailed) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	return Response.json(
		{ ok: true, upserted: validWatchers.length, removed: validRemovals.length },
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}

export async function handleListWatchers(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const rows = ctx.db.listWatcherModules(auth.token);
	return Response.json(
		{
			ok: true,
			watchers: rows.map((r) => ({
				watcherId: r.watcher_id,
				codeHash: r.code_hash,
				allowedHosts: r.allowed_hosts,
				scheduleCron: r.schedule_cron,
				timezone: r.timezone,
				lastRunAt: r.last_run_at,
				lastError: r.last_error ? sanitizeWatcherError(r.last_error) : null,
			})),
		},
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}

export async function handleRunWatcher(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const { watcherId } = data;
	if (typeof watcherId !== 'string' || watcherId.length === 0) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const rateCheck = getWatcherRunRateLimiter(ctx.db).check(auth.token);
	if (!rateCheck.allowed) {
		return Response.json(
			{ error: 'ERATELIMIT' },
			{ headers: ctx.corsHeaders({ 'retry-after': String(rateCheck.retryAfterSeconds) }), status: 429 },
		);
	}

	const rows = ctx.db.listWatcherModules(auth.token);
	const row = rows.find((r) => r.watcher_id === watcherId);
	if (!row) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}

	const pubkey = auth.wiki.watcher_pubkey;
	if (!pubkey) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}

	const actualHash = await computeCodeHash(row.code_source);
	if (actualHash !== row.code_hash) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}

	let watchedItems: WatchedItem[] = [];
	try {
		const parsed = JSON.parse(row.watched_items || '[]');
		if (Array.isArray(parsed)) watchedItems = parsed;
	} catch (_e) {
		watchedItems = [];
	}

	const sigOk = await verifyWatcherSignature(
		pubkey,
		{
			watcherId: row.watcher_id,
			codeHash: row.code_hash,
			allowedHosts: row.allowed_hosts,
			scheduleCron: row.schedule_cron,
			timezone: row.timezone || 'UTC',
			watchedItems,
		},
		row.signature,
	);
	if (!sigOk) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}

	const vapid = await ctx.ensureVapidKeys();
	const summary = await executeWatcherModule(ctx.db, row, vapid, {
		subject: ctx.vapidSubject,
		fetchFn: ctx.watcherFetchFn,
		pushFetchFn: ctx.pushFetchFn,
		resolveDnsFn: ctx.resolveDnsFn,
		timeoutMs: ctx.watcherTimeoutMs,
	});

	return Response.json(
		{
			ok: summary.ok,
			error: summary.error ? sanitizeWatcherError(summary.error) : null,
			results: summary.results,
			notificationsSent: summary.notificationsSent,
			patchesStaged: summary.patchesStaged,
			lastRunAt: summary.lastRunAt,
		},
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}
