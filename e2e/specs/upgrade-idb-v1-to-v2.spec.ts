import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompressSync } from 'node:zlib';
import { DEFAULT_REPO_ROOT } from '../harness/build.ts';
import {
	clickPluginReloadBannerAndWait,
	expect,
	getTiddler,
	inspectIndexedDb,
	test,
	unlockPrompt,
	verifyTiddlerCommittedInIdb,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const execFileAsync = promisify(execFile);

const V1_PASSPHRASE = 'legacy-v1-upgrade-passphrase-2026!';
const ONE_PIXEL_PNG_B64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const LEGACY_SERVER_PLUGIN: Record<string, unknown> = {
	title: '$:/plugins/e2e/legacy-migrated',
	type: 'application/json',
	'plugin-type': 'plugin',
	version: '0.8.0',
	description: 'Legacy v0.8.0 server-stored plugin migrated to Stage B',
	text: JSON.stringify({
		tiddlers: {
			'$:/plugins/e2e/legacy-migrated/startup.js': {
				title: '$:/plugins/e2e/legacy-migrated/startup.js',
				type: 'application/javascript',
				'module-type': 'startup',
				text: 'exports.name="e2e-legacy-migrated";exports.synchronous=true;' +
					'exports.startup=function(){window.__e2eJsProbe={version:"0.8.0-migrated",bootCount:1};};',
			},
		},
	}),
};

/**
 * Computes genuine v0.8.0 Argon2id basebits (m=131072, t=2, p=1) using the repo's argon2ian import.
 */
async function computeV1Basebits(passphrase: string, saltB64: string): Promise<string> {
	const script = `
		import { hash } from 'argon2ian';
		const pass = new TextEncoder().encode(Deno.args[0]);
		const salt = Uint8Array.from(atob(Deno.args[1]), (c) => c.charCodeAt(0));
		const out = hash(pass, salt, { m: 131072, t: 2, p: 1 });
		let bin = '';
		for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]);
		console.log(btoa(bin));
	`;
	const { stdout } = await execFileAsync(
		'deno',
		['eval', '--config', 'deno.json', script, passphrase, saltB64],
		{ cwd: DEFAULT_REPO_ROOT },
	);
	return stdout.trim();
}

/**
 * Inserts a genuine legacy `wiki_plugins` row into the test server's SQLite DB,
 * or queries its current row count.
 */
async function seedLegacyWikiPluginsRow(
	dbPath: string,
	token: string,
	plugins: Array<Record<string, unknown>>,
): Promise<void> {
	const rawBytes = Buffer.from(JSON.stringify(plugins), 'utf8');
	const compressed = brotliCompressSync(rawBytes);
	const sha1 = createHash('sha1').update(rawBytes).digest();
	const script = `
		import { DatabaseSync } from 'node:sqlite';
		const [dbPath, token, brB64, sha1B64, countStr, rawSizeStr] = Deno.args;
		const decode = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
		const db = new DatabaseSync(dbPath);
		try {
			db.prepare(
				'INSERT OR REPLACE INTO wiki_plugins (token, plugins_br, plugins_sha1, count, rawsize, updated_at, rev) VALUES (?, ?, ?, ?, ?, ?, 1)'
			).run(token, decode(brB64), decode(sha1B64), Number(countStr), Number(rawSizeStr), Date.now());
		} finally {
			db.close();
		}
	`;
	await execFileAsync(
		'deno',
		[
			'eval',
			script,
			dbPath,
			token,
			compressed.toString('base64'),
			sha1.toString('base64'),
			String(plugins.length),
			String(rawBytes.byteLength),
		],
		{ cwd: DEFAULT_REPO_ROOT },
	);
}

async function countLegacyWikiPluginsRows(dbPath: string, token: string): Promise<number> {
	const script = `
		import { DatabaseSync } from 'node:sqlite';
		const [dbPath, token] = Deno.args;
		const db = new DatabaseSync(dbPath);
		try {
			const row = db.prepare('SELECT COUNT(*) AS c FROM wiki_plugins WHERE token = ?').get(token);
			console.log(String(row ? row.c : 0));
		} finally {
			db.close();
		}
	`;
	const { stdout } = await execFileAsync('deno', ['eval', script, dbPath, token], { cwd: DEFAULT_REPO_ROOT });
	return Number(stdout.trim());
}

test.describe('Real-browser IDB v1 -> v2 + Legacy Server Plugins Upgrade', () => {
	test('upgrades genuine IDB v1 (inline sbct, syncservers, v1 crypto) and server wiki_plugins row live without data loss', async ({ page, server }) => {
		test.setTimeout(120_000);

		const wiki = await server.createWiki('upgrade-v1-to-v2');
		const saltBytes = randomBytes(16);
		const saltB64 = saltBytes.toString('base64');

		// 1. Derive genuine v1 basebits via Argon2id (m=131072, t=2, p=1) and seed legacy server wiki_plugins row
		const [basebitsB64] = await Promise.all([
			computeV1Basebits(V1_PASSPHRASE, saltB64),
			seedLegacyWikiPluginsRow(server.dbPath, wiki.token, [LEGACY_SERVER_PLUGIN]),
		]);
		expect(await countLegacyWikiPluginsRows(server.dbPath, wiki.token)).toBe(1);

		// 2. Navigate to the origin so we can seed a genuine IDB version 1 database for this wiki scope
		await page.goto(`${server.baseUrl}/healthz`, { waitUntil: 'domcontentloaded' });
		const scopePath = `/${wiki.halftoken}/`;

		await page.evaluate(
			async ({
				dbName,
				saltBase64,
				basebitsBase64,
				syncUrl,
				wikiToken,
				pngB64,
			}: {
				dbName: string;
				saltBase64: string;
				basebitsBase64: string;
				syncUrl: string;
				wikiToken: string;
				pngB64: string;
			}) => {
				const b64ToU8 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
				const utfenc = new TextEncoder();

				const salt = b64ToU8(saltBase64);
				const basebits = b64ToU8(basebitsBase64);
				const basekey = await crypto.subtle.importKey('raw', basebits, 'HKDF', false, ['deriveKey']);
				const enckeys = await Promise.all(
					[0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
						crypto.subtle.deriveKey(
							{
								name: 'HKDF',
								hash: 'SHA-256',
								salt: utfenc.encode(`tiddly.pwa.tiddlers.${i}`),
								info: new Uint8Array(),
							},
							basekey,
							{ name: 'AES-GCM', length: 256 },
							false,
							['encrypt', 'decrypt'],
						)
					),
				);
				const mackey = await crypto.subtle.deriveKey(
					{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.titles'), info: new Uint8Array() },
					basekey,
					{ name: 'HMAC', hash: 'SHA-256' },
					false,
					['sign'],
				);

				const encodeFrame = (bytes: Uint8Array, flags: number, padTo = 256) => {
					const reslen = 5 + bytes.byteLength;
					const rem = reslen % padTo;
					const totalLen = rem === 0 ? reslen : reslen + (padTo - rem);
					const out = new Uint8Array(totalLen);
					const dv = new DataView(out.buffer);
					dv.setUint8(0, flags);
					dv.setUint32(1, bytes.byteLength);
					out.set(bytes, 5);
					return out;
				};

				const makeV1Record = async (
					fields: Record<string, string>,
					inlineBinaryB64?: string,
				) => {
					const thash = new Uint8Array(await crypto.subtle.sign('HMAC', mackey, utfenc.encode(fields.title)));
					const key = enckeys[thash[0] % enckeys.length];
					const iv = crypto.getRandomValues(new Uint8Array(12));
					const metaBytes = utfenc.encode(JSON.stringify(fields));
					const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encodeFrame(metaBytes, 0));

					const record: Record<string, unknown> = {
						thash,
						iv,
						ct,
						mtime: new Date('2025-06-01T12:00:00.000Z'),
						deleted: false,
						serverSyncState: {},
					};

					if (inlineBinaryB64) {
						const binBytes = b64ToU8(inlineBinaryB64);
						const sbiv = crypto.getRandomValues(new Uint8Array(12));
						const sbct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: sbiv }, key, encodeFrame(binBytes, 1));
						record.sbiv = sbiv;
						record.sbct = sbct;
					}
					return record;
				};

				const textRec = await makeV1Record({
					title: 'LegacyV1TextNote',
					text: 'Authored in v0.8.0 IDB v1 without keyEnvelope and preserved across v2 upgrade.',
					tags: 'LegacyV1 Upgraded',
				});
				const binaryRec = await makeV1Record(
					{
						title: 'LegacyV1Image.png',
						type: 'image/png',
					},
					pngB64,
				);

				// Create genuine IDB schema version 1:
				// - metadata (autoIncrement, holds { salt } without keyEnvelope)
				// - session (autoIncrement)
				// - syncservers (plural v1 store)
				// - tiddlers (keyPath: 'thash', holds inline sbiv/sbct; NO blobs/syncserver/device stores!)
				await new Promise<void>((resolve, reject) => {
					const req = indexedDB.open(dbName, 1);
					req.onupgradeneeded = () => {
						const db = req.result;
						db.createObjectStore('metadata', { autoIncrement: true });
						db.createObjectStore('session', { autoIncrement: true });
						db.createObjectStore('syncservers', { autoIncrement: true });
						db.createObjectStore('tiddlers', { keyPath: 'thash' });
					};
					req.onsuccess = () => {
						const db = req.result;
						const tx = db.transaction(['metadata', 'syncservers', 'tiddlers'], 'readwrite');
						tx.objectStore('metadata').add({ salt });
						tx.objectStore('syncservers').add({
							url: syncUrl,
							token: wikiToken,
							lastSync: new Date(0),
						});
						tx.objectStore('tiddlers').put(textRec);
						tx.objectStore('tiddlers').put(binaryRec);
						tx.oncomplete = () => {
							db.close();
							resolve();
						};
						tx.onerror = () => {
							db.close();
							reject(tx.error);
						};
					};
					req.onerror = () => reject(req.error);
				});
			},
			{
				dbName: `tiddlypwa:${scopePath}`,
				saltBase64: saltB64,
				basebitsBase64: basebitsB64,
				syncUrl: wiki.syncEndpointUrl,
				wikiToken: wiki.token,
				pngB64: ONE_PIXEL_PNG_B64,
			},
		);

		// Confirm IDB is genuinely at v1 with legacy `syncservers` store before opening the app
		const preUpgradeIdb = await inspectIndexedDb(page, `tiddlypwa:${scopePath}`);
		expect(preUpgradeIdb.exists).toBe(true);
		expect(preUpgradeIdb.version).toBe(1);
		expect(preUpgradeIdb.stores.map((s) => s.name).sort()).toEqual([
			'metadata',
			'session',
			'syncservers',
			'tiddlers',
		]);

		// 3. Open the wiki app and unlock with the v1 passphrase -> triggers live IDB v1->v3 + v1->v2 crypto + legacy plugin migration
		await page.goto(wiki.url, { waitUntil: 'domcontentloaded' });
		await unlockPrompt(page, V1_PASSPHRASE);
		await waitForServiceWorkerControlled(page);
		expect(await waitForSyncIdle(page)).toBe('synced');

		// 4. Verify IDB schema upgraded cleanly: syncservers dropped, blobs & syncserver & device populated, no inline sbct left
		const postUpgradeIdb = await inspectIndexedDb(page, `tiddlypwa:${scopePath}`);
		expect(postUpgradeIdb.version).toBeGreaterThanOrEqual(2);
		expect(postUpgradeIdb.stores.map((s) => s.name).sort()).toEqual([
			'blobs',
			'device',
			'metadata',
			'session',
			'syncserver',
			'tiddlers',
		]);
		expect(postUpgradeIdb.syncServerCount).toBe(1);
		expect(postUpgradeIdb.stores.find((s) => s.name === 'blobs')?.count).toBeGreaterThanOrEqual(1);

		const inlineBlobCheck = await page.evaluate(async (dbName: string) => {
			const db = await new Promise<IDBDatabase>((resolve, reject) => {
				const req = indexedDB.open(dbName);
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => reject(req.error);
			});
			try {
				const tids = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
					const req = db.transaction('tiddlers', 'readonly').objectStore('tiddlers').getAll();
					req.onsuccess = () => resolve(req.result as Array<Record<string, unknown>>);
					req.onerror = () => reject(req.error);
				});
				return tids.some((t) => 'sbct' in t || 'sbiv' in t);
			} finally {
				db.close();
			}
		}, `tiddlypwa:${scopePath}`);
		expect(inlineBlobCheck).toBe(false);

		// 5. Verify v1 crypto auto-upgraded to v2 keyEnvelope
		await expect.poll(
			async () => (await getTiddler(page, '$:/status/TiddlyPWAEncryptionVersion'))?.text ?? '',
			{ timeout: 15_000 },
		).toBe('v2');

		// 6. Verify BOTH legacy v1 text tiddler and inline-blob binary PNG tiddler survived intact
		const textTid = await getTiddler(page, 'LegacyV1TextNote');
		expect(textTid?.text).toBe('Authored in v0.8.0 IDB v1 without keyEnvelope and preserved across v2 upgrade.');
		expect(textTid?.tags).toEqual(expect.arrayContaining(['LegacyV1', 'Upgraded']));

		const hydratedPngB64 = await page.evaluate(async () => {
			const fields = await new Promise<Record<string, string>>((resolve, reject) => {
				globalThis.$tw!.syncadaptor.loadTiddler('LegacyV1Image.png', (err: unknown, f?: Record<string, string>) => {
					if (err) reject(err);
					else resolve(f || {});
				});
			});
			if (fields._canonical_uri && fields._canonical_uri.startsWith('blob:')) {
				const resp = await fetch(fields._canonical_uri);
				const bytes = new Uint8Array(await resp.arrayBuffer());
				let bin = '';
				for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
				return btoa(bin);
			}
			return fields.text || '';
		});
		expect(hydratedPngB64).toBe(ONE_PIXEL_PNG_B64);

		// 7. Verify legacy server `wiki_plugins` row migrated into Stage B boot_records & cleared on server
		await expect.poll(async () => await countLegacyWikiPluginsRows(server.dbPath, wiki.token), {
			timeout: 20_000,
		}).toBe(0);

		const migratedPluginCommit = await verifyTiddlerCommittedInIdb(page, '$:/plugins/e2e/legacy-migrated', {
			checkBootRecords: true,
		});
		expect(migratedPluginCommit.exists).toBe(true);
		expect(migratedPluginCommit.inBootRecords).toBe(true);

		// Reload once via plugin reload banner -> migrated legacy JS plugin boots and executes live
		await clickPluginReloadBannerAndWait(page, V1_PASSPHRASE);
		expect(await page.evaluate(() => globalThis.__e2eJsProbe)).toEqual({
			version: '0.8.0-migrated',
			bootCount: 1,
		});
	});
});
