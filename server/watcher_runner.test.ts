import { assert, assertEquals, assertRejects } from '@std/assert';
import { encodeBase64Url } from '@std/encoding/base64url';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { postSignedRpc, registerTestDevice } from './test_device_helper.ts';
import { getOrCreateVapidKeys } from './webpush.ts';
import { matchesCron, tickWatchers } from './scheduler.ts';
import {
	canonicalizeWatchedItems,
	computeCodeHash,
	executeWatcherModule,
	extractJsonLd,
	isBlockedIp,
	MAX_STATE_BYTES,
	MAX_WATCHER_CONCURRENT_FETCHES,
	MAX_WATCHER_FETCHES_PER_RUN,
	parseAllowedHosts,
	parseXml,
	queryHtml,
	runSandboxedWatcher,
	sanitizeWatcherError,
	serializeWatcherSignablePayload,
	validateUrlAgainstSsrf,
	verifyWatcherSignature,
	WatchedItem,
} from './watcher_runner.ts';

async function generateEd25519TestKeyPair() {
	const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
	return {
		privateKey: kp.privateKey,
		publicKeyB64Url: jwk.x!,
	};
}

async function signWatcherPayload(
	privateKey: CryptoKey,
	payload: {
		watcherId: string;
		codeHash: string;
		allowedHosts: string;
		scheduleCron: string;
		timezone: string;
		watchedItems: WatchedItem[];
	},
): Promise<string> {
	const msg = serializeWatcherSignablePayload(payload);
	const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, msg as unknown as BufferSource);
	return encodeBase64Url(new Uint8Array(sig));
}

Deno.test('SSRF IP validator blocks loopback, RFC1918, metadata, CGNAT, and IPv6 internal ranges', async () => {
	// Blocked IPv4
	assert(isBlockedIp('127.0.0.1'));
	assert(isBlockedIp('127.255.255.254'));
	assert(isBlockedIp('0.0.0.0'));
	assert(isBlockedIp('10.0.0.1'));
	assert(isBlockedIp('10.255.255.255'));
	assert(isBlockedIp('172.16.0.1'));
	assert(isBlockedIp('172.31.255.255'));
	assert(isBlockedIp('192.168.1.1'));
	assert(isBlockedIp('169.254.169.254')); // Cloud metadata
	assert(isBlockedIp('100.64.0.1')); // CGNAT / Tailscale
	assert(isBlockedIp('100.100.100.100'));
	assert(isBlockedIp('224.0.0.1'));

	// Allowed public IPv4
	assert(!isBlockedIp('93.184.216.34'));
	assert(!isBlockedIp('8.8.8.8'));
	assert(!isBlockedIp('172.15.0.1'));
	assert(!isBlockedIp('172.32.0.1'));
	assert(!isBlockedIp('100.63.255.255'));
	assert(!isBlockedIp('100.128.0.1'));

	// Blocked IPv6
	assert(isBlockedIp('::1'));
	assert(isBlockedIp('::'));
	assert(isBlockedIp('0:0:0:0:0:0:0:1'));
	assert(isBlockedIp('::ffff:127.0.0.1'));
	assert(isBlockedIp('::ffff:169.254.169.254'));
	assert(isBlockedIp('::ffff:10.0.0.1'));
	assert(isBlockedIp('fc00::1'));
	assert(isBlockedIp('fd12:3456:789a::1'));
	assert(isBlockedIp('fe80::1'));
	assert(isBlockedIp('ff02::1'));
	assert(isBlockedIp('2002:7f00:0001::1')); // 6to4
	assert(isBlockedIp('2001:0000::1')); // Teredo
	assert(isBlockedIp('100::1')); // Discard-Only RFC 6666

	// Allowed public IPv6
	assert(!isBlockedIp('2606:2800:220:1:248:1893:25c8:1946'));
	assert(!isBlockedIp('2001:4860:4860::8888'));

	// Host allowlist & DNS resolution checks
	const allowed = parseAllowedHosts('www.kobo.com, feeds.example.com');
	await assertRejects(
		() => validateUrlAgainstSsrf('https://evil.example.com/page', allowed, () => Promise.resolve(['93.184.216.34'])),
		Error,
		'not in allowed-hosts',
	);
	await assertRejects(
		() =>
			validateUrlAgainstSsrf(
				'https://www.kobo.com/page',
				allowed,
				(_, type) => Promise.resolve(type === 'A' ? ['169.254.169.254'] : []),
			),
		Error,
		'SSRF blocked resolved IP',
	);
	await assertRejects(
		() => validateUrlAgainstSsrf('file:///etc/passwd', allowed, () => Promise.resolve(['93.184.216.34'])),
		Error,
		'Disallowed protocol',
	);

	const validUrl = await validateUrlAgainstSsrf(
		'https://www.kobo.com/us/en/ebook/test',
		allowed,
		(_, type) => Promise.resolve(type === 'A' ? ['93.184.216.34'] : []),
	);
	assertEquals(validUrl.hostname, 'www.kobo.com');
});

