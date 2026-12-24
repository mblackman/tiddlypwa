export type ProxyMode = 'standard' | 'cloudflare';

export const DEFAULT_TRUSTED_PROXY_IPS = ['127.0.0.1', '::1'] as const;

export interface ProxyConfig {
	trustProxy: boolean;
	trustProxyHops: number;
	proxyMode?: ProxyMode;
	trustForwardedHost?: boolean;
	trustForwardedPrefix?: boolean;
	trustedProxyIps?: readonly string[];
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
// deno-lint-ignore no-control-regex
const UNSAFE_HOST_CHARS_RE = /[\s@/?#\\,;"'<>`\x00-\x1f\x7f]/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const PREFIX_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const MAX_TRUST_PROXY_HOPS = 16;
const MAX_FORWARDED_PREFIX_LEN = 128;

export function parseProxyMode(raw: unknown): ProxyMode | null {
	if (raw === undefined || raw === null) return 'standard';
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return 'standard';
	if (trimmed === 'standard' || trimmed === 'cloudflare') return trimmed;
	return null;
}

function parseIpv4ToUint32(ip: string): number | null {
	const parts = ip.split('.');
	if (parts.length !== 4) return null;
	let acc = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		if (part.length > 1 && part.startsWith('0')) return null;
		const n = Number(part);
		if (n < 0 || n > 255) return null;
		acc = ((acc << 8) | n) >>> 0;
	}
	return acc;
}

function formatIpv4(n: number): string {
	return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
	let ip = rawIp;
	if (ip.startsWith('[') && ip.endsWith(']')) {
		ip = ip.slice(1, -1);
	}
	if (!ip || !ip.includes(':')) return null;
	if (!/^[0-9a-fA-F:.]+$/.test(ip)) return null;

	const doubleColonIdx = ip.indexOf('::');
	if (doubleColonIdx !== -1 && ip.indexOf('::', doubleColonIdx + 2) !== -1) {
		return null;
	}

	const parseHalf = (segment: string, allowEmbeddedIpv4: boolean): number[] | null => {
		if (!segment) return [];
		const tokens = segment.split(':');
		const groups: number[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i];
			if (!tok) return null;
			if (tok.includes('.')) {
				if (!allowEmbeddedIpv4 || i !== tokens.length - 1) return null;
				const v4 = parseIpv4ToUint32(tok);
				if (v4 === null) return null;
				groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
			} else {
				if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
				groups.push(parseInt(tok, 16));
			}
		}
		return groups;
	};

	let groups: number[];
	if (doubleColonIdx !== -1) {
		const leftStr = ip.slice(0, doubleColonIdx);
		const rightStr = ip.slice(doubleColonIdx + 2);
		const left = parseHalf(leftStr, rightStr === '');
		const right = parseHalf(rightStr, true);
		if (!left || !right) return null;
		const missing = 8 - (left.length + right.length);
		if (missing < 1) return null;
		groups = [...left, ...new Array<number>(missing).fill(0), ...right];
	} else {
		const parsed = parseHalf(ip, true);
		if (!parsed || parsed.length !== 8) return null;
		groups = parsed;
	}

	let acc = 0n;
	for (const g of groups) {
		acc = (acc << 16n) | BigInt(g);
	}
	return acc;
}

function isIpv4MappedIpv6(v6: bigint): boolean {
	return (v6 >> 32n) === 0xffffn;
}

function formatIpv6Canonical(v6: bigint): string {
	const groups: number[] = [];
	for (let i = 7; i >= 0; i--) {
		groups.push(Number((v6 >> BigInt(i * 16)) & 0xffffn));
	}
	let bestStart = -1;
	let bestLen = 0;
	let curStart = -1;
	let curLen = 0;
	for (let i = 0; i < 8; i++) {
		if (groups[i] === 0) {
			if (curStart === -1) curStart = i;
			curLen++;
			if (curLen > bestLen) {
				bestStart = curStart;
				bestLen = curLen;
			}
		} else {
			curStart = -1;
			curLen = 0;
		}
	}
	if (bestLen < 2) {
		return groups.map((g) => g.toString(16)).join(':');
	}
	const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
	const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':');
	return `${left}::${right}`;
}

