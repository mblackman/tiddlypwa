import type { Browser, BrowserContext, Page } from '@playwright/test';
import {
	deleteTiddler,
	expect,
	getTiddler,
	type ProvisionedWiki,
	putTiddler,
	test,
	triggerSync,
	unlockExistingWiki,
	unlockFreshWiki,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const PASSPHRASE = 'conflict-merge-e2e-passphrase-2026!';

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

async function getConflictTiddlers(page: Page): Promise<Array<Record<string, unknown>>> {
	return await page.evaluate(() => {
		const wiki = globalThis.$tw?.wiki;
		if (!wiki) return [];
		const titles: string[] = wiki.filterTiddlers('[tag[$:/tags/TiddlyPWA/Conflict]]');
		return titles.map((t) => JSON.parse(JSON.stringify(wiki.getTiddler(t)?.fields ?? {})));
	});
}

async function getTiddlerTags(
	page: Page,
	title: string,
): Promise<{ list: string[]; raw: string } | null> {
	return await page.evaluate((t: string) => {
		const tid = globalThis.$tw?.wiki?.getTiddler(t);
		if (!tid) return null;
		const list = Array.isArray(tid.fields.tags) ? [...tid.fields.tags] : [];
		const raw = typeof tid.getFieldString === 'function' ? tid.getFieldString('tags') : '';
		return { list, raw };
	}, title);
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

test.describe('3-way auto-merge, visual diff resolution, and delete-vs-edit conflicts', () => {
	test('auto-merges disjoint tag and text edits across devices without raising a conflict', async ({ browser, server }) => {
		const wiki = await server.createWiki('conflict-merge-disjoint');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			const title = 'SharedAutoMergeNote';
			const baselineText = 'Initial baseline body for disjoint merge.';
			const updatedTextB = 'Updated body authored offline on Device B.';

			// Create and sync a shared baseline tiddler on Device A and Device B
			await putTiddler(deviceA.page, {
				title,
				text: baselineText,
				tags: 'baseline-tag',
			});
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await triggerSync(deviceB.page);
			await waitForTiddlerText(deviceB.page, title, baselineText);
			expect((await getTiddlerTags(deviceB.page, title))?.list).toEqual(['baseline-tag']);

			// Take Device B offline
			await deviceB.context.setOffline(true);
			await waitForOnlineStatus(deviceB.page, false);

			// Device A edits tags (including a multi-word bracketed tag) and syncs
			await putTiddler(deviceA.page, {
				title,
				tags: 'baseline-tag [[Multi Word Tag]] from-device-a',
			});
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			// Offline Device B edits text on the same tiddler
			await putTiddler(deviceB.page, {
				title,
				text: updatedTextB,
			});
			expect(await waitForSyncIdle(deviceB.page, { allowOffline: true })).toBe('offline');

			// Device B reconnects and syncs; 3-way auto-merge should resolve cleanly
			await deviceB.context.setOffline(false);
			await waitForOnlineStatus(deviceB.page, true);
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');
			await triggerSync(deviceB.page);

			// Sync Device A to pull the merged tiddler
			await triggerSync(deviceA.page);

			// Neither device should show a conflict banner or have conflict tiddlers
			await expect(deviceB.page.locator('.tiddlypwa-banner-warning')).toBeHidden();
			await expect(deviceA.page.locator('.tiddlypwa-banner-warning')).toBeHidden();
			expect(await getConflictTiddlers(deviceB.page)).toHaveLength(0);
			expect(await getConflictTiddlers(deviceA.page)).toHaveLength(0);

			// Both devices must converge with the new text and preserved multi-word tag
			await waitForTiddlerText(deviceB.page, title, updatedTextB);
			await waitForTiddlerText(deviceA.page, title, updatedTextB);

			for (const device of [deviceA, deviceB]) {
				await expect
					.poll(async () => (await getTiddlerTags(device.page, title))?.list ?? [], { timeout: 15_000 })
					.toEqual(expect.arrayContaining(['baseline-tag', 'Multi Word Tag', 'from-device-a']));

				const tags = await getTiddlerTags(device.page, title);
				expect(tags?.list).not.toContain('Multi');
				expect(tags?.list).not.toContain('Word');
				expect(tags?.list).not.toContain('Tag');
				expect(tags?.raw).toContain('[[Multi Word Tag]]');
			}
		} finally {
			await closeAll();
		}
	});

	test('surfaces inline visual diff for colliding text edits and converges on saved merged resolution', async ({ browser, server }) => {
		const wiki = await server.createWiki('conflict-merge-visual-diff');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			const title = 'SharedCollidingNote';
			const baselineText = [
				'Line 1: Shared header',
				'Line 2: Baseline middle line',
				'Line 3: Shared footer',
			].join('\n');
			const deviceAText = [
				'Line 1: Shared header',
				'Line 2: Device A online edit',
				'Line 3: Shared footer',
			].join('\n');
			const deviceBText = [
				'Line 1: Shared header',
				'Line 2: Device B offline edit',
				'Line 3: Shared footer',
			].join('\n');
			const combinedResolution = [
				'Line 1: Shared header',
				'Line 2: Combined Device A and Device B resolution',
				'Line 3: Shared footer',
			].join('\n');

			// Seed and sync multi-line tiddler across both devices
			await putTiddler(deviceA.page, {
				title,
				text: baselineText,
			});
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await triggerSync(deviceB.page);
			await waitForTiddlerText(deviceB.page, title, baselineText);

			// Take Device B offline
			await deviceB.context.setOffline(true);
			await waitForOnlineStatus(deviceB.page, false);

			// Both devices edit the same line to different values
			await putTiddler(deviceA.page, {
				title,
				text: deviceAText,
			});
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await putTiddler(deviceB.page, {
				title,
				text: deviceBText,
			});
			expect(await waitForSyncIdle(deviceB.page, { allowOffline: true })).toBe('offline');

			// Reconnect Device B and sync
			await deviceB.context.setOffline(false);
			await waitForOnlineStatus(deviceB.page, true);
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			// Conflict banner must appear on Device B
			const conflictBanner = deviceB.page.locator('.tiddlypwa-banner-warning');
			await expect(conflictBanner).toBeVisible();

			// Open Conflict Resolver UI
			await conflictBanner.getByRole('button', { name: 'Review Conflicts' }).click();

			const conflictCard = deviceB.page.locator(
				'.tiddlypwa-conflict-card[data-conflict-kind="field-conflict"]',
			);
			await expect(conflictCard).toBeVisible();

			// Verify visual diff renders diff hunks
			const diffView = conflictCard.locator('.tiddlypwa-diff-view');
			await expect(diffView).toBeVisible();
			await expect(diffView).toContainText('Device A online edit');
			await expect(diffView).toContainText('Device B offline edit');

			// Edit merged text textarea and save merged resolution
			const mergedTextarea = conflictCard.locator('textarea.tiddlypwa-merged-text');
			await expect(mergedTextarea).toBeVisible();
			await mergedTextarea.fill(combinedResolution);

			const saveMergedBtn = conflictCard.locator('button.tiddlypwa-btn-save-merged');
			await expect(saveMergedBtn).toBeVisible();
			await saveMergedBtn.click();

			// Conflict UI and conflict tiddlers must clear
			await expect(conflictBanner).toBeHidden();
			await expect(conflictCard).toBeHidden();
			expect(await getConflictTiddlers(deviceB.page)).toHaveLength(0);

			// Sync both devices and assert convergence on merged text
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');
			await triggerSync(deviceB.page);
			await triggerSync(deviceA.page);

			await waitForTiddlerText(deviceB.page, title, combinedResolution);
			await waitForTiddlerText(deviceA.page, title, combinedResolution);
			expect(await getConflictTiddlers(deviceA.page)).toHaveLength(0);
			expect(await getConflictTiddlers(deviceB.page)).toHaveLength(0);
		} finally {
			await closeAll();
		}
	});

	test('escalates delete-vs-edit conflicts without silent data loss and restores edited tiddler via Keep Edited', async ({ browser, server }) => {
		const wiki = await server.createWiki('conflict-merge-delete-vs-edit');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			const title = 'SharedDeleteVsEditNote';
			const baselineText = 'Baseline content before concurrent delete and edit.';
			const editedText = 'Offline edit on Device B that must survive Device A deletion.';

			// Create and sync shared tiddler on both devices
			await putTiddler(deviceA.page, {
				title,
				text: baselineText,
			});
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await triggerSync(deviceB.page);
			await waitForTiddlerText(deviceB.page, title, baselineText);

			// Take Device B offline
			await deviceB.context.setOffline(true);
			await waitForOnlineStatus(deviceB.page, false);

			// Device A deletes the tiddler and syncs
			await deleteTiddler(deviceA.page, title);
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');
			expect(await getTiddler(deviceA.page, title)).toBeNull();

			// Offline Device B edits the same tiddler
			await putTiddler(deviceB.page, {
				title,
				text: editedText,
			});
			expect(await waitForSyncIdle(deviceB.page, { allowOffline: true })).toBe('offline');

			// Device B reconnects and syncs; must escalate instead of silently deleting
			await deviceB.context.setOffline(false);
			await waitForOnlineStatus(deviceB.page, true);
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			const conflictBanner = deviceB.page.locator('.tiddlypwa-banner-warning');
			await expect(conflictBanner).toBeVisible();

			const conflicts = await getConflictTiddlers(deviceB.page);
			expect(conflicts).toHaveLength(1);
			expect(conflicts[0]['tiddlypwa-conflict-of']).toBe(title);
			expect(conflicts[0]['tiddlypwa-conflict-kind']).toBe('delete-conflict');

			// Open resolver UI and click Keep Edited
			await conflictBanner.getByRole('button', { name: 'Review Conflicts' }).click();

			const conflictCard = deviceB.page.locator(
				'.tiddlypwa-conflict-card[data-conflict-kind="delete-conflict"]',
			);
			await expect(conflictCard).toBeVisible();
			await expect(conflictCard).toContainText(title);

			await conflictCard.getByRole('button', { name: 'Keep Edited' }).click();

			// Banner and conflict card must disappear
			await expect(conflictBanner).toBeHidden();
			await expect(conflictCard).toBeHidden();
			expect(await getConflictTiddlers(deviceB.page)).toHaveLength(0);

			// Sync both devices and assert the edited tiddler is restored and converged
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');
			await triggerSync(deviceB.page);
			await triggerSync(deviceA.page);

			await waitForTiddlerText(deviceB.page, title, editedText);
			await waitForTiddlerText(deviceA.page, title, editedText);
			expect(await getConflictTiddlers(deviceA.page)).toHaveLength(0);
			expect(await getConflictTiddlers(deviceB.page)).toHaveLength(0);
		} finally {
			await closeAll();
		}
	});

	test('supports per-hunk Use Local / Use Remote quick-pick chips and sticky mobile action footer', async ({ browser, server }) => {
		const wiki = await server.createWiki('conflict-merge-mobile-hunk-pick');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			const title = 'SharedMobileHunkNote';
			const baselineText = [
				'Header line',
				'First colliding line: baseline',
				'Middle shared line',
				'Second colliding line: baseline',
				'Footer line',
			].join('\n');
			const deviceAText = [
				'Header line',
				'First colliding line: remote A',
				'Middle shared line',
				'Second colliding line: remote A',
				'Footer line',
			].join('\n');
			const deviceBText = [
				'Header line',
				'First colliding line: local B',
				'Middle shared line',
				'Second colliding line: local B',
				'Footer line',
			].join('\n');
			const expectedMergedText = [
				'Header line',
				'First colliding line: local B',
				'Middle shared line',
				'Second colliding line: remote A',
				'Footer line',
			].join('\n');

			await putTiddler(deviceA.page, { title, text: baselineText });
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await triggerSync(deviceB.page);
			await waitForTiddlerText(deviceB.page, title, baselineText);

			// Take Device B offline and create a two-hunk colliding edit
			await deviceB.context.setOffline(true);
			await waitForOnlineStatus(deviceB.page, false);

			await putTiddler(deviceA.page, { title, text: deviceAText });
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await putTiddler(deviceB.page, { title, text: deviceBText });
			expect(await waitForSyncIdle(deviceB.page, { allowOffline: true })).toBe('offline');

			// Switch Device B to a mobile viewport (<= 720px) and reconnect
			await deviceB.page.setViewportSize({ width: 390, height: 844 });
			await deviceB.context.setOffline(false);
			await waitForOnlineStatus(deviceB.page, true);
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			const conflictBanner = deviceB.page.locator('.tiddlypwa-banner-warning');
			await expect(conflictBanner).toBeVisible();
			await conflictBanner.getByRole('button', { name: 'Review Conflicts' }).click();

			const conflictCard = deviceB.page.locator(
				'.tiddlypwa-conflict-card[data-conflict-kind="field-conflict"]',
			);
			await expect(conflictCard).toBeVisible();

			// Verify mobile sticky footer & overflow-x: clip on conflict card
			const layoutStyles = await conflictCard.evaluate((card) => {
				const cardStyle = getComputedStyle(card);
				const actions = card.querySelector('.tiddlypwa-conflict-actions');
				const actionsStyle = actions ? getComputedStyle(actions) : null;
				return {
					cardOverflowX: cardStyle.overflowX,
					actionsPosition: actionsStyle?.position ?? null,
				};
			});
			expect(layoutStyles.cardOverflowX).toBe('clip');
			expect(layoutStyles.actionsPosition).toBe('sticky');

			// Pick "Use Local" on first colliding hunk and "Use Remote" on second colliding hunk
			const localChips = conflictCard.locator('button.tiddlypwa-hunk-pick-local');
			const remoteChips = conflictCard.locator('button.tiddlypwa-hunk-pick-remote');
			await expect(localChips).toHaveCount(2);
			await expect(remoteChips).toHaveCount(2);

			await localChips.nth(0).click();
			await expect(localChips.nth(0)).toHaveAttribute('aria-pressed', 'true');
			await remoteChips.nth(1).click();
			await expect(remoteChips.nth(1)).toHaveAttribute('aria-pressed', 'true');

			const mergedTextarea = conflictCard.locator('textarea.tiddlypwa-merged-text');
			await expect(mergedTextarea).toHaveValue(expectedMergedText);

			// Save merged resolution and verify convergence
			await conflictCard.locator('button.tiddlypwa-btn-save-merged').click();
			await expect(conflictBanner).toBeHidden();
			await expect(conflictCard).toBeHidden();

			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');
			await triggerSync(deviceB.page);
			await triggerSync(deviceA.page);

			await waitForTiddlerText(deviceB.page, title, expectedMergedText);
			await waitForTiddlerText(deviceA.page, title, expectedMergedText);
		} finally {
			await closeAll();
		}
	});
});
