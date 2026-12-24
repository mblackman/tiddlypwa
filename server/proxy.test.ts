import { assertEquals, assertThrows } from '@std/assert';
import {
	clampProxyHops,
	DEFAULT_TRUSTED_PROXY_IPS,
	hostMatchesConfigured,
	isIpHostname,
	isTrustedProxyPeer,
	normalizeAdminHost,
	normalizeCustomDomain,
	normalizeRateLimitIp,
	parseForwardedHeader,
	parseProxyMode,
	parseTrustedProxyIps,
	pickTrustedEntry,
	resolveClientIpFromHeaders,
	resolveRequestMeta,
	sanitizeForwardedPrefix,
} from './proxy.ts';
import {
	DEFAULT_SCHEDULER_INTERVAL_MS,
	MAX_SCHEDULER_INTERVAL_MS,
	MIN_SCHEDULER_INTERVAL_MS,
	resolveListenConfig,
} from './run.ts';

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

Deno.test('proxy: PROXY_MODE=cloudflare pins host to Host, ignores prefix and non-CF IP headers, and falls back to remoteAddr', () => {
	const spoofedReq = new Request('http://127.0.0.1:8000/tid.dly', {
		headers: {
			host: 'notes.example.com',
			'x-forwarded-host': 'admin.example.com',
			forwarded: 'host=admin.example.com;for=1.2.3.4;proto=http',
			'x-forwarded-prefix': '/evil',
			'x-forwarded-proto': 'https',
			'x-real-ip': '9.9.9.9',
			'x-forwarded-for': '8.8.8.8',
			'cf-connecting-ip': '198.51.100.44',
		},
	});

	// Even if trustForwardedHost / trustForwardedPrefix are set, cloudflare mode ignores them
	const cfMeta = resolveRequestMeta(spoofedReq, {
		trustProxy: true,
		trustProxyHops: 1,
		proxyMode: 'cloudflare',
		trustForwardedHost: true,
		trustForwardedPrefix: true,
		trustedProxyIps: ['127.0.0.1'],
	}, {
		remoteAddr: { hostname: '127.0.0.1' },
	});
	assertEquals(cfMeta.host, 'notes.example.com');
	assertEquals(cfMeta.hostname, 'notes.example.com');
	assertEquals(cfMeta.sources.host, 'host');
	assertEquals(cfMeta.prefix, '');
	assertEquals(cfMeta.sources.prefix, 'none');
	assertEquals(cfMeta.proto, 'https');
	assertEquals(cfMeta.sources.proto, 'x-forwarded-proto');
	assertEquals(cfMeta.clientIp, '198.51.100.44');
	assertEquals(cfMeta.sources.clientIp, 'cf-connecting-ip');

	// Missing CF-Connecting-IP falls back to remoteAddr (never XFF / X-Real-IP / Forwarded)
	const noCfReq = new Request('http://127.0.0.1:8000/tid.dly', {
		headers: {
			host: 'notes.example.com',
			'x-forwarded-host': 'admin.example.com',
			forwarded: 'host=admin.example.com;for=1.2.3.4;proto=https',
			'x-forwarded-prefix': '/evil',
			'x-real-ip': '9.9.9.9',
			'x-forwarded-for': '8.8.8.8',
		},
	});
	const noCfMeta = resolveRequestMeta(noCfReq, {
		trustProxy: true,
		trustProxyHops: 1,
		proxyMode: 'cloudflare',
		trustedProxyIps: ['127.0.0.1'],
	}, {
		remoteAddr: { hostname: '127.0.0.1' },
	});
	assertEquals(noCfMeta.host, 'notes.example.com');
	assertEquals(noCfMeta.prefix, '');
	assertEquals(noCfMeta.proto, 'http');
	assertEquals(noCfMeta.sources.proto, 'url');
	assertEquals(noCfMeta.clientIp, '127.0.0.1');
	assertEquals(noCfMeta.sources.clientIp, 'remote');

	// Invalid CF-Connecting-IP also falls back to remoteAddr
	for (const badCfIp of ['not-an-ip', '999.999.999.999', '1.2.3.4, 5.6.7.8']) {
		const badCfReq = new Request('http://127.0.0.1:8000/tid.dly', {
			headers: {
				host: 'notes.example.com',
				'cf-connecting-ip': badCfIp,
				'x-forwarded-for': '8.8.8.8',
				'x-real-ip': '9.9.9.9',
			},
		});
		const badCfMeta = resolveRequestMeta(badCfReq, {
			trustProxy: true,
			trustProxyHops: 1,
			proxyMode: 'cloudflare',
			trustedProxyIps: ['127.0.0.1'],
		}, {
			remoteAddr: { hostname: '127.0.0.1' },
		});
		assertEquals(badCfMeta.clientIp, '127.0.0.1', `expected remote fallback for bad CF-Connecting-IP: ${badCfIp}`);
		assertEquals(badCfMeta.sources.clientIp, 'remote');
	}

	// Direct resolveClientIpFromHeaders in cloudflare mode
	const cfFallback = resolveClientIpFromHeaders(
		new Headers({ 'x-forwarded-for': '8.8.8.8', 'x-real-ip': '9.9.9.9' }),
		true,
		{ remoteAddr: { hostname: '127.0.0.1' } },
		1,
		{ proxyMode: 'cloudflare', trustedProxyIps: ['127.0.0.1'] },
	);
	assertEquals(cfFallback, { ip: '127.0.0.1', source: 'remote' });
});

