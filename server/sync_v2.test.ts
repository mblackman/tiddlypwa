import { assert, assertEquals } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { DatabaseSync } from 'node:sqlite';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { DEFAULT_INLINE_BLOB_MAX_BYTES } from './routes/sync.ts';
import { postSignedRpc, registerTestDevice } from './test_device_helper.ts';

const ADMIN_SALT = 'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o';
const ADMIN_HASH = 'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ';

function makeApp() {
	const db = new SQLiteDatastore();
	const app = new TiddlyPWASyncApp(db, ADMIN_SALT, ADMIN_HASH);
	return { db, app };
}

async function setupWiki(db: SQLiteDatastore, app: TiddlyPWASyncApp, token: string, authcode = 'auth-v2') {
	db.createWiki(token);
	const dev = await registerTestDevice(app, token, authcode);
	return {
		token,
		authcode,
		deviceId: dev.deviceId,
		rpc: (op: string, extra: Record<string, unknown> = {}) =>
			postSignedRpc(app, dev, { op, token, authcode, ...extra }),
	};
}

Deno.test('SQLite v9 -> v10 migration drops retired tables and backfills monotonic server_seq', () => {
	const dir = Deno.makeTempDirSync({ prefix: 'tiddlypwa-v9-v10-' });
	const dbPath = `${dir}/v9.db`;
	try {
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
			CREATE TRIGGER files_cleanup AFTER DELETE ON wikifiles BEGIN DELETE FROM files WHERE etag = OLD.etag; END;
			CREATE TABLE wiki_plugins (token TEXT PRIMARY KEY NOT NULL, plugins_br BLOB NOT NULL, plugins_sha1 BLOB NOT NULL, count INTEGER NOT NULL, rawsize INTEGER NOT NULL, updated_at INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 1) STRICT;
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
			INSERT INTO wikis (token, authcode, note) VALUES ('w1', 'a1', 'W1');
			INSERT INTO files VALUES (X'01', 1, 'text/html', X'02');
			INSERT INTO wikifiles VALUES ('w1', X'01', 'app.html');
			INSERT INTO wiki_plugins VALUES ('w1', X'03', X'04', 1, 1, 100, 2);
			INSERT INTO tiddlers (token, thash, iv, ct, mtime, deleted) VALUES ('w1', X'03', X'11', X'22', 3000, 0);
			INSERT INTO tiddlers (token, thash, iv, ct, mtime, deleted) VALUES ('w1', X'01', X'11', X'22', 1000, 0);
			INSERT INTO tiddlers (token, thash, iv, ct, mtime, deleted) VALUES ('w1', X'02', X'11', X'22', 2000, 0);
			PRAGMA user_version = 9;
		`);
		raw.close();

		const ds = new SQLiteDatastore(dbPath);
		try {
			assertEquals(ds.query<[number]>('PRAGMA user_version')[0][0], 15);
			const remainingLegacy = ds.query<[string]>(
				`SELECT name FROM sqlite_master WHERE name IN ('files', 'wikifiles', 'files_cleanup')`,
			);
			assertEquals(remainingLegacy.length, 0);
			const preservedPlugins = ds.getLegacyWikiPlugins('w1');
			assertEquals(preservedPlugins?.count, 1);
			assertEquals(ds.getWikiSeqState('w1'), { nextSeq: 3, minRetainedSeq: 0 });
			assertEquals(ds.getTiddler('w1', new Uint8Array([1]))?.serverSeq, 1);
			assertEquals(ds.getTiddler('w1', new Uint8Array([2]))?.serverSeq, 2);
			assertEquals(ds.getTiddler('w1', new Uint8Array([3]))?.serverSeq, 3);
		} finally {
			ds.checkpointAndClose();
		}
	} finally {
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('Sync v2: lazy blob omission on sync_pull and targeted get_tiddlers hydration', async () => {
	const { db, app } = makeApp();
	try {
		const w = await setupWiki(db, app, 'wiki-sync-v2-blobs-1234567890123');
		const smallHash = encodeBase64(new Uint8Array([1, 1, 1, 1]));
		const bigHash = encodeBase64(new Uint8Array([2, 2, 2, 2]));
		const iv = encodeBase64(new Uint8Array(12).fill(7));
		const ct = encodeBase64(new Uint8Array(32).fill(9));
		const smallBlob = encodeBase64(new Uint8Array(1024).fill(3));
		const bigBlob = encodeBase64(new Uint8Array(128 * 1024).fill(5));

		const push = await (await w.rpc('sync_push', {
			changes: [
				{ thash: smallHash, iv, ct, sbiv: iv, sbct: smallBlob, baseSeq: null },
				{ thash: bigHash, iv, ct, sbiv: iv, sbct: bigBlob, baseSeq: null },
			],
		})).json();
		assertEquals(push.committed.length, 2);
		assertEquals(push.headSeq, 2);

		// Default sync_pull inlines <=64 KiB blobs and omits >64 KiB blobs while reporting hasBlob/blobSize
		const pull = await (await w.rpc('sync_pull', { sinceSeq: 0 })).json();
		assertEquals(pull.changes.length, 2);
		const smallRow = pull.changes.find((r: { thash: string }) => r.thash === smallHash);
		const bigRow = pull.changes.find((r: { thash: string }) => r.thash === bigHash);
		assertEquals(smallRow.hasBlob, true);
		assertEquals(smallRow.sbct, smallBlob);
		assertEquals(bigRow.hasBlob, true);
		assertEquals(bigRow.blobSize, 128 * 1024);
		assertEquals(bigRow.sbiv, null);
		assertEquals(bigRow.sbct, null);

		// Targeted get_tiddlers returns only the requested tiddler WITH its full blob
		const got = await (await w.rpc('get_tiddlers', { thashes: [bigHash] })).json();
		assertEquals(got.tiddlers.length, 1);
		assertEquals(got.tiddlers[0].thash, bigHash);
		assertEquals(got.tiddlers[0].sbiv, iv);
		assertEquals(got.tiddlers[0].sbct, bigBlob);
	} finally {
		db.close();
	}
});

Deno.test('Sync v2: race-free resetRequired snapshot preserves live tiddler created concurrently during pagination', async () => {
	const { db, app } = makeApp();
	try {
		const w = await setupWiki(db, app, 'wiki-sync-v2-reset-1234567890123');
		const mkHash = (n: number) => encodeBase64(new Uint8Array([n, n + 1, n + 2, n + 3]));
		const iv = encodeBase64(new Uint8Array(12).fill(1));
		const ct = encodeBase64(new Uint8Array(24).fill(2));
		const now = Date.now();
		const cutoff = now - 90 * 24 * 60 * 60 * 1000;

		// Create 4 live tiddlers + 1 old expired tombstone
		await w.rpc('sync_push', {
			changes: [1, 2, 3, 4].map((n) => ({ thash: mkHash(n), iv, ct, baseSeq: null })),
		});
		db.upsertTiddler(w.token, {
			thash: new Uint8Array([99, 99, 99, 99]),
			deleted: true,
			mtime: new Date(cutoff - 10_000),
		}, cutoff - 10_000);
		assertEquals(db.pruneTombstones(cutoff), 1);
		// min_retained_seq is now 5; client at sinceSeq = 2 triggers resetRequired

		// Page 1 of resetRequired (limit=2) returns atomic snapshotSeq=5 and liveThashes of all 4 live rows
		const p1 = await (await w.rpc('sync_pull', { sinceSeq: 2, limit: 2 })).json();
		assertEquals(p1.resetRequired, true);
		assertEquals(p1.snapshotSeq, 5);
		assertEquals(p1.liveThashes.length, 4);
		assertEquals(p1.hasMore, true);
		assertEquals(p1.changes.length, 2);

		// Concurrent write arrives from another device while client is mid-pagination!
		const concurrentHash = mkHash(50);
		const concurrentPush = await (await w.rpc('sync_push', {
			changes: [{ thash: concurrentHash, iv, ct, baseSeq: null }],
		})).json();
		assertEquals(concurrentPush.committed[0].serverSeq, 6);

		// Page 2 finishes draining up to snapshotSeq=5 using maxSeq=p1.snapshotSeq
		const p2 = await (await w.rpc('sync_pull', {
			sinceSeq: p1.nextSeq,
			maxSeq: p1.snapshotSeq,
			limit: 10,
		})).json();
		assertEquals(p2.hasMore, false);
		assertEquals(p2.nextSeq, 5);
		assertEquals(p2.changes.length, 2);

		// Client reconciles deletions against p1.liveThashes (none of seq > 5 touched),
		// then continues normal delta pull from sinceSeq = 5 and picks up seq 6 cleanly!
		const p3 = await (await w.rpc('sync_pull', { sinceSeq: p2.nextSeq })).json();
		assertEquals(p3.resetRequired, false);
		assertEquals(p3.changes.length, 1);
		assertEquals(p3.changes[0].thash, concurrentHash);
		assertEquals(p3.changes[0].serverSeq, 6);
	} finally {
		db.close();
	}
});

Deno.test('Sync v2: chunked push of 600 items across 250-item batches and paginated pull', async () => {
	const { db, app } = makeApp();
	try {
		const w = await setupWiki(db, app, 'wiki-sync-v2-chunk-1234567890123');
		const iv = encodeBase64(new Uint8Array(12).fill(4));
		const ct = encodeBase64(new Uint8Array(64).fill(6));
		const allChanges = Array.from({ length: 600 }, (_, i) => ({
			thash: encodeBase64(new Uint8Array([i & 0xff, (i >> 8) & 0xff, 7, 8])),
			iv,
			ct,
			baseSeq: null,
		}));

		let totalCommitted = 0;
		for (let i = 0; i < allChanges.length; i += 250) {
			const res = await (await w.rpc('sync_push', { changes: allChanges.slice(i, i + 250) })).json();
			assertEquals(res.conflicts.length, 0);
			totalCommitted += res.committed.length;
		}
		assertEquals(totalCommitted, 600);

		const pulled = new Set<string>();
		let cursor = 0;
		let pages = 0;
		while (true) {
			const p = await (await w.rpc('sync_pull', { sinceSeq: cursor, limit: 200 })).json();
			pages++;
			for (const row of p.changes) pulled.add(row.thash);
			cursor = p.nextSeq;
			if (!p.hasMore) break;
		}
		assertEquals(pages, 3);
		assertEquals(pulled.size, 600);
		assertEquals(cursor, 600);
	} finally {
		db.close();
	}
});

Deno.test('M4: get_tiddlers enforces response maxBytes cap and omits hasMore/truncated on non-truncated responses', async () => {
	const { db, app } = makeApp();
	try {
		const w = await setupWiki(db, app, 'wiki-sync-v2-getcap-123456789012');
		const iv = encodeBase64(new Uint8Array(12).fill(3));
		const ct = encodeBase64(new Uint8Array(32).fill(4));
		const blob20k = encodeBase64(new Uint8Array(20 * 1024).fill(5));
		const thashes = [1, 2, 3, 4].map((n) => encodeBase64(new Uint8Array([10, 20, 30, n])));

		const push = await (await w.rpc('sync_push', {
			changes: thashes.map((thash) => ({
				thash,
				iv,
				ct,
				sbiv: iv,
				sbct: blob20k,
				baseSeq: null,
			})),
		})).json();
		assertEquals(push.committed.length, 4);

		// Tight 64 KiB cap across four ~20 KiB blob tiddlers must return a partial subset with hasMore & truncated
		const capped = await (await w.rpc('get_tiddlers', {
			thashes,
			maxBytes: 64 * 1024,
		})).json();
		assert(capped.tiddlers.length >= 1 && capped.tiddlers.length < 4);
		assertEquals(capped.hasMore, true);
		assertEquals(capped.truncated, true);
		for (const row of capped.tiddlers) {
			assertEquals(row.sbct, blob20k);
			assertEquals(row.sbiv, iv);
		}

		// Smaller batch fitting within the budget preserves backward-compatible response without hasMore/truncated
		const smallBatch = await (await w.rpc('get_tiddlers', {
			thashes: [thashes[0]],
			maxBytes: 64 * 1024,
		})).json();
		assertEquals(smallBatch.tiddlers.length, 1);
		assertEquals(smallBatch.tiddlers[0].thash, thashes[0]);
		assertEquals(smallBatch.tiddlers[0].sbct, blob20k);
		assertEquals(smallBatch.hasMore, undefined);
		assertEquals(smallBatch.truncated, undefined);
	} finally {
		db.close();
	}
});

Deno.test('M4: sync_push conflict serverRow omits large blobs (> DEFAULT_INLINE_BLOB_MAX_BYTES) while preserving metadata', async () => {
	const { db, app } = makeApp();
	try {
		const w = await setupWiki(db, app, 'wiki-sync-v2-conflict-1234567890');
		const bigHash = encodeBase64(new Uint8Array([42, 42, 42, 1]));
		const smallHash = encodeBase64(new Uint8Array([42, 42, 42, 2]));
		const iv = encodeBase64(new Uint8Array(12).fill(7));
		const ct1 = encodeBase64(new Uint8Array(32).fill(1));
		const ct2 = encodeBase64(new Uint8Array(32).fill(2));
		const ctStale = encodeBase64(new Uint8Array(32).fill(3));
		const largeBlobBytes = DEFAULT_INLINE_BLOB_MAX_BYTES + 16 * 1024;
		const largeBlob = encodeBase64(new Uint8Array(largeBlobBytes).fill(9));
		const smallBlobBytes = 1024;
		const smallBlob = encodeBase64(new Uint8Array(smallBlobBytes).fill(8));

		// Initial create (seq 1 and seq 2)
		const createRes = await (await w.rpc('sync_push', {
			changes: [
				{ thash: bigHash, iv, ct: ct1, sbiv: iv, sbct: largeBlob, baseSeq: null },
				{ thash: smallHash, iv, ct: ct1, sbiv: iv, sbct: smallBlob, baseSeq: null },
			],
		})).json();
		assertEquals(createRes.committed.length, 2);
		const bigSeq1 = createRes.committed.find((c: { thash: string }) => c.thash === bigHash).serverSeq;
		const smallSeq1 = createRes.committed.find((c: { thash: string }) => c.thash === smallHash).serverSeq;

		// Advance both on server (seq 3 and seq 4)
		const advanceRes = await (await w.rpc('sync_push', {
			changes: [
				{ thash: bigHash, iv, ct: ct2, sbiv: iv, sbct: largeBlob, baseSeq: bigSeq1 },
				{ thash: smallHash, iv, ct: ct2, sbiv: iv, sbct: smallBlob, baseSeq: smallSeq1 },
			],
		})).json();
		assertEquals(advanceRes.committed.length, 2);

		// Push stale baseSeq updates to trigger conflicts
		const conflictRes = await (await w.rpc('sync_push', {
			changes: [
				{ thash: bigHash, iv, ct: ctStale, baseSeq: bigSeq1 },
				{ thash: smallHash, iv, ct: ctStale, baseSeq: smallSeq1 },
			],
		})).json();
		assertEquals(conflictRes.committed.length, 0);
		assertEquals(conflictRes.conflicts.length, 2);

		const bigConflict = conflictRes.conflicts.find((c: { thash: string }) => c.thash === bigHash);
		assertEquals(bigConflict.serverRow.hasBlob, true);
		assertEquals(bigConflict.serverRow.blobSize, largeBlobBytes);
		assert(bigConflict.serverRow.blobSize > DEFAULT_INLINE_BLOB_MAX_BYTES);
		assertEquals(bigConflict.serverRow.sbct, null);
		assertEquals(bigConflict.serverRow.sbiv, null);

		// Small blob (<= DEFAULT_INLINE_BLOB_MAX_BYTES) remains inlined in conflict serverRow
		const smallConflict = conflictRes.conflicts.find((c: { thash: string }) => c.thash === smallHash);
		assertEquals(smallConflict.serverRow.hasBlob, true);
		assertEquals(smallConflict.serverRow.blobSize, smallBlobBytes);
		assertEquals(smallConflict.serverRow.sbct, smallBlob);
		assertEquals(smallConflict.serverRow.sbiv, iv);
	} finally {
		db.close();
	}
});
