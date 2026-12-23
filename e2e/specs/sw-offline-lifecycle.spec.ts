import {
	deleteTiddler,
	expect,
	getSyncStatus,
	getTiddler,
	openWikiSession,
	putTiddler,
	querySwDebugState,
	reloadAndWait,
	startTestServer,
	test,
	triggerSync,
	unlockExistingWiki,
	unlockFreshWiki,
	waitForAppCached,
	waitForLocalWriteCommitted,
	waitForServiceWorkerControlled,
	waitForServiceWorkerUpdate,
	waitForSyncIdle,
} from '../harness/index.ts';

const PASSPHRASE = 'sw-offline-lifecycle-passphrase-2026!';

function injectMarkerTiddlerIntoAppHtml(html: string, title: string, text: string): string {
	const storeTag = '<script class="tiddlywiki-tiddler-store" type="application/json">';
	const startIdx = html.indexOf(storeTag);
	if (startIdx < 0) throw new Error('Could not locate tiddlywiki-tiddler-store in app.html');
	const jsonStart = startIdx + storeTag.length;
	const jsonEnd = html.indexOf('</script>', jsonStart);
	if (jsonEnd < 0) throw new Error('Could not locate closing </script> for tiddlywiki-tiddler-store');
	const store = JSON.parse(html.slice(jsonStart, jsonEnd)) as Array<Record<string, unknown>>;
	store.push({ title, text });
	const serialized = JSON.stringify(store).replace(/</g, '\\u003c');
	return html.slice(0, jsonStart) + serialized + html.slice(jsonEnd);
}

