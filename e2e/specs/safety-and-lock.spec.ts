import type { Page } from '@playwright/test';
import {
	deleteTiddler,
	expect,
	getTiddler,
	putTiddler,
	test,
	unlockFreshWiki,
	unlockPrompt,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
	waitForWikiReady,
} from '../harness/index.ts';

async function openControlPanelTiddlyPwaTab(page: Page, tabName: string): Promise<void> {
	await page.evaluate(() => {
		const story = new window.$tw.Story({ wiki: window.$tw.wiki });
		story.navigateTiddler('$:/ControlPanel');
	});
	const cpFrame = page.locator('[data-tiddler-title="$:/ControlPanel"]');
	await expect(cpFrame).toBeVisible();

	const storageAndSyncTab = cpFrame.getByRole('tab', { name: 'Storage and Sync', exact: true });
	await expect(storageAndSyncTab).toBeVisible();
	await storageAndSyncTab.click();

	const subTab = cpFrame.getByRole('tab', { name: tabName, exact: true });
	await expect(subTab).toBeVisible();
	await subTab.click();
}

test.describe('Safety & Lock: Soft-Delete Trash, Auto-Lock, Privacy Veil & Draft Survival', () => {
	test('soft-deletes tiddlers into Trash, restores one, and permanently purges another', async ({ page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('safety-trash');
		const passphrase = 'safety-trash-passphrase-2026!';

		await unlockFreshWiki(page, wiki, passphrase);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		await putTiddler(page, {
			title: 'TrashRestoreTarget',
			text: 'Important note that will be accidentally deleted and restored from Trash.',
			tags: ['Safety', 'Restore'],
		});
		await putTiddler(page, {
			title: 'TrashPurgeTarget',
			text: 'Temporary note that will be permanently purged from Trash.',
		});
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Soft-delete both tiddlers
		await deleteTiddler(page, 'TrashRestoreTarget');
		await deleteTiddler(page, 'TrashPurgeTarget');
		expect(await waitForSyncIdle(page)).toBe('synced');

		expect(await getTiddler(page, 'TrashRestoreTarget')).toBeNull();
		expect(await getTiddler(page, 'TrashPurgeTarget')).toBeNull();

		await expect.poll(async () => {
			const status = await getTiddler(page, '$:/status/TiddlyPWATrashCount');
			return status?.text ?? '';
		}).toBe('2');

		// Open Control Panel -> Storage and Sync -> Storage & Trash
		await openControlPanelTiddlyPwaTab(page, 'Storage & Trash');
		const trashRoot = page.locator('[data-testid="trash-widget-root"]');
		await expect(trashRoot).toBeVisible();

		const restoreCard = trashRoot.locator('[data-testid="trash-item"]', { hasText: 'TrashRestoreTarget' });
		const purgeCard = trashRoot.locator('[data-testid="trash-item"]', { hasText: 'TrashPurgeTarget' });
		await expect(restoreCard).toBeVisible();
		await expect(purgeCard).toBeVisible();

		// Restore TrashRestoreTarget via Trash UI
		await restoreCard.locator('[data-testid="trash-restore-btn"]').click();

		await expect.poll(async () => (await getTiddler(page, 'TrashRestoreTarget'))?.text ?? '').toBe(
			'Important note that will be accidentally deleted and restored from Trash.',
		);
		await expect(restoreCard).toBeHidden();
		await expect.poll(async () => (await getTiddler(page, '$:/status/TiddlyPWATrashCount'))?.text ?? '').toBe('1');

		// Permanently purge TrashPurgeTarget via inline two-step confirmation
		await purgeCard.locator('[data-testid="trash-delete-btn"]').click();
		await expect(purgeCard.locator('[data-testid="trash-item-confirm-bar"]')).toBeVisible();
		await purgeCard.locator('[data-testid="trash-item-confirm-btn"]').click();

		await expect(purgeCard).toBeHidden();
		await expect(trashRoot.locator('[data-testid="trash-empty-state"]')).toBeVisible();
		await expect.poll(async () => (await getTiddler(page, '$:/status/TiddlyPWATrashCount'))?.text ?? '').toBe('0');

		// Confirm permanent purge removed payload from IndexedDB Trash
		const remainingTrash = await page.evaluate(async () => {
			return await window.$tw.syncadaptor.listTrashItems();
		});
		expect(remainingTrash).toEqual([]);
	});

	test('shows privacy veil, hard-locks vault on Lock Now, and preserves open drafts across lock-reload', async ({ page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('safety-lock');
		const passphrase = 'safety-lock-passphrase-2026!';

		await unlockFreshWiki(page, wiki, passphrase);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Enable Privacy Veil and verify #tiddlypwa-privacy-veil becomes visible when veiled
		await putTiddler(page, {
			title: '$:/config/TiddlyPWA/PrivacyVeilEnabled',
			text: 'yes',
		});

		const veil = page.locator('#tiddlypwa-privacy-veil');
		await expect(veil).toBeAttached();
		await expect(veil).toBeHidden();

		await page.evaluate(() => {
			window.$tw.syncadaptor.vaultLock.showVeil();
		});
		await expect(veil).toBeVisible();
		const hasVeilClass = await page.evaluate(() => document.documentElement.classList.contains('tiddlypwa-veiled'));
		expect(hasVeilClass).toBe(true);

		await page.evaluate(() => {
			window.$tw.syncadaptor.vaultLock.hideVeil(true);
		});
		await expect(veil).toBeHidden();

		// Create a tiddler and an unsaved open draft in $tw.wiki
		await putTiddler(page, {
			title: 'DraftLockNote',
			text: 'Original committed body before editing.',
		});
		expect(await waitForSyncIdle(page)).toBe('synced');

		await page.evaluate(() => {
			window.$tw.wiki.addTiddler(
				new window.$tw.Tiddler({
					title: "Draft of 'DraftLockNote'",
					'draft.of': 'DraftLockNote',
					'draft.title': 'DraftLockNote',
					text: 'Unsaved in-progress draft edits that must survive auto-lock reload!',
				}),
			);
		});

		const draftBeforeLock = await getTiddler(page, "Draft of 'DraftLockNote'");
		expect(draftBeforeLock?.text).toBe('Unsaved in-progress draft edits that must survive auto-lock reload!');

		// Open Security & Lock tab and click Lock Now
		await openControlPanelTiddlyPwaTab(page, 'Security & Lock');
		const lockNowBtn = page.locator('[data-testid="lock-now-btn"]');
		await expect(lockNowBtn).toBeVisible();

		await Promise.all([
			page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
			lockNowBtn.click(),
		]);

		// Re-unlock after hard lock reload
		await unlockPrompt(page, passphrase);
		await waitForWikiReady(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Verify open draft survived lock-reload intact
		const draftAfterUnlock = await getTiddler(page, "Draft of 'DraftLockNote'");
		expect(draftAfterUnlock).not.toBeNull();
		expect(draftAfterUnlock?.text).toBe('Unsaved in-progress draft edits that must survive auto-lock reload!');
		expect(draftAfterUnlock?.['draft.of']).toBe('DraftLockNote');
	});
});