Deno.test('proxy: PROXY_MODE=standard defaults ignore X-Forwarded-Host, Forwarded host, and X-Forwarded-Prefix unless opted in', () => {
	const reqWithXfh = new Request('http://127.0.0.1:8000/tid.dly', {
		headers: {
			host: 'notes.example.com',
			'x-forwarded-host': 'admin.example.com',
			forwarded: 'host=admin.example.com;proto=https;for=198.51.100.7',
			'x-forwarded-prefix': '/evil',
		},
	});

	// Default standard mode (trustForwardedHost / trustForwardedPrefix omitted)
	const defaultStandard = resolveRequestMeta(reqWithXfh, {
		trustProxy: true,
		trustProxyHops: 1,
		proxyMode: 'standard',
	}, {
		remoteAddr: { hostname: '127.0.0.1' },
	});
	assertEquals(defaultStandard.host, 'notes.example.com');
	assertEquals(defaultStandard.sources.host, 'host');
	assertEquals(defaultStandard.prefix, '');
	assertEquals(defaultStandard.sources.prefix, 'none');
	assertEquals(defaultStandard.proto, 'https');
	assertEquals(defaultStandard.sources.proto, 'forwarded');
	assertEquals(defaultStandard.clientIp, '198.51.100.7');
	assertEquals(defaultStandard.sources.clientIp, 'forwarded');

	// Forwarded host= alone is also ignored by default
	const reqFwdHostOnly = new Request('http://127.0.0.1:8000/tid.dly', {
		headers: {
			host: 'notes.example.com',
			forwarded: 'host=admin.example.com;proto=https;for=198.51.100.7',
		},
	});
	const fwdIgnored = resolveRequestMeta(reqFwdHostOnly, {
		trustProxy: true,
		trustProxyHops: 1,
		proxyMode: 'standard',
		trustForwardedHost: false,
		trustForwardedPrefix: false,
	}, {
		remoteAddr: { hostname: '127.0.0.1' },
	});
	assertEquals(fwdIgnored.host, 'notes.example.com');
	assertEquals(fwdIgnored.sources.host, 'host');

	// Explicitly opting in honors X-Forwarded-Host, Forwarded host=, and X-Forwarded-Prefix
	const optedInXfh = resolveRequestMeta(reqWithXfh, {
		trustProxy: true,
		trustProxyHops: 1,
		proxyMode: 'standard',
		trustForwardedHost: true,
		trustForwardedPrefix: true,
	}, {
		remoteAddr: { hostname: '127.0.0.1' },
	});
	assertEquals(optedInXfh.host, 'admin.example.com');
	assertEquals(optedInXfh.sources.host, 'x-forwarded-host');
	assertEquals(optedInXfh.prefix, '/evil');
	assertEquals(optedInXfh.sources.prefix, 'x-forwarded-prefix');

	const optedInFwd = resolveRequestMeta(reqFwdHostOnly, {
		trustProxy: true,
		trustProxyHops: 1,
		proxyMode: 'standard',
		trustForwardedHost: true,
	}, {
		remoteAddr: { hostname: '127.0.0.1' },
	});
	assertEquals(optedInFwd.host, 'admin.example.com');
	assertEquals(optedInFwd.sources.host, 'forwarded');
});

