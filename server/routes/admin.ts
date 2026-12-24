import { createHash } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { encodeBase64Url } from '@std/encoding/base64url';
import {
	type AdminWebAuthnManager,
	parseBearerToken,
	parseTransports,
	resolveWebAuthnContext,
} from '../admin_webauthn.ts';
import type { WikiTemplateRow, WikiTemplateSummary } from '../data.d.ts';
import {
	hostMatchesConfigured,
	normalizeCustomDomain,
	normalizeRateLimitIp,
	type ProxyConfig,
	type ProxyMode,
	resolveClientIpFromHeaders,
	resolveRequestMeta,
} from '../proxy.ts';
import { runDailyTombstoneMaintenance } from '../scheduler.ts';
import { SHARE_ID_RE } from '../share_routes.ts';
import {
	EMPTY_TEMPLATE_ID,
	ENV_DEFAULT_TEMPLATE_ID,
	MAX_TEMPLATE_DESC_LEN,
	MAX_TEMPLATE_NAME_LEN,
	MAX_TEMPLATE_UPLOAD_BYTES,
	MAX_TEMPLATES_PER_SERVER,
	parseBaseWikiTemplate,
	TemplateParseError,
	type WikiTemplateSummaryDetails,
} from '../template_parser.ts';
import { createZeroPermissionWorker } from '../worker_sandbox.ts';
import {
	BodyConcurrencyLimitError,
	BodyReadTimeoutError,
	BodyTooLargeError,
	DEVICE_ID_RE,
	lookupWiki,
	readBytesBounded,
	readJsonBounded,
	type ServerContext,
	utfenc,
} from './context.ts';

const TEMPLATE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const ADMIN_RATE_LIMIT_MAX = 5;
const ADMIN_GLOBAL_RATE_LIMIT_MAX = 30;
const ADMIN_PASSKEY_OPT_RATE_LIMIT_MAX = 15;
const ADMIN_RATE_LIMIT_WINDOW_MS = 60_000;
const ADMIN_FAILURES_MAX_KEYS = 4096;
const ADMIN_VERIFY_MAX_INFLIGHT = 4;
const MAX_PASSKEY_LABEL_LEN = 80;
const MAX_BACKUP_AUTH_BODY_BYTES = 8 * 1024;
const BACKUP_STREAM_CHUNK_BYTES = 64 * 1024;

function resolveBackupTempDir(dbPath: string | undefined): string | undefined {
	if (!dbPath) return undefined;
	const trimmed = dbPath.trim();
	if (!trimmed || trimmed === ':memory:' || trimmed.startsWith('file::memory:')) {
		return undefined;
	}
	const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
	if (lastSlash < 0) return '.';
	if (lastSlash === 0) return trimmed.slice(0, 1);
	return trimmed.slice(0, lastSlash);
}

async function removeBackupTempFiles(tmpPath: string): Promise<void> {
	for (const suffix of ['', '-wal', '-shm']) {
		try {
			await Deno.remove(`${tmpPath}${suffix}`);
		} catch (_e) {
			// ignore cleanup error
		}
	}
}

async function hashFileStreaming(path: string): Promise<{ sha256: string; byteLength: number }> {
	const hasher = createHash('sha256');
	let byteLength = 0;
	const file = await Deno.open(path, { read: true });
	try {
		const buf = new Uint8Array(BACKUP_STREAM_CHUNK_BYTES);
		while (true) {
			const n = await file.read(buf);
			if (n === null) break;
			if (n > 0) {
				hasher.update(buf.subarray(0, n));
				byteLength += n;
			}
		}
	} finally {
		try {
			file.close();
		} catch (_e) {
			// ignore
		}
	}
	return { sha256: hasher.digest('hex'), byteLength };
}

export const ADMIN_OPS = new Set([
	'list',
	'create',
	'delete',
	'reauth',
	'admin_pairing_ticket',
	'admin_update_note',
	'admin_update_domain',
	'admin_wiki_detail',
	'admin_device_revoke',
	'admin_device_disconnect',
	'admin_share_revoke',
	'admin_watcher_delete',
	'admin_push_clear',
	'admin_server_status',
	'admin_run_maintenance',
	'admin_db_verify',
	'admin_db_gc',
	'admin_passkey_status',
	'admin_passkey_auth_options',
	'admin_passkey_auth_verify',
	'admin_passkey_register_options',
	'admin_passkey_register_verify',
	'admin_passkey_list',
	'admin_passkey_rename',
	'admin_passkey_delete',
	'admin_logout',
	'admin_logout_all',
	'admin_template_list',
	'admin_template_set_default',
	'admin_template_update',
	'admin_template_delete',
]);

function parseTemplateSummaryJson(raw: string): WikiTemplateSummaryDetails {
	try {
		const parsed = JSON.parse(raw) as Partial<WikiTemplateSummaryDetails>;
		return {
			plugins: Array.isArray(parsed.plugins) ? parsed.plugins : [],
			themes: Array.isArray(parsed.themes) ? parsed.themes : [],
			languages: Array.isArray(parsed.languages) ? parsed.languages : [],
			sampleTitles: Array.isArray(parsed.sampleTitles) ? parsed.sampleTitles : [],
			strippedCount: typeof parsed.strippedCount === 'number' ? parsed.strippedCount : 0,
			sourceFormat: parsed.sourceFormat === 'json' ? 'json' : 'html',
			...(typeof parsed.sourceTwVersion === 'string' && parsed.sourceTwVersion.trim()
				? { sourceTwVersion: parsed.sourceTwVersion.trim().slice(0, 32) }
				: {}),
		};
	} catch (_e) {
		return {
			plugins: [],
			themes: [],
			languages: [],
			sampleTitles: [],
			strippedCount: 0,
			sourceFormat: 'html',
		};
	}
}

function serializeTemplateSummary(item: WikiTemplateSummary, source: 'db' | 'env') {
	return {
		templateId: item.templateId,
		name: item.name,
		description: item.description,
		sourceFilename: item.sourceFilename,
		sha256: item.sha256,
		rawSize: item.rawSize,
		compressedSize: item.compressedSize,
		tiddlerCount: item.tiddlerCount,
		pluginCount: item.pluginCount,
		themeCount: item.themeCount,
		summary: parseTemplateSummaryJson(item.summaryJson),
		createdAt: item.createdAt,
		updatedAt: item.updatedAt,
		source,
	};
}

function envTemplateToSummary(row: WikiTemplateRow) {
	return serializeTemplateSummary(
		{
			templateId: row.template_id,
			name: row.name,
			description: row.description,
			sourceFilename: row.source_filename,
			sha256: row.sha256,
			rawSize: row.raw_size,
			compressedSize: row.seed_br.byteLength,
			tiddlerCount: row.tiddler_count,
			pluginCount: row.plugin_count,
			themeCount: row.theme_count,
			summaryJson: row.summary_json,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		},
		'env',
	);
}

