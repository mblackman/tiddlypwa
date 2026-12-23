export interface ProxyConfig {
	trustProxy: boolean;
	trustProxyHops: number;
}

export type HostSource = 'x-forwarded-host' | 'forwarded' | 'host' | 'url';
export type ProtoSource = 'x-forwarded-proto' | 'forwarded' | 'url';
export type ClientIpSource =
	| 'x-forwarded-for'
	| 'forwarded'
	| 'x-real-ip'
	| 'cf-connecting-ip'
	| 'remote'
	| 'local';
export type PrefixSource = 'x-forwarded-prefix' | 'none';

export interface RequestProxyMeta {
	host: string;
	hostname: string;
	proto: 'http' | 'https';
	origin: string;
	prefix: string;
	clientIp: string;
	hostInvalid: boolean;
	protoInvalid: boolean;
	sources: {
		host: HostSource;
		proto: ProtoSource;
		clientIp: ClientIpSource;
		prefix: PrefixSource;
	};
	rawHeaders: {
		host: string | null;
		xForwardedHost: string | null;
		xForwardedProto: string | null;
		xForwardedFor: string | null;
		xForwardedPrefix: string | null;
		xRealIp: string | null;
		cfConnectingIp: string | null;
		forwarded: string | null;
	};
}

export interface ForwardedElement {
	for?: string;
	proto?: string;
	host?: string;
	by?: string;
}

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const UNSAFE_HOST_CHARS_RE = /[\s@/?#\\]/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MAX_TRUST_PROXY_HOPS = 16;
const MAX_FORWARDED_PREFIX_LEN = 128;

export function clampProxyHops(raw: number | undefined | null): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return 1;
	const n = Math.floor(raw);
	if (n < 1) return 1;
	if (n > MAX_TRUST_PROXY_HOPS) return MAX_TRUST_PROXY_HOPS;
	return n;
}

export function isIpHostname(hostname: string): boolean {
	const h = hostname.trim();
	if (!h) return true;
	if (h.startsWith('[') || h.includes(':')) return true;
	if (IPV4_RE.test(h)) return true;
	return false;
}

function splitUnquoted(input: string, sep: string): string[] {
	const out: string[] = [];
	let cur = '';
	let inQuotes = false;
	let escaped = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (escaped) {
			cur += ch;
			escaped = false;
			continue;
		}
		if (ch === '\\' && inQuotes) {
			cur += ch;
			escaped = true;
			continue;
		}
		if (ch === '"') {
			inQuotes = !inQuotes;
			cur += ch;
			continue;
		}
		if (ch === sep && !inQuotes) {
			out.push(cur);
			cur = '';
			continue;
		}
		cur += ch;
	}
	out.push(cur);
	return out;
}

function unquoteForwardedValue(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		let out = '';
		const inner = trimmed.slice(1, -1);
		for (let i = 0; i < inner.length; i++) {
			if (inner[i] === '\\' && i + 1 < inner.length) {
				i++;
				out += inner[i];
			} else {
				out += inner[i];
			}
		}
		return out.trim();
	}
	return trimmed;
}

function normalizeForwardedFor(raw: string): string | null {
	const v = raw.trim();
	if (!v) return null;
	if (v.toLowerCase() === 'unknown' || v.startsWith('_')) return null;
	if (v.startsWith('[')) {
		const closeIdx = v.indexOf(']');
		if (closeIdx <= 1) return null;
		const ip6 = v.slice(1, closeIdx).trim();
		return ip6 ? ip6.slice(0, 64) : null;
	}
	const firstColon = v.indexOf(':');
	if (firstColon !== -1 && firstColon === v.lastIndexOf(':')) {
		const hostPart = v.slice(0, firstColon);
		const portPart = v.slice(firstColon + 1);
		if (IPV4_RE.test(hostPart) && /^\d{1,5}$/.test(portPart)) {
			return hostPart.slice(0, 64);
		}
	}
	return v.slice(0, 64);
}

