import { brotliDecompress } from 'node:zlib';
import { decodeBase64, encodeBase64 } from '@std/encoding/base64';
import { decodeBase64Url } from '@std/encoding/base64url';
import type { Datastore, Tiddler } from '../data.d.ts';
import { decompressTemplateSeed } from '../template_parser.ts';
import {
	constantTimeEqual,
	extractOrigin,
	isValidAuthcode,
	lookupWiki,
	parseStoredKeyEnvelope,
	processEtag,
	requireVaultAdminStepUp,
	requireWikiAndDeviceAuth,
	type ServerContext,
	utfdec,
	validateKeyEnvelopeV2,
} from './context.ts';

export const MAX_SYNC_PUSH_CHANGES = 250;
export const MAX_SYNC_PUSH_DECODED_BYTES = 16 * 1024 * 1024;
export const MAX_SYNC_SINGLE_ITEM_DECODED_BYTES = 50 * 1024 * 1024;
export const DEFAULT_SYNC_PULL_LIMIT = 200;
export const MAX_SYNC_PULL_LIMIT = 500;
export const DEFAULT_SYNC_PULL_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_SYNC_PULL_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_INLINE_BLOB_MAX_BYTES = 64 * 1024;
export const MAX_GET_TIDDLERS = 50;
const MAX_LEGACY_PLUGINS_DECOMPRESSED_BYTES = 25 * 1024 * 1024;

