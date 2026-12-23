import { assertEquals, assertMatch } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { DatabaseSync } from 'node:sqlite';
import { TiddlyPWASyncApp } from './app.ts';
import { runBackup, runCliOps, runVerify } from './cli_ops.ts';
import { SQLiteDatastore } from './sqlite.ts';

const sql = String.raw;

interface SeedFixture {
	tokenA: string;
	halfTokenA: string;
	authcodeA: string;
	saltA: string;
	watcherPubkeyA: string;
	tokenB: string;
	tiddlerNormal: {
		thash: Uint8Array;
		iv: Uint8Array;
		ct: Uint8Array;
		mtimeMs: number;
	};
	tiddlerWithBlob: {
		thash: Uint8Array;
		iv: Uint8Array;
		ct: Uint8Array;
		sbiv: Uint8Array;
		sbct: Uint8Array;
		mtimeMs: number;
	};
	tiddlerTombstone: {
		thash: Uint8Array;
		mtimeMs: number;
	};
	tiddlerWikiB: {
		thash: Uint8Array;
		iv: Uint8Array;
		ct: Uint8Array;
		mtimeMs: number;
	};
	appFile: {
		etag: Uint8Array;
		name: string;
		ctype: string;
		rawsize: number;
		body: Uint8Array;
	};
	serverTombstoneHorizon: number;
	wikiATombstoneHorizon: number;
	wikiALastMtime: number;
}

function makeBytes(seed: number, length: number): Uint8Array {
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		out[i] = (seed + i * 31) & 0xff;
	}
	return out;
}

/**
 * Creates a SQLite database matching the exact v0.4.1 schema (PRAGMA user_version = 5)
 * from `git show v0.4.1:server/sqlite.ts` without any v0.5.0 columns or tables,
 * and seeds it with realistic v1 encrypted tiddlers, separate-body blobs, tombstones,
 * app files, and ancillary v0.4.1 rows.
 */
