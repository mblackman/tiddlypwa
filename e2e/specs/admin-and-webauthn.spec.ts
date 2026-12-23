import {
	expect,
	getTiddler,
	putTiddler,
	test,
	unlockFreshWiki,
	unlockPrompt,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const WIKI_PASSPHRASE = 'admin-webauthn-wiki-passphrase-2026!';

test.describe('Admin Dashboard, Strict Reauth (QA-04, QA-05) & WebAuthn Passkeys', () => {
	test('Admin Dashboard login, wiki create, strict reauth SSE disconnect + anti-hijack, and persistent Mint Re-enrollment Ticket', async ({ browser, page, server, diagnostics }) => {
		test.setTimeout(120_000);

		// 1. Open real Admin Dashboard at '/' and log in with admin password
		await page.goto(`${server.baseUrl}/`, { waitUntil: 'domcontentloaded' });
		await expect(page.locator('#login')).toBeVisible();
		await page.locator('#atoken').fill(server.adminPassword);
		await page.locator('#login button').click();

		await expect(page.locator('#loggedin')).toBeVisible({ timeout: 15_000 });
		await expect(page.locator('#sessionbadge')).toContainText('Signed in via Admin Token');

		// 2. Create a wiki via the Admin Dashboard UI form
		await page.locator('#create').click();
		await expect(page.locator('#createform')).toBeVisible();
		await page.locator('#newnote').fill('AdminCreatedStrictReauthWiki');

		// Creating a wiki calls window.open() for the new wiki; handle popup cleanly
		const [popup] = await Promise.all([
			page.context().waitForEvent('page'),
			page.locator('#createform button[type="submit"]').click(),
		]);
		await popup.close();

		const wikiRow = page.locator('#wikirows tr', { hasText: 'AdminCreatedStrictReauthWiki' });
		await expect(wikiRow).toBeVisible({ timeout: 15_000 });
		const wikiToken = ((await wikiRow.locator('.token-text').getAttribute('data-full-token')) ?? '').trim();
		expect(wikiToken.length).toBeGreaterThan(16);
		const halftoken = wikiToken.slice(0, Math.floor(wikiToken.length / 2));
		const wikiUrl = `${server.baseUrl}/${halftoken}/app.html`;
		const wikiUrlWithToken = `${wikiUrl}?token=${encodeURIComponent(wikiToken)}`;

		// 3. Open the newly created wiki in a separate browser context, unlock it, verify active SSE, and save a tiddler
		const wikiCtx = await browser.newContext({ serviceWorkers: 'allow' });
		const wikiPage = await wikiCtx.newPage();
		try {
			await unlockFreshWiki(wikiPage, wikiUrlWithToken, WIKI_PASSPHRASE, { token: wikiToken });
			await waitForServiceWorkerControlled(wikiPage);
			expect(await waitForSyncIdle(wikiPage)).toBe('synced');

			await expect.poll(
				async () => (await getTiddler(wikiPage, '$:/status/TiddlyPWARealtimeState'))?.text ?? '',
				{ timeout: 15_000 },
			).toBe('connected');

			await putTiddler(wikiPage, {
				title: 'PreReauthNote',
				text: 'Synced before admin triggered strict reauth.',
			});
			expect(await waitForSyncIdle(wikiPage)).toBe('synced');

			// 4. QA-04 & QA-05: Admin opens More menu -> "Clear Auth" -> confirms in native <dialog>
			diagnostics.allowConsoleError(
				/Failed to load resource: the server responded with a status of 40[13]|EDEVICEUNREGISTERED|EPAIRINGREQUIRED/i,
			);
			await wikiRow.getByRole('button', { name: /More actions/i }).click();
			await wikiRow.getByRole('button', { name: 'Clear Auth', exact: true }).click();
			const confirmDlg = page.locator('#confirm-dialog');
			await expect(confirmDlg).toBeVisible();
			await confirmDlg.locator('#confirm-submit-btn').click();

			// Ticket modal appears with one-time re-enrollment ticket, launch URL, and QR SVG
			const ticketBox = page.locator('#ticketbox');
			await expect(ticketBox).toBeVisible({ timeout: 15_000 });
			await expect(page.locator('#ticket-qr-wrap svg')).toBeVisible();
			const firstTicket = ((await page.locator('#ticketboxcode').textContent()) ?? '').trim();
			expect(firstTicket.length).toBeGreaterThan(8);

			// Dismiss ticket modal to inspect the table row
			await page.locator('#ticketdismissbtn').click();
			await expect(ticketBox).toBeHidden();

			// Row displays persistent "Re-enrollment required" badge and "Mint Re-enrollment Ticket" button
			await expect(wikiRow.locator('.reauth-badge')).toHaveText('Re-enrollment required');
			const mintBtn = wikiRow.getByRole('button', { name: 'Mint Re-enrollment Ticket', exact: true });
			await expect(mintBtn).toBeVisible();

			// QA-04: Open wiki tab's SSE stream MUST disconnect promptly
			await expect.poll(
				async () => (await getTiddler(wikiPage, '$:/status/TiddlyPWARealtimeState'))?.text ?? '',
				{ timeout: 15_000 },
			).not.toBe('connected');

			// QA-04: Open tab MUST NOT be able to silently hijack reauth by syncing without a ticket
			await wikiPage.evaluate(() => {
				globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-sync' });
			});
			await wikiPage.waitForTimeout(1_500);

			const bootstrapAfterHijackAttempt = await (
				await page.request.get(`${server.baseUrl}/${halftoken}/bootstrap.json`)
			).json();
			expect(bootstrapAfterHijackAttempt.state).toBe('fresh');

			// 5. QA-05: Click persistent "Mint Re-enrollment Ticket" and re-enroll
			await mintBtn.click();
			await expect(ticketBox).toBeVisible({ timeout: 15_000 });
			const mintedTicket = ((await page.locator('#ticketboxcode').textContent()) ?? '').trim();
			const mintedUrl = ((await page.locator('#ticketboxurl').textContent()) ?? '').trim();
			expect(mintedTicket.length).toBeGreaterThan(8);
			expect(mintedTicket).not.toBe(firstTicket);
			expect(mintedUrl).toContain(`#token=${wikiToken}&ticket=`);
			await page.locator('#ticketdismissbtn').click();
			await expect(ticketBox).toBeHidden();

			// Re-enroll the wiki tab using the minted one-time re-enrollment link
			await wikiPage.goto('about:blank');
			await wikiPage.goto(mintedUrl, { waitUntil: 'domcontentloaded' });
			await unlockPrompt(wikiPage, WIKI_PASSPHRASE);
			expect(await waitForSyncIdle(wikiPage)).toBe('synced');

			await expect.poll(
				async () => (await getTiddler(wikiPage, '$:/status/TiddlyPWARealtimeState'))?.text ?? '',
				{ timeout: 15_000 },
			).toBe('connected');
			expect((await getTiddler(wikiPage, 'PreReauthNote'))?.text).toBe(
				'Synced before admin triggered strict reauth.',
			);

			// Refresh Admin Dashboard -> reauth_required cleared, badge and Mint button disappear
			await page.locator('#refresh').click();
			await expect(wikiRow.locator('.reauth-badge')).toHaveCount(0);
			await expect(wikiRow.getByRole('button', { name: 'Mint Re-enrollment Ticket', exact: true })).toHaveCount(0);
		} finally {
			await wikiCtx.close();
		}
	});

	test('Chromium CDP Virtual Authenticator registers and authenticates Admin Passkey and checks Vault Biometric PRF capability', async ({ browserName, context, page, server }) => {
		test.skip(browserName !== 'chromium', 'CDP WebAuthn virtual authenticator is Chromium-only');
		test.setTimeout(90_000);

		const cdp = await context.newCDPSession(page);
		await cdp.send('WebAuthn.enable', { enableUI: false });
		const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
			options: {
				protocol: 'ctap2',
				transport: 'internal',
				hasResidentKey: true,
				hasUserVerification: true,
				isUserVerified: true,
				automaticPresenceSimulation: true,
			},
		});

		try {
			// 1. Log into Admin Dashboard via Admin Token, open Security & Passkeys, and register a real WebAuthn Passkey
			await page.goto(`${server.baseUrl}/`, { waitUntil: 'domcontentloaded' });
			await page.locator('#atoken').fill(server.adminPassword);
			await page.locator('#login button[type="submit"]').click();
			await expect(page.locator('#loggedin')).toBeVisible({ timeout: 15_000 });

			await page.locator('[data-nav="security"]').click();
			await expect(page.locator('#view-security')).toBeVisible();
			await page.locator('#passkeylabel').fill('E2E Virtual Touch ID');
			await page.locator('#registerpasskey').click();

			const pkRow = page.locator('#passkeyrows tr', { hasText: 'E2E Virtual Touch ID' });
			await expect(pkRow).toBeVisible({ timeout: 15_000 });

			// Rename passkey inline
			await pkRow.getByRole('button', { name: /Rename passkey/i }).click();
			await page.locator('#passkeyrows .inline-edit-input').fill('E2E Renamed Key');
			await page.locator('#passkeyrows .inline-edit-form button[type="submit"]').click();
			await expect(page.locator('#passkeyrows tr', { hasText: 'E2E Renamed Key' })).toBeVisible({ timeout: 15_000 });

			// 2. Log out and sign back in purely via WebAuthn Passkey ceremony
			await page.locator('#logout').click();
			await expect(page.locator('#login')).toBeVisible();
			const pkLoginBtn = page.locator('#passkeyloginbtn');
			await expect(pkLoginBtn).toBeVisible({ timeout: 15_000 });

			await pkLoginBtn.click();
			await expect(page.locator('#loggedin')).toBeVisible({ timeout: 15_000 });
			await expect(page.locator('#sessionbadge')).toContainText('Signed in via Passkey (E2E Renamed Key)');
			await page.locator('[data-nav="security"]').click();
			await expect(page.locator('#passkeyrows tr', { hasText: 'E2E Renamed Key' })).toBeVisible();

			// 3. Check Vault Biometric PRF UI under the virtual authenticator in a fresh tab (keeps Admin Dashboard untouched)
			const wiki = await server.createWiki('webauthn-vault-prf-check');
			const wikiPage = await context.newPage();
			const wikiCdp = await context.newCDPSession(wikiPage);
			await wikiCdp.send('WebAuthn.enable', { enableUI: false });
			const { authenticatorId: wikiAuthId } = await wikiCdp.send('WebAuthn.addVirtualAuthenticator', {
				options: {
					protocol: 'ctap2',
					transport: 'internal',
					hasResidentKey: true,
					hasUserVerification: true,
					isUserVerified: true,
					automaticPresenceSimulation: true,
				},
			});
			try {
				await unlockFreshWiki(wikiPage, wiki, WIKI_PASSPHRASE);
				await waitForServiceWorkerControlled(wikiPage);
				expect(await waitForSyncIdle(wikiPage)).toBe('synced');

				await wikiPage.evaluate(() => {
					const tw = globalThis.$tw!;
					const story = new tw.Story({ wiki: tw.wiki });
					story.navigateTiddler('$:/ControlPanel');
				});
				const cpFrame = wikiPage.locator('[data-tiddler-title="$:/ControlPanel"]');
				await expect(cpFrame).toBeVisible();
				await cpFrame.getByRole('tab', { name: 'Storage and Sync', exact: true }).click();
				await cpFrame.getByRole('tab', { name: 'Security & Lock', exact: true }).click();

				const enableBioBtn = cpFrame.locator('[data-testid="enable-biometrics-btn"]');
				const unsupportedNotice = cpFrame.locator('[data-testid="biometric-prf-unsupported"]');
				await expect(enableBioBtn.or(unsupportedNotice)).toBeVisible({ timeout: 15_000 });

				if (await enableBioBtn.isVisible()) {
					await enableBioBtn.click();
					// Depending on Chromium virtual authenticator PRF support, either biometric setup completes
					// (active banner or step-2 tap) or a clean PRF unsupported notice appears without errors.
					const outcome = cpFrame
						.locator('[data-testid="biometric-active-banner"]')
						.or(cpFrame.locator('[data-testid="biometric-step2-btn"]'))
						.or(cpFrame.locator('[data-testid="biometric-notice"]'));
					await expect(outcome.first()).toBeVisible({ timeout: 15_000 });
					const step2Btn = cpFrame.locator('[data-testid="biometric-step2-btn"]');
					if (await step2Btn.isVisible()) {
						await step2Btn.click();
						await expect(
							cpFrame
								.locator('[data-testid="biometric-active-banner"]')
								.or(cpFrame.locator('[data-testid="biometric-notice"]'))
								.first(),
						).toBeVisible({ timeout: 15_000 });
					}
				}
			} finally {
				await wikiCdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: wikiAuthId }).catch(() => {});
				await wikiCdp.detach().catch(() => {});
				await wikiPage.close().catch(() => {});
			}
		} finally {
			await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
			await cdp.detach().catch(() => {});
		}
	});

	test('Modern Admin Console: inline note edit, search filter, Wiki Inspector drawer, Server Maintenance & Backup, and theme persistence', async ({ page, server }) => {
		test.setTimeout(90_000);

		await server.createWiki('Alpha Research Notebook');
		await server.createWiki('Beta Project Tracker');

		await page.goto(`${server.baseUrl}/`, { waitUntil: 'domcontentloaded' });
		await page.locator('#atoken').fill(server.adminPassword);
		await page.locator('#login button[type="submit"]').click();
		await expect(page.locator('#loggedin')).toBeVisible({ timeout: 15_000 });

		// 1. Search filter narrows table rows
		await page.locator('#wiki-search').fill('Alpha');
		await expect(page.locator('#wikirows tr')).toHaveCount(1);
		await page.locator('#wiki-search').fill('');
		await expect(page.locator('#wikirows tr')).toHaveCount(2);

		// 2. Inline note edit persists
		const alphaRow = page.locator('#wikirows tr', { hasText: 'Alpha Research Notebook' });
		await alphaRow.getByRole('button', { name: /Edit note for/i }).click();
		await page.locator('#wikirows .inline-edit-input').fill('Alpha Renamed Notebook');
		await page.locator('#wikirows .inline-edit-form button[type="submit"]').click();
		const renamedRow = page.locator('#wikirows tr', { hasText: 'Alpha Renamed Notebook' });
		await expect(renamedRow).toBeVisible({ timeout: 15_000 });

		// 3. Open Wiki Inspector drawer and navigate sub-tabs
		await renamedRow.locator('.wiki-title-btn').click();
		const inspector = page.locator('#inspector-dialog');
		await expect(inspector).toBeVisible();
		await expect(inspector.locator('#inspector-title')).toHaveText('Alpha Renamed Notebook');
		await inspector.locator('#tab-devices').click();
		await expect(inspector.locator('#panel-devices')).toBeVisible();
		await inspector.locator('#tab-watchers').click();
		await expect(inspector.locator('#panel-watchers')).toBeVisible();
		await inspector.getByRole('button', { name: 'Close inspector' }).click();
		await expect(inspector).toBeHidden();

		// 4. Server & Maintenance view: telemetry, integrity verify, daily maintenance, and backup download
		await page.locator('[data-nav="server"]').click();
		await expect(page.locator('#view-server')).toBeVisible();
		await expect(page.locator('#server-telemetry-grid')).toContainText('SQLite Storage');

		await page.locator('#op-verify-btn').click();
		await expect(page.locator('#ops-output')).toContainText('Database Integrity Check Passed', { timeout: 15_000 });

		await page.locator('#op-maint-btn').click();
		await expect(page.locator('#ops-output')).toContainText('Daily Maintenance Completed', { timeout: 15_000 });

		const [download] = await Promise.all([
			page.waitForEvent('download'),
			page.locator('#op-backup-btn').click(),
		]);
		expect(download.suggestedFilename()).toMatch(/^tiddlypwa-backup-.*\.db$/);
		await expect(page.locator('#ops-output')).toContainText('Online Backup Downloaded');

		// 5. Theme override persists across reload via <meta name="color-scheme">
		await page.locator('[data-nav="security"]').click();
		await expect(page.locator('#session-detail-text')).toContainText('Current session:');
		await page.locator('#theme-segmented [data-theme-value="dark"]').click();
		await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'dark');
		await page.reload({ waitUntil: 'domcontentloaded' });
		await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'dark');
		await expect(page.locator('#login')).toBeVisible();
	});
});