function brotliDecompressAsync(input: Uint8Array, maxOutputLength: number): Promise<Uint8Array> {
	return new Promise<Uint8Array>((resolve, reject) => {
		brotliDecompress(input, { maxOutputLength }, (err, out) => {
			if (err) reject(err);
			else resolve(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
		});
	});
}

export interface SerializedTiddlerRow {
	thash: string;
	iv: string | null;
	ct: string | null;
	sbiv: string | null;
	sbct: string | null;
	hasBlob: boolean;
	blobSize: number;
	mtime: string;
	deleted: boolean;
	serverSeq: number;
}

function serializeTiddlerRow(
	tid: Tiddler,
	opts: { includeBlobs: boolean; inlineBlobMaxBytes: number },
): SerializedTiddlerRow {
	const blobSize = tid.sbct ? tid.sbct.byteLength : 0;
	const hasBlob = Boolean(tid.sbiv && tid.sbct);
	const inlineBlob = hasBlob && (opts.includeBlobs || blobSize <= opts.inlineBlobMaxBytes);
	return {
		thash: encodeBase64(tid.thash),
		iv: tid.iv ? encodeBase64(tid.iv) : null,
		ct: tid.ct ? encodeBase64(tid.ct) : null,
		sbiv: inlineBlob && tid.sbiv ? encodeBase64(tid.sbiv) : null,
		sbct: inlineBlob && tid.sbct ? encodeBase64(tid.sbct) : null,
		hasBlob,
		blobSize,
		mtime: tid.mtime.toISOString(),
		deleted: tid.deleted,
		serverSeq: tid.serverSeq ?? 0,
	};
}

function estimateRowBytes(tid: Tiddler, opts: { includeBlobs: boolean; inlineBlobMaxBytes: number }): number {
	const blobSize = tid.sbct ? tid.sbct.byteLength : 0;
	const hasBlob = Boolean(tid.sbiv && tid.sbct);
	const inlineBlob = hasBlob && (opts.includeBlobs || blobSize <= opts.inlineBlobMaxBytes);
	const rawBytes = tid.thash.byteLength +
		(tid.iv?.byteLength ?? 0) +
		(tid.ct?.byteLength ?? 0) +
		(inlineBlob ? (tid.sbiv?.byteLength ?? 0) + blobSize : 0);
	// Base64 expansion (~4/3) + JSON field overhead
	return Math.ceil(rawBytes * 1.35) + 192;
}

function validateAckPatches(ackPatches: unknown): ackPatches is string[] | undefined {
	if (ackPatches === undefined) return true;
	return Array.isArray(ackPatches) &&
		ackPatches.length <= 500 &&
		ackPatches.every((p) => typeof p === 'string' && p.length >= 1 && p.length <= 256);
}

export async function handleSyncPush(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers: Headers,
): Promise<Response> {
	const { browserToken, authcode, salt, changes, ackPatches } = data;
	if (
		!isValidAuthcode(authcode) ||
		(salt !== undefined && salt !== null && (typeof salt !== 'string' || salt.length > 256)) ||
		!Array.isArray(changes) || changes.length > MAX_SYNC_PUSH_CHANGES ||
		!validateAckPatches(ackPatches)
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const found = lookupWiki(ctx, data, 'EAUTH');
	if (!found.ok) return found.response;
	const { wiki, token } = found;
	if (wiki.authcode && !constantTimeEqual(authcode, wiki.authcode)) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}
	const devCheck = await ctx.checkDeviceAuth(wiki, data, headers);
	if (!devCheck.ok) return devCheck.response;

	const maxDecodedBytes = changes.length === 1 ? MAX_SYNC_SINGLE_ITEM_DECODED_BYTES : MAX_SYNC_PUSH_DECODED_BYTES;
	const decodedChanges: Tiddler[] = [];
	const seenThashes = new Set<string>();
	let decodedTotalBytes = 0;

	try {
		for (const rawChange of changes) {
			if (!rawChange || typeof rawChange !== 'object' || typeof rawChange.thash !== 'string') {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			const { thash, iv, ct, sbiv, sbct, mtime, deleted, baseSeq, baseMtime, retainPayload } = rawChange as Record<
				string,
				unknown
			>;
			const decodedThash = decodeBase64(thash as string);
			if (decodedThash.byteLength < 1 || decodedThash.byteLength > 64) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			const canonicalThash = encodeBase64(decodedThash);
			if (seenThashes.has(canonicalThash)) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			seenThashes.add(canonicalThash);

			const isDeleted = Boolean(deleted);
			if (
				(iv !== undefined && iv !== null && typeof iv !== 'string') ||
				(ct !== undefined && ct !== null && typeof ct !== 'string') ||
				(sbiv !== undefined && sbiv !== null && typeof sbiv !== 'string') ||
				(sbct !== undefined && sbct !== null && typeof sbct !== 'string')
			) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			if (!isDeleted && (typeof iv !== 'string' || iv.length === 0 || typeof ct !== 'string' || ct.length === 0)) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}

			const decodedIv = typeof iv === 'string' && iv.length > 0 ? decodeBase64(iv) : undefined;
			const decodedCt = typeof ct === 'string' && ct.length > 0 ? decodeBase64(ct) : undefined;
			const decodedSbiv = typeof sbiv === 'string' && sbiv.length > 0 ? decodeBase64(sbiv) : undefined;
			const decodedSbct = typeof sbct === 'string' && sbct.length > 0 ? decodeBase64(sbct) : undefined;
			if (!isDeleted && (!decodedIv || decodedIv.byteLength < 1 || !decodedCt || decodedCt.byteLength < 1)) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			if (
				(decodedIv && (decodedIv.byteLength < 1 || decodedIv.byteLength > 64)) ||
				(decodedSbiv && (decodedSbiv.byteLength < 1 || decodedSbiv.byteLength > 64))
			) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			decodedTotalBytes += decodedThash.byteLength + (decodedIv?.byteLength ?? 0) +
				(decodedCt?.byteLength ?? 0) + (decodedSbiv?.byteLength ?? 0) + (decodedSbct?.byteLength ?? 0);
			if (decodedTotalBytes > maxDecodedBytes) {
				return Response.json({ error: 'ETOOLARGE' }, { headers: ctx.corsHeaders(), status: 413 });
			}

			let itemMtime: Date;
			if (mtime === undefined || mtime === null) {
				itemMtime = new Date(0);
			} else if (typeof mtime === 'string') {
				if (mtime.length === 0) {
					return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
				}
				itemMtime = new Date(mtime);
			} else if (typeof mtime === 'number') {
				if (!Number.isFinite(mtime)) {
					return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
				}
				itemMtime = new Date(mtime);
			} else {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			if (!Number.isFinite(itemMtime.getTime())) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}

			let itemBaseSeq: number | null | undefined;
			if (baseSeq === null) {
				itemBaseSeq = null;
			} else if (baseSeq !== undefined) {
				if (typeof baseSeq !== 'number' || !Number.isSafeInteger(baseSeq) || baseSeq < 0) {
					return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
				}
				itemBaseSeq = baseSeq;
			}

			let itemBaseMtime: Date | null | undefined;
			if (baseMtime === null) {
				itemBaseMtime = null;
			} else if (baseMtime !== undefined) {
				if (
					(typeof baseMtime !== 'string' || baseMtime.length === 0) &&
					(typeof baseMtime !== 'number' || !Number.isFinite(baseMtime))
				) {
					return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
				}
				itemBaseMtime = new Date(baseMtime);
				if (!Number.isFinite(itemBaseMtime.getTime())) {
					return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
				}
			}

			const wantRetainPayload = isDeleted && Boolean(retainPayload);
			decodedChanges.push({
				thash: decodedThash,
				iv: isDeleted && !wantRetainPayload ? undefined : decodedIv,
				ct: isDeleted && !wantRetainPayload ? undefined : decodedCt,
				sbiv: isDeleted && !wantRetainPayload ? undefined : decodedSbiv,
				sbct: isDeleted && !wantRetainPayload ? undefined : decodedSbct,
				mtime: itemMtime,
				deleted: isDeleted,
				baseSeq: itemBaseSeq,
				baseMtime: itemBaseMtime,
				retainPayload: wantRetainPayload,
			});
		}
	} catch (_e) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	let authFailed = false;
	let hasWritten = false;
	let headSeq = 0;
	const committed: Array<{ thash: string; mtime: string; serverSeq: number }> = [];
	const conflicts: Array<{ thash: string; serverRow: SerializedTiddlerRow | null }> = [];

	ctx.db.transaction(() => {
		const freshWiki = ctx.db.getWiki(token);
		if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(authcode, freshWiki.authcode))) {
			authFailed = true;
			return;
		}
		if (!freshWiki.authcode) ctx.db.bindWikiAuthcodeIfUnset(token, authcode);
		if (!freshWiki.salt && typeof salt === 'string' && salt.length > 0) {
			ctx.db.bindWikiSaltIfUnset(token, salt);
		}
		if (Array.isArray(ackPatches) && ackPatches.length > 0) {
			ctx.db.deletePendingPatches(token, ackPatches);
		}

		const batchWriteTimeMs = Math.max(Date.now(), ctx.db.maxMtime(token) + 1);
		for (const change of decodedChanges) {
			const res = ctx.db.upsertTiddler(token, change, batchWriteTimeMs);
			const b64hash = encodeBase64(change.thash);
			if (res.conflict) {
				const current = ctx.db.getTiddler(token, change.thash);
				conflicts.push({
					thash: b64hash,
					serverRow: current
						? serializeTiddlerRow(current, { includeBlobs: false, inlineBlobMaxBytes: DEFAULT_INLINE_BLOB_MAX_BYTES })
						: null,
				});
			} else if (res.success) {
				hasWritten = true;
				committed.push({
					thash: b64hash,
					mtime: new Date(res.mtime ?? batchWriteTimeMs).toISOString(),
					serverSeq: res.serverSeq ?? 0,
				});
			}
		}
		headSeq = ctx.db.getWikiSeqState(token).nextSeq;
	});

	if (authFailed) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}
	if (hasWritten) {
		ctx.sseBroker.notify(token, extractOrigin(headers, browserToken));
	}

	return Response.json(
		{ committed, conflicts, headSeq },
		{
			headers: ctx.corsHeaders({ 'x-server-time': String(Date.now()) }),
			status: 200,
		},
	);
}

