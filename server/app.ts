import { createHash, timingSafeEqual } from 'node:crypto';
import { brotliCompress, brotliDecompress, constants as zlibConstants } from 'node:zlib';
import { decodeBase64Url, encodeBase64Url } from '@std/encoding/base64url';
import { decodeBase64, encodeBase64 } from '@std/encoding/base64';
import { renderHomePage } from './pages.ts';
import { createShareRouteHandlers, ShareDatastore } from './share_routes.ts';
import { Datastore, Tiddler, Wiki, WikiPluginsRow } from './data.d.ts';
import { SseBroker } from './sse.ts';
import { broadcastWikiPush, decodeBase64Flexible, getOrCreateVapidKeys, VapidKeys } from './webpush.ts';
import {
	canonicalizeWatchedItems,
	computeCodeHash,
	DnsResolverFn,
	executeWatcherModule,
	validatePublicEndpointUrl,
	verifyWatcherSignature,
	WatchedItem,
} from './watcher_runner.ts';

const utfenc = new TextEncoder();
const utfdec = new TextDecoder();

class BodyTooLargeError extends Error {}

async function readJsonBounded(req: Request, maxBytes: number): Promise<unknown> {
	const clHeader = req.headers.get('content-length');
	if (clHeader !== null) {
		const cl = Number(clHeader);
		if (Number.isFinite(cl) && cl > maxBytes) {
			await req.body?.cancel().catch(() => {});
			throw new BodyTooLargeError();
		}
	}
	if (!req.body) {
		throw new SyntaxError('Empty request body');
	}
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value && value.byteLength > 0) {
				total += value.byteLength;
				if (total > maxBytes) {
					await reader.cancel().catch(() => {});
					throw new BodyTooLargeError();
				}
				chunks.push(value);
			}
		}
	} finally {
		try {
			reader.releaseLock();
		} catch (_e) {
			// ignore
		}
	}
	const buf = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		buf.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return JSON.parse(utfdec.decode(buf));
}

// Pending: https://github.com/denoland/deno/issues/19160

function route<
	This extends { corsHeaders?: () => Record<string, string> },
	Args extends unknown[],
	Return,
>(
	methods: string[],
	pathname: string,
	skipIf?: (groups: Record<string, string | undefined>) => boolean,
) {
	const pat = new URLPattern({ pathname });
	const methodSet = new Set(methods);
	const allow = methods.join(', ');
	return function (
		orig: (this: This, req: Request, ...args: Args) => Return,
		_context: ClassMethodDecoratorContext<This, (this: This, req: Request, ...args: Args) => Return>,
	) {
		return function (this: This, req: Request, ...extraArgs: Args): Return {
			const match = pat.exec(req.url);
			if (!match) return null as Return;
			if (skipIf && skipIf(match.pathname.groups)) return null as Return;
			if (!methodSet.has(req.method)) {
				const cors = typeof this?.corsHeaders === 'function' ? this.corsHeaders() : respHdrs;
				return new Response(null, { status: 405, headers: { ...cors, allow } }) as Return;
			}
			return orig.apply(this, [req, match.pathname.groups, ...extraArgs] as unknown as [Request, ...Args]);
		};
	};
}

function adminAuth<This extends TiddlyPWASyncApp>(
	orig: (this: This, data: Record<string, unknown>) => Response | Promise<Response>,
	_context: ClassMethodDecoratorContext<
		This,
		(this: This, data: Record<string, unknown>) => Response | Promise<Response>
	>,
) {
	return async function (this: This, data: Record<string, unknown>): Promise<Response> {
		if (typeof data.atoken !== 'string') {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if (this.isAdminVerifySaturated()) {
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: this.corsHeaders({ 'retry-after': '1' }), status: 429 },
			);
		}
		if (!(await this.adminPasswordCorrect(data.atoken))) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		return orig.call(this, data);
	};
}

function getWiki(error: string) {
	return function <
		This extends TiddlyPWASyncApp,
		Args extends unknown[],
		Return extends Response | Promise<Response>,
	>(
		orig: (this: This, data: Record<string, unknown>, ...args: Args) => Return,
		_context: ClassMethodDecoratorContext<This, (this: This, data: Record<string, unknown>, ...args: Args) => Return>,
	) {
		return function (this: This, data: Record<string, unknown>, ...args: Args): Return {
			if (typeof data.token !== 'string') {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 }) as Return;
			}
			const wiki = this.db.getWiki(data.token);
			if (!wiki) {
				return Response.json({ error }, { headers: this.corsHeaders(), status: 401 }) as Return;
			}
			return orig.call(this, { ...data, wiki }, ...args);
		};
	};
}

const respHdrs = {
	'access-control-allow-origin': '*',
	'access-control-expose-headers': 'x-server-time',
};

function normalizeBasepath(raw: string): string {
	let bp = raw.trim();
	while (bp.endsWith('/')) bp = bp.slice(0, -1);
	if (!bp) return '';
	if (!bp.startsWith('/')) bp = '/' + bp;
	return bp;
}

function stripWeak(x: string | null) {
	return x && (x.startsWith('W/') ? x.slice(2) : x);
}

function constantTimeEqual(a: string, b: string): boolean {
	const da = createHash('sha256').update(a).digest();
	const db = createHash('sha256').update(b).digest();
	return timingSafeEqual(da, db) && a.length === b.length;
}

function isValidAuthcode(authcode: unknown): authcode is string {
	return typeof authcode === 'string' && authcode.length >= 1 && authcode.length <= 256;
}

const MAX_KEY_ENVELOPE_BYTES = 32 * 1024;
const MAX_PRF_SLOTS = 8;
const MAX_PRF_CRED_ID_BYTES = 1024;
const MAX_PRF_LABEL_CT_BYTES = 256;
const MAX_PRF_TRANSPORTS = 8;
const PRF_SLOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PRF_TRANSPORT_RE = /^[a-z0-9-]{1,32}$/i;

interface CanonicalPrfSlot {
	slotId: string;
	credId: string;
	prfSalt: string;
	iv: string;
	wrappedDek: string;
	transports?: string[];
	synced?: boolean;
	labelIv?: string;
	labelCt?: string;
	createdAt: number;
}

function validateEnvelopeSlot(
	slot: unknown,
): { salt: string; iv: string; wrappedDek: string } | null {
	if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return null;
	const s = slot as Record<string, unknown>;
	if (typeof s.salt !== 'string' || typeof s.iv !== 'string' || typeof s.wrappedDek !== 'string') {
		return null;
	}
	try {
		const saltBytes = decodeBase64(s.salt);
		const ivBytes = decodeBase64(s.iv);
		const wrappedBytes = decodeBase64(s.wrappedDek);
		if (saltBytes.byteLength !== 32 || ivBytes.byteLength !== 12 || wrappedBytes.byteLength !== 48) {
			return null;
		}
		return {
			salt: s.salt,
			iv: s.iv,
			wrappedDek: s.wrappedDek,
		};
	} catch (_e) {
		return null;
	}
}

function validatePrfSlot(slot: unknown): CanonicalPrfSlot | null {
	if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return null;
	const s = slot as Record<string, unknown>;
	// Zero-knowledge invariant: never accept plaintext labels on the server
	if (s.label !== undefined) return null;
	if (typeof s.slotId !== 'string' || !PRF_SLOT_ID_RE.test(s.slotId)) return null;
	if (
		typeof s.credId !== 'string' ||
		typeof s.prfSalt !== 'string' ||
		typeof s.iv !== 'string' ||
		typeof s.wrappedDek !== 'string'
	) {
		return null;
	}
	if (typeof s.createdAt !== 'number' || !Number.isSafeInteger(s.createdAt) || s.createdAt < 0) {
		return null;
	}
	if (s.synced !== undefined && typeof s.synced !== 'boolean') return null;
	let transports: string[] | undefined;
	if (s.transports !== undefined) {
		if (!Array.isArray(s.transports) || s.transports.length > MAX_PRF_TRANSPORTS) return null;
		transports = [];
		for (const t of s.transports) {
			if (typeof t !== 'string' || !PRF_TRANSPORT_RE.test(t)) return null;
			transports.push(t);
		}
	}
	const hasLabelIv = s.labelIv !== undefined && s.labelIv !== null;
	const hasLabelCt = s.labelCt !== undefined && s.labelCt !== null;
	if (hasLabelIv !== hasLabelCt) return null;
	try {
		const credBytes = decodeBase64(s.credId);
		const saltBytes = decodeBase64(s.prfSalt);
		const ivBytes = decodeBase64(s.iv);
		const wrappedBytes = decodeBase64(s.wrappedDek);
		if (
			credBytes.byteLength < 1 || credBytes.byteLength > MAX_PRF_CRED_ID_BYTES ||
			saltBytes.byteLength !== 32 ||
			ivBytes.byteLength !== 12 ||
			wrappedBytes.byteLength !== 48
		) {
			return null;
		}
		const canonical: CanonicalPrfSlot = {
			slotId: s.slotId,
			credId: s.credId,
			prfSalt: s.prfSalt,
			iv: s.iv,
			wrappedDek: s.wrappedDek,
			...(transports !== undefined ? { transports } : {}),
			...(s.synced !== undefined ? { synced: s.synced } : {}),
			createdAt: s.createdAt,
		};
		if (hasLabelIv && hasLabelCt) {
			if (typeof s.labelIv !== 'string' || typeof s.labelCt !== 'string') return null;
			const labelIvBytes = decodeBase64(s.labelIv);
			const labelCtBytes = decodeBase64(s.labelCt);
			if (
				labelIvBytes.byteLength !== 12 ||
				labelCtBytes.byteLength < 16 || labelCtBytes.byteLength > MAX_PRF_LABEL_CT_BYTES
			) {
				return null;
			}
			canonical.labelIv = s.labelIv;
			canonical.labelCt = s.labelCt;
		}
		return canonical;
	} catch (_e) {
		return null;
	}
}

function validateKeyEnvelopeV2(
	envelope: unknown,
): { valid: true; serialized: string; passphraseSalt: string } | { valid: false } {
	if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
		return { valid: false };
	}
	const env = envelope as Record<string, unknown>;
	if (env.version !== 2) return { valid: false };
	if (!env.kdf || typeof env.kdf !== 'object' || Array.isArray(env.kdf)) return { valid: false };
	const kdf = env.kdf as Record<string, unknown>;
	if (
		kdf.alg !== 'argon2id' ||
		typeof kdf.m !== 'number' || !Number.isInteger(kdf.m) || kdf.m < 8192 || kdf.m > 2097152 || kdf.m % 1024 !== 0 ||
		typeof kdf.t !== 'number' || !Number.isInteger(kdf.t) || kdf.t < 1 || kdf.t > 64 ||
		typeof kdf.p !== 'number' || !Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > 16
	) {
		return { valid: false };
	}
	const passphraseSlot = validateEnvelopeSlot(env.passphraseSlot);
	if (!passphraseSlot) return { valid: false };
	let recoverySlot: { salt: string; iv: string; wrappedDek: string } | null = null;
	if (env.recoverySlot !== null && env.recoverySlot !== undefined) {
		recoverySlot = validateEnvelopeSlot(env.recoverySlot);
		if (!recoverySlot) return { valid: false };
	}
	let prfSlots: CanonicalPrfSlot[] | undefined;
	if (env.prfSlots !== undefined) {
		if (!Array.isArray(env.prfSlots) || env.prfSlots.length > MAX_PRF_SLOTS) {
			return { valid: false };
		}
		prfSlots = [];
		const seenSlotIds = new Set<string>();
		for (const item of env.prfSlots) {
			const validated = validatePrfSlot(item);
			if (!validated || seenSlotIds.has(validated.slotId)) {
				return { valid: false };
			}
			seenSlotIds.add(validated.slotId);
			prfSlots.push(validated);
		}
	}
	const canonical = {
		version: 2,
		kdf: { alg: 'argon2id', m: kdf.m, t: kdf.t, p: kdf.p },
		passphraseSlot,
		recoverySlot,
		...(prfSlots !== undefined ? { prfSlots } : {}),
	};
	const serialized = JSON.stringify(canonical);
	if (utfenc.encode(serialized).byteLength > MAX_KEY_ENVELOPE_BYTES) {
		return { valid: false };
	}
	return { valid: true, serialized, passphraseSalt: passphraseSlot.salt };
}