function resolveTemplateRow(ctx: ServerContext, templateId: string): WikiTemplateRow | null {
	if (templateId === EMPTY_TEMPLATE_ID) return null;
	if (templateId === ENV_DEFAULT_TEMPLATE_ID) return ctx.envBaseTemplate;
	return ctx.db.getWikiTemplate(templateId) ?? null;
}

function defaultTemplateStatusSummary(ctx: ServerContext): {
	id: string;
	name: string;
	source: 'empty' | 'env' | 'db';
	templateCount: number;
} {
	const effectiveId = ctx.resolveDefaultTemplateId();
	const templates = ctx.db.listWikiTemplates();
	if (effectiveId === ENV_DEFAULT_TEMPLATE_ID && ctx.envBaseTemplate) {
		return {
			id: ENV_DEFAULT_TEMPLATE_ID,
			name: ctx.envBaseTemplate.name,
			source: 'env',
			templateCount: templates.length,
		};
	}
	if (effectiveId !== EMPTY_TEMPLATE_ID) {
		const found = templates.find((t) => t.templateId === effectiveId);
		if (found) {
			return {
				id: found.templateId,
				name: found.name,
				source: 'db',
				templateCount: templates.length,
			};
		}
	}
	return {
		id: EMPTY_TEMPLATE_ID,
		name: 'Default Empty (TiddlyWiki 5)',
		source: 'empty',
		templateCount: templates.length,
	};
}

export class AdminAuthGuard {
	#failures: Map<string, { count: number; resetAt: number }> = new Map();
	#passkeyOptHits: Map<string, { count: number; resetAt: number }> = new Map();
	#globalFailures: { count: number; resetAt: number } = { count: 0, resetAt: 0 };
	#verifyInFlight = 0;
	#dbOpInFlight = false;

	isSaturated(): boolean {
		return this.#verifyInFlight >= ADMIN_VERIFY_MAX_INFLIGHT;
	}

	tryAcquireDbOpLock(): boolean {
		if (this.#dbOpInFlight) return false;
		this.#dbOpInFlight = true;
		return true;
	}

	releaseDbOpLock(): void {
		this.#dbOpInFlight = false;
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

	getClientIp(
		req: Request,
		trustProxy: boolean,
		info?: Deno.ServeHandlerInfo,
		trustProxyHops = 1,
		options?: { proxyMode?: ProxyMode; trustedProxyIps?: readonly string[] },
	): string {
		const remote = info?.remoteAddr as Deno.NetAddr | undefined;
		return resolveClientIpFromHeaders(
			req.headers,
			trustProxy,
			remote ? { remoteAddr: { hostname: remote.hostname } } : undefined,
			trustProxyHops,
			options,
		).ip;
	}

	#rateLimitKey(rawIp: string): string {
		const trimmed = typeof rawIp === 'string' ? rawIp.trim() : '';
		return normalizeRateLimitIp(trimmed) || trimmed || 'local';
	}

	#isLoopbackIp(rawIp: string): boolean {
		const trimmed = typeof rawIp === 'string' ? rawIp.trim().toLowerCase() : '';
		if (!trimmed) return false;
		if (trimmed === 'local') return true;
		const bracketEnd = trimmed.startsWith('[') ? trimmed.indexOf(']') : -1;
		const unwrapped = bracketEnd > 1 ? trimmed.slice(1, bracketEnd) : trimmed;
		if (unwrapped === '::1' || unwrapped === '0:0:0:0:0:0:0:1' || unwrapped === '::ffff:127.0.0.1') {
			return true;
		}
		const normalized = normalizeRateLimitIp(trimmed);
		return normalized === '127.0.0.1' || normalized.startsWith('127.');
	}

