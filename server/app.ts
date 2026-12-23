import { decodeBase64Url } from '@std/encoding/base64url';
import { AdminSessionStore, AdminWebAuthnManager } from './admin_webauthn.ts';
import type { Datastore, Wiki, WikiTemplateRow } from './data.d.ts';
import {
	EMPTY_TEMPLATE_ID,
	ENV_DEFAULT_TEMPLATE_ID,
	parseBaseWikiTemplate,
	sanitizeTemplateFilename,
} from './template_parser.ts';
import {
	attachRequestProofMeta,
	type DeviceProofClaims,
	getRequestProofMeta,
	JtiReplayCache,
	parseDeviceProofHeader,
	verifyDeviceProof,
} from './device_proof.ts';
import { createShareRouteHandlers, type ShareDatastore } from './share_routes.ts';
import { SseBroker } from './sse.ts';
import { getOrCreateVapidKeys, type VapidKeys } from './webpush.ts';
import type { DnsResolverFn } from './watcher_runner.ts';
import {
	BodyTooLargeError,
	constantTimeEqual,
	type DefaultAppFile,
	DEVICE_ID_RE,
	DEVICE_LAST_SEEN_THROTTLE_MS,
	normalizeBasepath,
	readRawAndJsonBounded,
	requireWikiAndDeviceAuth,
	type ServerContext,
} from './routes/context.ts';
import {
	getGenericFallbackManifest,
	handleAdminAsset,
	handleAppFile,
	handleAppScopeRedirect,
	handleHealthz,
	handleHomePage,
} from './routes/app_files.ts';
import {
	ADMIN_OPS,
	AdminAuthGuard,
	handleAdminBackup,
	handleAdminRpc,
	handleAdminTemplateUpload,
} from './routes/admin.ts';
import {
	handleClearLegacyPlugins,
	handleConsumeWikiSeed,
	handleGetKeyEnvelope,
	handleGetLegacyPlugins,
	handleGetTiddlers,
	handleGetWikiSeed,
	handleSyncPull,
	handleSyncPush,
	handleUpdateKeyEnvelope,
	handleVerifyAuth,
} from './routes/sync.ts';
import {
	handleCreatePairingTicket,
	handleDeviceList,
	handleDeviceRegister,
	handleDeviceRename,
	handleDeviceRevoke,
	PairingTicketStore,
} from './routes/devices.ts';
import {
	handlePairingApprove,
	handlePairingClaim,
	handlePairingComplete,
	handlePairingInit,
	handlePairingRequestCreate,
	handlePairingStatus,
} from './routes/pairing.ts';
import {
	handlePushInfo,
	handlePushSubscribe,
	handlePushTest,
	handlePushUnsubscribe,
	handleSyncSchedules,
} from './routes/push.ts';
import { handleListWatchers, handleRunWatcher, handleSyncWatchers } from './routes/watchers.ts';

export { getGenericFallbackManifest };

const DEFAULT_MAX_BODY_BYTES = 72 * 1024 * 1024;
const FORBIDDEN_SSE_QUERY_PARAMS = new Set(['token', 'authcode', 'halftoken', 'ticket', 'deviceid', 'devicesecret']);

const PAT_HEALTHZ = new URLPattern({ pathname: '/healthz' });
const PAT_EVENTS = new URLPattern({ pathname: '/api/events' });
const PAT_ADMIN_BACKUP = new URLPattern({ pathname: '/api/admin/backup' });
const PAT_ADMIN_TEMPLATES = new URLPattern({ pathname: '/api/admin/templates' });
const PAT_ADMIN_ASSET = new URLPattern({ pathname: '/admin/:asset' });
const PAT_APP_SCOPE = new URLPattern({ pathname: '/:halftoken/' });
const PAT_APP_FILE = new URLPattern({ pathname: '/:halftoken/:filename' });
const PAT_API = new URLPattern({ pathname: '{/:halftoken}?/tid.dly' });
const PAT_HOME = new URLPattern({ pathname: '/' });

type RpcHandler = (
	ctx: ServerContext,
	data: Record<string, unknown>,
	headers: Headers,
	info?: Deno.ServeHandlerInfo,
) => Response | Promise<Response>;

