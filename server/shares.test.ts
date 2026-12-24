import { createHash } from 'node:crypto';
import { assert, assertEquals, assertMatch, assertRejects, assertStringIncludes } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { buildShareViewerCsp, renderShareViewerPage, SHARE_VIEWER_SCRIPT_SHA256 } from './pages.ts';
import {
	ConsumedShareRecord,
	CreateShareInput,
	createShareRouteHandlers,
	MAX_SHARE_CIPHERTEXT_BYTES,
	ShareDatastore,
	ShareMetaRecord,
	ShareRateLimiter,
} from './share_routes.ts';
import { pruneExpiredShares, runDailyTombstoneMaintenance } from './scheduler.ts';
import type { Datastore } from './data.d.ts';

type StoredShare = CreateShareInput & {
	view_count: number;
	revoked_at: number | null;
};

class InMemoryShareStore implements ShareDatastore {
	rows = new Map<string, StoredShare>();

	createShare(share: CreateShareInput): void {
		if (this.rows.has(share.share_id)) {
			throw new Error('UNIQUE constraint failed: shared_tiddlers.share_id');
		}
		this.rows.set(share.share_id, {
			...share,
			iv: share.iv.slice(),
			ct: share.ct.slice(),
			owner_meta_iv: share.owner_meta_iv ? share.owner_meta_iv.slice() : null,
			owner_meta_ct: share.owner_meta_ct ? share.owner_meta_ct.slice() : null,
			view_count: 0,
			revoked_at: null,
		});
	}

	getShareMeta(shareId: string, nowMs = Date.now()): ShareMetaRecord | undefined {
		const row = this.rows.get(shareId);
		if (!row) return undefined;
		if (row.revoked_at !== null || row.expires_at <= nowMs) return undefined;
		if (row.max_views !== null && row.max_views !== undefined && row.view_count >= row.max_views) {
			return undefined;
		}
		return {
			share_id: row.share_id,
			token: row.token,
			owner_meta_iv: row.owner_meta_iv,
			owner_meta_ct: row.owner_meta_ct,
			created_at: row.created_at,
			expires_at: row.expires_at,
			max_views: row.max_views ?? null,
			view_count: row.view_count,
			revoked_at: row.revoked_at,
			size_bytes: row.size_bytes,
		};
	}

	fetchAndConsumeShare(shareId: string, nowMs = Date.now()): ConsumedShareRecord | undefined {
		const row = this.rows.get(shareId);
		if (!row) return undefined;
		if (row.revoked_at !== null || row.expires_at <= nowMs) return undefined;
		const maxViews = row.max_views ?? null;
		if (maxViews !== null && row.view_count >= maxViews) return undefined;

		row.view_count += 1;
		const remaining = maxViews !== null ? Math.max(0, maxViews - row.view_count) : null;
		const snapshot: ConsumedShareRecord = {
			share_id: row.share_id,
			token: row.token,
			iv: row.iv.slice(),
			ct: row.ct.slice(),
			owner_meta_iv: row.owner_meta_iv,
			owner_meta_ct: row.owner_meta_ct,
			created_at: row.created_at,
			expires_at: row.expires_at,
			max_views: maxViews,
			view_count: row.view_count,
			remaining_views: remaining,
			revoked_at: row.revoked_at,
			size_bytes: row.size_bytes,
		};
		if (maxViews !== null && row.view_count >= maxViews) {
			this.rows.delete(shareId);
		}
		return snapshot;
	}

	listShares(token: string, nowMs = Date.now()): ShareMetaRecord[] {
		const out: ShareMetaRecord[] = [];
		for (const row of this.rows.values()) {
			if (row.token !== token) continue;
			if (row.revoked_at !== null || row.expires_at <= nowMs) continue;
			if (row.max_views !== null && row.max_views !== undefined && row.view_count >= row.max_views) continue;
			out.push({
				share_id: row.share_id,
				token: row.token,
				owner_meta_iv: row.owner_meta_iv,
				owner_meta_ct: row.owner_meta_ct,
				created_at: row.created_at,
				expires_at: row.expires_at,
				max_views: row.max_views ?? null,
				view_count: row.view_count,
				revoked_at: row.revoked_at,
				size_bytes: row.size_bytes,
			});
		}
		return out;
	}

	revokeShare(token: string, shareId: string): boolean {
		const row = this.rows.get(shareId);
		if (!row || row.token !== token) return false;
		this.rows.delete(shareId);
		return true;
	}

