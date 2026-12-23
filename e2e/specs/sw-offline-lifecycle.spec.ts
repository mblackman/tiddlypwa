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
	test('cold boot activates SW, caches app shell, and serves warm reload cleanly @smoke', async ({ browser, diagnostics }) => {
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
				globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWAUpdateAvailable', '')
			);
			expect(updateAvailable).not.toBe('yes');
		} finally {
			await session.close();
			await server.stop();
		}
	});

	test('reloads interactively offline, persists offline edits, and converges on reconnect', async ({ browser, diagnostics }) => {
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
			diagnostics.allowConsoleError(
				/ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|NS_ERROR_OFFLINE|NS_ERROR_NET_RESET|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_NET_PARTIAL_TRANSFER|offline|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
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

	test('applies real HTTP SW script + shell update without losing unsynced offline edits', async ({ browser, diagnostics }) => {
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
			diagnostics.allowConsoleError(/status of 503/i);
			diagnostics.allowHttpError(/503\s+GET\s+.*\/api\/events/i);
			await server.deployCustomAppUpdate(session.page, wiki, {
				swJsTransform: (swJs) => `${swJs}\n// e2e-sw-v2-${Date.now()}\n`,
			});
			const swUpdate = await waitForServiceWorkerUpdate(session.page);
			expect(swUpdate.updated).toBe(true);
			expect(swUpdate.scriptURL).toBe(`${wiki.scopeUrl}sw.js`);

			// 2. Deploy a real updated app.html over HTTP (zero context.route()) and trigger SW revalidation
			await server.deployCustomAppUpdate(session.page, wiki, {
				appHtmlTransform: (html) => injectMarkerTiddlerIntoAppHtml(html, '$:/temp/e2e/shell-version', 'v2'),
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
			diagnostics.allowConsoleError(
				/ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|NS_ERROR_OFFLINE|NS_ERROR_NET_RESET|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_NET_PARTIAL_TRANSFER|offline|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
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
				await session.page.evaluate(() => globalThis.$tw!.wiki.getTiddlerText('$:/temp/e2e/shell-version', '')),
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

	test('QA-10: SW_PROTOCOL_VERSION bump (3 -> 4) holds waiting SW until Reload click, activates cleanly, and shows zero spurious second banner', async ({ browser, diagnostics }) => {
		const server = await startTestServer({ enableFaultProxy: true });
		const session = await openWikiSession(browser, { diagnostics });
		try {
			const wiki = await server.createWiki('sw-protocol-bump-v4');
			await unlockFreshWiki(session.page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(session.page);
			await waitForAppCached(session.page, wiki.url);
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			// Deploy a real v4 release by bumping SW_PROTOCOL_VERSION 3 -> 4 in both sw.js and app.html
			diagnostics.allowConsoleError(/status of 503/i);
			diagnostics.allowHttpError(/503\s+GET\s+.*\/api\/events/i);
			await server.deployCustomAppUpdate(session.page, wiki, {
				appHtmlTransform: (html) => {
					if (!/SW_PROTOCOL_VERSION\s*=\s*3/.test(html)) {
						throw new Error('Expected SW_PROTOCOL_VERSION = 3 in app.html');
					}
					return html.replace(/SW_PROTOCOL_VERSION\s*=\s*3/g, 'SW_PROTOCOL_VERSION = 4');
				},
				swJsTransform: (swJs) => {
					if (!/SW_PROTOCOL_VERSION\s*=\s*3/.test(swJs)) {
						throw new Error('Expected SW_PROTOCOL_VERSION = 3 in sw.js');
					}
					return swJs.replace(/SW_PROTOCOL_VERSION\s*=\s*3/g, 'SW_PROTOCOL_VERSION = 4');
				},
			});

			// Trigger SW update check and verify the v4 worker enters waiting state without hijacking active clients
			await session.page.evaluate(async () => {
				const reg = await navigator.serviceWorker.getRegistration();
				if (!reg) throw new Error('Missing SW registration');
				await reg.update();
			});

			await expect.poll(async () => {
				return await session.page.evaluate(async () => {
					const reg = await navigator.serviceWorker.getRegistration();
					return Boolean(reg?.waiting);
				});
			}, { timeout: 20_000 }).toBe(true);

			// The update banner must appear so the user can reload into v4
			const refreshBanner = session.page.locator('.tc-plugin-reload-warning[role="alert"]', {
				hasText: 'has been updated, please',
			});
			await expect(refreshBanner).toBeVisible({ timeout: 20_000 });

			// Clicking "reload the page" must send { op: 'skip-waiting' }, activate v4, and reload ONCE
			await reloadAndWait(
				session.page,
				() => refreshBanner.getByRole('button', { name: 'reload the page' }).click(),
				{ passphrase: PASSPHRASE },
			);
			expect(await waitForServiceWorkerControlled(session.page)).toBe(`${wiki.scopeUrl}sw.js`);
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			// Verify active SW is now v4 (no waiting worker left, protocolVersion persisted as 4 in swMeta)
			const swProtocolState = await session.page.evaluate(async () => {
				const reg = await navigator.serviceWorker.getRegistration();
				const scopePath = new URL('.', location.href).pathname;
				const db = await new Promise<IDBDatabase>((resolve, reject) => {
					const req = indexedDB.open(`tiddlypwa-push:${scopePath}`);
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => reject(req.error);
				});
				let swMeta: Record<string, unknown> | null = null;
				try {
					swMeta = await new Promise<Record<string, unknown> | null>((resolve, reject) => {
						const req = db.transaction('state', 'readonly').objectStore('state').get('swMeta');
						req.onsuccess = () => resolve((req.result as Record<string, unknown>) ?? null);
						req.onerror = () => reject(req.error);
					});
				} finally {
					db.close();
				}
				return {
					hasWaiting: Boolean(reg?.waiting),
					protocolVersion: swMeta?.protocolVersion ?? null,
				};
			});
			expect(swProtocolState.hasWaiting).toBe(false);
			expect(swProtocolState.protocolVersion).toBe(4);

			// QA-10: Wait past delayed protocol-upgrade rebroadcast window and confirm ZERO spurious second reload banner
			await session.page.waitForTimeout(3_000);
			await expect(refreshBanner).toBeHidden();
			expect(
				await session.page.evaluate(() =>
					globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWAUpdateAvailable', '')
				),
			).not.toBe('yes');
		} finally {
			await session.close();
			await server.stop();
		}
	});
});