const RPC_HANDLERS: Record<string, RpcHandler> = {
	sync_push: (ctx, data, headers) => handleSyncPush(ctx, data, headers),
	sync_pull: (ctx, data, headers) => handleSyncPull(ctx, data, headers),
	get_tiddlers: (ctx, data, headers) => handleGetTiddlers(ctx, data, headers),
	get_legacy_plugins: (ctx, data, headers) => handleGetLegacyPlugins(ctx, data, headers),
	clear_legacy_plugins: (ctx, data, headers) => handleClearLegacyPlugins(ctx, data, headers),
	get_wiki_seed: (ctx, data, headers) => handleGetWikiSeed(ctx, data, headers),
	consume_wiki_seed: (ctx, data, headers) => handleConsumeWikiSeed(ctx, data, headers),
	verify_auth: (ctx, data, headers) => handleVerifyAuth(ctx, data, headers),
	get_key_envelope: (ctx, data, headers) => handleGetKeyEnvelope(ctx, data, headers),
	update_key_envelope: (ctx, data, headers) => handleUpdateKeyEnvelope(ctx, data, headers),
	push_info: (ctx, data, headers) => handlePushInfo(ctx, data, headers),
	push_subscribe: (ctx, data, headers) => handlePushSubscribe(ctx, data, headers),
	push_unsubscribe: (ctx, data, headers) => handlePushUnsubscribe(ctx, data, headers),
	push_test: (ctx, data, headers) => handlePushTest(ctx, data, headers),
	sync_schedules: (ctx, data, headers) => handleSyncSchedules(ctx, data, headers),
	sync_watchers: (ctx, data, headers) => handleSyncWatchers(ctx, data, headers),
	list_watchers: (ctx, data, headers) => handleListWatchers(ctx, data, headers),
	run_watcher: (ctx, data, headers) => handleRunWatcher(ctx, data, headers),
	create_pairing_ticket: (ctx, data, headers) => handleCreatePairingTicket(ctx, data, headers),
	device_register: (ctx, data, headers) => handleDeviceRegister(ctx, data, headers),
	device_list: (ctx, data, headers) => handleDeviceList(ctx, data, headers),
	device_rename: (ctx, data, headers) => handleDeviceRename(ctx, data, headers),
	device_revoke: (ctx, data, headers) => handleDeviceRevoke(ctx, data, headers),
	pairing_init: (ctx, data, headers) => handlePairingInit(ctx, data, headers),
	pairing_request_create: (ctx, data, headers, info) => handlePairingRequestCreate(ctx, data, headers, info),
	pairing_claim: (ctx, data, headers, info) => handlePairingClaim(ctx, data, headers, info),
	pairing_status: (ctx, data, headers) => handlePairingStatus(ctx, data, headers),
	pairing_approve: (ctx, data, headers) => handlePairingApprove(ctx, data, headers),
	pairing_complete: (ctx, data, headers, info) => handlePairingComplete(ctx, data, headers, info),
};

export class TiddlyPWASyncApp implements ServerContext {
	db: Datastore;
	readonly startedAt = Date.now();
	adminpwsalt: Uint8Array;
	adminpwhash: Uint8Array;
	basepath: string;
	vapidSubject: string;
	trustProxy: boolean;
	maxBodyBytes: number;
	corsOrigin: string;
	sseBroker: SseBroker;
	get jtiReplayCache(): JtiReplayCache {
		return this.#jtiReplayCache;
	}
	shareRoutes: ReturnType<typeof createShareRouteHandlers>;
	defaultAppFiles: Map<string, DefaultAppFile> = new Map();
	defaultAppVersion = '5.4.1';
	envBaseTemplate: WikiTemplateRow | null = null;
	vapidKeys?: VapidKeys;
	pushFetchFn?: typeof fetch;
	watcherFetchFn?: typeof fetch;
	resolveDnsFn?: DnsResolverFn;
	watcherTimeoutMs?: number;

	#adminGuard = new AdminAuthGuard();
	#adminWebAuthn: AdminWebAuthnManager;
	#pairingTickets = new PairingTicketStore();
	#jtiReplayCache = new JtiReplayCache();
	#shutdownCtrl = new AbortController();