	pruneExpiredShares(nowMs: number): number {
		let pruned = 0;
		for (const [id, row] of this.rows.entries()) {
			if (row.expires_at <= nowMs) {
				this.rows.delete(id);
				pruned++;
			}
		}
		return pruned;
	}
}

type ShareLinkModule = {
	SHARE_MAX_CIPHERTEXT_BYTES: number;
	SHARE_AAD_PREFIX: string;
	generateShareId: () => string;
	generateShareKey: () => { keyBytes: Uint8Array; keyB64Url: string };
	buildShareAad: (shareId: string) => Uint8Array;
	deriveShareMetaKey: (basebits: Uint8Array) => Promise<CryptoKey>;
	sanitizeShareHtml: (html: string) => string;
	buildTiddlerSnapshot: (
		tiddler: Record<string, unknown>,
		opts?: Record<string, unknown>,
	) => Record<string, unknown>;
	encryptShareSnapshot: (params: Record<string, unknown>) => Promise<{
		shareId: string;
		iv: Uint8Array;
		ct: Uint8Array;
		ivB64: string;
		ctB64: string;
		keyB64Url: string;
		sizeBytes: number;
	}>;
	decryptShareSnapshot: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
	encryptOwnerShareMeta: (
		key: CryptoKey,
		meta: Record<string, unknown>,
	) => Promise<{ iv: Uint8Array; ct: Uint8Array; ivB64: string; ctB64: string }>;
	decryptOwnerShareMeta: (
		key: CryptoKey,
		iv: string | Uint8Array,
		ct: string | Uint8Array,
	) => Promise<Record<string, unknown>>;
	buildShareUrl: (baseUrl: string, shareId: string, keyB64Url: string) => string;
	parseShareFragment: (hash: string) => string | null;
};

async function loadShareLinkModule(): Promise<ShareLinkModule> {
	const src = await Deno.readTextFile(new URL('../plugins/tiddlypwa/share_link.js', import.meta.url));
	const mod = { exports: {} as ShareLinkModule };
	const fn = new Function('module', 'exports', src);
	fn(mod, mod.exports);
	return mod.exports;
}

Deno.test('share viewer page: strict CSP hash matches inline script and enforces sandbox + fragment scrubbing', () => {
	const html = renderShareViewerPage({
		shareId: 'AbCdEfGhIjKlMnOpQrStUv',
		expiresAt: 1_800_000_000_000,
		maxViews: 1,
	});

	const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
	assert(scriptMatch, 'Expected inline <script> block in viewer HTML');
	const actualSha256 = createHash('sha256').update(scriptMatch[1], 'utf8').digest('base64');
	assertEquals(actualSha256, SHARE_VIEWER_SCRIPT_SHA256);

	const csp = buildShareViewerCsp();
	assertStringIncludes(csp, "default-src 'none'");
	assertStringIncludes(csp, `script-src 'sha256-${actualSha256}'`);
	assert(!csp.includes("script-src 'unsafe-inline'"), 'script-src must not allow unsafe-inline');
	assertStringIncludes(csp, "frame-src 'self'");
	assertStringIncludes(csp, "connect-src 'self'");
	assertStringIncludes(csp, 'img-src data: blob:');
	assertStringIncludes(csp, "base-uri 'none'");
	assertStringIncludes(csp, "form-action 'none'");
	assertStringIncludes(csp, "frame-ancestors 'none'");

	// Verify #k= extraction and history.replaceState occur before fetch()
	const scriptBody = scriptMatch[1];
	const replaceIdx = scriptBody.indexOf('history.replaceState');
	const fetchIdx = scriptBody.indexOf('await fetch(apiUrl');
	assert(replaceIdx > 0 && fetchIdx > 0 && replaceIdx < fetchIdx, 'Must scrub #k= before fetching ciphertext');

	// Verify click-to-decrypt gate is visible for maxViews === 1
	assertMatch(html, /<section id="gate" class="card gate"\s*>/);
	assertStringIncludes(html, 'id="decrypt-btn"');
	assertStringIncludes(html, '<iframe id="note-frame" sandbox="" referrerpolicy="no-referrer"');

	// Verify click-to-decrypt gate is hidden for non-one-time shares
	const unlimitedHtml = renderShareViewerPage({
		shareId: 'AbCdEfGhIjKlMnOpQrStUv',
		expiresAt: 1_800_000_000_000,
		maxViews: null,
	});
	assertMatch(unlimitedHtml, /<section id="gate" class="card gate"\s+hidden>/);
});

