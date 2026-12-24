import type { Page } from '@playwright/test';
import {
	TEST_CRASH_JS_PLUGIN,
	TEST_JS_PLUGIN_V1,
	TEST_JS_PLUGIN_V2,
	TEST_LIB_JS,
	TEST_UI_PLUGIN,
} from '../fixtures/plugins.ts';
import {
	clickPluginReloadBannerAndWait,
	deleteTiddler,
	expect,
	importTiddlersViaUi,
	openWikiSession,
	reloadAndWait,
	startTestServer,
	test,
	unlockFreshWiki,
	unlockPrompt,
	verifyTiddlerCommittedInIdb,
	waitForAppCached,
	waitForLocalWriteCommitted,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
	waitForWikiReady,
} from '../harness/index.ts';

const PASSPHRASE = 'plugin-lifecycle-e2e-passphrase-123!';

async function openPluginsControlPanelTab(page: Page): Promise<void> {
	await page.evaluate(() => {
		const tw = globalThis.$tw!;
		const story = new tw.Story({ wiki: tw.wiki });
		story.navigateTiddler('$:/ControlPanel');
	});
	const cpFrame = page.locator('[data-tiddler-title="$:/ControlPanel"]');
	await expect(cpFrame).toBeVisible({ timeout: 15_000 });
	const storageSyncTab = cpFrame.getByRole('tab', { name: 'Storage and Sync', exact: true });
	const pluginsSubTab = cpFrame.locator(
		'[role="tab"][data-tab-title="$:/plugins/mblackman/tiddlypwa/config-plugins"]',
	);
	await expect(async () => {
		await storageSyncTab.click();
		await expect(pluginsSubTab).toBeVisible({ timeout: 2_000 });
	}).toPass({ timeout: 15_000 });
	await expect(async () => {
		await pluginsSubTab.click();
		await expect(pluginsSubTab).toHaveAttribute('aria-selected', 'true', { timeout: 2_000 });
	}).toPass({ timeout: 15_000 });
}

