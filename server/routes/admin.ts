import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { encodeBase64Url } from '@std/encoding/base64url';
import { type AdminWebAuthnManager, parseBearerToken, parseTransports } from '../admin_webauthn.ts';
import { createZeroPermissionWorker } from '../worker_sandbox.ts';
import { lookupWiki, type ServerContext, utfenc } from './context.ts';

const ADMIN_RATE_LIMIT_MAX = 5;
const ADMIN_GLOBAL_RATE_LIMIT_MAX = 30;
const ADMIN_PASSKEY_OPT_RATE_LIMIT_MAX = 15;
const ADMIN_RATE_LIMIT_WINDOW_MS = 60_000;
const ADMIN_FAILURES_MAX_KEYS = 4096;
const ADMIN_VERIFY_MAX_INFLIGHT = 4;

export const ADMIN_OPS = new Set([
	'list',
	'create',
	'delete',
	'reauth',
	'admin_pairing_ticket',
	'admin_passkey_status',
	'admin_passkey_auth_options',
	'admin_passkey_auth_verify',
	'admin_passkey_register_options',
	'admin_passkey_register_verify',
	'admin_passkey_list',
	'admin_passkey_delete',
	'admin_logout',
]);

export class AdminAuthGuard {
	#failures: Map<string, { count: number; resetAt: number }> = new Map();
	#passkeyOptHits: Map<string, { count: number; resetAt: number }> = new Map();
	#globalFailures: { count: number; resetAt: number } = { count: 0, resetAt: 0 };
	#verifyInFlight = 0;

	isSaturated(): boolean {
		return this.#verifyInFlight >= ADMIN_VERIFY_MAX_INFLIGHT;
	}

	async verifyPassword(atoken: string, salt: Uint8Array, hash: Uint8Array): Promise<boolean> {
		if (salt.length < 8 || (hash.length !== 32 && hash.length !== 64)) {
			return false;
		}
		this.#verifyInFlight++;
		let worker: Worker | null = null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			worker = createZeroPermissionWorker(new URL('../argon_worker.ts', import.meta.url).href);
			const w = worker;
			const payload = { pw: utfenc.encode(atoken), salt, hash };
			return await new Promise<boolean>((resolve) => {
				let settled = false;
				const done = (ok: boolean) => {
					if (settled) return;
					settled = true;
					if (timer !== undefined) clearTimeout(timer);
					resolve(ok);
				};
				timer = setTimeout(() => done(false), 5000);
				w.onerror = (evt) => {
					evt.preventDefault?.();
					done(false);
				};
				w.onmessage = (evt) => {
					const msg = evt.data as { ready?: boolean; ok?: boolean } | null;
					if (msg?.ready) {
						w.postMessage(payload);
						return;
					}
					done(Boolean(msg?.ok));
				};
			});
		} catch (_e) {
			return false;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			try {
				worker?.terminate();
			} catch (_e) {
				// ignore
			}
			this.#verifyInFlight--;
		}
	}

	getClientIp(req: Request, trustProxy: boolean, info?: Deno.ServeHandlerInfo): string {
		if (trustProxy) {
			const xff = req.headers.get('x-forwarded-for');
			if (xff) {
				const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
				if (parts.length > 0) return parts[parts.length - 1].slice(0, 64);
			}
			const xRealIp = req.headers.get('x-real-ip')?.trim();
			if (xRealIp) return xRealIp.slice(0, 64);
			const cf = req.headers.get('cf-connecting-ip')?.trim();
			if (cf) return cf.slice(0, 64);
		}
		const remote = info?.remoteAddr as Deno.NetAddr | undefined;
		return (remote?.hostname || 'local').slice(0, 64);
	}

	checkRateLimit(ctx: ServerContext, clientIp: string): Response | null {
		const now = Date.now();
		if (this.#globalFailures.resetAt <= now) {
			this.#globalFailures = { count: 0, resetAt: 0 };
		} else if (this.#globalFailures.count >= ADMIN_GLOBAL_RATE_LIMIT_MAX) {
			const retryAfter = String(Math.max(1, Math.ceil((this.#globalFailures.resetAt - now) / 1000)));
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...ctx.corsHeaders(), 'retry-after': retryAfter }, status: 429 },
			);
		}
		const entry = this.#failures.get(clientIp);
		if (!entry) return null;
		if (entry.resetAt <= now) {
			this.#failures.delete(clientIp);
			return null;
		}
		if (entry.count >= ADMIN_RATE_LIMIT_MAX) {
			const retryAfter = String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000)));
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...ctx.corsHeaders(), 'retry-after': retryAfter }, status: 429 },
			);
		}
		return null;
	}

	recordAttempt(clientIp: string, failedAuth: boolean): void {
		const now = Date.now();
		if (!failedAuth) {
			this.#failures.delete(clientIp);
			return;
		}
		if (this.#globalFailures.resetAt <= now) {
			this.#globalFailures = { count: 1, resetAt: now + ADMIN_RATE_LIMIT_WINDOW_MS };
		} else {
			this.#globalFailures.count++;
		}
		if (!this.#failures.has(clientIp) && this.#failures.size >= ADMIN_FAILURES_MAX_KEYS) {
			for (const [k, v] of this.#failures) {
				if (v.resetAt <= now) this.#failures.delete(k);
			}
			if (this.#failures.size >= ADMIN_FAILURES_MAX_KEYS) {
				const oldest = this.#failures.keys().next().value;
				if (oldest !== undefined) this.#failures.delete(oldest);
			}
		}
		const prev = this.#failures.get(clientIp);
		if (!prev || prev.resetAt <= now) {
			this.#failures.set(clientIp, { count: 1, resetAt: now + ADMIN_RATE_LIMIT_WINDOW_MS });
		} else {
			prev.count++;
		}
	}

	checkPasskeyOptionsRateLimit(ctx: ServerContext, clientIp: string): Response | null {
		const now = Date.now();
		if (!this.#passkeyOptHits.has(clientIp) && this.#passkeyOptHits.size >= ADMIN_FAILURES_MAX_KEYS) {
			for (const [k, v] of this.#passkeyOptHits) {
				if (v.resetAt <= now) this.#passkeyOptHits.delete(k);
			}
			if (this.#passkeyOptHits.size >= ADMIN_FAILURES_MAX_KEYS) {
				const oldest = this.#passkeyOptHits.keys().next().value;
				if (oldest !== undefined) this.#passkeyOptHits.delete(oldest);
			}
		}
		const prev = this.#passkeyOptHits.get(clientIp);
		if (!prev || prev.resetAt <= now) {
			this.#passkeyOptHits.set(clientIp, { count: 1, resetAt: now + ADMIN_RATE_LIMIT_WINDOW_MS });
			return null;
		}
		if (prev.count >= ADMIN_PASSKEY_OPT_RATE_LIMIT_MAX) {
			const retryAfter = String(Math.max(1, Math.ceil((prev.resetAt - now) / 1000)));
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store', 'retry-after': retryAfter }, status: 429 },
			);
		}
		prev.count++;
		return null;
	}
}