Deno.test('share routes: viewer headers, non-consuming GET /s/:shareId, and atomic burn-after-read', async () => {
	const store = new InMemoryShareStore();
	let nowMs = 1_700_000_000_000;
	const handlers = createShareRouteHandlers({
		db: store,
		nowMs: () => nowMs,
		rateLimiter: new ShareRateLimiter(10, 60_000),
	});

	const shareId = 'BurnAfterReadShare1234';
	const iv = new Uint8Array(12).fill(7);
	const ct = new Uint8Array(64).fill(9);

	const createResp = handlers.handleRpc('share_create', 'wiki-token-1', {
		shareId,
		iv: encodeBase64(iv),
		ct: encodeBase64(ct),
		ttlSeconds: 3600,
		maxViews: 1,
	})!;
	assertEquals(createResp.status, 201);

	// Link preview bots hitting GET /s/:shareId multiple times must NOT burn the share
	for (let i = 0; i < 3; i++) {
		const viewResp = handlers.handleHttp(new Request(`https://example.test/s/${shareId}`))!;
		assertEquals(viewResp.status, 200);
		assertEquals(viewResp.headers.get('referrer-policy'), 'no-referrer');
		assertEquals(viewResp.headers.get('cache-control'), 'no-store');
		assertEquals(viewResp.headers.get('x-robots-tag'), 'noindex, nofollow');
		assertEquals(viewResp.headers.get('x-frame-options'), 'DENY');
		assertEquals(viewResp.headers.get('cross-origin-opener-policy'), 'same-origin');
		assertStringIncludes(viewResp.headers.get('content-security-policy') || '', "default-src 'none'");
	}

	// First POST /api/shares/:shareId consumes the single view and returns ciphertext
	const apiResp1 = handlers.handleHttp(
		new Request(`https://example.test/api/shares/${shareId}`, { method: 'POST' }),
	)!;
	assertEquals(apiResp1.status, 200);
	assertEquals(apiResp1.headers.get('cache-control'), 'no-store');
	assertEquals(apiResp1.headers.get('referrer-policy'), 'no-referrer');
	const body1 = await apiResp1.json();
	assertEquals(body1.shareId, shareId);
	assertEquals(body1.iv, encodeBase64(iv));
	assertEquals(body1.ct, encodeBase64(ct));
	assertEquals(body1.remainingViews, 0);

	// Second POST /api/shares/:shareId returns 404 (burned)
	const apiResp2 = handlers.handleHttp(
		new Request(`https://example.test/api/shares/${shareId}`, { method: 'POST' }),
	)!;
	assertEquals(apiResp2.status, 404);

	// Viewer also returns 404 once burned
	const viewAfterBurn = handlers.handleHttp(new Request(`https://example.test/s/${shareId}`))!;
	assertEquals(viewAfterBurn.status, 404);

	nowMs += 1000;
});