function formatIpv6Slash64(v6: bigint): string {
	const top4 = [
		Number((v6 >> 112n) & 0xffffn),
		Number((v6 >> 96n) & 0xffffn),
		Number((v6 >> 80n) & 0xffffn),
		Number((v6 >> 64n) & 0xffffn),
	];
	let lastNonZero = -1;
	for (let i = 3; i >= 0; i--) {
		if (top4[i] !== 0) {
			lastNonZero = i;
			break;
		}
	}
	if (lastNonZero === -1) return '::/64';
	return `${top4.slice(0, lastNonZero + 1).map((g) => g.toString(16)).join(':')}::/64`;
}

interface ParsedIp {
	v4?: number;
	v6?: bigint;
}

function parseIpLiteralWithOptionalPort(raw: string): ParsedIp | null {
	const v = raw.trim();
	if (!v || v.length > 64) return null;
	if (v.startsWith('[')) {
		const closeIdx = v.indexOf(']');
		if (closeIdx <= 1) return null;
		const rest = v.slice(closeIdx + 1);
		if (rest) {
			if (!/^:\d{1,5}$/.test(rest)) return null;
			const port = Number(rest.slice(1));
			if (port < 0 || port > 65535) return null;
		}
		const v6 = parseIpv6ToBigInt(v.slice(1, closeIdx));
		if (v6 === null) return null;
		if (isIpv4MappedIpv6(v6)) {
			return { v4: Number(v6 & 0xffffffffn), v6 };
		}
		return { v6 };
	}
	const firstColon = v.indexOf(':');
	if (firstColon !== -1 && firstColon === v.lastIndexOf(':')) {
		const hostPart = v.slice(0, firstColon);
		const portPart = v.slice(firstColon + 1);
		if (!/^\d{1,5}$/.test(portPart)) return null;
		const port = Number(portPart);
		if (port < 0 || port > 65535) return null;
		const v4 = parseIpv4ToUint32(hostPart);
		if (v4 === null) return null;
		return { v4 };
	}
	const v4 = parseIpv4ToUint32(v);
	if (v4 !== null) {
		return { v4 };
	}
	const v6 = parseIpv6ToBigInt(v);
	if (v6 !== null) {
		if (isIpv4MappedIpv6(v6)) {
			return { v4: Number(v6 & 0xffffffffn), v6 };
		}
		return { v6 };
	}
	return null;
}

function parseValidHeaderIp(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const parsed = parseIpLiteralWithOptionalPort(raw);
	if (!parsed) return null;
	if (parsed.v4 !== undefined) return formatIpv4(parsed.v4);
	if (parsed.v6 !== undefined) return formatIpv6Canonical(parsed.v6);
	return null;
}

/**
 * Normalizes a client IP for rate-limiting buckets:
 * validates IPv4/IPv6, strips optional :port or [...]:port, unwraps ::ffff:,
 * normalizes IPv6 to its /64 prefix (e.g. 2001:db8:0:1::/64), and returns '' on garbage.
 */
export function normalizeRateLimitIp(rawIp: string): string {
	if (typeof rawIp !== 'string') return '';
	const parsed = parseIpLiteralWithOptionalPort(rawIp);
	if (!parsed) return '';
	if (parsed.v4 !== undefined) return formatIpv4(parsed.v4);
	if (parsed.v6 !== undefined) return formatIpv6Slash64(parsed.v6);
	return '';
}

type ParsedPeerRule =
	| { kind: 'v4'; net: number; prefix: number; canonical: string }
	| { kind: 'v6'; net: bigint; prefix: number; mappedV4?: number; canonical: string };

