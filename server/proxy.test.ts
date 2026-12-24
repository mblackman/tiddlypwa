import { assertEquals, assertThrows } from '@std/assert';
import {
	clampProxyHops,
	hostMatchesConfigured,
	isIpHostname,
	normalizeAdminHost,
	normalizeCustomDomain,
	parseForwardedHeader,
	pickTrustedEntry,
	resolveClientIpFromHeaders,
	resolveRequestMeta,
	sanitizeForwardedPrefix,
} from './proxy.ts';
import { resolveListenConfig } from './run.ts';

Deno.test('proxy: parseForwardedHeader parses quoted IPv6, IPv4:port, host, proto, and ignores unknown/_obfuscated', () => {
	const raw =
		'for=192.0.2.60:44321;proto=http;host="a.example.com", for="[2001:db8:cafe::17]:4711";proto=HTTPS;host="notes.example.com:8443", for=unknown;proto=https, for=_hidden;host=ignored.example.com';
	const parsed = parseForwardedHeader(raw);
	assertEquals(parsed.length, 4);
	assertEquals(parsed[0], { for: '192.0.2.60', proto: 'http', host: 'a.example.com' });
	assertEquals(parsed[1], { for: '2001:db8:cafe::17', proto: 'https', host: 'notes.example.com:8443' });
	assertEquals(parsed[2], { proto: 'https' });
	assertEquals(parsed[3], { host: 'ignored.example.com' });
});

Deno.test('proxy: pickTrustedEntry and clampProxyHops select Nth entry from right', () => {
	const entries = ['198.51.100.1', '203.0.113.5', '10.0.0.2'];
	assertEquals(pickTrustedEntry(entries, 1), '10.0.0.2');
	assertEquals(pickTrustedEntry(entries, 2), '203.0.113.5');
	assertEquals(pickTrustedEntry(entries, 3), '198.51.100.1');
	assertEquals(pickTrustedEntry(entries, 10), '198.51.100.1');
	assertEquals(pickTrustedEntry([], 1), null);
	assertEquals(clampProxyHops(0), 1);
	assertEquals(clampProxyHops(-5), 1);
	assertEquals(clampProxyHops(99), 16);
	assertEquals(clampProxyHops(2.9), 2);
});

Deno.test('proxy: sanitizeForwardedPrefix normalizes root and valid prefixes and rejects traversal/malformed', () => {
	assertEquals(sanitizeForwardedPrefix(null), '');
	assertEquals(sanitizeForwardedPrefix('/'), '');
	assertEquals(sanitizeForwardedPrefix('///'), '');
	assertEquals(sanitizeForwardedPrefix('/notes'), '/notes');
	assertEquals(sanitizeForwardedPrefix('/notes/'), '/notes');
	assertEquals(sanitizeForwardedPrefix('notes/sub/'), '/notes/sub');
	assertEquals(sanitizeForwardedPrefix('/outer, /inner', 1), '/inner');
	assertEquals(sanitizeForwardedPrefix('/outer, /inner', 2), '/outer');
	assertEquals(sanitizeForwardedPrefix('/../secret'), '');
	assertEquals(sanitizeForwardedPrefix('/a//b'), '');
	assertEquals(sanitizeForwardedPrefix('/a?b=1'), '');
	assertEquals(sanitizeForwardedPrefix('/a#frag'), '');
	assertEquals(sanitizeForwardedPrefix('/a\\b'), '');
	assertEquals(sanitizeForwardedPrefix('/' + 'a'.repeat(130)), '');
});

