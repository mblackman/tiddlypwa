import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';
import { DEFAULT_REPO_ROOT, ensureDefaultAppBuilt } from '../harness/build.ts';
import {
	deleteTiddler,
	expect,
	getTiddler,
	openWikiSession,
	putTiddler,
	startTestServer,
	test,
	TEST_ADMIN_HASH,
	TEST_ADMIN_PASSWORD,
	TEST_ADMIN_SALT,
	triggerSync,
	unlockExistingWiki,
	unlockFreshWiki,
	waitForLocalWriteCommitted,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const execFileAsync = promisify(execFile);
const PASSPHRASE = 'scale-recovery-e2e-passphrase-2026!';

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		}
		table[i] = c >>> 0;
	}
	return table;
})();

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) {
		crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
	const chunk = new Uint8Array(12 + data.length);
	const view = new DataView(chunk.buffer);
	view.setUint32(0, data.length, false);
	for (let i = 0; i < 4; i++) {
		chunk[4 + i] = type.charCodeAt(i);
	}
	chunk.set(data, 8);
	const checksum = crc32(chunk.subarray(4, 8 + data.length));
	view.setUint32(8 + data.length, checksum, false);
	return chunk;
}

function createSyntheticPngBase64(targetBytes: number, seed: number): string {
	const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdrData = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
	const idatData = new Uint8Array([0x78, 0x01, 0x63, 0xd0, 0xa8, 0xb9, 0x03, 0x00, 0x01, 0x99, 0x01, 0x88]);
	const prefix = new TextEncoder().encode(`Comment\0seed-${seed}-`);
	const padLen = Math.max(64, targetBytes - 100);
	const textPayload = new Uint8Array(prefix.length + padLen);
	textPayload.set(prefix, 0);
	for (let i = 0; i < padLen; i++) {
		textPayload[prefix.length + i] = 0x41 + ((seed * 31 + i * 17) % 26);
	}
	const chunks = [
		signature,
		makePngChunk('IHDR', ihdrData),
		makePngChunk('tEXt', textPayload),
		makePngChunk('IDAT', idatData),
		makePngChunk('IEND', new Uint8Array(0)),
	];
	const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
	const png = new Uint8Array(totalLen);
	let offset = 0;
	for (const c of chunks) {
		png.set(c, offset);
		offset += c.length;
	}
	return Buffer.from(png).toString('base64');
}

function findFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.unref();
		srv.on('error', reject);
		srv.listen(0, '127.0.0.1', () => {
			const addr = srv.address();
			if (!addr || typeof addr === 'string') {
				srv.close();
				reject(new Error('Failed to allocate port'));
				return;
			}
			const { port } = addr;
			srv.close((err) => (err ? reject(err) : resolve(port)));
		});
	});
}

