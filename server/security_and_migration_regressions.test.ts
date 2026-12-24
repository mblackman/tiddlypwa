import { assertEquals, assertExists } from '@std/assert';
import { DatabaseSync } from 'node:sqlite';
import { brotliCompressSync } from 'node:zlib';
import { encodeBase64Url } from '@std/encoding/base64url';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { renderShareViewerPage } from './pages.ts';
import { resetPairingRateLimiterForTest } from './routes/pairing.ts';
import { createTestDeviceIdentity, postSignedRpc, registerTestDevice } from './test_device_helper.ts';

function makeApp(opts?: { trustProxy?: boolean }) {
	const db = new SQLiteDatastore();
	const app = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		'',
		'mailto:noreply@example.com',
		opts,
	);
	return { db, app };
}

async function createEcdhPubB64Url(): Promise<string> {
	const kp = await crypto.subtle.generateKey(
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		['deriveBits'],
	);
	const spki = await crypto.subtle.exportKey('spki', kp.publicKey);
	return encodeBase64Url(new Uint8Array(spki));
}

Deno.test('Bug #1: vault_admin_key is persisted and read back, blocking attacker-supplied key step-up bypass', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'bug1-stepup-wiki-token-12345678901234567890';
		const authcode = 'bug1-authcode-secret';
		db.createWiki(token, 'StepUpTest');

		const legitimateDev = await registerTestDevice(app, token, authcode);

		// Verify DB returns vault_admin_key via getWiki and getWikiByPrefix
		const wikiByToken = db.getWiki(token);
		assertEquals(wikiByToken?.vault_admin_key, legitimateDev.vaultAdminKey);
		const wikiByPrefix = db.getWikiByPrefix(token.slice(0, Math.floor(token.length / 2)));
		assertEquals(wikiByPrefix?.vault_admin_key, legitimateDev.vaultAdminKey);

		// Register a second device (compromised) with a DIFFERENT vaultAdminKey
		const attackerKey = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const attackerDev = await createTestDeviceIdentity('attacker-dev-12345678', attackerKey);
		const ticketResp = await postSignedRpc(app, legitimateDev, {
			op: 'create_pairing_ticket',
			token,
			authcode,
		});
		assertEquals(ticketResp.status, 200);
		const { ticket } = await ticketResp.json();
		await registerTestDevice(app, token, authcode, attackerDev, { pairingTicket: ticket });

		// Attacker tries a step-up-gated operation (device_revoke with wipeRequested: true) supplying their own attackerKey
		// and signing X-TiddlyPWA-Vault-Admin-Proof with attackerKey.
		const bypassResp = await postSignedRpc(
			app,
			attackerDev,
			{
				op: 'device_revoke',
				token,
				authcode,
				targetDeviceId: legitimateDev.deviceId,
				wipeRequested: true,
				vaultAdminKey: attackerKey,
			},
			{ includeStepUp: true },
		);
		assertEquals(bypassResp.status, 403);
		const bypassJson = await bypassResp.json();
		assertEquals(bypassJson.error, 'ESTEPUPREQUIRED');

		// Legitimate device with the bound vaultAdminKey succeeds
		const legitResp = await postSignedRpc(
			app,
			legitimateDev,
			{
				op: 'device_revoke',
				token,
				authcode,
				targetDeviceId: attackerDev.deviceId,
				wipeRequested: true,
			},
			{ includeStepUp: true },
		);
		assertEquals(legitResp.status, 200);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Bug #4: pairing IP rate limiter ignores spoofed X-Forwarded-For when trustProxy is false', async () => {
	resetPairingRateLimiterForTest();
	const { db, app } = makeApp({ trustProxy: false });
	try {
		const token = 'bug4-pairing-rate-limit-token-123456789012345';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		db.createWiki(token, 'RateLimitTest');
		const devB = await createTestDeviceIdentity('pairing-dev-b-12345678');
		const ephPubB = await createEcdhPubB64Url();
		const remoteInfo = {
			remoteAddr: { transport: 'tcp', hostname: '198.51.100.42', port: 44321 },
		} as Deno.ServeHandlerInfo;

		let got429 = false;
		for (let i = 0; i < 30; i++) {
			// Spoof a fresh X-Forwarded-For and X-Real-IP on every request
			const req = new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-Forwarded-For': `203.0.113.${i + 1}`,
					'X-Real-IP': `203.0.113.${i + 1}`,
				},
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'pairing_claim',
					halftoken,
					shortCode: 'AAAA-BBBB',
					deviceIdB: devB.deviceId,
					devicePubB: devB.publicKey,
					ephPubB,
				}),
			});
			const resp = await app.handle(req, remoteInfo);
			if (resp.status === 429) {
				got429 = true;
				const json = await resp.json();
				assertEquals(json.error, 'ERATELIMIT');
				break;
			}
		}
		assertEquals(got429, true);
	} finally {
		resetPairingRateLimiterForTest();
		app.shutdown();
		db.close();
	}
});

