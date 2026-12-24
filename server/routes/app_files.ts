import { brotliDecompress } from 'node:zlib';
import { decodeBase64Url } from '@std/encoding/base64url';
import type { Wiki } from '../data.d.ts';
import { DEVICE_PROOF_MAX_SKEW_SEC, parseDeviceProofHeader, verifyDeviceProof } from '../device_proof.ts';
import { buildAdminPageCsp, renderHomePage } from '../pages.ts';
import { isExactHalftokenForWiki } from '../sqlite.ts';
import {
	type DefaultAppFile,
	parseStoredKeyEnvelope,
	processEtag,
	type ServerContext,
	stripWeak,
	utfenc,
} from './context.ts';

const MAX_DECOMPRESS_BYTES = 50 * 1024 * 1024;
const HALFTOKEN_RE = /^[A-Za-z0-9_-]{21,32}$/;
export const ALLOWED_APP_FILES = new Set(['app.html', 'sw.js', 'bootstrap.json', 'manifest.webmanifest']);
const SW_JS_CSP = "default-src 'self'; script-src 'self'; connect-src 'self' blob: data:; object-src 'none';";

function buildAppHtmlCsp(isHttps: boolean): string {
	const directives = [
		"default-src 'self' data: blob:",
		"script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
		"style-src 'self' 'unsafe-inline' data: blob:",
		"img-src 'self' data: blob:",
		"font-src 'self' data: blob:",
		"media-src 'self' data: blob:",
		"connect-src 'self' data: blob:",
		"worker-src 'self' blob:",
		"frame-src 'self' blob: data:",
		"object-src 'none'",
		"base-uri 'self'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	];
	if (isHttps) {
		directives.push('upgrade-insecure-requests');
	}
	return directives.join('; ') + ';';
}

const DEFAULT_MANIFEST_ICON_DATA_URI = 'data:image/svg+xml;charset=utf-8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
			'<rect width="64" height="64" rx="14" fill="#2a5a9e"/>' +
			'<path d="M18 22h28M32 22v24" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round"/>' +
			'</svg>',
	);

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
						name: 'files',
						accept: ['image/*', 'audio/*', 'application/pdf', 'text/plain', '.md', '.txt'],
					},
				],
			},
		},
		file_handlers: [
			{
				action: './app.html',
				accept: {
					'image/png': ['.png'],
					'image/jpeg': ['.jpg', '.jpeg'],
					'image/webp': ['.webp'],
					'application/pdf': ['.pdf'],
					'text/markdown': ['.md'],
					'text/plain': ['.txt'],
				},
			},
		],
	};
}

const GENERIC_FALLBACK_MANIFEST_JSON = JSON.stringify(getGenericFallbackManifest());

