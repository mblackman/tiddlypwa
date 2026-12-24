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
	clampProxyHops,
	DEFAULT_TRUSTED_PROXY_IPS,
	hostMatchesConfigured,
	normalizeAdminHost,
	parseProxyMode,
	type ProxyMode,
	type RequestProxyMeta,
	resolveRequestMeta,
} from './proxy.ts';
import { isExactHalftokenForWiki } from './sqlite.ts';
import {
	BodyConcurrencyLimitError,
	BodyReadTimeoutError,
	BodyTooLargeError,
	constantTimeEqual,
	type DefaultAppFile,
	DEVICE_ID_RE,
	DEVICE_LAST_SEEN_THROTTLE_MS,
	IpWindowRateLimiter,
	normalizeBasepath,
	readRawAndJsonBounded,
	requireWikiAndDeviceAuth,
	type ServerContext,
} from './routes/context.ts';
import {
	ALLOWED_APP_FILES,
	getGenericFallbackManifest,
	handleAdminAsset,
	handleAppFile,
	handleAppFileForWiki,
	handleAppScopeRedirect,
	handleAppScopeRedirectForWiki,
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
	checkPairingIpRateLimit,
	handlePairingApprove,
	handlePairingClaim,
	handlePairingComplete,
	handlePairingInit,
	handlePairingRequestCreate,
	handlePairingStatus,
	PAIRING_FLOW_B_IP_MAX_REQS,
	PairingIpRateLimiter,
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

export const PREAUTH_MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_MAX_BODY_BYTES = 72 * 1024 * 1024;
const SYNC_WATCHERS_MAX_BODY_BYTES = 2 * 1024 * 1024;
const SHARE_CREATE_MAX_BODY_BYTES = 8 * 1024 * 1024;
const ADMIN_RPC_MAX_BODY_BYTES = 1 * 1024 * 1024;
const ALLOWED_CORS_HEADERS =
	'content-type, authorization, x-admin-token, x-client-id, x-tiddlypwa-token, x-tiddlypwa-halftoken, x-tiddlypwa-authcode, x-tiddlypwa-device-id, x-tiddlypwa-device-proof, x-tiddlypwa-vault-admin-proof';
const WIKI_AUTH_FAILURE_LIMIT = 30;
const WIKI_AUTH_FAILURE_WINDOW_MS = 60_000;
const HALFTOKEN_MISS_LIMIT = 60;
const HALFTOKEN_MISS_WINDOW_MS = 60_000;
const SSE_AUTH_FAILURE_LIMIT = 30;
const SSE_AUTH_FAILURE_WINDOW_MS = 60_000;
const FORBIDDEN_SSE_QUERY_PARAMS = new Set(['token', 'authcode', 'halftoken', 'ticket', 'deviceid', 'devicesecret']);
const HALFTOKEN_PAIRING_OPS = new Set(['pairing_request_create', 'pairing_claim', 'pairing_complete']);
const HALFTOKEN_RE = /^[A-Za-z0-9_-]{21,64}$/;

const PAT_HEALTHZ = new URLPattern({ pathname: '/healthz' });
const PAT_EVENTS = new URLPattern({ pathname: '/api/events' });
const PAT_ADMIN_RPC = new URLPattern({ pathname: '/api/admin/rpc' });
const PAT_ADMIN_BACKUP = new URLPattern({ pathname: '/api/admin/backup' });
const PAT_ADMIN_TEMPLATES = new URLPattern({ pathname: '/api/admin/templates' });
const PAT_ADMIN_ASSET = new URLPattern({ pathname: '/admin/:asset' });
const PAT_APP_SCOPE = new URLPattern({ pathname: '/:halftoken/' });
const PAT_APP_FILE = new URLPattern({ pathname: '/:halftoken/:filename' });
const PAT_DOMAIN_FILE = new URLPattern({ pathname: '/:filename' });
const PAT_API = new URLPattern({ pathname: '{/:halftoken}?/tid.dly' });
const PAT_API_ROOT = new URLPattern({ pathname: '/tid.dly' });
const PAT_HOME = new URLPattern({ pathname: '/' });

function parseCorsConfig(raw?: string): {
	corsOrigin: string;
	corsMode: 'same-origin' | 'wildcard' | 'allowlist';
	corsAllowedOrigins: string[];
	corsAllowedOriginSet: Set<string>;
} {
	const trimmed = raw?.trim() || '';
	if (!trimmed) {
		return {
			corsOrigin: 'same-origin',
			corsMode: 'same-origin',
			corsAllowedOrigins: [],
			corsAllowedOriginSet: new Set(),
		};
	}
	const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
	if (parts.length === 0) {
		return {
			corsOrigin: 'same-origin',
			corsMode: 'same-origin',
			corsAllowedOrigins: [],
			corsAllowedOriginSet: new Set(),
		};
	}
	if (parts.includes('*')) {
		return {
			corsOrigin: '*',
			corsMode: 'wildcard',
			corsAllowedOrigins: [],
			corsAllowedOriginSet: new Set(),
		};
	}
	const origins: string[] = [];
	const seen = new Set<string>();
	for (const part of parts) {
		let normalized = part.replace(/\/+$/, '');
		try {
			const u = new URL(part);
			if (
				(u.protocol === 'https:' || u.protocol === 'http:') &&
				!u.username &&
				!u.password &&
				u.pathname === '/' &&
				!u.search &&
				!u.hash
			) {
				normalized = u.origin;
			}
		} catch (_e) {
			// keep trimmed value
		}
		if (normalized && !seen.has(normalized)) {
			seen.add(normalized);
			origins.push(normalized);
		}
	}
	if (origins.length === 0) {
		return {
			corsOrigin: 'same-origin',
			corsMode: 'same-origin',
			corsAllowedOrigins: [],
			corsAllowedOriginSet: new Set(),
		};
	}
	return {
		corsOrigin: origins.join(', '),
		corsMode: 'allowlist',
		corsAllowedOrigins: origins,
		corsAllowedOriginSet: seen,
	};
}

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
	get dbPath(): string | undefined {
		return (this.db as { dbPath?: string }).dbPath;
	}
	readonly startedAt = Date.now();
	adminpwsalt: Uint8Array;
	adminpwhash: Uint8Array;
	basepath: string;
	get effectiveBasepath(): string {
		return this.basepath;
	}
	vapidSubject: string;
	trustProxy: boolean;
	trustProxyHops: number;
	proxyMode: ProxyMode;
	trustForwardedHost: boolean;
	trustForwardedPrefix: boolean;
	trustedProxyIps: readonly string[];
	strictHostRouting: boolean;
	disableAdmin: boolean;
	allowUnrestrictedAdminProxy: boolean;
	adminHost: string | null;
	maxBodyBytes: number;
	corsOrigin: string;
	corsMode: 'same-origin' | 'wildcard' | 'allowlist';
	corsAllowedOrigins: readonly string[];
	get corsUsesOrigin(): boolean {
		return this.corsMode === 'allowlist';
	}
	sseBroker: SseBroker;
	get jtiReplayCache(): JtiReplayCache {
		return this.#jtiReplayCache;
	}
	get pairingJtiReplayCache(): JtiReplayCache {
		return this.#pairingJtiReplayCache;
	}
	get pairingRateLimiter(): PairingIpRateLimiter {
		return this.#pairingRateLimiter;
	}
	get pairingFlowBRateLimiter(): PairingIpRateLimiter {
		return this.#pairingFlowBRateLimiter;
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
	#pairingJtiReplayCache = new JtiReplayCache();
	#pairingRateLimiter = new PairingIpRateLimiter();
	#pairingFlowBRateLimiter = new PairingIpRateLimiter(PAIRING_FLOW_B_IP_MAX_REQS, 60_000);
	#wikiAuthFailureLimiter = new IpWindowRateLimiter(WIKI_AUTH_FAILURE_LIMIT, WIKI_AUTH_FAILURE_WINDOW_MS);
	#halftokenMissLimiter = new IpWindowRateLimiter(HALFTOKEN_MISS_LIMIT, HALFTOKEN_MISS_WINDOW_MS);
	#sseAuthFailureLimiter = new IpWindowRateLimiter(SSE_AUTH_FAILURE_LIMIT, SSE_AUTH_FAILURE_WINDOW_MS);
	#shutdownCtrl = new AbortController();
	#corsAllowedOriginSet: Set<string>;

	constructor(
		db: Datastore,
		adminpwsalt: string,
		adminpwhash: string,
		basepath: string = '',
		vapidSubject: string = 'mailto:noreply@example.com',
		options?: {
			trustProxy?: boolean;
			trustProxyHops?: number;
			proxyMode?: ProxyMode;
			trustForwardedHost?: boolean;
			trustForwardedPrefix?: boolean;
			trustedProxyIps?: readonly string[];
			strictHostRouting?: boolean;
			disableAdmin?: boolean;
			allowUnrestrictedAdminProxy?: boolean;
			adminHost?: string | null;
			maxBodyBytes?: number;
			corsOrigin?: string;
			maxSsePerWiki?: number;
			maxSsePerDevice?: number;
			maxSseTotal?: number;
			sseHeartbeatMs?: number;
			sseMaxLifetimeMs?: number;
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
		this.trustProxyHops = clampProxyHops(options?.trustProxyHops);
		const parsedMode = parseProxyMode(options?.proxyMode);
		if (!parsedMode) {
			throw new Error(`Invalid proxyMode (${String(options?.proxyMode)}). Must be "standard" or "cloudflare".`);
		}
		this.proxyMode = parsedMode;
		this.trustForwardedHost = options?.trustForwardedHost ?? false;
		this.trustForwardedPrefix = options?.trustForwardedPrefix ?? false;
		this.trustedProxyIps = options?.trustedProxyIps !== undefined
			? [...options.trustedProxyIps]
			: [...DEFAULT_TRUSTED_PROXY_IPS];
		this.strictHostRouting = options?.strictHostRouting ?? false;
		this.disableAdmin = options?.disableAdmin ?? false;
		this.allowUnrestrictedAdminProxy = options?.allowUnrestrictedAdminProxy ?? false;
		const rawAdminHost = options?.adminHost?.trim() || '';
		if (rawAdminHost) {
			const normalizedAdminHost = normalizeAdminHost(rawAdminHost);
			if (!normalizedAdminHost) {
				throw new Error(
					`Invalid adminHost (${rawAdminHost}). Must be a valid hostname (e.g. admin.example.com or localhost).`,
				);
			}
			this.adminHost = normalizedAdminHost;
		} else {
			this.adminHost = null;
		}
		this.maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
		const parsedCors = parseCorsConfig(options?.corsOrigin);
		this.corsOrigin = parsedCors.corsOrigin;
		this.corsMode = parsedCors.corsMode;
		this.corsAllowedOrigins = parsedCors.corsAllowedOrigins;
		this.#corsAllowedOriginSet = parsedCors.corsAllowedOriginSet;
		this.#adminWebAuthn = new AdminWebAuthnManager(
			new AdminSessionStore(options?.adminSessionIdleTtlMs, options?.adminSessionMaxLifetimeMs),
		);
		this.sseBroker = new SseBroker({
			maxPerWiki: options?.maxSsePerWiki,
			maxPerDevice: options?.maxSsePerDevice,
			maxTotal: options?.maxSseTotal,
			heartbeatMs: options?.sseHeartbeatMs,
			maxLifetimeMs: options?.sseMaxLifetimeMs,
		});
		this.shareRoutes = createShareRouteHandlers({
			db: this.db as unknown as ShareDatastore,
			corsHeaders: (extra) => this.corsHeaders(extra),
			basePath: this.basepath,
			trustProxyHeaders: this.trustProxy,
			trustProxyHops: this.trustProxyHops,
			proxyMode: this.proxyMode,
			trustedProxyIps: this.trustedProxyIps,
		});
	}

	shutdown(): void {
		if (!this.#shutdownCtrl.signal.aborted) {
			this.#shutdownCtrl.abort();
		}
		this.sseBroker.closeAll();
	}

	#isOriginAllowed(reqOrigin: string, domainWiki?: Wiki | null): boolean {
		let parsed: URL;
		try {
			parsed = new URL(reqOrigin);
		} catch (_e) {
			return false;
		}
		if (
			parsed.origin !== reqOrigin ||
			(parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
			parsed.username !== '' ||
			parsed.password !== '' ||
			parsed.pathname !== '/' ||
			parsed.search !== '' ||
			parsed.hash !== ''
		) {
			return false;
		}
		if (this.#corsAllowedOriginSet.has(parsed.origin)) {
			return true;
		}
		// Auto-allow origin matching ONLY the current request's custom_domain (exact host including port)
		if (!domainWiki?.custom_domain) {
			return false;
		}
		const hostname = parsed.hostname.toLowerCase();
		const host = parsed.host.toLowerCase();
		const isLocalhost = hostname === 'localhost' || hostname.endsWith('.localhost');
		if (parsed.protocol !== 'https:' && !isLocalhost) {
			return false;
		}
		return host === domainWiki.custom_domain.toLowerCase();
	}

	#corsHeadersForOrigin(
		reqOrigin: string | null,
		domainWiki: Wiki | null | undefined,
		extra?: Record<string, string>,
		allowCors = true,
	): Record<string, string> {
		if (!allowCors) {
			return { ...(extra ?? {}) };
		}
		if (this.corsMode === 'same-origin') {
			return {
				'access-control-expose-headers': 'x-server-time',
				...extra,
			};
		}
		if (this.corsMode === 'wildcard') {
			return {
				'access-control-allow-origin': '*',
				'access-control-expose-headers': 'x-server-time',
				...extra,
			};
		}
		if (reqOrigin) {
			if (this.#isOriginAllowed(reqOrigin, domainWiki)) {
				return {
					'access-control-allow-origin': reqOrigin,
					'access-control-expose-headers': 'x-server-time',
					vary: 'Origin',
					...extra,
				};
			}
			return {
				'access-control-expose-headers': 'x-server-time',
				vary: 'Origin',
				...extra,
			};
		}
		if (this.corsAllowedOrigins.length === 1) {
			return {
				'access-control-allow-origin': this.corsAllowedOrigins[0],
				'access-control-expose-headers': 'x-server-time',
				vary: 'Origin',
				...extra,
			};
		}
		return {
			'access-control-expose-headers': 'x-server-time',
			vary: 'Origin',
			...extra,
		};
	}

	#preflightRespForOrigin(
		reqOrigin: string | null,
		domainWiki: Wiki | null | undefined,
		methods: string,
		allowCors = true,
	): Response {
		if (!allowCors) {
			return new Response(null, {
				headers: this.#corsHeadersForOrigin(reqOrigin, domainWiki, undefined, false),
				status: 204,
			});
		}
		return new Response(null, {
			headers: {
				...this.#corsHeadersForOrigin(reqOrigin, domainWiki, undefined, true),
				'access-control-allow-methods': methods,
				'access-control-allow-headers': ALLOWED_CORS_HEADERS,
				'access-control-max-age': '86400',
			},
			status: 204,
		});
	}

	corsHeaders(extra?: Record<string, string>): Record<string, string> {
		return this.#corsHeadersForOrigin(null, null, extra, true);
	}

	preflightResp(methods: string): Response {
		return this.#preflightRespForOrigin(null, null, methods, true);
	}

	#createRequestContext(
		reqOrigin: string | null,
		effectiveBasepath: string,
		requestMeta?: RequestProxyMeta,
		domainWiki?: Wiki | null,
		allowCors = true,
	): ServerContext {
		return this.#bindRequestContext(this, reqOrigin, effectiveBasepath, requestMeta, domainWiki, allowCors);
	}

	#bindRequestContext(
		app: TiddlyPWASyncApp,
		reqOrigin: string | null,
		effectiveBasepath: string,
		requestMeta?: RequestProxyMeta,
		domainWiki?: Wiki | null,
		allowCors = true,
	): ServerContext {
		const corsHeaders = (extra?: Record<string, string>) =>
			app.#corsHeadersForOrigin(reqOrigin, domainWiki, extra, allowCors);
		const preflightResp = (methods: string) => app.#preflightRespForOrigin(reqOrigin, domainWiki, methods, allowCors);
		const boundCtx: ServerContext & {
			pairingJtiReplayCache: JtiReplayCache;
			pairingFlowBRateLimiter: PairingIpRateLimiter;
		} = {
			get db() {
				return app.db;
			},
			get dbPath() {
				return app.dbPath;
			},
			get startedAt() {
				return app.startedAt;
			},
			get adminpwsalt() {
				return app.adminpwsalt;
			},
			get adminpwhash() {
				return app.adminpwhash;
			},
			get basepath() {
				return app.basepath;
			},
			effectiveBasepath,
			get vapidSubject() {
				return app.vapidSubject;
			},
			get trustProxy() {
				return app.trustProxy;
			},
			get trustProxyHops() {
				return app.trustProxyHops;
			},
			get proxyMode() {
				return app.proxyMode;
			},
			get trustForwardedHost() {
				return app.trustForwardedHost;
			},
			get trustForwardedPrefix() {
				return app.trustForwardedPrefix;
			},
			get trustedProxyIps() {
				return app.trustedProxyIps;
			},
			get strictHostRouting() {
				return app.strictHostRouting;
			},
			get disableAdmin() {
				return app.disableAdmin;
			},
			get adminHost() {
				return app.adminHost;
			},
			get maxBodyBytes() {
				return app.maxBodyBytes;
			},
			get corsOrigin() {
				return app.corsOrigin;
			},
			get corsUsesOrigin() {
				return app.corsUsesOrigin;
			},
			get corsMode() {
				return app.corsMode;
			},
			get corsAllowedOrigins() {
				return app.corsAllowedOrigins;
			},
			requestMeta,
			domainWiki: domainWiki ?? null,
			get sseBroker() {
				return app.sseBroker;
			},
			get jtiReplayCache() {
				return app.jtiReplayCache;
			},
			get pairingJtiReplayCache() {
				return app.pairingJtiReplayCache;
			},
			get pairingRateLimiter() {
				return app.pairingRateLimiter;
			},
			get pairingFlowBRateLimiter() {
				return app.pairingFlowBRateLimiter;
			},
			get defaultAppFiles() {
				return app.defaultAppFiles;
			},
			get defaultAppVersion() {
				return app.defaultAppVersion;
			},
			set defaultAppVersion(v: string) {
				app.defaultAppVersion = v;
			},
			get envBaseTemplate() {
				return app.envBaseTemplate;
			},
			set envBaseTemplate(v: WikiTemplateRow | null) {
				app.envBaseTemplate = v;
			},
			get pushFetchFn() {
				return app.pushFetchFn;
			},
			get watcherFetchFn() {
				return app.watcherFetchFn;
			},
			get resolveDnsFn() {
				return app.resolveDnsFn;
			},
			get watcherTimeoutMs() {
				return app.watcherTimeoutMs;
			},
			resolveDefaultTemplateId: () => app.resolveDefaultTemplateId(),
			corsHeaders,
			preflightResp,
			ensureVapidKeys: () => app.ensureVapidKeys(),
			checkDeviceAuth: (wiki, data, headers, options) =>
				app.#checkDeviceAuthWithCors(corsHeaders, wiki, data, headers, options),
			mintPairingTicket: (token) => app.mintPairingTicket(token),
			consumePairingTicket: (ticket, token) => app.consumePairingTicket(ticket, token),
			isAdminVerifySaturated: () => app.isAdminVerifySaturated(),
			adminPasswordCorrect: (atoken) => app.adminPasswordCorrect(atoken),
		};
		return boundCtx;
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
	): Promise<
		| {
			ok: true;
			deviceId?: string;
			proofClaims?: DeviceProofClaims;
			deviceRevoked?: boolean;
			wipeRequested?: boolean;
		}
		| { ok: false; response: Response }
	> {
		return await this.#checkDeviceAuthWithCors(
			(extra) => this.corsHeaders(extra),
			wiki,
			data,
			headers,
			options,
		);
	}

	async #checkDeviceAuthWithCors(
		corsHeadersFn: (extra?: Record<string, string>) => Record<string, string>,
		wiki: Wiki,
		data?: Record<string, unknown>,
		headers?: Headers,
		options: { allowUnregistered?: boolean } = {},
	): Promise<
		| {
			ok: true;
			deviceId?: string;
			proofClaims?: DeviceProofClaims;
			deviceRevoked?: boolean;
			wipeRequested?: boolean;
		}
		| { ok: false; response: Response }
	> {
		const allowUnregistered = Boolean(options.allowUnregistered);
		const proofHeader = headers?.get('x-tiddlypwa-device-proof')?.trim();
		const hasLegacySecret = Boolean(
			headers?.get('x-tiddlypwa-device-secret') || typeof data?.deviceSecret === 'string',
		);

		if (hasLegacySecret && !proofHeader) {
			return {
				ok: false,
				response: Response.json({ error: 'EUPGRADEREQUIRED' }, { headers: corsHeadersFn(), status: 426 }),
			};
		}

		if (!allowUnregistered && wiki.reauth_required === 1) {
			return {
				ok: false,
				response: Response.json({ error: 'EDEVICEUNREGISTERED' }, { headers: corsHeadersFn(), status: 403 }),
			};
		}

		if (!proofHeader) {
			if (allowUnregistered) return { ok: true };
			return {
				ok: false,
				response: Response.json({ error: 'EDEVICEUNREGISTERED' }, { headers: corsHeadersFn(), status: 403 }),
			};
		}

		const parsed = parseDeviceProofHeader(proofHeader);
		if (!parsed || !DEVICE_ID_RE.test(parsed.claims.dev)) {
			return {
				ok: false,
				response: Response.json({ error: 'EPROTO' }, { headers: corsHeadersFn(), status: 400 }),
			};
		}
		const deviceId = parsed.claims.dev;
		const device = this.db.getWikiDevice(wiki.token, deviceId);
		if (!device) {
			if (allowUnregistered) return { ok: true, deviceId };
			return {
				ok: false,
				response: Response.json({ error: 'EDEVICEUNREGISTERED' }, { headers: corsHeadersFn(), status: 403 }),
			};
		}
		if (device.revoked_at !== null && device.revoked_at !== undefined) {
			if (allowUnregistered) {
				return {
					ok: true,
					deviceId,
					deviceRevoked: true,
					wipeRequested: Boolean(device.wipe_requested),
				};
			}
			return {
				ok: false,
				response: Response.json(
					{ error: 'EDEVICEREVOKED', wipeRequested: Boolean(device.wipe_requested) },
					{ headers: corsHeadersFn(), status: 403 },
				),
			};
		}

		const expectedMeta = getRequestProofMeta(headers);
		if (!expectedMeta) {
			return {
				ok: false,
				response: Response.json({ error: 'EPROTO' }, { headers: corsHeadersFn(), status: 400 }),
			};
		}
		const verified = await verifyDeviceProof(proofHeader, device.public_key, expectedMeta, this.#jtiReplayCache);
		if (!verified.ok) {
			if (verified.reason === 'ETIMESYNC') {
				return {
					ok: false,
					response: Response.json(
						{ error: 'ETIMESYNC' },
						{ headers: corsHeadersFn({ 'x-server-time': String(Date.now()) }), status: 401 },
					),
				};
			}
			if (verified.reason === 'EREPLAY') {
				return {
					ok: false,
					response: Response.json({ error: 'EREPLAY' }, { headers: corsHeadersFn(), status: 401 }),
				};
			}
			if (verified.reason === 'EPROTO') {
				return {
					ok: false,
					response: Response.json({ error: 'EPROTO' }, { headers: corsHeadersFn(), status: 400 }),
				};
			}
			if (
				allowUnregistered &&
				parsed.claims.htm.toUpperCase() === expectedMeta.method.toUpperCase() &&
				parsed.claims.htu === expectedMeta.pathname &&
				parsed.claims.op === expectedMeta.op &&
				parsed.claims.bhash === expectedMeta.bodyHash
			) {
				return {
					ok: true,
					deviceId,
					deviceRevoked: true,
					wipeRequested: false,
				};
			}
			return {
				ok: false,
				response: Response.json({ error: 'EDEVICEREVOKED', wipeRequested: false }, {
					headers: corsHeadersFn(),
					status: 403,
				}),
			};
		}

		this.db.touchWikiDeviceLastSeen(wiki.token, deviceId, Date.now(), DEVICE_LAST_SEEN_THROTTLE_MS);
		return { ok: true, deviceId, proofClaims: verified.claims };
	}

	#methodNotAllowed(ctx: ServerContext, allow: string): Response {
		return new Response(null, { status: 405, headers: { ...ctx.corsHeaders(), allow } });
	}

	#matchDomainWiki(meta: RequestProxyMeta): Wiki | null {
		if (meta.hostInvalid || !meta.host) return null;
		try {
			const exact = this.db.getWikiByDomain(meta.host);
			if (exact) return exact;
			if (meta.hostname && meta.hostname !== meta.host) {
				const byHostname = this.db.getWikiByDomain(meta.hostname);
				if (byHostname) return byHostname;
			}
		} catch (_e) {
			// Guard against closed or busy SQLite so /healthz and error boundaries remain intact
		}
		return null;
	}

	#applySecurityHeaders(
		resp: Response,
		meta: RequestProxyMeta | undefined,
		effectivePathname: string,
		isAdminEndpoint: boolean,
	): Response {
		let headers: Headers;
		let cloned = false;
		try {
			resp.headers.set('x-content-type-options', 'nosniff');
			headers = resp.headers;
		} catch (_e) {
			headers = new Headers(resp.headers);
			headers.set('x-content-type-options', 'nosniff');
			cloned = true;
		}

		if (isAdminEndpoint) {
			headers.delete('access-control-allow-origin');
		}

		headers.set('referrer-policy', 'no-referrer');
		headers.set(
			'cross-origin-resource-policy',
			headers.has('access-control-allow-origin') ? 'cross-origin' : 'same-origin',
		);

		if (meta?.proto === 'https') {
			headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
		}

		const isNoStoreDefaultPath = effectivePathname === '/tid.dly' ||
			effectivePathname.endsWith('/tid.dly') ||
			effectivePathname.startsWith('/api/admin/') ||
			effectivePathname.startsWith('/api/shares/') ||
			effectivePathname === '/bootstrap.json' ||
			effectivePathname.endsWith('/bootstrap.json');

		if (!headers.has('cache-control') && (isNoStoreDefaultPath || resp.status >= 400)) {
			headers.set('cache-control', 'no-store');
		}

		if (!cloned) return resp;
		return new Response(resp.body, {
			status: resp.status,
			statusText: resp.statusText,
			headers,
		});
	}

	#resolveApiMaxBodyBytes(ctx: ServerContext, req: Request, urlHalftoken: string): number {
		const preauthCap = Math.min(this.maxBodyBytes, PREAUTH_MAX_BODY_BYTES);
		const proofHeader = req.headers.get('x-tiddlypwa-device-proof')?.trim();
		if (!proofHeader) return preauthCap;
		const parsed = parseDeviceProofHeader(proofHeader);
		if (!parsed || !DEVICE_ID_RE.test(parsed.claims.dev)) return preauthCap;

		let opCap: number;
		if (parsed.claims.op === 'sync_push') {
			opCap = this.maxBodyBytes;
		} else if (parsed.claims.op === 'share_create') {
			opCap = Math.min(this.maxBodyBytes, SHARE_CREATE_MAX_BODY_BYTES);
		} else if (parsed.claims.op === 'sync_watchers') {
			opCap = Math.min(this.maxBodyBytes, SYNC_WATCHERS_MAX_BODY_BYTES);
		} else {
			return preauthCap;
		}

		const dev = parsed.claims.dev;
		let hasActiveDevice = false;
		if (ctx.domainWiki) {
			const device = this.db.getWikiDevice(ctx.domainWiki.token, dev);
			hasActiveDevice = Boolean(device && (device.revoked_at === null || device.revoked_at === undefined));
		} else if (urlHalftoken) {
			if (HALFTOKEN_RE.test(urlHalftoken)) {
				const wiki = typeof this.db.getWikiByHalftoken === 'function'
					? this.db.getWikiByHalftoken(urlHalftoken)
					: this.db.getWikiByPrefix(urlHalftoken);
				if (wiki && isExactHalftokenForWiki(urlHalftoken, wiki.token)) {
					const device = this.db.getWikiDevice(wiki.token, dev);
					hasActiveDevice = Boolean(device && (device.revoked_at === null || device.revoked_at === undefined));
				}
			}
		} else {
			hasActiveDevice = this.db.hasActiveWikiDevice?.(dev) ?? false;
		}

		return hasActiveDevice ? opCap : preauthCap;
	}

	async #handleEvents(ctx: ServerContext, req: Request, info?: Deno.ServeHandlerInfo): Promise<Response> {
		if (req.method === 'OPTIONS') return ctx.preflightResp('GET, OPTIONS');
		if (req.method !== 'GET') return this.#methodNotAllowed(ctx, 'GET, OPTIONS');

		const clientIp = ctx.requestMeta?.clientIp ?? 'local';
		const rateCheck = this.#sseAuthFailureLimiter.isLimited(clientIp);
		if (rateCheck.limited) {
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: ctx.corsHeaders({ 'retry-after': String(rateCheck.retryAfterSeconds) }), status: 429 },
			);
		}

		const recordAuthFailure = (resp: Response): Response => {
			if (resp.status === 401 || resp.status === 403) {
				this.#sseAuthFailureLimiter.record(clientIp);
			}
			return resp;
		};

		const url = new URL(req.url);
		for (const key of url.searchParams.keys()) {
			if (FORBIDDEN_SSE_QUERY_PARAMS.has(key.toLowerCase())) {
				return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
			}
		}
		const token = req.headers.get('x-tiddlypwa-token')?.trim() || '';
		const halftoken = req.headers.get('x-tiddlypwa-halftoken')?.trim() || '';
		const authcode = req.headers.get('x-tiddlypwa-authcode') ?? '';
		let wiki: Wiki;
		if (token) {
			const found = this.db.getWiki(token);
			if (!found || (found.authcode && (!authcode || !constantTimeEqual(authcode, found.authcode)))) {
				return recordAuthFailure(Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 }));
			}
			wiki = found;
		} else if (halftoken) {
			if (halftoken.length < 21 || !/^[A-Za-z0-9_-]+$/.test(halftoken) || !authcode) {
				return recordAuthFailure(Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 }));
			}
			const found = this.db.getWikiByPrefix(halftoken);
			if (!found || !found.authcode || !constantTimeEqual(authcode, found.authcode)) {
				return recordAuthFailure(Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 }));
			}
			wiki = found;
		} else {
			return recordAuthFailure(Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 }));
		}

		// Tenant isolation on custom notebook domains
		if (ctx.domainWiki && !constantTimeEqual(wiki.token, ctx.domainWiki.token)) {
			return recordAuthFailure(Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 }));
		}

		if (wiki.reauth_required === 1) {
			return recordAuthFailure(
				Response.json({ error: 'EDEVICEUNREGISTERED' }, { headers: ctx.corsHeaders(), status: 403 }),
			);
		}

		attachRequestProofMeta(req.headers, {
			method: 'GET',
			pathname: `${ctx.effectiveBasepath}${url.pathname}`,
			op: 'sse',
			bodyHash: '',
		});
		const devCheck = await ctx.checkDeviceAuth(wiki, undefined, req.headers);
		if (!devCheck.ok) return recordAuthFailure(devCheck.response);

		const abortSignal = this.#shutdownCtrl.signal;
		if (abortSignal.aborted) {
			return new Response(null, { headers: ctx.corsHeaders(), status: 503 });
		}

		const clientId = req.headers.get('x-client-id')?.trim().slice(0, 128) || undefined;
		const sub = this.sseBroker.subscribe(wiki.token, {
			signal: abortSignal,
			completed: info?.completed,
			clientId,
			deviceId: devCheck.deviceId,
		});
		if (!sub.ok) {
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: ctx.corsHeaders({ 'retry-after': '5' }), status: 429 },
			);
		}
		return new Response(sub.stream, {
			status: 200,
			headers: {
				...ctx.corsHeaders(),
				'content-type': 'text/event-stream; charset=utf-8',
				'cache-control': 'no-cache, no-transform',
				'x-accel-buffering': 'no',
			},
		});
	}

	async #handleAdminRpcEndpoint(
		ctx: ServerContext,
		req: Request,
		info?: Deno.ServeHandlerInfo,
		isAdminListener = false,
	): Promise<Response> {
		if (req.method === 'OPTIONS') return ctx.preflightResp('POST, OPTIONS');
		if (req.method !== 'POST') return this.#methodNotAllowed(ctx, 'POST, OPTIONS');
		let rawData: unknown;
		try {
			const parsed = await readRawAndJsonBounded(req, Math.min(this.maxBodyBytes, ADMIN_RPC_MAX_BODY_BYTES));
			rawData = parsed.data;
		} catch (e) {
			if (e instanceof BodyTooLargeError) {
				return Response.json({ error: 'ETOOLARGE' }, { headers: ctx.corsHeaders(), status: 413 });
			}
			if (e instanceof BodyReadTimeoutError) {
				return Response.json({ error: 'ETIMEOUT' }, { headers: ctx.corsHeaders(), status: 408 });
			}
			if (e instanceof BodyConcurrencyLimitError) {
				return Response.json({ error: 'EBUSY' }, { headers: ctx.corsHeaders({ 'retry-after': '1' }), status: 503 });
			}
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		if (typeof rawData !== 'object' || rawData === null || Array.isArray(rawData)) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		const data = rawData as Record<string, unknown>;
		if (data.tiddlypwa !== 1 || typeof data.op !== 'string' || !data.op || !ADMIN_OPS.has(data.op)) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		return await handleAdminRpc(ctx, this.#adminGuard, this.#adminWebAuthn, data.op, data, req, info, isAdminListener);
	}

	async #handleApiEndpoint(
		ctx: ServerContext,
		req: Request,
		urlHalftoken: string,
		info?: Deno.ServeHandlerInfo,
	): Promise<Response> {
		if (req.method === 'OPTIONS') return ctx.preflightResp('POST, GET, OPTIONS');
		if (req.method !== 'POST' && req.method !== 'GET') return this.#methodNotAllowed(ctx, 'POST, GET, OPTIONS');
		if (req.method !== 'POST') {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		const maxBodyBytes = this.#resolveApiMaxBodyBytes(ctx, req, urlHalftoken);
		let rawData: unknown;
		let bodyHash = '';
		try {
			const parsed = await readRawAndJsonBounded(req, maxBodyBytes);
			rawData = parsed.data;
			bodyHash = parsed.bodyHash;
		} catch (e) {
			if (e instanceof BodyTooLargeError) {
				return Response.json({ error: 'ETOOLARGE' }, { headers: ctx.corsHeaders(), status: 413 });
			}
			if (e instanceof BodyReadTimeoutError) {
				return Response.json({ error: 'ETIMEOUT' }, { headers: ctx.corsHeaders(), status: 408 });
			}
			if (e instanceof BodyConcurrencyLimitError) {
				return Response.json({ error: 'EBUSY' }, { headers: ctx.corsHeaders({ 'retry-after': '1' }), status: 503 });
			}
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		if (typeof rawData !== 'object' || rawData === null || Array.isArray(rawData)) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		const data = rawData as Record<string, unknown>;
		if (data.tiddlypwa !== 1 || typeof data.op !== 'string' || !data.op) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		attachRequestProofMeta(req.headers, {
			method: 'POST',
			pathname: `${ctx.effectiveBasepath}${new URL(req.url).pathname}`,
			op: data.op,
			bodyHash,
		});
		if (ADMIN_OPS.has(data.op)) {
			return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
		}
		const isShareOp = data.op === 'share_create' || data.op === 'share_list' || data.op === 'share_revoke';
		const handler = Object.hasOwn(RPC_HANDLERS, data.op) ? RPC_HANDLERS[data.op] : undefined;
		if (!isShareOp && !handler) {
			return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}

		const isWikiAuthOp = data.op === 'verify_auth' || data.op === 'device_register';
		const clientIp = ctx.requestMeta?.clientIp ?? 'local';
		if (isWikiAuthOp) {
			const rateCheck = this.#wikiAuthFailureLimiter.isLimited(clientIp);
			if (rateCheck.limited) {
				return Response.json(
					{ error: 'ERATELIMIT' },
					{ headers: ctx.corsHeaders({ 'retry-after': String(rateCheck.retryAfterSeconds) }), status: 429 },
				);
			}
		}
		const trackWikiAuthFailure = (resp: Response): Response => {
			if (isWikiAuthOp && (resp.status === 401 || resp.status === 403)) {
				this.#wikiAuthFailureLimiter.record(clientIp);
			}
			return resp;
		};

		// Validate /:halftoken/tid.dly path segment matches payload halftoken / wiki token
		if (urlHalftoken) {
			if (HALFTOKEN_PAIRING_OPS.has(data.op)) {
				const ht = typeof data.halftoken === 'string' ? data.halftoken : '';
				if (!HALFTOKEN_RE.test(urlHalftoken) || !constantTimeEqual(urlHalftoken, ht)) {
					return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
				}
			} else {
				const tok = typeof data.token === 'string' ? data.token : '';
				if (!tok) {
					return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
				}
				if (!HALFTOKEN_RE.test(urlHalftoken) || !isExactHalftokenForWiki(urlHalftoken, tok)) {
					return trackWikiAuthFailure(Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 }));
				}
			}
		}

		// Tenant isolation on custom notebook domains
		if (ctx.domainWiki) {
			if (HALFTOKEN_PAIRING_OPS.has(data.op)) {
				if (!checkPairingIpRateLimit(ctx, req.headers, info)) {
					return Response.json(
						{ error: 'ERATELIMIT' },
						{ headers: ctx.corsHeaders({ 'retry-after': '10' }), status: 429 },
					);
				}
				const ht = typeof data.halftoken === 'string' ? data.halftoken : '';
				if (!HALFTOKEN_RE.test(ht) || !isExactHalftokenForWiki(ht, ctx.domainWiki.token)) {
					return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
				}
				// Already rate-limit counted above; pass a context that avoids double-counting in handlePairing*
				const countedCtx: ServerContext = Object.create(ctx, {
					pairingRateLimiter: { value: { allow: () => true } },
				});
				return await handler!(countedCtx, data, req.headers, info);
			} else {
				const tok = typeof data.token === 'string' ? data.token : '';
				if (!tok) {
					return Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
				}
				if (!constantTimeEqual(tok, ctx.domainWiki.token)) {
					return trackWikiAuthFailure(Response.json({ error: 'EAUTH' }, { headers: ctx.corsHeaders(), status: 401 }));
				}
			}
		}

		if (isShareOp) {
			const auth = await requireWikiAndDeviceAuth(ctx, data, req.headers);
			if (!auth.ok) return auth.response;
			return this.shareRoutes.handleRpc(data.op, auth.token, data, {
				corsHeaders: (extra) => ctx.corsHeaders(extra),
			}) ??
				Response.json({ error: 'EPROTO' }, { headers: ctx.corsHeaders(), status: 400 });
		}
		return trackWikiAuthFailure(await handler!(ctx, data, req.headers, info));
	}

	async handle(
		req: Request,
		info?: Deno.ServeHandlerInfo,
		override?: { adminListener?: boolean },
	): Promise<Response> {
		const reqOrigin = req.headers.get('origin');
		const shareInfo = info?.remoteAddr && 'hostname' in info.remoteAddr
			? { remoteAddr: { hostname: info.remoteAddr.hostname } }
			: undefined;
		let reqCtx: ServerContext = this.#createRequestContext(reqOrigin, this.basepath);
		let resolvedMeta: RequestProxyMeta | undefined;
		let effectivePathname = new URL(req.url).pathname;
		let isAdminEndpoint = false;
		let resp: Response;
		try {
			const meta = resolveRequestMeta(
				req,
				{
					trustProxy: this.trustProxy,
					trustProxyHops: this.trustProxyHops,
					proxyMode: this.proxyMode,
					trustForwardedHost: this.trustForwardedHost,
					trustForwardedPrefix: this.trustForwardedPrefix,
					trustedProxyIps: this.trustedProxyIps,
				},
				shareInfo,
			);
			resolvedMeta = meta;
			const isAdminListener = override?.adminListener === true;
			const effectiveDisableAdmin = isAdminListener ? false : this.disableAdmin;
			const isAdminHost = this.adminHost ? hostMatchesConfigured(meta, this.adminHost) : false;
			const domainWiki = isAdminHost ? null : this.#matchDomainWiki(meta);
			let isAdminAllowed: boolean;
			if (effectiveDisableAdmin) {
				isAdminAllowed = false;
			} else if (domainWiki || meta.hostInvalid) {
				isAdminAllowed = false;
			} else if (this.adminHost) {
				isAdminAllowed = isAdminHost;
			} else if (!isAdminListener && this.trustProxy && !this.allowUnrestrictedAdminProxy) {
				isAdminAllowed = false;
			} else {
				isAdminAllowed = true;
			}

			// Scoped BASE_PATH / X-Forwarded-Prefix resolution
			let effectiveBasepath = '';
			let effectiveReq = req;
			const url = new URL(req.url);

			const stripPrefix = (prefix: string) => {
				const strippedPath = url.pathname.slice(prefix.length) || '/';
				url.pathname = strippedPath;
				effectiveReq = new Request(url.toString(), {
					method: req.method,
					headers: req.headers,
					body: req.method !== 'GET' && req.method !== 'HEAD' ? req.body : undefined,
				});
			};

			if (domainWiki) {
				// Custom notebook domains ignore global BASE_PATH; honor proxy-stripped X-Forwarded-Prefix if trusted
				// without stripping arbitrary prefixes from url.pathname (prevents path-ACL bypass smuggling).
				effectiveBasepath = this.trustProxy ? meta.prefix : '';
			} else if (this.basepath) {
				if (url.pathname === this.basepath || url.pathname.startsWith(this.basepath + '/')) {
					stripPrefix(this.basepath);
					effectiveBasepath = this.basepath;
				} else if (this.trustProxy && meta.prefix === this.basepath) {
					effectiveBasepath = this.basepath;
				} else {
					reqCtx = this.#createRequestContext(reqOrigin, this.basepath, meta, null);
					resp = Response.json({ error: 'EEXIST' }, { headers: reqCtx.corsHeaders(), status: 404 });
					return this.#applySecurityHeaders(resp, meta, effectivePathname, false);
				}
			} else if (this.trustProxy && meta.prefix) {
				// Proxy already stripped X-Forwarded-Prefix; only use it for emitted URLs and device-proof htu.
				effectiveBasepath = meta.prefix;
			}

			effectivePathname = new URL(effectiveReq.url).pathname;
			const isAdminRoute = !domainWiki && (
				PAT_ADMIN_RPC.test(effectiveReq.url) ||
				PAT_ADMIN_BACKUP.test(effectiveReq.url) ||
				PAT_ADMIN_TEMPLATES.test(effectiveReq.url) ||
				PAT_ADMIN_ASSET.test(effectiveReq.url) ||
				PAT_HOME.test(effectiveReq.url)
			);
			isAdminEndpoint = isAdminRoute;
			reqCtx = this.#createRequestContext(reqOrigin, effectiveBasepath, meta, domainWiki, !isAdminRoute);

			resp = await this.#dispatchRequest(
				reqCtx,
				effectiveReq,
				meta,
				domainWiki,
				isAdminAllowed,
				isAdminListener,
				info,
				shareInfo,
			);
		} catch (err) {
			const msg = String((err as Error)?.message || err);
			if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg)) {
				console.warn('Transient database lock handling request:', msg);
				resp = Response.json(
					{ error: 'EBUSY' },
					{ headers: reqCtx.corsHeaders({ 'retry-after': '1' }), status: 503 },
				);
			} else {
				console.error('Unhandled request error:', err);
				resp = Response.json(
					{ error: 'EINTERNAL' },
					{ headers: reqCtx.corsHeaders(), status: 500 },
				);
			}
		}
		return this.#applySecurityHeaders(resp, resolvedMeta, effectivePathname, isAdminEndpoint);
	}

	async #dispatchRequest(
		reqCtx: ServerContext,
		effectiveReq: Request,
		meta: RequestProxyMeta,
		domainWiki: Wiki | null,
		isAdminAllowed: boolean,
		isAdminListener: boolean,
		info?: Deno.ServeHandlerInfo,
		shareInfo?: { remoteAddr?: { hostname?: string } },
	): Promise<Response> {
		const effectiveBasepath = reqCtx.effectiveBasepath;

		// /healthz is always reachable on every host (exempt from ADMIN_HOST, STRICT_HOST_ROUTING, and custom-domain restrictions)
		if (PAT_HEALTHZ.test(effectiveReq.url)) {
			if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD') {
				return this.#methodNotAllowed(reqCtx, 'GET, HEAD');
			}
			return handleHealthz(reqCtx, effectiveReq);
		}

		// Strict host routing: reject unmapped hostnames unless serving a registered custom domain or allowed admin host
		if (this.strictHostRouting && !domainWiki && !isAdminAllowed) {
			return Response.json({ error: 'EEXIST' }, { headers: reqCtx.corsHeaders(), status: 404 });
		}

		const shareResp = this.shareRoutes.handleHttp(effectiveReq, shareInfo, {
			basePath: effectiveBasepath,
			expectedWikiToken: domainWiki?.token,
			clientIp: meta.clientIp,
		});
		if (shareResp) return shareResp;

		if (PAT_EVENTS.test(effectiveReq.url)) {
			return await this.#handleEvents(reqCtx, effectiveReq, info);
		}

		if (domainWiki) {
			if (PAT_API_ROOT.test(effectiveReq.url)) {
				return await this.#handleApiEndpoint(reqCtx, effectiveReq, '', info);
			}
			if (PAT_HOME.test(effectiveReq.url)) {
				if (
					effectiveReq.method !== 'GET' &&
					effectiveReq.method !== 'HEAD' &&
					effectiveReq.method !== 'OPTIONS'
				) {
					return this.#methodNotAllowed(reqCtx, 'GET, HEAD, OPTIONS');
				}
				return handleAppScopeRedirectForWiki(reqCtx, effectiveReq, domainWiki, {
					useEffectiveBasepath: true,
				});
			}
			const domainFileMatch = PAT_DOMAIN_FILE.exec(effectiveReq.url);
			const filename = domainFileMatch?.pathname.groups.filename || '';
			if (domainFileMatch && ALLOWED_APP_FILES.has(filename)) {
				if (
					effectiveReq.method !== 'GET' &&
					effectiveReq.method !== 'HEAD' &&
					effectiveReq.method !== 'OPTIONS'
				) {
					return this.#methodNotAllowed(reqCtx, 'GET, HEAD, OPTIONS');
				}
				return await handleAppFileForWiki(reqCtx, effectiveReq, domainWiki, filename);
			}
			return Response.json({ error: 'EEXIST' }, { headers: reqCtx.corsHeaders(), status: 404 });
		}

		if (PAT_ADMIN_RPC.test(effectiveReq.url)) {
			if (!isAdminAllowed) {
				return Response.json({ error: 'EEXIST' }, { headers: reqCtx.corsHeaders(), status: 404 });
			}
			return await this.#handleAdminRpcEndpoint(reqCtx, effectiveReq, info, isAdminListener);
		}

		if (PAT_ADMIN_BACKUP.test(effectiveReq.url)) {
			if (!isAdminAllowed) {
				return Response.json({ error: 'EEXIST' }, { headers: reqCtx.corsHeaders(), status: 404 });
			}
			return await handleAdminBackup(
				reqCtx,
				this.#adminGuard,
				this.#adminWebAuthn,
				effectiveReq,
				info,
				isAdminListener,
			);
		}

		if (PAT_ADMIN_TEMPLATES.test(effectiveReq.url)) {
			if (!isAdminAllowed) {
				return Response.json({ error: 'EEXIST' }, { headers: reqCtx.corsHeaders(), status: 404 });
			}
			return await handleAdminTemplateUpload(
				reqCtx,
				this.#adminGuard,
				this.#adminWebAuthn,
				effectiveReq,
				info,
				isAdminListener,
			);
		}

		const adminAssetMatch = PAT_ADMIN_ASSET.exec(effectiveReq.url);
		if (adminAssetMatch) {
			if (!isAdminAllowed) {
				return Response.json({ error: 'EEXIST' }, { headers: reqCtx.corsHeaders(), status: 404 });
			}
			if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD') {
				return this.#methodNotAllowed(reqCtx, 'GET, HEAD');
			}
			return await handleAdminAsset(reqCtx, effectiveReq, adminAssetMatch.pathname.groups.asset || '');
		}

		const scopeMatch = PAT_APP_SCOPE.exec(effectiveReq.url);
		if (scopeMatch) {
			if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD' && effectiveReq.method !== 'OPTIONS') {
				return this.#methodNotAllowed(reqCtx, 'GET, HEAD, OPTIONS');
			}
			const rateCheck = this.#halftokenMissLimiter.isLimited(meta.clientIp);
			if (rateCheck.limited) {
				return Response.json(
					{ error: 'ERATELIMIT' },
					{ headers: reqCtx.corsHeaders({ 'retry-after': String(rateCheck.retryAfterSeconds) }), status: 429 },
				);
			}
			const scopeResp = handleAppScopeRedirect(
				reqCtx,
				effectiveReq,
				scopeMatch.pathname.groups.halftoken || '',
			);
			if (scopeResp.status === 404) {
				this.#halftokenMissLimiter.record(meta.clientIp);
			}
			return scopeResp;
		}

		const appMatch = PAT_APP_FILE.exec(effectiveReq.url);
		if (appMatch && appMatch.pathname.groups.filename !== 'tid.dly') {
			if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD' && effectiveReq.method !== 'OPTIONS') {
				return this.#methodNotAllowed(reqCtx, 'GET, HEAD, OPTIONS');
			}
			const rateCheck = this.#halftokenMissLimiter.isLimited(meta.clientIp);
			if (rateCheck.limited) {
				return Response.json(
					{ error: 'ERATELIMIT' },
					{ headers: reqCtx.corsHeaders({ 'retry-after': String(rateCheck.retryAfterSeconds) }), status: 429 },
				);
			}
			const appResp = await handleAppFile(
				reqCtx,
				effectiveReq,
				appMatch.pathname.groups.halftoken || '',
				appMatch.pathname.groups.filename || '',
			);
			if (appResp.status === 404) {
				this.#halftokenMissLimiter.record(meta.clientIp);
			}
			return appResp;
		}

		const apiMatch = PAT_API.exec(effectiveReq.url);
		if (apiMatch) {
			return await this.#handleApiEndpoint(
				reqCtx,
				effectiveReq,
				apiMatch.pathname.groups.halftoken || '',
				info,
			);
		}

		if (PAT_HOME.test(effectiveReq.url)) {
			if (!isAdminAllowed) {
				return Response.json({ error: 'EEXIST' }, { headers: reqCtx.corsHeaders(), status: 404 });
			}
			if (effectiveReq.method !== 'GET' && effectiveReq.method !== 'HEAD') {
				return this.#methodNotAllowed(reqCtx, 'GET, HEAD');
			}
			return handleHomePage(reqCtx, effectiveReq);
		}

		return Response.json({}, { headers: reqCtx.corsHeaders(), status: 404 });
	}
}
