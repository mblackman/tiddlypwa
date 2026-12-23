import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import {
	expect,
	getIndexedDbStats,
	getSyncStatus,
	getTiddler,
	putTiddler,
	test,
	triggerSync,
	unlockExistingWiki,
	unlockFreshWiki,
	unlockPrompt,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
	waitForWikiReady,
} from '../harness/index.ts';

async function openControlPanelTiddlyPwaTab(page: Page, subTabCaption: string): Promise<void> {
	await page.evaluate(() => {
		const story = new window.$tw.Story({ wiki: window.$tw.wiki });
		story.navigateTiddler('$:/ControlPanel');
	});
	const cpFrame = page.locator('[data-tiddler-title="$:/ControlPanel"]');
	await expect(cpFrame).toBeVisible();

	const storageAndSyncTab = cpFrame.getByRole('tab', { name: 'Storage and Sync', exact: true });
	await expect(storageAndSyncTab).toBeVisible();
	await storageAndSyncTab.click();

	const subTab = cpFrame.getByRole('tab', { name: subTabCaption, exact: true });
	await expect(subTab).toBeVisible();
	await subTab.click();
}

test.describe('PWA surfaces & auth flows', () => {
	test('@smoke fresh unlock, password mismatch, wrong passphrase error, and re-unlock', async ({ page, server }) => {
		const wiki = await server.createWiki('auth-fresh-smoke');
		const passphrase = 'correct-horse-battery-staple-99!';

		await page.goto(wiki.urlWithToken, { waitUntil: 'domcontentloaded' });

		const passInput = page.locator('#tiddlypwa-password');
		const confirmInput = page.locator('#tiddlypwa-password-confirm');
		const submitBtn = page.locator('.tiddlypwa-form button[type="submit"]');

		await expect(passInput).toBeVisible();
		await expect(passInput).toBeEnabled();
		await expect(confirmInput).toBeVisible();
		await expect(submitBtn).toHaveText('Create & Encrypt Wiki');

		// Confirm mismatch validation blocks submission without closing modal
		await passInput.fill(passphrase);
		await confirmInput.fill('different-passphrase');
		await submitBtn.click();
		await expect(page.locator('.tiddlypwa-form-error')).toContainText('Passwords do not match');

		// Matching passphrase unlocks fresh wiki with real Argon2id + AES-GCM + IndexedDB
		await confirmInput.fill(passphrase);
		await submitBtn.click();
		await waitForWikiReady(page);

		const swUrl = await waitForServiceWorkerControlled(page);
		expect(swUrl).toBe(`${wiki.scopeUrl}sw.js`);
		expect(await waitForSyncIdle(page)).toBe('synced');

		await putTiddler(page, {
			title: 'AuthPersistenceCheck',
			text: 'Encrypted payload verified after reload.',
		});
		await waitForSyncIdle(page);

		// Reload without "remember password" -> must prompt for password (login mode, no confirm box)
		await page.reload({ waitUntil: 'domcontentloaded' });
		await expect(passInput).toBeVisible();
		await expect(passInput).toBeEnabled();
		await expect(confirmInput).toHaveCount(0);
		await expect(submitBtn).toHaveText('Log in');

		// Wrong passphrase shows error and keeps modal open
		await passInput.fill('definitely-wrong-passphrase');
		await submitBtn.click();
		await expect(page.locator('.tiddlypwa-form-error')).toContainText('Wrong password!');
		await expect(passInput).toBeEnabled();

		// Correct passphrase unlocks and decrypts persisted tiddler
		await passInput.fill(passphrase);
		await submitBtn.click();
		await waitForWikiReady(page);

		const saved = await getTiddler(page, 'AuthPersistenceCheck');
		expect(saved?.text).toBe('Encrypted payload verified after reload.');
	});

	test('remembered session reloads without prompt, forget restores prompt, and admin reauth resets server auth', async ({ page, browser, server }) => {
		const wiki = await server.createWiki('auth-remember-reauth');
		const passphrase = 'remember-flow-passphrase-42!';

		await unlockFreshWiki(page, wiki, passphrase);
		await waitForServiceWorkerControlled(page);
		await waitForSyncIdle(page);

		await putTiddler(page, {
			title: 'RememberedTiddler',
			text: 'Available immediately on remembered reload.',
		});
		await waitForSyncIdle(page);

		// Enable "Remember it" via ControlPanel -> Storage and Sync -> Security & Lock
		await openControlPanelTiddlyPwaTab(page, 'Security & Lock');
		const cpFrame = page.locator('[data-tiddler-title="$:/ControlPanel"]');
		await cpFrame.getByTestId('security-advanced-details').locator('> summary').click();
		const rememberBtn = cpFrame.getByRole('button', { name: 'Remember it', exact: true });
		await expect(rememberBtn).toBeVisible();

		page.once('dialog', (dialog) => dialog.accept());
		await rememberBtn.click();

		const forgetBtn = cpFrame.getByRole('button', { name: 'Forget it', exact: true });
		await expect(forgetBtn).toBeVisible();
		const idbRemembered = await getIndexedDbStats(page);
		expect(idbRemembered.hasSession).toBe(true);

		// Reload must unlock automatically without showing the password prompt
		await page.reload({ waitUntil: 'domcontentloaded' });
		await waitForWikiReady(page);
		await expect(page.locator('#tiddlypwa-password')).toHaveCount(0);
		expect((await getTiddler(page, 'RememberedTiddler'))?.text).toBe(
			'Available immediately on remembered reload.',
		);

		// Forget password -> clears session store so next reload prompts again
		await openControlPanelTiddlyPwaTab(page, 'Security & Lock');
		await expect(cpFrame.getByRole('button', { name: 'Forget it', exact: true })).toBeVisible();
		await cpFrame.getByRole('button', { name: 'Forget it', exact: true }).click();
		const advDetailsAfterForget = cpFrame.getByTestId('security-advanced-details');
		if (!(await advDetailsAfterForget.evaluate((el) => (el as HTMLDetailsElement).open))) {
			await advDetailsAfterForget.locator('> summary').click();
		}
		await expect(cpFrame.getByRole('button', { name: 'Remember it', exact: true })).toBeVisible();

		await expect.poll(async () => (await getIndexedDbStats(page)).hasSession).toBe(false);

		await page.reload({ waitUntil: 'domcontentloaded' });
		await expect(page.locator('#tiddlypwa-password')).toBeVisible();
		await unlockPrompt(page, passphrase);

		// Admin reauth clears server authcode & salt so bootstrap returns state: 'fresh'
		await server.reauthWiki(wiki.token);
		const bootstrapResp = await page.request.get(`${wiki.scopeUrl}bootstrap.json`);
		expect(bootstrapResp.ok()).toBe(true);
		const bootstrapData = await bootstrapResp.json();
		expect(bootstrapData.state).toBe('fresh');

		// Existing unlocked device can re-bind server authcode & salt by syncing again
		await triggerSync(page);
		const reboundBootstrap = await (await page.request.get(`${wiki.scopeUrl}bootstrap.json`)).json();
		expect(reboundBootstrap.state).toBe('existing');
		expect(reboundBootstrap.salt).toBeTruthy();

		// A fresh browser context can unlock the re-bound wiki with the passphrase and receive synced content
		const freshCtx = await browser.newContext();
		try {
			const freshPage = await freshCtx.newPage();
			await unlockExistingWiki(freshPage, wiki, passphrase);
			await waitForSyncIdle(freshPage);
			await expect
				.poll(async () => (await getTiddler(freshPage, 'RememberedTiddler'))?.text)
				.toBe('Available immediately on remembered reload.');
		} finally {
			await freshCtx.close();
		}
	});

	test('QR pairing flow pairs Device B with passphrase and Device C with instant-unlock key', async ({ browser, server }) => {
		const wiki = await server.createWiki('qr-pairing');
		const passphrase = 'qr-pairing-master-passphrase-2026!';

		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		const ctxC = await browser.newContext();
		try {
			const pageA = await ctxA.newPage();
			await unlockFreshWiki(pageA, wiki, passphrase);
			await waitForServiceWorkerControlled(pageA);
			await waitForSyncIdle(pageA);

			await putTiddler(pageA, {
				title: 'PairedFromDeviceA',
				text: 'Synced via QR pairing flow.',
			});
			await waitForSyncIdle(pageA);

			// Open Devices tab on Device A (contains Pair a New Device)
			await openControlPanelTiddlyPwaTab(pageA, 'Devices');
			const cpA = pageA.locator('[data-tiddler-title="$:/ControlPanel"]');

			// Verify QR SVG is rendered inside .tiddlypwa-qr-mat
			const qrSvg = cpA.locator('.tiddlypwa-qr-mat svg');
			await expect(qrSvg).toBeVisible();

			// Expand pairing link disclosure and extract URL
			const pairDetails = cpA.locator('details', { hasText: 'View or Copy Pairing Link' });
			await pairDetails.locator('summary').click();
			const pairUrlEl = pairDetails.locator('.tiddlypwa-code-block');
			await expect(pairUrlEl).toContainText('#token=');

			const standardPairUrl = (await pairUrlEl.textContent())?.trim() ?? '';
			const parsedStandard = new URL(standardPairUrl);
			const standardParams = new URLSearchParams(parsedStandard.hash.slice(1));
			expect(standardParams.get('token')).toBe(wiki.token);
			expect(standardParams.get('salt')).toBeTruthy();
			expect(standardParams.get('key')).toBeNull();

			// Open standard pairing URL on Device B -> paired notice, readonly token prefilled
			const pageB = await ctxB.newPage();
			await pageB.goto(standardPairUrl, { waitUntil: 'domcontentloaded' });

			await expect(pageB.locator('.tiddlypwa-paired-notice')).toContainText('Device Paired');
			const tokenInputB = pageB.locator('#tiddlypwa-sync-token');
			await expect(tokenInputB).toHaveValue(wiki.token);
			expect(await tokenInputB.evaluate((el) => (el as HTMLInputElement).readOnly)).toBe(true);

			// Unlock Device B with Device A's passphrase and verify synced content arrives
			await unlockPrompt(pageB, passphrase);
			await waitForSyncIdle(pageB);
			await expect
				.poll(async () => (await getTiddler(pageB, 'PairedFromDeviceA'))?.text)
				.toBe('Synced via QR pairing flow.');

			// Now enable Instant-Unlock Key on Device A and pair Device C without typing passphrase
			const includeKeyCheckbox = cpA.locator('label', {
				hasText: 'Include Instant-Unlock Key in QR Code',
			}).locator('input[type="checkbox"]');
			await includeKeyCheckbox.check();
			await expect(pairUrlEl).toContainText('key=');

			const instantPairUrl = (await pairUrlEl.textContent())?.trim() ?? '';
			const instantParams = new URLSearchParams(new URL(instantPairUrl).hash.slice(1));
			expect(instantParams.get('key')).toBeTruthy();

			const pageC = await ctxC.newPage();
			await pageC.goto(instantPairUrl, { waitUntil: 'domcontentloaded' });
			await waitForWikiReady(pageC);
			await expect(pageC.locator('#tiddlypwa-password')).toHaveCount(0);
			await waitForSyncIdle(pageC);
			await expect
				.poll(async () => (await getTiddler(pageC, 'PairedFromDeviceA'))?.text)
				.toBe('Synced via QR pairing flow.');
		} finally {
			await Promise.all([ctxA.close(), ctxB.close(), ctxC.close()]);
		}
	});

	test('Web Share Target ingests shared notes, cleans URL, and deduplicates duplicate titles', async ({ page, server }) => {
		const wiki = await server.createWiki('share-target');
		const passphrase = 'share-target-passphrase-123!';

		await unlockFreshWiki(page, wiki, passphrase);
		await waitForServiceWorkerControlled(page);
		await waitForSyncIdle(page);

		// Remember session so subsequent share-target navigations auto-unlock before share-target startup
		await openControlPanelTiddlyPwaTab(page, 'Security & Lock');
		const cpShare = page.locator('[data-tiddler-title="$:/ControlPanel"]');
		await cpShare.getByTestId('security-advanced-details').locator('> summary').click();
		page.once('dialog', (dialog) => dialog.accept());
		await cpShare
			.getByRole('button', { name: 'Remember it', exact: true })
			.click();
		await expect.poll(async () => (await getIndexedDbStats(page)).hasSession).toBe(true);

		const shareQuery =
			'?share-target=1&title=Saved+Article&text=Interesting+excerpt&url=https%3A%2F%2Fexample.com%2Farticle';

		// First share creates "Shared Note: Saved Article" and scrubs query string
		await page.goto(`${wiki.url}${shareQuery}`, { waitUntil: 'domcontentloaded' });
		await waitForWikiReady(page);
		await waitForSyncIdle(page);

		expect(await page.evaluate(() => window.location.search)).toBe('');
		const firstShare = await getTiddler(page, 'Shared Note: Saved Article');
		expect(firstShare?.text).toBe('Interesting excerpt\n\nhttps://example.com/article');
		expect(firstShare?.tags).toEqual(['Shared', 'Inbox']);
		await expect(
			page.locator('[data-tiddler-title="Shared Note: Saved Article"]'),
		).toBeVisible();

		// Duplicate share with identical title/content generates a unique title via generateNewTitle
		// rather than overwriting the existing note
		await page.goto(`${wiki.url}${shareQuery}`, { waitUntil: 'domcontentloaded' });
		await waitForWikiReady(page);
		await waitForSyncIdle(page);

		expect(await page.evaluate(() => window.location.search)).toBe('');
		const originalStillIntact = await getTiddler(page, 'Shared Note: Saved Article');
		const secondShare = await getTiddler(page, 'Shared Note: Saved Article 1');
		expect(originalStillIntact?.text).toBe('Interesting excerpt\n\nhttps://example.com/article');
		expect(secondShare?.text).toBe('Interesting excerpt\n\nhttps://example.com/article');
		expect(secondShare?.tags).toEqual(['Shared', 'Inbox']);

		// Titleless share uses formatted timestamp without "[object Object]"
		await page.goto(`${wiki.url}?share-target=1&text=Quick+capture`, {
			waitUntil: 'domcontentloaded',
		});
		await waitForWikiReady(page);
		await waitForSyncIdle(page);

		const sharedTitles = await page.evaluate(() => window.$tw.wiki.getTiddlersWithTag('Shared') as string[]);
		const timestampedTitle = sharedTitles.find(
			(t) =>
				t.startsWith('Shared Note: ') &&
				t !== 'Shared Note: Saved Article' &&
				t !== 'Shared Note: Saved Article 1',
		);
		expect(timestampedTitle).toBeTruthy();
		expect(timestampedTitle).not.toContain('[object Object]');
		expect(timestampedTitle).toMatch(/^Shared Note: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
	});

	test('mobile viewport (notebook-mobile 390x844) editing, sync status indicator, and offline behavior', async ({ browser, server }) => {
		const wiki = await server.createWiki('mobile-viewport');
		const passphrase = 'mobile-viewport-passphrase-88!';

		const context = await browser.newContext({
			viewport: { width: 390, height: 844 },
		});
		try {
			const page = await context.newPage();
			await unlockFreshWiki(page, wiki, passphrase);
			await waitForServiceWorkerControlled(page);
			await waitForSyncIdle(page);

			// Notebook mobile bottombar should be visible at 390x844
			const bottombar = page.locator('.nc-bottombar');
			await expect(bottombar).toBeVisible();

			// Toggle sidebar open from mobile bottombar, then verify navigation auto-closes it
			const menuToggle = bottombar.locator('.sidebar-toggle');
			await expect(menuToggle).toBeVisible();
			await menuToggle.click();
			await expect(page.locator('.nc-sidebar')).toBeVisible();

			// Clicking a tiddler link inside .nc-sidebar goes through $navigator -> th-navigating -> notebookSidebarNav.js closes .nc-sidebar
			const openSectionBtn = page.locator('.nc-sidebar').getByRole('button', { name: 'Open', exact: true });
			await expect(openSectionBtn).toBeVisible();
			await openSectionBtn.click();
			const gettingStartedLink = page.locator('.nc-sidebar').getByRole('link', { name: 'GettingStarted', exact: true });
			await expect(gettingStartedLink).toBeVisible();
			await gettingStartedLink.click();
			await expect(page.locator('.nc-sidebar')).toBeHidden();

			// Create and edit a new tiddler on mobile
			const newTiddlerBtn = bottombar.getByRole('button', { name: 'new tiddler', exact: true });
			await expect(newTiddlerBtn).toBeVisible();
			await newTiddlerBtn.click();

			const editFrame = page.locator('.tc-tiddler-edit-frame').first();
			await expect(editFrame).toBeVisible();

			const titleInput = editFrame.locator('input.tc-titlebar.tc-edit-texteditor');
			await titleInput.fill('MobileViewportNote');

			// Fill editor body (TiddlyWiki renders the text editor inside an iframe by default)
			const directTextarea = editFrame.locator('textarea.tc-edit-texteditor');
			if (await directTextarea.isVisible()) {
				await directTextarea.fill('Created on 390x844 mobile viewport.');
			} else {
				const bodyInput = editFrame
					.frameLocator('iframe')
					.getByRole('textbox', { name: 'Type the text for this tiddler' });
				await expect(bodyInput).toBeVisible();
				await bodyInput.fill('Created on 390x844 mobile viewport.');
			}

			const saveTidBtn = editFrame.getByRole('button', { name: 'Confirm changes to this tiddler' });
			await saveTidBtn.click();

			await expect(page.locator('[data-tiddler-title="MobileViewportNote"]')).toBeVisible();
			await waitForSyncIdle(page);
			expect((await getTiddler(page, 'MobileViewportNote'))?.text).toBe(
				'Created on 390x844 mobile viewport.',
			);

			// Check Sync Status dialog shows "Status: Up to date"
			const syncStatusBtn = bottombar.locator('button[aria-label="Sync Status"]');
			await expect(syncStatusBtn).toBeVisible();
			await expect(page.locator('body')).toHaveClass(/tiddlypwa-sync-state-synced/);
			await syncStatusBtn.click();

			const syncModal = page.locator('.tc-modal-wrapper .tc-modal');
			await expect(syncModal).toBeVisible();
			await expect(syncModal).toContainText('Status: Up to date');
			await syncModal.locator('.tc-modal-footer button').first().click();
			await expect(syncModal).toHaveCount(0);

			// Switch offline -> verify offline indicator class, status tiddler, and Sync Status dialog
			await context.setOffline(true);
			await expect(page.locator('body')).toHaveClass(/tiddlypwa-sync-state-offline/);
			expect((await getSyncStatus(page)).online).toBe(false);
			expect((await getSyncStatus(page)).state).toBe('offline');

			await syncStatusBtn.click();
			await expect(syncModal).toBeVisible();
			await expect(syncModal).toContainText('Status: Offline');
			await syncModal.locator('.tc-modal-footer button').first().click();
			await expect(syncModal).toHaveCount(0);

			// Save a note while offline -> persists locally in IndexedDB
			await putTiddler(page, {
				title: 'OfflineMobileNote',
				text: 'Saved while offline on mobile.',
			});
			await expect.poll(async () => (await getTiddler(page, 'OfflineMobileNote'))?.text).toBe(
				'Saved while offline on mobile.',
			);

			// Reconnect -> automatically transitions back to synced and flushes pending edits
			await context.setOffline(false);
			await expect(page.locator('body')).toHaveClass(/tiddlypwa-sync-state-synced/);
			expect(await waitForSyncIdle(page)).toBe('synced');
			expect((await getSyncStatus(page)).unsyncedCount).toBe(0);
		} finally {
			await context.close();
		}
	});

	test('@smoke export single-file flow produces valid non-empty HTML without TiddlyPWA plugin', async ({ page, server }) => {
		const wiki = await server.createWiki('export-single-file');
		const passphrase = 'export-single-file-passphrase-55!';
		// PWASaver.canSave currently requires https: or hostname === 'localhost' (see FINDINGS.md)
		const localhostUrl = wiki.urlWithToken.replace('http://127.0.0.1:', 'http://localhost:');

		await unlockFreshWiki(page, localhostUrl, passphrase, { token: wiki.token });
		await waitForServiceWorkerControlled(page);
		await waitForSyncIdle(page);

		await putTiddler(page, {
			title: 'ExportVerificationTiddler',
			text: 'Single-file HTML export verification payload 987654.',
		});
		await waitForSyncIdle(page);

		// Open TiddlyPWA Save Dialog via the page-controls "save changes" button
		const saveWikiBtn = page.getByRole('button', { name: 'save changes', exact: true }).first();
		await expect(saveWikiBtn).toBeVisible();
		await saveWikiBtn.click();

		const saveModal = page.locator('.tc-modal-wrapper .tc-modal');
		await expect(saveModal).toBeVisible();

		const exportTab = saveModal.getByRole('tab', { name: 'Export Single-File', exact: true });
		await expect(exportTab).toBeVisible();
		await exportTab.click();

		const exportBtn = saveModal.getByRole('button', {
			name: 'save this wiki without TiddlyPWA',
			exact: true,
		});
		await expect(exportBtn).toBeVisible();

		const [download] = await Promise.all([
			page.waitForEvent('download'),
			exportBtn.click(),
		]);

		expect(download.suggestedFilename()).toMatch(/\.html$/i);
		const filePath = await download.path();
		expect(filePath).toBeTruthy();

		const html = await readFile(filePath!, 'utf8');
		expect(html.length).toBeGreaterThan(100_000);
		expect(html.toLowerCase()).toContain('<!doctype html>');
		expect(html).toContain('</html>');
		expect(html).toContain('ExportVerificationTiddler');
		expect(html).toContain('Single-file HTML export verification payload 987654.');
		expect(html).not.toContain('$:/plugins/mblackman/tiddlypwa/main.js');
	});

	test('PWASaver save-dialog works on loopback 127.0.0.1 secure context', async ({ page, server }) => {
		const wiki = await server.createWiki('saver-loopback-bug');
		await unlockFreshWiki(page, wiki.loopbackIpUrlWithToken, 'saver-loopback-passphrase-11!', {
			token: wiki.token,
		});
		await waitForSyncIdle(page);

		expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
		const saveWikiBtn = page.getByRole('button', { name: 'save changes', exact: true }).first();
		await saveWikiBtn.click();

		// TiddlyPWA save-dialog modal opens on 127.0.0.1 loopback secure contexts
		await expect(page.locator('.tc-modal-wrapper .tc-modal')).toBeVisible({ timeout: 3_000 });
	});

	test('pairing URL hash secrets (token/salt/key) stay scrubbed after boot-gate releases story', async ({ browser, server }) => {
		const wiki = await server.createWiki('pairing-hash-scrub-bug');
		const passphrase = 'pairing-hash-scrub-passphrase-11!';

		const ctxA = await browser.newContext();
		const ctxB = await browser.newContext();
		try {
			const pageA = await ctxA.newPage();
			await unlockFreshWiki(pageA, wiki, passphrase);
			await waitForSyncIdle(pageA);

			await openControlPanelTiddlyPwaTab(pageA, 'Devices');
			const cpA = pageA.locator('[data-tiddler-title="$:/ControlPanel"]');
			const pairDetails = cpA.locator('details', { hasText: 'View or Copy Pairing Link' });
			await pairDetails.locator('summary').click();
			const pairUrlEl = pairDetails.locator('.tiddlypwa-code-block');
			await expect(pairUrlEl).toContainText('#token=');
			const pairUrl = (await pairUrlEl.textContent())?.trim() ?? '';

			const pageB = await ctxB.newPage();
			await pageB.goto(pairUrl, { waitUntil: 'domcontentloaded' });
			await expect(pageB.locator('.tiddlypwa-paired-notice')).toContainText('Device Paired');

			// Pairing secrets remain scrubbed from window.location.hash
			expect(await pageB.evaluate(() => window.location.hash)).toBe('');
		} finally {
			await Promise.all([ctxA.close(), ctxB.close()]);
		}
	});
});