export async function handleSyncPull(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers: Headers,
): Promise<Response> {
	const {
		authcode,
		salt,
		sinceSeq,
		maxSeq,
		limit,
		maxBytes,
		includeBlobs,
		inlineBlobMaxBytes,
		ackPatches,
	} = data;

	if (
		!isValidAuthcode(authcode) ||
		(salt !== undefined && salt !== null && (typeof salt !== 'string' || salt.length > 256)) ||
		typeof sinceSeq !== 'number' || !Number.isSafeInteger(sinceSeq) || sinceSeq < 0 ||
		(maxSeq !== undefined && (typeof maxSeq !== 'number' || !Number.isSafeInteger(maxSeq) || maxSeq < 0)) ||
		(limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) ||
		(maxBytes !== undefined && (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes < 1)) ||
		(inlineBlobMaxBytes !== undefined &&
			(typeof inlineBlobMaxBytes !== 'number' || !Number.isFinite(inlineBlobMaxBytes) || inlineBlobMaxBytes < 0)) ||
		!validateAckPatches(ackPatches)
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const found = lookupWiki(ctx, data, 'EAUTH');
	if (!found.ok) return found.response;
	const { wiki, token } = found;
	if (wiki.authcode && !constantTimeEqual(authcode, wiki.authcode)) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}
	const devCheck = await ctx.checkDeviceAuth(wiki, data, headers);
	if (!devCheck.ok) return devCheck.response;

	const effectiveLimit = Math.min(Math.max(1, limit ?? DEFAULT_SYNC_PULL_LIMIT), MAX_SYNC_PULL_LIMIT);
	const effectiveMaxBytes = Math.min(
		Math.max(64 * 1024, maxBytes ?? DEFAULT_SYNC_PULL_MAX_BYTES),
		MAX_SYNC_PULL_MAX_BYTES,
	);
	const serializeOpts = {
		includeBlobs: Boolean(includeBlobs),
		inlineBlobMaxBytes: inlineBlobMaxBytes ?? DEFAULT_INLINE_BLOB_MAX_BYTES,
	};

	const defaultApp = ctx.defaultAppFiles.get('app.html');
	const [_, appEtag] = defaultApp ? processEtag(decodeBase64Url(defaultApp.etag), headers) : [null, null];

	let authFailed = false;
	let headSeq = 0;
	let nextSeq = sinceSeq;
	let hasMore = false;
	let resetRequired = false;
	let snapshotSeq: number | undefined;
	let liveThashes: string[] | undefined;
	const changes: SerializedTiddlerRow[] = [];
	let pendingPatches: Array<{ patchId: string; watcherId: string; patch: unknown; createdAt: number }> = [];
	let syncKeyEnvelope: unknown = null;
	let syncKeyEnvelopeVersion = 0;

	ctx.db.transaction(() => {
		const freshWiki = ctx.db.getWiki(token);
		if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(authcode, freshWiki.authcode))) {
			authFailed = true;
			return;
		}
		if (freshWiki.key_envelope) {
			syncKeyEnvelope = parseStoredKeyEnvelope(freshWiki.key_envelope);
			syncKeyEnvelopeVersion = freshWiki.key_envelope_version ?? 0;
		}
		if (!freshWiki.authcode) ctx.db.bindWikiAuthcodeIfUnset(token, authcode);
		if (!freshWiki.salt && typeof salt === 'string' && salt.length > 0) {
			ctx.db.bindWikiSaltIfUnset(token, salt);
		}
		if (Array.isArray(ackPatches) && ackPatches.length > 0) {
			ctx.db.deletePendingPatches(token, ackPatches);
		}

		const seqState = ctx.db.getWikiSeqState(token);
		headSeq = seqState.nextSeq;
		resetRequired = maxSeq === undefined && sinceSeq > 0 && sinceSeq < seqState.minRetainedSeq;

		let effectiveSinceSeq = sinceSeq;
		let upperSeq = headSeq;
		if (resetRequired) {
			snapshotSeq = headSeq;
			liveThashes = ctx.db.listLiveThashes(token).map((b) => encodeBase64(b));
			effectiveSinceSeq = 0;
			upperSeq = snapshotSeq;
		} else if (typeof maxSeq === 'number' && maxSeq > 0) {
			upperSeq = Math.min(maxSeq, headSeq);
		}

		const rows = ctx.db.tiddlersChangedSinceSeq(token, effectiveSinceSeq, upperSeq, effectiveLimit + 1);
		let byteBudget = 0;
		for (const row of rows) {
			if (changes.length >= effectiveLimit) {
				hasMore = true;
				break;
			}
			const est = estimateRowBytes(row, serializeOpts);
			if (changes.length > 0 && byteBudget + est > effectiveMaxBytes) {
				hasMore = true;
				break;
			}
			changes.push(serializeTiddlerRow(row, serializeOpts));
			byteBudget += est;
		}

		if (hasMore && changes.length > 0) {
			nextSeq = changes[changes.length - 1].serverSeq;
		} else {
			nextSeq = Math.max(effectiveSinceSeq, upperSeq);
		}

		const rawPatches = ctx.db.listPendingPatches(token);
		if (rawPatches.length > 0) {
			pendingPatches = rawPatches.map((row) => {
				let parsed: unknown = null;
				try {
					parsed = JSON.parse(row.patch_json);
				} catch (_e) {
					parsed = null;
				}
				return {
					patchId: row.patch_id,
					watcherId: row.watcher_id,
					patch: parsed,
					createdAt: row.created_at,
				};
			});
		}
	});

	if (authFailed) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}

	const payload: Record<string, unknown> = {
		appEtag,
		headSeq,
		nextSeq,
		hasMore,
		resetRequired,
		changes,
	};
	if (resetRequired) {
		payload.snapshotSeq = snapshotSeq;
		payload.liveThashes = liveThashes;
	}
	if (pendingPatches.length > 0) {
		payload.pendingPatches = pendingPatches;
	}
	if (syncKeyEnvelope !== null) {
		payload.keyEnvelope = syncKeyEnvelope;
		payload.keyEnvelopeVersion = syncKeyEnvelopeVersion;
	}

	return Response.json(payload, {
		headers: ctx.corsHeaders({ 'x-server-time': String(Date.now()) }),
		status: 200,
	});
}