Deno.test('share routes: expiry, revoke, 4 MiB cap, zero plaintext check, and per-IP rate limiting', async () => {
	const store = new InMemoryShareStore();
	let nowMs = 1_700_000_000_000;
	const handlers = createShareRouteHandlers({
		db: store,
		nowMs: () => nowMs,
		maxActiveSharesPerWiki: 2,
		rateLimiter: new ShareRateLimiter(2, 60_000),
		trustProxyHeaders: true,
	});

	const ivB64 = encodeBase64(new Uint8Array(12).fill(1));
	const smallCtB64 = encodeBase64(new Uint8Array(32).fill(2));

	// Reject plaintext fields on share_create
	const plainResp = handlers.handleRpc('share_create', 'wiki-1', {
		shareId: 'PlaintextRejectShare12',
		iv: ivB64,
		ct: smallCtB64,
		title: 'Leaked Secret Title',
	})!;
	assertEquals(plainResp.status, 400);

	// Reject > 4 MiB ciphertext with 413 ETOOLARGE
	const oversizedCt = new Uint8Array(MAX_SHARE_CIPHERTEXT_BYTES + 1);
	const tooLargeResp = handlers.handleRpc('share_create', 'wiki-1', {
		shareId: 'OversizedShareId123456',
		iv: ivB64,
		ct: encodeBase64(oversizedCt),
	})!;
	assertEquals(tooLargeResp.status, 413);
	assertEquals((await tooLargeResp.json()).error, 'ETOOLARGE');

	// Create 2 valid shares (maxActiveSharesPerWiki = 2)
	const r1 = handlers.handleRpc('share_create', 'wiki-1', {
		shareId: 'ExpiringShareId1234567',
		iv: ivB64,
		ct: smallCtB64,
		ttlSeconds: 300,
	})!;
	assertEquals(r1.status, 201);

	const r2 = handlers.handleRpc('share_create', 'wiki-1', {
		shareId: 'RevokableShareId123456',
		iv: ivB64,
		ct: smallCtB64,
		ttlSeconds: 3600,
	})!;
	assertEquals(r2.status, 201);

	// Third active share hits per-wiki cap (429 ELIMIT)
	const r3 = handlers.handleRpc('share_create', 'wiki-1', {
		shareId: 'OverLimitShareId123456',
		iv: ivB64,
		ct: smallCtB64,
		ttlSeconds: 3600,
	})!;
	assertEquals(r3.status, 429);
	assertEquals((await r3.json()).error, 'ELIMIT');

	// List shares
	const listResp = handlers.handleRpc('share_list', 'wiki-1', {})!;
	assertEquals(listResp.status, 200);
	assertEquals((await listResp.json()).shares.length, 2);

	// Per-IP rate limit on POST /api/shares/:shareId (limit = 2 per 60s)
	const reqIpA = () =>
		new Request('https://example.test/api/shares/RevokableShareId123456', {
			method: 'POST',
			headers: { 'x-forwarded-for': '203.0.113.10' },
		});
	const reqIpB = () =>
		new Request('https://example.test/api/shares/RevokableShareId123456', {
			method: 'POST',
			headers: { 'x-forwarded-for': '203.0.113.20' },
		});
	assertEquals(handlers.handleHttp(reqIpA())!.status, 200);
	assertEquals(handlers.handleHttp(reqIpA())!.status, 200);
	const limited = handlers.handleHttp(reqIpA())!;
	assertEquals(limited.status, 429);
	assertEquals((await limited.json()).error, 'ERATELIMIT');
	assert(Number(limited.headers.get('retry-after')) >= 1);
	// Different IP is unaffected
	assertEquals(handlers.handleHttp(reqIpB())!.status, 200);

	// Revoke share immediately invalidates it
	const revResp = handlers.handleRpc('share_revoke', 'wiki-1', { shareId: 'RevokableShareId123456' })!;
	assertEquals(revResp.status, 200);
	assertEquals((await revResp.json()).revoked, true);
	assertEquals(handlers.handleHttp(reqIpB())!.status, 404);

	// Advance past expiry of first share (300s)
	nowMs += 301_000;
	assertEquals(handlers.handleHttp(new Request('https://example.test/s/ExpiringShareId1234567'))!.status, 404);
	assertEquals(
		handlers.handleHttp(new Request('https://example.test/api/shares/ExpiringShareId1234567', { method: 'POST' }))!
			.status,
		404,
	);
});

Deno.test('scheduler: pruneExpiredShares and runDailyTombstoneMaintenance prune expired shares', () => {
	const store = new InMemoryShareStore();
	const nowMs = 1_700_000_000_000;
	store.createShare({
		share_id: 'ExpiredShareId12345678',
		token: 'wiki-1',
		iv: new Uint8Array(12),
		ct: new Uint8Array(16),
		created_at: nowMs - 10_000,
		expires_at: nowMs - 1,
		max_views: null,
		size_bytes: 16,
	});
	store.createShare({
		share_id: 'ActiveShareId123456789',
		token: 'wiki-1',
		iv: new Uint8Array(12),
		ct: new Uint8Array(16),
		created_at: nowMs,
		expires_at: nowMs + 60_000,
		max_views: null,
		size_bytes: 16,
	});

	const mockDb = {
		stripExpiredTrashPayloads: () => 2,
		pruneTombstones: () => 3,
		pruneExpiredShares: (ts: number) => store.pruneExpiredShares(ts),
		runMaintenance: () => ({ prunedPatches: 1 }),
	} as unknown as Datastore;

	const maint = runDailyTombstoneMaintenance(mockDb, nowMs);
	assertEquals(maint.strippedTrash, 2);
	assertEquals(maint.prunedTombstones, 3);
	assertEquals(maint.prunedShares, 1);
	assertEquals(maint.prunedPatches, 1);
	assertEquals(store.rows.size, 1);
	assertEquals(pruneExpiredShares(mockDb, nowMs + 60_001), 1);
	assertEquals(store.rows.size, 0);
});