function parseTrustedProxyEntry(raw: string): ParsedPeerRule | null {
	const s = raw.trim();
	if (!s || s.length > 64) return null;
	const slashIdx = s.indexOf('/');
	if (slashIdx === -1) {
		if (s.startsWith('[') && s.endsWith(']')) {
			const v6 = parseIpv6ToBigInt(s);
			if (v6 === null) return null;
			return {
				kind: 'v6',
				net: v6,
				prefix: 128,
				mappedV4: isIpv4MappedIpv6(v6) ? Number(v6 & 0xffffffffn) : undefined,
				canonical: formatIpv6Canonical(v6),
			};
		}
		const v4 = parseIpv4ToUint32(s);
		if (v4 !== null) {
			return { kind: 'v4', net: v4, prefix: 32, canonical: formatIpv4(v4) };
		}
		const v6 = parseIpv6ToBigInt(s);
		if (v6 !== null) {
			return {
				kind: 'v6',
				net: v6,
				prefix: 128,
				mappedV4: isIpv4MappedIpv6(v6) ? Number(v6 & 0xffffffffn) : undefined,
				canonical: formatIpv6Canonical(v6),
			};
		}
		return null;
	}
	if (s.indexOf('/', slashIdx + 1) !== -1) return null;
	const ipPart = s.slice(0, slashIdx).trim();
	const prefixPart = s.slice(slashIdx + 1).trim();
	if (!/^\d{1,3}$/.test(prefixPart)) return null;
	if (prefixPart.length > 1 && prefixPart.startsWith('0')) return null;
	const prefix = Number(prefixPart);
	const v4 = parseIpv4ToUint32(ipPart);
	if (v4 !== null) {
		if (prefix < 0 || prefix > 32) return null;
		return { kind: 'v4', net: v4, prefix, canonical: `${formatIpv4(v4)}/${prefix}` };
	}
	const v6 = parseIpv6ToBigInt(ipPart);
	if (v6 !== null) {
		if (prefix < 0 || prefix > 128) return null;
		return { kind: 'v6', net: v6, prefix, canonical: `${formatIpv6Canonical(v6)}/${prefix}` };
	}
	return null;
}

export function parseTrustedProxyIps(raw: string | null | undefined): string[] {
	if (raw === null || raw === undefined || !raw.trim()) {
		return [...DEFAULT_TRUSTED_PROXY_IPS];
	}
	const seen = new Set<string>();
	const out: string[] = [];
	for (const token of raw.split(',')) {
		const trimmed = token.trim();
		if (!trimmed) continue;
		const parsed = parseTrustedProxyEntry(trimmed);
		if (!parsed) continue;
		if (!seen.has(parsed.canonical)) {
			seen.add(parsed.canonical);
			out.push(parsed.canonical);
		}
	}
	return out;
}

function ipv4MatchesCidr(ip: number, net: number, prefix: number): boolean {
	if (prefix === 0) return true;
	if (prefix === 32) return ip === net;
	return ((ip ^ net) >>> (32 - prefix)) === 0;
}

function ipv6MatchesCidr(ip: bigint, net: bigint, prefix: number): boolean {
	if (prefix === 0) return true;
	if (prefix === 128) return ip === net;
	return ((ip ^ net) >> BigInt(128 - prefix)) === 0n;
}

export function isTrustedProxyPeer(
	remoteIp: string | null | undefined,
	trustedPeers: readonly string[],
): boolean {
	if (!remoteIp || trustedPeers.length === 0) return false;
	const raw = remoteIp.trim();
	if (!raw) return false;

	let remote: ParsedIp | null = null;
	const r4 = parseIpv4ToUint32(raw);
	if (r4 !== null) {
		remote = { v4: r4 };
	} else {
		const r6 = parseIpv6ToBigInt(raw);
		if (r6 !== null) {
			remote = isIpv4MappedIpv6(r6) ? { v4: Number(r6 & 0xffffffffn), v6: r6 } : { v6: r6 };
		}
	}
	if (!remote) return false;

	for (const peerEntry of trustedPeers) {
		const rule = parseTrustedProxyEntry(peerEntry);
		if (!rule) continue;
		if (rule.kind === 'v4') {
			if (remote.v4 !== undefined && ipv4MatchesCidr(remote.v4, rule.net, rule.prefix)) {
				return true;
			}
		} else {
			if (rule.prefix === 128 && rule.mappedV4 !== undefined && remote.v4 !== undefined) {
				if (remote.v4 === rule.mappedV4) return true;
			}
			if (remote.v6 !== undefined && ipv6MatchesCidr(remote.v6, rule.net, rule.prefix)) {
				return true;
			}
			if (
				remote.v6 === undefined &&
				remote.v4 !== undefined &&
				rule.prefix >= 96 &&
				isIpv4MappedIpv6(rule.net)
			) {
				const mapped = (0xffffn << 32n) | BigInt(remote.v4);
				if (ipv6MatchesCidr(mapped, rule.net, rule.prefix)) {
					return true;
				}
			}
		}
	}
	return false;
}

