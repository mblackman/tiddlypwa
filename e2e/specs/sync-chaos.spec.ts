import type { Browser, BrowserContext, Page } from '@playwright/test';
import {
	deleteTiddler,
	expect,
	getIndexedDbStats,
	getSyncStatus,
	getTiddler,
	type ProvisionedWiki,
	putTiddler,
	reloadAndWait,
	startTestServer,
	test,
	triggerSync,
	unlockExistingWiki,
	unlockFreshWiki,
	unlockPrompt,
	waitForAppCached,
	waitForLocalWriteCommitted,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const PASSPHRASE = 'chaos-e2e-strong-passphrase-2026!';

interface DeviceSession {
	context: BrowserContext;
	page: Page;
}

async function openPairedDevices(
	browser: Browser,
	wiki: ProvisionedWiki,
	passphrase: string = PASSPHRASE,
): Promise<{ deviceA: DeviceSession; deviceB: DeviceSession; closeAll: () => Promise<void> }> {
	const contextA = await browser.newContext({ serviceWorkers: 'allow' });
	const contextB = await browser.newContext({ serviceWorkers: 'allow' });
	const closeAll = async () => {
		await Promise.allSettled([contextA.close(), contextB.close()]);
	};

	try {
		const pageA = await contextA.newPage();
		await unlockFreshWiki(pageA, wiki, passphrase);
		const swA = await waitForServiceWorkerControlled(pageA);
		expect(swA).toBe(`${wiki.scopeUrl}sw.js`);
		expect(await waitForSyncIdle(pageA)).toBe('synced');

		const pageB = await contextB.newPage();
		await unlockExistingWiki(pageB, wiki, passphrase);
		const swB = await waitForServiceWorkerControlled(pageB);
		expect(swB).toBe(`${wiki.scopeUrl}sw.js`);
		expect(await waitForSyncIdle(pageB)).toBe('synced');

		return {
			deviceA: { context: contextA, page: pageA },
			deviceB: { context: contextB, page: pageB },
			closeAll,
		};
	} catch (err) {
		await closeAll();
		throw err;
	}
}

async function setContextOnline(context: BrowserContext, page: Page): Promise<void> {
	await context.setOffline(false);
	// Playwright's Firefox offline emulation flips navigator.onLine back to true without
	// always dispatching the window 'online' event when the page was reloaded while offline.
	await page.evaluate(() => {
		if (navigator.onLine && globalThis.$tw?.wiki?.getTiddlerText('$:/status/TiddlyPWAOnline') === 'no') {
			globalThis.dispatchEvent(new Event('online'));
		}
	});
}

async function waitForOnlineStatus(page: Page, expectedOnline: boolean): Promise<void> {
	await page.waitForFunction(
		(wantOnline: boolean) => {
			const tw = globalThis.$tw;
			if (!tw?.wiki) return false;
			const onlineText = tw.wiki.getTiddlerText('$:/status/TiddlyPWAOnline');
			const syncState = tw.wiki.getTiddlerText('$:/status/TiddlyPWASyncState');
			if (wantOnline) {
				return onlineText === 'yes' && syncState !== 'offline';
			}
			return onlineText === 'no' && syncState === 'offline';
		},
		expectedOnline,
		{ timeout: 15_000 },
	);
}

async function inspectIndexedDbRecords(page: Page): Promise<{
	total: number;
	encryptedCount: number;
	tombstoneCount: number;
	hasPlaintextLeak: boolean;
}> {
	return await page.evaluate(async () => {
		const scopePath = new URL('.', location.href).pathname;
		const dbName = `tiddlypwa:${scopePath}`;
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			let aborted = false;
			const req = indexedDB.open(dbName);
			req.onupgradeneeded = () => {
				aborted = true;
				try {
					req.transaction?.abort();
				} catch {
					// ignore
				}
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(aborted ? new Error(`IndexedDB ${dbName} does not exist`) : req.error);
		});
		try {
			const records = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
				const req = db.transaction('tiddlers', 'readonly').objectStore('tiddlers').getAll();
				req.onsuccess = () => resolve(req.result as Array<Record<string, unknown>>);
				req.onerror = () => reject(req.error);
			});
			let encryptedCount = 0;
			let tombstoneCount = 0;
			let hasPlaintextLeak = false;
			for (const rec of records) {
				if ('title' in rec || 'text' in rec) {
					hasPlaintextLeak = true;
				}
				if (rec.deleted) {
					tombstoneCount++;
				} else if (rec.ct && rec.iv && rec.thash) {
					encryptedCount++;
				}
			}
			return {
				total: records.length,
				encryptedCount,
				tombstoneCount,
				hasPlaintextLeak,
			};
		} finally {
			db.close();
		}
	});
}