	checkRateLimit(
		ctx: ServerContext,
		clientIp: string,
		options?: { exemptFromGlobal?: boolean },
	): Response | null {
		const key = this.#rateLimitKey(clientIp);
		const now = Date.now();
		const exemptGlobal = options?.exemptFromGlobal === true || this.#isLoopbackIp(clientIp);
		if (this.#globalFailures.resetAt <= now) {
			this.#globalFailures = { count: 0, resetAt: 0 };
		} else if (!exemptGlobal && this.#globalFailures.count >= ADMIN_GLOBAL_RATE_LIMIT_MAX) {
			const retryAfter = String(Math.max(1, Math.ceil((this.#globalFailures.resetAt - now) / 1000)));
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store', 'retry-after': retryAfter }, status: 429 },
			);
		}
		const entry = this.#failures.get(key);
		if (!entry) return null;
		if (entry.resetAt <= now) {
			this.#failures.delete(key);
			return null;
		}
		if (entry.count >= ADMIN_RATE_LIMIT_MAX) {
			const retryAfter = String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000)));
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...ctx.corsHeaders(), 'cache-control': 'no-store', 'retry-after': retryAfter }, status: 429 },
			);
		}
		return null;
	}

	recordAttempt(clientIp: string, failedAuth: boolean): void {
		const key = this.#rateLimitKey(clientIp);
		const now = Date.now();
		if (!failedAuth) {
			this.#failures.delete(key);
			return;
		}
		if (this.#globalFailures.resetAt <= now) {
			this.#globalFailures = { count: 1, resetAt: now + ADMIN_RATE_LIMIT_WINDOW_MS };
		} else {
			this.#globalFailures.count++;
		}
		if (!this.#failures.has(key) && this.#failures.size >= ADMIN_FAILURES_MAX_KEYS) {
			for (const [k, v] of this.#failures) {
				if (v.resetAt <= now) this.#failures.delete(k);
			}
			while (this.#failures.size >= ADMIN_FAILURES_MAX_KEYS) {
				let evictKey: string | undefined;
				for (const [k, v] of this.#failures) {
					if (v.count < ADMIN_RATE_LIMIT_MAX) {
						evictKey = k;
						break;
					}
				}
				if (evictKey === undefined) {
					evictKey = this.#failures.keys().next().value;
				}
				if (evictKey === undefined) break;
				this.#failures.delete(evictKey);
			}
		}
		const prev = this.#failures.get(key);
		if (!prev || prev.resetAt <= now) {
			this.#failures.set(key, { count: 1, resetAt: now + ADMIN_RATE_LIMIT_WINDOW_MS });
		} else {
			prev.count++;
		}
	}

	checkPasskeyOptionsRateLimit(ctx: ServerContext, clientIp: string): Response | null {
		const key = this.#rateLimitKey(clientIp);
		const now = Date.now();
		if (!this.#passkeyOptHits.has(key) && this.#passkeyOptHits.size >= ADMIN_FAILURES_MAX_KEYS) {
			for (const [k, v] of this.#passkeyOptHits) {
				if (v.resetAt <= now) this.#passkeyOptHits.delete(k);
			}
			while (this.#passkeyOptHits.size >= ADMIN_FAILURES_MAX_KEYS) {
				let evictKey: string | undefined;
				for (const [k, v] of this.#passkeyOptHits) {
					if (v.count < ADMIN_PASSKEY_OPT_RATE_LIMIT_MAX) {
						evictKey = k;
						break;
					}
				}
				if (evictKey === undefined) {
					evictKey = this.#passkeyOptHits.keys().next().value;
				}
				if (evictKey === undefined) break;
				this.#passkeyOptHits.delete(evictKey);
			}
		}
		const prev = this.#passkeyOptHits.get(key);
		if (!prev || prev.resetAt <= now) {
			this.#passkeyOptHits.set(key, { count: 1, resetAt: now + ADMIN_RATE_LIMIT_WINDOW_MS });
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

function validateWikiCustomDomainInput(
	ctx: ServerContext,
	rawDomain: unknown,
): { ok: true; customDomain: string | null } | { ok: false; error: string; status: number } {
	if (rawDomain === undefined || rawDomain === null) {
		return { ok: true, customDomain: null };
	}
	if (typeof rawDomain !== 'string') {
		return { ok: false, error: 'EINVALIDDOMAIN', status: 400 };
	}
	const trimmed = rawDomain.trim();
	if (!trimmed) {
		return { ok: true, customDomain: null };
	}
	const normalized = normalizeCustomDomain(trimmed);
	if (!normalized) {
		return { ok: false, error: 'EINVALIDDOMAIN', status: 400 };
	}
	if (ctx.adminHost) {
		const normHost = normalized.split(':')[0];
		const adminHostname = ctx.adminHost.split(':')[0];
		if (normalized === ctx.adminHost || normHost === adminHostname) {
			return { ok: false, error: 'EADMINHOSTCONFLICT', status: 409 };
		}
	}
	if (ctx.requestMeta && hostMatchesConfigured(ctx.requestMeta, normalized)) {
		return { ok: false, error: 'EADMINHOSTCONFLICT', status: 409 };
	}
	return { ok: true, customDomain: normalized };
}

export async function handleAdminRpc(
	ctx: ServerContext,
	guard: AdminAuthGuard,
	webauthn: AdminWebAuthnManager,
	op: string,
	data: Record<string, unknown>,
	req: Request,
	info?: Deno.ServeHandlerInfo,
	isAdminListener = false,
): Promise<Response> {
	const remote = info?.remoteAddr as Deno.NetAddr | undefined;
	const proxyInfo = remote ? { remoteAddr: { hostname: remote.hostname } } : undefined;
	const proxyConfig: ProxyConfig = {
		trustProxy: ctx.trustProxy,
		trustProxyHops: ctx.trustProxyHops,
		proxyMode: ctx.proxyMode,
		trustForwardedHost: ctx.trustForwardedHost,
		trustForwardedPrefix: ctx.trustForwardedPrefix,
		trustedProxyIps: ctx.trustedProxyIps,
	};
	const clientIp = guard.getClientIp(req, ctx.trustProxy, info, ctx.trustProxyHops, {
		proxyMode: ctx.proxyMode,
		trustedProxyIps: ctx.trustedProxyIps,
	});
	const blocked = guard.checkRateLimit(ctx, clientIp, { exemptFromGlobal: isAdminListener });
	if (blocked) return blocked;

	const noStoreHeaders = { ...ctx.corsHeaders(), 'cache-control': 'no-store' };

	if (op === 'admin_passkey_status') {
		const statusBlocked = guard.checkPasskeyOptionsRateLimit(ctx, clientIp);
		if (statusBlocked) return statusBlocked;
		return Response.json(
			{ passkeyCount: ctx.db.countAdminPasskeys() },
			{ headers: noStoreHeaders, status: 200 },
		);
	}

	if (op === 'admin_passkey_auth_options') {
		const optBlocked = guard.checkPasskeyOptionsRateLimit(ctx, clientIp);
		if (optBlocked) return optBlocked;
		const res = await webauthn.createAuthenticationOptions(
			ctx.db,
			req,
			proxyConfig,
			ctx.trustProxyHops,
			proxyInfo,
			ctx.adminHost,
			clientIp,
		);
		if (!res.ok) {
			return Response.json(
				{ error: res.error },
				{
					headers: res.status === 429 ? { ...noStoreHeaders, 'retry-after': '10' } : noStoreHeaders,
					status: res.status,
				},
			);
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
			if (res.status === 401 || res.error === 'ECHALLENGEEXPIRED') {
				guard.recordAttempt(clientIp, true);
			}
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
			return Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		}
		if (ctx.isAdminVerifySaturated()) {
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...noStoreHeaders, 'retry-after': '1' }, status: 429 },
			);
		}
		if (!(await ctx.adminPasswordCorrect(data.atoken))) {
			guard.recordAttempt(clientIp, true);
			return Response.json({ error: 'EAUTH' }, { headers: noStoreHeaders, status: 401 });
		}
	}

	let resp: Response;
	if (op === 'admin_logout') {
		if (bearerToken) webauthn.sessions.revokeSession(bearerToken);
		resp = Response.json({ ok: true }, { headers: noStoreHeaders, status: 200 });
	} else if (op === 'admin_logout_all') {
		const keepCurrent = data.keepCurrent === true && Boolean(bearerToken);
		const revokedCount = webauthn.sessions.revokeAllSessions(keepCurrent ? bearerToken : null);
		resp = Response.json({ ok: true, revokedCount }, { headers: noStoreHeaders, status: 200 });
	} else if (op === 'admin_passkey_register_options') {
		const res = await webauthn.createRegistrationOptions(
			ctx.db,
			req,
			proxyConfig,
			ctx.trustProxyHops,
			proxyInfo,
			ctx.adminHost,
			clientIp,
		);
		if (!res.ok) {
			resp = Response.json(
				{ error: res.error },
				{
					headers: res.status === 429 ? { ...noStoreHeaders, 'retry-after': '10' } : noStoreHeaders,
					status: res.status,
				},
			);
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
		const webauthnCtx = resolveWebAuthnContext(req, proxyConfig, ctx.trustProxyHops, proxyInfo, ctx.adminHost);
		const sessionExpiry = bearerToken ? webauthn.sessions.getSessionExpiry(bearerToken) : null;
		const passkeys = ctx.db.listAdminPasskeys().map((p) => ({
			credId: p.cred_id,
			label: p.label,
			signCount: p.sign_count,
			createdAt: p.created_at,
			lastUsedAt: p.last_used_at,
			transports: parseTransports(p.transports) ?? [],
		}));
		resp = Response.json(
			{
				passkeys,
				rpId: webauthnCtx.ok ? webauthnCtx.rpID : null,
				userId: webauthn.getAdminUserIdB64Url(ctx.db),
				activeSessionCount: webauthn.sessions.getActiveSessionCount(),
				currentSessionExpiresAt: sessionExpiry?.expiresAt ?? null,
			},
			{ headers: noStoreHeaders, status: 200 },
		);
	} else if (op === 'admin_passkey_rename') {
		const credId = typeof data.credId === 'string' ? data.credId.trim() : '';
		const rawLabel = typeof data.label === 'string' ? data.label.trim() : '';
		const label = rawLabel.slice(0, MAX_PASSKEY_LABEL_LEN);
		if (!credId || !label) {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else {
			const renamed = ctx.db.renameAdminPasskey(credId, label);
			resp = renamed
				? Response.json({ ok: true, credId, label }, { headers: noStoreHeaders, status: 200 })
				: Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
		}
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
		const wikis = ctx.db.listWikisRich(Date.now()).map((w) => ({
			...w,
			sseConnectionCount: ctx.sseBroker.wikiConnectionCount(w.token),
			onlineDeviceCount: ctx.sseBroker.onlineDeviceIds(w.token).size,
		}));
		resp = Response.json({ wikis }, { headers: noStoreHeaders, status: 200 });
	} else if (op === 'create') {
		const { note, templateId: rawTemplateId, customDomain: rawCustomDomain } = data;
		const domainCheck = validateWikiCustomDomainInput(ctx, rawCustomDomain);
		if (note !== undefined && (typeof note !== 'string' || note.length > 1024)) {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else if (!domainCheck.ok) {
			resp = Response.json({ error: domainCheck.error }, { headers: noStoreHeaders, status: domainCheck.status });
		} else if (
			rawTemplateId !== undefined &&
			rawTemplateId !== null &&
			(typeof rawTemplateId !== 'string' || rawTemplateId.length > 128)
		) {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else {
			const requestedId = typeof rawTemplateId === 'string' && rawTemplateId.trim() ? rawTemplateId.trim() : null;
			let selectedTemplate: WikiTemplateRow | null = null;
			let effectiveTemplateId = EMPTY_TEMPLATE_ID;
			let templateError: Response | null = null;

			if (requestedId !== null) {
				if (requestedId === EMPTY_TEMPLATE_ID) {
					effectiveTemplateId = EMPTY_TEMPLATE_ID;
				} else if (requestedId === ENV_DEFAULT_TEMPLATE_ID) {
					if (!ctx.envBaseTemplate) {
						templateError = Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
					} else {
						selectedTemplate = ctx.envBaseTemplate;
						effectiveTemplateId = ENV_DEFAULT_TEMPLATE_ID;
					}
				} else if (!TEMPLATE_ID_RE.test(requestedId)) {
					templateError = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
				} else {
					const found = ctx.db.getWikiTemplate(requestedId);
					if (!found) {
						templateError = Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
					} else {
						selectedTemplate = found;
						effectiveTemplateId = found.template_id;
					}
				}
			} else {
				effectiveTemplateId = ctx.resolveDefaultTemplateId();
				selectedTemplate = resolveTemplateRow(ctx, effectiveTemplateId);
			}

			if (templateError) {
				resp = templateError;
			} else {
				const token = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
				const now = Date.now();
				try {
					ctx.db.transaction(() => {
						ctx.db.createWiki(token, note, domainCheck.customDomain);
						if (selectedTemplate) {
							ctx.db.setPendingWikiSeed({
								token,
								template_id: selectedTemplate.template_id,
								template_name: selectedTemplate.name,
								sha256: selectedTemplate.sha256,
								seed_br: selectedTemplate.seed_br,
								raw_size: selectedTemplate.raw_size,
								tiddler_count: selectedTemplate.tiddler_count,
								plugin_count: selectedTemplate.plugin_count,
								theme_count: selectedTemplate.theme_count,
								created_at: now,
							});
						}
					});
					resp = Response.json(
						{
							token,
							customDomain: domainCheck.customDomain,
							templateId: effectiveTemplateId,
							templateName: selectedTemplate ? selectedTemplate.name : 'Default Empty (TiddlyWiki 5)',
						},
						{ headers: noStoreHeaders, status: 201 },
					);
				} catch (err) {
					const msg = String((err as Error)?.message || err);
					if (/UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(msg)) {
						resp = Response.json({ error: 'EDOMAINCONFLICT' }, { headers: noStoreHeaders, status: 409 });
					} else {
						throw err;
					}
				}
			}
		}
	} else if (op === 'admin_update_domain') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			const domainCheck = validateWikiCustomDomainInput(ctx, data.customDomain);
			if (!domainCheck.ok) {
				resp = Response.json({ error: domainCheck.error }, { headers: noStoreHeaders, status: domainCheck.status });
			} else {
				const updated = ctx.db.updateWikiDomain(found.token, domainCheck.customDomain);
				if (!updated.ok) {
					if (updated.reason === 'conflict') {
						resp = Response.json({ error: 'EDOMAINCONFLICT' }, { headers: noStoreHeaders, status: 409 });
					} else {
						resp = Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
					}
				} else {
					resp = Response.json(
						{ ok: true, customDomain: domainCheck.customDomain },
						{ headers: noStoreHeaders, status: 200 },
					);
				}
			}
		}
	} else if (op === 'admin_template_list') {
		const configuredDefault = ctx.db.getServerConfig('default_template_id') ?? null;
		const effectiveDefaultTemplateId = ctx.resolveDefaultTemplateId();
		const templates = ctx.db.listWikiTemplates().map((t) => serializeTemplateSummary(t, 'db'));
		const envTemplate = ctx.envBaseTemplate ? envTemplateToSummary(ctx.envBaseTemplate) : null;
		resp = Response.json(
			{
				configuredDefaultTemplateId: configuredDefault,
				effectiveDefaultTemplateId,
				envTemplate,
				templates,
			},
			{ headers: noStoreHeaders, status: 200 },
		);
	} else if (op === 'admin_template_set_default') {
		const targetId = typeof data.templateId === 'string' ? data.templateId.trim() : '';
		if (!targetId) {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else if (targetId === EMPTY_TEMPLATE_ID) {
			ctx.db.setServerConfig('default_template_id', EMPTY_TEMPLATE_ID);
			resp = Response.json(
				{ ok: true, effectiveDefaultTemplateId: ctx.resolveDefaultTemplateId() },
				{ headers: noStoreHeaders, status: 200 },
			);
		} else if (targetId === ENV_DEFAULT_TEMPLATE_ID) {
			if (!ctx.envBaseTemplate) {
				resp = Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
			} else {
				ctx.db.setServerConfig('default_template_id', ENV_DEFAULT_TEMPLATE_ID);
				resp = Response.json(
					{ ok: true, effectiveDefaultTemplateId: ctx.resolveDefaultTemplateId() },
					{ headers: noStoreHeaders, status: 200 },
				);
			}
		} else if (!TEMPLATE_ID_RE.test(targetId)) {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else if (!ctx.db.getWikiTemplate(targetId)) {
			resp = Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
		} else {
			ctx.db.setServerConfig('default_template_id', targetId);
			resp = Response.json(
				{ ok: true, effectiveDefaultTemplateId: ctx.resolveDefaultTemplateId() },
				{ headers: noStoreHeaders, status: 200 },
			);
		}
	} else if (op === 'admin_template_update') {
		const templateId = typeof data.templateId === 'string' ? data.templateId.trim() : '';
		const name = typeof data.name === 'string' ? data.name.trim().slice(0, MAX_TEMPLATE_NAME_LEN) : '';
		const description = typeof data.description === 'string'
			? data.description.trim().slice(0, MAX_TEMPLATE_DESC_LEN)
			: '';
		if (!TEMPLATE_ID_RE.test(templateId) || !name) {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else {
			const updated = ctx.db.updateWikiTemplateMeta(templateId, { name, description }, Date.now());
			resp = updated
				? Response.json({ ok: true, templateId, name, description }, { headers: noStoreHeaders, status: 200 })
				: Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
		}
	} else if (op === 'admin_template_delete') {
		const templateId = typeof data.templateId === 'string' ? data.templateId.trim() : '';
		if (!TEMPLATE_ID_RE.test(templateId)) {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else {
			const deleted = ctx.db.deleteWikiTemplate(templateId);
			if (deleted && ctx.db.getServerConfig('default_template_id') === templateId) {
				ctx.db.deleteServerConfig('default_template_id');
			}
			resp = deleted
				? Response.json(
					{ ok: true, templateId, effectiveDefaultTemplateId: ctx.resolveDefaultTemplateId() },
					{ headers: noStoreHeaders, status: 200 },
				)
				: Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
		}
	} else if (op === 'admin_update_note') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else if (
			data.note !== null &&
			data.note !== undefined &&
			(typeof data.note !== 'string' || data.note.length > 1024)
		) {
			resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		} else {
			const cleanNote = typeof data.note === 'string' ? data.note.trim() : '';
			const storedNote = cleanNote.length > 0 ? cleanNote : null;
			ctx.db.updateWikiNote(found.token, storedNote);
			resp = Response.json({ ok: true, note: storedNote }, { headers: noStoreHeaders, status: 200 });
		}
	} else if (op === 'admin_wiki_detail') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			const detail = ctx.db.getWikiAdminDetail(found.token, Date.now());
			if (!detail) {
				resp = Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
			} else {
				const onlineIds = ctx.sseBroker.onlineDeviceIds(found.token);
				const sseConnectionCount = ctx.sseBroker.wikiConnectionCount(found.token);
				resp = Response.json(
					{
						...detail,
						summary: {
							...detail.summary,
							sseConnectionCount,
							onlineDeviceCount: onlineIds.size,
						},
						devices: detail.devices.map((d) => ({
							...d,
							isOnline: d.revokedAt === null && onlineIds.has(d.deviceId),
						})),
					},
					{ headers: noStoreHeaders, status: 200 },
				);
			}
		}
	} else if (op === 'admin_device_revoke') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			const deviceId = typeof data.deviceId === 'string' ? data.deviceId.trim() : '';
			if (!deviceId || !DEVICE_ID_RE.test(deviceId)) {
				resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
			} else {
				const wipeRequested = data.wipeRequested === true;
				const res = ctx.db.revokeWikiDevice(found.token, deviceId, Date.now(), wipeRequested);
				if (!res.revoked) {
					resp = Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
				} else {
					const disconnectedSse = ctx.sseBroker.disconnectClient(found.token, deviceId);
					resp = Response.json(
						{
							ok: true,
							deviceId,
							wipeRequested,
							pushDeleted: Boolean(res.pushEndpoint),
							disconnectedSse,
						},
						{ headers: noStoreHeaders, status: 200 },
					);
				}
			}
		}
	} else if (op === 'admin_device_disconnect') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			const deviceId = typeof data.deviceId === 'string' ? data.deviceId.trim() : '';
			if (deviceId && !DEVICE_ID_RE.test(deviceId)) {
				resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
			} else {
				const disconnectedSse = deviceId
					? ctx.sseBroker.disconnectClient(found.token, deviceId)
					: ctx.sseBroker.disconnectWiki(found.token);
				resp = Response.json({ ok: true, disconnectedSse }, { headers: noStoreHeaders, status: 200 });
			}
		}
	} else if (op === 'admin_share_revoke') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			const shareId = typeof data.shareId === 'string' ? data.shareId.trim() : '';
			if (!SHARE_ID_RE.test(shareId)) {
				resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
			} else {
				const revoked = ctx.db.revokeShare(found.token, shareId, Date.now());
				resp = Response.json({ ok: true, shareId, revoked }, { headers: noStoreHeaders, status: 200 });
			}
		}
	} else if (op === 'admin_watcher_delete') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			const watcherId = typeof data.watcherId === 'string' ? data.watcherId.trim() : '';
			if (!watcherId || watcherId.length > 255) {
				resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
			} else {
				const existing = ctx.db.getWatcherModule(found.token, watcherId);
				if (!existing) {
					resp = Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
				} else {
					let removedPatches = 0;
					ctx.db.transaction(() => {
						ctx.db.deleteWatcherModule(found.token, watcherId);
						removedPatches = ctx.db.deletePendingPatchesForWatcher(found.token, watcherId);
					});
					resp = Response.json(
						{ ok: true, watcherId, removedPatches },
						{ headers: noStoreHeaders, status: 200 },
					);
				}
			}
		}
	} else if (op === 'admin_push_clear') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			const before = ctx.db.listPushSubscriptions(found.token).length;
			ctx.db.deleteAllPushSubscriptions(found.token);
			resp = Response.json({ ok: true, removed: before }, { headers: noStoreHeaders, status: 200 });
		}
	} else if (op === 'admin_server_status') {
		const nowMs = Date.now();
		const appFiles: Record<string, { rawBytes: number; brotliBytes: number }> = {};
		for (const [name, file] of ctx.defaultAppFiles.entries()) {
			appFiles[name] = { rawBytes: file.rawsize, brotliBytes: file.body.byteLength };
		}
		const vapidPublicKey = ctx.db.getServerConfig('vapid_public_key') ?? null;
		const reqMeta = ctx.requestMeta ?? resolveRequestMeta(req, proxyConfig, proxyInfo);
		const customDomains = ctx.db.listCustomDomains();
		const proxyWarnings: string[] = [];
		const hasCloudflareHeader = Boolean(reqMeta.rawHeaders.cfConnectingIp);
		const hasAnyProxyHeader = Boolean(
			reqMeta.rawHeaders.xForwardedHost ||
				reqMeta.rawHeaders.xForwardedProto ||
				reqMeta.rawHeaders.xForwardedFor ||
				reqMeta.rawHeaders.xForwardedPrefix ||
				reqMeta.rawHeaders.xRealIp ||
				reqMeta.rawHeaders.cfConnectingIp ||
				reqMeta.rawHeaders.forwarded,
		);
		if (!ctx.trustProxy && hasAnyProxyHeader) {
			if (hasCloudflareHeader) {
				proxyWarnings.push(
					'Cloudflare proxy headers (CF-Connecting-IP / X-Forwarded-*) were detected, but TRUST_PROXY is disabled. Set TRUST_PROXY=true, PROXY_MODE=cloudflare, and ADMIN_HOST (or a dedicated ADMIN_PORT) so client IPs and HTTPS are resolved safely.',
				);
			} else {
				proxyWarnings.push(
					'Reverse proxy headers (X-Forwarded-* / Forwarded) were detected, but TRUST_PROXY is disabled. Set TRUST_PROXY=true and ADMIN_HOST (or a dedicated ADMIN_PORT) if this server is only reachable through your reverse proxy.',
				);
			}
		}
		if (ctx.trustProxy && ctx.proxyMode !== 'cloudflare' && hasCloudflareHeader) {
			proxyWarnings.push(
				'CF-Connecting-IP header was detected while PROXY_MODE is "standard". For Cloudflare Tunnel / Cloudflare proxy deployments, set PROXY_MODE=cloudflare so spoofed X-Forwarded-* headers are ignored.',
			);
		}
		const isLocalhost = reqMeta.hostname === 'localhost' || reqMeta.hostname.endsWith('.localhost');
		if (ctx.trustProxy && reqMeta.proto !== 'https' && !isLocalhost) {
			proxyWarnings.push(
				ctx.proxyMode === 'cloudflare'
					? 'Effective protocol is http:// behind PROXY_MODE=cloudflare. Ensure Cloudflare forwards X-Forwarded-Proto: https so WebAuthn passkeys and Secure Context APIs work.'
					: 'Effective protocol is http:// behind TRUST_PROXY=true. Configure your reverse proxy to forward X-Forwarded-Proto: https (or Forwarded: proto=https) so WebAuthn passkeys and Secure Context APIs work.',
			);
		}
		if (customDomains.length > 0 && !ctx.adminHost) {
			proxyWarnings.push(
				'One or more wikis use custom domains, but ADMIN_HOST is not set. Set ADMIN_HOST to your dedicated admin domain to prevent the Admin UI from responding on unmapped hostnames.',
			);
		}
		if (ctx.adminHost) {
			const adminHostname = ctx.adminHost.split(':')[0];
			const colliding = customDomains.filter((d) => {
				const dHost = d.split(':')[0];
				return d === ctx.adminHost || dHost === adminHostname;
			});
			if (colliding.length > 0) {
				proxyWarnings.push(
					`ADMIN_HOST (${ctx.adminHost}) takes precedence over custom notebook domain(s): ${colliding.join(', ')}.`,
				);
			}
		}
		const effectivePrefixSource = ctx.trustProxy && ctx.trustForwardedPrefix && ctx.proxyMode === 'standard' &&
				reqMeta.prefix && ctx.effectiveBasepath === reqMeta.prefix
			? 'x-forwarded-prefix'
			: (ctx.effectiveBasepath && ctx.effectiveBasepath === ctx.basepath ? 'base-path' : 'none');
		resp = Response.json(
			{
				nowMs,
				startedAt: ctx.startedAt,
				uptimeMs: Math.max(0, nowMs - ctx.startedAt),
				defaultAppVersion: ctx.defaultAppVersion,
				defaultAppFiles: appFiles,
				defaultTemplate: defaultTemplateStatusSummary(ctx),
				basepath: ctx.basepath,
				corsOrigin: ctx.corsOrigin,
				corsMode: ctx.corsMode,
				corsOrigins: [...ctx.corsAllowedOrigins],
				trustProxy: ctx.trustProxy,
				trustProxyHops: ctx.trustProxyHops,
				proxyMode: ctx.proxyMode,
				trustForwardedHost: ctx.trustForwardedHost,
				trustForwardedPrefix: ctx.trustForwardedPrefix,
				strictHostRouting: ctx.strictHostRouting,
				disableAdmin: ctx.disableAdmin,
				adminHost: ctx.adminHost,
				customDomainCount: customDomains.length,
				proxyDiagnostics: {
					effectiveHost: reqMeta.host,
					effectiveProto: reqMeta.proto,
					effectiveOrigin: reqMeta.origin,
					effectiveBasepath: ctx.effectiveBasepath,
					effectiveClientIp: reqMeta.clientIp,
					sources: {
						...reqMeta.sources,
						prefix: effectivePrefixSource,
					},
					rawHeaders: reqMeta.rawHeaders,
					warnings: proxyWarnings,
				},
				maxBodyBytes: ctx.maxBodyBytes,
				vapidConfigured: Boolean(vapidPublicKey),
				vapidSubject: ctx.vapidSubject,
				sse: {
					totalConnections: ctx.sseBroker.totalConnections,
					activeWikis: ctx.sseBroker.activeWikiCount,
					maxTotal: ctx.sseBroker.maxTotal,
					maxPerWiki: ctx.sseBroker.maxPerWiki,
					heartbeatMs: ctx.sseBroker.heartbeatMs,
				},
				db: ctx.db.getDbDiagnostics(),
				activeAdminSessions: webauthn.sessions.getActiveSessionCount(nowMs),
			},
			{ headers: noStoreHeaders, status: 200 },
		);
	} else if (op === 'admin_run_maintenance') {
		const nowMs = Date.now();
		const daily = runDailyTombstoneMaintenance(ctx.db, nowMs);
		const prunedPairingSessions = ctx.db.deleteExpiredPairingSessions(nowMs);
		resp = Response.json(
			{
				ok: true,
				ranAt: nowMs,
				...daily,
				prunedPairingSessions,
			},
			{ headers: noStoreHeaders, status: 200 },
		);
	} else if (op === 'admin_db_verify') {
		const result = ctx.db.runIntegrityVerify();
		resp = Response.json(
			{
				checkedAt: Date.now(),
				...result,
			},
			{ headers: noStoreHeaders, status: 200 },
		);
	} else if (op === 'admin_db_gc') {
		const dryRun = data.dryRun !== false;
		const vacuum = data.vacuum === true && !dryRun;
		if (!dryRun && !guard.tryAcquireDbOpLock()) {
			resp = Response.json(
				{ error: 'EBUSY' },
				{ headers: { ...noStoreHeaders, 'retry-after': '2' }, status: 409 },
			);
		} else {
			try {
				const result = ctx.db.runOnlineGc({ dryRun, vacuum });
				resp = Response.json(
					{
						ok: true,
						ranAt: Date.now(),
						...result,
					},
					{ headers: noStoreHeaders, status: 200 },
				);
			} finally {
				if (!dryRun) guard.releaseDbOpLock();
			}
		}
	} else if (op === 'delete') {
		const found = lookupWiki(ctx, data, 'EEXIST');
		if (!found.ok) {
			resp = found.response;
		} else {
			ctx.db.deleteWiki(found.token);
			ctx.sseBroker.disconnectWiki(found.token);
			resp = Response.json({}, { headers: noStoreHeaders, status: 200 });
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
				{ headers: noStoreHeaders, status: 200 },
			);
		}
	} else {
		resp = Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
	}

	if (resp.status !== 400 && resp.status !== 429) {
		guard.recordAttempt(clientIp, false);
	}
	return resp;
}

