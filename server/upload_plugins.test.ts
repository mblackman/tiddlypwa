// deno-lint-ignore-file no-explicit-any
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { encodeBase64Url } from '@std/encoding/base64url';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';

const ADMIN_SALT = 'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o';
const ADMIN_HASH = 'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ';
const DEV_ID = 'dev_plugin_test_01';
const DEV_SECRET = 'secret-plugin-test-0001';

async function buildTempDefaultAppDir(coreVersion: string, extraTiddlers: Record<string, unknown>[] = []) {
	const dir = await Deno.makeTempDir({ prefix: 'tiddlypwa-defapp-' });
	const baseStore = [
		{
			title: '$:/core',
			type: 'application/json',
			'plugin-type': 'plugin',
			version: coreVersion,
			text: JSON.stringify({ tiddlers: { '$:/core/version': { text: coreVersion } } }),
		},
		{
			title: '$:/plugins/mblackman/tiddlypwa',
			type: 'application/json',
			'plugin-type': 'plugin',
			version: '0.7.0',
			text: JSON.stringify({ tiddlers: {} }),
		},
		{
			title: '$:/themes/tiddlywiki/vanilla',
			type: 'application/json',
			'plugin-type': 'theme',
			version: coreVersion,
			text: JSON.stringify({ tiddlers: { '$:/themes/tiddlywiki/vanilla/base': { text: 'v' } } }),
		},
		...extraTiddlers,
	];
	const html = `<!doctype html><html><body>` +
		`<script class="tiddlywiki-tiddler-store" type="application/json">[\n` +
		baseStore.map((t) => JSON.stringify(t)).join(',\n') +
		`\n]</script></body></html>`;
	const rawHtml = new TextEncoder().encode(html);
	const htmlEtag = encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-1', rawHtml)));
	const htmlBr = new Uint8Array(brotliCompressSync(rawHtml));
	await Deno.writeFile(`${dir}/app.html.br`, htmlBr);
	await Deno.writeTextFile(
		`${dir}/app.html.meta.json`,
		JSON.stringify({
			etag: htmlEtag,
			rawsize: rawHtml.length,
			ctype: 'text/html; charset=utf-8',
			version: coreVersion,
		}),
	);

	const rawSw = new TextEncoder().encode(`// sw ${coreVersion}`);
	const swEtag = encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-1', rawSw)));
	const swBr = new Uint8Array(brotliCompressSync(rawSw));
	await Deno.writeFile(`${dir}/sw.js.br`, swBr);
	await Deno.writeTextFile(
		`${dir}/sw.js.meta.json`,
		JSON.stringify({ etag: swEtag, rawsize: rawSw.length, ctype: 'application/javascript; charset=utf-8' }),
	);
	return { dir, htmlEtag };
}

function extractStoreFromHtml(html: string): Record<string, any>[] {
	const tag = '<script class="tiddlywiki-tiddler-store" type="application/json">';
	const s = html.indexOf(tag);
	const e = html.indexOf('</script>', s);
	assert(s !== -1 && e !== -1, 'Missing tiddler store tag in HTML');
	return JSON.parse(html.slice(s + tag.length, e));
}

async function createAppWithDefault(
	dir: string,
	options?: { allowPluginUpload?: boolean; allowCustomAppUpload?: boolean },
) {
	const db = new SQLiteDatastore();
	const app = new TiddlyPWASyncApp(db, ADMIN_SALT, ADMIN_HASH, '', undefined, options);
	await app.loadDefaultApp(dir);
	const api = (data: Record<string, unknown>) =>
		app.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				headers: { 'accept-encoding': 'br' },
				body: JSON.stringify({ tiddlypwa: 1, ...data }),
			}),
		);
	const createRes = await (await api({ op: 'create', atoken: 'test', note: 'plugin-test' })).json();
	const token = createRes.token as string;
	await api({
		op: 'device_register',
		token,
		authcode: 'test',
		deviceId: DEV_ID,
		deviceSecret: DEV_SECRET,
	});
	const apiDev = (data: Record<string, unknown>) => api({ deviceId: DEV_ID, deviceSecret: DEV_SECRET, ...data });
	return { app, db, token, api, apiDev };
}

