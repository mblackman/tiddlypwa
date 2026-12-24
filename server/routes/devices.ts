import { encodeBase64Url } from '@std/encoding/base64url';
import {
	getRequestProofMeta,
	isValidP256SpkiPublicKey,
	isValidVaultAdminKeyB64,
	verifyDeviceProof,
} from '../device_proof.ts';
import { validatePublicEndpointUrl } from '../watcher_runner.ts';
import {
	constantTimeEqual,
	DEVICE_ID_RE,
	encodeDeviceMetaFields,
	isValidAuthcode,
	lookupWiki,
	parseDeviceEncryptedMeta,
	requireVaultAdminStepUp,
	requireWikiAndDeviceAuth,
	type ServerContext,
} from './context.ts';

const PAIRING_TICKET_TTL_MS = 5 * 60_000;
const PAIRING_TICKET_MAX_ENTRIES = 1000;

export class PairingTicketStore {
	#tickets: Map<string, { token: string; expiresAt: number }> = new Map();

	mint(token: string): { ticket: string; expiresAt: number } {
		const now = Date.now();
		if (this.#tickets.size >= PAIRING_TICKET_MAX_ENTRIES) {
			for (const [k, v] of this.#tickets) {
				if (v.expiresAt <= now) this.#tickets.delete(k);
			}
			if (this.#tickets.size >= PAIRING_TICKET_MAX_ENTRIES) {
				const oldest = this.#tickets.keys().next().value;
				if (oldest !== undefined) this.#tickets.delete(oldest);
			}
		}
		const ticket = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const expiresAt = now + PAIRING_TICKET_TTL_MS;
		this.#tickets.set(ticket, { token, expiresAt });
		return { ticket, expiresAt };
	}

	consume(ticket: unknown, token: string): boolean {
		if (typeof ticket !== 'string' || ticket.length < 16 || ticket.length > 128) return false;
		const entry = this.#tickets.get(ticket);
		if (!entry) return false;
		const now = Date.now();
		if (entry.expiresAt <= now) {
			this.#tickets.delete(ticket);
			return false;
		}
		if (!constantTimeEqual(entry.token, token)) {
			return false;
		}
		this.#tickets.delete(ticket);
		return true;
	}
}