function parseStoredKeyEnvelope(raw: string | null | undefined): unknown {
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch (_e) {
		return null;
	}
}

function supportsEncoding(headers: Headers, enc: string): boolean {
	return !!headers.get('accept-encoding')?.split(',').find((x) => x.trim().split(';')[0] === enc);
}

function processEtag(etag: Uint8Array, headers: Headers): [boolean, string] {
	const supportsBrotli = supportsEncoding(headers, 'br');
	return [supportsBrotli, '"' + encodeBase64Url(etag) + (supportsBrotli ? '-b' : '-x') + '"'];
}

function notifyMonitors(token: string, browserToken: string) {
	const chan = new BroadcastChannel(token);
	chan.postMessage({ exclude: browserToken });
	chan.close();
}

const FORBIDDEN_SSE_QUERY_PARAMS = new Set(['token', 'authcode', 'halftoken', 'ticket', 'deviceid', 'devicesecret']);

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const DEVICE_SECRET_MIN_LEN = 16;
const DEVICE_SECRET_MAX_LEN = 256;
const MAX_DEVICE_META_CT_BYTES = 2048;
const DEVICE_LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;

function hashDeviceSecret(secret: string): string {
	return createHash('sha256').update(secret).digest('hex');
}

function parseDeviceEncryptedMeta(
	encMetaIv: unknown,
	encMetaCt: unknown,
	required: boolean,
): { ok: true; iv: Uint8Array | null; ct: Uint8Array | null } | { ok: false } {
	const hasIv = encMetaIv !== undefined && encMetaIv !== null;
	const hasCt = encMetaCt !== undefined && encMetaCt !== null;
	if (!hasIv && !hasCt) {
		return required ? { ok: false } : { ok: true, iv: null, ct: null };
	}
	if (!hasIv || !hasCt || typeof encMetaIv !== 'string' || typeof encMetaCt !== 'string') {
		return { ok: false };
	}
	try {
		const iv = decodeBase64(encMetaIv);
		const ct = decodeBase64(encMetaCt);
		if (iv.byteLength !== 12 || ct.byteLength < 16 || ct.byteLength > MAX_DEVICE_META_CT_BYTES) {
			return { ok: false };
		}
		return { ok: true, iv, ct };
	} catch (_e) {
		return { ok: false };
	}
}

function extractOrigin(headers: Headers | undefined, browserToken: unknown): string {
	const headerClientId = headers?.get('x-client-id')?.trim();
	if (headerClientId) return headerClientId.slice(0, 128);
	if (typeof browserToken === 'string' && browserToken.trim()) {
		return browserToken.trim().slice(0, 128);
	}
	return '';
}

// ReadableStreamDefaultControllerCallback is deprecated
type CtrlCb<R> = (controller: ReadableStreamDefaultController<R>) => void | PromiseLike<void>;

function streamsponse(start: CtrlCb<string>, pull: CtrlCb<string>, init: ResponseInit | undefined) {
	return new Response(new ReadableStream({ start, pull }).pipeThrough(new TextEncoderStream()), init);
}

const ALLOWED_APP_FILENAMES: Record<string, string> = {
	'app.html': 'text/html; charset=utf-8',
	'sw.js': 'application/javascript; charset=utf-8',
};

const TIDDLYWIKI_STORE_TAG = '<script class="tiddlywiki-tiddler-store" type="application/json">';
const PROTECTED_PLUGIN_TITLES = new Set([
	'$:/core',
	'$:/plugins/mblackman/tiddlypwa',
	'$:/plugins/mblackman/web-app-manifest',
	'$:/plugins/valpackett/tiddlypwa',
	'$:/plugins/valpackett/web-app-manifest',
	'$:/library/sjcl.js',
]);
const ALLOWED_USER_PLUGIN_TYPES = new Set(['plugin', 'theme', 'language']);
const MAX_USER_PLUGINS = 100;
const MAX_PLUGIN_FIELDS = 64;
const MAX_SINGLE_PLUGIN_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_PLUGINS_BYTES = 25 * 1024 * 1024;
const COMPOSED_APP_CACHE_MAX = 64;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

type DefaultAppTemplate = {
	prefix: string;
	suffix: string;
	baseStore: Record<string, unknown>[];
	baseMap: Map<string, string>;
	baseEtag: string;
};

type CachedAppFile = {
	etag: Uint8Array;
	rawsize: number;
	ctype: string;
	body: Uint8Array;
};

const DEFAULT_MANIFEST_ICON_DATA_URI = 'data:image/svg+xml;charset=utf-8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
			'<rect width="64" height="64" rx="14" fill="#2a5a9e"/>' +
			'<path d="M18 22h28M32 22v24" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round"/>' +
			'</svg>',
	);

/**
 * Returns the static, zero-knowledge generic fallback Web App Manifest served at
 * `GET /:halftoken/manifest.webmanifest`. Contains zero user or wiki metadata.
 */
export function getGenericFallbackManifest(): Record<string, unknown> {
	return {
		id: './app.html',
		name: 'TiddlyPWA',
		short_name: 'TiddlyPWA',
		start_url: './app.html',
		scope: './',
		display: 'standalone',
		theme_color: '#2a5a9e',
		background_color: '#ffffff',
		icons: [
			{
				src: DEFAULT_MANIFEST_ICON_DATA_URI,
				type: 'image/svg+xml',
				sizes: 'any',
				purpose: 'any',
			},
		],
		launch_handler: {
			client_mode: ['focus-existing', 'auto'],
		},
		shortcuts: [
			{
				name: 'Quick Capture',
				short_name: 'Capture',
				description: 'Jot a note immediately into Inbox',
				url: './app.html?action=quick-capture',
			},
			{
				name: "Today's Journal",
				short_name: 'Journal',
				description: "Open or create today's journal tiddler",
				url: './app.html?action=journal',
			},
			{
				name: 'Voice Memo',
				short_name: 'Voice',
				description: 'Trigger voice memo capture plugin',
				url: './app.html?action=voice-memo',
			},
		],
		share_target: {
			action: './share-target',
			method: 'POST',
			enctype: 'multipart/form-data',
			params: {
				title: 'title',
				text: 'text',
				url: 'url',
				files: [
					{
						name: 'media',
						accept: [
							'image/*',
							'application/pdf',
							'audio/*',
							'text/plain',
							'text/markdown',
							'.tid',
							'.md',
							'.json',
						],
					},
				],
			},
		},
		file_handlers: [
			{
				action: './app.html?action=open-file',
				accept: {
					'application/x-tiddler': ['.tid'],
					'text/markdown': ['.md', '.markdown'],
					'application/json': ['.json'],
					'text/plain': ['.txt'],
				},
			},
		],
	};
}

const GENERIC_FALLBACK_MANIFEST_JSON = JSON.stringify(getGenericFallbackManifest());

const ADMIN_OPS = new Set(['list', 'create', 'delete', 'reauth', 'resetapp', 'resetallapps']);
const ADMIN_RATE_LIMIT_MAX = 5;
const ADMIN_GLOBAL_RATE_LIMIT_MAX = 30;
const ADMIN_RATE_LIMIT_WINDOW_MS = 60_000;
const ADMIN_FAILURES_MAX_KEYS = 4096;
const ADMIN_VERIFY_MAX_INFLIGHT = 4;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_SYNC_CHANGES = 5000;
const MAX_SYNC_DECODED_BYTES = 50 * 1024 * 1024;
const MAX_DECOMPRESS_BYTES = 50 * 1024 * 1024;

export class TiddlyPWASyncApp {
	db: Datastore;
	adminpwsalt: Uint8Array;
	adminpwhash: Uint8Array;
	basepath: string;
	vapidSubject: string;
	allowCustomAppUpload: boolean;
	allowPluginUpload: boolean;
	trustProxy: boolean;
	maxBodyBytes: number;
	corsOrigin: string;
	sseBroker: SseBroker;
	shareRoutes: ReturnType<typeof createShareRouteHandlers>;
	defaultAppVersion = '5.4.1';
	vapidKeys?: VapidKeys;
	pushFetchFn?: typeof fetch;
	watcherFetchFn?: typeof fetch;
	resolveDnsFn?: DnsResolverFn;
	watcherTimeoutMs?: number;
	#adminFailures: Map<string, { count: number; resetAt: number }> = new Map();
	#adminGlobalFailures: { count: number; resetAt: number } = { count: 0, resetAt: 0 };
	#adminVerifyInFlight = 0;
	#monitorTickets: Map<string, { token: string; browserToken: string; expiresAt: number }> = new Map();
	#shutdownCtrl = new AbortController();

	shutdown(): void {
		if (!this.#shutdownCtrl.signal.aborted) {
			this.#shutdownCtrl.abort();
		}
		this.sseBroker.closeAll();
	}

	constructor(
		db: Datastore,
		adminpwsalt: string,
		adminpwhash: string,
		basepath: string = '',
		vapidSubject: string = 'mailto:noreply@example.com',
		options?: {
			allowCustomAppUpload?: boolean;
			allowPluginUpload?: boolean;
			trustProxy?: boolean;
			maxBodyBytes?: number;
			corsOrigin?: string;
			maxSsePerWiki?: number;
			maxSseTotal?: number;
			sseHeartbeatMs?: number;
		},
	) {
		this.db = db;
		this.adminpwsalt = decodeBase64Url(adminpwsalt);
		this.adminpwhash = decodeBase64Url(adminpwhash);
		this.basepath = normalizeBasepath(basepath);
		this.vapidSubject = vapidSubject;
		this.allowCustomAppUpload = options?.allowCustomAppUpload ?? false;
		this.allowPluginUpload = options?.allowPluginUpload ?? true;
		this.trustProxy = options?.trustProxy ?? false;
		this.maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
		this.corsOrigin = options?.corsOrigin?.trim() || '*';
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

	corsHeaders(extra?: Record<string, string>): Record<string, string> {
		return {
			'access-control-allow-origin': this.corsOrigin,
			'access-control-expose-headers': 'x-server-time',
			...(this.corsOrigin !== '*' ? { vary: 'Origin' } : {}),
			...extra,
		};
	}

	async ensureVapidKeys(): Promise<VapidKeys> {
		if (!this.vapidKeys) {
			this.vapidKeys = await getOrCreateVapidKeys(this.db);
		}
		return this.vapidKeys;
	}

	defaultAppFiles: Map<string, { etag: string; rawsize: number; ctype: string; body: Uint8Array }> = new Map();
	#defaultAppTemplate: DefaultAppTemplate | null = null;
	#composedAppCache: Map<string, CachedAppFile> = new Map();

	async loadDefaultApp(dir = 'server/default_app') {
		this.defaultAppFiles.clear();
		this.#defaultAppTemplate = null;
		this.#composedAppCache.clear();
		for (const name of ['app.html', 'sw.js']) {
			try {
				const meta = JSON.parse(await Deno.readTextFile(`${dir}/${name}.meta.json`));
				const body = await Deno.readFile(`${dir}/${name}.br`);
				this.defaultAppFiles.set(name, { etag: meta.etag, rawsize: meta.rawsize, ctype: meta.ctype, body });
				if (name === 'app.html' && typeof meta.version === 'string' && meta.version) {
					this.defaultAppVersion = meta.version;
				}
			} catch (e) {
				console.error('Failed to load default app file:', name, e);
				// Default app files not available - new wikis will 404 until app is uploaded
			}
		}
		await this.#parseDefaultAppTemplate();
		await this.upgradeStoredWikiCorePlugins();
	}

	async #parseDefaultAppTemplate(): Promise<void> {
		const defaultApp = this.defaultAppFiles.get('app.html');
		if (!defaultApp) return;
		try {
			const html = utfdec.decode(await this.#decompressBrotliAsync(defaultApp.body));
			const sIdx = html.indexOf(TIDDLYWIKI_STORE_TAG);
			const eIdx = sIdx !== -1 ? html.indexOf('</script>', sIdx) : -1;
			if (sIdx === -1 || eIdx === -1) return;
			const baseStore = JSON.parse(html.slice(sIdx + TIDDLYWIKI_STORE_TAG.length, eIdx)) as Record<string, unknown>[];
			if (!Array.isArray(baseStore)) return;
			const baseMap = new Map<string, string>();
			for (const tid of baseStore) {
				if (tid && typeof tid === 'object' && typeof tid.title === 'string') {
					baseMap.set(tid.title, JSON.stringify(tid));
				}
			}
			this.#defaultAppTemplate = {
				prefix: html.slice(0, sIdx + TIDDLYWIKI_STORE_TAG.length),
				suffix: html.slice(eIdx),
				baseStore,
				baseMap,
				baseEtag: defaultApp.etag,
			};
		} catch (e) {
			console.warn('Could not parse default app template for plugin composition:', e);
		}
	}