function isPeerTrustedForProxy(
	trustProxy: boolean,
	info: { remoteAddr?: { hostname?: string } } | undefined,
	trustedProxyIps?: readonly string[],
): boolean {
	if (!trustProxy) return false;
	const trustedPeers = trustedProxyIps ?? DEFAULT_TRUSTED_PROXY_IPS;
	const remoteHost = info?.remoteAddr?.hostname?.trim();
	// Treat undefined info or Unix socket (no hostname) as loopback '127.0.0.1'
	// so in-process tests and Unix socket proxies work unless trustedProxyIps excludes loopback.
	const effectivePeer = remoteHost || '127.0.0.1';
	return isTrustedProxyPeer(effectivePeer, trustedPeers);
}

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
	// Reject control characters, whitespace, query, fragment, backslash, percent, quotes, semicolons
	if (/[\s?#\\%"';]/.test(candidate)) return '';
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
		if (!seg || seg === '.' || seg === '..' || !PREFIX_SEGMENT_RE.test(seg)) return '';
	}
	return p;
}

export function resolveClientIpFromHeaders(
	headers: Headers | undefined,
	trustProxy: boolean,
	info?: { remoteAddr?: { hostname?: string } },
	trustProxyHops = 1,
	options?: { proxyMode?: ProxyMode; trustedProxyIps?: readonly string[] },
): { ip: string; source: ClientIpSource } {
	const peerTrusted = isPeerTrustedForProxy(trustProxy, info, options?.trustedProxyIps);
	const proxyMode: ProxyMode = options?.proxyMode ?? 'standard';

	if (peerTrusted && headers) {
		if (proxyMode === 'cloudflare') {
			const cf = parseValidHeaderIp(headers.get('cf-connecting-ip'));
			if (cf) {
				return { ip: cf, source: 'cf-connecting-ip' };
			}
		} else {
			const xffRaw = pickTrustedEntry(splitCsvTokens(headers.get('x-forwarded-for')), trustProxyHops);
			const xff = parseValidHeaderIp(xffRaw);
			if (xff) {
				return { ip: xff, source: 'x-forwarded-for' };
			}
			const forwardedEls = parseForwardedHeader(headers.get('forwarded'));
			const fwdFors = forwardedEls.map((e) => e.for).filter((v): v is string => Boolean(v));
			const fwdIp = parseValidHeaderIp(pickTrustedEntry(fwdFors, trustProxyHops));
			if (fwdIp) {
				return { ip: fwdIp, source: 'forwarded' };
			}
			const xRealIp = parseValidHeaderIp(headers.get('x-real-ip'));
			if (xRealIp) {
				return { ip: xRealIp, source: 'x-real-ip' };
			}
			const cf = parseValidHeaderIp(headers.get('cf-connecting-ip'));
			if (cf) {
				return { ip: cf, source: 'cf-connecting-ip' };
			}
		}
	}
	const remoteHost = info?.remoteAddr?.hostname?.trim();
	if (remoteHost) {
		return { ip: remoteHost.slice(0, 64), source: 'remote' };
	}
	return { ip: 'local', source: 'local' };
}

