import { assertEquals, assertExists } from '@std/assert';
import { DatabaseSync } from 'node:sqlite';
import { SQLiteDatastore } from './sqlite.ts';

function makeBytes(len: number, seed = 1): Uint8Array {
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		out[i] = (seed + i) & 0xff;
	}
	return out;
}

Deno.test('In-place SQLite upgrade from v0.5.0/v0.6.0 (user_version = 6) to v0.7.0 (user_version = 7)', async () => {
	const tmpDir = await Deno.makeTempDir({ prefix: 'tiddlypwa-mig-v6-v7-' });
	const dbPath = `${tmpDir}/sync.sqlite`;
	const token = 'legacy-wiki-token-v6';
	const liveThash = makeBytes(32, 11);
	const liveIv = makeBytes(12, 22);
	const liveCt = makeBytes(96, 33);
	const trashThash = makeBytes(32, 44);
	const trashIv = makeBytes(12, 55);
	const trashCt = makeBytes(128, 66);
	const trashSbiv = makeBytes(12, 77);
	const trashSbct = makeBytes(256, 88);
	const nowMs = Date.now();

	// 1. Seed a genuine v6 SQLite database file (without Wave 4 columns/tables)
	const raw = new DatabaseSync(dbPath);
	try {
		raw.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA foreign_keys = ON;

			CREATE TABLE wikis (
				token TEXT PRIMARY KEY NOT NULL,
				authcode TEXT,
				salt TEXT,
				note TEXT,
				watcher_pubkey TEXT,
				last_mtime INTEGER NOT NULL DEFAULT 0,
				tombstone_horizon INTEGER NOT NULL DEFAULT 0,
				key_envelope TEXT,
				key_envelope_version INTEGER NOT NULL DEFAULT 0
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
				FOREIGN KEY (token) REFERENCES wikis(token) ON DELETE CASCADE
			) STRICT;

			CREATE TABLE files (
				etag BLOB PRIMARY KEY NOT NULL,
				rawsize INTEGER NOT NULL,
				ctype TEXT NOT NULL,
				body BLOB NOT NULL
			) STRICT;

			CREATE TABLE wikifiles (
				token TEXT NOT NULL,
				etag BLOB NOT NULL,
				name TEXT NOT NULL,
				FOREIGN KEY (token) REFERENCES wikis(token) ON DELETE CASCADE,
				FOREIGN KEY (etag) REFERENCES files(etag),
				PRIMARY KEY (token, name)
			) STRICT;

			CREATE TABLE server_config (
				key TEXT PRIMARY KEY NOT NULL,
				value TEXT NOT NULL
			) STRICT;

			CREATE TABLE push_subscriptions (
				token TEXT NOT NULL,
				endpoint TEXT NOT NULL,
				p256dh TEXT NOT NULL,
				auth TEXT NOT NULL,
				ua_hint TEXT,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (token, endpoint),
				FOREIGN KEY (token) REFERENCES wikis(token) ON DELETE CASCADE
			) STRICT;

			CREATE TABLE scheduled_notifications (
				token TEXT NOT NULL,
				schedule_id TEXT NOT NULL,
				trigger_at INTEGER NOT NULL,
				payload_json TEXT NOT NULL,
				target_endpoint TEXT,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (token, schedule_id),
				FOREIGN KEY (token) REFERENCES wikis(token) ON DELETE CASCADE
			) STRICT;

			CREATE TABLE watcher_modules (
				token TEXT NOT NULL,
				watcher_id TEXT NOT NULL,
				code_hash TEXT NOT NULL,
				code_source TEXT NOT NULL,
				allowed_hosts TEXT NOT NULL,
				schedule_cron TEXT NOT NULL,
				timezone TEXT NOT NULL DEFAULT 'UTC',
				watched_items TEXT NOT NULL DEFAULT '[]',
				signature TEXT NOT NULL,
				state_json TEXT NOT NULL DEFAULT '{}',
				last_run_at INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				PRIMARY KEY (token, watcher_id),
				FOREIGN KEY (token) REFERENCES wikis(token) ON DELETE CASCADE
			) STRICT;

			CREATE TABLE pending_watcher_patches (
				patch_id TEXT NOT NULL,
				token TEXT NOT NULL,
				watcher_id TEXT NOT NULL,
				patch_json TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (token, patch_id),
				FOREIGN KEY (token) REFERENCES wikis(token) ON DELETE CASCADE
			) STRICT;

			PRAGMA user_version = 6;
		`);

		raw.prepare(
			`INSERT INTO wikis (token, authcode, salt, last_mtime, tombstone_horizon, key_envelope, key_envelope_version)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(token, 'authcode-v6', 'salt-v6', nowMs, 0, '{"version":2}', 3);

		// Live tiddler
		raw.prepare(
			`INSERT INTO tiddlers (token, thash, iv, ct, sbiv, sbct, mtime, deleted)
			 VALUES (?, ?, ?, ?, NULL, NULL, ?, 0)`,
		).run(token, liveThash, liveIv, liveCt, nowMs - 10_000);

		// Soft-deleted trash tiddler with retained encrypted payload
		raw.prepare(
			`INSERT INTO tiddlers (token, thash, iv, ct, sbiv, sbct, mtime, deleted)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
		).run(token, trashThash, trashIv, trashCt, trashSbiv, trashSbct, nowMs - 5_000);

		// Existing push subscription
		raw.prepare(
			`INSERT INTO push_subscriptions (token, endpoint, p256dh, auth, ua_hint, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		).run(token, 'https://push.example.invalid/sub-v6', 'p256dh-val', 'auth-val', 'Safari/macOS', nowMs - 60_000);
	} finally {
		raw.close();
	}

	// 2. Open with SQLiteDatastore -> triggers in-place v6 -> v9 migration
	const ds = new SQLiteDatastore(dbPath);
	try {
		const ver = ds.query<[number]>('PRAGMA user_version')[0][0];
		assertEquals(ver, 14);

		// Existing wiki preserved with require_device_auth = 1 default
		const wiki = ds.getWiki(token);
		assertExists(wiki);
		assertEquals(wiki.authcode, 'authcode-v6');
		assertEquals(wiki.salt, 'salt-v6');
		assertEquals(wiki.key_envelope_version, 3);
		assertEquals(wiki.require_device_auth, 1);

		// Live tiddler preserved
		const live = ds.getTiddler(token, liveThash);
		assertExists(live);
		assertEquals(live.deleted, false);
		assertEquals(live.iv, liveIv);
		assertEquals(live.ct, liveCt);

		// Soft-deleted trash tiddler payload preserved
		const trash = ds.getTiddler(token, trashThash);
		assertExists(trash);
		assertEquals(trash.deleted, true);
		assertEquals(trash.iv, trashIv);
		assertEquals(trash.ct, trashCt);
		assertEquals(trash.sbiv, trashSbiv);
		assertEquals(trash.sbct, trashSbct);

		// Push subscriptions preserved
		const subs = ds.listPushSubscriptions(token);
		assertEquals(subs.length, 1);
		assertEquals(subs[0].endpoint, 'https://push.example.invalid/sub-v6');

		// New v7 tables exist and work
		const tables = ds.query<[string]>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('wiki_devices', 'shared_tiddlers') ORDER BY name`,
		).map((r) => r[0]);
		assertEquals(tables, ['shared_tiddlers', 'wiki_devices']);

		// Verify device registration & share creation work on upgraded DB
		const devRes = ds.upsertWikiDevice({
			token,
			device_id: 'dev-upgraded-0001',
			public_key: 'pubkey-upgraded-0001',
			enc_meta_iv: makeBytes(12, 9),
			enc_meta_ct: makeBytes(32, 10),
			push_endpoint: null,
			created_at: nowMs,
			last_seen_at: nowMs,
		});
		assertEquals(devRes.ok, true);

		const shareRes = ds.createShare({
			share_id: 'share_upgraded_00001',
			token,
			iv: makeBytes(12, 1),
			ct: makeBytes(64, 2),
			meta_iv: makeBytes(12, 3),
			meta_ct: makeBytes(48, 4),
			created_at: nowMs,
			expires_at: nowMs + 3_600_000,
			max_views: 1,
		});
		assertEquals(shareRes.ok, true);
	} finally {
		ds.close();
		await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
	}
});
