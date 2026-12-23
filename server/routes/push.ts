import { broadcastWikiPush, decodeBase64Flexible } from '../webpush.ts';
import { validatePublicEndpointUrl } from '../watcher_runner.ts';
import { constantTimeEqual, requireWikiAndDeviceAuth, type ServerContext } from './context.ts';

const MAX_SCHEDULE_TRIGGER_AT_MS = 8_640_000_000_000_000;

export async function handlePushInfo(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const { endpoint } = data;
	const vapid = await ctx.ensureVapidKeys();
	const subs = ctx.db.listPushSubscriptions(auth.token);
	const subscribed = typeof endpoint === 'string' && endpoint.length > 0
		? subs.some((s) => s.endpoint === endpoint)
		: subs.length > 0;
	return Response.json(
		{
			vapidPublicKey: vapid.publicKeyB64Url,
			subscriptionCount: subs.length,
			subscribed,
		},
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}

export async function handlePushSubscribe(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const { subscription, uaHint } = data;
	if (
		typeof subscription !== 'object' || !subscription ||
		(uaHint !== undefined && typeof uaHint !== 'string')
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const subObj = subscription as Record<string, unknown>;
	const endpoint = subObj.endpoint;
	const keys = subObj.keys as Record<string, unknown> | undefined;
	if (
		typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048 ||
		typeof keys !== 'object' || !keys ||
		typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string'
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const p256dh = keys.p256dh;
	const pushAuth = keys.auth;
	try {
		await validatePublicEndpointUrl(endpoint, {
			resolveDnsFn: ctx.resolveDnsFn,
			skipDns: Boolean(ctx.pushFetchFn && !ctx.resolveDnsFn),
		});
		const p256dhBytes = decodeBase64Flexible(p256dh);
		const authBytes = decodeBase64Flexible(pushAuth);
		if (p256dhBytes.byteLength !== 65 || p256dhBytes[0] !== 0x04 || authBytes.byteLength !== 16) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
	} catch (_e) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	let authFailed = false;
	ctx.db.transaction(() => {
		const freshWiki = ctx.db.getWiki(auth.token);
		if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(auth.authcode, freshWiki.authcode))) {
			authFailed = true;
			return;
		}
		if (!freshWiki.authcode) ctx.db.bindWikiAuthcodeIfUnset(auth.token, auth.authcode);
		ctx.db.upsertPushSubscription({
			token: auth.token,
			endpoint,
			p256dh,
			auth: pushAuth,
			ua_hint: typeof uaHint === 'string' ? uaHint.slice(0, 255) : null,
			created_at: Date.now(),
		});
	});
	if (authFailed) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}

	const vapid = await ctx.ensureVapidKeys();
	return Response.json(
		{ ok: true, vapidPublicKey: vapid.publicKeyB64Url },
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}

export async function handlePushUnsubscribe(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const { endpoint, all } = data;
	if (all === true) {
		ctx.db.deleteAllPushSubscriptions(auth.token);
	} else if (typeof endpoint === 'string' && endpoint.length > 0) {
		ctx.db.deletePushSubscription(auth.token, endpoint);
	} else {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	return Response.json({ ok: true }, { headers: ctx.corsHeaders(), status: 200 });
}

export async function handlePushTest(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const { endpoint, payload } = data;
	if (endpoint !== undefined && typeof endpoint !== 'string') {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	let envelope: Record<string, unknown>;
	if (
		payload && typeof payload === 'object' &&
		(payload as Record<string, unknown>).mode === 'encrypted' &&
		typeof (payload as Record<string, unknown>).iv === 'string' &&
		typeof (payload as Record<string, unknown>).ct === 'string'
	) {
		envelope = {
			mode: 'encrypted',
			iv: (payload as Record<string, unknown>).iv,
			ct: (payload as Record<string, unknown>).ct,
		};
		if (JSON.stringify(envelope).length > 8192) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
	} else {
		envelope = {
			mode: 'plain',
			notification: {
				title: 'TiddlyPWA Push Active',
				body: 'Push notifications are configured and working on this device.',
				tag: 'tiddlypwa-test',
			},
		};
	}

	const vapid = await ctx.ensureVapidKeys();
	const res = await broadcastWikiPush(ctx.db, auth.token, envelope, vapid, {
		targetEndpoint: typeof endpoint === 'string' ? endpoint : null,
		subject: ctx.vapidSubject,
		fetchFn: ctx.pushFetchFn,
		resolveDnsFn: ctx.resolveDnsFn,
	});
	return Response.json({ ok: true, ...res }, { headers: ctx.corsHeaders(), status: 200 });
}

export async function handleSyncSchedules(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const { upserts, removals } = data;
	if (
		(upserts !== undefined && !Array.isArray(upserts)) ||
		(removals !== undefined && !Array.isArray(removals))
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const upsertList = Array.isArray(upserts) ? upserts : [];
	const removalList = Array.isArray(removals) ? removals : [];
	if (upsertList.length > 500 || removalList.length > 500) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const validUpserts: Array<{
		scheduleId: string;
		triggerAt: number;
		payloadJson: string;
		targetEndpoint: string | null;
	}> = [];
	for (const item of upsertList) {
		if (typeof item !== 'object' || !item) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		const rec = item as Record<string, unknown>;
		const scheduleId = rec.scheduleId;
		const triggerAt = rec.triggerAt;
		const payload = rec.payload;
		const targetEndpoint = rec.targetEndpoint;
		const flooredTriggerAt = typeof triggerAt === 'number' ? Math.floor(triggerAt) : NaN;
		if (
			typeof scheduleId !== 'string' || scheduleId.length === 0 || scheduleId.length > 255 ||
			typeof triggerAt !== 'number' || !Number.isFinite(triggerAt) ||
			!Number.isSafeInteger(flooredTriggerAt) ||
			flooredTriggerAt <= 0 || flooredTriggerAt > MAX_SCHEDULE_TRIGGER_AT_MS ||
			typeof payload !== 'object' || !payload ||
			(targetEndpoint !== undefined && targetEndpoint !== null &&
				(typeof targetEndpoint !== 'string' || targetEndpoint.length > 2048))
		) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		const pObj = payload as Record<string, unknown>;
		if (pObj.mode === 'encrypted') {
			if (typeof pObj.iv !== 'string' || typeof pObj.ct !== 'string') {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
		} else if (pObj.mode === 'plain') {
			if (typeof pObj.notification !== 'object' || !pObj.notification) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
		} else {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		const payloadJson = JSON.stringify(payload);
		if (payloadJson.length > 8192) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		validUpserts.push({
			scheduleId,
			triggerAt: flooredTriggerAt,
			payloadJson,
			targetEndpoint: typeof targetEndpoint === 'string' && targetEndpoint.length > 0 ? targetEndpoint : null,
		});
	}

	const validRemovals: string[] = [];
	for (const id of removalList) {
		if (typeof id !== 'string' || id.length === 0 || id.length > 255) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		validRemovals.push(id);
	}

	const nowMs = Date.now();
	let authFailed = false;
	ctx.db.transaction(() => {
		const freshWiki = ctx.db.getWiki(auth.token);
		if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(auth.authcode, freshWiki.authcode))) {
			authFailed = true;
			return;
		}
		if (!freshWiki.authcode) ctx.db.bindWikiAuthcodeIfUnset(auth.token, auth.authcode);
		if (validRemovals.length > 0) {
			ctx.db.deleteScheduledNotifications(auth.token, validRemovals);
		}
		for (const u of validUpserts) {
			ctx.db.upsertScheduledNotification({
				token: auth.token,
				schedule_id: u.scheduleId,
				trigger_at: u.triggerAt,
				payload_json: u.payloadJson,
				target_endpoint: u.targetEndpoint,
				created_at: nowMs,
			});
		}
	});
	if (authFailed) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}

	return Response.json(
		{ ok: true, upserted: validUpserts.length, removed: validRemovals.length },
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}