Deno.test('proxy: resolveRequestMeta honors X-Forwarded-* over Forwarded, respects trustProxy=false, and flags invalid hosts', () => {
	const reqWithBoth = new Request('http://127.0.0.1:8000/tid.dly', {
		headers: {
			host: 'internal.local:8000',
			'x-forwarded-host': 'spoof.example.com, notes.example.com',
			'x-forwarded-proto': 'http, https',
			'x-forwarded-for': '198.51.100.9, 203.0.113.42',
			'x-forwarded-prefix': '/wiki/',
			forwarded: 'for=192.0.2.1;proto=http;host=smuggled.example.com',
		},
	});

	// Untrusted proxy: ignores all forwarded headers
	const untrusted = resolveRequestMeta(reqWithBoth, { trustProxy: false, trustProxyHops: 1 }, {
		remoteAddr: { hostname: '127.0.0.1' },
	});
	assertEquals(untrusted.host, 'internal.local:8000');
	assertEquals(untrusted.proto, 'http');
	assertEquals(untrusted.prefix, '');
	assertEquals(untrusted.clientIp, '127.0.0.1');
	assertEquals(untrusted.sources.host, 'host');
	assertEquals(untrusted.sources.clientIp, 'remote');

	// Untrusted remote peer (10.0.0.1 not in default trustedProxyIps): ignores all forwarded headers
	const untrustedPeer = resolveRequestMeta(reqWithBoth, {
		trustProxy: true,
		trustProxyHops: 1,
		trustForwardedHost: true,
		trustForwardedPrefix: true,
	}, {
		remoteAddr: { hostname: '10.0.0.1' },
	});
	assertEquals(untrustedPeer.host, 'internal.local:8000');
	assertEquals(untrustedPeer.clientIp, '10.0.0.1');
	assertEquals(untrustedPeer.prefix, '');

	// Trusted 1 hop: X-Forwarded-* wins over Forwarded, rightmost entry selected
	const hop1 = resolveRequestMeta(reqWithBoth, {
		trustProxy: true,
		trustProxyHops: 1,
		trustForwardedHost: true,
		trustForwardedPrefix: true,
		trustedProxyIps: ['10.0.0.1'],
	}, {
		remoteAddr: { hostname: '10.0.0.1' },
	});
	assertEquals(hop1.host, 'notes.example.com');
	assertEquals(hop1.hostname, 'notes.example.com');
	assertEquals(hop1.proto, 'https');
	assertEquals(hop1.origin, 'https://notes.example.com');
	assertEquals(hop1.prefix, '/wiki');
	assertEquals(hop1.clientIp, '203.0.113.42');
	assertEquals(hop1.sources.host, 'x-forwarded-host');
	assertEquals(hop1.sources.proto, 'x-forwarded-proto');
	assertEquals(hop1.sources.clientIp, 'x-forwarded-for');
	assertEquals(hop1.sources.prefix, 'x-forwarded-prefix');

	// Trusted 2 hops: selects 2nd from right (chained proxy e.g. Cloudflare -> Nginx)
	const hop2 = resolveRequestMeta(reqWithBoth, {
		trustProxy: true,
		trustProxyHops: 2,
		trustForwardedHost: true,
		trustForwardedPrefix: true,
		trustedProxyIps: ['10.0.0.1'],
	}, {
		remoteAddr: { hostname: '10.0.0.1' },
	});
	assertEquals(hop2.host, 'spoof.example.com');
	assertEquals(hop2.proto, 'http');
	assertEquals(hop2.clientIp, '198.51.100.9');

	// RFC 7239 Forwarded fallback when X-Forwarded-* absent
	const reqFwdOnly = new Request('http://127.0.0.1:8000/', {
		headers: {
			forwarded: 'for=198.51.100.77;proto=https;host="notes.example.com"',
		},
	});
	const fwdMeta = resolveRequestMeta(reqFwdOnly, {
		trustProxy: true,
		trustProxyHops: 1,
		trustForwardedHost: true,
	});
	assertEquals(fwdMeta.host, 'notes.example.com');
	assertEquals(fwdMeta.proto, 'https');
	assertEquals(fwdMeta.clientIp, '198.51.100.77');
	assertEquals(fwdMeta.sources.host, 'forwarded');
	assertEquals(fwdMeta.sources.proto, 'forwarded');
	assertEquals(fwdMeta.sources.clientIp, 'forwarded');

	// Malformed Host must set hostInvalid = true (never silently masked)
	for (const badHost of ['user@evil.example.com', 'evil.example.com/path', 'evil.example.com?q=1', 'bad host']) {
		const badReq = new Request('http://127.0.0.1:8000/', { headers: { host: badHost } });
		const badMeta = resolveRequestMeta(badReq, { trustProxy: false, trustProxyHops: 1 });
		assertEquals(badMeta.hostInvalid, true, `expected hostInvalid for ${badHost}`);
		assertEquals(hostMatchesConfigured(badMeta, 'evil.example.com'), false);
	}
});

Deno.test('proxy: resolveClientIpFromHeaders falls back through XFF -> Forwarded -> X-Real-IP -> CF-Connecting-IP -> remote', () => {
	const cfHeaders = new Headers({ 'cf-connecting-ip': '198.51.100.55' });
	assertEquals(resolveClientIpFromHeaders(cfHeaders, true).ip, '198.51.100.55');
	assertEquals(resolveClientIpFromHeaders(cfHeaders, true).source, 'cf-connecting-ip');

	const realIpHeaders = new Headers({ 'x-real-ip': '203.0.113.8', 'cf-connecting-ip': '198.51.100.55' });
	assertEquals(resolveClientIpFromHeaders(realIpHeaders, true).ip, '203.0.113.8');
	assertEquals(resolveClientIpFromHeaders(realIpHeaders, true).source, 'x-real-ip');

	assertEquals(resolveClientIpFromHeaders(cfHeaders, false, { remoteAddr: { hostname: '10.1.2.3' } }).ip, '10.1.2.3');
});