function createV041FixtureDb(dbPath: string): SeedFixture {
	const db = new DatabaseSync(dbPath);
	try {
		db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 67108864;');
		db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');

		// Exact v0.4.1 schema at user_version = 5 (no key_envelope or key_envelope_version on wikis).
		db.exec(sql`
			BEGIN TRANSACTION;

			CREATE TABLE wikis (
				token TEXT PRIMARY KEY NOT NULL,
				authcode TEXT,
				salt TEXT,
				note TEXT,
				watcher_pubkey TEXT,
				tombstone_horizon INTEGER NOT NULL DEFAULT 0,
				last_mtime INTEGER NOT NULL DEFAULT 0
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
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				FOREIGN KEY(etag) REFERENCES files(etag),
				PRIMARY KEY (token, name)
			) STRICT;

			CREATE TRIGGER files_cleanup AFTER DELETE ON wikifiles BEGIN
				DELETE FROM files WHERE etag = OLD.etag AND (SELECT COUNT(*) FROM wikifiles WHERE etag = OLD.etag) = 0;
			END;

			CREATE TABLE tiddlers (
				token TEXT NOT NULL,
				thash BLOB NOT NULL,
				iv BLOB,
				ct BLOB,
				sbiv BLOB,
				sbct BLOB,
				mtime INTEGER NOT NULL,
				deleted INTEGER NOT NULL DEFAULT 0,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				PRIMARY KEY (token, thash)
			) STRICT;

			CREATE INDEX idx_tiddlers_token_mtime ON tiddlers (token, mtime);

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
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				PRIMARY KEY (token, endpoint)
			) STRICT;

			CREATE TABLE watcher_modules (
				token TEXT NOT NULL,
				watcher_id TEXT NOT NULL,
				code_hash TEXT NOT NULL,
				code_source TEXT NOT NULL,
				allowed_hosts TEXT NOT NULL,
				schedule_cron TEXT NOT NULL,
				timezone TEXT NOT NULL DEFAULT 'UTC',
				watched_items TEXT NOT NULL,
				signature TEXT NOT NULL,
				state_json TEXT NOT NULL DEFAULT '{}',
				last_run_at INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				PRIMARY KEY (token, watcher_id)
			) STRICT;

			CREATE TABLE pending_watcher_patches (
				patch_id TEXT NOT NULL,
				token TEXT NOT NULL,
				watcher_id TEXT NOT NULL,
				patch_json TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				PRIMARY KEY (token, patch_id)
			) STRICT;

			CREATE TABLE scheduled_notifications (
				token TEXT NOT NULL,
				schedule_id TEXT NOT NULL,
				trigger_at INTEGER NOT NULL,
				payload_json TEXT NOT NULL,
				target_endpoint TEXT,
				created_at INTEGER NOT NULL,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				PRIMARY KEY (token, schedule_id)
			) STRICT;

			CREATE INDEX idx_scheduled_notif_trigger ON scheduled_notifications (trigger_at);

			PRAGMA user_version = 5;
			COMMIT;
		`);

		const fixture: SeedFixture = {
			tokenA: 'v041AlphaToken1234567890abcdefGHIJKLmnopQR',
			halfTokenA: 'v041AlphaToken1234567',
			authcodeA: 'v041-authcode-alpha-0123456789abcdef',
			saltA: 'v041-salt-alpha-base64url',
			watcherPubkeyA: 'v041-ed25519-pubkey-alpha',
			tokenB: 'v041BetaToken0987654321zyxwvuTSRQPOmlkjIH',
			tiddlerNormal: {
				thash: makeBytes(11, 32),
				iv: makeBytes(21, 12),
				ct: makeBytes(31, 96),
				mtimeMs: 1_700_000_010_000,
			},
			tiddlerWithBlob: {
				thash: makeBytes(41, 32),
				iv: makeBytes(51, 12),
				ct: makeBytes(61, 80),
				sbiv: makeBytes(71, 12),
				sbct: makeBytes(81, 512),
				mtimeMs: 1_700_000_020_000,
			},
			tiddlerTombstone: {
				thash: makeBytes(91, 32),
				mtimeMs: 1_700_000_030_000,
			},
			tiddlerWikiB: {
				thash: makeBytes(101, 32),
				iv: makeBytes(111, 12),
				ct: makeBytes(121, 64),
				mtimeMs: 1_700_000_015_000,
			},
			appFile: {
				etag: makeBytes(131, 32),
				name: 'app.html',
				ctype: 'text/html; charset=utf-8',
				rawsize: 128,
				body: makeBytes(141, 128),
			},
			serverTombstoneHorizon: 1_700_000_001_000,
			wikiATombstoneHorizon: 1_700_000_002_000,
			wikiALastMtime: 1_700_000_030_000,
		};

		db.exec('BEGIN TRANSACTION;');

		db.prepare(sql`INSERT INTO server_config (key, value) VALUES (?, ?)`).run(
			'tombstone_horizon',
			String(fixture.serverTombstoneHorizon),
		);

		const insertWiki = db.prepare(sql`
			INSERT INTO wikis (token, authcode, salt, note, watcher_pubkey, tombstone_horizon, last_mtime)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`);
		insertWiki.run(
			fixture.tokenA,
			fixture.authcodeA,
			fixture.saltA,
			'Alpha v0.4.1 wiki',
			fixture.watcherPubkeyA,
			fixture.wikiATombstoneHorizon,
			fixture.wikiALastMtime,
		);
		insertWiki.run(
			fixture.tokenB,
			null,
			null,
			'Beta v0.4.1 wiki',
			null,
			0,
			fixture.tiddlerWikiB.mtimeMs,
		);

		const insertTiddler = db.prepare(sql`
			INSERT INTO tiddlers (token, thash, iv, ct, sbiv, sbct, mtime, deleted)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`);
		// v1 encrypted tiddler (inline body)
		insertTiddler.run(
			fixture.tokenA,
			fixture.tiddlerNormal.thash,
			fixture.tiddlerNormal.iv,
			fixture.tiddlerNormal.ct,
			null,
			null,
			fixture.tiddlerNormal.mtimeMs,
			0,
		);
		// v1 encrypted tiddler with separate body blob (sbiv + sbct)
		insertTiddler.run(
			fixture.tokenA,
			fixture.tiddlerWithBlob.thash,
			fixture.tiddlerWithBlob.iv,
			fixture.tiddlerWithBlob.ct,
			fixture.tiddlerWithBlob.sbiv,
			fixture.tiddlerWithBlob.sbct,
			fixture.tiddlerWithBlob.mtimeMs,
			0,
		);
		// Tombstone
		insertTiddler.run(
			fixture.tokenA,
			fixture.tiddlerTombstone.thash,
			null,
			null,
			null,
			null,
			fixture.tiddlerTombstone.mtimeMs,
			1,
		);
		// Second wiki tiddler
		insertTiddler.run(
			fixture.tokenB,
			fixture.tiddlerWikiB.thash,
			fixture.tiddlerWikiB.iv,
			fixture.tiddlerWikiB.ct,
			null,
			null,
			fixture.tiddlerWikiB.mtimeMs,
			0,
		);

		// App file blob
		db.prepare(sql`INSERT INTO files (etag, rawsize, ctype, body) VALUES (?, ?, ?, ?)`).run(
			fixture.appFile.etag,
			fixture.appFile.rawsize,
			fixture.appFile.ctype,
			fixture.appFile.body,
		);
		db.prepare(sql`INSERT INTO wikifiles (token, etag, name) VALUES (?, ?, ?)`).run(
			fixture.tokenA,
			fixture.appFile.etag,
			fixture.appFile.name,
		);

		// Ancillary v0.4.1 tables
		db.prepare(sql`
			INSERT INTO push_subscriptions (token, endpoint, p256dh, auth, ua_hint, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(
			fixture.tokenA,
			'https://push.example.test/sub/v041',
			'p256dh-v041-key',
			'auth-v041-secret',
			'Firefox/128',
			1_700_000_005_000,
		);

		db.prepare(sql`
			INSERT INTO watcher_modules (
				token, watcher_id, code_hash, code_source, allowed_hosts,
				schedule_cron, timezone, watched_items, signature, state_json, last_run_at, last_error
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			fixture.tokenA,
			'watcher-v041',
			'sha256-v041-codehash',
			'export default () => ({});',
			'["api.example.test"]',
			'0 * * * *',
			'UTC',
			'["item-1"]',
			'sig-v041',
			'{"cursor":42}',
			1_700_000_006_000,
			null,
		);

		db.prepare(sql`
			INSERT INTO pending_watcher_patches (patch_id, token, watcher_id, patch_json, created_at)
			VALUES (?, ?, ?, ?, ?)
		`).run(
			'patch-v041-1',
			fixture.tokenA,
			'watcher-v041',
			'{"op":"set","title":"Note","text":"from v0.4.1"}',
			1_700_000_007_000,
		);

		db.prepare(sql`
			INSERT INTO scheduled_notifications (token, schedule_id, trigger_at, payload_json, target_endpoint, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(
			fixture.tokenA,
			'sched-v041-1',
			1_800_000_000_000,
			'{"title":"Reminder"}',
			'https://push.example.test/sub/v041',
			1_700_000_008_000,
		);

		db.exec('COMMIT;');
		db.exec('PRAGMA wal_checkpoint(TRUNCATE);');

		return fixture;
	} finally {
		db.close();
	}
}

Deno.test('migration v0.4.1 -> v0.5.0: in-place schema upgrade preserves all v1 tiddlers, blobs, tombstones, and ancillary data', () => {
	const dir = Deno.makeTempDirSync({ prefix: 'tiddlypwa-mig-v04-v05-' });
	const dbPath = `${dir}/wiki.db`;
	let migratedDb: SQLiteDatastore | null = null;
	let reopenedDb: SQLiteDatastore | null = null;

	try {
		const fx = createV041FixtureDb(dbPath);

		// Confirm pre-migration state matches exact v0.4.1 schema (user_version 5, no v0.5.0 columns).
		const rawBefore = new DatabaseSync(dbPath);
		try {
			const verBefore = (rawBefore.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
			assertEquals(verBefore, 5);

			const colsBefore = (rawBefore.prepare('PRAGMA table_info(wikis)').all() as Array<{ name: string }>).map((c) =>
				c.name
			);
			assertEquals(colsBefore, [
				'token',
				'authcode',
				'salt',
				'note',
				'watcher_pubkey',
				'tombstone_horizon',
				'last_mtime',
			]);
			assertEquals(colsBefore.includes('key_envelope'), false);
			assertEquals(colsBefore.includes('key_envelope_version'), false);
		} finally {
			rawBefore.close();
		}

		// Open with current v0.5.0 SQLiteDatastore to trigger in-place migration.
		migratedDb = new SQLiteDatastore(dbPath);

		// Schema upgraded cleanly to user_version = 10 with v0.5.0+ and Sync v2 columns added.
		const verAfter = migratedDb.query<[number]>('PRAGMA user_version')[0][0];
		assertEquals(verAfter, 10);
		const colsAfter = migratedDb.query<[number, string]>('PRAGMA table_info(wikis)').map((r) => r[1]);
		assertEquals(colsAfter.includes('key_envelope'), true);
		assertEquals(colsAfter.includes('key_envelope_version'), true);
		assertEquals(colsAfter.includes('next_seq'), true);
		assertEquals(colsAfter.includes('min_retained_seq'), true);

		// Existing wiki metadata preserved and new key_envelope columns defaulted cleanly.
		const wikiA = migratedDb.getWiki(fx.tokenA);
		assertEquals(wikiA?.token, fx.tokenA);
		assertEquals(wikiA?.authcode, fx.authcodeA);
		assertEquals(wikiA?.salt, fx.saltA);
		assertEquals(wikiA?.note, 'Alpha v0.4.1 wiki');
		assertEquals(wikiA?.watcher_pubkey, fx.watcherPubkeyA);
		assertEquals(wikiA?.tombstone_horizon, fx.wikiATombstoneHorizon);
		assertEquals(wikiA?.last_mtime, fx.wikiALastMtime);
		assertEquals(wikiA?.key_envelope, null);
		assertEquals(wikiA?.key_envelope_version, 0);

		const wikiAByPrefix = migratedDb.getWikiByPrefix(fx.halfTokenA);
		assertEquals(wikiAByPrefix?.token, fx.tokenA);

		const wikiB = migratedDb.getWiki(fx.tokenB);
		assertEquals(wikiB?.token, fx.tokenB);
		assertEquals(wikiB?.authcode, null);
		assertEquals(wikiB?.salt, null);
		assertEquals(wikiB?.key_envelope, null);
		assertEquals(wikiB?.key_envelope_version, 0);
		assertEquals(migratedDb.listWikis().length, 2);

		// Existing v1 encrypted tiddler, separate-body blob, and tombstone are intact byte-for-byte.
		const normal = migratedDb.getTiddler(fx.tokenA, fx.tiddlerNormal.thash);
		assertEquals(normal?.thash, fx.tiddlerNormal.thash);
		assertEquals(normal?.iv, fx.tiddlerNormal.iv);
		assertEquals(normal?.ct, fx.tiddlerNormal.ct);
		assertEquals(normal?.sbiv, null);
		assertEquals(normal?.sbct, null);
		assertEquals(normal?.mtime.getTime(), fx.tiddlerNormal.mtimeMs);
		assertEquals(normal?.deleted, false);

		const withBlob = migratedDb.getTiddler(fx.tokenA, fx.tiddlerWithBlob.thash);
		assertEquals(withBlob?.thash, fx.tiddlerWithBlob.thash);
		assertEquals(withBlob?.iv, fx.tiddlerWithBlob.iv);
		assertEquals(withBlob?.ct, fx.tiddlerWithBlob.ct);
		assertEquals(withBlob?.sbiv, fx.tiddlerWithBlob.sbiv);
		assertEquals(withBlob?.sbct, fx.tiddlerWithBlob.sbct);
		assertEquals(withBlob?.mtime.getTime(), fx.tiddlerWithBlob.mtimeMs);
		assertEquals(withBlob?.deleted, false);

		const tombstone = migratedDb.getTiddler(fx.tokenA, fx.tiddlerTombstone.thash);
		assertEquals(tombstone?.thash, fx.tiddlerTombstone.thash);
		assertEquals(tombstone?.iv, null);
		assertEquals(tombstone?.ct, null);
		assertEquals(tombstone?.sbiv, null);
		assertEquals(tombstone?.sbct, null);
		assertEquals(tombstone?.mtime.getTime(), fx.tiddlerTombstone.mtimeMs);
		assertEquals(tombstone?.deleted, true);

		const wikiBTiddler = migratedDb.getTiddler(fx.tokenB, fx.tiddlerWikiB.thash);
		assertEquals(wikiBTiddler?.ct, fx.tiddlerWikiB.ct);
		assertEquals(wikiBTiddler?.deleted, false);

		// Storage change-feed APIs return all rows in monotonic server_seq order.
		const sinceRows = migratedDb.tiddlersChangedSinceSeq(fx.tokenA, 0, Number.MAX_SAFE_INTEGER, 10);
		assertEquals(sinceRows.length, 3);
		assertEquals(sinceRows.map((r) => r.mtime.getTime()), [
			fx.tiddlerNormal.mtimeMs,
			fx.tiddlerWithBlob.mtimeMs,
			fx.tiddlerTombstone.mtimeMs,
		]);
		assertEquals(migratedDb.maxMtime(fx.tokenA), fx.tiddlerTombstone.mtimeMs);

		// Retired files/wikifiles/wiki_plugins tables dropped during v10 migration.
		const droppedTables = migratedDb.query<[string]>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('files', 'wikifiles', 'wiki_plugins')`,
		);
		assertEquals(droppedTables.length, 0);
		// Monotonic server_seq backfilled in (mtime, thash) order.
		assertEquals(migratedDb.getWikiSeqState(fx.tokenA).nextSeq, 3);
		assertEquals(normal?.serverSeq, 1);
		assertEquals(withBlob?.serverSeq, 2);
		assertEquals(tombstone?.serverSeq, 3);

		// Server config and ancillary tables preserved.
		assertEquals(migratedDb.getTombstoneHorizon(), fx.serverTombstoneHorizon);
		assertEquals(migratedDb.getWiki(fx.tokenA)?.tombstone_horizon, fx.wikiATombstoneHorizon);
		assertEquals(migratedDb.listPushSubscriptions(fx.tokenA).length, 1);
		assertEquals(migratedDb.getWatcherModule(fx.tokenA, 'watcher-v041')?.state_json, '{"cursor":42}');
		assertEquals(migratedDb.listPendingPatches(fx.tokenA).length, 1);
		assertEquals(migratedDb.listScheduledNotifications(fx.tokenA).length, 1);

		// New v0.5.0 key envelope API works on migrated wiki starting from version 0.
		const envUpdate = migratedDb.updateWikiKeyEnvelope(
			fx.tokenA,
			JSON.stringify({ v: 1, slots: [] }),
			0,
		);
		assertEquals(envUpdate, { ok: true, version: 1 });
		assertEquals(migratedDb.getWiki(fx.tokenA)?.key_envelope_version, 1);

		// Re-opening migrated DB is idempotent.
		migratedDb.checkpointAndClose();
		migratedDb = null;
		reopenedDb = new SQLiteDatastore(dbPath);
		assertEquals(reopenedDb.query<[number]>('PRAGMA user_version')[0][0], 10);
		assertEquals(reopenedDb.getTiddler(fx.tokenA, fx.tiddlerWithBlob.thash)?.sbct, fx.tiddlerWithBlob.sbct);
		assertEquals(reopenedDb.getWiki(fx.tokenA)?.key_envelope_version, 1);
	} finally {
		migratedDb?.checkpointAndClose();
		reopenedDb?.checkpointAndClose();
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('migration v0.4.1 -> v0.5.0: migrated v1 tiddlers, blobs, and tombstones sync cleanly via TiddlyPWASyncApp', async () => {
	const dir = Deno.makeTempDirSync({ prefix: 'tiddlypwa-mig-sync-' });
	const dbPath = `${dir}/wiki.db`;
	let db: SQLiteDatastore | null = null;

	try {
		const fx = createV041FixtureDb(dbPath);
		db = new SQLiteDatastore(dbPath);
		const app = new TiddlyPWASyncApp(
			db,
			'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
			'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
			'',
		);

		// 1. Bootstrap endpoint recognizes existing v0.4.1 wiki with preserved salt and null keyEnvelope.
		const bootstrapResp = await app.handle(new Request(`http://example.com/${fx.halfTokenA}/bootstrap.json`));
		assertEquals(bootstrapResp.status, 200);
		const bootstrapJson = await bootstrapResp.json() as {
			state: string;
			salt: string;
			keyEnvelope: unknown;
			keyEnvelopeVersion: number;
		};
		assertEquals(bootstrapJson.state, 'existing');
		assertEquals(bootstrapJson.salt, fx.saltA);
		assertEquals(bootstrapJson.keyEnvelope, null);
		assertEquals(bootstrapJson.keyEnvelopeVersion, 0);

		// Register device for migrated wiki before syncing
		const devId = 'dev_migrated_v041';
		const devSecret = 'secret-migrated-v041-abcdef';
		const regResp = await app.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'device_register',
					token: fx.tokenA,
					authcode: fx.authcodeA,
					deviceId: devId,
					deviceSecret: devSecret,
				}),
			}),
		);
		assertEquals(regResp.status, 200);

		// 2. Full sync_pull from sinceSeq: 0 returns all existing v1 tiddlers, separate-body blobs, and tombstones.
		const syncReadResp = await app.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'sync_pull',
					token: fx.tokenA,
					authcode: fx.authcodeA,
					deviceId: devId,
					deviceSecret: devSecret,
					sinceSeq: 0,
					includeBlobs: true,
				}),
			}),
		);
		assertEquals(syncReadResp.status, 200);
		const syncRead = await syncReadResp.json() as {
			headSeq: number;
			nextSeq: number;
			hasMore: boolean;
			changes: Array<{
				thash: string;
				iv: string | null;
				ct: string | null;
				sbiv: string | null;
				sbct: string | null;
				hasBlob: boolean;
				blobSize: number;
				mtime: string;
				deleted: boolean;
				serverSeq: number;
			}>;
			pendingPatches?: Array<{ patchId: string }>;
		};

		assertEquals(syncRead.changes.length, 3);
		assertEquals(syncRead.headSeq, 3);
		assertEquals(syncRead.nextSeq, 3);
		assertEquals(syncRead.hasMore, false);

		const normalChange = syncRead.changes.find((c) => c.thash === encodeBase64(fx.tiddlerNormal.thash));
		assertEquals(normalChange, {
			thash: encodeBase64(fx.tiddlerNormal.thash),
			iv: encodeBase64(fx.tiddlerNormal.iv),
			ct: encodeBase64(fx.tiddlerNormal.ct),
			sbiv: null,
			sbct: null,
			hasBlob: false,
			blobSize: 0,
			mtime: new Date(fx.tiddlerNormal.mtimeMs).toISOString(),
			deleted: false,
			serverSeq: 1,
		});

		const blobChange = syncRead.changes.find((c) => c.thash === encodeBase64(fx.tiddlerWithBlob.thash));
		assertEquals(blobChange, {
			thash: encodeBase64(fx.tiddlerWithBlob.thash),
			iv: encodeBase64(fx.tiddlerWithBlob.iv),
			ct: encodeBase64(fx.tiddlerWithBlob.ct),
			sbiv: encodeBase64(fx.tiddlerWithBlob.sbiv),
			sbct: encodeBase64(fx.tiddlerWithBlob.sbct),
			hasBlob: true,
			blobSize: fx.tiddlerWithBlob.sbct.byteLength,
			mtime: new Date(fx.tiddlerWithBlob.mtimeMs).toISOString(),
			deleted: false,
			serverSeq: 2,
		});

		const tombstoneChange = syncRead.changes.find((c) => c.thash === encodeBase64(fx.tiddlerTombstone.thash));
		assertEquals(tombstoneChange, {
			thash: encodeBase64(fx.tiddlerTombstone.thash),
			iv: null,
			ct: null,
			sbiv: null,
			sbct: null,
			hasBlob: false,
			blobSize: 0,
			mtime: new Date(fx.tiddlerTombstone.mtimeMs).toISOString(),
			deleted: true,
			serverSeq: 3,
		});

		assertEquals(syncRead.pendingPatches?.length, 1);
		assertEquals(syncRead.pendingPatches?.[0].patchId, 'patch-v041-1');

		// 3. Writing a new tiddler via sync_push on the migrated DB succeeds and is readable back via sync_pull.
		const newThash = encodeBase64(makeBytes(201, 32));
		const newIv = encodeBase64(makeBytes(211, 12));
		const newCt = encodeBase64(makeBytes(221, 48));
		const syncWriteResp = await app.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'sync_push',
					token: fx.tokenA,
					authcode: fx.authcodeA,
					deviceId: devId,
					deviceSecret: devSecret,
					changes: [
						{ thash: newThash, iv: newIv, ct: newCt, baseSeq: null },
					],
				}),
			}),
		);
		assertEquals(syncWriteResp.status, 200);
		const syncWrite = await syncWriteResp.json() as {
			committed: Array<{ thash: string; mtime: string; serverSeq: number }>;
			conflicts: unknown[];
			headSeq: number;
		};
		assertEquals(syncWrite.committed.length, 1);
		assertEquals(syncWrite.committed[0].thash, newThash);
		assertEquals(syncWrite.committed[0].serverSeq, 4);
		assertEquals(syncWrite.headSeq, 4);
		assertEquals(syncWrite.conflicts.length, 0);

		const syncDeltaResp = await app.handle(
			new Request('http://example.com/tid.dly', {
				method: 'POST',
				body: JSON.stringify({
					tiddlypwa: 1,
					op: 'sync_pull',
					token: fx.tokenA,
					authcode: fx.authcodeA,
					deviceId: devId,
					deviceSecret: devSecret,
					sinceSeq: 3,
				}),
			}),
		);
		const syncDelta = await syncDeltaResp.json() as {
			changes: Array<{ thash: string; iv: string; ct: string; serverSeq: number }>;
		};
		assertEquals(syncDelta.changes.length, 1);
		assertEquals(syncDelta.changes[0].thash, newThash);
		assertEquals(syncDelta.changes[0].iv, newIv);
		assertEquals(syncDelta.changes[0].ct, newCt);
		assertEquals(syncDelta.changes[0].serverSeq, 4);
	} finally {
		db?.checkpointAndClose();
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('migration v0.4.1 -> v0.5.0: verify and backup CLI ops succeed on migrated DB and produce valid backups', async () => {
	const dir = Deno.makeTempDirSync({ prefix: 'tiddlypwa-mig-ops-' });
	const dbPath = `${dir}/wiki.db`;
	const backupPath = `${dir}/backup.db`;
	const cliBackupPath = `${dir}/cli-backup.db`;
	let migratedDb: SQLiteDatastore | null = null;
	let backupDb: SQLiteDatastore | null = null;

	try {
		const fx = createV041FixtureDb(dbPath);
		migratedDb = new SQLiteDatastore(dbPath);

		// 1. Direct verify on live migrated DB in WAL mode.
		const verifyLive = runVerify(dbPath);
		assertEquals(verifyLive.ok, true);
		assertEquals(verifyLive.schemaVersion, 10);
		assertEquals(verifyLive.integrityCheck, ['ok']);
		assertEquals(verifyLive.foreignKeyViolations.length, 0);
		assertEquals(verifyLive.wikis.length, 2);

		const alphaLive = verifyLive.wikis.find((w) => w.tokenPrefix.startsWith('v041AlphaTok'));
		assertEquals(alphaLive?.activeTiddlers, 2);
		assertEquals(alphaLive?.tombstones, 1);
		assertEquals(alphaLive?.separateBodyBlobs, 1);

		const betaLive = verifyLive.wikis.find((w) => w.tokenPrefix.startsWith('v041BetaToke'));
		assertEquals(betaLive?.activeTiddlers, 1);
		assertEquals(betaLive?.tombstones, 0);
		assertEquals(betaLive?.separateBodyBlobs, 0);

		// 2. Direct online backup and verification of the resulting snapshot.
		const backupRes = await runBackup({ dbPath, outPath: backupPath });
		assertEquals(backupRes.outPath, backupPath);
		assertEquals(backupRes.sizeBytes > 0, true);
		assertMatch(backupRes.sha256, /^[0-9a-f]{64}$/);

		const verifyBackup = runVerify(backupPath);
		assertEquals(verifyBackup.ok, true);
		assertEquals(verifyBackup.schemaVersion, 10);
		assertEquals(verifyBackup.integrityCheck, ['ok']);
		assertEquals(verifyBackup.foreignKeyViolations.length, 0);
		assertEquals(verifyBackup.wikis, verifyLive.wikis);

		// 3. CLI entrypoint ops (verify + backup) exit cleanly with status 0.
		const verifyExit = await runCliOps(['verify', '--db', dbPath, '--json']);
		assertEquals(verifyExit, 0);
		const backupExit = await runCliOps(['backup', '--db', dbPath, '--out', cliBackupPath, '--json']);
		assertEquals(backupExit, 0);
		const verifyCliBackup = runVerify(cliBackupPath);
		assertEquals(verifyCliBackup.ok, true);
		assertEquals(verifyCliBackup.schemaVersion, 10);
		assertEquals(verifyCliBackup.wikis, verifyLive.wikis);

		// 4. Open backup snapshot with SQLiteDatastore and confirm exact data fidelity.
		backupDb = new SQLiteDatastore(backupPath);
		assertEquals(backupDb.getTiddler(fx.tokenA, fx.tiddlerNormal.thash)?.ct, fx.tiddlerNormal.ct);
		assertEquals(backupDb.getTiddler(fx.tokenA, fx.tiddlerWithBlob.thash)?.sbct, fx.tiddlerWithBlob.sbct);
		assertEquals(backupDb.getTiddler(fx.tokenA, fx.tiddlerTombstone.thash)?.deleted, true);
	} finally {
		backupDb?.checkpointAndClose();
		migratedDb?.checkpointAndClose();
		Deno.removeSync(dir, { recursive: true });
	}
});
