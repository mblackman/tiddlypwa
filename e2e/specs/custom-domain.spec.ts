import {
	expect,
	getTiddler,
	putTiddler,
	test,
	unlockFreshWiki,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const WIKI_PASSPHRASE = 'custom-domain-e2e-passphrase-2026!';

test.describe('Custom Notebook Domains & Reverse Proxy Diagnostics', () => {
	test('Admin assigns notes.localhost custom domain, generates custom URLs/snippets, serves root-scoped PWA, and blocks admin on notebook domain', async ({ browser, page, server, diagnostics }) => {
		test.setTimeout(90_000);

		const customHost = `notes.localhost:${server.port}`;
		const customOrigin = `http://${customHost}`;

		// 1. Log in to Admin Dashboard on http://localhost:<port>/
		await page.goto(`${server.baseUrl}/`, { waitUntil: 'domcontentloaded' });
		await expect(page.locator('#login')).toBeVisible();
		await page.locator('#atoken').fill(server.adminPassword);
		await page.locator('#login button').click();
		await expect(page.locator('#loggedin')).toBeVisible({ timeout: 15_000 });

		// 2. Check Server & Maintenance -> Reverse Proxy Diagnostics card renders live data
		await page.locator('[data-nav="server"]').click();
		const proxyCard = page.locator('#server-proxy-card');
		await expect(proxyCard).toBeVisible({ timeout: 10_000 });
		await expect(proxyCard).toContainText('Reverse Proxy Diagnostics');
		await expect(proxyCard).toContainText(`localhost:${server.port}`);

		// 3. Create a new wiki with custom domain notes.localhost (port preserved automatically on *.localhost)
		await page.locator('[data-nav="wikis"]').click();
		await page.locator('#create').click();
		await expect(page.locator('#createform')).toBeVisible();
		await page.locator('#newnote').fill('CustomDomainNotebook');
		await page.locator('#newdomain').fill('notes.localhost');
		await page.locator('#create-open-tab').uncheck();
		await page.locator('#createform button[type="submit"]').click();

		const wikiRow = page.locator('#wikirows tr', { hasText: 'CustomDomainNotebook' });
		await expect(wikiRow).toBeVisible({ timeout: 15_000 });
		await expect(wikiRow).toContainText('notes.localhost');

		const wikiToken = ((await wikiRow.locator('.token-text').getAttribute('data-full-token')) ?? '').trim();
		expect(wikiToken.length).toBeGreaterThan(16);

		// 4. Open Wiki Inspector: verify launch URL, sync endpoint, fallback URL, and copyable proxy snippets
		await wikiRow.locator('.wiki-title-btn').click();
		const inspector = page.locator('#inspector-dialog');
		await expect(inspector).toBeVisible({ timeout: 10_000 });
		await expect(inspector.locator('#inspector-domain-input')).toHaveValue('notes.localhost');
		await expect(inspector).toContainText(`${customOrigin}/app.html#token=${wikiToken}`);
		await expect(inspector).toContainText(`${customOrigin}/tid.dly`);

		const snippetsDetails = inspector.locator('.proxy-snippets-details');
		await snippetsDetails.locator('summary').click();
		await expect(snippetsDetails.locator('.proxy-snippet-pre')).toContainText('notes.localhost {');
		await snippetsDetails.getByRole('button', { name: 'Nginx', exact: true }).click();
		await expect(snippetsDetails.locator('.proxy-snippet-pre')).toContainText('server_name notes.localhost;');
		await snippetsDetails.getByRole('button', { name: 'Traefik', exact: true }).click();
		await expect(snippetsDetails.locator('.proxy-snippet-pre')).toContainText('Host(`notes.localhost`)');

		// Mint pairing link from Inspector -> verify QR/URL uses custom notebook origin (no /halftoken/)
		await inspector.getByRole('button', { name: 'Pair New Browser / QR' }).click();
		const ticketBox = page.locator('#ticketbox');
		await expect(ticketBox).toBeVisible({ timeout: 10_000 });
		const ticketUrl = ((await page.locator('#ticketboxurl').textContent()) ?? '').trim();
		expect(ticketUrl).toMatch(
			new RegExp(`^${customOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/app\\.html#token=${wikiToken}&ticket=`),
		);
		await page.locator('#ticketdismissbtn').click();

		// 5. Open http://notes.localhost:<port>/ in a separate Chromium context (Chromium resolves *.localhost natively):
		//    verify root redirect -> /app.html, admin blocked on notebook domain, /healthz 200,
		//    root SW scope, unlock, sync, and live SSE
		diagnostics.allowConsoleError(/Failed to load resource: the server responded with a status of 404/i);
		const wikiCtx = await browser.newContext({ serviceWorkers: 'allow' });
		const wikiPage = await wikiCtx.newPage();
		try {
			// Single navigation from /?token=... exercises the 302 -> /app.html redirect without aborting mid-boot workers
			await unlockFreshWiki(
				wikiPage,
				`${customOrigin}/?token=${encodeURIComponent(wikiToken)}`,
				WIKI_PASSPHRASE,
				{ token: wikiToken },
			);
			expect(new URL(wikiPage.url()).pathname).toBe('/app.html');

			await waitForServiceWorkerControlled(wikiPage);
			const swScope = await wikiPage.evaluate(async () => {
				const reg = await navigator.serviceWorker.getRegistration();
				return reg?.scope ?? '';
			});
			expect(swScope).toBe(`${customOrigin}/`);

			// Verify admin endpoints and admin RPCs are blocked with 404 on the custom notebook domain, while /healthz returns 200
			const customDomainChecks = await wikiPage.evaluate(async (adminPassword: string) => {
				const adminAsset = await fetch('/admin/app.js');
				await adminAsset.text();
				const adminRpc = await fetch('/tid.dly', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: adminPassword }),
				});
				await adminRpc.text();
				const dedicatedAdminRpc = await fetch('/api/admin/rpc', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'list', atoken: adminPassword }),
				});
				await dedicatedAdminRpc.text();
				const healthz = await fetch('/healthz');
				await healthz.text();
				return {
					adminAssetStatus: adminAsset.status,
					adminRpcStatus: adminRpc.status,
					dedicatedAdminRpcStatus: dedicatedAdminRpc.status,
					healthzStatus: healthz.status,
				};
			}, server.adminPassword);
			expect(customDomainChecks.adminAssetStatus).toBe(404);
			expect(customDomainChecks.adminRpcStatus).toBe(404);
			expect(customDomainChecks.dedicatedAdminRpcStatus).toBe(404);
			expect(customDomainChecks.healthzStatus).toBe(200);

			expect(await waitForSyncIdle(wikiPage)).toBe('synced');
			await expect.poll(
				async () => (await getTiddler(wikiPage, '$:/status/TiddlyPWARealtimeState'))?.text ?? '',
				{ timeout: 15_000 },
			).toBe('connected');

			await putTiddler(wikiPage, {
				title: 'CustomDomainHello',
				text: 'Synced via root-scoped custom notebook domain!',
			});
			expect(await waitForSyncIdle(wikiPage)).toBe('synced');

			// Verify bootstrap.json on custom domain now reports existing state + halftoken
			const bootJson = await wikiPage.evaluate(async () => {
				const r = await fetch('/bootstrap.json', { cache: 'no-store' });
				return await r.json();
			});
			expect(bootJson.state).toBe('existing');
			expect(bootJson.endpoint).toBe('/tid.dly');
			expect(bootJson.halftoken).toBe(wikiToken.slice(0, Math.floor(wikiToken.length / 2)));

			// 6. Pair a second browser context at root scope on http://notes.localhost:<port>/app.html
			//    using the custom-domain pairing ticket URL minted from Admin UI
			const pairCtx = await browser.newContext({ serviceWorkers: 'allow' });
			const pairPage = await pairCtx.newPage();
			try {
				await unlockFreshWiki(pairPage, ticketUrl, WIKI_PASSPHRASE, { token: wikiToken });
				expect(await waitForSyncIdle(pairPage)).toBe('synced');
				await expect.poll(
					async () => (await getTiddler(pairPage, 'CustomDomainHello'))?.text ?? '',
					{ timeout: 15_000 },
				).toBe('Synced via root-scoped custom notebook domain!');
			} finally {
				await pairCtx.close();
			}
		} finally {
			await wikiCtx.close();
		}
	});
});