export function decompressBrotliAsync(compressed: Uint8Array): Promise<Uint8Array> {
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

const rawBodyDecompressInflight = new WeakMap<DefaultAppFile, Promise<Uint8Array>>();

async function getUncompressedDefaultFile(defaultFile: DefaultAppFile): Promise<Uint8Array> {
	if (defaultFile.rawBody) return defaultFile.rawBody;
	let pending = rawBodyDecompressInflight.get(defaultFile);
	if (!pending) {
		pending = decompressBrotliAsync(defaultFile.body).then((raw) => {
			defaultFile.rawBody = raw;
			return raw;
		}).finally(() => {
			rawBodyDecompressInflight.delete(defaultFile);
		});
		rawBodyDecompressInflight.set(defaultFile, pending);
	}
	return await pending;
}

export function handleAppScopeRedirectForWiki(
	ctx: ServerContext,
	req: Request,
	_wiki: Wiki,
	options?: { useEffectiveBasepath?: boolean },
): Response {
	if (req.method === 'OPTIONS') {
		return ctx.preflightResp('GET, HEAD, OPTIONS');
	}
	const search = new URL(req.url).search;
	const location = options?.useEffectiveBasepath ? `${ctx.effectiveBasepath}/app.html${search}` : `./app.html${search}`;
	return new Response(null, {
		status: 302,
		headers: {
			...ctx.corsHeaders(),
			'location': location,
			'cache-control': 'no-cache',
			'referrer-policy': 'no-referrer',
			'x-robots-tag': 'noindex, nofollow',
		},
	});
}

function lookupWikiByHalftoken(ctx: ServerContext, halftoken: string): Wiki | undefined {
	if (!halftoken || !HALFTOKEN_RE.test(halftoken)) {
		return undefined;
	}
	const wiki = typeof ctx.db.getWikiByHalftoken === 'function'
		? ctx.db.getWikiByHalftoken(halftoken)
		: ctx.db.getWikiByPrefix(halftoken);
	if (!wiki || !isExactHalftokenForWiki(halftoken, wiki.token)) {
		return undefined;
	}
	return wiki;
}

export function handleAppScopeRedirect(
	ctx: ServerContext,
	req: Request,
	halftoken: string,
): Response {
	const wiki = lookupWikiByHalftoken(ctx, halftoken);
	if (!wiki) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	return handleAppScopeRedirectForWiki(ctx, req, wiki);
}

export async function handleAppFileForWiki(
	ctx: ServerContext,
	req: Request,
	wiki: Wiki,
	filename: string,
): Promise<Response> {
	if (!ALLOWED_APP_FILES.has(filename)) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	if (req.method === 'OPTIONS') {
		return ctx.preflightResp('GET, HEAD, OPTIONS');
	}
	if (filename === 'bootstrap.json') {
		const allDevices = ctx.db.listWikiDevices(wiki.token);
		const state = (wiki.salt || wiki.key_envelope) ? 'existing' : 'fresh';
		const seedMeta = state === 'fresh' && wiki.reauth_required !== 1
			? ctx.db.getPendingWikiSeedMeta(wiki.token)
			: undefined;
		const halftoken = wiki.token.slice(0, Math.floor(wiki.token.length / 2));
		const nowMs = Date.now();
		let deviceStatus: 'active' | 'revoked' | 'timesync' | undefined;
		let deviceWipeRequested: boolean | undefined;

		if (req.method === 'GET') {
			const proofHeader = req.headers.get('x-tiddlypwa-device-proof')?.trim();
			if (proofHeader) {
				const parsed = parseDeviceProofHeader(proofHeader);
				const expectedPathname = `${ctx.effectiveBasepath}${new URL(req.url).pathname}`;
				if (
					parsed &&
					parsed.claims.htm.toUpperCase() === 'GET' &&
					parsed.claims.htu === expectedPathname &&
					parsed.claims.op === 'bootstrap' &&
					parsed.claims.bhash === ''
				) {
					const nowSec = Math.floor(nowMs / 1000);
					if (Math.abs(nowSec - parsed.claims.iat) > DEVICE_PROOF_MAX_SKEW_SEC) {
						// Check clock skew before DB lookup to avoid a device existence oracle.
						deviceStatus = 'timesync';
					} else {
						const device = ctx.db.getWikiDevice(wiki.token, parsed.claims.dev);
						if (device) {
							const verified = await verifyDeviceProof(
								proofHeader,
								device.public_key,
								{ method: 'GET', pathname: expectedPathname, op: 'bootstrap', bodyHash: '' },
								ctx.jtiReplayCache,
								nowSec,
							);
							if (verified.ok) {
								if (device.revoked_at !== null && device.revoked_at !== undefined) {
									deviceStatus = 'revoked';
									deviceWipeRequested = Boolean(device.wipe_requested);
								} else {
									deviceStatus = 'active';
								}
							}
						}
					}
				}
			}
		}

		return Response.json({
			endpoint: ctx.effectiveBasepath + '/tid.dly',
			halftoken,
			state,
			salt: wiki.salt,
			keyEnvelope: parseStoredKeyEnvelope(wiki.key_envelope),
			keyEnvelopeVersion: wiki.key_envelope_version ?? 0,
			pairingRequired: Boolean(wiki.authcode) || allDevices.length > 0 || wiki.reauth_required === 1,
			hasPendingSeed: Boolean(seedMeta),
			pendingSeedMeta: null,
			...(deviceStatus !== undefined ? { deviceStatus } : {}),
			...(deviceWipeRequested !== undefined ? { deviceWipeRequested } : {}),
		}, {
			headers: {
				...ctx.corsHeaders({ 'x-server-time': String(nowMs) }),
				'cache-control': 'no-store',
				'x-content-type-options': 'nosniff',
				'referrer-policy': 'no-referrer',
				'x-robots-tag': 'noindex, nofollow',
			},
		});
	}
	if (filename === 'manifest.webmanifest') {
		const manifestBytes = utfenc.encode(GENERIC_FALLBACK_MANIFEST_JSON);
		const headers = new Headers({
			...ctx.corsHeaders(),
			'content-type': 'application/manifest+json; charset=utf-8',
			'content-length': manifestBytes.byteLength.toString(),
			'cache-control': 'no-cache',
			'x-content-type-options': 'nosniff',
			'referrer-policy': 'no-referrer',
		});
		return new Response(req.method === 'HEAD' ? null : manifestBytes, { headers });
	}
	const reqUrl = new URL(req.url);
	const isSafeMode = filename === 'app.html' && reqUrl.searchParams.get('safe') === '1';
	const defaultFile = ctx.defaultAppFiles.get(filename);
	if (!defaultFile) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	const file = {
		etag: decodeBase64Url(defaultFile.etag),
		rawsize: defaultFile.rawsize,
		ctype: defaultFile.ctype,
		body: defaultFile.body,
	};
	const [supportsBrotli, etagstr] = processEtag(file.etag, req.headers);
	const headers = new Headers({
		...ctx.corsHeaders(),
		'content-type': file.ctype,
		'vary': ctx.corsUsesOrigin ? 'Accept-Encoding, Origin' : 'Accept-Encoding',
		'cache-control': isSafeMode ? 'no-store' : 'no-cache',
		'etag': etagstr,
		'x-content-type-options': 'nosniff',
		'referrer-policy': 'no-referrer',
		'x-frame-options': 'DENY',
		'cross-origin-opener-policy': 'same-origin',
		...(filename === 'app.html'
			? {
				'x-robots-tag': 'noindex, nofollow',
				'content-security-policy': buildAppHtmlCsp(ctx.requestMeta?.proto === 'https'),
			}
			: filename === 'sw.js'
			? { 'content-security-policy': SW_JS_CSP }
			: {}),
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
			body = await getUncompressedDefaultFile(defaultFile);
		}
	}
	return new Response(body as unknown as BodyInit, { headers });
}

export async function handleAppFile(
	ctx: ServerContext,
	req: Request,
	halftoken: string,
	filename: string,
): Promise<Response> {
	const wiki = lookupWikiByHalftoken(ctx, halftoken);
	if (!wiki) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	return await handleAppFileForWiki(ctx, req, wiki, filename);
}

export function handleHealthz(ctx: ServerContext, req: Request): Response {
	const ok = ctx.db.healthCheck();
	const status = ok ? 200 : 503;
	const headers = ctx.corsHeaders({
		'cache-control': 'no-store',
		'content-type': 'application/json',
	});
	if (req.method === 'HEAD') {
		return new Response(null, { status, headers });
	}
	return Response.json({ ok }, { status, headers });
}

export function handleHomePage(ctx: ServerContext, req: Request): Response {
	const html = renderHomePage(ctx.defaultAppVersion, ctx.effectiveBasepath);
	const headers = new Headers({
		'content-type': 'text/html;charset=utf-8',
		'content-length': utfenc.encode(html).length.toString(),
		'cache-control': 'no-cache',
		'x-content-type-options': 'nosniff',
		'x-frame-options': 'DENY',
		'referrer-policy': 'no-referrer',
		'cross-origin-opener-policy': 'same-origin',
		'content-security-policy': buildAdminPageCsp(),
	});
	return new Response(req.method === 'HEAD' ? null : html, { headers });
}

const ADMIN_ASSET_MAP: Record<string, { key: string; fallbackPath: string; ctype: string }> = {
	'app.js': {
		key: 'admin.js',
		fallbackPath: 'output/admin/admin.js',
		ctype: 'application/javascript; charset=utf-8',
	},
	'app.css': {
		key: 'admin.css',
		fallbackPath: 'output/admin/admin.css',
		ctype: 'text/css; charset=utf-8',
	},
};

export async function handleAdminAsset(
	ctx: ServerContext,
	req: Request,
	assetName: string,
): Promise<Response> {
	const spec = Object.hasOwn(ADMIN_ASSET_MAP, assetName) ? ADMIN_ASSET_MAP[assetName] : undefined;
	if (!spec) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
	const defaultFile = ctx.defaultAppFiles.get(spec.key);
	if (defaultFile) {
		const etagBytes = decodeBase64Url(defaultFile.etag);
		const [supportsBrotli, etagstr] = processEtag(etagBytes, req.headers);
		const headers = new Headers({
			'content-type': defaultFile.ctype,
			'vary': 'Accept-Encoding',
			'cache-control': 'no-cache',
			'etag': etagstr,
			'x-content-type-options': 'nosniff',
			'referrer-policy': 'no-referrer',
		});
		if (stripWeak(req.headers.get('if-none-match')) === etagstr) {
			return new Response(null, { status: 304, headers });
		}
		let body: Uint8Array | null = null;
		if (supportsBrotli) {
			headers.set('content-encoding', 'br');
			headers.set('content-length', defaultFile.body.length.toString());
			if (req.method !== 'HEAD') {
				body = defaultFile.body;
			}
		} else {
			headers.set('content-length', defaultFile.rawsize.toString());
			if (req.method !== 'HEAD') {
				body = await getUncompressedDefaultFile(defaultFile);
			}
		}
		return new Response(body as unknown as BodyInit, { headers });
	}

	// Fallback for direct dev/test runs where loadDefaultApp() was not invoked
	try {
		const raw = await Deno.readFile(spec.fallbackPath);
		const headers = new Headers({
			'content-type': spec.ctype,
			'content-length': raw.byteLength.toString(),
			'cache-control': 'no-cache',
			'x-content-type-options': 'nosniff',
			'referrer-policy': 'no-referrer',
		});
		return new Response(req.method === 'HEAD' ? null : raw, { headers });
	} catch (_e) {
		return Response.json({ error: 'EEXIST' }, { headers: ctx.corsHeaders(), status: 404 });
	}
}