	async upgradeStoredWikiCorePlugins() {
		const defaultApp = this.defaultAppFiles.get('app.html');
		const defaultSw = this.defaultAppFiles.get('sw.js');
		if (!defaultApp) return;

		const storeTag = '<script class="tiddlywiki-tiddler-store" type="application/json">';
		let defaultPlugins: Map<string, Record<string, unknown>>;
		try {
			const defaultHtml = utfdec.decode(await this.#decompressBrotliAsync(defaultApp.body));
			const sIdx = defaultHtml.indexOf(storeTag);
			const eIdx = sIdx !== -1 ? defaultHtml.indexOf('</script>', sIdx) : -1;
			if (sIdx === -1 || eIdx === -1) return;
			const store = JSON.parse(defaultHtml.slice(sIdx + storeTag.length, eIdx)) as Record<string, unknown>[];
			defaultPlugins = new Map();
			for (const title of ['$:/plugins/mblackman/tiddlypwa', '$:/plugins/mblackman/web-app-manifest']) {
				const found = store.find((t) => t.title === title);
				if (found) defaultPlugins.set(title, found);
			}
			if (defaultPlugins.size === 0) return;
		} catch (e) {
			console.warn('Could not parse default app store for plugin upgrade:', e);
			return;
		}

		const wikis = this.db.listWikis();
		if (wikis.length === 0) return;

		const legacyTitles = new Set(['$:/plugins/valpackett/tiddlypwa', '$:/plugins/valpackett/web-app-manifest']);

		for (const wiki of wikis) {
			try {
				const appFile = this.db.getExactWikiFile(wiki.token, 'app.html');
				if (!appFile) continue;
				const html = utfdec.decode(await this.#decompressBrotliAsync(appFile.body));
				const sIdx = html.indexOf(storeTag);
				const eIdx = sIdx !== -1 ? html.indexOf('</script>', sIdx) : -1;
				if (sIdx === -1 || eIdx === -1) continue;

				const store = JSON.parse(html.slice(sIdx + storeTag.length, eIdx)) as Record<string, unknown>[];
				let changed = false;
				const nextStore: Record<string, unknown>[] = [];
				const seenBuiltin = new Set<string>();

				for (const tid of store) {
					const title = typeof tid.title === 'string' ? tid.title : '';
					if (legacyTitles.has(title)) {
						changed = true;
						continue;
					}
					const targetPlugin = defaultPlugins.get(title);
					if (targetPlugin) {
						seenBuiltin.add(title);
						if (tid.text !== targetPlugin.text || tid.version !== targetPlugin.version) {
							nextStore.push(targetPlugin);
							changed = true;
						} else {
							nextStore.push(tid);
						}
					} else {
						nextStore.push(tid);
					}
				}

				for (const [title, targetPlugin] of defaultPlugins) {
					if (!seenBuiltin.has(title)) {
						nextStore.push(targetPlugin);
						changed = true;
					}
				}

				if (changed) {
					const serializedStore = '[\n' +
						nextStore.map((t) => JSON.stringify(t).replace(/</g, '\\u003c')).join(',\n') +
						'\n]';
					const newHtml = html.slice(0, sIdx + storeTag.length) + serializedStore + html.slice(eIdx);
					const utf = utfenc.encode(newHtml);
					const etag = new Uint8Array(await crypto.subtle.digest('SHA-1', utf));
					const compressed = await this.#compressBrotliAsync(utf);
					this.db.transaction(() => {
						if (!this.db.fileExists(etag)) {
							this.db.storeFile({
								etag,
								rawsize: utf.length,
								ctype: appFile.ctype,
								body: compressed,
							});
						}
						this.db.associateFile(wiki.token, etag, 'app.html');
						if (defaultSw) {
							const swEtag = decodeBase64Url(defaultSw.etag);
							if (!this.db.fileExists(swEtag)) {
								this.db.storeFile({
									etag: swEtag,
									rawsize: defaultSw.rawsize,
									ctype: defaultSw.ctype,
									body: defaultSw.body,
								});
							}
							this.db.associateFile(wiki.token, swEtag, 'sw.js');
						}
					});
				}
			} catch (e) {
				console.warn(`Failed to upgrade core plugins for wiki ${wiki.token.slice(0, 8)}:`, e);
			}
		}
	}

	isAdminVerifySaturated(): boolean {
		return this.#adminVerifyInFlight >= ADMIN_VERIFY_MAX_INFLIGHT;
	}

	async adminPasswordCorrect(atoken: string): Promise<boolean> {
		if (
			this.adminpwsalt.length < 8 ||
			(this.adminpwhash.length !== 32 && this.adminpwhash.length !== 64)
		) {
			return false;
		}
		this.#adminVerifyInFlight++;
		let worker: Worker | null = null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			worker = new Worker(new URL('./argon_worker.ts', import.meta.url).href, {
				type: 'module',
				deno: { permissions: 'none' },
			});
			const w = worker;
			const payload = {
				pw: utfenc.encode(atoken),
				salt: this.adminpwsalt,
				hash: this.adminpwhash,
			};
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
			this.#adminVerifyInFlight--;
		}
	}

	#extractDeviceCredentials(
		data?: Record<string, unknown>,
		headers?: Headers,
	): { deviceId: string | undefined; deviceSecret: string | undefined } {
		const headerId = headers?.get('x-tiddlypwa-device-id')?.trim();
		const bodyId = typeof data?.deviceId === 'string' ? data.deviceId.trim() : undefined;
		const headerSecret = headers?.get('x-tiddlypwa-device-secret') ?? undefined;
		const bodySecret = typeof data?.deviceSecret === 'string' ? data.deviceSecret : undefined;
		return {
			deviceId: headerId || bodyId || undefined,
			deviceSecret: headerSecret || bodySecret || undefined,
		};
	}