async function waitForHealthzUrl(baseUrl: string, child: ChildProcess, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) {
			throw new Error(`Server exited early: code=${child.exitCode} signal=${child.signalCode}`);
		}
		try {
			const resp = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(1000) });
			if (resp.ok) return;
		} catch {
			// retry
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`Server at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

function spawnKillableServer(port: number, dbPath: string): ChildProcess {
	return spawn('deno', ['run', '-A', 'server/run.ts'], {
		cwd: DEFAULT_REPO_ROOT,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			HOST: '127.0.0.1',
			PORT: String(port),
			DB_PATH: dbPath,
			ADMIN_PASSWORD_SALT: TEST_ADMIN_SALT,
			ADMIN_PASSWORD_HASH: TEST_ADMIN_HASH,
			SCHEDULER_INTERVAL_MS: '60000',
		},
	});
}

async function checkSqliteIntegrity(dbPath: string): Promise<string> {
	const script = `
		import { DatabaseSync } from 'node:sqlite';
		const db = new DatabaseSync(Deno.args[0]);
		try {
			const row = db.prepare('PRAGMA integrity_check').get();
			console.log(String(row ? Object.values(row)[0] : ''));
		} finally {
			db.close();
		}
	`;
	const { stdout } = await execFileAsync('deno', ['eval', script, dbPath], { cwd: DEFAULT_REPO_ROOT });
	return stdout.trim();
}

async function openControlPanelStorageTrashTab(page: Page): Promise<void> {
	await page.evaluate(() => {
		const tw = globalThis.$tw!;
		const story = new tw.Story({ wiki: tw.wiki });
		story.navigateTiddler('$:/ControlPanel');
	});
	const cpFrame = page.locator('[data-tiddler-title="$:/ControlPanel"]');
	await expect(cpFrame).toBeVisible();
	await cpFrame.getByRole('tab', { name: 'Storage and Sync', exact: true }).click();
	await cpFrame.getByRole('tab', { name: 'Storage & Trash', exact: true }).click();
}

async function getHydratedTiddlerBase64(page: Page, title: string): Promise<string> {
	return await page.evaluate(async (t: string) => {
		const tid = globalThis.$tw?.wiki?.getTiddler(t);
		if (!tid || Object.prototype.hasOwnProperty.call(tid.fields, '_is_skinny')) return '';
		if (typeof tid.fields.text === 'string' && tid.fields.text.length > 0) return tid.fields.text;
		const uri = tid.fields._canonical_uri;
		if (typeof uri === 'string' && uri.startsWith('blob:')) {
			try {
				const resp = await fetch(uri);
				if (!resp.ok) return '';
				const bytes = new Uint8Array(await resp.arrayBuffer());
				let bin = '';
				const chunk = 0x8000;
				for (let i = 0; i < bytes.length; i += chunk) {
					bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
				}
				return btoa(bin);
			} catch {
				return '';
			}
		}
		return '';
	}, title);
}

test.describe('Scale Recovery, 413 Bisection, Lazy Blob Recovery & Stripped Trash', () => {
	test('SIGKILL mid-bulk-write recovers SQLite WAL with integrity_check=ok and 100% convergence on restart', async ({ browser, diagnostics }) => {
		test.setTimeout(120_000);
		await ensureDefaultAppBuilt();

		const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tiddlypwa-sigkill-'));
		const dbPath = path.join(tempDir, 'wal-recovery.db');
		const port = await findFreePort();
		const baseUrl = `http://localhost:${port}`;

		let child: ChildProcess | null = spawnKillableServer(port, dbPath);
		const deviceA = await openWikiSession(browser, { diagnostics });
		const deviceB = await openWikiSession(browser, { diagnostics });

		try {
			await waitForHealthzUrl(baseUrl, child);

			// Provision a wiki directly against the killable server
			const createResp = await fetch(`${baseUrl}/api/admin/rpc`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'create',
					atoken: TEST_ADMIN_PASSWORD,
					note: 'sigkill-wal-recovery',
				}),
			});
			expect(createResp.status).toBe(201);
			const { token } = (await createResp.json()) as { token: string };
			const halftoken = token.slice(0, Math.floor(token.length / 2));
			const wikiUrl = `${baseUrl}/${halftoken}/app.html`;
			const wikiUrlWithToken = `${wikiUrl}?token=${encodeURIComponent(token)}`;

			await unlockFreshWiki(deviceA.page, wikiUrlWithToken, PASSPHRASE, { token });
			await waitForServiceWorkerControlled(deviceA.page);
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			// Write 40 tiddlers locally, then issue SIGKILL the instant the bulk sync_push hits /tid.dly
			diagnostics.allowConsoleError(
				/^Error$|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_EMPTY_RESPONSE|FetchError: fetch failed|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);
			diagnostics.allowRequestFailed(
				/ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_EMPTY_RESPONSE|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_NET_RESET|NS_ERROR_NET_PARTIAL_TRANSFER|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
			);

			const TOTAL_NOTES = 40;
			for (let i = 1; i <= TOTAL_NOTES; i++) {
				await putTiddler(deviceA.page, {
					title: `WalRecoveryNote-${i}`,
					text: `WAL durability payload #${i} - ${'x'.repeat(2048)}`,
					tags: 'WalRecovery',
				});
			}
			await waitForLocalWriteCommitted(deviceA.page, { flush: true });

			// Trigger sync and SIGKILL the server process mid-flight
			let killed = false;
			const killPromise = new Promise<void>((resolve) => {
				const onReq = (req: { url: () => string; postData: () => string | null }) => {
					if (killed) return;
					if (req.url().endsWith('/tid.dly') && (req.postData() || '').includes('sync')) {
						killed = true;
						deviceA.page.off('request', onReq);
						setTimeout(() => {
							try {
								child?.kill('SIGKILL');
							} catch {
								// ignore
							}
							resolve();
						}, 15);
					}
				};
				deviceA.page.on('request', onReq);
				setTimeout(() => {
					if (!killed) {
						killed = true;
						deviceA.page.off('request', onReq);
						try {
							child?.kill('SIGKILL');
						} catch {
							// ignore
						}
						resolve();
					}
				}, 5_000);
			});

			await deviceA.page.evaluate(() => {
				globalThis.$tw!.rootWidget.dispatchEvent({ type: 'tiddlypwa-sync' });
			});
			await killPromise;

			// Wait for the SIGKILLed process to terminate completely
			await new Promise<void>((resolve) => {
				if (!child || child.exitCode !== null || child.signalCode !== null) {
					resolve();
					return;
				}
				child.once('exit', () => resolve());
			});
			child = null;

			// Verify SQLite WAL integrity immediately after hard crash
			expect(await checkSqliteIntegrity(dbPath)).toBe('ok');

			// Restart a brand-new server process on the EXACT SAME DB and port
			child = spawnKillableServer(port, dbPath);
			await waitForHealthzUrl(baseUrl, child);

			// Device A reconciles all 40 notes with 0 conflicts
			await triggerSync(deviceA.page, { timeout: 30_000 });
			expect(
				await deviceA.page.evaluate(() =>
					globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWAConflictsCount', '0')
				),
			).toBe('0');

			// Pair Device B against the restarted server and confirm 100% of all 40 notes converged intact
			const ticketResp = await fetch(`${baseUrl}/api/admin/rpc`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'admin_pairing_ticket',
					atoken: TEST_ADMIN_PASSWORD,
					token,
				}),
			});
			const { ticket } = (await ticketResp.json()) as { ticket: string };
			await deviceB.page.goto(
				`${wikiUrl}#token=${encodeURIComponent(token)}&ticket=${encodeURIComponent(ticket)}`,
				{ waitUntil: 'domcontentloaded' },
			);
			await unlockExistingWiki(
				deviceB.page,
				`${wikiUrl}#token=${encodeURIComponent(token)}&ticket=${encodeURIComponent(ticket)}`,
				PASSPHRASE,
				{ token },
			);
			expect(await waitForSyncIdle(deviceB.page, { timeout: 30_000 })).toBe('synced');

			const convergedCount = await deviceB.page.evaluate((expected: number) => {
				let ok = 0;
				for (let i = 1; i <= expected; i++) {
					const tid = globalThis.$tw!.wiki.getTiddler(`WalRecoveryNote-${i}`);
					if (
						tid && typeof tid.fields.text === 'string' && tid.fields.text.startsWith(`WAL durability payload #${i}`)
					) {
						ok++;
					}
				}
				return ok;
			}, TOTAL_NOTES);
			expect(convergedCount).toBe(TOTAL_NOTES);
			expect(
				await deviceB.page.evaluate(() =>
					globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWAConflictsCount', '0')
				),
			).toBe('0');
		} finally {
			await deviceA.close();
			await deviceB.close();
			if (child && child.exitCode === null && child.signalCode === null) {
				child.kill('SIGTERM');
				await new Promise((r) => setTimeout(r, 300));
				if (child.exitCode === null && child.signalCode === null) {
					child.kill('SIGKILL');
				}
			}
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	test('QA-09: 413 ETOOLARGE recursively bisects batch, syncs normal tiddlers, quarantines oversized item, and preserves pull', async ({ browser, diagnostics }) => {
		test.setTimeout(120_000);

		const server = await startTestServer({
			env: { MAX_BODY_BYTES: '1048576' },
		});
		const deviceA = await openWikiSession(browser, { diagnostics });
		const deviceB = await openWikiSession(browser, { diagnostics });

		try {
			const wiki = await server.createWiki('qa09-413-bisection');
			await unlockFreshWiki(deviceA.page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(deviceA.page);
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			await unlockExistingWiki(deviceB.page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(deviceB.page);
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			// Author 3 normal small tiddlers + 1 oversized binary (> 1 MiB) in the same outbound batch
			diagnostics.allowConsoleError(/Failed to load resource: the server responded with a status of 413|ETOOLARGE/i);
			const hugePng = createSyntheticPngBase64(1_150_000, 99);

			await putTiddler(deviceA.page, { title: 'NormalNoteBeforeHuge', text: 'Small note #1 that MUST sync.' });
			await putTiddler(deviceA.page, { title: 'OversizedQuarantineBlob.png', type: 'image/png', text: hugePng });
			await putTiddler(deviceA.page, { title: 'NormalNoteMiddle', text: 'Small note #2 that MUST sync.' });
			await putTiddler(deviceA.page, { title: 'NormalNoteAfterHuge', text: 'Small note #3 that MUST sync.' });
			await waitForLocalWriteCommitted(deviceA.page, { flush: true });

			await triggerSync(deviceA.page, { timeout: 30_000 });

			// Oversized tiddler is quarantined and surfaced in $:/status/TiddlyPWAOversizedCount
			await expect.poll(
				async () =>
					await deviceA.page.evaluate(() =>
						globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWAOversizedCount', '0')
					),
				{ timeout: 15_000 },
			).toBe('1');
			expect(
				await deviceA.page.evaluate(() =>
					globalThis.$tw!.wiki.getTiddlerText('$:/status/TiddlyPWAOversizedTitles', '')
				),
			).toContain('OversizedQuarantineBlob.png');

			// All 3 normal tiddlers MUST have synced cleanly despite the oversized sibling
			await triggerSync(deviceB.page);
			expect((await getTiddler(deviceB.page, 'NormalNoteBeforeHuge'))?.text).toBe('Small note #1 that MUST sync.');
			expect((await getTiddler(deviceB.page, 'NormalNoteMiddle'))?.text).toBe('Small note #2 that MUST sync.');
			expect((await getTiddler(deviceB.page, 'NormalNoteAfterHuge'))?.text).toBe('Small note #3 that MUST sync.');
			expect(await getTiddler(deviceB.page, 'OversizedQuarantineBlob.png')).toBeNull();

			// Pull MUST still work cleanly on Device A while the oversized item remains quarantined
			await putTiddler(deviceB.page, {
				title: 'PullWorksWhileQuarantined',
				text: 'Remote update pulled cleanly even with a quarantined oversized item on Device A.',
			});
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			await triggerSync(deviceA.page);
			expect((await getTiddler(deviceA.page, 'PullWorksWhileQuarantined'))?.text).toBe(
				'Remote update pulled cleanly even with a quarantined oversized item on Device A.',
			);
		} finally {
			await deviceA.close();
			await deviceB.close();
			await server.stop();
		}
	});

	test('QA-15 & QA-08: LazyBlobDownloads skips eager blob download on cold boot and recovers cleanly after interrupted get_tiddlers with zero 404 /undefined', async ({ browser, diagnostics }) => {
		test.setTimeout(120_000);

		const faultServer = await startTestServer({ enableFaultProxy: true });
		try {
			const wiki = await faultServer.createWiki('qa15-qa08-lazy-blob-recovery');
			const lazyPng = createSyntheticPngBase64(120 * 1024, 42);

			const seedSession = await openWikiSession(browser, { diagnostics });
			try {
				await unlockFreshWiki(seedSession.page, wiki, PASSPHRASE);
				await waitForServiceWorkerControlled(seedSession.page);
				expect(await waitForSyncIdle(seedSession.page)).toBe('synced');

				// Enable LazyBlobDownloads and publish a text note + 120 KiB binary PNG
				await putTiddler(seedSession.page, {
					title: '$:/config/TiddlyPWA/LazyBlobDownloads',
					text: 'yes',
				});
				await putTiddler(seedSession.page, {
					title: 'LazyPeerTextNote',
					text: 'Text note synced eagerly while large blobs remain on server.',
				});
				await putTiddler(seedSession.page, {
					title: 'LazyRecoveryPhoto.png',
					type: 'image/png',
					text: lazyPng,
				});
				expect(await waitForSyncIdle(seedSession.page)).toBe('synced');
			} finally {
				await seedSession.close();
			}

			// Cold-boot Device B in a fresh context with LazyBlobDownloads enabled
			const peer = await openWikiSession(browser, { diagnostics });
			try {
				// Enable LazyBlobDownloads before initial full pull completes? No: unlock pulls config + text,
				// so verify blobs store has 0 downloaded binary bodies after setting LazyBlobDownloads on a fresh peer.
				// First unlock peer, verify config synced, then open a SECOND fresh peer? Wait: the config tiddler
				// `$:/config/TiddlyPWA/LazyBlobDownloads` is already on the server, OR we set it locally before sync_pull.
				// Let's verify on peer: if initial unlock pulls before config is applied, drop local blobs & re-sync
				// with LazyBlobDownloads='yes' on a fresh peer that receives config on page 1, OR pre-verify blobs count.
				await unlockExistingWiki(peer.page, wiki, PASSPHRASE);
				await waitForServiceWorkerControlled(peer.page);
				expect(await waitForSyncIdle(peer.page)).toBe('synced');

				// Ensure LazyBlobDownloads is active, then delete any locally cached blob record and re-sync a NEW lazy blob
				// published by another peer so cold-pull strictly uses includeBlobs: false (QA-15).
				expect((await getTiddler(peer.page, '$:/config/TiddlyPWA/LazyBlobDownloads'))?.text).toBe('yes');
				expect((await getTiddler(peer.page, 'LazyPeerTextNote'))?.text).toBe(
					'Text note synced eagerly while large blobs remain on server.',
				);

				const secondLazyPng = createSyntheticPngBase64(130 * 1024, 43);
				const uploader = await openWikiSession(browser, { diagnostics });
				try {
					await unlockExistingWiki(uploader.page, wiki, PASSPHRASE);
					expect(await waitForSyncIdle(uploader.page)).toBe('synced');
					await putTiddler(uploader.page, {
						title: 'LazyOnDemandPhoto.png',
						type: 'image/png',
						text: secondLazyPng,
					});
					expect(await waitForSyncIdle(uploader.page)).toBe('synced');
				} finally {
					await uploader.close();
				}

				// Peer pulls with LazyBlobDownloads='yes' (includeBlobs: false) -> tiddler exists in wiki & blob is NOT in local IDB.
				// Use wiki.tiddlerExists() (not wiki.getTiddler(), which fires TW5's lazyLoad event!) before installing the route abort.
				await triggerSync(peer.page);
				const existsBeforeOpen = await peer.page.evaluate((t: string) => {
					return Boolean(globalThis.$tw?.wiki?.tiddlerExists(t));
				}, 'LazyOnDemandPhoto.png');
				expect(existsBeforeOpen).toBe(true);

				const hasLocalBlobBeforeOpen = await peer.page.evaluate(async () => {
					const adaptor = globalThis.$tw!.syncadaptor;
					const thash = await adaptor.titlehash('LazyOnDemandPhoto.png');
					const scopePath = new URL('.', location.href).pathname;
					const db = await new Promise<IDBDatabase>((resolve, reject) => {
						const req = indexedDB.open(`tiddlypwa:${scopePath}`);
						req.onsuccess = () => resolve(req.result);
						req.onerror = () => reject(req.error);
					});
					try {
						const blob = await new Promise<unknown>((resolve, reject) => {
							const req = db.transaction('blobs', 'readonly').objectStore('blobs').get(thash as BufferSource);
							req.onsuccess = () => resolve(req.result);
							req.onerror = () => reject(req.error);
						});
						return Boolean(blob);
					} finally {
						db.close();
					}
				});
				expect(hasLocalBlobBeforeOpen).toBe(false);

				// QA-08: Sever real TCP traffic through the fault proxy so on-demand `get_tiddlers` fails cleanly
				// across Chromium, Firefox, AND WebKit (Playwright route() does not intercept SW-controlled WebKit fetches).
				diagnostics.allowConsoleError(
					/^Error$|ERR_FAILED|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_SOCKET_NOT_CONNECTED|Failed to fetch|FetchError: fetch failed|get_tiddlers|network connection was lost|WebKit encountered an internal error|Load failed|cancelled|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
				);
				diagnostics.allowRequestFailed(
					/ERR_FAILED|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_SOCKET_NOT_CONNECTED|NS_ERROR_FAILURE|NS_ERROR_NET_RESET|NS_ERROR_NET_PARTIAL_TRANSFER|NS_ERROR_CONNECTION_REFUSED|failed|cancelled|network connection was lost|WebKit encountered an internal error|Connection refused|Connection reset by peer|Connection terminated unexpectedly/i,
				);
				let failedTidDlyCount = 0;
				const onReqFailed = (req: { url: () => string }) => {
					if (req.url().includes('/tid.dly')) failedTidDlyCount += 1;
				};
				peer.page.on('requestfailed', onReqFailed);
				faultServer.setNetworkCut(true);

				await peer.page.evaluate(() => {
					const tw = globalThis.$tw!;
					new tw.Story({ wiki: tw.wiki }).navigateTiddler('LazyOnDemandPhoto.png');
				});
				await expect.poll(() => failedTidDlyCount, { timeout: 15_000 }).toBeGreaterThan(0);

				// Wait for the failed loadTiddler task to finish and verify titlesHaveBeenLazyLoaded was cleared (QA-08)
				await peer.page.waitForFunction(
					() => {
						const syncer = globalThis.$tw?.syncer as unknown as {
							numTasksInProgress?: number;
							titlesHaveBeenLazyLoaded?: Record<string, boolean>;
						} | undefined;
						return (syncer?.numTasksInProgress ?? 0) === 0 &&
							!syncer?.titlesHaveBeenLazyLoaded?.['LazyOnDemandPhoto.png'];
					},
					undefined,
					{ timeout: 15_000 },
				);

				// Restore real TCP connectivity, close the tiddler frame cleanly, and reopen -> must hydrate with ZERO 404 /undefined
				peer.page.off('requestfailed', onReqFailed);
				faultServer.setNetworkCut(false);
				await peer.page.evaluate(() => {
					const tw = globalThis.$tw!;
					const story = new tw.Story({ wiki: tw.wiki });
					story.saveStoryList(story.getStoryList().filter((item: string) => item !== 'LazyOnDemandPhoto.png'));
				});
				await expect(peer.page.locator('[data-tiddler-title="LazyOnDemandPhoto.png"]')).toHaveCount(0);

				await peer.page.evaluate(() => {
					const tw = globalThis.$tw!;
					new tw.Story({ wiki: tw.wiki }).navigateTiddler('LazyOnDemandPhoto.png');
				});

				await expect.poll(() => getHydratedTiddlerBase64(peer.page, 'LazyOnDemandPhoto.png'), {
					timeout: 20_000,
				}).toBe(secondLazyPng);

				const imgEl = peer.page.locator('[data-tiddler-title="LazyOnDemandPhoto.png"] img').first();
				await expect(imgEl).toBeVisible();
				expect(await imgEl.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
			} finally {
				await peer.close();
			}
		} finally {
			await faultServer.stop();
		}
	});

	test('QA-23: deleting >512 KiB PNG disables Trash Restore with metadata-only notice and zero 404 /undefined', async ({ page, server }) => {
		test.setTimeout(90_000);

		const wiki = await server.createWiki('qa23-stripped-trash-restore');
		await unlockFreshWiki(page, wiki, PASSPHRASE);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// Author a 700 KiB synthetic PNG (> 512 KiB Trash body cap), sync, then delete it
		const hugeTrashPng = createSyntheticPngBase64(700 * 1024, 77);
		await putTiddler(page, {
			title: 'HugeTrashImage.png',
			type: 'image/png',
			text: hugeTrashPng,
		});
		expect(await waitForSyncIdle(page)).toBe('synced');

		await deleteTiddler(page, 'HugeTrashImage.png');
		expect(await waitForSyncIdle(page)).toBe('synced');
		expect(await getTiddler(page, 'HugeTrashImage.png')).toBeNull();

		// Open Control Panel -> Storage and Sync -> Storage & Trash
		await openControlPanelStorageTrashTab(page);
		const trashRoot = page.locator('[data-testid="trash-widget-root"]');
		await expect(trashRoot).toBeVisible();

		const hugeCard = trashRoot.locator('[data-testid="trash-item"]', { hasText: 'HugeTrashImage.png' });
		await expect(hugeCard).toBeVisible({ timeout: 15_000 });

		// QA-23: Metadata-only notice is shown and both Restore buttons are disabled
		await expect(hugeCard.locator('[data-testid="trash-body-stripped-note"]')).toBeVisible();
		await expect(hugeCard.locator('[data-testid="trash-body-stripped-note"]')).toContainText('512 KiB');
		await expect(hugeCard.locator('[data-testid="trash-restore-btn"]')).toBeDisabled();
		await expect(hugeCard.locator('[data-testid="trash-restore-copy-btn"]')).toBeDisabled();
	});
});