export async function handleAdminRpc(
	ctx: ServerContext,
	guard: AdminAuthGuard,
	webauthn: AdminWebAuthnManager,
	op: string,
	data: Record<string, unknown>,
	req: Request,
	info?: Deno.ServeHandlerInfo,
): Promise<Response> {
	const clientIp = guard.getClientIp(req, ctx.trustProxy, info);
	const blocked = guard.checkRateLimit(ctx, clientIp);
	if (blocked) return blocked;

	const noStoreHeaders = { ...ctx.corsHeaders(), 'cache-control': 'no-store' };

	if (op === 'admin_passkey_status') {
		return Response.json(
			{ passkeyCount: ctx.db.countAdminPasskeys() },
			{ headers: noStoreHeaders, status: 200 },
		);
	}

	if (op === 'admin_passkey_auth_options') {
		const optBlocked = guard.checkPasskeyOptionsRateLimit(ctx, clientIp);
		if (optBlocked) return optBlocked;
		const res = await webauthn.createAuthenticationOptions(ctx.db, req, ctx.trustProxy);
		if (!res.ok) {
			return Response.json({ error: res.error }, { headers: noStoreHeaders, status: res.status });
		}
		return Response.json(
			{ challengeId: res.challengeId, options: res.options },
			{ headers: noStoreHeaders, status: 200 },
		);
	}

	if (op === 'admin_passkey_auth_verify') {
		const challengeId = typeof data.challengeId === 'string' ? data.challengeId : '';
		const response = data.response as AuthenticationResponseJSON | undefined;
		if (!challengeId || !response || typeof response !== 'object') {
			return Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		}
		const res = await webauthn.verifyAuthentication(ctx.db, challengeId, response);
		if (!res.ok) {
			if (res.status === 401) guard.recordAttempt(clientIp, true);
			return Response.json({ error: res.error }, { headers: noStoreHeaders, status: res.status });
		}
		guard.recordAttempt(clientIp, false);
		return Response.json(
			{ bearerToken: res.bearerToken, expiresAt: res.expiresAt, label: res.label },
			{ headers: noStoreHeaders, status: 200 },
		);
	}

	const bearerToken = parseBearerToken(req.headers);
	if (bearerToken) {
		if (!webauthn.sessions.verifyAndTouch(bearerToken)) {
			guard.recordAttempt(clientIp, true);
			return Response.json({ error: 'EAUTH' }, { headers: noStoreHeaders, status: 401 });
		}
	} else {
		if (typeof data.atoken !== 'string') {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		if (ctx.isAdminVerifySaturated()) {
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: ctx.corsHeaders({ 'retry-after': '1' }), status: 429 },
			);
		}
		if (!(await ctx.adminPasswordCorrect(data.atoken))) {
			guard.recordAttempt(clientIp, true);
			return Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 });
		}
	}

	let resp: Response;
	if (op === 'admin_logout') {
		if (bearerToken) webauthn.sessions.revokeSession(bearerToken);
		resp = Response.json({ ok: true }, { headers: noStoreHeaders, status: 200 });
	} else if (op === 'admin_passkey_register_options') {
		const res = await webauthn.createRegistrationOptions(ctx.db, req, ctx.trustProxy);
		if (!res.ok) {
			resp = Response.json({ error: res.error }, { headers: noStoreHeaders, status: res.status });
		} else {
			resp = Response.json(
				{ challengeId: res.challengeId, options: res.options },
				{ headers: noStoreHeaders, status: 200 },
			);
		}
	} else if (op === 'admin_passkey_register_verify') {
		const challengeId = typeof data.challengeId === 'string' ? data.challengeId : '';
		const response = data.response as RegistrationResponseJSON | undefined;
		const label = typeof data.label === 'string' ? data.label : undefined;
		if (!challengeId || !response || typeof response !== 'object') {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else {
			const res = await webauthn.verifyAndSaveRegistration(ctx.db, challengeId, response, label);
			if (!res.ok) {
				resp = Response.json({ error: res.error }, { headers: noStoreHeaders, status: res.status });
			} else {
				resp = Response.json(
					{ ok: true, credId: res.credId, label: res.label, createdAt: res.createdAt },
					{ headers: noStoreHeaders, status: 201 },
				);
			}
		}
	} else if (op === 'admin_passkey_list') {
		const passkeys = ctx.db.listAdminPasskeys().map((p) => ({
			credId: p.cred_id,
			label: p.label,
			createdAt: p.created_at,
			lastUsedAt: p.last_used_at,
			transports: parseTransports(p.transports) ?? [],
		}));
		resp = Response.json({ passkeys }, { headers: noStoreHeaders, status: 200 });
	} else if (op === 'admin_passkey_delete') {
		const credId = typeof data.credId === 'string' ? data.credId.trim() : '';
		if (!credId) {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else {
			const deleted = ctx.db.deleteAdminPasskey(credId);
			if (deleted) {
				webauthn.sessions.revokeByCredId(credId);
			}
			resp = deleted
				? Response.json({ ok: true }, { headers: noStoreHeaders, status: 200 })
				: Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
		}
	} else if (op === 'list') {
		const wikis = ctx.db.listWikis().map((w) => ({
			...w,
			activeDeviceCount: ctx.db.listWikiDevices(w.token).filter((d) => d.revoked_at === null).length,
		}));
		resp = Response.json({ wikis }, { headers: ctx.corsHeaders(), status: 200 });
	} else if (op === 'create') {
		const { note } = data;
		if (note !== undefined && (typeof note !== 'string' || note.length > 1024)) {
			resp = Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		} else {
			const token = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
			ctx.db.createWiki(token, note);
			resp = Response.json({ token }, { headers: ctx.corsHeaders(), status: 201 });
		}
	} else if (op === 'delete') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			ctx.db.deleteWiki(found.token);
			ctx.sseBroker.disconnectWiki(found.token);
			resp = Response.json({}, { headers: ctx.corsHeaders(), status: 200 });
		}
	} else if (op === 'reauth') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			ctx.db.clearWikiAuth(found.token);
			ctx.sseBroker.disconnectWiki(found.token);
			const { ticket, expiresAt } = ctx.mintPairingTicket(found.token);
			resp = Response.json(
				{ ticket, expiresAt },
				{ headers: noStoreHeaders, status: 200 },
			);
		}
	} else if (op === 'admin_pairing_ticket') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			const { ticket, expiresAt } = ctx.mintPairingTicket(found.token);
			resp = Response.json(
				{ ticket, expiresAt },
				{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store' }, status: 200 },
			);
		}
	} else {
		resp = Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
	}

	if (resp.status !== 400 && resp.status !== 429) {
		guard.recordAttempt(clientIp, false);
	}
	return resp;
}