export async function handleAdminBackup(
	ctx: ServerContext,
	guard: AdminAuthGuard,
	webauthn: AdminWebAuthnManager,
	req: Request,
	info?: Deno.ServeHandlerInfo,
	isAdminListener = false,
): Promise<Response> {
	const noStoreHeaders = { ...ctx.corsHeaders(), 'cache-control': 'no-store' };
	if (req.method === 'OPTIONS') {
		return ctx.preflightResp('POST, OPTIONS');
	}
	if (req.method !== 'POST') {
		return new Response(null, { status: 405, headers: { ...noStoreHeaders, allow: 'POST, OPTIONS' } });
	}
	const clientIp = guard.getClientIp(req, ctx.trustProxy, info, ctx.trustProxyHops, {
		proxyMode: ctx.proxyMode,
		trustedProxyIps: ctx.trustedProxyIps,
	});
	const blocked = guard.checkRateLimit(ctx, clientIp, { exemptFromGlobal: isAdminListener });
	if (blocked) return blocked;

	const bearerToken = parseBearerToken(req.headers);
	if (bearerToken) {
		if (!webauthn.sessions.verifyAndTouch(bearerToken)) {
			guard.recordAttempt(clientIp, true);
			return Response.json({ error: 'EAUTH' }, { headers: noStoreHeaders, status: 401 });
		}
	} else {
		let parsed: unknown;
		try {
			parsed = await readJsonBounded(req, MAX_BACKUP_AUTH_BODY_BYTES);
		} catch (e) {
			if (e instanceof BodyTooLargeError) {
				return Response.json({ error: 'ETOOLARGE' }, { headers: noStoreHeaders, status: 413 });
			}
			if (e instanceof BodyReadTimeoutError) {
				return Response.json({ error: 'ETIMEOUT' }, { headers: noStoreHeaders, status: 408 });
			}
			if (e instanceof BodyConcurrencyLimitError) {
				return Response.json(
					{ error: 'EBUSY' },
					{ headers: { ...noStoreHeaders, 'retry-after': '1' }, status: 503 },
				);
			}
			return Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		}
		const atoken = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>).atoken
			: undefined;
		if (typeof atoken !== 'string') {
			return Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
		}
		if (ctx.isAdminVerifySaturated()) {
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...noStoreHeaders, 'retry-after': '1' }, status: 429 },
			);
		}
		if (!(await ctx.adminPasswordCorrect(atoken))) {
			guard.recordAttempt(clientIp, true);
			return Response.json({ error: 'EAUTH' }, { headers: noStoreHeaders, status: 401 });
		}
	}

	guard.recordAttempt(clientIp, false);

	if (!guard.tryAcquireDbOpLock()) {
		return Response.json(
			{ error: 'EBUSY' },
			{ headers: { ...noStoreHeaders, 'retry-after': '2' }, status: 409 },
		);
	}
	const tempDir = resolveBackupTempDir(ctx.dbPath);
	let tmpPath: string | null = null;
	let dbOpLockHeld = true;
	let streamFile: Deno.FsFile | null = null;
	try {
		tmpPath = await Deno.makeTempFile(
			tempDir
				? { dir: tempDir, prefix: 'tiddlypwa-admin-backup-', suffix: '.db' }
				: { prefix: 'tiddlypwa-admin-backup-', suffix: '.db' },
		);
		await ctx.db.createOnlineBackupFile(tmpPath);
		guard.releaseDbOpLock();
		dbOpLockHeld = false;

		const { sha256, byteLength } = await hashFileStreaming(tmpPath);
		streamFile = await Deno.open(tmpPath, { read: true });
		const activeFile = streamFile;
		const activeTmpPath = tmpPath;
		streamFile = null;
		tmpPath = null;

		let cleanedUp = false;
		const cleanup = async () => {
			if (cleanedUp) return;
			cleanedUp = true;
			try {
				activeFile.close();
			} catch (_e) {
				// ignore
			}
			await removeBackupTempFiles(activeTmpPath);
		};

		const stream = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					while (true) {
						const chunk = new Uint8Array(BACKUP_STREAM_CHUNK_BYTES);
						const n = await activeFile.read(chunk);
						if (n === null) {
							await cleanup();
							controller.close();
							return;
						}
						if (n > 0) {
							controller.enqueue(n === chunk.byteLength ? chunk : chunk.subarray(0, n));
							return;
						}
					}
				} catch (err) {
					await cleanup();
					controller.error(err);
				}
			},
			async cancel() {
				await cleanup();
			},
		});

		const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
		const filename = `tiddlypwa-backup-${stamp}.db`;
		return new Response(stream, {
			status: 200,
			headers: {
				...noStoreHeaders,
				'content-type': 'application/vnd.sqlite3',
				'content-length': String(byteLength),
				'content-disposition': `attachment; filename="${filename}"`,
				'x-backup-sha256': sha256,
				'access-control-expose-headers': 'x-server-time, x-backup-sha256, content-disposition',
				'x-content-type-options': 'nosniff',
			},
		});
	} catch (err) {
		if (streamFile) {
			try {
				streamFile.close();
			} catch (_e) {
				// ignore
			}
		}
		if (tmpPath) {
			await removeBackupTempFiles(tmpPath);
		}
		throw err;
	} finally {
		if (dbOpLockHeld) {
			guard.releaseDbOpLock();
		}
	}
}