Deno.test('uploadplugins: composes user plugins on top of default_app, caches ETag/304, and survives default_app upgrades', async () => {
	const def1 = await buildTempDefaultAppDir('5.4.1');
	try {
		const { app, db, token, api, apiDev } = await createAppWithDefault(def1.dir);
		const halftoken = token.slice(0, token.length / 2);

		const highlightPlugin = {
			title: '$:/plugins/tiddlywiki/highlight',
			type: 'application/json',
			'plugin-type': 'plugin',
			version: '5.4.1',
			text: JSON.stringify({
				tiddlers: { '$:/plugins/tiddlywiki/highlight/hljs.js': { text: 'console.log("</script>")' } },
			}),
		};
		const stockVanilla = {
			title: '$:/themes/tiddlywiki/vanilla',
			type: 'application/json',
			'plugin-type': 'theme',
			version: '5.4.1',
			text: JSON.stringify({ tiddlers: { '$:/themes/tiddlywiki/vanilla/base': { text: 'v' } } }),
		};

		// Upload highlight + unmodified stock vanilla (server should deduplicate stock vanilla)
		const upResp = await apiDev({
			op: 'uploadplugins',
			token,
			authcode: 'test',
			plugins: [stockVanilla, highlightPlugin],
		});
		assertEquals(upResp.status, 200);
		const upJson = await upResp.json();
		assertEquals(upJson.urlprefix, `${halftoken}/`);
		assertEquals(upJson.pluginCount, 1);
		assert(typeof upJson.etag === 'string' && upJson.etag.length > 0);

		// listWikis reflects pluginCount=1 and appsize=null/0 (not custom wikifiles)
		const listJson = await (await api({ op: 'list', atoken: 'test' })).json();
		const summary = listJson.wikis.find((w: any) => w.token === token);
		assertEquals(summary.pluginCount, 1);
		assert(summary.pluginSize > 0);
		assertEquals(summary.appsize, null);

		// GET app.html returns composed HTML with both default core and highlight, escaping </script>
		const appResp = await app.handle(
			new Request(`http://example.com/${halftoken}/app.html`, {
				headers: { 'accept-encoding': 'br' },
			}),
		);
		assertEquals(appResp.status, 200);
		assertEquals(appResp.headers.get('etag'), upJson.etag);
		const composedHtml = new TextDecoder().decode(brotliDecompressSync(new Uint8Array(await appResp.arrayBuffer())));
		const store = extractStoreFromHtml(composedHtml);
		assertEquals(store.find((t) => t.title === '$:/core')?.version, '5.4.1');
		assertEquals(store.find((t) => t.title === '$:/plugins/tiddlywiki/highlight')?.version, '5.4.1');
		assert(!composedHtml.includes('console.log("</script>")'), 'Expected </script> inside JSON to be escaped');

		// 304 Not Modified works with composed ETag
		const notModResp = await app.handle(
			new Request(`http://example.com/${halftoken}/app.html`, {
				headers: { 'accept-encoding': 'br', 'if-none-match': upJson.etag },
			}),
		);
		assertEquals(notModResp.status, 304);

		// sync returns the composed appEtag
		const syncResp = await apiDev({
			op: 'sync',
			token,
			authcode: 'test',
			now: new Date().toISOString(),
			lastSync: new Date(0).toISOString(),
			clientChanges: [],
		});
		const syncJson = await syncResp.json();
		assertEquals(syncJson.appEtag, upJson.etag);

		// Upgrade default_app to 5.4.2 -> wiki automatically receives 5.4.2 core + vanilla AND keeps highlight!
		const def2 = await buildTempDefaultAppDir('5.4.2');
		try {
			await app.loadDefaultApp(def2.dir);
			const upgradedResp = await app.handle(
				new Request(`http://example.com/${halftoken}/app.html`, {
					headers: { 'accept-encoding': 'br' },
				}),
			);
			assertEquals(upgradedResp.status, 200);
			const upgradedEtag = upgradedResp.headers.get('etag');
			assertNotEquals(upgradedEtag, upJson.etag);
			const upgradedHtml = new TextDecoder().decode(
				brotliDecompressSync(new Uint8Array(await upgradedResp.arrayBuffer())),
			);
			const upgradedStore = extractStoreFromHtml(upgradedHtml);
			assertEquals(upgradedStore.find((t) => t.title === '$:/core')?.version, '5.4.2');
			assertEquals(upgradedStore.find((t) => t.title === '$:/themes/tiddlywiki/vanilla')?.version, '5.4.2');
			assertEquals(upgradedStore.find((t) => t.title === '$:/plugins/tiddlywiki/highlight')?.version, '5.4.1');

			// Removing all plugins (plugins: []) keeps default ETag so syncing devices update out of stale cache
			const clearResp = await apiDev({
				op: 'uploadplugins',
				token,
				authcode: 'test',
				plugins: [],
			});
			assertEquals(clearResp.status, 200);
			const clearJson = await clearResp.json();
			assertEquals(clearJson.pluginCount, 0);
			assertEquals(clearJson.etag, `"${def2.htmlEtag}-b"`);

			// resetapp removes wiki_plugins row and reverts sync appEtag to null
			const resetResp = await api({ op: 'resetapp', atoken: 'test', token });
			assertEquals(resetResp.status, 200);
			assertEquals(db.getWikiPlugins(token), undefined);
			const postResetSync = await (await apiDev({
				op: 'sync',
				token,
				authcode: 'test',
				now: new Date().toISOString(),
				lastSync: new Date(0).toISOString(),
				clientChanges: [],
			})).json();
			assertEquals(postResetSync.appEtag, null);
		} finally {
			await Deno.remove(def2.dir, { recursive: true }).catch(() => {});
		}
		app.shutdown();
	} finally {
		await Deno.remove(def1.dir, { recursive: true }).catch(() => {});
	}
});