Deno.test('share_link.js: AES-GCM-256 + AAD round-trip, AAD mismatch rejection, 4 MiB cap, and shareMetaKey', async () => {
	const shareLink = await loadShareLinkModule();

	// Short snapshot + >512B gzipped snapshot round-trip
	const longBody = '<p>' + 'Hello encrypted world! '.repeat(60) + '</p>';
	const snapshot = shareLink.buildTiddlerSnapshot(
		{
			title: 'Secret Recipe',
			text: 'Mix flour and water.',
			type: 'text/vnd.tiddlywiki',
			tags: ['private', 'cooking'],
			modified: '2026-11-28T18:00:00Z',
		},
		{ renderedHtml: longBody, includeTags: false },
	);
	assertEquals(snapshot.tags, undefined, 'Tags must be omitted by default');

	const enc = await shareLink.encryptShareSnapshot({ snapshot });
	assert(enc.shareId.length >= 16);
	assertEquals(enc.iv.byteLength, 12);

	const dec = await shareLink.decryptShareSnapshot({
		shareId: enc.shareId,
		iv: enc.ivB64,
		ct: enc.ctB64,
		keyB64Url: enc.keyB64Url,
	});
	assertEquals(dec.title, 'Secret Recipe');
	assertEquals(dec.html, longBody);

	// AAD mismatch (different shareId) MUST fail decryption
	await assertRejects(() =>
		shareLink.decryptShareSnapshot({
			shareId: shareLink.generateShareId(),
			iv: enc.ivB64,
			ct: enc.ctB64,
			keyB64Url: enc.keyB64Url,
		})
	);

	// Wrong key MUST fail decryption
	const otherKey = shareLink.generateShareKey();
	await assertRejects(() =>
		shareLink.decryptShareSnapshot({
			shareId: enc.shareId,
			iv: enc.ivB64,
			ct: enc.ctB64,
			keyB64Url: otherKey.keyB64Url,
		})
	);

	// 4 MiB ciphertext cap enforcement
	await assertRejects(
		() =>
			shareLink.encryptShareSnapshot({
				snapshot: { title: 'Too Big', text: 'x'.repeat(2048) },
				compress: false,
				maxCiphertextBytes: 1024,
			}),
		Error,
		'exceeds',
	);

	// shareMetaKey owner metadata encryption round-trip
	const basebits = new Uint8Array(32).fill(42);
	const shareMetaKey = await shareLink.deriveShareMetaKey(basebits);
	const encMeta = await shareLink.encryptOwnerShareMeta(shareMetaKey, {
		title: 'Secret Recipe',
		createdAt: 1_700_000_000_000,
		expiresAt: 1_700_604_800_000,
		maxViews: 1,
	});
	const decMeta = await shareLink.decryptOwnerShareMeta(shareMetaKey, encMeta.ivB64, encMeta.ctB64);
	assertEquals(decMeta.title, 'Secret Recipe');
	assertEquals(decMeta.maxViews, 1);

	// URL fragment assembly & parsing
	const url = shareLink.buildShareUrl('https://wiki.example.com/notes', enc.shareId, enc.keyB64Url);
	assertStringIncludes(url, `/notes/s/${enc.shareId}#k=${enc.keyB64Url}`);
	const parsedHash = new URL(url).hash;
	assertEquals(shareLink.parseShareFragment(parsedHash), enc.keyB64Url);
});

