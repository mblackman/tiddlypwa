import { assertEquals, assertExists } from '@std/assert';
import { DEFAULT_TRASH_RETENTION_MS, SQLiteDatastore, TRASH_BINARY_MAX_BYTES } from './sqlite.ts';
import { runDailyTombstoneMaintenance, TOMBSTONE_TTL_MS, TRASH_RETENTION_MS } from './scheduler.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function makeBytes(len: number, seed = 1): Uint8Array {
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		out[i] = (seed + i) & 0xff;
	}
	return out;
}

Deno.test('SQLite schema user_version is 15 (Sync v2, PoP devices, ECDH pairing, Admin Passkeys, reauth_required, wiki templates, custom_domain)', () => {
	const db = new SQLiteDatastore();
	try {
		const ver = db.query<[number]>('PRAGMA user_version')[0][0];
		assertEquals(ver, 15);
	} finally {
		db.close();
	}
});

Deno.test('RFC 4.2: soft-delete retains encrypted iv/ct/sbiv/sbct and permanent purge nulls them', () => {
	const db = new SQLiteDatastore();
	try {
		const token = 'wiki-trash-basic';
		db.createWiki(token);
		const thash = makeBytes(32, 10);
		const iv = makeBytes(12, 1);
		const ct = makeBytes(64, 2);
		const sbiv = makeBytes(12, 3);
		const sbct = makeBytes(256, 4);

		// 1. Live write
		const r1 = db.upsertTiddler(token, {
			thash,
			iv,
			ct,
			sbiv,
			sbct,
			mtime: new Date(1000),
			deleted: false,
		}, 1000);
		assertEquals(r1.success, true);

		// 2. Soft-delete with explicit payload
		const softIv = makeBytes(12, 5);
		const softCt = makeBytes(80, 6);
		const r2 = db.upsertTiddler(token, {
			thash,
			iv: softIv,
			ct: softCt,
			sbiv,
			sbct,
			mtime: new Date(2000),
			baseMtime: new Date(1000),
			deleted: true,
		}, 2000);
		assertEquals(r2.success, true);

		const softRow = db.getTiddler(token, thash);
		assertExists(softRow);
		assertEquals(softRow.deleted, true);
		assertEquals(softRow.iv, softIv);
		assertEquals(softRow.ct, softCt);
		assertEquals(softRow.sbiv, sbiv);
		assertEquals(softRow.sbct, sbct);
		assertEquals(softRow.mtime.getTime(), 2000);

		// 3. Permanent purge (deleted: true with no payload and no retainPayload)
		const r3 = db.upsertTiddler(token, {
			thash,
			iv: undefined,
			ct: undefined,
			sbiv: undefined,
			sbct: undefined,
			mtime: new Date(3000),
			baseMtime: new Date(2000),
			deleted: true,
		}, 3000);
		assertEquals(r3.success, true);

		const purgedRow = db.getTiddler(token, thash);
		assertExists(purgedRow);
		assertEquals(purgedRow.deleted, true);
		assertEquals(purgedRow.iv, null);
		assertEquals(purgedRow.ct, null);
		assertEquals(purgedRow.sbiv, null);
		assertEquals(purgedRow.sbct, null);
		assertEquals(purgedRow.mtime.getTime(), 3000);
	} finally {
		db.close();
	}
});

