import {
	expect,
	getIndexedDbStats,
	getSyncStatus,
	getTiddler,
	putTiddler,
	test,
	unlockFreshWiki,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

test.describe('E2E harness smoke @smoke', () => {
	test('provisions wiki, registers real SW, unlocks with real crypto/IDB, and syncs', async ({ page, server }) => {
		const wiki = await server.createWiki('harness-smoke');
		const wikis = await server.listWikis();
		expect(wikis.some((w) => w.token === wiki.token)).toBe(true);

		await unlockFreshWiki(page, wiki, 'harness-smoke-passphrase-123!');

		const swUrl = await waitForServiceWorkerControlled(page);
		expect(swUrl).toBe(`${wiki.scopeUrl}sw.js`);

		const initialState = await waitForSyncIdle(page);
		expect(initialState).toBe('synced');

		await putTiddler(page, {
			title: 'HarnessSmokeTiddler',
			text: 'Encrypted in real IndexedDB and synced to live Deno server.',
		});

		await waitForSyncIdle(page);

		const saved = await getTiddler(page, 'HarnessSmokeTiddler');
		expect(saved?.text).toBe('Encrypted in real IndexedDB and synced to live Deno server.');

		const idb = await getIndexedDbStats(page);
		expect(idb.hasSalt).toBe(true);
		expect(idb.syncServerCount).toBe(1);
		expect(idb.tiddlerCount).toBeGreaterThan(0);

		const status = await getSyncStatus(page);
		expect(status.state).toBe('synced');
		expect(status.syncing).toBe(false);
		expect(status.unsyncedCount).toBe(0);
		expect(status.lastError).toBe('');

		// Close the wiki page before revoking/deleting the wiki so its active SSE stream
		// cannot reconnect into a 401/403 after server-side invalidation.
		await page.goto('about:blank');

		// Verify admin reauth and delete endpoints work cleanly
		await server.reauthWiki(wiki.token);
		await server.deleteWiki(wiki.token);
		const afterDelete = await server.listWikis();
		expect(afterDelete.some((w) => w.token === wiki.token)).toBe(false);
	});
});