Deno.test('proxy: TRUSTED_PROXY_IPS peer enforcement ignores all forwarded headers from untrusted peers and honors CIDR and mapped IPv6 matches', () => {
	const req = new Request('http://127.0.0.1:8000/tid.dly', {
		headers: {
			host: 'notes.example.com',
			'x-forwarded-host': 'admin.example.com',
			'x-forwarded-proto': 'https',
			'x-forwarded-for': '203.0.113.99',
			'cf-connecting-ip': '203.0.113.88',
			'x-forwarded-prefix': '/app',
			'x-real-ip': '203.0.113.77',
			forwarded: 'host=admin.example.com;proto=https;for=203.0.113.66',
		},
	});

	// Untrusted peer 198.51.100.25 outside trustedProxyIps: ALL forwarded headers ignored (standard & cloudflare)
	for (const proxyMode of ['standard', 'cloudflare'] as const) {
		const untrusted = resolveRequestMeta(req, {
			trustProxy: true,
			trustProxyHops: 1,
			proxyMode,
			trustForwardedHost: true,
			trustForwardedPrefix: true,
			trustedProxyIps: ['10.0.0.0/8', '::ffff:127.0.0.1'],
		}, {
			remoteAddr: { hostname: '198.51.100.25' },
		});
		assertEquals(untrusted.host, 'notes.example.com');
		assertEquals(untrusted.sources.host, 'host');
		assertEquals(untrusted.proto, 'http');
		assertEquals(untrusted.sources.proto, 'url');
		assertEquals(untrusted.prefix, '');
		assertEquals(untrusted.sources.prefix, 'none');
		assertEquals(untrusted.clientIp, '198.51.100.25');
		assertEquals(untrusted.sources.clientIp, 'remote');
	}

	// CIDR match (10.0.0.0/8) honors forwarded headers
	const cidrMatch = resolveRequestMeta(req, {
		trustProxy: true,
		trustProxyHops: 1,
		proxyMode: 'standard',
		trustForwardedHost: true,
		trustForwardedPrefix: true,
		trustedProxyIps: ['10.0.0.0/8'],
	}, {
		remoteAddr: { hostname: '10.24.3.9' },
	});
	assertEquals(cidrMatch.host, 'admin.example.com');
	assertEquals(cidrMatch.proto, 'https');
	assertEquals(cidrMatch.prefix, '/app');
	assertEquals(cidrMatch.clientIp, '203.0.113.99');

	// IPv4-mapped IPv6 peer (::ffff:127.0.0.1) matches both explicit ::ffff:127.0.0.1 and default 127.0.0.1
	const mappedDefault = resolveRequestMeta(req, {
		trustProxy: true,
		trustProxyHops: 1,
		proxyMode: 'cloudflare',
	}, {
		remoteAddr: { hostname: '::ffff:127.0.0.1' },
	});
	assertEquals(mappedDefault.proto, 'https');
	assertEquals(mappedDefault.clientIp, '203.0.113.88');
	assertEquals(mappedDefault.sources.clientIp, 'cf-connecting-ip');

	assertEquals(isTrustedProxyPeer('::ffff:127.0.0.1', ['127.0.0.1']), true);
	assertEquals(isTrustedProxyPeer('127.0.0.1', ['::ffff:127.0.0.1']), true);
	assertEquals(isTrustedProxyPeer('10.255.0.1', ['10.0.0.0/8']), true);
	assertEquals(isTrustedProxyPeer('11.0.0.1', ['10.0.0.0/8']), false);
	assertEquals(isTrustedProxyPeer('2001:db8::42', ['2001:db8::/32']), true);
	assertEquals(isTrustedProxyPeer('2001:db9::1', ['2001:db8::/32']), false);
	assertEquals(parseTrustedProxyIps(undefined), [...DEFAULT_TRUSTED_PROXY_IPS]);
	assertEquals(parseTrustedProxyIps('10.0.0.0/8, ::ffff:127.0.0.1, invalid, 10.0.0.0/8'), [
		'10.0.0.0/8',
		'::ffff:7f00:1',
	]);
});