Deno.test('Bug #5: v8->v12 migration preserves wiki_plugins and authenticated get_legacy_plugins/clear_legacy_plugins work', async () => {
	const dir = Deno.makeTempDirSync();
	const dbPath = `${dir}/legacy-v8.sqlite`;
	try {
		const token = 'bug5-legacy-plugins-wiki-12345678901234567890';
		const authcode = 'bug5-authcode';
		const samplePlugins = [
			{ title: '$:/plugins/example/alpha', text: '{"tiddlers":{}}', type: 'application/json', 'plugin-type': 'plugin' },
			{ title: '$:/plugins/example/beta', text: '{"tiddlers":{}}', type: 'application/json', 'plugin-type': 'plugin' },
		];
		const rawJsonBytes = new TextEncoder().encode(JSON.stringify(samplePlugins));
		const compressed = new Uint8Array(brotliCompressSync(rawJsonBytes));

		// Build a realistic v8 schema with wiki_plugins populated
		const raw = new DatabaseSync(dbPath);
		raw.exec(`
			CREATE TABLE wikis (
				token TEXT PRIMARY KEY NOT NULL,
				authcode TEXT,
				salt TEXT,
				note TEXT,
				watcher_pubkey TEXT,
				tombstone_horizon INTEGER NOT NULL DEFAULT 0,
				last_mtime INTEGER NOT NULL DEFAULT 0,
				key_envelope TEXT,
				key_envelope_version INTEGER NOT NULL DEFAULT 0,
				require_device_auth INTEGER NOT NULL DEFAULT 1
			) STRICT;
			CREATE TABLE server_config (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;
			CREATE TABLE files (etag BLOB PRIMARY KEY NOT NULL, rawsize INTEGER NOT NULL, ctype TEXT NOT NULL, body BLOB NOT NULL) STRICT;
			CREATE TABLE wikifiles (token TEXT NOT NULL, etag BLOB NOT NULL, name TEXT NOT NULL, PRIMARY KEY (token, name)) STRICT;
			CREATE TABLE wiki_plugins (
				token TEXT PRIMARY KEY NOT NULL,
				plugins_br BLOB NOT NULL,
				plugins_sha1 BLOB NOT NULL,
				count INTEGER NOT NULL,
				rawsize INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
			) STRICT;
			CREATE TABLE tiddlers (
				token TEXT NOT NULL,
				thash BLOB NOT NULL,
				iv BLOB,
				ct BLOB,
				sbiv BLOB,
				sbct BLOB,
				mtime INTEGER NOT NULL,
				deleted INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (token, thash),
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
			) STRICT;
			PRAGMA user_version = 8;
		`);
		raw.prepare(`INSERT INTO wikis (token, authcode, note) VALUES (?, ?, ?)`).run(token, authcode, 'LegacyV8');
		raw.prepare(
			`INSERT INTO wiki_plugins (token, plugins_br, plugins_sha1, count, rawsize, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		).run(
			token,
			compressed,
			new Uint8Array([1, 2, 3, 4]),
			samplePlugins.length,
			rawJsonBytes.byteLength,
			1700000000000,
		);
		raw.close();

		// Open with SQLiteDatastore -> migrates v8 -> v13
		const db = new SQLiteDatastore(dbPath);
		const app = new TiddlyPWASyncApp(
			db,
			'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
			'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
		);
		try {
			assertEquals(db.query<[number]>('PRAGMA user_version')[0][0], 15);

			// Unauthenticated get_legacy_plugins must fail
			const unauthResp = await app.handle(
				new Request('http://localhost/tid.dly', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ tiddlypwa: 1, op: 'get_legacy_plugins', token, authcode }),
				}),
			);
			assertEquals(unauthResp.status, 403);

			// Authenticated device can fetch legacy plugins (migrated wiki with existing authcode requires a pairing ticket)
			const dev = await registerTestDevice(app, token, authcode, undefined, {
				pairingTicket: app.mintPairingTicket(token).ticket,
			});
			const getResp = await postSignedRpc(app, dev, {
				op: 'get_legacy_plugins',
				token,
				authcode,
			});
			assertEquals(getResp.status, 200);
			const getJson = await getResp.json();
			assertEquals(getJson.count, 2);
			assertEquals(getJson.plugins.length, 2);
			assertEquals(getJson.plugins[0].title, '$:/plugins/example/alpha');
			assertEquals(getJson.plugins[1].title, '$:/plugins/example/beta');

			// Authenticated clear_legacy_plugins deletes the row
			const clearResp = await postSignedRpc(app, dev, {
				op: 'clear_legacy_plugins',
				token,
				authcode,
			});
			assertEquals(clearResp.status, 200);
			const clearJson = await clearResp.json();
			assertEquals(clearJson.ok, true);
			assertEquals(clearJson.cleared, true);

			// Subsequent get_legacy_plugins returns empty
			const getAfterResp = await postSignedRpc(app, dev, {
				op: 'get_legacy_plugins',
				token,
				authcode,
			});
			assertEquals(getAfterResp.status, 200);
			const getAfterJson = await getAfterResp.json();
			assertEquals(getAfterJson.count, 0);
			assertEquals(getAfterJson.plugins, []);

			// Second clear returns cleared: false
			const clearAgainResp = await postSignedRpc(app, dev, {
				op: 'clear_legacy_plugins',
				token,
				authcode,
			});
			assertEquals(clearAgainResp.status, 200);
			assertEquals((await clearAgainResp.json()).cleared, false);

			// Retired uploadplugins still returns 400 EPROTO
			const retiredResp = await postSignedRpc(app, dev, {
				op: 'uploadplugins',
				token,
				authcode,
			});
			assertEquals(retiredResp.status, 400);
			assertEquals((await retiredResp.json()).error, 'EPROTO');
		} finally {
			app.shutdown();
			db.checkpointAndClose();
		}
	} finally {
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('Bug #5 edge case: get_legacy_plugins and clear_legacy_plugins work safely when wiki_plugins table does not exist', async () => {
	const { db, app } = makeApp();
	try {
		// Simulate a DB that already migrated through old v10 and dropped wiki_plugins
		db.execute('DROP TABLE IF EXISTS wiki_plugins;');
		const token = 'bug5-no-table-wiki-token-12345678901234567890';
		const authcode = 'bug5-notable-auth';
		db.createWiki(token, 'NoTable');
		const dev = await registerTestDevice(app, token, authcode);

		const getResp = await postSignedRpc(app, dev, { op: 'get_legacy_plugins', token, authcode });
		assertEquals(getResp.status, 200);
		assertEquals(await getResp.json(), { plugins: [], count: 0 });

		const clearResp = await postSignedRpc(app, dev, { op: 'clear_legacy_plugins', token, authcode });
		assertEquals(clearResp.status, 200);
		assertEquals(await clearResp.json(), { ok: true, cleared: false });
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Bug #9: sync_push and sync_pull return numeric epoch ms in x-server-time header', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'bug9-server-time-wiki-12345678901234567890';
		const authcode = 'bug9-authcode';
		db.createWiki(token, 'TimeTest');
		const dev = await registerTestDevice(app, token, authcode);

		const before = Date.now();
		const pushResp = await postSignedRpc(app, dev, {
			op: 'sync_push',
			token,
			authcode,
			changes: [{ thash: 'T3dP', iv: 'QUFBQUFBQUFBQUFB', ct: '1111', baseSeq: null }],
		});
		assertEquals(pushResp.status, 200);
		const pushHeader = pushResp.headers.get('x-server-time');
		assertExists(pushHeader);
		const pushMs = Number(pushHeader);
		assertEquals(Number.isFinite(pushMs), true);
		assertEquals(pushMs >= before - 5000 && pushMs <= Date.now() + 5000, true);

		const pullResp = await postSignedRpc(app, dev, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(pullResp.status, 200);
		const pullHeader = pullResp.headers.get('x-server-time');
		assertExists(pullHeader);
		const pullMs = Number(pullHeader);
		assertEquals(Number.isFinite(pullMs), true);
		assertEquals(pullMs >= before - 5000 && pullMs <= Date.now() + 5000, true);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Bug #12: renderShareViewerPage includes inline data:, favicon link in head', () => {
	const html = renderShareViewerPage({
		shareId: 'abc12345',
		expiresAt: Date.now() + 60_000,
		maxViews: 5,
	});
	const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
	assertExists(headMatch);
	assertEquals(headMatch[1].includes('<link rel="icon" href="data:,">'), true);
});
