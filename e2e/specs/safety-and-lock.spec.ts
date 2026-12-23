import type { Page } from '@playwright/test';
import {
	deleteTiddler,
	expect,
	getTiddler,
	putTiddler,
	reloadAndWait,
	test,
	unlockFreshWiki,
	unlockPrompt,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

async function openControlPanelTiddlyPwaTab(page: Page, tabName: string): Promise<void> {
	await page.evaluate(() => {
		const tw = globalThis.$tw!;
		const story = new tw.Story({ wiki: tw.wiki });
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
			return await globalThis.$tw!.syncadaptor.listTrashItems();
		});
		expect(remainingTrash).toEqual([]);
	});

	test('privacy veil responds to real blur/focus & visibilitychange, auto-locks on background and short idle timeout, and preserves open drafts across lock-reload', async ({ context, page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('safety-lock');
		const passphrase = 'safety-lock-passphrase-2026!';

		await unlockFreshWiki(page, wiki, passphrase);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// 1. Enable Privacy Veil + Blur Veil and verify real window blur/focus events toggle #tiddlypwa-privacy-veil
		await putTiddler(page, {
			title: '$:/config/TiddlyPWA/PrivacyVeilEnabled',
			text: 'yes',
		});
		await putTiddler(page, {
			title: '$:/config/TiddlyPWA/PrivacyVeilOnBlur',
			text: 'yes',
		});

		const veil = page.locator('#tiddlypwa-privacy-veil');
		await expect(veil).toBeAttached();
		await expect(veil).toBeHidden();

		await page.evaluate(() => {
			globalThis.dispatchEvent(new Event('blur'));
		});
		await expect(veil).toBeVisible();
		expect(
			await page.evaluate(() => document.documentElement.classList.contains('tiddlypwa-veiled')),
		).toBe(true);

		await page.evaluate(() => {
			globalThis.dispatchEvent(new Event('focus'));
		});
		await expect(veil).toBeHidden();
		expect(
			await page.evaluate(() => document.documentElement.classList.contains('tiddlypwa-veiled')),
		).toBe(false);

		// 2. Create a tiddler and an unsaved open draft before testing real background visibilitychange auto-lock
		await putTiddler(page, {
			title: 'DraftLockNote',
			text: 'Original committed body before editing.',
		});
		expect(await waitForSyncIdle(page)).toBe('synced');

		await page.evaluate(() => {
			const tw = globalThis.$tw!;
			tw.wiki.addTiddler(
				new tw.Tiddler({
					title: "Draft of 'DraftLockNote'",
					'draft.of': 'DraftLockNote',
					'draft.title': 'DraftLockNote',
					text: 'Unsaved in-progress draft edits that must survive auto-lock reload!',
				}),
			);
		});

		const draftBeforeLock = await getTiddler(page, "Draft of 'DraftLockNote'");
		expect(draftBeforeLock?.text).toBe('Unsaved in-progress draft edits that must survive auto-lock reload!');

		// Enable immediate background auto-lock and switch focus to a real sibling tab so the browser
		// fires genuine visibilitychange (hidden -> visible) transitions
		await putTiddler(page, {
			title: '$:/config/TiddlyPWA/AutoLockOnBackgroundSeconds',
			text: 'immediate',
		});
		expect(await waitForSyncIdle(page)).toBe('synced');

		const decoyTab = await context.newPage();
		try {
			await decoyTab.goto('about:blank');
			await decoyTab.bringToFront();
			// Ensure visibilityState transitioned to hidden; if headless Chromium leaves it visible,
			// dispatch a real visibilitychange cycle with overridden visibilityState.
			const becameHidden = await page.evaluate(() => document.visibilityState === 'hidden');
			if (becameHidden) {
				await expect(veil).toBeVisible();
				await reloadAndWait(
					page,
					() => page.bringToFront(),
					{ passphrase },
				);
			} else {
				await page.evaluate(() => {
					Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
					document.dispatchEvent(new Event('visibilitychange'));
				});
				await expect(veil).toBeVisible();
				await reloadAndWait(
					page,
					() =>
						page.evaluate(() => {
							Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
							document.dispatchEvent(new Event('visibilitychange'));
						}),
					{ passphrase },
				);
			}
		} finally {
			await decoyTab.close();
		}

		// Verify open draft survived real background auto-lock reload intact
		expect(await waitForSyncIdle(page)).toBe('synced');
		const draftAfterBgLock = await getTiddler(page, "Draft of 'DraftLockNote'");
		expect(draftAfterBgLock).not.toBeNull();
		expect(draftAfterBgLock?.text).toBe('Unsaved in-progress draft edits that must survive auto-lock reload!');
		expect(draftAfterBgLock?.['draft.of']).toBe('DraftLockNote');

		// 3. Disable background lock and verify real short idle-timeout auto-lock triggers automatically
		await putTiddler(page, {
			title: '$:/config/TiddlyPWA/AutoLockOnBackgroundSeconds',
			text: 'off',
		});
		// 0.06 minutes = 3.6 seconds real idle timeout (long enough to re-unlock cleanly afterwards)
		await putTiddler(page, {
			title: '$:/config/TiddlyPWA/AutoLockIdleMinutes',
			text: '0.06',
		});
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Do not dispatch any user activity; vault must auto-lock on idle timer expiration and prompt for passphrase
		await expect(page.locator('#tiddlypwa-password')).toBeVisible({ timeout: 20_000 });
		const lockedReason = await page.evaluate(() => {
			const scopePath = new URL('.', location.href).pathname;
			return sessionStorage.getItem(`tiddlypwa:locked-reason:${scopePath}`);
		});
		expect(lockedReason).toBe('idle');

		// Unlock again and immediately disable idle auto-lock so manual Lock Now can be verified cleanly
		await unlockPrompt(page, passphrase);
		await putTiddler(page, {
			title: '$:/config/TiddlyPWA/AutoLockIdleMinutes',
			text: '0',
		});
		expect(await waitForSyncIdle(page)).toBe('synced');

		await openControlPanelTiddlyPwaTab(page, 'Security & Lock');
		const lockNowBtn = page.locator('[data-testid="lock-now-btn"]');
		await expect(lockNowBtn).toBeVisible();

		await reloadAndWait(
			page,
			() => lockNowBtn.click(),
			{ passphrase },
		);
		expect(await waitForSyncIdle(page)).toBe('synced');

		const draftAfterManualLock = await getTiddler(page, "Draft of 'DraftLockNote'");
		expect(draftAfterManualLock).not.toBeNull();
		expect(draftAfterManualLock?.text).toBe('Unsaved in-progress draft edits that must survive auto-lock reload!');
		expect(draftAfterManualLock?.['draft.of']).toBe('DraftLockNote');
	});
});
