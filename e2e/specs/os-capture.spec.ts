import { deflateRawSync } from 'node:zlib';
import {
	expect,
	getTiddler,
	openWikiSession,
	putTiddler,
	startTestServer,
	test,
	unlockFreshWiki,
	unlockPrompt,
	verifyTiddlerCommittedInIdb,
	waitForAppCached,
	waitForLocalWriteCommitted,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
	waitForWikiReady,
} from '../harness/index.ts';

function toBase64Url(buf: Uint8Array): string {
	return Buffer.from(buf)
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
}

function encodeClipzPayload(payload: Record<string, unknown>): string {
	const jsonBytes = Buffer.from(JSON.stringify(payload), 'utf8');
	const compressed = deflateRawSync(jsonBytes);
	return toBase64Url(compressed);
}

// Minimal valid 1x1 transparent PNG bytes
const SAMPLE_PNG_BASE64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test.describe('Wave 3: OS Integration, Virtual Manifest & Frictionless Capture', () => {
	test('serves generic ZK manifest.webmanifest from server and personalized SW-cached override after unlock @smoke', async ({ page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('os-manifest');
		const passphrase = 'os-manifest-passphrase-2026!';
		const manifestUrl = new URL('./manifest.webmanifest', wiki.url).href;

		// 1. Direct server request before unlock must return generic zero-knowledge fallback manifest
		const serverResp = await page.request.get(manifestUrl);
		expect(serverResp.status()).toBe(200);
		expect(serverResp.headers()['content-type'] ?? '').toContain('application/manifest+json');

		const serverManifest = await serverResp.json();
		expect(serverManifest.name).toBe('TiddlyPWA');
		expect(serverManifest.launch_handler).toBeTruthy();
		expect(Array.isArray(serverManifest.shortcuts)).toBe(true);
		expect(serverManifest.shortcuts.length).toBeGreaterThanOrEqual(3);
		expect(serverManifest.share_target?.method).toBe('POST');
		expect(serverManifest.share_target?.enctype).toBe('multipart/form-data');
		expect(Array.isArray(serverManifest.file_handlers)).toBe(true);
		expect(serverManifest.file_handlers.length).toBeGreaterThanOrEqual(1);

		// 2. Unlock wiki, wait for SW control, customize $:/SiteTitle, and verify SW serves personalized manifest
		await unlockFreshWiki(page, wiki, passphrase);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		await putTiddler(page, {
			title: '$:/SiteTitle',
			text: 'My Private Capture Wiki',
		});

		await expect.poll(async () => {
			return await page.evaluate(async () => {
				const res = await fetch('./manifest.webmanifest', { cache: 'no-store' });
				if (!res.ok) return '';
				const data = await res.json();
				return data?.name ?? '';
			});
		}).toBe('My Private Capture Wiki');

		// 3. Server-side manifest remains zero-knowledge (generic 'TiddlyPWA')
		const serverRespAfter = await page.request.get(manifestUrl);
		expect(serverRespAfter.status()).toBe(200);
		const serverManifestAfter = await serverRespAfter.json();
		expect(serverManifestAfter.name).toBe('TiddlyPWA');
	});

	test('POST Share Target v2 stages image blob across locked boot and drains binary blob after unlock @smoke', async ({ page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('os-share-v2');
		const passphrase = 'os-share-v2-passphrase-2026!';

		await unlockFreshWiki(page, wiki, passphrase, { remember: false });
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Reload so the vault is locked when the OS Share Target POST arrives
		await page.goto(wiki.url, { waitUntil: 'domcontentloaded' });
		await expect(page.locator('#tiddlypwa-password')).toBeVisible({ timeout: 30_000 });

		// Submit a real multipart/form-data POST form to ./share-target while locked so SW intercepts,
		// stages the image + metadata into IDB, and returns 303 See Other to app.html?share-target=2&captureId=...
		await page.evaluate((pngBase64) => {
			const bin = atob(pngBase64);
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
			const file = new File([bytes], 'shared-photo.png', { type: 'image/png' });
			const dt = new DataTransfer();
			dt.items.add(file);

			const form = document.createElement('form');
			form.method = 'POST';
			form.action = './share-target';
			form.enctype = 'multipart/form-data';

			const addField = (name: string, value: string) => {
				const input = document.createElement('input');
				input.type = 'hidden';
				input.name = name;
				input.value = value;
				form.appendChild(input);
			};
			addField('title', 'Shared Photo Note');
			addField('text', 'Captured from OS share sheet while locked.');
			addField('url', 'https://example.org/shared-photo');

			const fileInput = document.createElement('input');
			fileInput.type = 'file';
			fileInput.name = 'media';
			fileInput.files = dt.files;
			form.appendChild(fileInput);

			document.body.appendChild(form);
			form.submit();
		}, SAMPLE_PNG_BASE64);
		await page.waitForURL(/share-target=2/, { timeout: 20_000 });

		// Page reloaded into locked state after 303 redirect; unlock now
		await unlockPrompt(page, passphrase);
		await waitForWikiReady(page);

		// Drained note tiddler and binary attachment tiddler must be present in $tw.wiki
		await expect.poll(async () => (await getTiddler(page, 'Shared Photo Note'))?.text ?? '').toContain(
			'Captured from OS share sheet while locked.',
		);
		const noteTiddler = await getTiddler(page, 'Shared Photo Note');
		expect(noteTiddler?.text).toContain('https://example.org/shared-photo');
		expect(noteTiddler?.text).toContain('[img[Shared/Attachments/shared-photo.png]]');

		const attachmentTiddler = await getTiddler(page, 'Shared/Attachments/shared-photo.png');
		expect(attachmentTiddler).not.toBeNull();
		expect(attachmentTiddler?.type).toBe('image/png');
		expect(typeof attachmentTiddler?._canonical_uri).toBe('string');
		expect(String(attachmentTiddler?._canonical_uri)).toMatch(/^blob:/);
	});

	test('?action=journal shortcut scrubs URL while locked and opens/creates today journal after unlock', async ({ page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('os-journal');
		const passphrase = 'os-journal-passphrase-2026!';

		await unlockFreshWiki(page, wiki, passphrase, { remember: false });
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		await page.goto(`${wiki.url}?action=journal`, { waitUntil: 'domcontentloaded' });
		await expect(page.locator('#tiddlypwa-password')).toBeVisible({ timeout: 30_000 });

		// ?action=journal must be scrubbed early before unlock
		expect(new URL(page.url()).searchParams.has('action')).toBe(false);

		await unlockPrompt(page, passphrase);
		await waitForWikiReady(page);

		const expectedJournalTitle = await page.evaluate(() => {
			const tw = globalThis.$tw!;
			const fmt = tw.wiki.getTiddlerText('$:/config/TiddlyPWA/Capture/JournalFormat') ||
				tw.wiki.getTiddlerText('$:/config/NewJournal/Title') ||
				'YYYY-0MM-0DD';
			return tw.utils.formatDateString(new Date(), fmt.trim());
		});

		await expect.poll(async () => {
			const tid = await getTiddler(page, expectedJournalTitle);
			return Boolean(tid);
		}).toBe(true);

		await expect.poll(async () => {
			return await page.evaluate((title) => {
				const list = globalThis.$tw!.wiki.getTiddlerList('$:/StoryList');
				return list.includes(title);
			}, expectedJournalTitle);
		}).toBe(true);
	});

	test('#clipz= fragment stages compressed web clip, scrubs URL hash immediately, and drains after unlock', async ({ page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('os-clipz');
		const passphrase = 'os-clipz-passphrase-2026!';

		await unlockFreshWiki(page, wiki, passphrase, { remember: false });
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		const clipz = encodeClipzPayload({
			v: 1,
			title: 'Clipped Deep Dive',
			url: 'https://example.org/deep-dive',
			selection: 'Zero-knowledge fragment handoff quote.',
			author: 'Ada Lovelace',
			tags: ['Clipped', 'Inbox'],
		});

		// Navigate away first so goto(wiki.url + '#clipz=...') performs a full locked cold-start load
		await page.goto('about:blank');
		await page.goto(`${wiki.url}#clipz=${clipz}`, { waitUntil: 'domcontentloaded' });
		await expect(page.locator('#tiddlypwa-password')).toBeVisible({ timeout: 30_000 });

		// Hash must be scrubbed immediately before unlock
		expect(new URL(page.url()).hash).toBe('');

		await unlockPrompt(page, passphrase);
		await waitForWikiReady(page);

		await expect.poll(async () => (await getTiddler(page, 'Clipped Deep Dive'))?.text ?? '').toContain(
			'Zero-knowledge fragment handoff quote.',
		);
		const clipped = await getTiddler(page, 'Clipped Deep Dive');
		expect(clipped?.text).toContain('https://example.org/deep-dive');
		expect(clipped?.author).toBe('Ada Lovelace');
		expect(clipped?.['capture-source']).toBe('web-clipper');
	});

	test('pre-boot locked Quick Note scratchpad saves while locked and drains into wiki on unlock', async ({ page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('os-scratchpad');
		const passphrase = 'os-scratchpad-passphrase-2026!';

		await unlockFreshWiki(page, wiki, passphrase, { remember: false });
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Launch with ?action=quick-capture while locked -> scratchpad auto-opens
		await page.goto(`${wiki.url}?action=quick-capture`, { waitUntil: 'domcontentloaded' });

		const scratchpad = page.locator('[data-testid="locked-scratchpad"]');
		await expect(scratchpad).toBeVisible({ timeout: 30_000 });

		await page.locator('[data-testid="scratchpad-title-input"]').fill('Locked Fleeting Thought');
		await page.locator('[data-testid="scratchpad-text-input"]').fill('Captured before Argon2id unlock completes.');
		await page.locator('[data-testid="scratchpad-tags-input"]').fill('Fleeting QuickNote');
		await page.locator('[data-testid="scratchpad-save-btn"]').click();

		await expect(page.locator('[data-testid="scratchpad-queue-badge"]')).toContainText('1');
		await expect(page.locator('[data-testid="scratchpad-status"]')).toBeVisible();

		// Switch back to Unlock tab and unlock the vault
		await page.locator('[data-testid="scratchpad-mode-unlock"]').click();
		await unlockPrompt(page, passphrase);
		await waitForWikiReady(page);

		// Verify the staged scratchpad note was drained into the wiki
		await expect.poll(async () => (await getTiddler(page, 'Locked Fleeting Thought'))?.text ?? '').toBe(
			'Captured before Argon2id unlock completes.',
		);
		const drained = await getTiddler(page, 'Locked Fleeting Thought');
		expect(drained?.['capture-source']).toBe('scratchpad');
		expect(drained?.tags).toEqual(expect.arrayContaining(['Fleeting', 'QuickNote']));
	});

	test('QA-01 & QA-29: offline unlocked POST ./share-target survives 303 redirect in IDB and offline manifest fetch succeeds with no-store', async ({ browser, diagnostics }) => {
		test.setTimeout(90_000);

		const server = await startTestServer({ enableFaultProxy: true });
		const session = await openWikiSession(browser, { diagnostics });
		try {
			const wiki = await server.createWiki('os-offline-share-manifest');
			const passphrase = 'os-offline-share-passphrase-2026!';
			const page = session.page;

			await unlockFreshWiki(page, wiki, passphrase, { remember: true });
			await waitForServiceWorkerControlled(page);
			await waitForAppCached(page, wiki.url);
			expect(await waitForSyncIdle(page)).toBe('synced');

			// Customize $:/SiteTitle so SW caches a personalized manifest.webmanifest
			await putTiddler(page, {
				title: '$:/SiteTitle',
				text: 'Offline Capture Vault',
			});
			await expect.poll(async () => {
				return await page.evaluate(async () => {
					const res = await fetch('./manifest.webmanifest', { cache: 'no-store' });
					if (!res.ok) return '';
					return (await res.json())?.name ?? '';
				});
			}).toBe('Offline Capture Vault');
			expect(await waitForSyncIdle(page)).toBe('synced');

			// Cut network completely via TCP fault proxy (blocks all page & SW network I/O on Chromium, Firefox, and WebKit).
			// Note: Firefox's Playwright setOffline(true) short-circuits fetch(..., { cache: 'no-store' }) before SW interception,
			// so verify zero server traffic via TCP cut + request counter, then also assert offline durability for POST share-target.
			diagnostics.allowConsoleError(
				/ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ERR_SOCKET_NOT_CONNECTED|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ERR_SOCKET_NOT_CONNECTED|NS_ERROR_OFFLINE|NS_ERROR_NET_RESET|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_NET_PARTIAL_TRANSFER|offline|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			server.setNetworkCut(true);
			server.resetRequestCounters();

			// QA-29: Offline fetch('./manifest.webmanifest', { cache: 'no-store' }) must return 200 with personalized name
			const offlineManifest = await page.evaluate(async () => {
				const res = await fetch('./manifest.webmanifest', { cache: 'no-store' });
				const body = res.ok ? await res.json() : null;
				return { status: res.status, name: body?.name ?? '' };
			});
			expect(offlineManifest.status).toBe(200);
			expect(offlineManifest.name).toBe('Offline Capture Vault');
			expect(server.getRequestCount()).toBe(0);

			// Enable browser-level offline mode too before submitting POST ./share-target
			await session.context.setOffline(true);

			// QA-01: Submit a real multipart POST ./share-target while OFFLINE and UNLOCKED (remembered session).
			// SW intercepts POST, stages note + PNG into IDB, returns 303 redirect to app.html?share-target=2&captureId=...,
			// and the app reloads from SW cache, drains both note and PNG, and commits them durably to IDB.
			await Promise.all([
				page.waitForEvent('domcontentloaded', { timeout: 20_000 }),
				page.evaluate((pngBase64) => {
					const bin = atob(pngBase64);
					const bytes = new Uint8Array(bin.length);
					for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
					const file = new File([bytes], 'offline-photo.png', { type: 'image/png' });
					const dt = new DataTransfer();
					dt.items.add(file);

					const form = document.createElement('form');
					form.method = 'POST';
					form.action = './share-target';
					form.enctype = 'multipart/form-data';

					const addField = (name: string, value: string) => {
						const input = document.createElement('input');
						input.type = 'hidden';
						input.name = name;
						input.value = value;
						form.appendChild(input);
					};
					addField('title', 'Offline Shared Note');
					addField('text', 'Captured offline via unlocked POST share-target.');
					addField('url', 'https://example.org/offline-share');

					const fileInput = document.createElement('input');
					fileInput.type = 'file';
					fileInput.name = 'media';
					fileInput.files = dt.files;
					form.appendChild(fileInput);

					document.body.appendChild(form);
					form.submit();
				}, SAMPLE_PNG_BASE64),
			]);

			await waitForWikiReady(page, { timeout: 30_000 });
			await expect.poll(async () => (await getTiddler(page, 'Offline Shared Note'))?.text ?? '', {
				timeout: 20_000,
			}).toContain('Captured offline via unlocked POST share-target.');

			const noteTid = await getTiddler(page, 'Offline Shared Note');
			expect(noteTid?.text).toContain('https://example.org/offline-share');
			expect(noteTid?.text).toContain('[img[Shared/Attachments/offline-photo.png]]');

			const attTid = await getTiddler(page, 'Shared/Attachments/offline-photo.png');
			expect(attTid).not.toBeNull();
			expect(attTid?.type).toBe('image/png');

			await waitForLocalWriteCommitted(page, { flush: true });

			// Verify both drained tiddlers are durably encrypted in IndexedDB
			const noteCommit = await verifyTiddlerCommittedInIdb(page, 'Offline Shared Note');
			const attCommit = await verifyTiddlerCommittedInIdb(page, 'Shared/Attachments/offline-photo.png');
			expect(noteCommit.exists).toBe(true);
			expect(noteCommit.hasCiphertext).toBe(true);
			expect(attCommit.exists).toBe(true);
			expect(attCommit.hasCiphertext).toBe(true);
		} finally {
			await session.close();
			await server.stop();
		}
	});
});