Deno.test('RFC 4.2: soft-delete with retainPayload keeps existing ciphertext and enforces OCC', () => {
	const db = new SQLiteDatastore();
	try {
		const token = 'wiki-trash-retain';
		db.createWiki(token);
		const thash = makeBytes(32, 20);
		const iv = makeBytes(12, 7);
		const ct = makeBytes(96, 8);
		const sbiv = makeBytes(12, 9);
		const sbct = makeBytes(1024, 11);

		// Initial live tiddler
		db.upsertTiddler(token, {
			thash,
			iv,
			ct,
			sbiv,
			sbct,
			mtime: new Date(5000),
			deleted: false,
		}, 5000);

		// Stale baseMtime should conflict and leave row untouched
		const conflictRes = db.upsertTiddler(token, {
			thash,
			mtime: new Date(6000),
			baseMtime: new Date(4000),
			deleted: true,
			retainPayload: true,
		}, 6000);
		assertEquals(conflictRes.success, false);
		assertEquals(conflictRes.conflict, true);
		assertEquals(db.getTiddler(token, thash)!.deleted, false);

		// Valid baseMtime with retainPayload: true keeps existing iv/ct/sbiv/sbct
		const okRes = db.upsertTiddler(token, {
			thash,
			mtime: new Date(6000),
			baseMtime: new Date(5000),
			deleted: true,
			retainPayload: true,
		}, 6000);
		assertEquals(okRes.success, true);

		const row = db.getTiddler(token, thash);
		assertExists(row);
		assertEquals(row.deleted, true);
		assertEquals(row.iv, iv);
		assertEquals(row.ct, ct);
		assertEquals(row.sbiv, sbiv);
		assertEquals(row.sbct, sbct);
		assertEquals(row.mtime.getTime(), 6000);

		// Restore back to deleted = false
		const restoredRes = db.upsertTiddler(token, {
			thash,
			iv,
			ct,
			sbiv,
			sbct,
			mtime: new Date(7000),
			baseMtime: new Date(6000),
			deleted: false,
		}, 7000);
		assertEquals(restoredRes.success, true);
		const restored = db.getTiddler(token, thash);
		assertExists(restored);
		assertEquals(restored.deleted, false);
		assertEquals(restored.ct, ct);
	} finally {
		db.close();
	}
});

Deno.test('RFC 4.2: soft-delete enforces 512 KiB binary body cap while preserving metadata', () => {
	const db = new SQLiteDatastore();
	try {
		const token = 'wiki-trash-cap';
		db.createWiki(token);

		const iv = makeBytes(12, 1);
		const ct = makeBytes(64, 2);
		const sbiv = makeBytes(12, 3);

		// 1. Exact 512 KiB soft-delete payload -> retained
		const thashExact = makeBytes(32, 31);
		const exactBlob = makeBytes(TRASH_BINARY_MAX_BYTES, 4);
		const rExact = db.upsertTiddler(token, {
			thash: thashExact,
			iv,
			ct,
			sbiv,
			sbct: exactBlob,
			mtime: new Date(1000),
			deleted: true,
		}, 1000);
		assertEquals(rExact.success, true);
		const exactRow = db.getTiddler(token, thashExact)!;
		assertEquals(exactRow.deleted, true);
		assertEquals(exactRow.iv, iv);
		assertEquals(exactRow.ct, ct);
		assertEquals(exactRow.sbiv, sbiv);
		assertEquals(exactRow.sbct?.byteLength, TRASH_BINARY_MAX_BYTES);

		// 2. 512 KiB + 1 byte soft-delete payload -> sbiv/sbct stripped, iv/ct kept
		const thashOver = makeBytes(32, 32);
		const overBlob = makeBytes(TRASH_BINARY_MAX_BYTES + 1, 5);
		const rOver = db.upsertTiddler(token, {
			thash: thashOver,
			iv,
			ct,
			sbiv,
			sbct: overBlob,
			mtime: new Date(2000),
			deleted: true,
		}, 2000);
		assertEquals(rOver.success, true);
		const overRow = db.getTiddler(token, thashOver)!;
		assertEquals(overRow.deleted, true);
		assertEquals(overRow.iv, iv);
		assertEquals(overRow.ct, ct);
		assertEquals(overRow.sbiv, null);
		assertEquals(overRow.sbct, null);

		// 3. Live save > 512 KiB is NOT capped; subsequent retainPayload soft-delete strips sbiv/sbct
		const thashRetainOver = makeBytes(32, 33);
		const rLive = db.upsertTiddler(token, {
			thash: thashRetainOver,
			iv,
			ct,
			sbiv,
			sbct: overBlob,
			mtime: new Date(3000),
			deleted: false,
		}, 3000);
		assertEquals(rLive.success, true);
		assertEquals(db.getTiddler(token, thashRetainOver)!.sbct?.byteLength, TRASH_BINARY_MAX_BYTES + 1);

		const rRetainDel = db.upsertTiddler(token, {
			thash: thashRetainOver,
			mtime: new Date(4000),
			baseMtime: new Date(3000),
			deleted: true,
			retainPayload: true,
		}, 4000);
		assertEquals(rRetainDel.success, true);
		const retainOverRow = db.getTiddler(token, thashRetainOver)!;
		assertEquals(retainOverRow.deleted, true);
		assertEquals(retainOverRow.iv, iv);
		assertEquals(retainOverRow.ct, ct);
		assertEquals(retainOverRow.sbiv, null);
		assertEquals(retainOverRow.sbct, null);
	} finally {
		db.close();
	}
});