export async function handleGetTiddlers(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;

	const { thashes, maxBytes } = data;
	if (
		!Array.isArray(thashes) || thashes.length < 1 || thashes.length > MAX_GET_TIDDLERS ||
		(maxBytes !== undefined && (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes < 1))
	) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const decodedThashes: Uint8Array[] = [];
	const seen = new Set<string>();
	try {
		for (const raw of thashes) {
			if (typeof raw !== 'string' || raw.length === 0) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			const decoded = decodeBase64(raw);
			if (decoded.byteLength < 1 || decoded.byteLength > 64) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
			const canonical = encodeBase64(decoded);
			if (seen.has(canonical)) continue;
			seen.add(canonical);
			decodedThashes.push(decoded);
		}
	} catch (_e) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	const effectiveMaxBytes = Math.min(
		Math.max(64 * 1024, maxBytes ?? MAX_SYNC_PULL_MAX_BYTES),
		MAX_SYNC_PULL_MAX_BYTES,
	);
	const singleItemCapBytes = Math.ceil(MAX_SYNC_SINGLE_ITEM_DECODED_BYTES * 1.4);
	const serializeOpts = { includeBlobs: true, inlineBlobMaxBytes: Infinity };

	const rows = ctx.db.getTiddlersByThashes(auth.token, decodedThashes);
	const tiddlers: SerializedTiddlerRow[] = [];
	let byteBudget = 0;
	let truncated = false;
	for (const row of rows) {
		const est = estimateRowBytes(row, serializeOpts);
		if (tiddlers.length === 0 && est > singleItemCapBytes) {
			truncated = true;
			break;
		}
		if (tiddlers.length > 0 && byteBudget + est > effectiveMaxBytes) {
			truncated = true;
			break;
		}
		tiddlers.push(serializeTiddlerRow(row, serializeOpts));
		byteBudget += est;
	}

	const payload = truncated ? { tiddlers, hasMore: true, truncated: true } : { tiddlers };
	return Response.json(payload, { headers: ctx.corsHeaders(), status: 200 });
}