async function getConflictTiddlers(page: Page): Promise<Array<Record<string, unknown>>> {
	return await page.evaluate(() => {
		const wiki = globalThis.$tw?.wiki;
		if (!wiki) return [];
		const titles: string[] = wiki.filterTiddlers('[tag[$:/tags/TiddlyPWA/Conflict]]');
		return titles.map((t) => JSON.parse(JSON.stringify(wiki.getTiddler(t)?.fields ?? {})));
	});
}

async function waitForTiddlerText(
	page: Page,
	title: string,
	expectedText: string,
	timeout: number = 20_000,
): Promise<void> {
	await expect
		.poll(async () => (await getTiddler(page, title))?.text ?? null, { timeout })
		.toBe(expectedText);
}

test.describe('Multi-device encrypted sync & offline chaos', () => {
	test('pairs two independent devices with real SW, real IndexedDB, and AES-GCM sync @smoke', async ({ browser, server }) => {
		const wiki = await server.createWiki('multi-device-smoke');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			await putTiddler(deviceA.page, {
				title: 'MultiDeviceHello',
				text: 'Synced end-to-end with AES-GCM between Device A and Device B.',
				tags: 'chaos-smoke',
			});
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			// Device B should receive the encrypted tiddler via realtime SSE or explicit sync
			await triggerSync(deviceB.page);
			await waitForTiddlerText(
				deviceB.page,
				'MultiDeviceHello',
				'Synced end-to-end with AES-GCM between Device A and Device B.',
			);

			// Verify both devices store encrypted ciphertext (never plaintext) in real IndexedDB
			const idbA = await inspectIndexedDbRecords(deviceA.page);
			const idbB = await inspectIndexedDbRecords(deviceB.page);
			expect(idbA.hasPlaintextLeak).toBe(false);
			expect(idbB.hasPlaintextLeak).toBe(false);
			expect(idbA.encryptedCount).toBeGreaterThan(0);
			expect(idbB.encryptedCount).toBeGreaterThan(0);

			// Round-trip edit back from Device B to Device A
			await putTiddler(deviceB.page, {
				title: 'MultiDeviceReply',
				text: 'Reply from Device B.',
			});
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			await triggerSync(deviceA.page);
			await waitForTiddlerText(deviceA.page, 'MultiDeviceReply', 'Reply from Device B.');
		} finally {
			await closeAll();
		}
	});

	test('converges disjoint offline edits and surfaces conflict banner + resolution flow for colliding edits', async ({ browser, server, diagnostics }) => {
		const wiki = await server.createWiki('offline-chaos-conflicts');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			// Seed a shared tiddler and verify both devices have the exact same baseline
			await putTiddler(deviceA.page, {
				title: 'SharedChaosNote',
				text: 'Baseline shared content v1',
			});
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await triggerSync(deviceB.page);
			await waitForTiddlerText(deviceB.page, 'SharedChaosNote', 'Baseline shared content v1');

			// Take Device B offline and confirm offline UI state
			diagnostics.allowConsoleError(
				/^Error$|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_INCOMPLETE_CHUNKED_ENCODING|FetchError: fetch failed/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_INCOMPLETE_CHUNKED_ENCODING|NS_ERROR_OFFLINE|NS_ERROR_NET_RESET|offline/i,
			);
			await deviceB.context.setOffline(true);
			await waitForOnlineStatus(deviceB.page, false);
			await expect(deviceB.page.locator('body')).toHaveClass(/tiddlypwa-sync-state-offline/);

			// Disjoint edits while Device B is offline
			await putTiddler(deviceA.page, {
				title: 'DisjointFromA',
				text: 'Created on A while B was offline',
			});
			await putTiddler(deviceB.page, {
				title: 'DisjointFromB',
				text: 'Created on B while offline',
			});

			// Colliding edits to the same tiddler on both devices
			await putTiddler(deviceA.page, {
				title: 'SharedChaosNote',
				text: 'Device A winning online edit',
			});
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await putTiddler(deviceB.page, {
				title: 'SharedChaosNote',
				text: 'Device B colliding offline edit',
			});
			expect(await waitForSyncIdle(deviceB.page, { allowOffline: true })).toBe('offline');

			const offlineStatusB = await getSyncStatus(deviceB.page);
			expect(offlineStatusB.online).toBe(false);
			expect(offlineStatusB.unsyncedCount).toBeGreaterThanOrEqual(2);

			// Bring Device B back online and let it reconcile with the server
			await deviceB.context.setOffline(false);
			await waitForOnlineStatus(deviceB.page, true);
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			// Disjoint edits must converge cleanly on both devices
			await waitForTiddlerText(deviceB.page, 'DisjointFromA', 'Created on A while B was offline');
			await triggerSync(deviceA.page);
			await waitForTiddlerText(deviceA.page, 'DisjointFromB', 'Created on B while offline');

			// Colliding edit must trigger conflict banner and preserve Device B's edit as a conflict copy
			const conflictBanner = deviceB.page.locator('.tiddlypwa-banner-warning[role="alert"]');
			await expect(conflictBanner).toBeVisible();
			await expect(conflictBanner).toContainText('Sync conflict detected');

			const conflictsCount = await deviceB.page.evaluate(() =>
				globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWAConflictsCount')
			);
			expect(conflictsCount).toBe('1');

			// Server/Device A's version is canonical while Device B's offline edit is preserved in the conflict copy
			await waitForTiddlerText(deviceB.page, 'SharedChaosNote', 'Device A winning online edit');
			const conflicts = await getConflictTiddlers(deviceB.page);
			expect(conflicts).toHaveLength(1);
			expect(conflicts[0]['tiddlypwa-conflict-of']).toBe('SharedChaosNote');
			expect(conflicts[0]['tiddlypwa-conflict-source']).toBe('local');
			expect(conflicts[0].text).toBe('Device B colliding offline edit');

			// Exercise the UI conflict resolution flow: open Conflicts view and keep Device B's version
			await conflictBanner.getByRole('button', { name: 'Review Conflicts' }).click();
			const conflictCard = deviceB.page.locator('.tiddlypwa-conflict-card');
			await expect(conflictCard).toBeVisible();
			await expect(conflictCard).toContainText('SharedChaosNote');
			await expect(conflictCard).toContainText('Origin: This device');

			await conflictCard.getByRole('button', { name: /Keep This device/i }).click();

			// Banner and conflict copy must disappear, and canonical tiddler must update to Device B's version
			await expect(conflictBanner).toBeHidden();
			await expect(conflictCard).toBeHidden();
			await waitForTiddlerText(deviceB.page, 'SharedChaosNote', 'Device B colliding offline edit');
			expect(await getConflictTiddlers(deviceB.page)).toHaveLength(0);

			// Sync resolved state back to server and verify Device A converges cleanly
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');
			await triggerSync(deviceA.page);
			await waitForTiddlerText(deviceA.page, 'SharedChaosNote', 'Device B colliding offline edit');
			expect(await getConflictTiddlers(deviceA.page)).toHaveLength(0);
		} finally {
			await closeAll();
		}
	});

	test('propagates offline tombstone deletion and preserves SW + IndexedDB durability across reloads', async ({ browser, server, diagnostics }) => {
		const wiki = await server.createWiki('tombstone-reload-persistence');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			await putTiddler(deviceA.page, {
				title: 'TombstoneTarget',
				text: 'Will be deleted while Device B is offline',
			});
			await putTiddler(deviceA.page, {
				title: 'PersistentSurvivor',
				text: 'Must survive offline reload and reopen',
			});
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await triggerSync(deviceB.page);
			await waitForTiddlerText(deviceB.page, 'TombstoneTarget', 'Will be deleted while Device B is offline');
			await waitForTiddlerText(deviceB.page, 'PersistentSurvivor', 'Must survive offline reload and reopen');

			// Take Device B offline and delete TombstoneTarget
			diagnostics.allowConsoleError(
				/^Error$|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_INCOMPLETE_CHUNKED_ENCODING|FetchError: fetch failed|network connection was lost|WebKit encountered an internal error/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_INCOMPLETE_CHUNKED_ENCODING|NS_ERROR_OFFLINE|NS_ERROR_NET_RESET|offline|network connection was lost|WebKit encountered an internal error/i,
			);
			await deviceB.context.setOffline(true);
			await waitForOnlineStatus(deviceB.page, false);

			await deleteTiddler(deviceB.page, 'TombstoneTarget');
			expect(await waitForSyncIdle(deviceB.page, { allowOffline: true })).toBe('offline');
			expect(await getTiddler(deviceB.page, 'TombstoneTarget')).toBeNull();

			// Confirm a real tombstone record is stored in IndexedDB
			const idbOffline = await inspectIndexedDbRecords(deviceB.page);
			expect(idbOffline.tombstoneCount).toBeGreaterThanOrEqual(1);

			// Reload Device B while STILL offline: proves real SW Cache Storage serves app.html
			// and real IndexedDB preserves both the tombstone and surviving tiddler across reloads
			await deviceB.page.reload({ waitUntil: 'domcontentloaded' });
			await unlockPrompt(deviceB.page, PASSPHRASE);
			expect(await waitForServiceWorkerControlled(deviceB.page)).toBe(`${wiki.scopeUrl}sw.js`);
			expect(await waitForSyncIdle(deviceB.page, { allowOffline: true })).toBe('offline');

			expect(await getTiddler(deviceB.page, 'TombstoneTarget')).toBeNull();
			expect((await getTiddler(deviceB.page, 'PersistentSurvivor'))?.text).toBe(
				'Must survive offline reload and reopen',
			);

			// Reconnect Device B and verify tombstone propagates to server and Device A
			await setContextOnline(deviceB.context, deviceB.page);
			await waitForOnlineStatus(deviceB.page, true);
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			await triggerSync(deviceA.page);
			await expect
				.poll(async () => await getTiddler(deviceA.page, 'TombstoneTarget'), { timeout: 15_000 })
				.toBeNull();
			expect((await getTiddler(deviceA.page, 'PersistentSurvivor'))?.text).toBe(
				'Must survive offline reload and reopen',
			);

			// Close Device B's page and open a fresh page in the same context to prove persistence
			await deviceB.page.close();
			const reopenedPageB = await deviceB.context.newPage();
			await reopenedPageB.goto(wiki.url, { waitUntil: 'domcontentloaded' });
			await unlockPrompt(reopenedPageB, PASSPHRASE);
			expect(await waitForServiceWorkerControlled(reopenedPageB)).toBe(`${wiki.scopeUrl}sw.js`);
			expect(await waitForSyncIdle(reopenedPageB)).toBe('synced');

			expect(await getTiddler(reopenedPageB, 'TombstoneTarget')).toBeNull();
			expect((await getTiddler(reopenedPageB, 'PersistentSurvivor'))?.text).toBe(
				'Must survive offline reload and reopen',
			);
			const idbReopened = await getIndexedDbStats(reopenedPageB);
			expect(idbReopened.hasSalt).toBe(true);
			expect(idbReopened.syncServerCount).toBe(1);
		} finally {
			await closeAll();
		}
	});

	test('handles Service Worker update and reload mid-session without losing unsynced local edits', async ({ browser, diagnostics }) => {
		const server = await startTestServer();
		const wiki = await server.createWiki('sw-update-mid-session');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			// Verify SW has cached app.html in Cache Storage before triggering an update
			await waitForAppCached(deviceB.page, wiki.url);

			// Deploy a real updated app.html via server default_app restart (works across Chromium, Firefox, and WebKit)
			await server.deployCustomAppUpdate(deviceB.page, wiki, {
				appHtmlTransform: (html) => html.replace('</body>', '<!-- e2e-sync-chaos-v2 --></body>'),
			});

			// Ask the active Service Worker to revalidate the cached app.html via its real message protocol
			await deviceB.page.evaluate((appUrl: string) => {
				navigator.serviceWorker.controller?.postMessage({ op: 'update', url: appUrl });
			}, wiki.url);

			// Real SW must detect the ETag change, update Cache Storage, post { op: 'refresh' },
			// and TiddlyPWA must display the update banner (notif-refresh.tid)
			const refreshBanner = deviceB.page.locator('.tc-plugin-reload-warning[role="alert"]', {
				hasText: 'has been updated, please',
			});
			await expect(refreshBanner).toBeVisible({ timeout: 15_000 });

			const updateAvailable = await deviceB.page.evaluate(() =>
				globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWAUpdateAvailable')
			);
			expect(updateAvailable).toBe('yes');

			// Now take Device B offline and author an unsynced local edit BEFORE clicking reload
			diagnostics.allowConsoleError(
				/^Error$|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_INCOMPLETE_CHUNKED_ENCODING|FetchError: fetch failed|network connection was lost|WebKit encountered an internal error/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_INCOMPLETE_CHUNKED_ENCODING|NS_ERROR_OFFLINE|NS_ERROR_NET_RESET|offline|network connection was lost|WebKit encountered an internal error/i,
			);
			await deviceB.context.setOffline(true);
			await waitForOnlineStatus(deviceB.page, false);

			await putTiddler(deviceB.page, {
				title: 'UnsyncedBeforeSwReload',
				text: 'Authored offline right before clicking the SW update reload button.',
			});
			await waitForLocalWriteCommitted(deviceB.page, { flush: true });
			expect(await waitForSyncIdle(deviceB.page, { allowOffline: true })).toBe('offline');
			expect((await getSyncStatus(deviceB.page)).unsyncedCount).toBeGreaterThanOrEqual(1);

			// Click the real update banner reload button (dispatches tiddlypwa-browser-refresh -> location.reload())
			await reloadAndWait(
				deviceB.page,
				() => refreshBanner.getByRole('button', { name: 'reload the page' }).click(),
				{ passphrase: PASSPHRASE },
			);

			// Unlock after SW-served offline reload and verify the unsynced edit survived intact
			expect(await waitForServiceWorkerControlled(deviceB.page)).toBe(`${wiki.scopeUrl}sw.js`);
			expect(await waitForSyncIdle(deviceB.page, { allowOffline: true })).toBe('offline');

			expect((await getTiddler(deviceB.page, 'UnsyncedBeforeSwReload'))?.text).toBe(
				'Authored offline right before clicking the SW update reload button.',
			);
			expect((await getSyncStatus(deviceB.page)).unsyncedCount).toBeGreaterThanOrEqual(1);

			// Bring Device B back online and confirm the surviving unsynced edit replicates to Device A
			await setContextOnline(deviceB.context, deviceB.page);
			await waitForOnlineStatus(deviceB.page, true);
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			await triggerSync(deviceA.page);
			await waitForTiddlerText(
				deviceA.page,
				'UnsyncedBeforeSwReload',
				'Authored offline right before clicking the SW update reload button.',
			);
		} finally {
			await closeAll();
			await server.stop();
		}
	});
});