Deno.test('proxy: normalizeCustomDomain, normalizeAdminHost, and hostMatchesConfigured', () => {
	assertEquals(normalizeCustomDomain('Notes.Example.COM'), 'notes.example.com');
	assertEquals(normalizeCustomDomain('https://notes.example.com/'), 'notes.example.com');
	assertEquals(normalizeCustomDomain('https://notes.example.com:443/'), 'notes.example.com');
	assertEquals(normalizeCustomDomain('notes.example.com:80'), 'notes.example.com');
	assertEquals(normalizeCustomDomain('http://notes.example.com:443'), 'notes.example.com');
	assertEquals(normalizeCustomDomain('notes.localhost:8000'), 'notes.localhost:8000');
	assertEquals(normalizeCustomDomain('notes.lan'), 'notes.lan');
	assertEquals(normalizeCustomDomain('localhost'), null);
	assertEquals(normalizeCustomDomain('127.0.0.1'), null);
	assertEquals(normalizeCustomDomain('[::1]'), null);
	assertEquals(normalizeCustomDomain('*.example.com'), null);
	assertEquals(normalizeCustomDomain('https://notes.example.com/subpath'), null);
	assertEquals(normalizeCustomDomain('ftp://notes.example.com'), null);
	assertEquals(normalizeCustomDomain('user@notes.example.com'), null);

	assertEquals(normalizeAdminHost('localhost'), 'localhost');
	assertEquals(normalizeAdminHost('localhost:8000'), 'localhost:8000');
	assertEquals(normalizeAdminHost('admin.example.com'), 'admin.example.com');
	assertEquals(normalizeAdminHost('127.0.0.1'), null);
	assertEquals(isIpHostname('127.0.0.1'), true);
	assertEquals(isIpHostname('::1'), true);
	assertEquals(isIpHostname('notes.example.com'), false);

	const reqWithPort = resolveRequestMeta(
		new Request('http://notes.localhost:8000/'),
		{ trustProxy: false, trustProxyHops: 1 },
	);
	assertEquals(hostMatchesConfigured(reqWithPort, 'notes.localhost'), false);
	assertEquals(hostMatchesConfigured(reqWithPort, 'notes.localhost:8000'), true);
	assertEquals(hostMatchesConfigured(reqWithPort, 'notes.localhost:9000'), false);
});

Deno.test('run: resolveListenConfig supports CLI flag parity, --no-trustproxy, and ADMIN_HOST validation', () => {
	const env = (map: Record<string, string>) => (k: string) => map[k];

	// Env TRUST_PROXY=true preserved when --trustproxy is omitted
	const fromEnv = resolveListenConfig(
		{},
		env({
			TRUST_PROXY: 'true',
			TRUST_PROXY_HOPS: '2',
			ADMIN_HOST: 'Admin.Example.COM',
			MAX_BODY_BYTES: '1048576',
			MAX_SSE_PER_WIKI: '4',
			MAX_SSE_TOTAL: '32',
			DEFAULT_APP_DIR: '/custom/app',
		}),
	);
	assertEquals(fromEnv.trustProxy, true);
	assertEquals(fromEnv.trustProxyHops, 2);
	assertEquals(fromEnv.adminHost, 'admin.example.com');
	assertEquals(fromEnv.maxBodyBytes, 1048576);
	assertEquals(fromEnv.maxSsePerWiki, 4);
	assertEquals(fromEnv.maxSseTotal, 32);
	assertEquals(fromEnv.defaultAppDir, '/custom/app');

	// --no-trustproxy overrides TRUST_PROXY=true
	const negated = resolveListenConfig({ 'no-trustproxy': true }, env({ TRUST_PROXY: 'true' }));
	assertEquals(negated.trustProxy, false);

	// CLI flags override env vars
	const cliOverride = resolveListenConfig(
		{
			trustproxy: true,
			trustproxyhops: '3',
			adminhost: 'localhost:8000',
			maxbodybytes: 2048,
			maxsseperwiki: 8,
			maxssetotal: 64,
			defaultappdir: 'dist/app',
		},
		env({ TRUST_PROXY: 'false', TRUST_PROXY_HOPS: '1', ADMIN_HOST: 'other.example.com' }),
	);
	assertEquals(cliOverride.trustProxy, true);
	assertEquals(cliOverride.trustProxyHops, 3);
	assertEquals(cliOverride.adminHost, 'localhost:8000');
	assertEquals(cliOverride.maxBodyBytes, 2048);
	assertEquals(cliOverride.maxSsePerWiki, 8);
	assertEquals(cliOverride.maxSseTotal, 64);
	assertEquals(cliOverride.defaultAppDir, 'dist/app');

	// Invalid ADMIN_HOST fails fast (including numeric-coerced values from CLI)
	assertThrows(() => resolveListenConfig({ adminhost: '127.0.0.1' }, env({})), Error, 'Invalid ADMIN_HOST');
	assertThrows(
		() => resolveListenConfig({ adminhost: 1234 as unknown as string }, env({})),
		Error,
		'Invalid ADMIN_HOST',
	);
	assertThrows(
		() => resolveListenConfig({}, env({ ADMIN_HOST: 'https://admin.example.com/path' })),
		Error,
		'Invalid ADMIN_HOST',
	);
});