Deno.test('RFC 4.2: stripExpiredTrashPayloads strips only expired deleted payloads without bumping mtime or horizon', () => {
	const db = new SQLiteDatastore();
	try {
		const token = 'wiki-trash-strip';
		db.createWiki(token);

		const nowMs = 200 * DAY_MS;
		const cutoffMs = nowMs - DEFAULT_TRASH_RETENTION_MS; // day 170

		const iv = makeBytes(12, 1);
		const ct = makeBytes(48, 2);
		const sbiv = makeBytes(12, 3);
		const sbct = makeBytes(128, 4);

		// Expired soft-deleted row (day 160 < day 170)
		const expiredHash = makeBytes(32, 41);
		db.upsertTiddler(token, {
			thash: expiredHash,
			iv,
			ct,
			sbiv,
			sbct,
			mtime: new Date(160 * DAY_MS),
			deleted: true,
		}, 160 * DAY_MS);

		// Fresh soft-deleted row (day 185 >= day 170)
		const freshHash = makeBytes(32, 42);
		db.upsertTiddler(token, {
			thash: freshHash,
			iv,
			ct,
			sbiv,
			sbct,
			mtime: new Date(185 * DAY_MS),
			deleted: true,
		}, 185 * DAY_MS);

		// Old live row (day 100 < day 170, deleted = false)
		const liveHash = makeBytes(32, 43);
		db.upsertTiddler(token, {
			thash: liveHash,
			iv,
			ct,
			sbiv,
			sbct,
			mtime: new Date(100 * DAY_MS),
			deleted: false,
		}, 100 * DAY_MS);

		const lastMtimeBefore = db.getWiki(token)!.last_mtime;
		const horizonBefore = db.getWiki(token)!.tombstone_horizon ?? 0;
		const serverHorizonBefore = db.getTombstoneHorizon();

		// Invalid cutoffs are no-ops
		assertEquals(db.stripExpiredTrashPayloads(0), 0);
		assertEquals(db.stripExpiredTrashPayloads(-100), 0);
		assertEquals(db.stripExpiredTrashPayloads(Number.NaN), 0);

		const stripped = db.stripExpiredTrashPayloads(cutoffMs);
		assertEquals(stripped, 1);

		// Idempotent on second call
		assertEquals(db.stripExpiredTrashPayloads(cutoffMs), 0);

		// Expired row: payloads nulled, row still exists, mtime unchanged
		const expiredRow = db.getTiddler(token, expiredHash)!;
		assertExists(expiredRow);
		assertEquals(expiredRow.deleted, true);
		assertEquals(expiredRow.iv, null);
		assertEquals(expiredRow.ct, null);
		assertEquals(expiredRow.sbiv, null);
		assertEquals(expiredRow.sbct, null);
		assertEquals(expiredRow.mtime.getTime(), 160 * DAY_MS);

		// Fresh soft-deleted row: untouched
		const freshRow = db.getTiddler(token, freshHash)!;
		assertEquals(freshRow.deleted, true);
		assertEquals(freshRow.ct, ct);
		assertEquals(freshRow.sbct, sbct);

		// Live row: untouched
		const liveRow = db.getTiddler(token, liveHash)!;
		assertEquals(liveRow.deleted, false);
		assertEquals(liveRow.ct, ct);
		assertEquals(liveRow.sbct, sbct);

		// Horizons and last_mtime untouched
		assertEquals(db.getWiki(token)!.last_mtime, lastMtimeBefore);
		assertEquals(db.getWiki(token)!.tombstone_horizon ?? 0, horizonBefore);
		assertEquals(db.getTombstoneHorizon(), serverHorizonBefore);
	} finally {
		db.close();
	}
});