Deno.test('uploadplugins: enforces allowPluginUpload, device auth, authcode, and protected title/shape validation', async () => {
	const def = await buildTempDefaultAppDir('5.4.1');
	try {
		// 1. Disabled via allowPluginUpload: false -> 403 EFORBIDDEN
		const disabled = await createAppWithDefault(def.dir, { allowPluginUpload: false });
		const blockedResp = await disabled.apiDev({
			op: 'uploadplugins',
			token: disabled.token,
			authcode: 'test',
			plugins: [],
		});
		assertEquals(blockedResp.status, 403);
		assertEquals(await blockedResp.json(), { error: 'EFORBIDDEN' });
		disabled.app.shutdown();

		// 2. Enabled (default) checks auth, device auth, and validation rules
		const { app, token, api, apiDev } = await createAppWithDefault(def.dir);

		// Missing device credentials fails with 403 EDEVICEREVOKED
		const noDevResp = await api({ op: 'uploadplugins', token, authcode: 'test', plugins: [] });
		assertEquals(noDevResp.status, 403);
		assertEquals(await noDevResp.json(), { error: 'EDEVICEREVOKED' });

		// Wrong authcode fails with 401 EAUTH
		const badAuthResp = await apiDev({ op: 'uploadplugins', token, authcode: 'wrong', plugins: [] });
		assertEquals(badAuthResp.status, 401);
		assertEquals(await badAuthResp.json(), { error: 'EAUTH' });

		// Protected titles rejected with 400 EPROTO
		for (const protectedTitle of ['$:/core', '$:/plugins/mblackman/tiddlypwa', '$:/library/sjcl.js']) {
			const res = await apiDev({
				op: 'uploadplugins',
				token,
				authcode: 'test',
				plugins: [{
					title: protectedTitle,
					type: 'application/json',
					'plugin-type': 'plugin',
					text: '{"tiddlers":{}}',
				}],
			});
			assertEquals(res.status, 400);
			assertEquals(await res.json(), { error: 'EPROTO' });
		}

		// Malformed JSON plugin text rejected with 400 EPROTO
		const badJsonRes = await apiDev({
			op: 'uploadplugins',
			token,
			authcode: 'test',
			plugins: [{
				title: '$:/plugins/example/bad',
				type: 'application/json',
				'plugin-type': 'plugin',
				text: 'not json',
			}],
		});
		assertEquals(badJsonRes.status, 400);
		assertEquals(await badJsonRes.json(), { error: 'EPROTO' });

		// Ordinary non-plugin tiddler rejected with 400 EPROTO
		const noteRes = await apiDev({
			op: 'uploadplugins',
			token,
			authcode: 'test',
			plugins: [{ title: 'SecretNote', text: 'do not store plaintext notes here' }],
		});
		assertEquals(noteRes.status, 400);
		assertEquals(await noteRes.json(), { error: 'EPROTO' });

		// Server JS watcher module rejected with 400 EPROTO
		const watcherRes = await apiDev({
			op: 'uploadplugins',
			token,
			authcode: 'test',
			plugins: [{
				title: '$:/watchers/my-watcher.js',
				type: 'application/javascript',
				'module-type': 'pwa-watcher',
				text: 'export default () => {};',
			}],
		});
		assertEquals(watcherRes.status, 400);
		assertEquals(await watcherRes.json(), { error: 'EPROTO' });

		app.shutdown();
	} finally {
		await Deno.remove(def.dir, { recursive: true }).catch(() => {});
	}
});

Deno.test('In-place SQLite migration from user_version = 7 to user_version = 8 creates wiki_plugins', async () => {
	const tmpDir = await Deno.makeTempDir({ prefix: 'tiddlypwa-mig-v7-v8-' });
	const dbPath = `${tmpDir}/sync.sqlite`;
	const initDs = new SQLiteDatastore(dbPath);
	initDs.createWiki('v7-wiki-token-123456789012345', 'v7 wiki');
	initDs.checkpointAndClose();

	// Roll back to exact v7 state (no wiki_plugins table, user_version = 7)
	const raw = new DatabaseSync(dbPath);
	try {
		raw.exec(`
			DROP TABLE wiki_plugins;
			PRAGMA user_version = 7;
		`);
	} finally {
		raw.close();
	}

	const ds = new SQLiteDatastore(dbPath);
	try {
		assertEquals(ds.query<[number]>('PRAGMA user_version')[0][0], 8);
		const tables = ds.query<[string]>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wiki_plugins'`,
		).map((r) => r[0]);
		assertEquals(tables, ['wiki_plugins']);

		const bytes = new Uint8Array([1, 2, 3]);
		const sha1 = new Uint8Array(20).fill(9);
		ds.setWikiPlugins({
			token: 'v7-wiki-token-123456789012345',
			plugins_br: bytes,
			plugins_sha1: sha1,
			count: 1,
			rawsize: 12,
			updated_at: Date.now(),
		});
		const row = ds.getWikiPlugins('v7-wiki-token-123456789012345');
		assertEquals(row?.count, 1);
		assertEquals(row?.plugins_br, bytes);
	} finally {
		ds.checkpointAndClose();
		await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
	}
});
