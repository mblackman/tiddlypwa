import type { Page } from '@playwright/test';
import {
	expect,
	getIndexedDbStats,
	getTiddler,
	putTiddler,
	test,
	unlockExistingWiki,
	unlockFreshWiki,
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

test.describe('Wave 4: Paired Device Revocation & Zero-Knowledge Single-Tiddler Sharing', () => {
	test('Device A revokes Device B -> Device B locks and reloads to unlock modal with local encrypted IDB preserved', async ({ browser, server }) => {
		test.setTimeout(120_000);

		const wiki = await server.createWiki('wave4-devices');
		const passphrase = 'wave4-devices-passphrase-2026!';

		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const pageA = await ctxA.newPage();
		const pageB = await ctxB.newPage();

		try {
			// Unlock and sync Device A
			await unlockFreshWiki(pageA, wiki, passphrase);
			await waitForServiceWorkerControlled(pageA);
			expect(await waitForSyncIdle(pageA)).toBe('synced');

			// Unlock and sync Device B in a separate browser context (distinct deviceId/deviceSecret via pairing ticket)
			await unlockExistingWiki(pageB, wiki, passphrase);
			await waitForServiceWorkerControlled(pageB);
			expect(await waitForSyncIdle(pageB)).toBe('synced');

			// Both devices auto-registered during initial sync/SSE without manual enrollment calls
			const deviceIdA = await pageA.evaluate(
				async () => (await globalThis.$tw!.syncadaptor.ensureLocalDeviceIdentity()).deviceId,
			);
			const deviceIdB = await pageB.evaluate(
				async () => (await globalThis.$tw!.syncadaptor.ensureLocalDeviceIdentity()).deviceId,
			);
			expect(deviceIdA).toBeTruthy();
			expect(deviceIdB).toBeTruthy();
			expect(deviceIdA).not.toBe(deviceIdB);

			// Confirm Device B SSE is connected (or leader-connected)
			await expect.poll(async () => {
				const st = await getTiddler(pageB, '$:/status/TiddlyPWARealtimeState');
				return st?.text ?? '';
			}, { timeout: 20_000 }).toBe('connected');

			// Ensure Device B has an encrypted local tiddler in IndexedDB before non-wipe revocation
			await putTiddler(pageB, {
				title: 'RevokedDeviceLocalNote',
				text: 'Encrypted local note that must remain in IDB across non-wipe revocation.',
			});
			expect(await waitForSyncIdle(pageB)).toBe('synced');

			// On Device A, open Control Panel -> Storage and Sync -> Devices and refresh list
			await openControlPanelTiddlyPwaTab(pageA, 'Devices');
			await expect(pageA.locator('[data-testid="devices-advanced-policy"]')).toHaveCount(0);
			await pageA.locator('[data-testid="devices-refresh-btn"]').click();

			const deviceBRow = pageA.locator('[data-testid="device-row"]', { hasText: deviceIdB });
			await expect(deviceBRow).toBeVisible({ timeout: 15_000 });
			await expect(deviceBRow.locator('[data-testid="device-online-badge"]')).toBeVisible();

			// Device A revokes Device B via UI two-step confirmation
			await deviceBRow.locator('[data-testid="device-revoke-open-btn"]').click();
			await expect(deviceBRow.locator('[data-testid="device-revoke-confirm"]')).toBeVisible();
			await deviceBRow.locator('[data-testid="device-revoke-confirm-btn"]').click();

			await expect(deviceBRow.locator('[data-testid="device-revoked-badge"]')).toBeVisible({ timeout: 15_000 });

			// Device B's SSE stream drops, gets 403 EDEVICEREVOKED on reconnect, and immediately locks + reloads to the unlock modal
			await expect(pageB.locator('#tiddlypwa-password')).toBeVisible({ timeout: 25_000 });

			// Device B must not remain unlocked in a keyless state
			const deviceBReady = await pageB.evaluate(() => Boolean(globalThis.$tw?.syncadaptor?.isReady?.()));
			expect(deviceBReady).toBe(false);

			// Lock reason is recorded as 'revoked' for the post-lock notice
			const lockedReason = await pageB.evaluate(() => sessionStorage.getItem('tiddlypwa:locked-reason'));
			expect(lockedReason).toBe('revoked');

			// Non-wipe revocation preserves local encrypted notes in IndexedDB while clearing the remembered session
			const idbStats = await getIndexedDbStats(pageB);
			expect(idbStats.tiddlerCount).toBeGreaterThan(0);
			expect(idbStats.hasSession).toBe(false);
		} finally {
			await ctxA.close();
			await ctxB.close();
		}
	});

	test('ZK single-tiddler share: XSS blocked, sandboxed iframe isolates parent.indexedDB, #k= scrubbed, burn-after-read returns 404', async ({ browser, page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('wave4-sharing');
		const passphrase = 'wave4-sharing-passphrase-2026!';

		await unlockFreshWiki(page, wiki, passphrase);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Create a tiddler containing active XSS payloads alongside safe content
		await putTiddler(page, {
			title: 'SharedSecurityNote',
			text: 'Safe shared body text.\n\n<script>window.pwned=1</script>\n<img src=x onerror="window.pwned=2">',
			tags: ['PrivateSecretTag'],
		});
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Navigate to the tiddler and open the ViewToolbar Share Encrypted Link dialog
		await page.evaluate(() => {
			const tw = globalThis.$tw!;
			const story = new tw.Story({ wiki: tw.wiki });
			story.navigateTiddler('SharedSecurityNote');
		});
		const tidFrame = page.locator('[data-tiddler-title="SharedSecurityNote"]');
		await expect(tidFrame).toBeVisible();
		await tidFrame.getByRole('button', { name: 'Share Encrypted Link' }).click();

		// Select burn-after-read (max_views = 1) and create the encrypted link
		await page.locator('[data-testid="share-max-views-select"] select').selectOption('1');
		await page.locator('[data-testid="share-create-btn"] button').click();

		const urlEl = page.locator('[data-testid="share-url-value"]');
		await expect(urlEl).toBeVisible({ timeout: 15_000 });
		const shareUrl = (await urlEl.textContent())?.trim() ?? '';
		expect(shareUrl).toMatch(/\/s\/[A-Za-z0-9_-]+#k=[A-Za-z0-9_-]+$/);

		// Open the share URL in a clean incognito-like context (no wiki cookies/IDB/SW)
		const viewerCtx = await browser.newContext();
		const viewerPage = await viewerCtx.newPage();
		try {
			await viewerPage.goto(shareUrl, { waitUntil: 'domcontentloaded' });

			// #k= fragment MUST be scrubbed immediately before/on load
			await expect.poll(() => viewerPage.url()).not.toContain('#k=');

			// Because max_views = 1, the decrypt click-gate MUST be shown before fetching ciphertext
			const decryptBtn = viewerPage.locator('#decrypt-btn');
			await expect(decryptBtn).toBeVisible();
			await decryptBtn.click();

			// Content decrypts cleanly
			await expect(viewerPage.locator('#note-title')).toHaveText('SharedSecurityNote', { timeout: 15_000 });
			const frameEl = viewerPage.locator('#note-frame');
			await expect(frameEl).toBeVisible();

			// Verify strict empty sandbox attribute on iframe (no allow-scripts, no allow-same-origin)
			const sandboxAttr = await frameEl.getAttribute('sandbox');
			expect(sandboxAttr).toBe('');

			// Verify sanitized srcdoc contains safe text and strips <script> and onerror
			const srcdoc = (await frameEl.getAttribute('srcdoc')) ?? '';
			expect(srcdoc).toContain('Safe shared body text.');
			expect(srcdoc.toLowerCase()).not.toContain('<script');
			expect(srcdoc.toLowerCase()).not.toContain('onerror');

			// Verify neither XSS payload executed on the viewer window
			const pwned = await viewerPage.evaluate(() => (window as unknown as { pwned?: unknown }).pwned ?? null);
			expect(pwned).toBeNull();

			// Verify parent.indexedDB is unreachable from inside the opaque-origin sandboxed iframe
			const iframeAccessBlocked = await viewerPage.evaluate(() => {
				const iframe = document.getElementById('note-frame') as HTMLIFrameElement | null;
				if (!iframe) return false;
				// With sandbox="" (no allow-same-origin), contentDocument is null / cross-origin isolated
				return iframe.contentDocument === null;
			});
			expect(iframeAccessBlocked).toBe(true);

			// Second fetch of the burn-after-read share URL MUST return 404 (use a fresh page so it performs a real HTTP GET)
			const secondPage = await viewerCtx.newPage();
			const secondResp = await secondPage.goto(shareUrl, { waitUntil: 'domcontentloaded' });
			expect(secondResp?.status()).toBe(404);
			await secondPage.close();
		} finally {
			await viewerCtx.close();
		}
	});
});