Deno.test('proxy: normalizeRateLimitIp strips IPv4:port, unwraps ::ffff:, buckets IPv6 to /64, and rejects garbage', () => {
	// IPv4 plain and with :port
	assertEquals(normalizeRateLimitIp('203.0.113.5'), '203.0.113.5');
	assertEquals(normalizeRateLimitIp('203.0.113.5:54321'), '203.0.113.5');
	assertEquals(normalizeRateLimitIp(' 198.51.100.1:443 '), '198.51.100.1');

	// ::ffff: IPv4-mapped IPv6 unwrapping (plain, bracketed+port, hex form)
	assertEquals(normalizeRateLimitIp('::ffff:203.0.113.5'), '203.0.113.5');
	assertEquals(normalizeRateLimitIp('[::ffff:203.0.113.5]:443'), '203.0.113.5');
	assertEquals(normalizeRateLimitIp('::ffff:cb00:7105'), '203.0.113.5');

	// IPv6 /64 bucketing: distinct /128 addresses in the same /64 collide onto the same bucket key
	const bucketA = normalizeRateLimitIp('2001:db8:abcd:1::1');
	const bucketB = normalizeRateLimitIp('2001:db8:abcd:1:dead:beef:cafe:1234');
	const bucketC = normalizeRateLimitIp('[2001:db8:abcd:1::99]:8080');
	const bucketOther = normalizeRateLimitIp('2001:db8:abcd:2::1');
	assertEquals(bucketA, '2001:db8:abcd:1::/64');
	assertEquals(bucketB, bucketA);
	assertEquals(bucketC, bucketA);
	assertEquals(bucketOther, '2001:db8:abcd:2::/64');
	assertEquals(normalizeRateLimitIp('::1'), '::/64');

	// Invalid garbage rejected ('')
	for (
		const bad of [
			'',
			'   ',
			'not-an-ip',
			'999.0.0.1',
			'01.02.03.04',
			'203.0.113.5:99999',
			'1.2.3.4, 5.6.7.8',
			'2001:db8:::1',
			'local',
			'unknown',
		]
	) {
		assertEquals(normalizeRateLimitIp(bad), '', `expected empty string for invalid IP: ${bad}`);
	}
});