Deno.test('share_link.js: allowlist HTML sanitizer blocks XSS payloads while keeping safe formatting', async () => {
	const shareLink = await loadShareLinkModule();

	const dirty = [
		'<h1>Note Title</h1>',
		'<p onclick="alert(1)" style="color:red">Safe text</p>',
		'<script>window.parent.indexedDB.databases()</script>',
		'<iframe src="https://evil.example/x"></iframe>',
		'<img src="x" onerror="alert(2)">',
		'<svg onload="alert(3)"><script>alert(4)</script></svg>',
		'<a href="javascript:alert(5)">Bad Link</a>',
		'<a href="https://example.com/docs" onmouseover="evil()">Good Link</a>',
		'<form action="https://evil.example"><input name="x"></form>',
		'<img src="data:image/svg+xml;base64,PHN2Zz4=" alt="badsvg">',
		'<img src="data:image/png;base64,iVBORw0KGgo=" alt="goodpng">',
	].join('');

	const clean = shareLink.sanitizeShareHtml(dirty);
	assert(!clean.includes('<script'), 'Must strip <script>');
	assert(!clean.includes('<iframe'), 'Must strip <iframe>');
	assert(!clean.includes('<svg'), 'Must strip <svg>');
	assert(!clean.includes('<form'), 'Must strip <form>');
	assert(!clean.includes('onerror'), 'Must strip onerror');
	assert(!clean.includes('onclick'), 'Must strip onclick');
	assert(!clean.includes('onmouseover'), 'Must strip onmouseover');
	assert(!clean.includes('javascript:'), 'Must strip javascript: URLs');
	assert(!clean.includes('data:image/svg+xml'), 'Must strip SVG data URIs');
	assert(!clean.includes('style='), 'Must strip style attribute');

	assertStringIncludes(clean, '<h1>Note Title</h1>');
	assertStringIncludes(clean, '<p>Safe text</p>');
	assertStringIncludes(clean, 'href="https://example.com/docs"');
	assertStringIncludes(clean, 'rel="noopener noreferrer"');
	assertStringIncludes(clean, 'src="data:image/png;base64,iVBORw0KGgo="');
});