export async function handleVerifyAuth(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers, { allowUnregistered: true });
	if (!auth.ok) return auth.response;
	const allDevices = ctx.db.listWikiDevices(auth.token);
	const deviceRegistered = Boolean(
		auth.wiki.reauth_required !== 1 &&
			auth.proofClaims && auth.deviceId && !auth.deviceRevoked &&
			allDevices.some((d) => d.revoked_at == null && d.device_id === auth.deviceId),
	);
	const pairingRequired = !deviceRegistered &&
		(Boolean(auth.wiki.authcode) || allDevices.length > 0 || auth.wiki.reauth_required === 1);
	return Response.json(
		{
			ok: true,
			hasAuthcode: Boolean(auth.wiki.authcode),
			deviceRegistered,
			pairingRequired,
			...(auth.deviceRevoked ? { deviceRevoked: true, wipeRequested: Boolean(auth.wipeRequested) } : {}),
		},
		{
			headers: ctx.corsHeaders({ 'x-server-time': String(Date.now()) }),
			status: 200,
		},
	);
}

export async function handleGetKeyEnvelope(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	return Response.json(
		{
			keyEnvelope: parseStoredKeyEnvelope(auth.wiki.key_envelope),
			keyEnvelopeVersion: auth.wiki.key_envelope_version ?? 0,
		},
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}

export async function handleUpdateKeyEnvelope(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const stepUp = requireVaultAdminStepUp(ctx, auth.wiki, data, auth.proofClaims, headers);
	if (!stepUp.ok) return stepUp.response;
	const { browserToken, keyEnvelope, expectedVersion } = data;
	if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	const validated = validateKeyEnvelopeV2(keyEnvelope);
	if (!validated.valid) {
		return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}
	let authFailed = false;
	let updateResult: ReturnType<Datastore['updateWikiKeyEnvelope']> | null = null;
	ctx.db.transaction(() => {
		const freshWiki = ctx.db.getWiki(auth.token);
		if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(auth.authcode, freshWiki.authcode))) {
			authFailed = true;
			return;
		}
		if (!freshWiki.authcode) {
			ctx.db.bindWikiAuthcodeIfUnset(auth.token, auth.authcode);
		}
		updateResult = ctx.db.updateWikiKeyEnvelope(
			auth.token,
			validated.serialized,
			expectedVersion,
			validated.passphraseSalt,
		);
	});
	if (authFailed) {
		return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
	}
	const res = updateResult as ReturnType<Datastore['updateWikiKeyEnvelope']> | null;
	if (!res || !res.ok) {
		return Response.json(
			{
				error: 'ECONFLICT',
				keyEnvelope: parseStoredKeyEnvelope(res && !res.ok ? res.currentEnvelope : null),
				keyEnvelopeVersion: res && !res.ok ? res.currentVersion : 0,
			},
			{ headers: ctx.corsHeaders(), status: 409 },
		);
	}
	ctx.sseBroker.notify(auth.token, extractOrigin(headers, browserToken));
	return Response.json(
		{ ok: true, keyEnvelopeVersion: res.version },
		{ headers: ctx.corsHeaders(), status: 200 },
	);
}