Deno.test('proxy: host and prefix validation rejects trailing-dot FQDNs, comma-joined Host, and encoded/special prefixes (H7 / B1)', () => {
	// Trailing-dot FQDNs and comma-joined Host headers must be marked hostInvalid = true
	for (
		const invalidHost of [
			'notes.example.com.',
			'admin.example.com.',
			'notes.example.com.:8000',
			'notes.example.com,admin.example.com',
			'notes.example.com, admin.example.com',
		]
	) {
		const req = new Request('http://127.0.0.1:8000/', { headers: { host: invalidHost } });
		const meta = resolveRequestMeta(req, { trustProxy: false, trustProxyHops: 1 });
		assertEquals(meta.hostInvalid, true, `expected hostInvalid = true for Host: ${invalidHost}`);
		assertEquals(hostMatchesConfigured(meta, 'notes.example.com'), false);
		assertEquals(hostMatchesConfigured(meta, 'admin.example.com'), false);
	}

	assertEquals(normalizeCustomDomain('notes.example.com.'), null);
	assertEquals(normalizeAdminHost('admin.example.com.'), null);

	// sanitizeForwardedPrefix rejects encoded traversal, CRLF, quotes, semicolons, control chars, dot segments
	for (
		const badPrefix of [
			'/%2e%2e/admin',
			'/foo%0d%0a',
			'/foo"bar',
			"/foo'bar",
			'/foo;bar',
			'/foo\r\nbar',
			'/foo\x00bar',
			'/./admin',
			'/a/../admin',
		]
	) {
		assertEquals(sanitizeForwardedPrefix(badPrefix), '', `expected reject for prefix: ${JSON.stringify(badPrefix)}`);
	}
});