export async function handleCreatePairingTicket(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const stepUp = requireVaultAdminStepUp(ctx, auth.wiki, data, auth.proofClaims, headers);
	if (!stepUp.ok) return stepUp.response;
	const { ticket, expiresAt } = ctx.mintPairingTicket(auth.token);
	return Response.json(
		{ ticket, expiresAt },
		{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store' }, status: 200 },
	);
}

export async function handleDeviceRegister(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const { authcode, encMetaIv, encMetaCt, pushEndpoint, pairingTicket, publicKey, vaultAdminKey } = data;
	if (data.name !== undefined || data.label !== undefined) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const hasLegacySecret = Boolean(
		headers?.get('x-tiddlypwa-device-secret') || typeof data.deviceSecret === 'string',
	);
	if (hasLegacySecret && typeof publicKey !== 'string') {
		return Response.json({ error: 'EUPGRADEREQUIRED' }, { headers: ctx.corsHeaders(), status: 426 });
	}
	const deviceId = (headers?.get('x-tiddlypwa-device-id')?.trim()) ||
		(typeof data.deviceId === 'string' ? data.deviceId.trim() : '');
	if (
		!isValidAuthcode(authcode) ||
		!deviceId || !DEVICE_ID_RE.test(deviceId) ||
		typeof publicKey !== 'string'
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	if (vaultAdminKey !== undefined && vaultAdminKey !== null && !isValidVaultAdminKeyB64(vaultAdminKey)) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	if (pushEndpoint !== undefined && pushEndpoint !== null) {
		if (typeof pushEndpoint !== 'string' || pushEndpoint.length === 0 || pushEndpoint.length > 2048) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
	}
	const meta = parseDeviceEncryptedMeta(encMetaIv, encMetaCt, false);
	if (!meta.ok) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const found = lookupWiki(ctx, data, 'EAUTH');
	if (!found.ok) return found.response;
	const { wiki, token } = found;
	if (wiki.authcode && !constantTimeEqual(authcode, wiki.authcode)) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}

	// Only run expensive P-256 key import (pubKeyCache insert) and outbound DNS check after wiki auth passes.
	if (!(await isValidP256SpkiPublicKey(publicKey))) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	if (pushEndpoint !== undefined && pushEndpoint !== null) {
		try {
			await validatePublicEndpointUrl(pushEndpoint as string, {
				resolveDnsFn: ctx.resolveDnsFn,
				skipDns: Boolean(ctx.pushFetchFn && !ctx.resolveDnsFn),
			});
		} catch (_e) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
	}

	// Require valid device proof before mutating an existing non-revoked device
	// (unless re-authenticating during needsReauth with a pairingTicket).
	let verifiedExistingProof = false;
	let verifiedExistingPubKey: string | null = null;
	const existingBefore = ctx.db.getWikiDevice(token, deviceId);
	if (existingBefore) {
		if (existingBefore.revoked_at !== null && existingBefore.revoked_at !== undefined) {
			return Response.json({ error: 'EDEVICEREVOKED' }, { headers: ctx.corsHeaders(), status: 403 });
		}
		if (!constantTimeEqual(publicKey, existingBefore.public_key)) {
			return Response.json({ error: 'EDEVICEREVOKED' }, { headers: ctx.corsHeaders(), status: 403 });
		}
		const canSkipProofForReauthTicket = wiki.reauth_required === 1 &&
			typeof pairingTicket === 'string' && pairingTicket.length > 0;
		const proofHeader = headers?.get('x-tiddlypwa-device-proof')?.trim();
		if (!canSkipProofForReauthTicket || proofHeader) {
			const proofMeta = getRequestProofMeta(headers);
			if (!proofHeader || !proofMeta) {
				return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
			}
			const proofRes = await verifyDeviceProof(
				proofHeader,
				existingBefore.public_key,
				proofMeta,
				ctx.jtiReplayCache,
			);
			if (!proofRes.ok) {
				if (proofRes.reason === 'ETIMESYNC') {
					return Response.json(
						{ error: 'ETIMESYNC' },
						{ headers: ctx.corsHeaders({ 'x-server-time': String(Date.now()) }), status: 401 },
					);
				}
				const status = proofRes.reason === 'EPROTO' ? 400 : 401;
				return Response.json({ error: proofRes.reason }, { headers: ctx.corsHeaders(), status });
			}
			if (proofRes.claims.dev !== deviceId) {
				return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
			}
			verifiedExistingProof = true;
			verifiedExistingPubKey = existingBefore.public_key;
		}
	}

	const nowMs = Date.now();
	let authFailed = false;
	let pairingRequired = false;
	let upsertRes: { ok: boolean; reason?: 'limit' | 'revoked' } = { ok: true };

	ctx.db.transaction(() => {
		const freshWiki = ctx.db.getWiki(token);
		if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(authcode, freshWiki.authcode))) {
			authFailed = true;
			return;
		}
		const needsReauth = freshWiki.reauth_required === 1;
		const existing = ctx.db.getWikiDevice(token, deviceId);
		if (existing) {
			if (existing.revoked_at !== null && existing.revoked_at !== undefined) {
				upsertRes = { ok: false, reason: 'revoked' };
				return;
			}
			if (!constantTimeEqual(publicKey, existing.public_key)) {
				upsertRes = { ok: false, reason: 'revoked' };
				return;
			}
			let usedReauthTicket = false;
			if (needsReauth) {
				if (!ctx.consumePairingTicket(pairingTicket, token)) {
					pairingRequired = true;
					return;
				}
				usedReauthTicket = true;
			}
			if (
				!usedReauthTicket &&
				(!verifiedExistingProof || !verifiedExistingPubKey ||
					!constantTimeEqual(verifiedExistingPubKey, existing.public_key))
			) {
				authFailed = true;
				return;
			}
		} else {
			const allDevices = ctx.db.listWikiDevices(token);
			if (
				(Boolean(freshWiki.authcode) || allDevices.length > 0 || needsReauth) &&
				!ctx.consumePairingTicket(pairingTicket, token)
			) {
				pairingRequired = true;
				return;
			}
		}
		if (!freshWiki.authcode) {
			ctx.db.bindWikiAuthcodeIfUnset(token, authcode);
		}
		if (!freshWiki.vault_admin_key && isValidVaultAdminKeyB64(vaultAdminKey)) {
			ctx.db.bindWikiVaultAdminKeyIfUnset(token, vaultAdminKey);
		}
		upsertRes = ctx.db.upsertWikiDevice({
			token,
			device_id: deviceId,
			public_key: publicKey,
			enc_meta_iv: meta.iv,
			enc_meta_ct: meta.ct,
			push_endpoint: pushEndpoint === undefined ? undefined : (pushEndpoint as string | null),
			created_at: nowMs,
			last_seen_at: nowMs,
		});
		if (upsertRes.ok && needsReauth) {
			ctx.db.clearWikiReauthRequired(token);
		}
	});

	if (authFailed) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}
	if (pairingRequired) {
		return Response.json({ error: 'EPAIRINGREQUIRED' }, { headers: ctx.corsHeaders(), status: 403 });
	}
	if (!upsertRes.ok) {
		if (upsertRes.reason === 'revoked') {
			return Response.json({ error: 'EDEVICEREVOKED' }, { headers: ctx.corsHeaders(), status: 403 });
		}
		return Response.json({ error: 'ELIMIT' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	return Response.json(
		{ ok: true, deviceId, requireDeviceAuth: true },
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}

export async function handleDeviceList(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;

	const onlineIds = ctx.sseBroker.onlineDeviceIds(auth.token);
	const devices = ctx.db.listWikiDevices(auth.token).map((row) => ({
		deviceId: row.device_id,
		...encodeDeviceMetaFields(row.enc_meta_iv, row.enc_meta_ct),
		hasPush: Boolean(row.push_endpoint),
		createdAt: row.created_at,
		lastSeenAt: row.last_seen_at,
		revokedAt: row.revoked_at ?? null,
		wipeRequested: Boolean(row.wipe_requested),
		isOnline: row.revoked_at == null && onlineIds.has(row.device_id),
	}));
	return Response.json(
		{
			ok: true,
			requireDeviceAuth: true,
			devices,
		},
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}

export async function handleDeviceRename(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	if (data.name !== undefined || data.label !== undefined) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;

	const { targetDeviceId, encMetaIv, encMetaCt } = data;
	const resolvedTargetId = typeof targetDeviceId === 'string' && targetDeviceId.trim()
		? targetDeviceId.trim()
		: auth.deviceId;
	if (!resolvedTargetId || !DEVICE_ID_RE.test(resolvedTargetId)) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const meta = parseDeviceEncryptedMeta(encMetaIv, encMetaCt, true);
	if (!meta.ok) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const updated = ctx.db.renameWikiDevice(auth.token, resolvedTargetId, meta.iv, meta.ct);
	if (!updated) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	return Response.json({ ok: true, deviceId: resolvedTargetId }, { headers: ctx.corsHeaders(), status: 200 });
}

export async function handleDeviceRevoke(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;

	const { targetDeviceId, wipeRequested } = data;
	if (typeof targetDeviceId !== 'string' || !DEVICE_ID_RE.test(targetDeviceId)) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const wantWipe = wipeRequested === true;
	if (wantWipe || targetDeviceId !== auth.deviceId) {
		const stepUp = requireVaultAdminStepUp(ctx, auth.wiki, data, auth.proofClaims, headers);
		if (!stepUp.ok) return stepUp.response;
	}
	const res = ctx.db.revokeWikiDevice(auth.token, targetDeviceId, Date.now(), wantWipe);
	if (!res.revoked) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	const disconnectedSse = ctx.sseBroker.disconnectClient(auth.token, targetDeviceId);
	return Response.json(
		{
			ok: true,
			deviceId: targetDeviceId,
			wipeRequested: wantWipe,
			pushDeleted: Boolean(res.pushEndpoint),
			disconnectedSse,
		},
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}