export async function handleGetLegacyPlugins(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const row = ctx.db.getLegacyWikiPlugins(auth.token);
	if (!row) {
		return Response.json({ plugins: [], count: 0 }, { headers: ctx.corsHeaders(), status: 200 });
	}
	try {
		const decompressed = await brotliDecompressAsync(row.plugins_br, MAX_LEGACY_PLUGINS_DECOMPRESSED_BYTES);
		const rawJson = utfdec.decode(decompressed);
		const parsed = JSON.parse(rawJson);
		if (!Array.isArray(parsed)) {
			return Response.json({ error: 'EINTERNAL' }, { headers: ctx.corsHeaders(), status: 500 });
		}
		const plugins = parsed.filter(
			(item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item),
		);
		return Response.json({ plugins, count: plugins.length }, { headers: ctx.corsHeaders(), status: 200 });
	} catch (_e) {
		return Response.json({ error: 'EINTERNAL' }, { headers: ctx.corsHeaders(), status: 500 });
	}
}

export async function handleClearLegacyPlugins(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const cleared = ctx.db.deleteLegacyWikiPlugins(auth.token);
	return Response.json({ ok: true, cleared }, { headers: ctx.corsHeaders(), status: 200 });
}

export async function handleGetWikiSeed(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	if (auth.wiki.reauth_required === 1) {
		return Response.json(
			{ hasSeed: false, tiddlers: [] },
			{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store' }, status: 200 },
		);
	}
	const seed = ctx.db.getPendingWikiSeed(auth.token);
	if (!seed) {
		return Response.json(
			{ hasSeed: false, tiddlers: [] },
			{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store' }, status: 200 },
		);
	}
	try {
		const tiddlers = await decompressTemplateSeed(seed.seed_br);
		return Response.json(
			{
				hasSeed: true,
				templateId: seed.template_id,
				templateName: seed.template_name,
				sha256: seed.sha256,
				tiddlers,
			},
			{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store' }, status: 200 },
		);
	} catch (_e) {
		return Response.json({ error: 'EINTERNAL' }, { headers: ctx.corsHeaders(), status: 500 });
	}
}

export async function handleConsumeWikiSeed(
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers?: Headers,
): Promise<Response> {
	const auth = await requireWikiAndDeviceAuth(ctx, data, headers);
	if (!auth.ok) return auth.response;
	const sha256 = typeof data.sha256 === 'string' && data.sha256.length <= 128 ? data.sha256 : undefined;
	const consumed = ctx.db.consumePendingWikiSeed(auth.token, sha256);
	return Response.json(
		{ ok: true, consumed },
		{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store' }, status: 200 },
	);
}