Deno.test('run: resolveListenConfig parses PROXY_MODE, TRUST_FORWARDED_*, TRUSTED_PROXY_IPS, STRICT_HOST_ROUTING, DISABLE_ADMIN/PUBLIC_ONLY, and ADMIN_* listener options', () => {
	const env = (map: Record<string, string>) => (k: string) => map[k];

	// Safe defaults
	const defaults = resolveListenConfig({}, env({}));
	assertEquals(defaults.proxyMode, 'standard');
	assertEquals(defaults.trustForwardedHost, false);
	assertEquals(defaults.trustForwardedPrefix, false);
	assertEquals(defaults.trustedProxyIps, [...DEFAULT_TRUSTED_PROXY_IPS]);
	assertEquals(defaults.strictHostRouting, false);
	assertEquals(defaults.disableAdmin, false);
	assertEquals(defaults.allowUnrestrictedAdminProxy, false);
	assertEquals(defaults.adminPort, undefined);
	assertEquals(defaults.adminBindHost, '127.0.0.1');
	assertEquals(defaults.adminSocket, undefined);

	// Env var parsing
	const fromEnv = resolveListenConfig(
		{},
		env({
			PROXY_MODE: 'CLOUDFLARE',
			TRUST_FORWARDED_HOST: 'true',
			TRUST_FORWARDED_PREFIX: '1',
			TRUSTED_PROXY_IPS: '10.0.0.0/8, 172.16.0.1, ::1',
			STRICT_HOST_ROUTING: 'true',
			DISABLE_ADMIN: 'true',
			ALLOW_UNRESTRICTED_ADMIN_PROXY: 'true',
			ADMIN_PORT: '8001',
			ADMIN_BIND_HOST: '::1',
			ADMIN_SOCKET: '/run/tiddlypwa-admin.sock',
		}),
	);
	assertEquals(fromEnv.proxyMode, 'cloudflare');
	assertEquals(fromEnv.trustForwardedHost, true);
	assertEquals(fromEnv.trustForwardedPrefix, true);
	assertEquals(fromEnv.trustedProxyIps, ['10.0.0.0/8', '172.16.0.1', '::1']);
	assertEquals(fromEnv.strictHostRouting, true);
	assertEquals(fromEnv.disableAdmin, true);
	assertEquals(fromEnv.allowUnrestrictedAdminProxy, true);
	assertEquals(fromEnv.adminPort, 8001);
	assertEquals(fromEnv.adminBindHost, '::1');
	assertEquals(fromEnv.adminSocket, '/run/tiddlypwa-admin.sock');

	// PUBLIC_ONLY alias enables disableAdmin
	const publicOnlyEnv = resolveListenConfig({}, env({ PUBLIC_ONLY: 'true' }));
	assertEquals(publicOnlyEnv.disableAdmin, true);
	const publicOnlyCli = resolveListenConfig({ publiconly: true }, env({}));
	assertEquals(publicOnlyCli.disableAdmin, true);

	// CLI overrides and --no-* negations
	const cliFlags = resolveListenConfig(
		{
			proxymode: 'standard',
			'no-trustforwardedhost': true,
			'no-trustforwardedprefix': true,
			trustedproxyips: '192.168.1.0/24',
			'no-stricthostrouting': true,
			'no-disableadmin': true,
			'no-publiconly': true,
			adminport: 9090,
			adminbindhost: '127.0.0.2',
			adminsocket: '/tmp/admin-override.sock',
		},
		env({
			PROXY_MODE: 'cloudflare',
			TRUST_FORWARDED_HOST: 'true',
			TRUST_FORWARDED_PREFIX: 'true',
			TRUSTED_PROXY_IPS: '10.0.0.0/8',
			STRICT_HOST_ROUTING: 'true',
			DISABLE_ADMIN: 'true',
			PUBLIC_ONLY: 'true',
			ADMIN_PORT: '8001',
			ADMIN_BIND_HOST: '::1',
			ADMIN_SOCKET: '/run/tiddlypwa-admin.sock',
		}),
	);
	assertEquals(cliFlags.proxyMode, 'standard');
	assertEquals(cliFlags.trustForwardedHost, false);
	assertEquals(cliFlags.trustForwardedPrefix, false);
	assertEquals(cliFlags.trustedProxyIps, ['192.168.1.0/24']);
	assertEquals(cliFlags.strictHostRouting, false);
	assertEquals(cliFlags.disableAdmin, false);
	assertEquals(cliFlags.adminPort, 9090);
	assertEquals(cliFlags.adminBindHost, '127.0.0.2');
	assertEquals(cliFlags.adminSocket, '/tmp/admin-override.sock');

	// Validation errors fail fast
	assertEquals(parseProxyMode('invalid'), null);
	assertThrows(() => resolveListenConfig({}, env({ PROXY_MODE: 'nginx' })), Error, 'Invalid PROXY_MODE');
	assertThrows(() => resolveListenConfig({ proxymode: 'bogus' }, env({})), Error, 'Invalid PROXY_MODE');
	assertThrows(
		() => resolveListenConfig({}, env({ TRUSTED_PROXY_IPS: 'not-an-ip, bogus/99' })),
		Error,
		'Invalid TRUSTED_PROXY_IPS',
	);
	for (const badPort of ['0', '-5', '70000', 'abc']) {
		assertThrows(() => resolveListenConfig({}, env({ ADMIN_PORT: badPort })), Error, 'Invalid ADMIN_PORT');
	}
});

