import {
	deleteTiddler,
	expect,
	getTiddler,
	inspectIndexedDb,
	openWikiSession,
	putTiddler,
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

const PASSPHRASE = 'idb-durability-passphrase-2026!';
const ONE_PIXEL_PNG_B64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test.describe('IndexedDB Persistence & Durability', () => {
	test('CRUD and rapid save-then-reload within TW5 throttle window persist offline @smoke', async ({ browser, diagnostics }) => {
		const server = await startTestServer({ enableFaultProxy: true });
		const session = await openWikiSession(browser, { diagnostics });
		try {
			const wiki = await server.createWiki('idb-rapid-crud');
			await unlockFreshWiki(session.page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(session.page);
			await waitForAppCached(session.page, wiki.url);
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			// Seed baseline tiddlers
			await putTiddler(session.page, { title: 'RapidEdit', text: 'v1' });
			await putTiddler(session.page, { title: 'RapidDelete', text: 'delete-me' });
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			// Cut network completely (page + TCP proxy so WebKit SW cannot hit server either)
			diagnostics.allowConsoleError(
				/ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|NS_ERROR_OFFLINE|NS_ERROR_NET_RESET|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_NET_PARTIAL_TRANSFER|ERR_INCOMPLETE_CHUNKED_ENCODING|offline|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			await session.context.setOffline(true);
			server.setNetworkCut(true);

			// Create, rapidly double-edit within TW5's 1000ms throttleInterval, and delete
			await putTiddler(session.page, { title: 'RapidCreate', text: 'created-offline-v1' });
			await putTiddler(session.page, { title: 'RapidEdit', text: 'v2' });
			await putTiddler(session.page, { title: 'RapidEdit', text: 'v3' });
			await deleteTiddler(session.page, 'RapidDelete');

			// Deterministically flush throttled TW5 syncer tasks and in-flight IDB writes
			await waitForLocalWriteCommitted(session.page, { flush: true });

			// Verify encrypted ciphertext and tombstone committed directly in IndexedDB
			const editCommit = await verifyTiddlerCommittedInIdb(session.page, 'RapidEdit');
			expect(editCommit.exists).toBe(true);
			expect(editCommit.deleted).toBe(false);
			expect(editCommit.hasCiphertext).toBe(true);
			expect(editCommit.hasIv).toBe(true);
			expect(editCommit.hasPlaintextTitle).toBe(false);
			expect(editCommit.hasPlaintextText).toBe(false);

			const delCommit = await verifyTiddlerCommittedInIdb(session.page, 'RapidDelete');
			expect(delCommit.exists).toBe(true);
			expect(delCommit.deleted).toBe(true);

			// Immediately reload while offline and verify all mutations survived
			await reloadAndWait(
				session.page,
				() => session.page.reload({ waitUntil: 'domcontentloaded' }),
				{ passphrase: PASSPHRASE },
			);

			expect((await getTiddler(session.page, 'RapidCreate'))?.text).toBe('created-offline-v1');
			expect((await getTiddler(session.page, 'RapidEdit'))?.text).toBe('v3');
			expect(await getTiddler(session.page, 'RapidDelete')).toBeNull();

			const idb = await inspectIndexedDb(session.page);
			expect(idb.exists).toBe(true);
			expect(idb.stores.map((s) => s.name).sort()).toEqual([
				'blobs',
				'device',
				'metadata',
				'session',
				'syncserver',
				'tiddlers',
			]);
		} finally {
			await session.close();
			await server.stop();
		}
	});

	test('hard reload and full browser-context restart durability with remembered session', async ({ persistentProfile, diagnostics }) => {
		const server = await startTestServer({ enableFaultProxy: true });
		try {
			const wiki = await server.createWiki('idb-persistent-restart');
			const { page } = await persistentProfile.launch();

			await unlockFreshWiki(page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(page);
			await waitForAppCached(page, wiki.url);
			expect(await waitForSyncIdle(page)).toBe('synced');

			// Enable remembered session (persists non-extractable CryptoKeys into IDB session store)
			page.once('dialog', (dialog) => dialog.accept());
			await page.evaluate(() => {
				globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-remember' });
			});
			await expect
				.poll(async () => (await inspectIndexedDb(page)).hasSession, { timeout: 10_000 })
				.toBe(true);

			await putTiddler(page, {
				title: 'RestartDurableNote',
				text: 'Must survive hard reload and full persistent browser context restart.',
			});
			await putTiddler(page, {
				title: 'RestartDurablePng.png',
				type: 'image/png',
				text: ONE_PIXEL_PNG_B64,
			});
			expect(await waitForSyncIdle(page)).toBe('synced');

			const verifyPngHydrated = async (targetPage: typeof page) => {
				const byteLen = await targetPage.evaluate(async (title: string) => {
					const fields = await new Promise<Record<string, string>>((resolve, reject) => {
						globalThis.$tw!.syncadaptor.loadTiddler(title, (err: unknown, f?: Record<string, string>) => {
							if (err) reject(err);
							else resolve(f || {});
						});
					});
					if (fields._canonical_uri && fields._canonical_uri.startsWith('blob:')) {
						const resp = await fetch(fields._canonical_uri);
						return (await resp.arrayBuffer()).byteLength;
					}
					return fields.text ? fields.text.length : 0;
				}, 'RestartDurablePng.png');
				expect(byteLen).toBeGreaterThan(0);
			};

			// Hard reload while online: remembered session skips password prompt
			await reloadAndWait(page, () => page.reload({ waitUntil: 'load' }));
			expect((await getTiddler(page, 'RestartDurableNote'))?.text).toBe(
				'Must survive hard reload and full persistent browser context restart.',
			);
			await verifyPngHydrated(page);

			// Cut network, close the ENTIRE browser context, and relaunch against the same profile dir
			diagnostics.allowConsoleError(
				/^Error$|ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_SOCKET_NOT_CONNECTED|ERR_EMPTY_RESPONSE|FetchError: fetch failed|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_INTERNET_DISCONNECTED|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_SOCKET_NOT_CONNECTED|ERR_EMPTY_RESPONSE|NS_ERROR_OFFLINE|NS_ERROR_NET_RESET|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_NET_PARTIAL_TRANSFER|offline|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			server.setNetworkCut(true);
			const relaunched = await persistentProfile.relaunch({ offline: true });

			await relaunched.page.goto(wiki.url, { waitUntil: 'domcontentloaded' });
			await waitForWikiReady(relaunched.page);

			expect((await getTiddler(relaunched.page, 'RestartDurableNote'))?.text).toBe(
				'Must survive hard reload and full persistent browser context restart.',
			);
			await verifyPngHydrated(relaunched.page);

			const idbAfter = await inspectIndexedDb(relaunched.page);
			expect(idbAfter.exists).toBe(true);
			expect(idbAfter.hasSession).toBe(true);
			expect(idbAfter.stores.map((s) => s.name).sort()).toEqual([
				'blobs',
				'device',
				'metadata',
				'session',
				'syncserver',
				'tiddlers',
			]);
		} finally {
			await server.stop();
		}
	});

	test('recovers from corrupted 0-store ghost DBs and completes dropDb() with sibling tab open', async ({ browser, server, diagnostics }) => {
		const wiki = await server.createWiki('idb-ghost-and-drop');
		const session = await openWikiSession(browser, { diagnostics });
		try {
			// Sub-case A: Pre-create broken 0-store v2 ghost databases on the wiki scope
			await session.page.goto(`${server.baseUrl}/healthz`, { waitUntil: 'domcontentloaded' });
			const wikiScope = `/${wiki.halftoken}/`;
			await session.page.evaluate(async (pathName: string) => {
				const createGhost = (name: string, version: number) =>
					new Promise<void>((resolve, reject) => {
						const req = indexedDB.open(name, version);
						req.onupgradeneeded = () => {
							// Intentionally create ZERO object stores
						};
						req.onsuccess = () => {
							req.result.close();
							resolve();
						};
						req.onerror = () => reject(req.error);
					});
				await createGhost(`tiddlypwa:${pathName}`, 2);
				await createGhost(`tiddlypwa-plugins:${pathName}`, 1);
			}, wikiScope);

			// App must self-recover cleanly with zero uncaught NotFoundError
			await unlockFreshWiki(session.page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(session.page);
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			await putTiddler(session.page, {
				title: 'DropDbSurvivor',
				text: 'Synced to server before local dropDb() storage reset.',
			});
			expect(await waitForSyncIdle(session.page)).toBe('synced');

			// Sub-case B: Open sibling Tab B on the same wiki, then trigger dropDb() from Tab A.
			// dropDb() deletes the full IndexedDB (including the ECDSA P-256 device identity), so
			// verify reload completes without blocking on Tab B, then re-enroll via pairing ticket.
			const tabB = await session.context.newPage();
			diagnostics.attachPage(tabB);
			await unlockFreshWiki(tabB, wiki, PASSPHRASE);
			await waitForWikiReady(tabB);

			session.page.once('dialog', (dialog) => dialog.accept());
			await Promise.all([
				session.page.waitForEvent('load', { timeout: 20_000 }),
				session.page.evaluate(() => {
					globalThis.$tw!.syncadaptor.dropDb();
				}),
			]);
			await expect(session.page.getByTestId('pair-modal-landing')).toBeVisible({ timeout: 20_000 });

			const rejoinTicket = await wiki.mintPairingTicket();
			await session.page.goto('about:blank');
			await session.page.goto(
				`${wiki.url}#token=${encodeURIComponent(wiki.token)}&ticket=${encodeURIComponent(rejoinTicket)}`,
				{ waitUntil: 'domcontentloaded' },
			);
			await unlockPrompt(session.page, PASSPHRASE, { token: wiki.token });

			expect(await waitForSyncIdle(session.page)).toBe('synced');
			expect((await getTiddler(session.page, 'DropDbSurvivor'))?.text).toBe(
				'Synced to server before local dropDb() storage reset.',
			);

			const idbAfterReset = await inspectIndexedDb(session.page);
			expect(idbAfterReset.exists).toBe(true);
			expect(idbAfterReset.stores.map((s) => s.name).sort()).toEqual([
				'blobs',
				'device',
				'metadata',
				'session',
				'syncserver',
				'tiddlers',
			]);
		} finally {
			await session.close();
		}
	});
});