Deno.test('Host scraping helpers: extractJsonLd, queryHtml, and parseXml', () => {
	const html = `
		<!DOCTYPE html>
		<html>
		<head>
			<script type="application/ld+json">
			{
				"@context": "https://schema.org",
				"@graph": [
					{
						"@type": "Organization",
						"name": "Rakuten Kobo"
					},
					{
						"@type": ["Product", "Book"],
						"name": "Dungeon Meshi, Vol. 14",
						"position": 14,
						"url": "https://www.kobo.com/us/en/ebook/dungeon-meshi-vol-14",
						"workExample": [{ "datePublished": "2026-11-15" }]
					}
				]
			}
			</script>
		</head>
		<body>
			<div id="catalog" class="store-grid">
				<article class="book-card featured" data-vol="14">
					<h2 class="title"><a href="/ebook/vol-14">Dungeon Meshi &amp; Co. Vol. 14</a></h2>
					<span class="price">$12.99</span>
				</article>
				<article class="book-card" data-vol="13">
					<h2 class="title"><a href="/ebook/vol-13">Dungeon Meshi Vol. 13</a></h2>
				</article>
			</div>
		</body>
		</html>
	`;

	const books = extractJsonLd(html, 'Book');
	assertEquals(books.length, 1);
	assertEquals(books[0].name, 'Dungeon Meshi, Vol. 14');
	assertEquals(books[0].position, 14);

	const cards = queryHtml(html, '#catalog article.book-card.featured > h2.title a[href^="/ebook/"]');
	assertEquals(cards.length, 1);
	assertEquals(cards[0].text, 'Dungeon Meshi & Co. Vol. 14');
	assertEquals(cards[0].attrs.href, '/ebook/vol-14');

	const allArticles = queryHtml(html, 'article[data-vol]');
	assertEquals(allArticles.length, 2);
	assertEquals(allArticles[0].attrs['data-vol'], '14');
	assertEquals(allArticles[1].attrs['data-vol'], '13');

	const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
		<rss version="2.0">
			<channel>
				<title>Roaster Drops</title>
				<item>
					<title><![CDATA[Ethiopia Worka Sakaro & Anaerobic]]></title>
					<link>https://roaster.example.com/beans/worka</link>
					<guid>worka-2026</guid>
					<pubDate>Sun, 25 Oct 2026 12:00:00 GMT</pubDate>
					<description><![CDATA[<p>Floral, bergamot, peach.</p>]]></description>
				</item>
			</channel>
		</rss>
	`;
	const parsedRss = parseXml(rssXml);
	assertEquals(parsedRss.feedTitle, 'Roaster Drops');
	assertEquals(parsedRss.items.length, 1);
	assertEquals(parsedRss.items[0].title, 'Ethiopia Worka Sakaro & Anaerobic');
	assertEquals(parsedRss.items[0].link, 'https://roaster.example.com/beans/worka');
	assertEquals(parsedRss.items[0].id, 'worka-2026');

	const atomXml = `<?xml version="1.0" encoding="utf-8"?>
		<feed xmlns="http://www.w3.org/2005/Atom">
			<title>Release Feed</title>
			<entry>
				<title>Release 2.0</title>
				<link rel="alternate" href="https://example.com/releases/2.0"/>
				<id>tag:example.com,2026:2.0</id>
				<published>2026-10-25T10:00:00Z</published>
				<summary>Major release</summary>
			</entry>
		</feed>
	`;
	const parsedAtom = parseXml(atomXml);
	assertEquals(parsedAtom.feedTitle, 'Release Feed');
	assertEquals(parsedAtom.items.length, 1);
	assertEquals(parsedAtom.items[0].title, 'Release 2.0');
	assertEquals(parsedAtom.items[0].link, 'https://example.com/releases/2.0');
	assertEquals(parsedAtom.items[0].pubDate, '2026-10-25T10:00:00Z');
});

Deno.test('Sandboxed Deno Worker enforces zero permissions, watchdog timeout, and UTF-8 safe execution', async () => {
	// 1. Direct network or filesystem access inside worker must fail due to Deno permissions
	const forbiddenNetCode = `
		export async function evaluate() {
			await fetch('https://example.com');
			return [];
		}
	`;
	await assertRejects(
		() => runSandboxedWatcher(forbiddenNetCode, [], 'example.com', {}),
		Error,
	);

	// 2. Infinite synchronous loop is terminated by watchdog timer
	const infiniteLoopCode = `
		export async function evaluate() {
			while (true) {}
			return [];
		}
	`;
	await assertRejects(
		() => runSandboxedWatcher(infiniteLoopCode, [], 'example.com', {}, { timeoutMs: 350 }),
		Error,
		'timed out',
	);

	// 3. UTF-8 watcher script with host.fetch ETag caching, extractJsonLd, and matchRegex
	const utf8WatcherCode = `
		// 日本語コメント & emoji 📚
		export async function evaluate(items, host) {
			const results = [];
			for (const item of items) {
				const resp = await host.fetch(item.fields.url, { cacheKey: item.title });
				if (resp.notModified) continue;
				const books = await host.extractJsonLd(resp.body, 'Book');
				const newest = books
					.map((b) => ({
						volume: Number(host.matchRegex(b.name, /Vol(?:\\.|ume)?\\s*(\\d+)/i)?.[1] || 0),
						title: b.name,
					}))
					.sort((a, b) => b.volume - a.volume)[0];
				if (newest && newest.volume > Number(item.fields.latest || 0)) {
					await host.setState('lastMatched', newest.title);
					results.push({
						itemTitle: item.title,
						notify: {
							title: '📚 New Volume: ' + newest.title,
							body: 'Volume ' + newest.volume + ' is out!',
						},
						patchTarget: {
							title: item.title,
							fields: { latest: String(newest.volume) },
						},
					});
				}
			}
			return results;
		}
	`;

	let fetchCalls = 0;
	const mockFetch: typeof fetch = (_input, init) => {
		fetchCalls++;
		const hdrs = new Headers(init?.headers);
		if (hdrs.get('if-none-match') === '"etag-v15"') {
			return Promise.resolve(new Response(null, { status: 304 }));
		}
		return Promise.resolve(
			new Response(
				`<script type="application/ld+json">{"@type":"Book","name":"Manga Series Vol. 15"}</script>`,
				{
					status: 200,
					headers: { etag: '"etag-v15"' },
				},
			),
		);
	};

	const firstRun = await runSandboxedWatcher(
		utf8WatcherCode,
		[{ title: 'My Manga', fields: { latest: '14', url: 'https://www.kobo.com/series/1' } }],
		'www.kobo.com',
		{},
		{
			fetchFn: mockFetch,
			resolveDnsFn: (_, type) => Promise.resolve(type === 'A' ? ['93.184.216.34'] : []),
		},
	);
	assertEquals(firstRun.results.length, 1);
	assertEquals(firstRun.results[0].notify?.title, '📚 New Volume: Manga Series Vol. 15');
	assertEquals(firstRun.nextState.httpCache?.['My Manga']?.etag, '"etag-v15"');
	assertEquals(firstRun.nextState.custom?.lastMatched, 'Manga Series Vol. 15');

	// Second run with updated state receives 304 Not Modified
	const secondRun = await runSandboxedWatcher(
		utf8WatcherCode,
		[{ title: 'My Manga', fields: { latest: '15', url: 'https://www.kobo.com/series/1' } }],
		'www.kobo.com',
		firstRun.nextState,
		{
			fetchFn: mockFetch,
			resolveDnsFn: (_, type) => Promise.resolve(type === 'A' ? ['93.184.216.34'] : []),
		},
	);
	assertEquals(fetchCalls, 2);
	assertEquals(secondRun.results.length, 0);
});

Deno.test('End-to-end sync_watchers, Ed25519 TOFU & tamper defense, run_watcher, pendingPatches sync, and cron tickWatchers', async () => {
	const db = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(db, '', '');
	const token = 'wiki-watcher-e2e-token-12345678901234567890';
	const authcode = 'wiki-auth-1';
	db.createWiki(token, 'Watcher E2E Wiki');
	const dev = await registerTestDevice(app, token, authcode);

	await getOrCreateVapidKeys(db);

	let pushDeliveries = 0;
	app.pushFetchFn = () => {
		pushDeliveries++;
		return Promise.resolve(new Response(null, { status: 201 }));
	};
	app.resolveDnsFn = (_, type) => Promise.resolve(type === 'A' ? ['93.184.216.34'] : []);
	app.watcherFetchFn = () =>
		Promise.resolve(
			new Response(
				`<script type="application/ld+json">{"@type":"Book","name":"Test Manga Vol. 5","position":5,"url":"https://www.kobo.com/book/5"}</script>`,
				{ status: 200, headers: { etag: '"v5-etag"' } },
			),
		);

	// Register a push subscription so watcher notifications have a recipient
	const uaKeyPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
		'deriveBits',
	])) as CryptoKeyPair;
	const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey));
	const uaAuth = crypto.getRandomValues(new Uint8Array(16));
	db.upsertPushSubscription({
		token,
		endpoint: 'https://push.example.com/sub/watcher-test',
		p256dh: encodeBase64Url(uaPubRaw),
		auth: encodeBase64Url(uaAuth),
		ua_hint: 'DenoTest',
		created_at: Date.now(),
	});

	const { privateKey, publicKeyB64Url } = await generateEd25519TestKeyPair();
	const watcherCode = `
		export async function evaluate(items, host) {
			const results = [];
			for (const item of items) {
				const resp = await host.fetch(item.fields['kobo-series-url'], { cacheKey: item.title });
				if (resp.notModified) continue;
				const books = await host.extractJsonLd(resp.body, 'Book');
				const newest = books[0];
				if (newest && Number(newest.position) > Number(item.fields['latest-volume'] || 0)) {
					results.push({
						itemTitle: item.title,
						notify: {
							title: 'New Volume: ' + newest.name,
							body: 'Vol ' + newest.position,
							actions: [{ action: 'import-vol', title: 'Import' }],
						},
						patchTarget: {
							title: item.title,
							fields: { 'latest-volume': String(newest.position) },
						},
						actionPatches: {
							'import-vol': {
								createTiddler: {
									title: newest.name,
									fields: { 'kobo-url': newest.url },
								},
							},
						},
					});
				}
			}
			return results;
		}
	`;
	const codeHash = await computeCodeHash(watcherCode);
	const watchedItems: WatchedItem[] = canonicalizeWatchedItems([
		{
			title: 'Test Manga',
			fields: {
				'kobo-series-url': 'https://www.kobo.com/series/test',
				'latest-volume': '4',
				title: 'Test Manga',
			},
		},
	]);
	const watcherId = 'mblackman.media-importer.kobo';
	const allowedHosts = 'www.kobo.com';
	const scheduleCron = '0 14 * * *';
	const timezone = 'America/Denver';

	const signature = await signWatcherPayload(privateKey, {
		watcherId,
		codeHash,
		allowedHosts,
		scheduleCron,
		timezone,
		watchedItems,
	});
	assert(
		await verifyWatcherSignature(
			publicKeyB64Url,
			{ watcherId, codeHash, allowedHosts, scheduleCron, timezone, watchedItems },
			signature,
		),
	);

	// 1. Tampered codeSource or watchedItems must be rejected with 401/400
	const tamperedResp = await postSignedRpc(app, dev, {
		op: 'sync_watchers',
		token,
		authcode,
		watcherPubKey: publicKeyB64Url,
		watchers: [
			{
				watcherId,
				codeHash,
				codeSource: watcherCode,
				allowedHosts: 'www.kobo.com, attacker.example.com', // tampered!
				scheduleCron,
				timezone,
				watchedItems,
				signature,
			},
		],
	});
	assertEquals(tamperedResp.status, 401);

	// 2. Valid sync_watchers binds watcher_pubkey (TOFU) and stores watcher
	const syncResp = await postSignedRpc(app, dev, {
		op: 'sync_watchers',
		token,
		authcode,
		watcherPubKey: publicKeyB64Url,
		watchers: [
			{
				watcherId,
				codeHash,
				codeSource: watcherCode,
				allowedHosts,
				scheduleCron,
				timezone,
				watchedItems,
				signature,
			},
		],
	});
	assertEquals(syncResp.status, 200);
	const syncJson = await syncResp.json();
	assertEquals(syncJson, { ok: true, upserted: 1, removed: 0 });

	// 3. Different Ed25519 key attempting to overwrite watchers is rejected (TOFU pin)
	const otherKp = await generateEd25519TestKeyPair();
	const otherSig = await signWatcherPayload(otherKp.privateKey, {
		watcherId,
		codeHash,
		allowedHosts,
		scheduleCron,
		timezone,
		watchedItems,
	});
	const wrongKeyResp = await postSignedRpc(app, dev, {
		op: 'sync_watchers',
		token,
		authcode,
		watcherPubKey: otherKp.publicKeyB64Url,
		watchers: [
			{
				watcherId,
				codeHash,
				codeSource: watcherCode,
				allowedHosts,
				scheduleCron,
				timezone,
				watchedItems,
				signature: otherSig,
			},
		],
	});
	assertEquals(wrongKeyResp.status, 401);

	// 4. Verify cron matching in America/Denver timezone (14:00 MDT = 20:00 UTC in October)
	const oct25At1400Mdt = Date.parse('2026-10-25T20:00:15Z');
	const oct25At1300Mdt = Date.parse('2026-10-25T19:00:15Z');
	assert(matchesCron('0 14 * * *', oct25At1400Mdt, 'America/Denver'));
	assert(!matchesCron('0 14 * * *', oct25At1300Mdt, 'America/Denver'));

	// 5. Run tickWatchers at 14:00 America/Denver
	const vapid = await app.ensureVapidKeys();
	const tickRes = await tickWatchers(db, vapid, {
		nowMs: oct25At1400Mdt,
		fetchFn: app.pushFetchFn,
		watcherFetchFn: app.watcherFetchFn,
		resolveDnsFn: app.resolveDnsFn,
	});
	assertEquals(tickRes.evaluated, 1);
	assertEquals(tickRes.succeeded, 1);
	assertEquals(tickRes.notificationsSent, 1);
	assertEquals(tickRes.patchesStaged, 1);
	assertEquals(pushDeliveries, 1);

	// 6. Client syncs and receives pendingPatches, then acks them
	const syncPullResp = await postSignedRpc(app, dev, {
		op: 'sync_pull',
		token,
		authcode,
		sinceSeq: 0,
	});
	assertEquals(syncPullResp.status, 200);
	const syncPullData = await syncPullResp.json();
	assertEquals(syncPullData.pendingPatches.length, 1);
	assertEquals(syncPullData.pendingPatches[0].watcherId, watcherId);
	assertEquals(syncPullData.pendingPatches[0].patch.patchTarget, {
		title: 'Test Manga',
		fields: { 'latest-volume': '5' },
	});

	const ackId = syncPullData.pendingPatches[0].patchId;
	const syncAckResp = await postSignedRpc(app, dev, {
		op: 'sync_pull',
		token,
		authcode,
		sinceSeq: 0,
		ackPatches: [ackId],
	});
	assertEquals(syncAckResp.status, 200);
	const syncAckData = await syncAckResp.json();
	assertEquals(syncAckData.pendingPatches, undefined);

	// 7. Manual op: 'run_watcher' & op: 'list_watchers'
	const runResp = await postSignedRpc(app, dev, {
		op: 'run_watcher',
		token,
		authcode,
		watcherId,
	});
	assertEquals(runResp.status, 200);
	const runJson = await runResp.json();
	assertEquals(runJson.ok, true);

	const listResp = await postSignedRpc(app, dev, {
		op: 'list_watchers',
		token,
		authcode,
	});
	assertEquals(listResp.status, 200);
	const listJson = await listResp.json();
	assertEquals(listJson.watchers.length, 1);
	assertEquals(listJson.watchers[0].watcherId, watcherId);
	assertEquals(listJson.watchers[0].lastError, null);

	db.close(true);
});

Deno.test('P1-7 & P2-5: parseXml exposes guid/description aliases, safeHostFetch sends AbortSignal, and Worker runs parsers in sandbox', async () => {
	const rss = `
		<rss version="2.0">
			<channel><title>Feed</title>
				<item>
					<title>Item 1</title>
					<link>https://example.com/1</link>
					<guid>guid-1</guid>
					<description>Summary body</description>
				</item>
			</channel>
		</rss>
	`;
	const parsed = parseXml(rss) as { feedTitle: string; items: Array<Record<string, unknown>> };
	assertEquals(parsed.items[0].id, 'guid-1');
	assertEquals(parsed.items[0].guid, 'guid-1');
	assertEquals(parsed.items[0].summary, 'Summary body');
	assertEquals(parsed.items[0].description, 'Summary body');

	let sawSignal = false;
	const code = `
		export async function evaluate(_items, host) {
			const res = await host.fetch('https://example.com/feed.xml');
			const parsed = await host.parseXml(res.body);
			const els = await host.queryHtml('<div><p class="hi">Hello</p></div>', '.hi');
			return [{
				createTiddler: {
					title: 'Parsed: ' + parsed.items[0].guid,
					text: els[0].text + ' | ' + parsed.items[0].description,
				},
			}];
		}
	`;
	const out = await runSandboxedWatcher(code, [], 'example.com', {}, {
		timeoutMs: 2000,
		resolveDnsFn: (_, t) => Promise.resolve(t === 'A' ? ['93.184.216.34'] : []),
		fetchFn: (_url, init) => {
			sawSignal = init?.signal instanceof AbortSignal;
			return Promise.resolve(new Response(rss, { status: 200 }));
		},
	});
	assertEquals(sawSignal, true);
	assertEquals(out.results[0].createTiddler?.title, 'Parsed: guid-1');
	assertEquals(out.results[0].createTiddler?.text, 'Hello | Summary body');

	const src = Deno.readTextFileSync('./server/watcher_runner.ts');
	assertEquals(src.includes('allowHost: true'), true);
});

Deno.test('Batch 5 watcher: caps results at 25 and aborts commit if watcher is deleted mid-run', async () => {
	const db = new SQLiteDatastore(':memory:');
	const tok = 'wiki-watcher-cap-123456789012345678';
	db.createWiki(tok);
	const { publicKeyB64Url, privateKey } = await generateEd25519TestKeyPair();
	db.updateWikiWatcherPubKey(tok, publicKeyB64Url);
	const vapid = await getOrCreateVapidKeys(db);

	const code40 = `
		export async function evaluate() {
			return Array.from({ length: 40 }, (_, i) => ({
				itemTitle: 'Item ' + i,
				notify: { title: 'N ' + i },
				createTiddler: { title: 'T ' + i, text: 'body' },
			}));
		}
	`;
	const codeHash40 = await computeCodeHash(code40);
	const sig40 = await signWatcherPayload(privateKey, {
		watcherId: 'w-cap',
		codeHash: codeHash40,
		allowedHosts: '',
		scheduleCron: '* * * * *',
		timezone: 'UTC',
		watchedItems: [],
	});
	db.upsertWatcherModule({
		token: tok,
		watcher_id: 'w-cap',
		code_hash: codeHash40,
		code_source: code40,
		allowed_hosts: '',
		schedule_cron: '* * * * *',
		timezone: 'UTC',
		watched_items: '[]',
		signature: sig40,
	});
	const row40 = db.listWatcherModules(tok)[0];
	const summary40 = await executeWatcherModule(db, row40, vapid, {
		pushFetchFn: () => Promise.resolve(new Response(null, { status: 201 })),
	});
	assertEquals(summary40.ok, true);
	assertEquals(summary40.patchesStaged, 25);
	assertEquals(db.listPendingPatches(tok).length, 25);

	// Deleting watcher mid-run aborts staging patches and sending push notifications
	const codeMidDel = `
		export async function evaluate(_items, host) {
			await host.fetch('https://example.com/slow');
			return [{ notify: { title: 'ShouldNotSend' }, createTiddler: { title: 'Ghost', text: 'nope' } }];
		}
	`;
	const hashDel = await computeCodeHash(codeMidDel);
	const sigDel = await signWatcherPayload(privateKey, {
		watcherId: 'w-del',
		codeHash: hashDel,
		allowedHosts: 'example.com',
		scheduleCron: '* * * * *',
		timezone: 'UTC',
		watchedItems: [],
	});
	db.upsertWatcherModule({
		token: tok,
		watcher_id: 'w-del',
		code_hash: hashDel,
		code_source: codeMidDel,
		allowed_hosts: 'example.com',
		schedule_cron: '* * * * *',
		timezone: 'UTC',
		watched_items: '[]',
		signature: sigDel,
	});
	const rowDel = db.listWatcherModules(tok).find((r) => r.watcher_id === 'w-del')!;
	const summaryDel = await executeWatcherModule(db, rowDel, vapid, {
		resolveDnsFn: (_, t) => Promise.resolve(t === 'A' ? ['93.184.216.34'] : []),
		fetchFn: () => {
			db.deleteWatcherModule(tok, 'w-del');
			return Promise.resolve(new Response('ok', { status: 200 }));
		},
	});
	assertEquals(summaryDel.ok, false);
	assertEquals(summaryDel.patchesStaged, 0);
	assertEquals(db.listPendingPatches(tok).some((p) => p.watcher_id === 'w-del'), false);
});

Deno.test('M5: setState atomicity on 64 KiB overflow and bounded httpCache 64 KiB budget', async () => {
	const utfenc = new TextEncoder();

	// 1. Failed setState exceeding 64 KiB inside try/catch must not corrupt or overwrite valid state
	const atomicCode = `
		export async function evaluate(_items, host) {
			await host.setState('good', 'persisted-value');
			let caughtNewKey = '';
			try {
				await host.setState('oversized', 'x'.repeat(70000));
			} catch (err) {
				caughtNewKey = String(err?.message || err);
			}
			let caughtOverwrite = '';
			try {
				// Multi-byte UTF-8 payload (> 64 KiB in UTF-8 bytes even though < 64k UTF-16 code units)
				await host.setState('good', '\\u{1F525}'.repeat(20000));
			} catch (err) {
				caughtOverwrite = String(err?.message || err);
			}
			const afterGood = await host.getState('good');
			const afterOversized = await host.getState('oversized');
			return [{
				itemTitle: JSON.stringify({ caughtNewKey, caughtOverwrite, afterGood, afterOversized }),
			}];
		}
	`;
	const atomicOut = await runSandboxedWatcher(atomicCode, [], '', {});
	const report = JSON.parse(atomicOut.results[0].itemTitle || '{}');
	assert(report.caughtNewKey.includes('64KB'));
	assert(report.caughtOverwrite.includes('64KB'));
	assertEquals(report.afterGood, 'persisted-value');
	assertEquals(report.afterOversized, undefined);
	assertEquals(atomicOut.nextState.custom?.good, 'persisted-value');
	assertEquals(atomicOut.nextState.custom?.oversized, undefined);
	assert(utfenc.encode(JSON.stringify(atomicOut.nextState)).byteLength <= MAX_STATE_BYTES);

	// 2. httpCache respects the same 64 KiB total UTF-8 budget, pruning oldest entries and ignoring oversized single entries
	const cacheCode = `
		export async function evaluate(_items, host) {
			for (let i = 1; i <= 5; i++) {
				await host.fetch('https://example.com/item/' + i, { cacheKey: 'k' + i });
			}
			// Single entry larger than 64 KiB alone must leave existing httpCache intact
			await host.fetch('https://example.com/huge', { cacheKey: 'huge' });
			return [];
		}
	`;
	const cacheOut = await runSandboxedWatcher(
		cacheCode,
		[],
		'example.com',
		{ custom: { existing: 'keep-me' } },
		{
			resolveDnsFn: (_, t) => Promise.resolve(t === 'A' ? ['93.184.216.34'] : []),
			fetchFn: (input) => {
				const url = String(input);
				if (url.endsWith('/huge')) {
					return Promise.resolve(new Response('ok', { status: 200, headers: { etag: '"' + 'h'.repeat(70000) + '"' } }));
				}
				return Promise.resolve(new Response('ok', { status: 200, headers: { etag: '"' + 'e'.repeat(20000) + '"' } }));
			},
		},
	);
	const totalStateBytes = utfenc.encode(JSON.stringify(cacheOut.nextState)).byteLength;
	assert(totalStateBytes <= MAX_STATE_BYTES, `expected state <= ${MAX_STATE_BYTES}, got ${totalStateBytes}`);
	assertEquals(cacheOut.nextState.custom?.existing, 'keep-me');
	assertEquals(cacheOut.nextState.httpCache?.huge, undefined);
	// Oldest cache entries pruned while newest entries fit within 64 KiB
	assertEquals(cacheOut.nextState.httpCache?.k1, undefined);
	assert(cacheOut.nextState.httpCache?.k5 !== undefined);
});

Deno.test('M5: host.fetch() enforces per-run cap (10) and concurrent cap (2)', async () => {
	assertEquals(MAX_WATCHER_FETCHES_PER_RUN, 10);
	assertEquals(MAX_WATCHER_CONCURRENT_FETCHES, 2);

	// 1. Per-run cap: 10 sequential fetches succeed, 11th rejects
	let perRunFetchCount = 0;
	const perRunCode = `
		export async function evaluate(_items, host) {
			let succeeded = 0;
			let eleventhError = '';
			for (let i = 0; i < 11; i++) {
				try {
					await host.fetch('https://example.com/page/' + i);
					succeeded++;
				} catch (err) {
					eleventhError = String(err?.message || err);
				}
			}
			return [{ itemTitle: JSON.stringify({ succeeded, eleventhError }) }];
		}
	`;
	const perRunOut = await runSandboxedWatcher(perRunCode, [], 'example.com', {}, {
		resolveDnsFn: (_, t) => Promise.resolve(t === 'A' ? ['93.184.216.34'] : []),
		fetchFn: () => {
			perRunFetchCount++;
			return Promise.resolve(new Response('ok', { status: 200 }));
		},
	});
	const perRunSummary = JSON.parse(perRunOut.results[0].itemTitle || '{}');
	assertEquals(perRunSummary.succeeded, MAX_WATCHER_FETCHES_PER_RUN);
	assertEquals(perRunFetchCount, MAX_WATCHER_FETCHES_PER_RUN);
	assert(perRunSummary.eleventhError.includes('maximum host.fetch calls per run'));

	// 2. Concurrent cap: 3 simultaneous fetches allow 2 in-flight and reject the 3rd
	let inFlight = 0;
	let maxInFlight = 0;
	const pendingResolvers: Array<() => void> = [];
	const concurrentCode = `
		export async function evaluate(_items, host) {
			const settled = await Promise.allSettled([
				host.fetch('https://example.com/c1'),
				host.fetch('https://example.com/c2'),
				host.fetch('https://example.com/c3'),
			]);
			return [{
				itemTitle: JSON.stringify(settled.map((s) => ({
					status: s.status,
					reason: s.status === 'rejected' ? String(s.reason?.message || s.reason) : null,
				}))),
			}];
		}
	`;
	const concurrentOut = await runSandboxedWatcher(concurrentCode, [], 'example.com', {}, {
		resolveDnsFn: (_, t) => Promise.resolve(t === 'A' ? ['93.184.216.34'] : []),
		fetchFn: () => {
			inFlight++;
			if (inFlight > maxInFlight) maxInFlight = inFlight;
			return new Promise<Response>((resolve) => {
				const finish = () => {
					inFlight--;
					resolve(new Response('ok', { status: 200 }));
				};
				pendingResolvers.push(finish);
				if (pendingResolvers.length === MAX_WATCHER_CONCURRENT_FETCHES) {
					setTimeout(() => {
						while (pendingResolvers.length > 0) {
							pendingResolvers.shift()!();
						}
					}, 30);
				}
			});
		},
	});
	const settled = JSON.parse(concurrentOut.results[0].itemTitle || '[]') as Array<{
		status: string;
		reason: string | null;
	}>;
	assertEquals(maxInFlight, MAX_WATCHER_CONCURRENT_FETCHES);
	const fulfilledCount = settled.filter((s) => s.status === 'fulfilled').length;
	const rejected = settled.filter((s) => s.status === 'rejected');
	assertEquals(fulfilledCount, MAX_WATCHER_CONCURRENT_FETCHES);
	assertEquals(rejected.length, 1);
	assert(rejected[0].reason?.includes('maximum concurrent host.fetch calls'));
});

Deno.test('M5: sanitizeWatcherError() and executeWatcherModule() redact internal/private IPs in run_watcher and list_watchers', async () => {
	const privateIps = ['10.0.0.5', '169.254.169.254', '192.168.1.1', '::1'];

	// 1. Direct sanitizeWatcherError unit checks
	for (const ip of privateIps) {
		const ssrfSanitized = sanitizeWatcherError(`SSRF blocked resolved IP "${ip}" for host "www.kobo.com"`);
		assertEquals(ssrfSanitized, 'Blocked private or non-public network address');
		assert(!ssrfSanitized.includes(ip));

		const genericSanitized = sanitizeWatcherError(`connect ECONNREFUSED ${ip} while probing host`);
		assert(!genericSanitized.includes(ip), `expected ${ip} to be redacted in "${genericSanitized}"`);
		assert(genericSanitized.includes('[redacted-ip]'));
	}
	assert(!sanitizeWatcherError('failed connecting to [fc00::1] or ::ffff:127.0.0.1').includes('fc00::1'));
	assert(!sanitizeWatcherError('failed connecting to [fc00::1] or ::ffff:127.0.0.1').includes('127.0.0.1'));
	assert(sanitizeWatcherError('a'.repeat(500)).length <= 300);

	// 2. End-to-end via executeWatcherModule, run_watcher, and list_watchers
	const db = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(db, '', '');
	const token = 'wiki-watcher-redact-1234567890123456';
	const authcode = 'redact-auth-1';
	db.createWiki(token, 'Redact Wiki');
	const dev = await registerTestDevice(app, token, authcode);
	const vapid = await app.ensureVapidKeys();

	const { privateKey, publicKeyB64Url } = await generateEd25519TestKeyPair();
	const fetchCode = `
		export async function evaluate(_items, host) {
			await host.fetch('https://www.kobo.com/internal');
			return [];
		}
	`;
	const fetchCodeHash = await computeCodeHash(fetchCode);
	const fetchSig = await signWatcherPayload(privateKey, {
		watcherId: 'w-ssrf',
		codeHash: fetchCodeHash,
		allowedHosts: 'www.kobo.com',
		scheduleCron: '0 12 * * *',
		timezone: 'UTC',
		watchedItems: [],
	});

	const rawIpThrowCode = `
		export async function evaluate() {
			throw new Error('upstream 10.0.0.5 169.254.169.254 192.168.1.1 ::1 refused');
		}
	`;
	const rawIpCodeHash = await computeCodeHash(rawIpThrowCode);
	const rawIpSig = await signWatcherPayload(privateKey, {
		watcherId: 'w-rawip',
		codeHash: rawIpCodeHash,
		allowedHosts: '',
		scheduleCron: '0 12 * * *',
		timezone: 'UTC',
		watchedItems: [],
	});

	const syncResp = await postSignedRpc(app, dev, {
		op: 'sync_watchers',
		token,
		authcode,
		watcherPubKey: publicKeyB64Url,
		watchers: [
			{
				watcherId: 'w-ssrf',
				codeHash: fetchCodeHash,
				codeSource: fetchCode,
				allowedHosts: 'www.kobo.com',
				scheduleCron: '0 12 * * *',
				timezone: 'UTC',
				watchedItems: [],
				signature: fetchSig,
			},
			{
				watcherId: 'w-rawip',
				codeHash: rawIpCodeHash,
				codeSource: rawIpThrowCode,
				allowedHosts: '',
				scheduleCron: '0 12 * * *',
				timezone: 'UTC',
				watchedItems: [],
				signature: rawIpSig,
			},
		],
	});
	assertEquals(syncResp.status, 200);

	// Test executeWatcherModule across each private IPv4 and IPv6 address
	const ssrfRow = db.getWatcherModule(token, 'w-ssrf')!;
	for (const ip of privateIps) {
		const isV6 = ip.includes(':');
		const summary = await executeWatcherModule(db, ssrfRow, vapid, {
			resolveDnsFn: (_, recordType) => Promise.resolve(recordType === (isV6 ? 'AAAA' : 'A') ? [ip] : []),
		});
		assertEquals(summary.ok, false);
		assertEquals(summary.error, 'Blocked private or non-public network address');
		assert(!summary.error?.includes(ip));
		const stored = db.getWatcherModule(token, 'w-ssrf')!;
		assertEquals(stored.last_error, 'Blocked private or non-public network address');
		assert(!stored.last_error?.includes(ip));
	}

	// Test run_watcher and list_watchers RPC responses for SSRF IP and raw IP error redaction
	app.resolveDnsFn = (_, recordType) => Promise.resolve(recordType === 'A' ? ['169.254.169.254'] : []);
	const runSsrfResp = await postSignedRpc(app, dev, {
		op: 'run_watcher',
		token,
		authcode,
		watcherId: 'w-ssrf',
	});
	assertEquals(runSsrfResp.status, 200);
	const runSsrfJson = await runSsrfResp.json();
	assertEquals(runSsrfJson.ok, false);
	assertEquals(runSsrfJson.error, 'Blocked private or non-public network address');
	for (const ip of privateIps) {
		assert(!String(runSsrfJson.error).includes(ip));
	}

	const runRawIpResp = await postSignedRpc(app, dev, {
		op: 'run_watcher',
		token,
		authcode,
		watcherId: 'w-rawip',
	});
	assertEquals(runRawIpResp.status, 200);
	const runRawIpJson = await runRawIpResp.json();
	assertEquals(runRawIpJson.ok, false);
	assert(String(runRawIpJson.error).includes('[redacted-ip]'));
	for (const ip of privateIps) {
		assert(!String(runRawIpJson.error).includes(ip));
	}

	const listResp = await postSignedRpc(app, dev, {
		op: 'list_watchers',
		token,
		authcode,
	});
	assertEquals(listResp.status, 200);
	const listJson = await listResp.json();
	for (const w of listJson.watchers as Array<{ watcherId: string; lastError: string | null }>) {
		assert(typeof w.lastError === 'string' && w.lastError.length > 0);
		for (const ip of privateIps) {
			assert(!w.lastError.includes(ip), `expected ${ip} absent from list_watchers lastError for ${w.watcherId}`);
		}
	}

	db.close(true);
});

Deno.test('M5: run_watcher enforces per-wiki rate limit (>6 manual runs within 60s returns 429 ERATELIMIT with retry-after)', async () => {
	const db = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(db, '', '');
	const tokenA = 'wiki-watcher-rl-a-123456789012345678';
	const tokenB = 'wiki-watcher-rl-b-123456789012345678';
	const authcode = 'rl-auth-1';
	db.createWiki(tokenA, 'Rate Limit Wiki A');
	db.createWiki(tokenB, 'Rate Limit Wiki B');
	const devA = await registerTestDevice(app, tokenA, authcode);
	const devB = await registerTestDevice(app, tokenB, authcode);

	const noopCode = `export async function evaluate() { return []; }`;
	const codeHash = await computeCodeHash(noopCode);
	const registerNoop = async (token: string, dev: Awaited<ReturnType<typeof registerTestDevice>>) => {
		const { privateKey, publicKeyB64Url } = await generateEd25519TestKeyPair();
		const signature = await signWatcherPayload(privateKey, {
			watcherId: 'w-noop',
			codeHash,
			allowedHosts: '',
			scheduleCron: '0 12 * * *',
			timezone: 'UTC',
			watchedItems: [],
		});
		const resp = await postSignedRpc(app, dev, {
			op: 'sync_watchers',
			token,
			authcode,
			watcherPubKey: publicKeyB64Url,
			watchers: [{
				watcherId: 'w-noop',
				codeHash,
				codeSource: noopCode,
				allowedHosts: '',
				scheduleCron: '0 12 * * *',
				timezone: 'UTC',
				watchedItems: [],
				signature,
			}],
		});
		assertEquals(resp.status, 200);
	};

	await registerNoop(tokenA, devA);
	await registerNoop(tokenB, devB);

	// First 6 manual runs within 60s succeed for wiki A
	for (let i = 1; i <= 6; i++) {
		const resp = await postSignedRpc(app, devA, {
			op: 'run_watcher',
			token: tokenA,
			authcode,
			watcherId: 'w-noop',
		});
		assertEquals(resp.status, 200, `expected 200 on manual run #${i}`);
		const json = await resp.json();
		assertEquals(json.ok, true);
	}

	// 7th manual run within 60s returns 429 ERATELIMIT with retry-after header
	const limitedResp = await postSignedRpc(app, devA, {
		op: 'run_watcher',
		token: tokenA,
		authcode,
		watcherId: 'w-noop',
	});
	assertEquals(limitedResp.status, 429);
	const retryAfter = Number(limitedResp.headers.get('retry-after'));
	assert(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
	const limitedJson = await limitedResp.json();
	assertEquals(limitedJson.error, 'ERATELIMIT');

	// Rate limit is scoped per wiki: wiki B is unaffected
	const wikiBResp = await postSignedRpc(app, devB, {
		op: 'run_watcher',
		token: tokenB,
		authcode,
		watcherId: 'w-noop',
	});
	assertEquals(wikiBResp.status, 200);
	assertEquals((await wikiBResp.json()).ok, true);

	db.close(true);
});