export async function handleAdminTemplateUpload(
	ctx: ServerContext,
	guard: AdminAuthGuard,
	webauthn: AdminWebAuthnManager,
	req: Request,
	info?: Deno.ServeHandlerInfo,
	isAdminListener = false,
): Promise<Response> {
	const noStoreHeaders = { ...ctx.corsHeaders(), 'cache-control': 'no-store' };
	if (req.method === 'OPTIONS') {
		return ctx.preflightResp('POST, OPTIONS');
	}
	if (req.method !== 'POST') {
		return new Response(null, { status: 405, headers: { ...noStoreHeaders, allow: 'POST, OPTIONS' } });
	}
	const clientIp = guard.getClientIp(req, ctx.trustProxy, info, ctx.trustProxyHops, {
		proxyMode: ctx.proxyMode,
		trustedProxyIps: ctx.trustedProxyIps,
	});
	const blocked = guard.checkRateLimit(ctx, clientIp, { exemptFromGlobal: isAdminListener });
	if (blocked) {
		await req.body?.cancel().catch(() => {});
		return blocked;
	}

	// Authenticate from headers BEFORE reading any request body bytes.
	const bearerToken = parseBearerToken(req.headers);
	const headerAtoken = req.headers.get('x-admin-token');
	if (bearerToken) {
		if (!webauthn.sessions.verifyAndTouch(bearerToken)) {
			guard.recordAttempt(clientIp, true);
			await req.body?.cancel().catch(() => {});
			return Response.json({ error: 'EAUTH' }, { headers: noStoreHeaders, status: 401 });
		}
	} else {
		if (typeof headerAtoken !== 'string' || headerAtoken.length === 0) {
			await req.body?.cancel().catch(() => {});
			return Response.json({ error: 'EAUTH' }, { headers: noStoreHeaders, status: 401 });
		}
		if (ctx.isAdminVerifySaturated()) {
			await req.body?.cancel().catch(() => {});
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...noStoreHeaders, 'retry-after': '1' }, status: 429 },
			);
		}
		if (!(await ctx.adminPasswordCorrect(headerAtoken))) {
			guard.recordAttempt(clientIp, true);
			await req.body?.cancel().catch(() => {});
			return Response.json({ error: 'EAUTH' }, { headers: noStoreHeaders, status: 401 });
		}
	}
	guard.recordAttempt(clientIp, false);

	const maxUploadBytes = Math.min(ctx.maxBodyBytes, MAX_TEMPLATE_UPLOAD_BYTES + 128 * 1024);
	let rawBodyBytes: Uint8Array;
	try {
		rawBodyBytes = await readBytesBounded(req, maxUploadBytes);
	} catch (e) {
		if (e instanceof BodyTooLargeError) {
			return Response.json({ error: 'ETEMPLATETOOLARGE' }, { headers: noStoreHeaders, status: 413 });
		}
		if (e instanceof BodyReadTimeoutError) {
			return Response.json({ error: 'ETIMEOUT' }, { headers: noStoreHeaders, status: 408 });
		}
		if (e instanceof BodyConcurrencyLimitError) {
			return Response.json(
				{ error: 'EBUSY' },
				{ headers: { ...noStoreHeaders, 'retry-after': '1' }, status: 503 },
			);
		}
		return Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
	}

	const contentType = req.headers.get('content-type') || '';
	let formData: FormData;
	try {
		formData = await new Request(req.url, {
			method: 'POST',
			headers: { 'content-type': contentType },
			body: rawBodyBytes as unknown as BodyInit,
		}).formData();
	} catch (_e) {
		return Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
	}

	const fileEntry = formData.get('file');
	if (!fileEntry || typeof fileEntry === 'string' || typeof fileEntry.arrayBuffer !== 'function') {
		return Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
	}
	if (fileEntry.size > MAX_TEMPLATE_UPLOAD_BYTES) {
		return Response.json({ error: 'ETEMPLATETOOLARGE' }, { headers: noStoreHeaders, status: 413 });
	}

	const existingTemplateIdRaw = formData.get('templateId');
	const existingTemplateId = typeof existingTemplateIdRaw === 'string' && existingTemplateIdRaw.trim()
		? existingTemplateIdRaw.trim()
		: null;
	if (existingTemplateId && !TEMPLATE_ID_RE.test(existingTemplateId)) {
		return Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
	}
	const existingRow = existingTemplateId ? ctx.db.getWikiTemplate(existingTemplateId) : undefined;
	if (existingTemplateId && !existingRow) {
		return Response.json({ error: 'EEXIST' }, { headers: noStoreHeaders, status: 404 });
	}

	const rawName = formData.get('name');
	const defaultNameFromFile = (fileEntry.name || 'Base Template').replace(/\.(html|htm|json)$/i, '').trim();
	const name =
		(typeof rawName === 'string' && rawName.trim() ? rawName.trim() : (existingRow?.name || defaultNameFromFile)).slice(
			0,
			MAX_TEMPLATE_NAME_LEN,
		);
	if (!name) {
		return Response.json({ error: 'EPROTO' }, { headers: noStoreHeaders, status: 400 });
	}
	const rawDesc = formData.get('description');
	const description = typeof rawDesc === 'string'
		? rawDesc.trim().slice(0, MAX_TEMPLATE_DESC_LEN)
		: (existingRow?.description ?? '');
	const setDefaultRaw = formData.get('setDefault');
	const setDefault = setDefaultRaw === 'true' || setDefaultRaw === '1' || setDefaultRaw === 'on';

	const rawBytes = new Uint8Array(await fileEntry.arrayBuffer());
	let parsed;
	try {
		parsed = await parseBaseWikiTemplate(rawBytes, fileEntry.name || 'template.html');
	} catch (err) {
		if (err instanceof TemplateParseError) {
			return Response.json(
				{ error: err.code, message: err.message },
				{ headers: noStoreHeaders, status: err.status },
			);
		}
		return Response.json({ error: 'ETEMPLATEINVALID' }, { headers: noStoreHeaders, status: 400 });
	}

	const now = Date.now();
	const templateId = existingRow
		? existingRow.template_id
		: encodeBase64Url(crypto.getRandomValues(new Uint8Array(12)));
	const row: WikiTemplateRow = {
		template_id: templateId,
		name,
		description,
		source_filename: parsed.sourceFilename,
		sha256: parsed.sha256,
		seed_br: parsed.seedBr,
		raw_size: parsed.rawSize,
		tiddler_count: parsed.tiddlerCount,
		plugin_count: parsed.pluginCount,
		theme_count: parsed.themeCount,
		summary_json: parsed.summaryJson,
		created_at: existingRow ? existingRow.created_at : now,
		updated_at: now,
	};

	const upsert = ctx.db.upsertWikiTemplate(row, MAX_TEMPLATES_PER_SERVER);
	if (!upsert.ok) {
		return Response.json({ error: 'ELIMIT' }, { headers: noStoreHeaders, status: 400 });
	}
	if (setDefault) {
		ctx.db.setServerConfig('default_template_id', templateId);
	}

	const saved = serializeTemplateSummary(
		{
			templateId: row.template_id,
			name: row.name,
			description: row.description,
			sourceFilename: row.source_filename,
			sha256: row.sha256,
			rawSize: row.raw_size,
			compressedSize: row.seed_br.byteLength,
			tiddlerCount: row.tiddler_count,
			pluginCount: row.plugin_count,
			themeCount: row.theme_count,
			summaryJson: row.summary_json,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		},
		'db',
	);
	return Response.json(
		{
			ok: true,
			template: saved,
			strippedCount: parsed.strippedCount,
			effectiveDefaultTemplateId: ctx.resolveDefaultTemplateId(),
		},
		{ headers: noStoreHeaders, status: existingRow ? 200 : 201 },
	);
}