test.describe('Plugin Import, Save & Reload Cycles (Chromium + Firefox + WebKit)', () => {
	test('Stage B real-UI import: Tier 1 live hot-apply + Tier 2 single-cycle reload online and offline @smoke', async ({ browser, diagnostics }) => {
		const server = await startTestServer({ enableFaultProxy: true });
		const session = await openWikiSession(browser, { diagnostics });
		try {
			const wiki = await server.createWiki('plugin-stageb-ui');
			await unlockFreshWiki(session.page, wiki, PASSPHRASE);
			expect(await waitForServiceWorkerControlled(session.page)).toBe(`${wiki.scopeUrl}sw.js`);
			await waitForAppCached(session.page, wiki.url);
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			// 1. Import Tier 1 non-JS UI plugin via real file-import UI -> hot-applies LIVE with zero reload
			await importTiddlersViaUi(session.page, [TEST_UI_PLUGIN], 'ui-probe.json');
			await waitForLocalWriteCommitted(session.page, { flush: true });

			await expect(session.page.locator('[data-testid="e2e-ui-probe"]')).toBeVisible({
				timeout: 15_000,
			});
			const reloadAfterTier1 = await session.page.evaluate(() =>
				globalThis.$tw!.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange', '')
			);
			expect(reloadAfterTier1).not.toBe('yes');

			// 2. Import Tier 2 JS plugin + library:yes via real file-import UI
			await importTiddlersViaUi(session.page, [TEST_JS_PLUGIN_V1, TEST_LIB_JS], 'js-probe-v1.json');
			await waitForLocalWriteCommitted(session.page, { flush: true });

			// Verify encrypted persistence in BOTH tiddlypwa: and tiddlypwa-plugins: (boot_records)
			const jsCommit = await verifyTiddlerCommittedInIdb(session.page, '$:/plugins/e2e/js-probe', {
				checkBootRecords: true,
			});
			expect(jsCommit.exists).toBe(true);
			expect(jsCommit.inBootRecords).toBe(true);
			expect(jsCommit.hasCiphertext).toBe(true);
			expect(jsCommit.hasPlaintextText).toBe(false);

			// Click real reload warning banner ONCE -> verify active on the VERY FIRST reload
			await clickPluginReloadBannerAndWait(session.page, PASSPHRASE);
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			const afterFirstReload = await session.page.evaluate(() => ({
				probe: globalThis.__e2eJsProbe,
				libLoaded: globalThis.__e2eLibLoaded,
				macroOut: globalThis.$tw!.wiki.renderText('text/plain', 'text/vnd.tiddlywiki', '<<e2e-js-probe>>'),
				pluginInfo: Boolean(globalThis.$tw!.wiki.getPluginInfo('$:/plugins/e2e/js-probe')),
				reloadRequired: globalThis.$tw!.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange', ''),
			}));
			expect(afterFirstReload.probe).toEqual({ version: '1.0.0', bootCount: 1 });
			expect(afterFirstReload.libLoaded).toBe(true);
			expect(afterFirstReload.macroOut).toBe('js-probe-v1.0.0');
			expect(afterFirstReload.pluginInfo).toBe(true);
			expect(afterFirstReload.reloadRequired).not.toBe('yes');
			await expect(session.page.locator('[data-testid="e2e-ui-probe"]')).toBeVisible();

			// Confirm server remained 100% zero-knowledge (user plugin is absent from server app.html)
			const appResp = await fetch(wiki.url);
			expect(appResp.ok).toBe(true);
			const appHtml = await appResp.text();
			expect(appHtml).not.toContain('$:/plugins/e2e/js-probe');
			expect(appHtml).not.toContain('__e2eJsProbe');

			// 3. Verify manual browser reload while completely OFFLINE preserves both plugins
			diagnostics.allowConsoleError(
				/ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|NS_ERROR_OFFLINE|NS_ERROR_NET_RESET|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_NET_PARTIAL_TRANSFER|ERR_INCOMPLETE_CHUNKED_ENCODING|offline|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			await session.context.setOffline(true);
			server.setNetworkCut(true);
			await reloadAndWait(
				session.page,
				() => session.page.reload({ waitUntil: 'domcontentloaded' }),
				{ passphrase: PASSPHRASE },
			);
			const afterOfflineReload = await session.page.evaluate(() => ({
				probe: globalThis.__e2eJsProbe,
				libLoaded: globalThis.__e2eLibLoaded,
			}));
			expect(afterOfflineReload.probe).toEqual({ version: '1.0.0', bootCount: 1 });
			expect(afterOfflineReload.libLoaded).toBe(true);
			await expect(session.page.locator('[data-testid="e2e-ui-probe"]')).toBeVisible();
		} finally {
			await session.close();
			await server.stop();
		}
	});

	test('Stage B locked-vault single-prompt pre-boot unlock activates Tier 2 plugins without second prompt', async ({ page, server }) => {
		const wiki = await server.createWiki('plugin-locked-preboot');
		await unlockFreshWiki(page, wiki, PASSPHRASE);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		await importTiddlersViaUi(page, [TEST_JS_PLUGIN_V1, TEST_LIB_JS], 'locked-preboot.json');
		await waitForLocalWriteCommitted(page, { flush: true });

		// Trigger reload: vault is NOT remembered, so preboot.js must display .tiddlypwa-preboot-unlock
		await page.evaluate(() => {
			globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-reload-plugins' });
		});

		const prebootModal = page.locator('.tiddlypwa-preboot-unlock');
		await expect(prebootModal).toBeVisible({ timeout: 25_000 });

		// Entering passphrase ONCE in pre-boot modal must unlock and boot TW5 directly with plugins active
		await unlockPrompt(page, PASSPHRASE);

		const state = await page.evaluate(() => ({
			probe: globalThis.__e2eJsProbe,
			libLoaded: globalThis.__e2eLibLoaded,
			modalCount: document.querySelectorAll('.tiddlypwa-modal-wrapper').length,
		}));
		expect(state.probe).toEqual({ version: '1.0.0', bootCount: 1 });
		expect(state.libLoaded).toBe(true);
		expect(state.modalCount).toBe(0);
	});

	test('Stage B update, same-version re-import, config-plugins disable/re-enable, delete, and bundled restore', async ({ page, server }) => {
		const wiki = await server.createWiki('plugin-stageb-crud');
		await unlockFreshWiki(page, wiki, PASSPHRASE);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// 1. Install v1.0.0 + UI plugin -> single reload
		await importTiddlersViaUi(page, [TEST_JS_PLUGIN_V1, TEST_UI_PLUGIN], 'install-v1.json');
		await waitForLocalWriteCommitted(page, { flush: true });
		await clickPluginReloadBannerAndWait(page, PASSPHRASE);
		expect(await page.evaluate(() => globalThis.__e2eJsProbe?.version)).toBe('1.0.0');

		// 2. Update to v1.1.0 via UI -> single reload
		await importTiddlersViaUi(page, [TEST_JS_PLUGIN_V2], 'update-v2.json');
		await waitForLocalWriteCommitted(page, { flush: true });
		await clickPluginReloadBannerAndWait(page, PASSPHRASE);
		expect(await page.evaluate(() => globalThis.__e2eJsProbe?.version)).toBe('1.1.0');
		expect(
			await page.evaluate(() =>
				globalThis.$tw!.wiki.renderText('text/plain', 'text/vnd.tiddlywiki', '<<e2e-js-probe>>')
			),
		).toBe('js-probe-v1.1.0');

		// 3. Re-import same version (v1.1.0) -> upgrader patch must allow it (checkbox checked)
		await importTiddlersViaUi(page, [TEST_JS_PLUGIN_V2], 'reimport-v2.json');
		await waitForLocalWriteCommitted(page, { flush: true });

		// 4. Disable via Control Panel -> Storage and Sync -> Plugins -> single reload
		await openPluginsControlPanelTab(page);
		const jsRow = page.locator('[data-tiddler-title="$:/ControlPanel"] tr', {
			hasText: '$:/plugins/e2e/js-probe',
		});
		await expect(jsRow).toBeVisible({ timeout: 10_000 });
		await jsRow.getByRole('button', { name: 'Disable', exact: true }).click();
		await waitForLocalWriteCommitted(page, { flush: true });
		await clickPluginReloadBannerAndWait(page, PASSPHRASE);

		const afterDisable = await page.evaluate(() => ({
			probe: globalThis.__e2eJsProbe,
			hasTiddler: Boolean(globalThis.$tw!.wiki.getTiddler('$:/plugins/e2e/js-probe')),
			disabledFlag: globalThis.$tw!.wiki.getTiddlerText('$:/config/Plugins/Disabled/$:/plugins/e2e/js-probe', ''),
		}));
		expect(afterDisable.probe).toBeUndefined();
		expect(afterDisable.hasTiddler).toBe(true);
		expect(afterDisable.disabledFlag).toBe('yes');

		// 5. Re-enable via Control Panel -> Plugins -> single reload
		await openPluginsControlPanelTab(page);
		const jsRowDisabled = page.locator('[data-tiddler-title="$:/ControlPanel"] tr', {
			hasText: '$:/plugins/e2e/js-probe',
		});
		await jsRowDisabled.getByRole('button', { name: 'Enable', exact: true }).click();
		await waitForLocalWriteCommitted(page, { flush: true });
		await clickPluginReloadBannerAndWait(page, PASSPHRASE);
		expect(await page.evaluate(() => globalThis.__e2eJsProbe?.version)).toBe('1.1.0');

		// 6. Delete user plugins and bundled theme snowwhite -> single reload
		await deleteTiddler(page, '$:/plugins/e2e/js-probe');
		await deleteTiddler(page, '$:/plugins/e2e/ui-probe');
		await deleteTiddler(page, '$:/themes/tiddlywiki/snowwhite');
		await waitForLocalWriteCommitted(page, { flush: true });
		await reloadAndWait(
			page,
			() =>
				page.evaluate(() => {
					globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-reload-plugins' });
				}),
			{ passphrase: PASSPHRASE },
		);

		const afterDelete = await page.evaluate(() => ({
			probe: globalThis.__e2eJsProbe,
			hasJs: Boolean(globalThis.$tw!.wiki.getTiddler('$:/plugins/e2e/js-probe')),
			hasUi: Boolean(globalThis.$tw!.wiki.getTiddler('$:/plugins/e2e/ui-probe')),
			hasSnowwhite: Boolean(globalThis.$tw!.wiki.getTiddler('$:/themes/tiddlywiki/snowwhite')),
		}));
		expect(afterDelete.probe).toBeUndefined();
		expect(afterDelete.hasJs).toBe(false);
		expect(afterDelete.hasUi).toBe(false);
		expect(afterDelete.hasSnowwhite).toBe(false);

		// 7. Restore bundled theme snowwhite via Control Panel -> Plugins -> Restore Default
		expect(await waitForSyncIdle(page)).toBe('synced');
		await openPluginsControlPanelTab(page);
		const restoreBtn = page
			.locator('[data-tiddler-title="$:/ControlPanel"]')
			.getByRole('button', { name: 'Restore Default', exact: true })
			.first();
		await expect(restoreBtn).toBeVisible({ timeout: 10_000 });
		await restoreBtn.click();
		await expect
			.poll(
				async () =>
					await page.evaluate(() =>
						globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWARemovedBundledPlugins', '')
					),
				{ timeout: 10_000 },
			)
			.toBe('');
		await waitForLocalWriteCommitted(page, { flush: true });
		await reloadAndWait(
			page,
			() =>
				page.evaluate(() => {
					globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-reload-plugins' });
				}),
			{ passphrase: PASSPHRASE },
		);

		expect(
			await page.evaluate(() => Boolean(globalThis.$tw!.wiki.getTiddler('$:/themes/tiddlywiki/snowwhite'))),
		).toBe(true);
	});

	test('Stage B crash-recovery watchdog catches throwing boot plugin and ?safe=1 skips user plugins', async ({ page, server, diagnostics }) => {
		diagnostics.allowPageError(/E2E_SIMULATED_BOOT_CRASH/);
		diagnostics.allowConsoleError(/E2E_SIMULATED_BOOT_CRASH/);
		const wiki = await server.createWiki('plugin-crash-watchdog');
		await unlockFreshWiki(page, wiki, PASSPHRASE);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Enable remember so pre-boot immediately attempts to boot the crashing plugin on reload
		page.once('dialog', (d) => d.accept());
		await page.evaluate(() => {
			globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-remember' });
		});
		await expect
			.poll(
				async () => await page.evaluate(() => globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWARemembered', '')),
				{ timeout: 10_000 },
			)
			.toBe('yes');

		// Install intentionally throwing Tier 2 startup plugin and reload
		await importTiddlersViaUi(page, [TEST_CRASH_JS_PLUGIN], 'crash-probe.json');
		await waitForLocalWriteCommitted(page, { flush: true });

		// First reload hits the startup crash (recorded in localStorage bootState with crashCount >= 2 / lastError)
		await page.evaluate(() => {
			globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-reload-plugins' });
		});
		await page.waitForFunction(
			() => {
				try {
					const scopePath = new URL('.', location.href).pathname;
					const raw = localStorage.getItem(`tiddlypwa:bootState:${scopePath}`);
					if (!raw) return false;
					const parsed = JSON.parse(raw);
					return parsed.status === 'booting' && Boolean(parsed.lastError);
				} catch {
					return false;
				}
			},
			undefined,
			{ timeout: 20_000 },
		);

		// Second reload triggers the Crash-Recovery Overlay
		await page.reload({ waitUntil: 'domcontentloaded' });
		const recoveryOverlay = page.locator('.tiddlypwa-preboot-recovery[role="alertdialog"]');
		await expect(recoveryOverlay).toBeVisible({ timeout: 20_000 });
		await expect(recoveryOverlay.locator('[data-recovery-action="rollback"]')).toBeVisible();
		await expect(recoveryOverlay.locator('[data-recovery-action="safe"]')).toBeVisible();

		const disableRecentBtn = recoveryOverlay.locator('[data-recovery-action="disable-recent"]');
		await expect(disableRecentBtn).toBeVisible();
		await disableRecentBtn.click();

		// Wiki must recover cleanly and persist the Disabled flag across a subsequent reload
		await waitForWikiReady(page);
		await waitForLocalWriteCommitted(page, { flush: true });
		expect(
			await page.evaluate(() =>
				globalThis.$tw!.wiki.getTiddlerText('$:/config/Plugins/Disabled/$:/plugins/e2e/crash-probe.js', '')
			),
		).toBe('yes');

		// Reload again to prove applyPendingPrebootRecovery persisted the Disabled flag to IDB
		await reloadAndWait(page, () => page.reload({ waitUntil: 'domcontentloaded' }), { passphrase: PASSPHRASE });
		expect(
			await page.evaluate(() =>
				globalThis.$tw!.wiki.getTiddlerText('$:/config/Plugins/Disabled/$:/plugins/e2e/crash-probe.js', '')
			),
		).toBe('yes');

		// Verify ?safe=1 skips user plugins/libraries while keeping TiddlyPWA working
		await importTiddlersViaUi(page, [TEST_JS_PLUGIN_V1, TEST_LIB_JS], 'safe-mode-check.json');
		await waitForLocalWriteCommitted(page, { flush: true });

		await page.goto(`${wiki.scopeUrl}app.html?safe=1`, { waitUntil: 'domcontentloaded' });
		await waitForWikiReady(page);

		const inSafeMode = await page.evaluate(() => ({
			probe: globalThis.__e2eJsProbe,
			libLoaded: globalThis.__e2eLibLoaded,
			safeStatus: globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWASafeMode', ''),
			hasTiddlyPwa: Boolean(globalThis.$tw!.wiki.getTiddler('$:/plugins/mblackman/tiddlypwa')),
		}));
		expect(inSafeMode.probe).toBeUndefined();
		expect(inSafeMode.libLoaded).toBeUndefined();
		expect(inSafeMode.safeStatus).toBe('yes');
		expect(inSafeMode.hasTiddlyPwa).toBe(true);
	});

	test('Bulk multi-plugin upload with large UTF-8 plugins survives immediate reload without corruption and self-heals missing boot records', async ({ page, server }) => {
		const wiki = await server.createWiki('plugin-bulk-utf8-heal');
		await unlockFreshWiki(page, wiki, PASSPHRASE);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Build 12 Tier-2 JS plugins including large multi-byte UTF-8 payloads (so Chromium's
		// DecompressionStream emits multiple chunks across UTF-8 boundaries during concurrent initialRead).
		const alphabet = Array.from('日日本語のプラグインαβγ🚀✨🔧📦🧩🎨⚡🔥💡🎉ÄÖÜéèêë');
		const makeUtf8Blob = (seed: number, charCount: number): string => {
			let s = seed >>> 0;
			let out = 'a'.repeat(seed % 4);
			for (let k = 0; k < charCount; k++) {
				s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
				out += alphabet[s % alphabet.length];
			}
			return out;
		};

		const bundle: Array<Record<string, string>> = [];
		const expectedDataByTitle: Record<string, string> = {};
		for (let i = 0; i < 12; i++) {
			const title = `$:/plugins/e2e/bulk-${i}`;
			// Make plugins 0 and 1 large (~250 KiB UTF-8 each) and the rest varied (~60 KiB UTF-8 each)
			const dataBlob = makeUtf8Blob(i + 1, i < 2 ? 70_000 : 18_000);
			expectedDataByTitle[title] = dataBlob;
			bundle.push({
				title,
				type: 'application/json',
				'plugin-type': 'plugin',
				version: '1.0.0',
				text: JSON.stringify({
					tiddlers: {
						[`${title}/startup.js`]: {
							type: 'application/javascript',
							'module-type': 'startup',
							text: `exports.name = "e2e-bulk-${i}";\n` +
								`exports.synchronous = true;\n` +
								`exports.startup = function() {\n` +
								`  window.__e2eBulkBooted = window.__e2eBulkBooted || [];\n` +
								`  window.__e2eBulkBooted.push("${title}");\n` +
								`};\n`,
						},
						[`${title}/data`]: {
							type: 'text/plain',
							text: dataBlob,
						},
					},
				}),
			});
		}

		// Upload all 12 plugins in ONE import and click the reload banner IMMEDIATELY
		// (intentionally without calling waitForLocalWriteCommitted first!)
		await importTiddlersViaUi(page, bundle, 'bulk-12-plugins.json');
		await clickPluginReloadBannerAndWait(page, PASSPHRASE);

		const afterFirstReload = await page.evaluate((expected: Record<string, string>) => {
			const titles = Object.keys(expected);
			const booted = Array.isArray(globalThis.__e2eBulkBooted) ? globalThis.__e2eBulkBooted : [];
			const mismatches: string[] = [];
			for (const title of titles) {
				const raw = globalThis.$tw!.wiki.getTiddlerText(title, '');
				try {
					const parsed = JSON.parse(raw) as { tiddlers?: Record<string, { text?: string }> };
					const actualData = parsed?.tiddlers?.[`${title}/data`]?.text;
					if (actualData !== expected[title]) {
						mismatches.push(`${title}: data mismatch`);
					}
				} catch (e) {
					mismatches.push(`${title}: JSON parse error (${String(e)})`);
				}
			}
			return {
				bootedCount: new Set(booted).size,
				mismatches,
				reloadRequired: globalThis.$tw!.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange', ''),
			};
		}, expectedDataByTitle);

		expect(afterFirstReload.mismatches).toEqual([]);
		expect(afterFirstReload.bootedCount).toBe(12);
		expect(afterFirstReload.reloadRequired).not.toBe('yes');

		// reflectPluginStatus() decrypts and hydrates $:/status/TiddlyPWAPluginSnapshots asynchronously
		// after host.ready = true. QA-11 seeds a pre-install baseline snapshot before the first install
		// batch, so one coalesced install produces 2 snapshots (baseline + post-install).
		await expect(async () => {
			const snapshots = await page.evaluate(() => {
				const raw = globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWAPluginSnapshots', '[]');
				try {
					return JSON.parse(raw) as Array<{ reason?: string }>;
				} catch {
					return [];
				}
			});
			expect(snapshots).toHaveLength(2);
			expect(snapshots.map((s) => s.reason)).toContain('Pre-install baseline');
		}).toPass({ timeout: 15_000 });
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Simulate lost boot_records in tiddlypwa-plugins: (clear boot_records completely)
		await page.evaluate(async () => {
			const scopePath = new URL('.', location.href).pathname;
			const db = await new Promise<IDBDatabase>((resolve, reject) => {
				const req = indexedDB.open(`tiddlypwa-plugins:${scopePath}`, 1);
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => reject(req.error);
			});
			await new Promise<void>((resolve, reject) => {
				const tx = db.transaction('boot_records', 'readwrite');
				tx.objectStore('boot_records').clear();
				tx.oncomplete = () => resolve();
				tx.onerror = () => reject(tx.error);
			});
			db.close();
		});

		// Reload once: preboot finds 0 boot_records, then initialRead must self-heal all 12 boot_records
		// and surface the reload banner so ONE reload restores all 12 plugins.
		await reloadAndWait(page, () => page.reload({ waitUntil: 'domcontentloaded' }), { passphrase: PASSPHRASE });
		await waitForLocalWriteCommitted(page);

		const healedCount = await page.evaluate(async () => {
			const scopePath = new URL('.', location.href).pathname;
			const db = await new Promise<IDBDatabase>((resolve, reject) => {
				const req = indexedDB.open(`tiddlypwa-plugins:${scopePath}`, 1);
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => reject(req.error);
			});
			const count = await new Promise<number>((resolve, reject) => {
				const req = db.transaction('boot_records', 'readonly').objectStore('boot_records').count();
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => reject(req.error);
			});
			db.close();
			return count;
		});
		expect(healedCount).toBe(12);

		// Click the reload banner ONCE -> all 12 plugins must boot cleanly and clear the banner
		await clickPluginReloadBannerAndWait(page, PASSPHRASE);
		const afterHealReload = await page.evaluate(() => ({
			bootedCount: new Set(globalThis.__e2eBulkBooted || []).size,
			reloadRequired: globalThis.$tw!.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange', ''),
		}));
		expect(afterHealReload.bootedCount).toBe(12);
		expect(afterHealReload.reloadRequired).not.toBe('yes');
		expect(await waitForSyncIdle(page)).toBe('synced');
	});

	test('QA-12 & QA-11: module-type startup synchronous crash populates bootState.lastError and Roll Back removes very first installed plugin', async ({ page, server, diagnostics }) => {
		diagnostics.allowPageError(/E2E_SYNC_STARTUP_CRASH/);
		diagnostics.allowConsoleError(/E2E_SYNC_STARTUP_CRASH/);

		const wiki = await server.createWiki('plugin-sync-startup-rollback');
		await unlockFreshWiki(page, wiki, PASSPHRASE);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Remember session so reload boots the crashing plugin directly through preboot
		page.once('dialog', (d) => d.accept());
		await page.evaluate(() => {
			globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-remember' });
		});
		await expect
			.poll(
				async () => await page.evaluate(() => globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWARemembered', '')),
				{ timeout: 10_000 },
			)
			.toBe('yes');

		// Install a crashing module-type: startup synchronous plugin as the VERY FIRST user plugin
		const syncCrashPlugin: Record<string, unknown> = {
			title: '$:/plugins/e2e/sync-startup-crash',
			type: 'application/json',
			'plugin-type': 'plugin',
			version: '1.0.0',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/e2e/sync-startup-crash/startup.js': {
						title: '$:/plugins/e2e/sync-startup-crash/startup.js',
						type: 'application/javascript',
						'module-type': 'startup',
						text: 'exports.name="e2e-sync-startup-crash";exports.synchronous=true;' +
							'exports.before=["startup"];' +
							'exports.startup=function(){throw new Error("E2E_SYNC_STARTUP_CRASH");};',
					},
				},
			}),
		};
		await importTiddlersViaUi(page, [syncCrashPlugin], 'sync-startup-crash.json');
		await waitForLocalWriteCommitted(page, { flush: true });

		// Reload -> synchronous startup crash must populate bootState.lastError instead of silently bricking
		await page.evaluate(() => {
			globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-reload-plugins' });
		});
		await page.waitForFunction(
			() => {
				try {
					const scopePath = new URL('.', location.href).pathname;
					const raw = localStorage.getItem(`tiddlypwa:bootState:${scopePath}`);
					if (!raw) return false;
					const parsed = JSON.parse(raw) as { status?: string; lastError?: string };
					return parsed.status === 'booting' && Boolean(parsed.lastError?.includes('E2E_SYNC_STARTUP_CRASH'));
				} catch {
					return false;
				}
			},
			undefined,
			{ timeout: 20_000 },
		);

		// Reloading shows the Crash Recovery Overlay with Roll Back Last Plugin Snapshot
		await page.reload({ waitUntil: 'domcontentloaded' });
		const recoveryOverlay = page.locator('.tiddlypwa-preboot-recovery[role="alertdialog"]');
		await expect(recoveryOverlay).toBeVisible({ timeout: 20_000 });
		await expect(recoveryOverlay).toContainText('E2E_SYNC_STARTUP_CRASH');

		// QA-11: Click primary "Roll Back Last Plugin Snapshot" on the very first installed plugin
		const rollbackBtn = recoveryOverlay.locator('[data-recovery-action="rollback"]');
		await expect(rollbackBtn).toBeVisible();
		await rollbackBtn.click();

		// Wiki must boot cleanly, remove the crashing plugin, and NOT crash-loop on subsequent reload
		await waitForWikiReady(page);
		await waitForLocalWriteCommitted(page, { flush: true });
		expect(
			await page.evaluate(() => Boolean(globalThis.$tw!.wiki.getTiddler('$:/plugins/e2e/sync-startup-crash'))),
		).toBe(false);

		await reloadAndWait(page, () => page.reload({ waitUntil: 'domcontentloaded' }), { passphrase: PASSPHRASE });
		await expect(page.locator('.tiddlypwa-preboot-recovery')).toHaveCount(0);
		expect(
			await page.evaluate(() => Boolean(globalThis.$tw!.wiki.getTiddler('$:/plugins/e2e/sync-startup-crash'))),
		).toBe(false);
		expect(await waitForSyncIdle(page)).toBe('synced');
	});

	test('QA-03: async rejecting startup plugin records bootState.lastError and surfaces Crash Recovery Overlay', async ({ page, server, diagnostics }) => {
		diagnostics.allowPageError(/E2E_ASYNC_STARTUP_REJECTION/);
		diagnostics.allowConsoleError(/E2E_ASYNC_STARTUP_REJECTION/);

		const wiki = await server.createWiki('plugin-async-startup-crash');
		await unlockFreshWiki(page, wiki, PASSPHRASE);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		page.once('dialog', (d) => d.accept());
		await page.evaluate(() => {
			globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-remember' });
		});
		await expect
			.poll(
				async () => await page.evaluate(() => globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWARemembered', '')),
				{ timeout: 10_000 },
			)
			.toBe('yes');

		// Install an async startup plugin that never invokes callback and rejects a Promise (hangs boot)
		const asyncCrashPlugin: Record<string, unknown> = {
			title: '$:/plugins/e2e/async-startup-crash',
			type: 'application/json',
			'plugin-type': 'plugin',
			version: '1.0.0',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/e2e/async-startup-crash/startup.js': {
						title: '$:/plugins/e2e/async-startup-crash/startup.js',
						type: 'application/javascript',
						'module-type': 'startup',
						text: 'exports.name="e2e-async-startup-crash";exports.synchronous=false;' +
							'exports.before=["startup"];' +
							'exports.startup=function(_callback){Promise.reject(new Error("E2E_ASYNC_STARTUP_REJECTION"));};',
					},
				},
			}),
		};
		await importTiddlersViaUi(page, [asyncCrashPlugin], 'async-startup-crash.json');
		await waitForLocalWriteCommitted(page, { flush: true });

		// Reload -> unhandled rejection during async startup is captured into bootState.lastError
		await page.evaluate(() => {
			globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-reload-plugins' });
		});
		await page.waitForFunction(
			() => {
				try {
					const scopePath = new URL('.', location.href).pathname;
					const raw = localStorage.getItem(`tiddlypwa:bootState:${scopePath}`);
					if (!raw) return false;
					const parsed = JSON.parse(raw) as { status?: string; lastError?: string };
					return parsed.status === 'booting' && Boolean(parsed.lastError?.includes('E2E_ASYNC_STARTUP_REJECTION'));
				} catch {
					return false;
				}
			},
			undefined,
			{ timeout: 20_000 },
		);

		// Reloading shows the Crash Recovery Overlay (not a blank white screen brick) and rollback recovers cleanly
		await page.reload({ waitUntil: 'domcontentloaded' });
		const recoveryOverlay = page.locator('.tiddlypwa-preboot-recovery[role="alertdialog"]');
		await expect(recoveryOverlay).toBeVisible({ timeout: 20_000 });
		await expect(recoveryOverlay).toContainText('E2E_ASYNC_STARTUP_REJECTION');

		await recoveryOverlay.locator('[data-recovery-action="rollback"]').click();
		await waitForWikiReady(page);
		await waitForLocalWriteCommitted(page, { flush: true });
		expect(
			await page.evaluate(() => Boolean(globalThis.$tw!.wiki.getTiddler('$:/plugins/e2e/async-startup-crash'))),
		).toBe(false);
	});
});