/**
 * Parses an RFC 7239 `Forwarded` header into an ordered array of hop elements.
 */
export function parseForwardedHeader(raw: string | null): ForwardedElement[] {
	if (!raw || !raw.trim()) return [];
	const elements: ForwardedElement[] = [];
	for (const part of splitUnquoted(raw, ',')) {
		const trimmedPart = part.trim();
		if (!trimmedPart) continue;
		const el: ForwardedElement = {};
		for (const param of splitUnquoted(trimmedPart, ';')) {
			const eqIdx = param.indexOf('=');
			if (eqIdx <= 0) continue;
			const key = param.slice(0, eqIdx).trim().toLowerCase();
			const val = unquoteForwardedValue(param.slice(eqIdx + 1));
			if (!val) continue;
			if (key === 'for') {
				const ip = normalizeForwardedFor(val);
				if (ip) el.for = ip;
			} else if (key === 'proto') {
				el.proto = val.toLowerCase();
			} else if (key === 'host') {
				el.host = val;
			} else if (key === 'by') {
				el.by = val;
			}
		}
		if (el.for || el.proto || el.host || el.by) {
			elements.push(el);
		}
	}
	return elements;
}

export function splitCsvTokens(raw: string | null): string[] {
	if (!raw) return [];
	return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Selects the trusted hop entry counting `hops` from the right (default 1 = rightmost).
 */
export function pickTrustedEntry(entries: readonly string[], hops = 1): string | null {
	if (entries.length === 0) return null;
	const h = clampProxyHops(hops);
	const idx = Math.max(0, entries.length - h);
	return entries[idx] ?? null;
}

/**
 * Sanitizes an `X-Forwarded-Prefix` header value into a normalized path prefix
 * (`""` for root or invalid values, otherwise `"/segment"` with no trailing slash).
 */
export function sanitizeForwardedPrefix(raw: string | null, hops = 1): string {
	if (!raw) return '';
	const candidate = pickTrustedEntry(splitCsvTokens(raw), hops);
	if (!candidate) return '';
	if (candidate.length > MAX_FORWARDED_PREFIX_LEN) return '';
	// Reject control characters, whitespace, query, fragment, backslash, or path traversal
	if (/[\s?#\\]/.test(candidate)) return '';
	for (let i = 0; i < candidate.length; i++) {
		const code = candidate.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return '';
	}
	if (candidate === '/') return '';
	let p = candidate.startsWith('/') ? candidate : `/${candidate}`;
	while (p.length > 1 && p.endsWith('/')) {
		p = p.slice(0, -1);
	}
	if (p === '/') return '';
	if (p.includes('//')) return '';
	const segments = p.split('/').slice(1);
	for (const seg of segments) {
		if (!seg || seg === '.' || seg === '..') return '';
	}
	return p;
}

export function resolveClientIpFromHeaders(
	headers: Headers | undefined,
	trustProxy: boolean,
	info?: { remoteAddr?: { hostname?: string } },
	trustProxyHops = 1,
): { ip: string; source: ClientIpSource } {
	if (trustProxy && headers) {
		const xff = pickTrustedEntry(splitCsvTokens(headers.get('x-forwarded-for')), trustProxyHops);
		if (xff) {
			return { ip: xff.slice(0, 64), source: 'x-forwarded-for' };
		}
		const forwardedEls = parseForwardedHeader(headers.get('forwarded'));
		const fwdFors = forwardedEls.map((e) => e.for).filter((v): v is string => Boolean(v));
		const fwdIp = pickTrustedEntry(fwdFors, trustProxyHops);
		if (fwdIp) {
			return { ip: fwdIp.slice(0, 64), source: 'forwarded' };
		}
		const xRealIp = headers.get('x-real-ip')?.trim();
		if (xRealIp) {
			return { ip: xRealIp.slice(0, 64), source: 'x-real-ip' };
		}
		const cf = headers.get('cf-connecting-ip')?.trim();
		if (cf) {
			return { ip: cf.slice(0, 64), source: 'cf-connecting-ip' };
		}
	}
	const remoteHost = info?.remoteAddr?.hostname?.trim();
	if (remoteHost) {
		return { ip: remoteHost.slice(0, 64), source: 'remote' };
	}
	return { ip: 'local', source: 'local' };
}

export function resolveRequestMeta(
	req: Request,
	config: ProxyConfig,
	info?: { remoteAddr?: { hostname?: string } },
): RequestProxyMeta {
	const trustProxy = Boolean(config.trustProxy);
	const hops = clampProxyHops(config.trustProxyHops);

	const rawHeaders = {
		host: req.headers.get('host'),
		xForwardedHost: req.headers.get('x-forwarded-host'),
		xForwardedProto: req.headers.get('x-forwarded-proto'),
		xForwardedFor: req.headers.get('x-forwarded-for'),
		xForwardedPrefix: req.headers.get('x-forwarded-prefix'),
		xRealIp: req.headers.get('x-real-ip'),
		cfConnectingIp: req.headers.get('cf-connecting-ip'),
		forwarded: req.headers.get('forwarded'),
	};

	let url: URL | null = null;
	try {
		url = new URL(req.url);
	} catch (_e) {
		url = null;
	}

	const forwardedEls = trustProxy ? parseForwardedHeader(rawHeaders.forwarded) : [];

	// Resolve protocol
	let rawProto = url ? url.protocol.replace(/:$/, '').toLowerCase() : 'http';
	let protoSource: ProtoSource = 'url';
	if (trustProxy) {
		const xfProto = pickTrustedEntry(splitCsvTokens(rawHeaders.xForwardedProto), hops)?.toLowerCase();
		if (xfProto) {
			rawProto = xfProto;
			protoSource = 'x-forwarded-proto';
		} else {
			const fwdProtos = forwardedEls.map((e) => e.proto).filter((v): v is string => Boolean(v));
			const fwdProto = pickTrustedEntry(fwdProtos, hops);
			if (fwdProto) {
				rawProto = fwdProto;
				protoSource = 'forwarded';
			}
		}
	}
	const protoInvalid = rawProto !== 'http' && rawProto !== 'https';
	const proto: 'http' | 'https' = rawProto === 'https' ? 'https' : 'http';

	// Resolve host (prefer X-Forwarded-Host -> Forwarded host= -> Host -> URL host)
	let rawHost = '';
	let hostSource: HostSource = 'url';
	if (trustProxy) {
		const xfHost = pickTrustedEntry(splitCsvTokens(rawHeaders.xForwardedHost), hops);
		if (xfHost) {
			rawHost = xfHost;
			hostSource = 'x-forwarded-host';
		} else {
			const fwdHosts = forwardedEls.map((e) => e.host).filter((v): v is string => Boolean(v));
			const fwdHost = pickTrustedEntry(fwdHosts, hops);
			if (fwdHost) {
				rawHost = fwdHost;
				hostSource = 'forwarded';
			}
		}
	}
	if (!rawHost) {
		const hostHeader = rawHeaders.host?.trim();
		if (hostHeader) {
			rawHost = hostHeader;
			hostSource = 'host';
		} else if (url?.host) {
			rawHost = url.host;
			hostSource = 'url';
		}
	}

	let hostInvalid = false;
	let host = '';
	let hostname = '';
	let origin = '';

	if (!rawHost || UNSAFE_HOST_CHARS_RE.test(rawHost)) {
		hostInvalid = true;
	} else {
		try {
			const effectiveUrl = new URL(`${proto}://${rawHost}`);
			if (
				effectiveUrl.username !== '' ||
				effectiveUrl.password !== '' ||
				effectiveUrl.pathname !== '/' ||
				effectiveUrl.search !== '' ||
				effectiveUrl.hash !== ''
			) {
				hostInvalid = true;
			} else {
				host = effectiveUrl.host.toLowerCase();
				hostname = effectiveUrl.hostname.toLowerCase();
				origin = effectiveUrl.origin;
			}
		} catch (_e) {
			hostInvalid = true;
		}
	}

	// Resolve prefix
	const prefix = trustProxy ? sanitizeForwardedPrefix(rawHeaders.xForwardedPrefix, hops) : '';
	const prefixSource: PrefixSource = prefix ? 'x-forwarded-prefix' : 'none';

	// Resolve client IP
	const { ip: clientIp, source: clientIpSource } = resolveClientIpFromHeaders(
		req.headers,
		trustProxy,
		info,
		hops,
	);

	return {
		host,
		hostname,
		proto,
		origin,
		prefix,
		clientIp,
		hostInvalid,
		protoInvalid,
		sources: {
			host: hostSource,
			proto: protoSource,
			clientIp: clientIpSource,
			prefix: prefixSource,
		},
		rawHeaders,
	};
}

function normalizeHostInput(raw: unknown, allowBareLocalhost: boolean): string | null {
	if (typeof raw !== 'string') return null;
	let candidate = raw.trim();
	if (!candidate || candidate.length > 260) return null;
	if (candidate.includes('*')) return null;

	// Strip optional http:// or https:// prefix and single trailing slash
	let scheme = 'https://';
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
		if (/^https:\/\//i.test(candidate)) {
			scheme = 'https://';
			candidate = candidate.slice(8);
		} else if (/^http:\/\//i.test(candidate)) {
			scheme = 'http://';
			candidate = candidate.slice(7);
		} else {
			return null;
		}
	}
	if (candidate.endsWith('/')) {
		candidate = candidate.slice(0, -1);
	}
	if (!candidate || UNSAFE_HOST_CHARS_RE.test(candidate)) return null;

	let parsed: URL;
	try {
		parsed = new URL(`${scheme}${candidate}`);
	} catch (_e) {
		return null;
	}
	if (
		parsed.username !== '' ||
		parsed.password !== '' ||
		parsed.pathname !== '/' ||
		parsed.search !== '' ||
		parsed.hash !== ''
	) {
		return null;
	}
	if (parsed.port === '0') return null;

	const hostname = parsed.hostname.toLowerCase();
	if (!hostname || hostname.length > 253 || isIpHostname(hostname)) return null;
	if (hostname.endsWith('.')) return null;

	const labels = hostname.split('.');
	if (labels.length < 2) {
		if (!allowBareLocalhost || hostname !== 'localhost') {
			return null;
		}
	}
	for (const label of labels) {
		if (label.length < 1 || label.length > 63 || !DNS_LABEL_RE.test(label)) {
			return null;
		}
	}

	if (parsed.port === '80' || parsed.port === '443') {
		return hostname;
	}
	return parsed.host.toLowerCase();
}

/**
 * Validates and canonicalizes a notebook custom domain (e.g. `notes.example.com`,
 * `notes.lan`, `notes.localhost`, `notes.localhost:8000`).
 * Rejects bare single-label hosts, IP addresses, wildcards, paths, queries, and credentials.
 */
export function normalizeCustomDomain(raw: unknown): string | null {
	return normalizeHostInput(raw, false);
}

/**
 * Validates and canonicalizes `ADMIN_HOST` (same rules as `normalizeCustomDomain`,
 * additionally permitting bare `localhost` or `localhost:<port>`).
 */
export function normalizeAdminHost(raw: unknown): string | null {
	return normalizeHostInput(raw, true);
}

/**
 * Matches an effective request host against a canonical configured host/domain.
 * If the configured host specifies a port, exact `host:port` matching is required;
 * otherwise either `meta.host` or `meta.hostname` matches.
 */
export function hostMatchesConfigured(meta: RequestProxyMeta, configuredHost: string | null | undefined): boolean {
	if (!configuredHost || meta.hostInvalid || !meta.host) return false;
	const target = configuredHost.toLowerCase();
	if (target.includes(':')) {
		return meta.host === target;
	}
	return meta.host === target || meta.hostname === target;
}