	#checkDeviceAuth(
		wiki: Wiki,
		data?: Record<string, unknown>,
		headers?: Headers,
		options: { allowUnregistered?: boolean } = {},
	): { ok: true; deviceId?: string } | { ok: false; response: Response } {
		const { deviceId, deviceSecret } = this.#extractDeviceCredentials(data, headers);
		const allowUnregistered = Boolean(options.allowUnregistered);

		if (deviceId) {
			if (!DEVICE_ID_RE.test(deviceId)) {
				return {
					ok: false,
					response: Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 }),
				};
			}
			const device = this.db.getWikiDevice(wiki.token, deviceId);
			if (!device) {
				if (allowUnregistered) {
					return { ok: true, deviceId };
				}
				return {
					ok: false,
					response: Response.json({ error: 'EDEVICEREVOKED' }, { headers: this.corsHeaders(), status: 403 }),
				};
			}
			if (device.revoked_at !== null && device.revoked_at !== undefined) {
				return {
					ok: false,
					response: Response.json({ error: 'EDEVICEREVOKED' }, { headers: this.corsHeaders(), status: 403 }),
				};
			}
			if (
				!deviceSecret ||
				deviceSecret.length < DEVICE_SECRET_MIN_LEN ||
				deviceSecret.length > DEVICE_SECRET_MAX_LEN ||
				!constantTimeEqual(hashDeviceSecret(deviceSecret), device.device_secret_hash)
			) {
				return {
					ok: false,
					response: Response.json({ error: 'EDEVICEREVOKED' }, { headers: this.corsHeaders(), status: 403 }),
				};
			}
			this.db.touchWikiDeviceLastSeen(wiki.token, deviceId, Date.now(), DEVICE_LAST_SEEN_THROTTLE_MS);
			return { ok: true, deviceId };
		}

		if (allowUnregistered) {
			return { ok: true };
		}
		return {
			ok: false,
			response: Response.json({ error: 'EDEVICEREVOKED' }, { headers: this.corsHeaders(), status: 403 }),
		};
	}

	@getWiki('EAUTH')
	async handleSync(
		data: Record<string, unknown>,
		headers: Headers,
	) {
		const { wiki, token, browserToken, authcode, salt, now, clientChanges, lastSync, ackPatches } = data;
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) || typeof now !== 'string' ||
			typeof lastSync !== 'string' ||
			(salt !== undefined && salt !== null && (typeof salt !== 'string' || salt.length > 256)) ||
			!Array.isArray(clientChanges) || clientChanges.length > MAX_SYNC_CHANGES ||
			(ackPatches !== undefined && (
				!Array.isArray(ackPatches) || ackPatches.length > 500 ||
				!ackPatches.every((p) => typeof p === 'string' && p.length >= 1 && p.length <= 256)
			))
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const nowDate = new Date(now);
		const modsince = new Date(lastSync);
		if (!Number.isFinite(nowDate.getTime()) || !Number.isFinite(modsince.getTime())) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if (Math.abs(nowDate.getTime() - Date.now()) > 60000) {
			return Response.json({ error: 'ETIMESYNC' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;

		const decodedChanges: Tiddler[] = [];
		const seenThashes = new Set<string>();
		let decodedTotalBytes = 0;
		try {
			for (const change of clientChanges) {
				if (!change || typeof change !== 'object' || typeof change.thash !== 'string') {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
				}
				const { thash, iv, ct, sbiv, sbct, mtime, deleted, baseMtime, retainPayload } = change;
				const decodedThash = decodeBase64(thash);
				if (decodedThash.byteLength < 1 || decodedThash.byteLength > 64) {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
				}
				const canonicalThash = encodeBase64(decodedThash);
				if (seenThashes.has(canonicalThash)) {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
				}
				seenThashes.add(canonicalThash);
				const decodedIv = iv ? decodeBase64(iv) : undefined;
				const decodedCt = ct ? decodeBase64(ct) : undefined;
				const decodedSbiv = sbiv ? decodeBase64(sbiv) : undefined;
				const decodedSbct = sbct ? decodeBase64(sbct) : undefined;
				if (
					(decodedIv && (decodedIv.byteLength < 1 || decodedIv.byteLength > 64)) ||
					(decodedSbiv && (decodedSbiv.byteLength < 1 || decodedSbiv.byteLength > 64))
				) {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
				}
				decodedTotalBytes += decodedThash.byteLength + (decodedIv?.byteLength ?? 0) +
					(decodedCt?.byteLength ?? 0) + (decodedSbiv?.byteLength ?? 0) + (decodedSbct?.byteLength ?? 0);
				if (decodedTotalBytes > MAX_SYNC_DECODED_BYTES) {
					return Response.json({ error: 'ETOOLARGE' }, { headers: this.corsHeaders(), status: 413 });
				}
				const itemMtime = mtime ? new Date(mtime) : new Date(0);
				if (!Number.isFinite(itemMtime.getTime())) {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
				}
				let itemBaseMtime: Date | null | undefined;
				if (baseMtime === null) {
					itemBaseMtime = null;
				} else if (baseMtime !== undefined) {
					itemBaseMtime = new Date(baseMtime);
					if (!Number.isFinite(itemBaseMtime.getTime())) {
						return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
					}
				}
				const isDeleted = Boolean(deleted);
				const wantRetainPayload = isDeleted && Boolean(retainPayload);
				decodedChanges.push({
					thash: decodedThash,
					iv: isDeleted && !wantRetainPayload ? undefined : decodedIv,
					ct: isDeleted && !wantRetainPayload ? undefined : decodedCt,
					sbiv: isDeleted && !wantRetainPayload ? undefined : decodedSbiv,
					sbct: isDeleted && !wantRetainPayload ? undefined : decodedSbct,
					mtime: itemMtime,
					deleted: isDeleted,
					baseMtime: itemBaseMtime,
					retainPayload: wantRetainPayload,
				});
			}
		} catch (_e) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}

		// assuming here that the browser would use the same Accept-Encoding as when requesting the page
		const apphtml = await this.#resolveWikiAppHtml(token);
		const [_, appEtag] = apphtml ? processEtag(apphtml.etag, headers) : [null, null];

		let authFailed = false;
		let hasWritten = false;
		let snapshotMaxMtime = 0;
		let tombstoneHorizon = 0;
		let tombstoneReset = false;
		let effectiveSinceMs = 0;
		let effectiveServerTimeMs = 0;
		const conflicts: string[] = [];
		const successes: { thash: string; mtime: string }[] = [];
		const preWriteRows: Tiddler[] = [];
		const conflictRows: Tiddler[] = [];
		let pendingPatches: Array<{ patchId: string; watcherId: string; patch: unknown; createdAt: number }> = [];
		let syncKeyEnvelope: unknown = null;
		let syncKeyEnvelopeVersion = 0;

		this.db.transaction(() => {
			const freshWiki = this.db.getWiki(token);
			if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(authcode, freshWiki.authcode))) {
				authFailed = true;
				return;
			}
			if (freshWiki.key_envelope) {
				syncKeyEnvelope = parseStoredKeyEnvelope(freshWiki.key_envelope);
				syncKeyEnvelopeVersion = freshWiki.key_envelope_version ?? 0;
			}
			if (!freshWiki.authcode) this.db.bindWikiAuthcodeIfUnset(token, authcode);
			if (!freshWiki.salt && typeof salt === 'string' && salt.length > 0) {
				this.db.bindWikiSaltIfUnset(token, salt);
			}
			if (Array.isArray(ackPatches) && ackPatches.length > 0) {
				this.db.deletePendingPatches(token, ackPatches as string[]);
			}

			snapshotMaxMtime = this.db.maxMtime(token);
			tombstoneHorizon = this.db.getWikiTombstoneHorizon(token);
			tombstoneReset = modsince.getTime() > 0 && modsince.getTime() < tombstoneHorizon;
			effectiveSinceMs = tombstoneReset ? 0 : modsince.getTime();
			effectiveServerTimeMs = Math.max(snapshotMaxMtime, tombstoneReset ? tombstoneHorizon : 0);

			const batchWriteTimeMs = Math.max(Date.now(), snapshotMaxMtime + 1);
			for (const change of decodedChanges) {
				const existingBefore = this.db.getTiddler(token, change.thash);
				const res = this.db.upsertTiddler(token, change, batchWriteTimeMs);
				if (res.conflict) {
					const b64hash = encodeBase64(change.thash);
					conflicts.push(b64hash);
					if (existingBefore) {
						conflictRows.push(existingBefore);
					}
				} else if (res.success) {
					hasWritten = true;
					successes.push({ thash: encodeBase64(change.thash), mtime: new Date(batchWriteTimeMs).toISOString() });
					if (
						existingBefore &&
						existingBefore.mtime.getTime() > effectiveSinceMs &&
						existingBefore.mtime.getTime() <= snapshotMaxMtime
					) {
						preWriteRows.push(existingBefore);
					}
				}
			}

			const rawPatches = this.db.listPendingPatches(token);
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
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		if (hasWritten) {
			if (typeof browserToken === 'string') {
				notifyMonitors(token, browserToken);
			}
			this.sseBroker.notify(token, extractOrigin(headers, browserToken));
		}
		const serverTimeDate = effectiveServerTimeMs > 0 ? new Date(effectiveServerTimeMs) : new Date(0);

		const PAGE_SIZE = 16;
		let firstWritten = false;
		const streamedHashes = new Set<string>();
		let cursorMtime = effectiveSinceMs;
		let cursorThash: Uint8Array | null = null;
		let pagesDone = effectiveSinceMs >= snapshotMaxMtime;
		let finished = false;

		const formatTid = (tid: Tiddler): string | null => {
			const b64hash = tid.thash ? encodeBase64(tid.thash) : null;
			if (b64hash) {
				if (streamedHashes.has(b64hash)) return null;
				streamedHashes.add(b64hash);
			}
			const prefix = firstWritten ? '\n,' : '\n';
			firstWritten = true;
			return prefix + JSON.stringify({
				thash: b64hash,
				iv: tid.iv ? encodeBase64(tid.iv) : null,
				ct: tid.ct ? encodeBase64(tid.ct) : null,
				sbiv: tid.sbiv ? encodeBase64(tid.sbiv) : null,
				sbct: tid.sbct ? encodeBase64(tid.sbct) : null,
				mtime: tid.mtime,
				deleted: tid.deleted,
			});
		};

		return streamsponse(
			(ctrl) => {
				ctrl.enqueue(`{"appEtag":${JSON.stringify(appEtag)},"serverChanges":[`);
			},
			(ctrl) => {
				if (finished) return;
				while (!pagesDone) {
					const page = this.db.tiddlersChangedPage(token, cursorMtime, cursorThash, snapshotMaxMtime, PAGE_SIZE);
					if (page.length === 0) {
						pagesDone = true;
						break;
					}
					let chunk = '';
					for (const tid of page) {
						const line = formatTid(tid);
						if (line) chunk += line;
					}
					const last = page[page.length - 1];
					cursorMtime = last.mtime.getTime();
					cursorThash = last.thash;
					if (page.length < PAGE_SIZE) {
						pagesDone = true;
					}
					if (chunk) {
						ctrl.enqueue(chunk);
						return;
					}
				}

				finished = true;
				let extraChunk = '';
				for (const tid of preWriteRows) {
					const line = formatTid(tid);
					if (line) extraChunk += line;
				}
				for (const tid of conflictRows) {
					const line = formatTid(tid);
					if (line) extraChunk += line;
				}
				let trailer = '\n]';
				if (tombstoneReset) trailer += ',"tombstoneReset":true';
				if (conflicts.length > 0) trailer += `,"conflicts":${JSON.stringify(conflicts)}`;
				if (successes.length > 0) trailer += `,"successes":${JSON.stringify(successes)}`;
				if (pendingPatches.length > 0) trailer += `,"pendingPatches":${JSON.stringify(pendingPatches)}`;
				if (syncKeyEnvelope !== null) {
					trailer += `,"keyEnvelope":${JSON.stringify(syncKeyEnvelope)},"keyEnvelopeVersion":${syncKeyEnvelopeVersion}`;
				}
				trailer += '}';
				ctrl.enqueue(extraChunk + trailer);
				ctrl.close();
			},
			{
				headers: {
					...this.corsHeaders(),
					'content-type': 'application/json',
					'x-server-time': serverTimeDate.toISOString(),
				},
			},
		);
	}

	@getWiki('EAUTH')
	handleVerifyAuth(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode } = data;
		if (typeof token !== 'string' || !isValidAuthcode(authcode)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const storedAuthcode = (wiki as Wiki).authcode;
		if (storedAuthcode && !constantTimeEqual(authcode, storedAuthcode)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers, { allowUnregistered: true });
		if (!devCheck.ok) return devCheck.response;
		return Response.json({ ok: true, hasAuthcode: Boolean(storedAuthcode) }, {
			headers: this.corsHeaders(),
			status: 200,
		});
	}

	@getWiki('EAUTH')
	handleGetKeyEnvelope(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode } = data;
		if (typeof token !== 'string' || !isValidAuthcode(authcode)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const storedAuthcode = (wiki as Wiki).authcode;
		if (storedAuthcode && !constantTimeEqual(authcode, storedAuthcode)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
		const w = wiki as Wiki;
		return Response.json(
			{
				keyEnvelope: parseStoredKeyEnvelope(w.key_envelope),
				keyEnvelopeVersion: w.key_envelope_version ?? 0,
			},
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@getWiki('EAUTH')
	handleUpdateKeyEnvelope(
		data: Record<string, unknown>,
		headers?: Headers,
	) {
		const { wiki, token, authcode, browserToken, keyEnvelope, expectedVersion } = data;
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) ||
			typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const validated = validateKeyEnvelopeV2(keyEnvelope);
		if (!validated.valid) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const storedAuthcode = (wiki as Wiki).authcode;
		if (storedAuthcode && !constantTimeEqual(authcode, storedAuthcode)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
		let authFailed = false;
		let updateResult: ReturnType<Datastore['updateWikiKeyEnvelope']> | null = null;
		this.db.transaction(() => {
			const freshWiki = this.db.getWiki(token);
			if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(authcode, freshWiki.authcode))) {
				authFailed = true;
				return;
			}
			if (!freshWiki.authcode) {
				this.db.bindWikiAuthcodeIfUnset(token, authcode);
			}
			updateResult = this.db.updateWikiKeyEnvelope(
				token,
				validated.serialized,
				expectedVersion,
				validated.passphraseSalt,
			);
		});
		if (authFailed) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const res = updateResult as ReturnType<Datastore['updateWikiKeyEnvelope']> | null;
		if (!res || !res.ok) {
			return Response.json(
				{
					error: 'ECONFLICT',
					keyEnvelope: parseStoredKeyEnvelope(res && !res.ok ? res.currentEnvelope : null),
					keyEnvelopeVersion: res && !res.ok ? res.currentVersion : 0,
				},
				{ headers: this.corsHeaders(), status: 409 },
			);
		}
		this.sseBroker.notify(token, extractOrigin(headers, browserToken));
		return Response.json(
			{ ok: true, keyEnvelopeVersion: res.version },
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@adminAuth
	handleList(_: unknown): Response | Promise<Response> {
		return Response.json({ wikis: this.db.listWikis() }, { headers: this.corsHeaders(), status: 200 });
	}

	@adminAuth
	handleCreate({ note }: Record<string, unknown>): Response | Promise<Response> {
		if (note !== undefined && (typeof note !== 'string' || note.length > 1024)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const token = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		this.db.createWiki(token, note);
		return Response.json({ token }, { headers: this.corsHeaders(), status: 201 });
	}

	@adminAuth
	@getWiki('EEXIST')
	handleDelete({ token }: Record<string, unknown>): Response | Promise<Response> {
		this.db.deleteWiki(token as string);
		return Response.json({}, { headers: this.corsHeaders(), status: 200 });
	}

	@adminAuth
	@getWiki('EEXIST')
	handleReauth({ token }: Record<string, unknown>): Response | Promise<Response> {
		this.db.clearWikiAuth(token as string);
		return Response.json({}, { headers: this.corsHeaders(), status: 200 });
	}

	@getWiki('EAUTH')
	async handlePushInfo(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, endpoint } = data;
		if (typeof token !== 'string' || !isValidAuthcode(authcode)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
		const vapid = await this.ensureVapidKeys();
		const subs = this.db.listPushSubscriptions(token);
		const subscribed = typeof endpoint === 'string' && endpoint.length > 0
			? subs.some((s) => s.endpoint === endpoint)
			: subs.length > 0;
		return Response.json(
			{
				vapidPublicKey: vapid.publicKeyB64Url,
				subscriptionCount: subs.length,
				subscribed,
			},
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@getWiki('EAUTH')
	async handlePushSubscribe(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, subscription, uaHint } = data;
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) ||
			typeof subscription !== 'object' || !subscription ||
			(uaHint !== undefined && typeof uaHint !== 'string')
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
		const subObj = subscription as Record<string, unknown>;
		const endpoint = subObj.endpoint;
		const keys = subObj.keys as Record<string, unknown> | undefined;
		if (
			typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048 ||
			typeof keys !== 'object' || !keys ||
			typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string'
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const p256dh = keys.p256dh;
		const auth = keys.auth;
		try {
			await validatePublicEndpointUrl(endpoint, {
				resolveDnsFn: this.resolveDnsFn,
				skipDns: Boolean(this.pushFetchFn && !this.resolveDnsFn),
			});
			const p256dhBytes = decodeBase64Flexible(p256dh);
			const authBytes = decodeBase64Flexible(auth);
			if (p256dhBytes.byteLength !== 65 || p256dhBytes[0] !== 0x04 || authBytes.byteLength !== 16) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
		} catch (_e) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}

		let authFailed = false;
		this.db.transaction(() => {
			const freshWiki = this.db.getWiki(token);
			if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(authcode, freshWiki.authcode))) {
				authFailed = true;
				return;
			}
			if (!freshWiki.authcode) this.db.bindWikiAuthcodeIfUnset(token, authcode);
			this.db.upsertPushSubscription({
				token,
				endpoint,
				p256dh,
				auth,
				ua_hint: typeof uaHint === 'string' ? uaHint.slice(0, 255) : null,
				created_at: Date.now(),
			});
		});
		if (authFailed) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}

		const vapid = await this.ensureVapidKeys();
		return Response.json(
			{ ok: true, vapidPublicKey: vapid.publicKeyB64Url },
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@getWiki('EAUTH')
	handlePushUnsubscribe(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, endpoint, all } = data;
		if (typeof token !== 'string' || !isValidAuthcode(authcode)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
		if (all === true) {
			this.db.deleteAllPushSubscriptions(token);
		} else if (typeof endpoint === 'string' && endpoint.length > 0) {
			this.db.deletePushSubscription(token, endpoint);
		} else {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		return Response.json({ ok: true }, { headers: this.corsHeaders(), status: 200 });
	}

	@getWiki('EAUTH')
	async handlePushTest(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, endpoint, payload } = data;
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) ||
			(endpoint !== undefined && typeof endpoint !== 'string')
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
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
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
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

		const vapid = await this.ensureVapidKeys();
		const res = await broadcastWikiPush(this.db, token, envelope, vapid, {
			targetEndpoint: typeof endpoint === 'string' ? endpoint : null,
			subject: this.vapidSubject,
			fetchFn: this.pushFetchFn,
			resolveDnsFn: this.resolveDnsFn,
		});
		return Response.json({ ok: true, ...res }, { headers: this.corsHeaders(), status: 200 });
	}

	@getWiki('EAUTH')
	handleSyncSchedules(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, upserts, removals } = data;
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) ||
			(upserts !== undefined && !Array.isArray(upserts)) ||
			(removals !== undefined && !Array.isArray(removals))
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
		const upsertList = Array.isArray(upserts) ? upserts : [];
		const removalList = Array.isArray(removals) ? removals : [];
		if (upsertList.length > 500 || removalList.length > 500) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}

		const validUpserts: Array<{
			scheduleId: string;
			triggerAt: number;
			payloadJson: string;
			targetEndpoint: string | null;
		}> = [];
		for (const item of upsertList) {
			if (typeof item !== 'object' || !item) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
			const rec = item as Record<string, unknown>;
			const scheduleId = rec.scheduleId;
			const triggerAt = rec.triggerAt;
			const payload = rec.payload;
			const targetEndpoint = rec.targetEndpoint;
			if (
				typeof scheduleId !== 'string' || scheduleId.length === 0 || scheduleId.length > 255 ||
				typeof triggerAt !== 'number' || !Number.isFinite(triggerAt) || triggerAt <= 0 ||
				typeof payload !== 'object' || !payload ||
				(targetEndpoint !== undefined && targetEndpoint !== null &&
					(typeof targetEndpoint !== 'string' || targetEndpoint.length > 2048))
			) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
			const pObj = payload as Record<string, unknown>;
			if (pObj.mode === 'encrypted') {
				if (typeof pObj.iv !== 'string' || typeof pObj.ct !== 'string') {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
				}
			} else if (pObj.mode === 'plain') {
				if (typeof pObj.notification !== 'object' || !pObj.notification) {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
				}
			} else {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
			const payloadJson = JSON.stringify(payload);
			if (payloadJson.length > 8192) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
			validUpserts.push({
				scheduleId,
				triggerAt: Math.floor(triggerAt),
				payloadJson,
				targetEndpoint: typeof targetEndpoint === 'string' && targetEndpoint.length > 0 ? targetEndpoint : null,
			});
		}

		const validRemovals: string[] = [];
		for (const id of removalList) {
			if (typeof id !== 'string' || id.length === 0 || id.length > 255) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
			validRemovals.push(id);
		}

		const nowMs = Date.now();
		let authFailed = false;
		this.db.transaction(() => {
			const freshWiki = this.db.getWiki(token);
			if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(authcode, freshWiki.authcode))) {
				authFailed = true;
				return;
			}
			if (!freshWiki.authcode) this.db.bindWikiAuthcodeIfUnset(token, authcode);
			if (validRemovals.length > 0) {
				this.db.deleteScheduledNotifications(token, validRemovals);
			}
			for (const u of validUpserts) {
				this.db.upsertScheduledNotification({
					token,
					schedule_id: u.scheduleId,
					trigger_at: u.triggerAt,
					payload_json: u.payloadJson,
					target_endpoint: u.targetEndpoint,
					created_at: nowMs,
				});
			}
		});
		if (authFailed) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}

		return Response.json(
			{ ok: true, upserted: validUpserts.length, removed: validRemovals.length },
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@getWiki('EAUTH')
	async handleSyncWatchers(
		data: Record<string, unknown>,
		headers?: Headers,
	) {
		const { wiki, token, authcode, watcherPubKey, watchers, removedWatcherIds } = data;
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) ||
			(watcherPubKey !== undefined && typeof watcherPubKey !== 'string') ||
			(watchers !== undefined && !Array.isArray(watchers)) ||
			(removedWatcherIds !== undefined && !Array.isArray(removedWatcherIds))
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;

		const watcherList = Array.isArray(watchers) ? watchers : [];
		const removalList = Array.isArray(removedWatcherIds) ? removedWatcherIds : [];
		if (watcherList.length > 50 || removalList.length > 100) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}

		const existingPubKey = (wiki as Wiki).watcher_pubkey;
		if (typeof watcherPubKey === 'string' && watcherPubKey.length > 0) {
			try {
				const decodedPub = decodeBase64Url(watcherPubKey);
				if (decodedPub.byteLength !== 32) {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
				}
			} catch (_e) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
			if (existingPubKey && !constantTimeEqual(existingPubKey, watcherPubKey)) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
		}

		const effectivePubKey = existingPubKey || (typeof watcherPubKey === 'string' ? watcherPubKey : '');
		if (watcherList.length > 0 && !effectivePubKey) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}

		const validRemovals: string[] = [];
		for (const id of removalList) {
			if (typeof id !== 'string' || id.length === 0 || id.length > 255) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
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
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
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
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}

			const watchedItems: WatchedItem[] = [];
			for (const wi of watchedItemsRaw) {
				if (typeof wi !== 'object' || !wi) {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
				}
				const wObj = wi as Record<string, unknown>;
				if (typeof wObj.title !== 'string' || typeof wObj.fields !== 'object' || !wObj.fields) {
					return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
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
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}

			const actualHash = await computeCodeHash(codeSource);
			if (actualHash !== codeHash) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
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
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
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
		this.db.transaction(() => {
			const freshWiki = this.db.getWiki(token);
			if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(authcode, freshWiki.authcode))) {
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
				this.db.bindWikiAuthcodeIfUnset(token, authcode);
			}
			if (!freshWiki.watcher_pubkey && effectivePubKey) {
				this.db.bindWikiWatcherPubKeyIfUnset(token, effectivePubKey);
			}
			for (const remId of validRemovals) {
				this.db.deleteWatcherModule(token, remId);
			}
			for (const w of validWatchers) {
				this.db.upsertWatcherModule({
					token,
					...w,
				});
			}
		});
		if (authFailed) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		if (protoFailed) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}

		return Response.json(
			{ ok: true, upserted: validWatchers.length, removed: validRemovals.length },
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@getWiki('EAUTH')
	handleListWatchers(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode } = data;
		if (typeof token !== 'string' || !isValidAuthcode(authcode)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
		const rows = this.db.listWatcherModules(token);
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
					lastError: r.last_error || null,
				})),
			},
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@getWiki('EAUTH')
	async handleRunWatcher(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, watcherId } = data;
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) ||
			typeof watcherId !== 'string' || watcherId.length === 0
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;

		const rows = this.db.listWatcherModules(token);
		const row = rows.find((r) => r.watcher_id === watcherId);
		if (!row) {
			return Response.json({ error: 'EEXIST' }, { headers: this.corsHeaders(), status: 404 });
		}

		const pubkey = (wiki as Wiki).watcher_pubkey;
		if (!pubkey) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}

		const actualHash = await computeCodeHash(row.code_source);
		if (actualHash !== row.code_hash) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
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
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}

		const vapid = await this.ensureVapidKeys();
		const summary = await executeWatcherModule(this.db, row, vapid, {
			subject: this.vapidSubject,
			fetchFn: this.watcherFetchFn,
			pushFetchFn: this.pushFetchFn,
			resolveDnsFn: this.resolveDnsFn,
			timeoutMs: this.watcherTimeoutMs,
		});

		return Response.json(
			{
				ok: summary.ok,
				error: summary.error,
				results: summary.results,
				notificationsSent: summary.notificationsSent,
				patchesStaged: summary.patchesStaged,
				lastRunAt: summary.lastRunAt,
			},
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@adminAuth
	@getWiki('EEXIST')
	handleResetApp({ token }: Record<string, unknown>): Response | Promise<Response> {
		this.db.transaction(() => {
			this.db.dissociateFiles(token as string);
			this.db.deleteWikiPlugins(token as string);
		});
		return Response.json({}, { headers: this.corsHeaders(), status: 200 });
	}

	#compressBrotliAsync(utf: Uint8Array): Promise<Uint8Array> {
		return new Promise<Uint8Array>((resolve, reject) => {
			brotliCompress(
				utf,
				{ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 8 } },
				(err, out) => {
					if (err) reject(err);
					else resolve(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
				},
			);
		});
	}

	#decompressBrotliAsync(compressed: Uint8Array): Promise<Uint8Array> {
		return new Promise<Uint8Array>((resolve, reject) => {
			brotliDecompress(
				compressed,
				{ maxOutputLength: MAX_DECOMPRESS_BYTES },
				(err, out) => {
					if (err) reject(err);
					else resolve(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
				},
			);
		});
	}

	#getClientIp(req: Request, info?: Deno.ServeHandlerInfo): string {
		if (this.trustProxy) {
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

	#checkAdminRateLimit(clientIp: string): Response | null {
		const now = Date.now();
		if (this.#adminGlobalFailures.resetAt <= now) {
			this.#adminGlobalFailures = { count: 0, resetAt: 0 };
		} else if (this.#adminGlobalFailures.count >= ADMIN_GLOBAL_RATE_LIMIT_MAX) {
			const retryAfter = String(Math.max(1, Math.ceil((this.#adminGlobalFailures.resetAt - now) / 1000)));
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...this.corsHeaders(), 'retry-after': retryAfter }, status: 429 },
			);
		}
		const entry = this.#adminFailures.get(clientIp);
		if (!entry) return null;
		if (entry.resetAt <= now) {
			this.#adminFailures.delete(clientIp);
			return null;
		}
		if (entry.count >= ADMIN_RATE_LIMIT_MAX) {
			const retryAfter = String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000)));
			return Response.json(
				{ error: 'ERATELIMIT' },
				{ headers: { ...this.corsHeaders(), 'retry-after': retryAfter }, status: 429 },
			);
		}
		return null;
	}

	#recordAdminAttempt(clientIp: string, failedAuth: boolean): void {
		const now = Date.now();
		if (!failedAuth) {
			this.#adminFailures.delete(clientIp);
			return;
		}
		if (this.#adminGlobalFailures.resetAt <= now) {
			this.#adminGlobalFailures = { count: 1, resetAt: now + ADMIN_RATE_LIMIT_WINDOW_MS };
		} else {
			this.#adminGlobalFailures.count++;
		}
		if (!this.#adminFailures.has(clientIp) && this.#adminFailures.size >= ADMIN_FAILURES_MAX_KEYS) {
			for (const [k, v] of this.#adminFailures) {
				if (v.resetAt <= now) this.#adminFailures.delete(k);
			}
			if (this.#adminFailures.size >= ADMIN_FAILURES_MAX_KEYS) {
				const oldest = this.#adminFailures.keys().next().value;
				if (oldest !== undefined) this.#adminFailures.delete(oldest);
			}
		}
		const prev = this.#adminFailures.get(clientIp);
		if (!prev || prev.resetAt <= now) {
			this.#adminFailures.set(clientIp, { count: 1, resetAt: now + ADMIN_RATE_LIMIT_WINDOW_MS });
		} else {
			prev.count++;
		}
	}

	@adminAuth
	handleResetAllApps(_: unknown): Response | Promise<Response> {
		this.db.transaction(() => {
			this.db.dissociateAllFiles();
			this.db.deleteAllWikiPlugins();
		});
		return Response.json({}, { headers: this.corsHeaders(), status: 200 });
	}

	async #composeAppHtml(row: WikiPluginsRow): Promise<CachedAppFile | null> {
		const defaultApp = this.defaultAppFiles.get('app.html');
		if (!defaultApp) return null;
		if (row.count === 0) {
			return {
				etag: decodeBase64Url(defaultApp.etag),
				rawsize: defaultApp.rawsize,
				ctype: defaultApp.ctype,
				body: defaultApp.body,
			};
		}
		if (!this.#defaultAppTemplate) return null;
		const cacheKey = `${this.#defaultAppTemplate.baseEtag}:${encodeBase64Url(row.plugins_sha1)}`;
		const cached = this.#composedAppCache.get(cacheKey);
		if (cached) {
			this.#composedAppCache.delete(cacheKey);
			this.#composedAppCache.set(cacheKey, cached);
			return cached;
		}
		const pluginsJson = utfdec.decode(await this.#decompressBrotliAsync(row.plugins_br));
		const userPlugins = JSON.parse(pluginsJson) as Record<string, unknown>[];
		const overrideMap = new Map<string, Record<string, unknown>>();
		const extraPlugins: Record<string, unknown>[] = [];
		const baseTitles = new Set<string>();
		for (const tid of this.#defaultAppTemplate.baseStore) {
			if (tid && typeof tid === 'object' && typeof tid.title === 'string') {
				baseTitles.add(tid.title);
			}
		}
		for (const plugin of userPlugins) {
			if (!plugin || typeof plugin !== 'object' || typeof plugin.title !== 'string') continue;
			if (PROTECTED_PLUGIN_TITLES.has(plugin.title)) continue;
			if (baseTitles.has(plugin.title)) {
				overrideMap.set(plugin.title, plugin);
			} else {
				extraPlugins.push(plugin);
			}
		}
		const nextStore: Record<string, unknown>[] = [];
		for (const tid of this.#defaultAppTemplate.baseStore) {
			const title = tid && typeof tid === 'object' && typeof tid.title === 'string' ? tid.title : '';
			const replacement = title ? overrideMap.get(title) : undefined;
			nextStore.push(replacement ?? tid);
		}
		for (const extra of extraPlugins) {
			nextStore.push(extra);
		}
		const serializedStore = '[\n' +
			nextStore.map((t) => JSON.stringify(t).replace(/</g, '\\u003c')).join(',\n') +
			'\n]';
		const composedHtml = this.#defaultAppTemplate.prefix + serializedStore + this.#defaultAppTemplate.suffix;
		const utf = utfenc.encode(composedHtml);
		const etag = new Uint8Array(await crypto.subtle.digest('SHA-1', utf));
		const body = await this.#compressBrotliAsync(utf);
		const entry: CachedAppFile = {
			etag,
			rawsize: utf.length,
			ctype: defaultApp.ctype,
			body,
		};
		if (this.#composedAppCache.size >= COMPOSED_APP_CACHE_MAX) {
			const oldest = this.#composedAppCache.keys().next().value;
			if (oldest !== undefined) this.#composedAppCache.delete(oldest);
		}
		this.#composedAppCache.set(cacheKey, entry);
		return entry;
	}

	async #resolveWikiAppHtml(token: string): Promise<{ etag: Uint8Array } | null> {
		const exact = this.db.getExactWikiFile(token, 'app.html');
		if (exact) return { etag: exact.etag };
		const pluginsRow = this.db.getWikiPlugins(token);
		if (!pluginsRow) return null;
		const composed = await this.#composeAppHtml(pluginsRow);
		return composed ? { etag: composed.etag } : null;
	}

	#validateUserPlugins(rawPlugins: unknown): Record<string, string>[] | null {
		if (!Array.isArray(rawPlugins) || rawPlugins.length > MAX_USER_PLUGINS) {
			return null;
		}
		const seenTitles = new Set<string>();
		const out: Record<string, string>[] = [];
		let totalBytes = 0;
		for (const item of rawPlugins) {
			if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
			const raw = item as Record<string, unknown>;
			const title = raw.title;
			if (
				typeof title !== 'string' || title.length === 0 || title.length > 512 ||
				title.startsWith('$:/temp/') || PROTECTED_PLUGIN_TITLES.has(title) ||
				seenTitles.has(title) || Object.hasOwn(raw, 'draft.of')
			) {
				return null;
			}
			seenTitles.add(title);
			const entries = Object.entries(raw);
			if (entries.length === 0 || entries.length > MAX_PLUGIN_FIELDS) return null;
			const clean: Record<string, string> = {};
			for (const [k, v] of entries) {
				if (UNSAFE_OBJECT_KEYS.has(k) || typeof v !== 'string') return null;
				clean[k] = v;
			}
			const isJsonPlugin = clean.type === 'application/json' &&
				typeof clean['plugin-type'] === 'string' &&
				ALLOWED_USER_PLUGIN_TYPES.has(clean['plugin-type']);
			if (isJsonPlugin) {
				if (typeof clean.text !== 'string') return null;
				try {
					const parsed = JSON.parse(clean.text) as Record<string, unknown>;
					if (
						!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
						!parsed.tiddlers || typeof parsed.tiddlers !== 'object' || Array.isArray(parsed.tiddlers)
					) {
						return null;
					}
				} catch (_e) {
					return null;
				}
			} else {
				const isJsModule = clean.type === 'application/javascript' &&
					title.startsWith('$:/') &&
					(
						(typeof clean['module-type'] === 'string' &&
							clean['module-type'].length > 0 &&
							clean['module-type'] !== 'pwa-watcher') ||
						clean.library === 'yes'
					);
				const isParserRule = title.startsWith('$:/config/WikiParserRules/');
				if (!isJsModule && !isParserRule) return null;
			}
			const serialized = JSON.stringify(clean);
			const itemBytes = utfenc.encode(serialized).byteLength;
			if (itemBytes > MAX_SINGLE_PLUGIN_BYTES) return null;
			totalBytes += itemBytes;
			if (totalBytes > MAX_TOTAL_PLUGINS_BYTES) return null;

			// Deduplicate unmodified bundled tiddlers so they continue receiving default_app updates
			const baseSerialized = this.#defaultAppTemplate?.baseMap.get(title);
			if (baseSerialized !== undefined) {
				try {
					const baseParsed = JSON.parse(baseSerialized) as Record<string, unknown>;
					if (
						baseParsed.type === clean.type &&
						baseParsed.text === clean.text &&
						baseParsed.version === clean.version &&
						baseParsed['plugin-type'] === clean['plugin-type']
					) {
						continue;
					}
				} catch (_e) {
					// fall through and include if unparseable
				}
			}
			out.push(clean);
		}
		out.sort((a, b) => a.title.localeCompare(b.title));
		return out;
	}

	@getWiki('EAUTH')
	async handleUploadPlugins(
		data: Record<string, unknown>,
		headers?: Headers,
	) {
		if (!this.allowPluginUpload) {
			return Response.json({ error: 'EFORBIDDEN' }, { headers: this.corsHeaders(), status: 403 });
		}
		const { wiki, token, authcode, browserToken, plugins } = data;
		if (typeof token !== 'string' || !Array.isArray(plugins)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const storedAuth = (wiki as Wiki).authcode;
		if (storedAuth) {
			if (typeof authcode !== 'string' || authcode.length === 0 || !constantTimeEqual(authcode, storedAuth)) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
		} else if (this.db.maxMtime(token) > 0 || Boolean((wiki as Wiki).salt)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;

		const validatedPlugins = this.#validateUserPlugins(plugins);
		if (!validatedPlugins) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}

		const canonicalJson = JSON.stringify(validatedPlugins);
		const utf = utfenc.encode(canonicalJson);
		const pluginsSha1 = new Uint8Array(await crypto.subtle.digest('SHA-1', utf));
		const pluginsBr = await this.#compressBrotliAsync(utf);
		const nowMs = Date.now();

		this.db.transaction(() => {
			this.db.setWikiPlugins({
				token,
				plugins_br: pluginsBr,
				plugins_sha1: pluginsSha1,
				count: validatedPlugins.length,
				rawsize: utf.length,
				updated_at: nowMs,
			});
			this.db.dissociateFiles(token);
		});

		const resolved = await this.#resolveWikiAppHtml(token);
		const [_, etag] = resolved ? processEtag(resolved.etag, headers ?? new Headers()) : [null, null];

		if (typeof browserToken === 'string') notifyMonitors(token, browserToken);
		this.sseBroker.notify(token, extractOrigin(headers, browserToken));
		return Response.json(
			{
				urlprefix: token.slice(0, token.length / 2) + '/',
				etag,
				pluginCount: validatedPlugins.length,
			},
			{
				headers: this.corsHeaders(),
				status: 200,
			},
		);
	}
	@getWiki('EAUTH')
	async handleUploadApp(
		{ wiki, token, authcode, browserToken, files }: Record<string, unknown>,
		headers?: Headers,
	) {
		if (!this.allowCustomAppUpload) {
			return Response.json({ error: 'EFORBIDDEN' }, { headers: this.corsHeaders(), status: 403 });
		}
		if (typeof token !== 'string' || typeof files !== 'object' || !files) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const fileEntries = Object.entries(files);
		if (fileEntries.length === 0 || fileEntries.length > 20) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const validatedEntries: Array<[string, { body: string; ctype: string }]> = [];
		let totalBytes = 0;
		for (const [filename, value] of fileEntries) {
			if (
				typeof filename !== 'string' || !Object.hasOwn(ALLOWED_APP_FILENAMES, filename) ||
				typeof value !== 'object' || !value
			) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
			const record = value as Record<string, unknown>;
			if (
				typeof record.body !== 'string' || typeof record.ctype !== 'string' ||
				record.body.length > 25 * 1024 * 1024
			) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
			totalBytes += record.body.length;
			if (totalBytes > 50 * 1024 * 1024) {
				return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
			}
			validatedEntries.push([filename, { body: record.body, ctype: record.ctype }]);
		}
		const storedAuth = (wiki as Wiki).authcode;
		if (storedAuth) {
			if (typeof authcode !== 'string' || authcode.length === 0 || !constantTimeEqual(authcode, storedAuth)) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
		} else if (this.db.maxMtime(token) > 0 || Boolean((wiki as Wiki).salt)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const uploads: Array<{
			filename: string;
			etag: Uint8Array;
			utf: Uint8Array;
			ctype: string;
			compressed: Uint8Array | null;
		}> = await Promise.all(
			validatedEntries.map(async ([filename, { body }]) => {
				const utf = utfenc.encode(body);
				const etag = new Uint8Array(await crypto.subtle.digest('SHA-1', utf));
				const exists = this.db.fileExists(etag);
				const compressed = exists ? null : await this.#compressBrotliAsync(utf);
				return { filename, etag, utf, ctype: ALLOWED_APP_FILENAMES[filename], compressed };
			}),
		);
		for (let attempt = 0; attempt < 2; attempt++) {
			const missingToCompress: typeof uploads = [];
			this.db.transaction(() => {
				for (const item of uploads) {
					if (!this.db.fileExists(item.etag) && !item.compressed) {
						missingToCompress.push(item);
					}
				}
				if (missingToCompress.length > 0) return;
				for (const { filename, etag, utf, ctype, compressed } of uploads) {
					if (compressed && !this.db.fileExists(etag)) {
						this.db.storeFile({
							etag,
							rawsize: utf.length,
							ctype,
							body: compressed,
						});
					}
					this.db.associateFile(token, etag, filename);
				}
			});
			if (missingToCompress.length === 0) break;
			await Promise.all(
				missingToCompress.map(async (item) => {
					item.compressed = await this.#compressBrotliAsync(item.utf);
				}),
			);
		}
		if (typeof browserToken === 'string') notifyMonitors(token, browserToken);
		this.sseBroker.notify(token, extractOrigin(headers, browserToken));
		return Response.json({ urlprefix: token.slice(0, token.length / 2) + '/' }, {
			headers: this.corsHeaders(),
			status: 200,
		});
	}

	@getWiki('EAUTH')
	handleMonitorTicket(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, browserToken } = data;
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) ||
			typeof browserToken !== 'string' || browserToken.length === 0 || browserToken.length > 128
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
		const now = Date.now();
		if (this.#monitorTickets.size >= 1000) {
			for (const [k, v] of this.#monitorTickets) {
				if (v.expiresAt <= now) this.#monitorTickets.delete(k);
			}
			if (this.#monitorTickets.size >= 1000) {
				const oldest = this.#monitorTickets.keys().next().value;
				if (oldest !== undefined) this.#monitorTickets.delete(oldest);
			}
		}
		const ticket = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		this.#monitorTickets.set(ticket, { token, browserToken, expiresAt: now + 30_000 });
		return Response.json({ ticket }, { headers: { ...this.corsHeaders(), 'cache-control': 'no-store' }, status: 200 });
	}

	handleMonitor(query: URLSearchParams, pingIntervalMs = 25000, reqSignal?: AbortSignal) {
		const token = query.get('token');
		const halftoken = query.get('halftoken');
		const authcode = query.get('authcode');
		const ticket = query.get('ticket');
		const browserToken = query.get('browserToken');
		if (!browserToken || (!token && !halftoken && !ticket)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		let wikiToken: string;
		if (ticket) {
			const entry = this.#monitorTickets.get(ticket);
			this.#monitorTickets.delete(ticket);
			if (
				!entry || entry.expiresAt <= Date.now() ||
				!constantTimeEqual(entry.browserToken, browserToken) ||
				!this.db.getWiki(entry.token)
			) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
			wikiToken = entry.token;
		} else if (token) {
			const wiki = this.db.getWiki(token);
			if (!wiki) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
			if (wiki.authcode && (!authcode || !constantTimeEqual(authcode, wiki.authcode))) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
			wikiToken = token;
		} else {
			if (
				!halftoken || halftoken.length < 21 || !/^[A-Za-z0-9_-]+$/.test(halftoken) ||
				!authcode
			) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
			const wiki = this.db.getWikiByPrefix(halftoken);
			if (!wiki || !wiki.authcode || !constantTimeEqual(authcode, wiki.authcode)) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
			wikiToken = wiki.token;
		}
		const abortSignal = reqSignal ? AbortSignal.any([this.#shutdownCtrl.signal, reqSignal]) : this.#shutdownCtrl.signal;
		if (abortSignal.aborted) {
			return new Response(null, { headers: this.corsHeaders(), status: 503 });
		}
		let pushChan: BroadcastChannel | undefined;
		let pingTimer: ReturnType<typeof setInterval> | undefined;
		let cleaned = false;
		let onAbort: (() => void) | undefined;
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			if (pingTimer !== undefined) {
				clearInterval(pingTimer);
				pingTimer = undefined;
			}
			if (pushChan) {
				try {
					pushChan.close();
				} catch (_e) {
					// ignore
				}
				pushChan = undefined;
			}
			if (onAbort) {
				abortSignal.removeEventListener('abort', onAbort);
				onAbort = undefined;
			}
		};
		return new Response(
			new ReadableStream({
				start(ctrl) {
					ctrl.enqueue('event: hi\ndata: 1\n\n'); // seems to ensure the 'open' event is fired?
					pushChan = new BroadcastChannel(wikiToken);
					pushChan.onmessage = (evt) => {
						try {
							if (evt.data.exclude !== browserToken) ctrl.enqueue('event: sync\ndata: 1\n\n');
						} catch {
							cleanup();
						}
					};
					if (pingIntervalMs > 0) {
						pingTimer = setInterval(() => {
							try {
								ctrl.enqueue(': keepalive\n\n');
							} catch {
								cleanup();
							}
						}, pingIntervalMs);
					}
					onAbort = () => {
						cleanup();
						try {
							ctrl.close();
						} catch (_e) {
							// ignore
						}
					};
					abortSignal.addEventListener('abort', onAbort, { once: true });
				},
				cancel() {
					cleanup();
				},
			}).pipeThrough(new TextEncoderStream()),
			{
				headers: {
					...this.corsHeaders(),
					'content-type': 'text/event-stream',
					'cache-control': 'no-store',
					'x-accel-buffering': 'no',
				},
			},
		);
	}

	preflightResp(methods: string) {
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

	@route(['GET', 'HEAD', 'OPTIONS'], '/:halftoken/:filename', (g) => g.filename === 'tid.dly')
	async handleAppFile(req: Request, { halftoken, filename }: Record<string, string>) {
		if (!halftoken || halftoken.length < 21 || !/^[A-Za-z0-9_-]+$/.test(halftoken)) {
			return Response.json({ error: 'EEXIST' }, { headers: this.corsHeaders(), status: 404 });
		}
		const wiki = this.db.getWikiByPrefix(halftoken);
		if (!wiki) {
			return Response.json({ error: 'EEXIST' }, { headers: this.corsHeaders(), status: 404 });
		}
		if (req.method === 'OPTIONS') {
			return this.preflightResp('GET, HEAD, OPTIONS');
		}
		if (filename === 'bootstrap.json') {
			return Response.json({
				endpoint: this.basepath + '/tid.dly',
				state: (wiki.salt || wiki.key_envelope) ? 'existing' : 'fresh',
				salt: wiki.salt,
				keyEnvelope: parseStoredKeyEnvelope(wiki.key_envelope),
				keyEnvelopeVersion: wiki.key_envelope_version ?? 0,
			}, { headers: { ...this.corsHeaders(), 'cache-control': 'no-store' } });
		}
		if (filename === 'manifest.webmanifest') {
			const manifestBytes = utfenc.encode(GENERIC_FALLBACK_MANIFEST_JSON);
			const headers = new Headers({
				...this.corsHeaders(),
				'content-type': 'application/manifest+json; charset=utf-8',
				'content-length': manifestBytes.byteLength.toString(),
				'cache-control': 'no-cache',
				'x-content-type-options': 'nosniff',
				'referrer-policy': 'no-referrer',
			});
			return new Response(req.method === 'HEAD' ? null : manifestBytes, { headers });
		}
		let file = this.db.getExactWikiFile(wiki.token, filename);
		if (!file && filename === 'app.html') {
			const pluginsRow = this.db.getWikiPlugins(wiki.token);
			if (pluginsRow && pluginsRow.count > 0) {
				file = (await this.#composeAppHtml(pluginsRow)) ?? undefined;
			}
		}
		if (!file) {
			const defaultFile = this.defaultAppFiles.get(filename);
			if (defaultFile) {
				file = {
					etag: decodeBase64Url(defaultFile.etag),
					rawsize: defaultFile.rawsize,
					ctype: defaultFile.ctype,
					body: defaultFile.body,
				};
			} else {
				return Response.json({ error: 'EEXIST' }, { headers: this.corsHeaders(), status: 404 });
			}
		}
		const [supportsBrotli, etagstr] = processEtag(file.etag, req.headers);
		// if we decompress and Deno recompresses to something else (gzip) it'll mark the ETag as a weak validator
		const headers = new Headers({
			...this.corsHeaders(),
			'content-type': file.ctype,
			'vary': this.corsOrigin !== '*' ? 'Accept-Encoding, Origin' : 'Accept-Encoding',
			'cache-control': 'no-cache',
			'etag': etagstr,
			'x-content-type-options': 'nosniff',
			'referrer-policy': 'no-referrer',
			'x-frame-options': 'SAMEORIGIN',
			'cross-origin-opener-policy': 'same-origin',
		});
		if (stripWeak(req.headers.get('if-none-match')) === etagstr) {
			return new Response(null, { status: 304, headers });
		}
		let body: Uint8Array | null = null;
		if (supportsBrotli) {
			headers.set('content-encoding', 'br');
			headers.set('content-length', file.body.length.toString());
			if (req.method !== 'HEAD') {
				body = file.body;
			}
		} else {
			headers.set('content-length', file.rawsize.toString());
			if (req.method !== 'HEAD') {
				body = await this.#decompressBrotliAsync(file.body);
			}
		}
		return new Response(body as unknown as BodyInit, { headers });
	}

	@getWiki('EAUTH')
	handleDeviceRegister(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, encMetaIv, encMetaCt, pushEndpoint } = data;
		// Zero-knowledge invariant: never accept plaintext device names or labels on the server
		if (data.name !== undefined || data.label !== undefined) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const { deviceId, deviceSecret } = this.#extractDeviceCredentials(data, headers);
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) ||
			!deviceId || !DEVICE_ID_RE.test(deviceId) ||
			!deviceSecret || deviceSecret.length < DEVICE_SECRET_MIN_LEN || deviceSecret.length > DEVICE_SECRET_MAX_LEN
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if (
			pushEndpoint !== undefined && pushEndpoint !== null &&
			(typeof pushEndpoint !== 'string' || pushEndpoint.length === 0 || pushEndpoint.length > 2048 ||
				(!pushEndpoint.startsWith('https://') && !pushEndpoint.startsWith('http://')))
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const meta = parseDeviceEncryptedMeta(encMetaIv, encMetaCt, false);
		if (!meta.ok) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}

		const nowMs = Date.now();
		const secretHash = hashDeviceSecret(deviceSecret);
		let authFailed = false;
		let upsertRes: { ok: boolean; reason?: 'limit' | 'revoked' } = { ok: true };

		this.db.transaction(() => {
			const freshWiki = this.db.getWiki(token);
			if (!freshWiki || (freshWiki.authcode && !constantTimeEqual(authcode, freshWiki.authcode))) {
				authFailed = true;
				return;
			}
			if (!freshWiki.authcode) {
				this.db.bindWikiAuthcodeIfUnset(token, authcode);
			}
			upsertRes = this.db.upsertWikiDevice({
				token,
				device_id: deviceId,
				device_secret_hash: secretHash,
				enc_meta_iv: meta.iv,
				enc_meta_ct: meta.ct,
				push_endpoint: pushEndpoint === undefined ? undefined : (pushEndpoint as string | null),
				created_at: nowMs,
				last_seen_at: nowMs,
			});
		});

		if (authFailed) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		if (!upsertRes.ok) {
			if (upsertRes.reason === 'revoked') {
				return Response.json({ error: 'EDEVICEREVOKED' }, { headers: this.corsHeaders(), status: 403 });
			}
			return Response.json({ error: 'ELIMIT' }, { headers: this.corsHeaders(), status: 400 });
		}
		return Response.json(
			{ ok: true, deviceId, requireDeviceAuth: true },
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@getWiki('EAUTH')
	handleDeviceList(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode } = data;
		if (typeof token !== 'string' || !isValidAuthcode(authcode)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;

		const onlineIds = this.sseBroker.onlineDeviceIds(token);
		const devices = this.db.listWikiDevices(token).map((row) => ({
			deviceId: row.device_id,
			encMetaIv: row.enc_meta_iv ? encodeBase64(row.enc_meta_iv) : null,
			encMetaCt: row.enc_meta_ct ? encodeBase64(row.enc_meta_ct) : null,
			hasPush: Boolean(row.push_endpoint),
			createdAt: row.created_at,
			lastSeenAt: row.last_seen_at,
			revokedAt: row.revoked_at ?? null,
			isOnline: row.revoked_at == null && onlineIds.has(row.device_id),
		}));
		return Response.json(
			{
				ok: true,
				requireDeviceAuth: true,
				devices,
			},
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@getWiki('EAUTH')
	handleDeviceRename(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, targetDeviceId, encMetaIv, encMetaCt } = data;
		// Zero-knowledge invariant: never accept plaintext device names or labels on the server
		if (data.name !== undefined || data.label !== undefined) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if (typeof token !== 'string' || !isValidAuthcode(authcode)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;

		const resolvedTargetId = typeof targetDeviceId === 'string' && targetDeviceId.trim()
			? targetDeviceId.trim()
			: devCheck.deviceId;
		if (!resolvedTargetId || !DEVICE_ID_RE.test(resolvedTargetId)) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const meta = parseDeviceEncryptedMeta(encMetaIv, encMetaCt, true);
		if (!meta.ok) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		const updated = this.db.renameWikiDevice(token, resolvedTargetId, meta.iv, meta.ct);
		if (!updated) {
			return Response.json({ error: 'EEXIST' }, { headers: this.corsHeaders(), status: 404 });
		}
		return Response.json({ ok: true, deviceId: resolvedTargetId }, { headers: this.corsHeaders(), status: 200 });
	}

	@getWiki('EAUTH')
	handleDeviceRevoke(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, targetDeviceId } = data;
		if (
			typeof token !== 'string' || !isValidAuthcode(authcode) ||
			typeof targetDeviceId !== 'string' || !DEVICE_ID_RE.test(targetDeviceId)
		) {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;

		const res = this.db.revokeWikiDevice(token, targetDeviceId, Date.now());
		if (!res.revoked) {
			return Response.json({ error: 'EEXIST' }, { headers: this.corsHeaders(), status: 404 });
		}
		const disconnectedSse = this.sseBroker.disconnectClient(token, targetDeviceId);
		return Response.json(
			{
				ok: true,
				deviceId: targetDeviceId,
				pushDeleted: Boolean(res.pushEndpoint),
				disconnectedSse,
			},
			{ headers: this.corsHeaders(), status: 200 },
		);
	}

	@getWiki('EAUTH')
	handleShareRpc(data: Record<string, unknown>, headers?: Headers) {
		const { wiki, token, authcode, op } = data;
		if (typeof token !== 'string' || !isValidAuthcode(authcode) || typeof op !== 'string') {
			return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
		}
		if ((wiki as Wiki).authcode && !constantTimeEqual(authcode, (wiki as Wiki).authcode!)) {
			return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
		}
		const devCheck = this.#checkDeviceAuth(wiki as Wiki, data, headers);
		if (!devCheck.ok) return devCheck.response;
		const resp = this.shareRoutes.handleRpc(op, token, data);
		return resp ?? Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
	}

	@route(['GET', 'POST', 'OPTIONS'], '{/:halftoken}?/tid.dly')
	async handleApiEndpoint(req: Request, _groups?: Record<string, string | undefined>, info?: Deno.ServeHandlerInfo) {
		if (req.method === 'OPTIONS') {
			return this.preflightResp('POST, GET, OPTIONS');
		}
		if (req.method === 'POST') {
			let rawData: unknown;
			try {
				rawData = await readJsonBounded(req, this.maxBodyBytes);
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
			if (ADMIN_OPS.has(data.op)) {
				const clientIp = this.#getClientIp(req, info);
				const blocked = this.#checkAdminRateLimit(clientIp);
				if (blocked) return blocked;
				let resp: Response;
				if (data.op === 'list') resp = await this.handleList(data);
				else if (data.op === 'create') resp = await this.handleCreate(data);
				else if (data.op === 'delete') resp = await this.handleDelete(data);
				else if (data.op === 'reauth') resp = await this.handleReauth(data);
				else if (data.op === 'resetapp') resp = await this.handleResetApp(data);
				else resp = await this.handleResetAllApps(data);
				if (resp.status === 401) {
					this.#recordAdminAttempt(clientIp, true);
				} else if (resp.status !== 400 && resp.status !== 429) {
					this.#recordAdminAttempt(clientIp, false);
				}
				return resp;
			}
			if (data.op === 'sync') return this.handleSync(data, req.headers);
			if (data.op === 'verify_auth') return this.handleVerifyAuth(data, req.headers);
			if (data.op === 'get_key_envelope') return this.handleGetKeyEnvelope(data, req.headers);
			if (data.op === 'update_key_envelope') return this.handleUpdateKeyEnvelope(data, req.headers);
			if (data.op === 'monitor_ticket') return this.handleMonitorTicket(data, req.headers);
			if (data.op === 'uploadapp') return await this.handleUploadApp(data, req.headers);
			if (data.op === 'uploadplugins') return await this.handleUploadPlugins(data, req.headers);
			if (data.op === 'push_info') return await this.handlePushInfo(data, req.headers);
			if (data.op === 'push_subscribe') return await this.handlePushSubscribe(data, req.headers);
			if (data.op === 'push_unsubscribe') return this.handlePushUnsubscribe(data, req.headers);
			if (data.op === 'push_test') return await this.handlePushTest(data, req.headers);
			if (data.op === 'sync_schedules') return this.handleSyncSchedules(data, req.headers);
			if (data.op === 'sync_watchers') return await this.handleSyncWatchers(data, req.headers);
			if (data.op === 'list_watchers') return this.handleListWatchers(data, req.headers);
			if (data.op === 'run_watcher') return await this.handleRunWatcher(data, req.headers);
			if (data.op === 'device_register') return this.handleDeviceRegister(data, req.headers);
			if (data.op === 'device_list') return this.handleDeviceList(data, req.headers);
			if (data.op === 'device_rename') return this.handleDeviceRename(data, req.headers);
			if (data.op === 'device_revoke') return this.handleDeviceRevoke(data, req.headers);
			if (data.op === 'share_create' || data.op === 'share_list' || data.op === 'share_revoke') {
				return this.handleShareRpc(data, req.headers);
			}
		}
		if (req.method === 'GET') {
			const query = new URL(req.url).searchParams;
			if (query.get('op') === 'monitor') return this.handleMonitor(query, 25000, req.signal);
		}
		return Response.json({ error: 'EPROTO' }, { headers: this.corsHeaders(), status: 400 });
	}

	@route(['GET', 'OPTIONS'], '/api/events')
	handleEvents(req: Request) {
		if (req.method === 'OPTIONS') {
			return this.preflightResp('GET, OPTIONS');
		}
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
			if (!found) {
				return Response.json({ error: 'EAUTH' }, { headers: this.corsHeaders(), status: 401 });
			}
			if (found.authcode && (!authcode || !constantTimeEqual(authcode, found.authcode))) {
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
		const wikiToken = wiki.token;

		const devCheck = this.#checkDeviceAuth(wiki, undefined, req.headers);
		if (!devCheck.ok) return devCheck.response;

		const abortSignal = AbortSignal.any([this.#shutdownCtrl.signal, req.signal]);
		if (abortSignal.aborted) {
			return new Response(null, { headers: this.corsHeaders(), status: 503 });
		}

		const clientId = req.headers.get('x-client-id')?.trim().slice(0, 128) || undefined;
		const sub = this.sseBroker.subscribe(wikiToken, {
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

	@route(['GET', 'HEAD'], '/healthz')
	handleHealthz(req: Request) {
		const ok = this.db.healthCheck();
		const status = ok ? 200 : 503;
		const headers = this.corsHeaders({
			'cache-control': 'no-store',
			'content-type': 'application/json',
		});
		if (req.method === 'HEAD') {
			return new Response(null, { status, headers });
		}
		return Response.json({ ok }, { status, headers });
	}

	@route(['GET', 'HEAD'], '/')
	handleHomePage(req: Request) {
		const html = renderHomePage(this.defaultAppVersion);
		const headers = new Headers({
			'content-type': 'text/html;charset=utf-8',
			'content-length': utfenc.encode(html).length.toString(),
			'cache-control': 'no-cache',
			'x-content-type-options': 'nosniff',
			'x-frame-options': 'SAMEORIGIN',
			'referrer-policy': 'no-referrer',
			'cross-origin-opener-policy': 'same-origin',
			'content-security-policy':
				"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline';",
		});
		return new Response(req.method === 'HEAD' ? null : html, { headers });
	}

	async handle(req: Request, info?: Deno.ServeHandlerInfo): Promise<Response> {
		try {
			let effectiveReq = req;
			if (this.basepath) {
				const url = new URL(req.url);
				if (url.pathname === this.basepath || url.pathname.startsWith(this.basepath + '/')) {
					const strippedPath = url.pathname.slice(this.basepath.length) || '/';
					url.pathname = strippedPath;
					effectiveReq = new Request(url.toString(), req);
				} else {
					return Response.json({ error: 'EEXIST' }, { headers: this.corsHeaders(), status: 404 });
				}
			}
			const shareInfo = info?.remoteAddr && 'hostname' in info.remoteAddr
				? { remoteAddr: { hostname: info.remoteAddr.hostname } }
				: undefined;
			const shareResp = this.shareRoutes.handleHttp(effectiveReq, shareInfo);
			if (shareResp) return shareResp;
			return this.handleHealthz(effectiveReq) ||
				this.handleEvents(effectiveReq) ||
				(await this.handleAppFile(effectiveReq, {/* XXX: decorators 2 don't affect types.. */})) ||
				await this.handleApiEndpoint(effectiveReq, undefined, info) ||
				this.handleHomePage(effectiveReq) ||
				Response.json({}, { headers: this.corsHeaders(), status: 404 });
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