Deno.test('sw.js: excludes /s/ and /api/shares/ from Service Worker cache interception', async () => {
	const swSrc = await Deno.readTextFile(new URL('../output/plugins/tiddlypwa/sw.js', import.meta.url));
	assert(/!url\.pathname\.includes\(['"]\/s\/['"]\)/.test(swSrc));
	assert(/!url\.pathname\.includes\(['"]\/api\/shares\/['"]\)/.test(swSrc));
});

Deno.test('share_link.js: concurrent multi-chunk gzipped UTF-8 snapshot decryptions do not corrupt each other', async () => {
	const shareLink = await loadShareLinkModule();
	const alphabet = Array.from('日日本語の共有メモαβγ🚀✨🔧📦🧩🎨⚡🔥💡🎉ÄÖÜéèêë');
	const makeBody = (seed: number, len: number): string => {
		let s = seed >>> 0;
		let out = '<p>' + 'b'.repeat(seed % 4);
		for (let i = 0; i < len; i++) {
			s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
			out += alphabet[s % alphabet.length];
		}
		return out + '</p>';
	};
	const bodies = Array.from({ length: 6 }, (_, i) => makeBody(i + 301, 14000));
	const encrypted = await Promise.all(
		bodies.map((html, i) => {
			const snap = shareLink.buildTiddlerSnapshot(
				{ title: `Shared Note ${i}`, text: '', type: 'text/vnd.tiddlywiki' },
				{ renderedHtml: html, includeTags: false },
			);
			return shareLink.encryptShareSnapshot({ snapshot: snap });
		}),
	);

	const origStream = Blob.prototype.stream;
	Blob.prototype.stream = function () {
		const bufPromise = this.arrayBuffer();
		return new ReadableStream<Uint8Array<ArrayBuffer>>({
			async start(controller) {
				const buf = new Uint8Array(await bufPromise);
				for (let off = 0; off < buf.byteLength; off += 4096) {
					controller.enqueue(buf.slice(off, Math.min(off + 4096, buf.byteLength)));
					await new Promise((r) => setTimeout(r, 0));
				}
				controller.close();
			},
		});
	};
	try {
		const decrypted = await Promise.all(
			encrypted.map((enc) =>
				shareLink.decryptShareSnapshot({
					shareId: enc.shareId,
					iv: enc.ivB64,
					ct: enc.ctB64,
					keyB64Url: enc.keyB64Url,
				})
			),
		);
		for (let i = 0; i < bodies.length; i++) {
			assertEquals(
				decrypted[i].html,
				bodies[i],
				`Share snapshot ${i} corrupted during concurrent gzip decompression`,
			);
		}
	} finally {
		Blob.prototype.stream = origStream;
	}
});

Deno.test('Phase 3 M2: GET and HEAD /s/:shareId enforce ShareRateLimiter with 429 and retry-after', () => {
	const store = new InMemoryShareStore();
	const nowMs = 1_700_000_000_000;
	const handlers = createShareRouteHandlers({
		db: store,
		nowMs: () => nowMs,
		rateLimiter: new ShareRateLimiter(3, 60_000),
		trustProxyHeaders: true,
	});

	const shareId = 'ViewerThrottleShare001';
	const createResp = handlers.handleRpc('share_create', 'wiki-throttle-1', {
		shareId,
		iv: encodeBase64(new Uint8Array(12).fill(3)),
		ct: encodeBase64(new Uint8Array(32).fill(4)),
		ttlSeconds: 3600,
	})!;
	assertEquals(createResp.status, 201);

	const makeReq = (method: 'GET' | 'HEAD', ip: string) =>
		new Request(`https://example.test/s/${shareId}`, {
			method,
			headers: { 'x-forwarded-for': ip },
		});

	// 3 requests from IP A succeed (mix of GET and HEAD)
	assertEquals(handlers.handleHttp(makeReq('GET', '203.0.113.55'))!.status, 200);
	assertEquals(handlers.handleHttp(makeReq('HEAD', '203.0.113.55'))!.status, 200);
	assertEquals(handlers.handleHttp(makeReq('GET', '203.0.113.55'))!.status, 200);

	// 4th (GET) and 5th (HEAD) from IP A return 429 with retry-after
	const limitedGet = handlers.handleHttp(makeReq('GET', '203.0.113.55'))!;
	assertEquals(limitedGet.status, 429);
	assert(Number(limitedGet.headers.get('retry-after')) >= 1);

	const limitedHead = handlers.handleHttp(makeReq('HEAD', '203.0.113.55'))!;
	assertEquals(limitedHead.status, 429);
	assert(Number(limitedHead.headers.get('retry-after')) >= 1);
	assertEquals(limitedHead.body, null);

	// Independent IP B is not throttled
	assertEquals(handlers.handleHttp(makeReq('GET', '203.0.113.56'))!.status, 200);
	assertEquals(handlers.handleHttp(makeReq('HEAD', '203.0.113.56'))!.status, 200);
});

Deno.test('Phase 3 H9: POST /api/shares/:missing or expired returns 404 ENOTFOUND with zero fetchAndConsumeShare calls', async () => {
	const store = new InMemoryShareStore();
	const nowMs = 1_700_000_000_000;
	const expiredShareId = 'ExpiredNoWriteLock0001';
	const activeShareId = 'ActiveShareConsumes001';

	store.createShare({
		share_id: expiredShareId,
		token: 'wiki-readonly-check',
		iv: new Uint8Array(12).fill(5),
		ct: new Uint8Array(32).fill(6),
		created_at: nowMs - 10_000,
		expires_at: nowMs - 1,
		max_views: 5,
		size_bytes: 32,
	});
	store.createShare({
		share_id: activeShareId,
		token: 'wiki-readonly-check',
		iv: new Uint8Array(12).fill(5),
		ct: new Uint8Array(32).fill(6),
		created_at: nowMs,
		expires_at: nowMs + 60_000,
		max_views: 2,
		size_bytes: 32,
	});

	let consumeCalls = 0;
	const origConsume = store.fetchAndConsumeShare.bind(store);
	store.fetchAndConsumeShare = (id: string, ts?: number) => {
		consumeCalls++;
		return origConsume(id, ts);
	};

	const handlers = createShareRouteHandlers({
		db: store,
		nowMs: () => nowMs,
		rateLimiter: new ShareRateLimiter(100, 60_000),
	});

	// Non-existent shareId -> 404 ENOTFOUND without acquiring write lock
	const missingResp = handlers.handleHttp(
		new Request('https://example.test/api/shares/MissingShareId12345678', { method: 'POST' }),
	)!;
	assertEquals(missingResp.status, 404);
	assertEquals(await missingResp.json(), { error: 'ENOTFOUND' });
	assertEquals(consumeCalls, 0);

	// Expired shareId -> 404 ENOTFOUND without acquiring write lock
	const expiredResp = handlers.handleHttp(
		new Request(`https://example.test/api/shares/${expiredShareId}`, { method: 'POST' }),
	)!;
	assertEquals(expiredResp.status, 404);
	assertEquals(await expiredResp.json(), { error: 'ENOTFOUND' });
	assertEquals(consumeCalls, 0);

	// Malformed shareId -> 404 ENOTFOUND without acquiring write lock
	const badFormatResp = handlers.handleHttp(
		new Request('https://example.test/api/shares/short', { method: 'POST' }),
	)!;
	assertEquals(badFormatResp.status, 404);
	assertEquals(await badFormatResp.json(), { error: 'ENOTFOUND' });
	assertEquals(consumeCalls, 0);

	// Active share DOES invoke fetchAndConsumeShare exactly once
	const activeResp = handlers.handleHttp(
		new Request(`https://example.test/api/shares/${activeShareId}`, { method: 'POST' }),
	)!;
	assertEquals(activeResp.status, 200);
	assertEquals(consumeCalls, 1);
});

Deno.test('M6: GET /api/shares/:shareId returns 405 Allow: POST without consuming one-time share view', async () => {
	const store = new InMemoryShareStore();
	const nowMs = 1_700_000_000_000;
	const shareId = 'OneTimeMethodGuard1234';
	const iv = new Uint8Array(12).fill(4);
	const ct = new Uint8Array(48).fill(8);

	const handlers = createShareRouteHandlers({
		db: store,
		nowMs: () => nowMs,
		rateLimiter: new ShareRateLimiter(10, 60_000),
	});
	const createResp = handlers.handleRpc('share_create', 'wiki-method-guard', {
		shareId,
		iv: encodeBase64(iv),
		ct: encodeBase64(ct),
		ttlSeconds: 3600,
		maxViews: 1,
	})!;
	assertEquals(createResp.status, 201);

	// GET (and HEAD) must be rejected with 405 Allow: POST and MUST NOT burn the single view
	const getResp = handlers.handleHttp(new Request(`https://example.test/api/shares/${shareId}`, { method: 'GET' }))!;
	assertEquals(getResp.status, 405);
	assertEquals(getResp.headers.get('allow'), 'POST');
	assertEquals(getResp.headers.get('cache-control'), 'no-store');
	assertEquals(store.getShareMeta(shareId, nowMs)?.view_count, 0);

	const headResp = handlers.handleHttp(
		new Request(`https://example.test/api/shares/${shareId}`, { method: 'HEAD' }),
	)!;
	assertEquals(headResp.status, 405);
	assertEquals(headResp.headers.get('allow'), 'POST');
	assertEquals(store.getShareMeta(shareId, nowMs)?.view_count, 0);

	// Subsequent POST consumes the single view and returns 200 ciphertext
	const postResp = handlers.handleHttp(
		new Request(`https://example.test/api/shares/${shareId}`, { method: 'POST' }),
	)!;
	assertEquals(postResp.status, 200);
	const postBody = await postResp.json();
	assertEquals(postBody.shareId, shareId);
	assertEquals(postBody.iv, encodeBase64(iv));
	assertEquals(postBody.ct, encodeBase64(ct));
	assertEquals(postBody.remainingViews, 0);

	// Next POST returns 404 (view is now burned)
	const burnedResp = handlers.handleHttp(
		new Request(`https://example.test/api/shares/${shareId}`, { method: 'POST' }),
	)!;
	assertEquals(burnedResp.status, 404);
});

Deno.test('Phase 3 H1: ShareRateLimiter resists 10,001-IP eviction flood and keeps blocked IP blocked', () => {
	const limiter = new ShareRateLimiter(3, 60_000, 10_000);
	const nowMs = 1_700_000_000_000;
	const victimIp = '198.51.100.77';

	// Exhaust victimIp quota
	for (let i = 0; i < 3; i++) {
		assertEquals(limiter.check(victimIp, nowMs).allowed, true);
	}
	const blockedBefore = limiter.check(victimIp, nowMs);
	assertEquals(blockedBefore.allowed, false);
	assert(blockedBefore.retryAfterSeconds >= 1);

	// Flood with 10,001 distinct single-hit IPs (> maxKeys = 10,000)
	for (let i = 1; i <= 10_001; i++) {
		const b = (i >> 8) & 255;
		const c = i & 255;
		const floodIp = `10.${b}.${c}.1`;
		limiter.check(floodIp, nowMs);
	}

	// Victim IP MUST remain blocked
	const blockedAfter = limiter.check(victimIp, nowMs);
	assertEquals(blockedAfter.allowed, false);
	assert(blockedAfter.retryAfterSeconds >= 1);
});
