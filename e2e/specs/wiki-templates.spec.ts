import {
	clickPluginReloadBannerAndWait,
	expect,
	getTiddler,
	test,
	unlockFreshWiki,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';
import { TEST_JS_PLUGIN_V1 } from '../fixtures/plugins.ts';

const PASSPHRASE = 'wiki-templates-e2e-passphrase-2026!';

function buildSingleFileTwHtml(tiddlers: Array<Record<string, unknown>>): Buffer {
	const json = JSON.stringify(tiddlers).replace(/</g, '\\u003c');
	const html = `<!doctype html><html><head><title>Custom Base</title></head><body>` +
		`<script class="tiddlywiki-tiddler-store" type="application/json">${json}</script>` +
		`</body></html>`;
	return Buffer.from(html, 'utf8');
}

const CUSTOM_TIER1_THEME = {
	title: '$:/themes/e2e/custom-base',
	type: 'application/json',
	'plugin-type': 'theme',
	name: 'E2E Custom Base Theme',
	version: '1.0.0',
	text: JSON.stringify({
		tiddlers: {
			'$:/themes/e2e/custom-base/styles.css': {
				title: '$:/themes/e2e/custom-base/styles.css',
				tags: '$:/tags/Stylesheet',
				text: 'body { --e2e-custom-theme-active: 1; }',
			},
		},
	}),
};

test.describe('Default Empty App & User Base Wiki Templates', () => {
	test('fresh instance starts with pure TW5 empty defaults, and admin-uploaded base .html seeds tiddlers, Tier 1 theme, and Tier 2 JS plugin E2EE', async ({ browser, page, server }) => {
		test.setTimeout(120_000);

		// 1. Fresh wiki on a clean server has pure TW5 empty defaults (no notebook theme or notebook-mobile)
		const emptyWiki = await server.createWiki('pure-empty-check');
		const emptyCtx = await browser.newContext({ serviceWorkers: 'allow' });
		const emptyPage = await emptyCtx.newPage();
		try {
			await unlockFreshWiki(emptyPage, emptyWiki, PASSPHRASE);
			await waitForServiceWorkerControlled(emptyPage);
			expect(await waitForSyncIdle(emptyPage)).toBe('synced');

			const defaults = await emptyPage.evaluate(() => ({
				hasNotebookTheme: Boolean(globalThis.$tw!.wiki.getTiddler('$:/themes/nico/notebook')),
				hasNotebookMobile: Boolean(globalThis.$tw!.wiki.getTiddler('$:/plugins/nico/notebook-mobile')),
				hasSnowwhite: Boolean(globalThis.$tw!.wiki.getTiddler('$:/themes/tiddlywiki/snowwhite')),
				hasVanilla: Boolean(globalThis.$tw!.wiki.getTiddler('$:/themes/tiddlywiki/vanilla')),
				theme: globalThis.$tw!.wiki.getTiddlerText('$:/theme', ''),
				gettingStarted: globalThis.$tw!.wiki.getTiddlerText('GettingStarted', ''),
			}));
			expect(defaults.hasNotebookTheme).toBe(false);
			expect(defaults.hasNotebookMobile).toBe(false);
			expect(defaults.hasSnowwhite).toBe(true);
			expect(defaults.hasVanilla).toBe(true);
			expect(defaults.theme).toBe('');
			expect(defaults.gettingStarted).toContain('Welcome to ~TiddlyWiki');
		} finally {
			await emptyCtx.close();
		}

		// 2. Admin signs in, navigates to Templates, uploads a base TW5 .html, and sets it as default
		await page.goto(`${server.baseUrl}/`, { waitUntil: 'domcontentloaded' });
		await page.locator('#atoken').fill(server.adminPassword);
		await page.locator('#login button[type="submit"]').click();
		await expect(page.locator('#loggedin')).toBeVisible({ timeout: 15_000 });

		await page.locator('button[data-nav="templates"]').click();
		await expect(page.locator('#view-templates')).toBeVisible();
		await expect(page.locator('#template-default-banner')).toContainText('Default Empty (TiddlyWiki 5)');

		const baseHtml = buildSingleFileTwHtml([
			{ title: '$:/core', type: 'application/json', 'plugin-type': 'plugin', version: '5.4.1', text: '{}' },
			{ title: '$:/SiteTitle', text: 'Acme Knowledge Base' },
			{ title: '$:/DefaultTiddlers', text: '[[Starter Home]]' },
			{ title: '$:/theme', text: '$:/themes/e2e/custom-base' },
			{ title: 'Starter Home', text: 'Seeded from custom base template!' },
			CUSTOM_TIER1_THEME,
			TEST_JS_PLUGIN_V1,
		]);

		await page.locator('#templates-upload-btn').click();
		await expect(page.locator('#template-upload-dialog')).toBeVisible();
		await page.locator('#template-upload-file').setInputFiles({
			name: 'acme-starter.html',
			mimeType: 'text/html',
			buffer: baseHtml,
		});
		await page.locator('#template-upload-name').fill('Acme Starter');
		await page.locator('#template-upload-desc').fill('Company starter tiddlers + theme + JS plugin');
		await page.locator('#template-upload-default').check();
		await page.locator('#template-upload-submit').click();

		await expect(page.locator('#template-upload-dialog')).toBeHidden({ timeout: 15_000 });
		await expect(page.locator('#template-default-banner')).toContainText('Acme Starter');
		const tplRow = page.locator('#templaterows tr', { hasText: 'Acme Starter' });
		await expect(tplRow).toBeVisible();
		await expect(tplRow).toContainText('6 tiddlers');
		await expect(tplRow).toContainText('1 plugin');
		await expect(tplRow).toContainText('1 theme');
		await expect(tplRow).toContainText('TW v5.4.1');

		// 3. Switch back to Wikis and create a new wiki using the default template (Acme Starter)
		await page.locator('button[data-nav="wikis"]').click();
		await expect(page.locator('#view-wikis')).toBeVisible();

		await page.locator('#create').click();
		await expect(page.locator('#create-dialog')).toBeVisible();
		await page.locator('#newnote').fill('SeededFromTemplateWiki');
		await expect(page.locator('#create-template')).toContainText('Acme Starter');
		await page.locator('#create-open-tab').uncheck();
		await page.locator('#createform button[type="submit"]').click();
		await expect(page.locator('#create-dialog')).toBeHidden({ timeout: 15_000 });

		const seededRow = page.locator('#wikirows tr', { hasText: 'SeededFromTemplateWiki' });
		await expect(seededRow).toBeVisible({ timeout: 15_000 });
		await expect(seededRow).toContainText('Seed: Acme Starter');
		const seededToken = ((await seededRow.locator('.token-text').getAttribute('data-full-token')) ?? '').trim();
		const seededHalf = seededToken.slice(0, Math.floor(seededToken.length / 2));

		// 4. Create a second wiki explicitly overriding to "Default Empty"
		await page.locator('#create').click();
		await page.locator('#newnote').fill('ExplicitEmptyOverrideWiki');
		await page.locator('#create-template').selectOption('empty');
		await page.locator('#create-open-tab').uncheck();
		await page.locator('#createform button[type="submit"]').click();
		await expect(page.locator('#create-dialog')).toBeHidden({ timeout: 15_000 });

		const overrideRow = page.locator('#wikirows tr', { hasText: 'ExplicitEmptyOverrideWiki' });
		await expect(overrideRow).toBeVisible({ timeout: 15_000 });
		await expect(overrideRow).not.toContainText('Seed:');

		// 5. Unlock the seeded wiki in a fresh browser context -> verify starter tiddler, Tier 1 theme, E2EE sync, and Tier 2 JS plugin boot on reload
		const seededCtx = await browser.newContext({ serviceWorkers: 'allow' });
		const seededPage = await seededCtx.newPage();
		try {
			const seededUrl = `${server.baseUrl}/${seededHalf}/app.html?token=${encodeURIComponent(seededToken)}`;
			await unlockFreshWiki(seededPage, seededUrl, PASSPHRASE, { token: seededToken, remember: true });
			await waitForServiceWorkerControlled(seededPage);
			expect(await waitForSyncIdle(seededPage)).toBe('synced');

			// Starter tiddler, SiteTitle, and Tier 1 theme are active immediately without reload
			await expect(seededPage.locator('[data-tiddler-title="Starter Home"]')).toBeVisible({ timeout: 10_000 });
			expect((await getTiddler(seededPage, 'Starter Home'))?.text).toBe('Seeded from custom base template!');
			expect((await getTiddler(seededPage, '$:/SiteTitle'))?.text).toBe('Acme Knowledge Base');
			expect((await getTiddler(seededPage, '$:/theme'))?.text).toBe('$:/themes/e2e/custom-base');

			// Pending seed was consumed and purged from server
			const bootAfter = await (await page.request.get(`${server.baseUrl}/${seededHalf}/bootstrap.json`)).json();
			expect(bootAfter.hasPendingSeed).toBe(false);

			// Tier 2 JS plugin triggers the standard reload banner and boots cleanly after one reload
			await clickPluginReloadBannerAndWait(seededPage, PASSPHRASE);
			const probe = await seededPage.evaluate(() => globalThis.__e2eJsProbe);
			expect(probe?.version).toBe('1.0.0');
			expect(probe?.bootCount).toBe(1);
		} finally {
			await seededCtx.close();
		}
	});
});