Deno.test('M7: resolveListenConfig validates PORT, ADMIN_PORT, and SCHEDULER_INTERVAL_MS clamping', () => {
	const env = (map: Record<string, string>) => (k: string) => map[k];

	// Invalid PORT values (env and CLI) throw clear errors
	for (const badPort of ['0', '-1', '65536', 'NaN', '80.5', 'abc']) {
		assertThrows(() => resolveListenConfig({}, env({ PORT: badPort })), Error, 'Invalid PORT');
		assertThrows(() => resolveListenConfig({ port: badPort }, env({})), Error, 'Invalid PORT');
	}
	for (const badNumPort of [0, -1, 65536, Number.NaN, 80.5]) {
		assertThrows(() => resolveListenConfig({ port: badNumPort }, env({})), Error, 'Invalid PORT');
	}

	// Invalid ADMIN_PORT values (env and CLI) throw clear errors
	for (const badAdminPort of ['0', '-1', '65536', 'NaN', '80.5', 'abc']) {
		assertThrows(() => resolveListenConfig({}, env({ ADMIN_PORT: badAdminPort })), Error, 'Invalid ADMIN_PORT');
		assertThrows(() => resolveListenConfig({ adminport: badAdminPort }, env({})), Error, 'Invalid ADMIN_PORT');
	}
	for (const badNumAdminPort of [0, -1, 65536, Number.NaN, 80.5]) {
		assertThrows(() => resolveListenConfig({ adminport: badNumAdminPort }, env({})), Error, 'Invalid ADMIN_PORT');
	}

	// Valid PORT and ADMIN_PORT boundaries succeed
	assertEquals(resolveListenConfig({}, env({ PORT: '1', ADMIN_PORT: '65535' })).port, 1);
	assertEquals(resolveListenConfig({}, env({ PORT: '1', ADMIN_PORT: '65535' })).adminPort, 65535);

	// Invalid SCHEDULER_INTERVAL_MS values throw clear errors
	for (const badInterval of ['0', '-100', 'NaN', 'abc']) {
		assertThrows(
			() => resolveListenConfig({}, env({ SCHEDULER_INTERVAL_MS: badInterval })),
			Error,
			'Invalid SCHEDULER_INTERVAL_MS',
		);
		assertThrows(
			() => resolveListenConfig({ schedulerinterval: badInterval }, env({})),
			Error,
			'Invalid SCHEDULER_INTERVAL_MS',
		);
	}
	for (const badNumInterval of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
		assertThrows(
			() => resolveListenConfig({ schedulerinterval: badNumInterval }, env({})),
			Error,
			'Invalid SCHEDULER_INTERVAL_MS',
		);
	}

	// Default SCHEDULER_INTERVAL_MS and clamping to [MIN_SCHEDULER_INTERVAL_MS, MAX_SCHEDULER_INTERVAL_MS]
	assertEquals(MIN_SCHEDULER_INTERVAL_MS, 5_000);
	assertEquals(MAX_SCHEDULER_INTERVAL_MS, 3_600_000);
	assertEquals(resolveListenConfig({}, env({})).schedulerIntervalMs, DEFAULT_SCHEDULER_INTERVAL_MS);
	assertEquals(
		resolveListenConfig({}, env({ SCHEDULER_INTERVAL_MS: '' })).schedulerIntervalMs,
		DEFAULT_SCHEDULER_INTERVAL_MS,
	);
	assertEquals(
		resolveListenConfig({}, env({ SCHEDULER_INTERVAL_MS: '1' })).schedulerIntervalMs,
		MIN_SCHEDULER_INTERVAL_MS,
	);
	assertEquals(
		resolveListenConfig({}, env({ SCHEDULER_INTERVAL_MS: '4999' })).schedulerIntervalMs,
		MIN_SCHEDULER_INTERVAL_MS,
	);
	assertEquals(resolveListenConfig({ schedulerinterval: 500 }, env({})).schedulerIntervalMs, MIN_SCHEDULER_INTERVAL_MS);
	assertEquals(resolveListenConfig({}, env({ SCHEDULER_INTERVAL_MS: '5000' })).schedulerIntervalMs, 5_000);
	assertEquals(resolveListenConfig({}, env({ SCHEDULER_INTERVAL_MS: '45000' })).schedulerIntervalMs, 45_000);
	assertEquals(resolveListenConfig({ schedulerinterval: 12345.9 }, env({})).schedulerIntervalMs, 12_345);
	assertEquals(resolveListenConfig({}, env({ SCHEDULER_INTERVAL_MS: '3600000' })).schedulerIntervalMs, 3_600_000);
	assertEquals(
		resolveListenConfig({}, env({ SCHEDULER_INTERVAL_MS: '3600001' })).schedulerIntervalMs,
		MAX_SCHEDULER_INTERVAL_MS,
	);
	assertEquals(
		resolveListenConfig({ schedulerinterval: 99_999_999 }, env({})).schedulerIntervalMs,
		MAX_SCHEDULER_INTERVAL_MS,
	);
});