	constructor(
		db: Datastore,
		adminpwsalt: string,
		adminpwhash: string,
		basepath: string = '',
		vapidSubject: string = 'mailto:noreply@example.com',
		options?: {
			trustProxy?: boolean;
			maxBodyBytes?: number;
			corsOrigin?: string;
			maxSsePerWiki?: number;
			maxSseTotal?: number;
			sseHeartbeatMs?: number;
			adminSessionIdleTtlMs?: number;
			adminSessionMaxLifetimeMs?: number;
		},
	) {
		this.db = db;
		this.adminpwsalt = decodeBase64Url(adminpwsalt);
		this.adminpwhash = decodeBase64Url(adminpwhash);
		this.basepath = normalizeBasepath(basepath);
		this.vapidSubject = vapidSubject;
		this.trustProxy = options?.trustProxy ?? false;
		this.maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
		this.corsOrigin = options?.corsOrigin?.trim() || '*';
		this.#adminWebAuthn = new AdminWebAuthnManager(
			new AdminSessionStore(options?.adminSessionIdleTtlMs, options?.adminSessionMaxLifetimeMs),
		);
		this.sseBroker = new SseBroker({
			maxPerWiki: options?.maxSsePerWiki,
			maxTotal: options?.maxSseTotal,
			heartbeatMs: options?.sseHeartbeatMs,
		});
		this.shareRoutes = createShareRouteHandlers({
			db: this.db as unknown as ShareDatastore,
			corsHeaders: (extra) => this.corsHeaders(extra),
			basePath: this.basepath,
			trustProxyHeaders: this.trustProxy,
		});
	}

	shutdown(): void {
		if (!this.#shutdownCtrl.signal.aborted) {
			this.#shutdownCtrl.abort();
		}
		this.sseBroker.closeAll();
	}

	corsHeaders(extra?: Record<string, string>): Record<string, string> {
		return {
			'access-control-allow-origin': this.corsOrigin,
			'access-control-expose-headers': 'x-server-time',
			...(this.corsOrigin !== '*' ? { vary: 'Origin' } : {}),
			...extra,
		};
	}

	preflightResp(methods: string): Response {
		return new Response(null, {
			headers: {
				...this.corsHeaders(),
				'access-control-allow-methods': methods,
				'access-control-allow-headers': '*',
				'access-control-max-age': '86400',
			},
			status: 204,
		});
	}

	async ensureVapidKeys(): Promise<VapidKeys> {
		if (!this.vapidKeys) {
			this.vapidKeys = await getOrCreateVapidKeys(this.db);
		}
		return this.vapidKeys;
	}

	async loadDefaultApp(dir = 'server/default_app'): Promise<void> {
		this.defaultAppFiles.clear();
		for (const name of ['app.html', 'sw.js', 'admin.js', 'admin.css']) {
			try {
				const meta = JSON.parse(await Deno.readTextFile(`${dir}/${name}.meta.json`));
				const body = await Deno.readFile(`${dir}/${name}.br`);
				this.defaultAppFiles.set(name, { etag: meta.etag, rawsize: meta.rawsize, ctype: meta.ctype, body });
				if (name === 'app.html' && typeof meta.version === 'string' && meta.version) {
					this.defaultAppVersion = meta.version;
				}
			} catch (e) {
				if (name === 'app.html' || name === 'sw.js') {
					console.error('Failed to load default app file:', name, e);
				}
			}
		}
	}

	async loadEnvBaseTemplate(filePath: string): Promise<void> {
		const rawBytes = await Deno.readFile(filePath);
		const filename = sanitizeTemplateFilename(filePath);
		const parsed = await parseBaseWikiTemplate(rawBytes, filename);
		const now = Date.now();
		this.envBaseTemplate = {
			template_id: ENV_DEFAULT_TEMPLATE_ID,
			name: `Environment Base (${filename})`,
			description: 'Configured via BASE_TEMPLATE_PATH',
			source_filename: parsed.sourceFilename,
			sha256: parsed.sha256,
			seed_br: parsed.seedBr,
			raw_size: parsed.rawSize,
			tiddler_count: parsed.tiddlerCount,
			plugin_count: parsed.pluginCount,
			theme_count: parsed.themeCount,
			summary_json: parsed.summaryJson,
			created_at: now,
			updated_at: now,
		};
	}

	resolveDefaultTemplateId(): string {
		const configured = this.db.getServerConfig('default_template_id')?.trim();
		if (configured === EMPTY_TEMPLATE_ID) {
			return EMPTY_TEMPLATE_ID;
		}
		if (configured === ENV_DEFAULT_TEMPLATE_ID) {
			return this.envBaseTemplate ? ENV_DEFAULT_TEMPLATE_ID : EMPTY_TEMPLATE_ID;
		}
		if (configured) {
			if (this.db.getWikiTemplate(configured)) {
				return configured;
			}
		}
		return this.envBaseTemplate ? ENV_DEFAULT_TEMPLATE_ID : EMPTY_TEMPLATE_ID;
	}

	isAdminVerifySaturated(): boolean {
		return this.#adminGuard.isSaturated();
	}

	adminPasswordCorrect(atoken: string): Promise<boolean> {
		return this.#adminGuard.verifyPassword(atoken, this.adminpwsalt, this.adminpwhash);
	}

	mintPairingTicket(token: string): { ticket: string; expiresAt: number } {
		return this.#pairingTickets.mint(token);
	}

	consumePairingTicket(ticket: unknown, token: string): boolean {
		return this.#pairingTickets.consume(ticket, token);
	}

	async checkDeviceAuth(
		wiki: Wiki,
		data?: Record<string, unknown>,
		headers?: Headers,
		options: { allowUnregistered?: boolean } = {},
	): Promise<{ ok: true; deviceId?: string; proofClaims?: DeviceProofClaims } | { ok: false; response: Response }> {
		const allowUnregistered = Boolean(options.allowUnregistered);
		const proofHeader = headers?.get('x-tiddlypwa-device-proof')?.trim();
		const hasLegacySecret = Boolean(
			headers?.get('x-tiddlypwa-device-secret') || typeof data?.deviceSecret === 'string',
		);

		if (hasLegacySecret && !proofHeader) {
			return {
				ok: false,
				response: Response.json({ error: 'EUPGRADEREQUIRED' }, { headers: this.corsHeaders(), status: 426 }),
			};
		}

		if (!proofHeader) {
			if (allowUnregistered) return { ok: true };
			return {
				ok: false,
				response: Response.json({ error: 'EDEVICEUNREGISTERED' }, { headers: this.corsHeaders(), status: 403 }),
			};
		}

		const parsed = parseDeviceProofHeader(proofHeader);
		if (!parsed || !DEVICE_ID_RE.test(parsed.claims.dev)) {
			return {
				ok: false,
				response: Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 }),
			};
		}
		const deviceId = parsed.claims.dev;
		const device = this.db.getWikiDevice(wiki.token, deviceId);
		if (!device) {
			if (allowUnregistered) return { ok: true, deviceId };
			return {
				ok: false,
				response: Response.json({ error: 'EDEVICEUNREGISTERED' }, { headers: this.corsHeaders(), status: 403 }),
			};
		}
		if (device.revoked_at !== null && device.revoked_at !== undefined) {
			return {
				ok: false,
				response: Response.json(
					{ error: 'EDEVICEREVOKED', wipeRequested: Boolean(device.wipe_requested) },
					{ headers: this.corsHeaders(), status: 403 },
				),
			};
		}

		const expectedMeta = getRequestProofMeta(headers) || {
			method: 'POST',
			pathname: '/tid.dly',
			op: typeof data?.op === 'string' ? data.op : '',
			bodyHash: '',
		};
		const verified = await verifyDeviceProof(proofHeader, device.public_key, expectedMeta, this.#jtiReplayCache);
		if (!verified.ok) {
			if (verified.reason === 'ETIMESYNC') {
				return {
					ok: false,
					response: Response.json(
						{ error: 'ETIMESYNC' },
						{ headers: this.corsHeaders({ 'x-server-time': String(Date.now()) }), status: 401 },
					),
				};
			}
			if (verified.reason === 'EREPLAY') {
				return {
					ok: false,
					response: Response.json({ error: 'EREPLAY' }, { headers: this.corsHeaders(), status: 401 }),
				};
			}
			if (verified.reason === 'EPROTO') {
				return {
					ok: false,
					response: Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 }),
				};
			}
			return {
				ok: false,
				response: Response.json({ error: 'EDEVICEREVOKED', wipeRequested: false }, {
					headers: this.corsHeaders(),
					status: 403,
				}),
			};
		}

		this.db.touchWikiDeviceLastSeen(wiki.token, deviceId, Date.now(), DEVICE_LAST_SEEN_THROTTLE_MS);
		return { ok: true, deviceId, proofClaims: verified.claims };
	}

	#methodNotAllowed(allow: string): Response {
		return new Response(null, { status: 405, headers: { ...this.corsHeaders(), allow } });
	}

	async #handleEvents(req: Request): Promise<Response> {
		if (req.method === 'OPTIONS') return this.preflightResp('GET, OPTIONS');
		if (req.method !== 'GET') return this.#methodNotAllowed('GET, OPTIONS');

		const url = new URL(req.url);
		for (const key of url.searchParams.keys()) {
			if (FORBIDDEN_SSE_QUERY_PARAMS.has(key.toLowerCase())) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
		}
		const token = req.headers.get('x-tiddlypwa-token')?.trim() || '';
		const halftoken = req.headers.get('x-tiddlypwa-halftoken')?.trim() || '';
		const authcode = req.headers.get('x-tiddlypwa-authcode') ?? '';
		let wiki: Wiki;
		if (token) {
			const found = this.db.getWiki(token);
			if (!found || (found.authcode && (!authcode || !constantTimeEqual(authcode, found.authcode)))) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
			wiki = found;
		} else if (halftoken) {
			if (halftoken.length < 21 || !/^[A-Za-z0-9_-]+$/.test(halftoken) || !authcode) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
			const found = this.db.getWikiByPrefix(halftoken);
			if (!found || !found.authcode || !constantTimeEqual(authcode, found.authcode)) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
			wiki = found;
		} else {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}

		attachRequestProofMeta(req.headers, {
			method: 'GET',
			pathname: `${this.basepath}${url.pathname}`,
			op: 'sse',
			bodyHash: '',
		});
		const devCheck = await this.checkDeviceAuth(wiki, undefined, req.headers);
		if (!devCheck.ok) return devCheck.response;

		const abortSignal = this.#shutdownCtrl.signal;
		if (abortSignal.aborted) {
			return new Response(null, { headers: this.corsHeaders(), status: 503 });
		}

		const clientId = req.headers.get('x-client-id')?.trim().slice(0, 128) || undefined;
		const sub = this.sseBroker.subscribe(wiki.token, {
			signal: abortSignal,
			clientId,
			deviceId: devCheck.deviceId,
		});
		if (!sub.ok) {
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: this.corsHeaders({ 'retry-after': '5' }), status: 429 },
			);
		}
		return new Response(sub.stream, {
			status: 200,
			headers: {
				...this.corsHeaders(),
				'content-type': 'text/event-stream; charset=utf-8',
				'cache-control': 'no-cache, no-transform',
				'x-accel-buffering': 'no',
			},
		});
	}

	async #handleApiEndpoint(req: Request, info?: Deno.ServeHandlerInfo): Promise<Response> {
		if (req.method === 'OPTIONS') return this.preflightResp('POST, GET, OPTIONS');
		if (req.method !== 'POST' && req.method !== 'GET') return this.#methodNotAllowed('POST, GET, OPTIONS');
		if (req.method !== 'POST') {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		let rawData: unknown;
		let bodyHash = '';
		try {
			const parsed = await readRawAndJsonBounded(req, this.maxBodyBytes);
			rawData = parsed.data;
			bodyHash = parsed.bodyHash;
		} catch (e) {
			if (e instanceof BodyTooLargeError) {
				return Response.json({ error: 'ETOOLARGE' }, { headers: this.corsHeaders(), status: 413 });
			}
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if (typeof rawData !== 'object' || rawData === null || Array.isArray(rawData)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const data = rawData as Record<string, unknown>;
		if (data.tiddlypwa !== 1 || typeof data.op !== 'string' || !data.op) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		attachRequestProofMeta(req.headers, {
			method: 'POST',
			pathname: `${this.basepath}${new URL(req.url).pathname}`,
			op: data.op,
			bodyHash,
		});
		if (ADMIN_OPS.has(data.op)) {
			return await handleAdminRpc(this, this.#adminGuard, this.#adminWebAuthn, data.op, data, req, info);
		}
		if (data.op === 'share_create' || data.op === 'share_list' || data.op === 'share_revoke') {
			const auth = await requireWikiAndDeviceAuth(this, data, req.headers);
			if (!auth.ok) return auth.response;
			return this.shareRoutes.handleRpc(data.op, auth.token, data) ??
				Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const handler = Object.hasOwn(RPC_HANDLERS, data.op) ? RPC_HANDLERS[data.op] : undefined;
		if (handler) {
			return await handler(this, data, req.headers, info);
		}
		return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
	}

	async handle(req: Request, info?: Deno.ServeHandlerInfo): Promise<Response> {
		try {
			let effectiveReq = req;
			if (this.basepath) {
				const url = new URL(req.url);
				if (url.pathname === this.basepath || url.pathname.startsWith(this.basepath + '/')) {
					const strippedPath = url.pathname.slice(this.basepath.length) || '/';
					url.pathname = strippedPath;
					effectiveReq = new Request(url.toString(), {
						method: req.method,
						headers: req.headers,
						body: req.method !== 'GET' && req.method !== 'HEAD' ? req.body : undefined,
					});
				} else {
					return Response.json({ error: 'EEXIST' }, { headers: this.corsHeaders(), status: 404 });
				}
			}

			const shareInfo = info?.remoteAddr && 'hostname' in info.remoteAddr
				? { remoteAddr: { hostname: info.remoteAddr.hostname } }
				: undefined;
			const shareResp = this.shareRoutes.handleHttp(effectiveReq, shareInfo);
			if (shareResp) return shareResp;

			if (PAT_HEALTHZ.test(effectiveReq.url)) {
				if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD') {
					return this.#methodNotAllowed('GET, HEAD');
				}
				return handleHealthz(this, effectiveReq);
			}

			if (PAT_EVENTS.test(effectiveReq.url)) {
				return await this.#handleEvents(effectiveReq);
			}

			if (PAT_ADMIN_BACKUP.test(effectiveReq.url)) {
				return await handleAdminBackup(this, this.#adminGuard, this.#adminWebAuthn, effectiveReq, info);
			}

			if (PAT_ADMIN_TEMPLATES.test(effectiveReq.url)) {
				return await handleAdminTemplateUpload(this, this.#adminGuard, this.#adminWebAuthn, effectiveReq, info);
			}

			const adminAssetMatch = PAT_ADMIN_ASSET.exec(effectiveReq.url);
			if (adminAssetMatch) {
				if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD') {
					return this.#methodNotAllowed('GET, HEAD');
				}
				return await handleAdminAsset(this, effectiveReq, adminAssetMatch.pathname.groups.asset || '');
			}

			const scopeMatch = PAT_APP_SCOPE.exec(effectiveReq.url);
			if (scopeMatch) {
				if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD' && effectiveReq.method !== 'OPTIONS') {
					return this.#methodNotAllowed('GET, HEAD, OPTIONS');
				}
				return handleAppScopeRedirect(
					this,
					effectiveReq,
					scopeMatch.pathname.groups.halftoken || '',
				);
			}

			const appMatch = PAT_APP_FILE.exec(effectiveReq.url);
			if (appMatch && appMatch.pathname.groups.filename !== 'tid.dly') {
				if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD' && effectiveReq.method !== 'OPTIONS') {
					return this.#methodNotAllowed('GET, HEAD, OPTIONS');
				}
				return await handleAppFile(
					this,
					effectiveReq,
					appMatch.pathname.groups.halftoken || '',
					appMatch.pathname.groups.filename || '',
				);
			}

			if (PAT_API.test(effectiveReq.url)) {
				return await this.#handleApiEndpoint(effectiveReq, info);
			}

			if (PAT_HOME.test(effectiveReq.url)) {
				if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD') {
					return this.#methodNotAllowed('GET, HEAD');
				}
				return handleHomePage(this, effectiveReq);
			}

			return Response.json({}, { headers: this.corsHeaders(), status: 404 });
		} catch (err) {
			const msg = String((err as Error)?.message || err);
			if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg)) {
				console.warn('Transient database lock handling request:', msg);
				return Response.json(
					{ error: 'EBUSY' },
					{ headers: this.corsHeaders({ 'retry-after': '1' }), status: 503 },
				);
			}
			console.error('Unhandled request error:', err);
			return Response.json(
				{ error: 'EINTERNAL' },
				{ headers: this.corsHeaders(), status: 500 },
			);
		}
	}
}