Deno.test('RFC 4.2: stripExpiredTrashPayloads defaults to 30-day retention window', () => {
	const db = new SQLiteDatastore();
	try {
		const token = 'wiki-trash-default-cutoff';
		db.createWiki(token);

		const nowMs = Date.now();
		const oldHash = makeBytes(32, 51);
		const recentHash = makeBytes(32, 52);
		const iv = makeBytes(12, 1);
		const ct = makeBytes(32, 2);

		db.upsertTiddler(token, {
			thash: oldHash,
			iv,
			ct,
			mtime: new Date(nowMs - 31 * DAY_MS),
			deleted: true,
		}, nowMs - 31 * DAY_MS);

		db.upsertTiddler(token, {
			thash: recentHash,
			iv,
			ct,
			mtime: new Date(nowMs - 10 * DAY_MS),
			deleted: true,
		}, nowMs - 10 * DAY_MS);

		const stripped = db.stripExpiredTrashPayloads();
		assertEquals(stripped, 1);
		assertEquals(db.getTiddler(token, oldHash)!.ct, null);
		assertEquals(db.getTiddler(token, recentHash)!.ct, ct);
	} finally {
		db.close();
	}
});

Deno.test('RFC 4.2: scheduler runDailyTombstoneMaintenance runs 30d trash strip ahead of 90d tombstone prune', () => {
	const db = new SQLiteDatastore();
	try {
		const token = 'wiki-trash-scheduler';
		db.createWiki(token);

		assertEquals(TRASH_RETENTION_MS, 30 * DAY_MS);
		assertEquals(TOMBSTONE_TTL_MS, 90 * DAY_MS);

		const nowMs = 300 * DAY_MS;
		const iv = makeBytes(12, 1);
		const ct = makeBytes(40, 2);

		const recentDel = makeBytes(32, 61); // 10 days old -> keep payload
		const midDel = makeBytes(32, 62); // 45 days old -> strip payload, keep tombstone
		const ancientDel = makeBytes(32, 63); // 100 days old -> strip then prune completely
		const ancientLive = makeBytes(32, 64); // 100 days old live -> keep untouched

		db.upsertTiddler(
			token,
			{ thash: recentDel, iv, ct, mtime: new Date(nowMs - 10 * DAY_MS), deleted: true },
			nowMs - 10 * DAY_MS,
		);
		db.upsertTiddler(
			token,
			{ thash: midDel, iv, ct, mtime: new Date(nowMs - 45 * DAY_MS), deleted: true },
			nowMs - 45 * DAY_MS,
		);
		db.upsertTiddler(
			token,
			{ thash: ancientDel, iv, ct, mtime: new Date(nowMs - 100 * DAY_MS), deleted: true },
			nowMs - 100 * DAY_MS,
		);
		db.upsertTiddler(
			token,
			{ thash: ancientLive, iv, ct, mtime: new Date(nowMs - 100 * DAY_MS), deleted: false },
			nowMs - 100 * DAY_MS,
		);

		const result = runDailyTombstoneMaintenance(db, nowMs);
		assertEquals(result.strippedTrash, 2); // midDel + ancientDel stripped first
		assertEquals(result.prunedTombstones, 1); // ancientDel pruned by 90d horizon

		// 10d deleted: still has payload
		const recentRow = db.getTiddler(token, recentDel)!;
		assertEquals(recentRow.deleted, true);
		assertEquals(recentRow.ct, ct);

		// 45d deleted: bare tombstone preserved
		const midRow = db.getTiddler(token, midDel)!;
		assertExists(midRow);
		assertEquals(midRow.deleted, true);
		assertEquals(midRow.iv, null);
		assertEquals(midRow.ct, null);

		// 100d deleted: gone
		assertEquals(db.getTiddler(token, ancientDel), undefined);

		// 100d live: untouched
		const liveRow = db.getTiddler(token, ancientLive)!;
		assertEquals(liveRow.deleted, false);
		assertEquals(liveRow.ct, ct);

		// tombstone_horizon advanced to nowMs - 90d
		assertEquals(db.getWiki(token)!.tombstone_horizon ?? 0, nowMs - TOMBSTONE_TTL_MS);
	} finally {
		db.close();
	}
});
