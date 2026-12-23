import { TEST_JS_PLUGIN_V1 } from '../fixtures/plugins.ts';
import {
	clickPluginReloadBannerAndWait,
	deleteTiddler,
	expect,
	getSyncStatus,
	getTiddler,
	importTiddlersViaUi,
	openWikiSession,
	putTiddler,
	test,
	triggerSync,
	unlockExistingWiki,
	unlockFreshWiki,
	waitForLocalWriteCommitted,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const PASSPHRASE = 'multitab-coordination-passphrase-2026!';

test.describe('Multi-Tab Coordination (Chromium + Firefox + WebKit)', () => {
	test('propagates CRUD across sibling tabs, serializes concurrent writes, and fails over SSE leader @smoke', async ({
		browser,
		server,
		diagnostics,
	}) => {
		const wiki = await server.createWiki('multitab-concurrent');
		const multiTab = await openWikiSession(browser, { diagnostics });
		const remoteDevice = await openWikiSession(browser, { diagnostics });

		try {
			const tabA = multiTab.page;
			await unlockFreshWiki(tabA, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(tabA);
			expect(await waitForSyncIdle(tabA)).toBe('synced');

			// Wait for Tab A to claim SSE leadership
			await expect
				.poll(async () => (await getSyncStatus(tabA)).realtimeState, { timeout: 15_000 })
				.toBe('connected');

			// Open Tab B in the SAME BrowserContext (shares IndexedDB, BroadcastChannel, Web Locks)
			const tabB = await multiTab.context.newPage();
			diagnostics.attachPage(tabB);
			await unlockFreshWiki(tabB, wiki, PASSPHRASE);
			expect(await waitForSyncIdle(tabB)).toBe('synced');

			await expect
				.poll(async () => (await getSyncStatus(tabB)).realtimeState, { timeout: 15_000 })
				.toBe('follower');

			// Pair independent remote Device C
			await unlockExistingWiki(remoteDevice.page, wiki, PASSPHRASE);
			expect(await waitForSyncIdle(remoteDevice.page)).toBe('synced');

			// 1. CRUD in Tab A propagates live to Tab B without reload
			await putTiddler(tabA, { title: 'TabALiveNote', text: 'created-in-tab-a' });
			await expect
				.poll(async () => (await getTiddler(tabB, 'TabALiveNote'))?.text ?? '', { timeout: 15_000 })
				.toBe('created-in-tab-a');

			await putTiddler(tabA, { title: 'TabALiveNote', text: 'edited-in-tab-a' });
			await expect
				.poll(async () => (await getTiddler(tabB, 'TabALiveNote'))?.text ?? '', { timeout: 15_000 })
				.toBe('edited-in-tab-a');

			await deleteTiddler(tabA, 'TabALiveNote');
			await expect
				.poll(async () => await getTiddler(tabB, 'TabALiveNote'), { timeout: 15_000 })
				.toBeNull();

			// 2. Concurrent disjoint writes + simultaneous sync across Tab A and Tab B
			await Promise.all([
				(async () => {
					for (let i = 1; i <= 5; i++) {
						await putTiddler(tabA, { title: `TabA_Item_${i}`, text: `from-tab-a-${i}` });
					}
				})(),
				(async () => {
					for (let i = 1; i <= 5; i++) {
						await putTiddler(tabB, { title: `TabB_Item_${i}`, text: `from-tab-b-${i}` });
					}
				})(),
			]);

			await Promise.all([
				waitForLocalWriteCommitted(tabA, { flush: true }),
				waitForLocalWriteCommitted(tabB, { flush: true }),
			]);
			await Promise.all([
				triggerSync(tabA),
				triggerSync(tabB),
			]);
			await triggerSync(remoteDevice.page);

			for (let i = 1; i <= 5; i++) {
				expect((await getTiddler(remoteDevice.page, `TabA_Item_${i}`))?.text).toBe(`from-tab-a-${i}`);
				expect((await getTiddler(remoteDevice.page, `TabB_Item_${i}`))?.text).toBe(`from-tab-b-${i}`);
				await expect
					.poll(async () => (await getTiddler(tabB, `TabA_Item_${i}`))?.text ?? '', { timeout: 15_000 })
					.toBe(`from-tab-a-${i}`);
				await expect
					.poll(async () => (await getTiddler(tabA, `TabB_Item_${i}`))?.text ?? '', { timeout: 15_000 })
					.toBe(`from-tab-b-${i}`);
			}

			// 3. Close leader Tab A -> Tab B promotes to SSE leader and receives live push from Device C
			await tabA.close();
			await expect
				.poll(async () => (await getSyncStatus(tabB)).realtimeState, { timeout: 15_000 })
				.toBe('connected');

			await putTiddler(remoteDevice.page, {
				title: 'AfterLeaderFailover',
				text: 'pushed-live-to-promoted-tab-b',
			});
			expect(await waitForSyncIdle(remoteDevice.page)).toBe('synced');

			await expect
				.poll(async () => (await getTiddler(tabB, 'AfterLeaderFailover'))?.text ?? '', {
					timeout: 15_000,
				})
				.toBe('pushed-live-to-promoted-tab-b');
		} finally {
			await multiTab.close();
			await remoteDevice.close();
		}
	});

	test('propagates Stage B plugin reload notice to sibling tab without clobbering concurrent edits', async ({
		browser,
		server,
		diagnostics,
	}) => {
		const wiki = await server.createWiki('multitab-plugin-propagation');
		const multiTab = await openWikiSession(browser, { diagnostics });

		try {
			const tabA = multiTab.page;
			await unlockFreshWiki(tabA, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(tabA);
			expect(await waitForSyncIdle(tabA)).toBe('synced');

			const tabB = await multiTab.context.newPage();
			diagnostics.attachPage(tabB);
			await unlockFreshWiki(tabB, wiki, PASSPHRASE);
			expect(await waitForSyncIdle(tabB)).toBe('synced');

			// Import Tier 2 JS plugin in Tab A and reload Tab A
			await importTiddlersViaUi(tabA, [TEST_JS_PLUGIN_V1], 'multitab-js-probe.json');
			await waitForLocalWriteCommitted(tabA, { flush: true });

			// Tab B must receive BroadcastChannel 'plugins-updated' and show "Reload now to apply"
			const tabBBanner = tabB.locator('.tc-plugin-reload-warning[role="alert"]', {
				hasText: 'Plugins were updated on another tab or device',
			});
			await expect(tabBBanner).toBeVisible({ timeout: 15_000 });
			expect(
				await tabB.evaluate(() => window.$tw.wiki.getTiddlerText('$:/status/TiddlyPWAPluginUpdatePending', '')),
			).toBe('yes');
			expect(await tabB.evaluate(() => (window as any).__e2eJsProbe)).toBeUndefined();

			// Reload Tab A and confirm plugin executes there
			await clickPluginReloadBannerAndWait(tabA, PASSPHRASE);
			expect(await tabA.evaluate(() => (window as any).__e2eJsProbe?.version)).toBe('1.0.0');

			// Before reloading Tab B, author a normal tiddler in Tab B to ensure zero overwrite/loss
			await putTiddler(tabB, {
				title: 'TabBEditBeforePluginReload',
				text: 'Must survive Tab B plugin reload cleanly.',
			});
			await waitForLocalWriteCommitted(tabB, { flush: true });

			// Click "Reload now to apply" in Tab B -> single reload activates plugin & keeps Tab B's edit
			await clickPluginReloadBannerAndWait(tabB, PASSPHRASE);

			expect(await tabB.evaluate(() => (window as any).__e2eJsProbe?.version)).toBe('1.0.0');
			expect((await getTiddler(tabB, 'TabBEditBeforePluginReload'))?.text).toBe(
				'Must survive Tab B plugin reload cleanly.',
			);
		} finally {
			await multiTab.close();
		}
	});
});