function isValidResolvedHostname(hostname: string): boolean {
	if (!hostname || hostname.length > 253 || hostname.endsWith('.')) return false;
	if (hostname.startsWith('[')) {
		return parseIpv6ToBigInt(hostname) !== null;
	}
	if (hostname.includes(':')) return false;
	if (IPV4_RE.test(hostname)) {
		return parseIpv4ToUint32(hostname) !== null;
	}
	const labels = hostname.split('.');
	for (const label of labels) {
		if (label.length < 1 || label.length > 63 || !DNS_LABEL_RE.test(label)) {
			return false;
		}
	}
	return true;
}

export function resolveRequestMeta(
	req: Request,
	config: ProxyConfig,
	info?: { remoteAddr?: { hostname?: string } },
): RequestProxyMeta {
	const trustProxy = Boolean(config.trustProxy);
	const proxyMode: ProxyMode = config.proxyMode ?? 'standard';
	const trustForwardedHost = Boolean(config.trustForwardedHost);
	const trustForwardedPrefix = Boolean(config.trustForwardedPrefix);
	const trustedProxyIps = config.trustedProxyIps ?? DEFAULT_TRUSTED_PROXY_IPS;
	const peerTrusted = isPeerTrustedForProxy(trustProxy, info, trustedProxyIps);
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

	const forwardedEls = peerTrusted && proxyMode === 'standard' ? parseForwardedHeader(rawHeaders.forwarded) : [];

	// Resolve protocol
	let rawProto = url ? url.protocol.replace(/:$/, '').toLowerCase() : 'http';
	let protoSource: ProtoSource = 'url';
	if (peerTrusted) {
		const xfProto = pickTrustedEntry(splitCsvTokens(rawHeaders.xForwardedProto), hops)?.toLowerCase();
		if (xfProto) {
			rawProto = xfProto;
			protoSource = 'x-forwarded-proto';
		} else if (proxyMode === 'standard') {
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

	// Resolve host:
	// - cloudflare mode: unconditionally ignore X-Forwarded-Host and Forwarded
	// - standard mode: honor X-Forwarded-Host / Forwarded host= only when trustForwardedHost === true
	let rawHost = '';
	let hostSource: HostSource = 'url';
	if (peerTrusted && proxyMode === 'standard' && trustForwardedHost) {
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

	if (!rawHost || rawHost.length > 260 || UNSAFE_HOST_CHARS_RE.test(rawHost)) {
		hostInvalid = true;
	} else {
		try {
			const effectiveUrl = new URL(`${proto}://${rawHost}`);
			const parsedHostname = effectiveUrl.hostname.toLowerCase();
			if (
				effectiveUrl.username !== '' ||
				effectiveUrl.password !== '' ||
				effectiveUrl.pathname !== '/' ||
				effectiveUrl.search !== '' ||
				effectiveUrl.hash !== '' ||
				effectiveUrl.port === '0' ||
				!isValidResolvedHostname(parsedHostname)
			) {
				hostInvalid = true;
			} else {
				host = effectiveUrl.host.toLowerCase();
				hostname = parsedHostname;
				origin = effectiveUrl.origin;
			}
		} catch (_e) {
			hostInvalid = true;
		}
	}

	// Resolve prefix (only in standard mode when peer is trusted and trustForwardedPrefix === true)
	const prefix = peerTrusted && proxyMode === 'standard' && trustForwardedPrefix
		? sanitizeForwardedPrefix(rawHeaders.xForwardedPrefix, hops)
		: '';
	const prefixSource: PrefixSource = prefix ? 'x-forwarded-prefix' : 'none';

	// Resolve client IP
	const { ip: clientIp, source: clientIpSource } = resolveClientIpFromHeaders(
		req.headers,
		trustProxy,
		info,
		hops,
		{ proxyMode, trustedProxyIps },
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
 * Always requires exact `meta.host === target` matching: default ports (80/443)
 * are already stripped by `URL`, while non-default ports must match explicitly.
 */
export function hostMatchesConfigured(meta: RequestProxyMeta, configuredHost: string | null | undefined): boolean {
	if (!configuredHost || meta.hostInvalid || !meta.host) return false;
	const target = configuredHost.toLowerCase();
	return meta.host === target;
}