test.describe('Service Worker Caching & Offline Lifecycle', () => {
	test('cold boot activates SW, caches app shell, and serves warm reload cleanly @smoke', async ({
		browser,
		diagnostics,
	}) => {
		const server = await startTestServer({ enableFaultProxy: true });
		const session = await openWikiSession(browser, { diagnostics });
		try {
			const wiki = await server.createWiki('sw-cold-to-warm');
			await unlockFreshWiki(session.page, wiki, PASSPHRASE);

			const swUrl = await waitForServiceWorkerControlled(session.page);
			expect(swUrl).toBe(`${wiki.scopeUrl}sw.js`);

			const cached = await waitForAppCached(session.page, wiki.url);
			expect(cached.etagCore.length).toBeGreaterThan(0);

			const swState = await querySwDebugState(session.page);
			expect(swState).not.toBeNull();
			expect(swState?.cacheName).toBe(cached.cacheName);
			expect(swState?.entries.some((e) => e.url === wiki.url)).toBe(true);

			expect(await waitForSyncIdle(session.page)).toBe('synced');

			// Warm reload served via active Service Worker
			server.resetRequestCounters();
			await reloadAndWait(
				session.page,
				() => session.page.reload({ waitUntil: 'domcontentloaded' }),
				{ passphrase: PASSPHRASE },
			);

			expect(await waitForServiceWorkerControlled(session.page)).toBe(`${wiki.scopeUrl}sw.js`);
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			const updateAvailable = await session.page.evaluate(() =>
				window.$tw.wiki.getTiddlerText('$:/status/TiddlyPWAUpdateAvailable', '')
			);
			expect(updateAvailable).not.toBe('yes');
		} finally {
			await session.close();
			await server.stop();
		}
	});

	test('reloads interactively offline, persists offline edits, and converges on reconnect', async ({
		browser,
		diagnostics,
	}) => {
		const server = await startTestServer({ enableFaultProxy: true });
		const deviceA = await openWikiSession(browser, { diagnostics });
		const deviceB = await openWikiSession(browser, { diagnostics });
		try {
			const wiki = await server.createWiki('sw-offline-authoring');

			await unlockFreshWiki(deviceA.page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(deviceA.page);
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await putTiddler(deviceA.page, { title: 'OfflineBaseline', text: 'initial-online' });
			await putTiddler(deviceA.page, { title: 'OfflineToDelete', text: 'remove-while-offline' });
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			// Pair Device B and ensure its SW has cached app.html
			await unlockExistingWiki(deviceB.page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(deviceB.page);
			await waitForAppCached(deviceB.page, wiki.url);
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');
			expect((await getTiddler(deviceB.page, 'OfflineBaseline'))?.text).toBe('initial-online');

			// Enforce true offline mode on both page and TCP proxy (blocks WebKit SW fetches too)
			await deviceB.context.setOffline(true);
			server.setNetworkCut(true);

			// Reload Device B while completely offline and verify interactive boot
			await reloadAndWait(
				deviceB.page,
				() => deviceB.page.reload({ waitUntil: 'domcontentloaded' }),
				{ passphrase: PASSPHRASE },
			);
			expect(await waitForServiceWorkerControlled(deviceB.page)).toBe(`${wiki.scopeUrl}sw.js`);

			// Author create, edit, and delete while offline
			await putTiddler(deviceB.page, { title: 'OfflineCreated', text: 'authored-while-offline' });
			await putTiddler(deviceB.page, { title: 'OfflineBaseline', text: 'edited-while-offline' });
			await deleteTiddler(deviceB.page, 'OfflineToDelete');
			await waitForLocalWriteCommitted(deviceB.page, { flush: true });

			expect((await getSyncStatus(deviceB.page)).unsyncedCount).toBeGreaterThanOrEqual(3);

			// Reconnect and verify clean sync convergence to Device A
			server.setNetworkCut(false);
			await deviceB.context.setOffline(false);
			await triggerSync(deviceB.page);
			expect((await getSyncStatus(deviceB.page)).unsyncedCount).toBe(0);

			await triggerSync(deviceA.page);
			expect((await getTiddler(deviceA.page, 'OfflineCreated'))?.text).toBe('authored-while-offline');
			expect((await getTiddler(deviceA.page, 'OfflineBaseline'))?.text).toBe('edited-while-offline');
			expect(await getTiddler(deviceA.page, 'OfflineToDelete')).toBeNull();
		} finally {
			await deviceA.close();
			await deviceB.close();
			await server.stop();
		}
	});

	test('applies real HTTP SW script + shell update without losing unsynced offline edits', async ({
		browser,
		diagnostics,
	}) => {
		const server = await startTestServer({
			enableFaultProxy: true,
		});
		const session = await openWikiSession(browser, { diagnostics });
		try {
			const wiki = await server.createWiki('sw-real-http-update');
			await unlockFreshWiki(session.page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(session.page);
			const cachedV1 = await waitForAppCached(session.page, wiki.url);
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			// 1. Deploy a real updated sw.js over HTTP and verify SW self-update activates cleanly
			await server.deployCustomAppUpdate(session.page, wiki, {
				swJsTransform: (swJs) => `${swJs}\n// e2e-sw-v2-${Date.now()}\n`,
			});
			const swUpdate = await waitForServiceWorkerUpdate(session.page);
			expect(swUpdate.updated).toBe(true);
			expect(swUpdate.scriptURL).toBe(`${wiki.scopeUrl}sw.js`);

			// 2. Deploy a real updated app.html over HTTP (zero context.route()) and trigger SW revalidation
			await server.deployCustomAppUpdate(session.page, wiki, {
				appHtmlTransform: (html) =>
					injectMarkerTiddlerIntoAppHtml(html, '$:/temp/e2e/shell-version', 'v2'),
			});
			await session.page.evaluate((appUrl: string) => {
				navigator.serviceWorker.controller?.postMessage({ op: 'update', url: appUrl });
			}, wiki.url);

			const refreshBanner = session.page.locator('.tc-plugin-reload-warning[role="alert"]', {
				hasText: 'has been updated, please',
			});
			await expect(refreshBanner).toBeVisible({ timeout: 20_000 });

			const cachedV2 = await waitForAppCached(session.page, wiki.url);
			expect(cachedV2.etagCore).not.toBe(cachedV1.etagCore);

			// Go offline, create an unsynced local edit, then click the update reload button
			await session.context.setOffline(true);
			server.setNetworkCut(true);

			await putTiddler(session.page, {
				title: 'SurvivesSwShellUpdate',
				text: 'Authored offline right before applying new SW + shell version.',
			});
			await waitForLocalWriteCommitted(session.page, { flush: true });

			await reloadAndWait(
				session.page,
				() => refreshBanner.getByRole('button', { name: 'reload the page' }).click(),
				{ passphrase: PASSPHRASE },
			);

			expect(
				await session.page.evaluate(() =>
					window.$tw.wiki.getTiddlerText('$:/temp/e2e/shell-version', '')
				),
			).toBe('v2');
			expect((await getTiddler(session.page, 'SurvivesSwShellUpdate'))?.text).toBe(
				'Authored offline right before applying new SW + shell version.',
			);

			// Reconnect and confirm unsynced edit syncs cleanly
			server.setNetworkCut(false);
			await session.context.setOffline(false);
			await triggerSync(session.page);
			expect((await getSyncStatus(session.page)).unsyncedCount).toBe(0);
		} finally {
			await session.close();
			await server.stop();
		}
	});
});
