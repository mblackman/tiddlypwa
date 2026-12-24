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
	test('Device A revokes Device B -> Device B locks with scoped reason, preserves local IDB, and isolates same-origin Wiki B', async ({ browser, server, diagnostics }) => {
		test.setTimeout(120_000);

		const wikiA = await server.createWiki('wave4-devices-a');
		const wikiB = await server.createWiki('wave4-devices-b');
		const passphrase = 'wave4-devices-passphrase-2026!';

		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const pageA = await ctxA.newPage();
		const pageB = await ctxB.newPage();

		try {
			// Unlock and sync Device A on Wiki A
			await unlockFreshWiki(pageA, wikiA, passphrase);
			await waitForServiceWorkerControlled(pageA);
			expect(await waitForSyncIdle(pageA)).toBe('synced');

			// Unlock and sync Device B on Wiki A in a separate browser context (distinct deviceId via pairing ticket)
			await unlockExistingWiki(pageB, wikiA, passphrase);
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

			// Device A revokes Device B via UI two-step confirmation (403 EDEVICEREVOKED is expected on Device B)
			diagnostics.allowConsoleError(
				/Failed to load resource: the server responded with a status of 403|EDEVICEREVOKED/i,
			);
			await deviceBRow.locator('[data-testid="device-revoke-open-btn"]').click();
			await expect(deviceBRow.locator('[data-testid="device-revoke-confirm"]')).toBeVisible();
			await deviceBRow.locator('[data-testid="device-revoke-confirm-btn"]').click();

			await expect(deviceBRow.locator('[data-testid="device-revoked-badge"]')).toBeVisible({ timeout: 15_000 });

			// Device B's SSE stream drops, gets 403 EDEVICEREVOKED on reconnect, clears the dead device identity,
			// and reloads to the revoked re-pair modal (which persists across manual page refresh)
			await expect(pageB.getByTestId('pair-modal-landing')).toBeVisible({ timeout: 25_000 });

			// Device B must not remain unlocked in a keyless state
			const deviceBReady = await pageB.evaluate(() => Boolean(globalThis.$tw?.syncadaptor?.isReady?.()));
			expect(deviceBReady).toBe(false);

			// QA-33: Lock reason is recorded under the wiki-scoped sessionStorage key (not global)
			const scopedReasons = await pageB.evaluate(() => {
				const scopePath = new URL('.', location.href).pathname;
				return {
					scoped: sessionStorage.getItem(`tiddlypwa:locked-reason:${scopePath}`),
					unscoped: sessionStorage.getItem('tiddlypwa:locked-reason'),
				};
			});
			expect(scopedReasons.scoped).toBe('revoked');
			expect(scopedReasons.unscoped).toBeNull();

			// Non-wipe revocation preserves local encrypted notes in IndexedDB while clearing the remembered session
			const idbStats = await getIndexedDbStats(pageB);
			expect(idbStats.tiddlerCount).toBeGreaterThan(0);
			expect(idbStats.hasSession).toBe(false);

			// Refreshing the revoked browser STILL offers the re-pair flow (never traps user in a password loop)
			await pageB.reload({ waitUntil: 'domcontentloaded' });
			await expect(pageB.getByTestId('pair-modal-landing')).toBeVisible({ timeout: 20_000 });

			// QA-33: Same-origin multi-wiki tab isolation: navigating the same tab to Wiki B must NOT inherit Wiki A's lock reason
			await unlockFreshWiki(pageB, wikiB, passphrase);
			await waitForServiceWorkerControlled(pageB);
			expect(await waitForSyncIdle(pageB)).toBe('synced');

			const wikiBIsolation = await pageB.evaluate((wikiAScope: string) => {
				const scopeB = new URL('.', location.href).pathname;
				return {
					scopeB,
					wikiBReason: sessionStorage.getItem(`tiddlypwa:locked-reason:${scopeB}`),
					wikiAReasonStillScoped: sessionStorage.getItem(`tiddlypwa:locked-reason:${wikiAScope}`),
					ready: Boolean(globalThis.$tw?.syncadaptor?.isReady?.()),
				};
			}, `/${wikiA.halftoken}/`);
			expect(wikiBIsolation.scopeB).toBe(`/${wikiB.halftoken}/`);
			expect(wikiBIsolation.wikiBReason).toBeNull();
			expect(wikiBIsolation.wikiAReasonStillScoped).toBe('revoked');
			expect(wikiBIsolation.ready).toBe(true);

			// Returning to revoked Wiki A still shows the re-pair flow -> re-pair via 8-char code generates fresh deviceId and resumes syncing
			await pageB.goto(wikiA.url, { waitUntil: 'domcontentloaded' });
			await expect(pageB.getByTestId('pair-modal-landing')).toBeVisible({ timeout: 20_000 });
			await pageB.getByTestId('unlock-pair-existing-device-btn').click();
			const repairCodeEl = pageB.getByTestId('pair-modal-code');
			await expect(repairCodeEl).toBeVisible({ timeout: 15_000 });
			const repairCode = ((await repairCodeEl.textContent()) ?? '').trim();

			const cpA = pageA.locator('[data-tiddler-title="$:/ControlPanel"]');
			await cpA.locator('[data-testid="pair-approve-code-input"] input').fill(repairCode);
			await cpA.getByTestId('pair-lookup-code-btn').click();
			await expect(cpA.getByTestId('pair-approval-card')).toBeVisible({ timeout: 15_000 });
			await cpA.getByTestId('pair-approve-unlock-btn').click();

			await expect(pageB.locator('.tc-page-container')).toBeVisible({ timeout: 30_000 });
			expect(await waitForSyncIdle(pageB)).toBe('synced');
			const newDeviceIdB = await pageB.evaluate(
				async () => (await globalThis.$tw!.syncadaptor.ensureLocalDeviceIdentity()).deviceId,
			);
			expect(newDeviceIdB).toBeTruthy();
			expect(newDeviceIdB).not.toBe(deviceIdB);
			expect((await getTiddler(pageB, 'RevokedDeviceLocalNote'))?.text).toBe(
				'Encrypted local note that must remain in IDB across non-wipe revocation.',
			);
		} finally {
			await ctxA.close();
			await ctxB.close();
		}
	});

	test('Device A triggers remote-wipe revocation (wipeRequested: true) -> Device B wipes local IDB to 0 with zero retry storms', async ({ browser, server, diagnostics }) => {
		test.setTimeout(120_000);

		const wiki = await server.createWiki('wave4-devices-remote-wipe');
		const passphrase = 'wave4-wipe-passphrase-2026!';

		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const pageA = await ctxA.newPage();
		const pageB = await ctxB.newPage();

		const postRevokeRequests: Array<{ method: string; url: string }> = [];
		let trackingRequests = false;
		pageB.on('request', (req) => {
			if (!trackingRequests) return;
			const url = req.url();
			if (url.includes('/tid.dly') || url.includes('/api/events')) {
				postRevokeRequests.push({ method: req.method(), url });
			}
		});

		try {
			await unlockFreshWiki(pageA, wiki, passphrase);
			await waitForServiceWorkerControlled(pageA);
			expect(await waitForSyncIdle(pageA)).toBe('synced');

			await unlockExistingWiki(pageB, wiki, passphrase);
			await waitForServiceWorkerControlled(pageB);
			expect(await waitForSyncIdle(pageB)).toBe('synced');

			const deviceIdB = await pageB.evaluate(
				async () => (await globalThis.$tw!.syncadaptor.ensureLocalDeviceIdentity()).deviceId,
			);
			await expect.poll(async () => {
				const st = await getTiddler(pageB, '$:/status/TiddlyPWARealtimeState');
				return st?.text ?? '';
			}, { timeout: 20_000 }).toBe('connected');

			await putTiddler(pageB, {
				title: 'SensitiveNoteToWipe',
				text: 'Must be completely wiped from local IndexedDB upon remote wipe.',
			});
			expect(await waitForSyncIdle(pageB)).toBe('synced');
			expect((await getIndexedDbStats(pageB)).tiddlerCount).toBeGreaterThan(0);

			// Device A initiates Revoke & Remote Wipe via Control Panel -> Devices -> Step-Up modal
			await openControlPanelTiddlyPwaTab(pageA, 'Devices');
			await pageA.locator('[data-testid="devices-refresh-btn"]').click();
			const deviceBRow = pageA.locator('[data-testid="device-row"]', { hasText: deviceIdB });
			await expect(deviceBRow).toBeVisible({ timeout: 15_000 });

			diagnostics.allowConsoleError(
				/Failed to load resource: the server responded with a status of 403|EDEVICEREVOKED/i,
			);
			await deviceBRow.locator('[data-testid="device-revoke-open-btn"]').click();
			await expect(deviceBRow.locator('[data-testid="device-revoke-wipe-btn"]')).toBeVisible();
			await deviceBRow.locator('[data-testid="device-revoke-wipe-btn"]').click();

			// If step-up modal appears (e.g. remembered session without cached basebits), complete it
			const stepupModal = pageA.locator('[data-testid="stepup-modal"]');
			if (await stepupModal.isVisible({ timeout: 1_000 }).catch(() => false)) {
				await stepupModal.locator('[data-testid="stepup-passphrase-input"]').fill(passphrase);
				await stepupModal.locator('button[type="submit"]').click();
				await expect(stepupModal).toBeHidden({ timeout: 20_000 });
			}

			await expect(deviceBRow.locator('[data-testid="device-revoked-badge"]')).toBeVisible({ timeout: 15_000 });

			// Device B locks, reloads to the pairing-first unlock modal, and wipes all local encrypted tiddlers,
			// syncserver credentials, and metadata to 0
			await expect(pageB.getByTestId('pair-modal-landing')).toBeVisible({ timeout: 25_000 });
			await expect.poll(async () => (await getIndexedDbStats(pageB)).tiddlerCount, { timeout: 15_000 }).toBe(0);
			const wipedStats = await getIndexedDbStats(pageB);
			expect(wipedStats.hasSession).toBe(false);
			expect(wipedStats.syncServerCount).toBe(0);
			expect(wipedStats.hasSalt).toBe(false);

			const lockedReason = await pageB.evaluate(() => {
				const scopePath = new URL('.', location.href).pathname;
				return sessionStorage.getItem(`tiddlypwa:locked-reason:${scopePath}`);
			});
			expect(lockedReason).toBe('revoked');

			// Verify zero retry storms: once locked after remote wipe, no repeated /tid.dly or /api/events traffic occurs
			trackingRequests = true;
			await pageB.waitForTimeout(3_000);
			trackingRequests = false;
			expect(postRevokeRequests).toHaveLength(0);
		} finally {
			await ctxA.close();
			await ctxB.close();
		}
	});

	test('Offline-revoked Device B with Tier 2 plugin lands on re-pair modal (no preboot prompt) and #pair= re-pair does not self-revoke Device A', async ({ browser, server }) => {
		test.setTimeout(120_000);

		const wiki = await server.createWiki('offline-revoke-repair');
		const passphrase = 'offline-revoke-repair-passphrase-2026!';

		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const pageA = await ctxA.newPage();
		let pageB = await ctxB.newPage();

		try {
			await unlockFreshWiki(pageA, wiki, passphrase);
			await waitForServiceWorkerControlled(pageA);
			expect(await waitForSyncIdle(pageA)).toBe('synced');

			// Install a tiny Tier 2 JS plugin so tiddlypwa-plugins:<scope> has boot_records
			await putTiddler(pageA, {
				title: '$:/plugins/e2e/offline-revoke-probe',
				type: 'application/json',
				'plugin-type': 'plugin',
				text: JSON.stringify({
					tiddlers: {
						'$:/plugins/e2e/offline-revoke-probe/mod.js': {
							title: '$:/plugins/e2e/offline-revoke-probe/mod.js',
							type: 'application/javascript',
							'module-type': 'startup',
							text: 'exports.name="e2e-offline-revoke-probe";exports.startup=function(){};',
						},
					},
				}),
			});
			expect(await waitForSyncIdle(pageA)).toBe('synced');

			// Unlock Device B (non-remembered) and sync so it has both local tiddlers and Tier 2 boot_records
			await unlockExistingWiki(pageB, wiki, passphrase, { remember: false });
			await waitForServiceWorkerControlled(pageB);
			expect(await waitForSyncIdle(pageB)).toBe('synced');

			const oldDeviceIdB = await pageB.evaluate(
				async () => (await globalThis.$tw!.syncadaptor.ensureLocalDeviceIdentity()).deviceId,
			);

			// Close Device B BEFORE revoking it on Device A (offline/closed revocation)
			await pageB.close();

			await openControlPanelTiddlyPwaTab(pageA, 'Devices');
			await pageA.locator('[data-testid="devices-refresh-btn"]').click();
			const deviceBRow = pageA.locator('[data-testid="device-row"]', { hasText: oldDeviceIdB });
			await expect(deviceBRow).toBeVisible({ timeout: 15_000 });
			await deviceBRow.locator('[data-testid="device-revoke-open-btn"]').click();
			await deviceBRow.locator('[data-testid="device-revoke-confirm-btn"]').click();
			await expect(deviceBRow.locator('[data-testid="device-revoked-badge"]')).toBeVisible({ timeout: 15_000 });

			// 1. Reopening the wiki URL on offline-revoked Device B must skip preboot passphrase prompt and land on pair-modal-landing
			pageB = await ctxB.newPage();
			await pageB.goto(wiki.url, { waitUntil: 'domcontentloaded' });
			await expect(pageB.locator('.tiddlypwa-preboot-unlock')).toHaveCount(0);
			await expect(pageB.getByTestId('pair-modal-landing')).toBeVisible({ timeout: 20_000 });

			// 2. Also verify opening a #pair= link directly on an offline-revoked browser rotates deviceId and does NOT self-revoke Device A
			const cpA = pageA.locator('[data-tiddler-title="$:/ControlPanel"]');
			await cpA.getByTestId('pair-start-btn').click();
			await expect(cpA.getByTestId('pair-copy-link-btn')).toBeVisible({ timeout: 15_000 });
			const pairUrl = String((await getTiddler(pageA, '$:/temp/TiddlyPWAPairUrl'))?.text ?? '').trim();
			expect(pairUrl).toContain('#pair=');

			await pageB.goto('about:blank');
			await pageB.goto(pairUrl, { waitUntil: 'domcontentloaded' });
			await expect(cpA.getByTestId('pair-approval-card')).toBeVisible({ timeout: 20_000 });
			await cpA.getByTestId('pair-approve-unlock-btn').click();

			// Device B unlocks with a brand-new deviceId and Device A remains unlocked and synced
			await expect(pageB.locator('.tc-page-container')).toBeVisible({ timeout: 30_000 });
			expect(await waitForSyncIdle(pageB)).toBe('synced');
			expect(await waitForSyncIdle(pageA)).toBe('synced');
			const newDeviceIdB = await pageB.evaluate(
				async () => (await globalThis.$tw!.syncadaptor.ensureLocalDeviceIdentity()).deviceId,
			);
			expect(newDeviceIdB).not.toBe(oldDeviceIdB);
		} finally {
			await ctxA.close();
			await ctxB.close();
		}
	});

	test('ZK single-tiddler share: XSS blocked, sandboxed iframe isolates parent.indexedDB, #k= scrubbed, burn-after-read returns 404', async ({ browser, page, server, diagnostics }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('wave4-sharing');
		const passphrase = 'wave4-sharing-passphrase-2026!';

		await unlockFreshWiki(page, wiki, passphrase);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Create a tiddler containing active XSS payloads alongside safe content.
		// Narrowly allow expected browser console diagnostics caused by <img src=x>,
		// sandbox="" iframe blocking scripts, and the burn-after-read 404.
		diagnostics.allowConsoleError(
			/Blocked script execution in 'about:(?:blank|srcdoc)'|Failed to load resource: the server responded with a status of 404/i,
		);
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
