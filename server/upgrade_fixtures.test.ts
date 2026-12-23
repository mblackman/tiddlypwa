import { assert, assertEquals, assertExists } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { DatabaseSync } from 'node:sqlite';
import { TiddlyPWASyncApp } from './app.ts';
import { SQLiteDatastore } from './sqlite.ts';
import { createTestDeviceIdentity, postSignedRpc, registerTestDevice } from './test_device_helper.ts';

function makeBytes(firstByte: number, len: number): Uint8Array {
	const out = new Uint8Array(len);
	out[0] = firstByte & 0xff;
	for (let i = 1; i < len; i++) {
		out[i] = (firstByte + i * 17) & 0xff;
	}
	return out;
}

const TOKEN_A = 'fixture-wiki-alpha-token-0123456789abcdef';
const AUTHCODE_A = 'fixture-authcode-alpha-01';
const SALT_A = 'fixture-salt-alpha-01';
const TOKEN_B = 'fixture-wiki-beta-token-fedcba9876543210';
const AUTHCODE_B = 'fixture-authcode-beta-02';

const THASH_LIVE1 = makeBytes(0x10, 32);
const THASH_TIE_HI = makeBytes(0xbb, 32);
const THASH_TIE_LO = makeBytes(0x22, 32);
const THASH_BLOB = makeBytes(0x40, 32);
const THASH_TOMBSTONE = makeBytes(0x50, 32);
const THASH_TRASH = makeBytes(0x60, 32);
const THASH_WIKIB = makeBytes(0x70, 32);

const IV_LIVE1 = makeBytes(0x11, 12);
const CT_LIVE1 = makeBytes(0x12, 48);
const IV_BLOB = makeBytes(0x41, 12);
const CT_BLOB = makeBytes(0x42, 48);
const SBIV_BLOB = makeBytes(0x43, 12);
const SBCT_BLOB = makeBytes(0x44, 128);
const IV_TRASH = makeBytes(0x61, 12);
const CT_TRASH = makeBytes(0x62, 56);
const SBIV_TRASH = makeBytes(0x63, 12);
const SBCT_TRASH = makeBytes(0x64, 96);

const ADMIN_SALT = 'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o';
const ADMIN_HASH = 'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ';

interface FixtureSpec {
	tag: string;
	file: string;
	sourceUserVersion: number;
	hasKeyEnvelope: boolean;
	hasRetainedTrash: boolean;
	hasLegacyDevicesDropped: boolean;
	hasModernDevicesPreserved: boolean;
	hasShares: boolean;
	hasLegacyPlugins: boolean;
	hasPairingAndPasskey: boolean;
	expectTieBreakBackfill: boolean;
}

const FIXTURES: FixtureSpec[] = [
	{
		tag: 'v0.4.1',
		file: 'v0.4.1.sql',
		sourceUserVersion: 5,
		hasKeyEnvelope: false,
		hasRetainedTrash: false,
		hasLegacyDevicesDropped: false,
		hasModernDevicesPreserved: false,
		hasShares: false,
		hasLegacyPlugins: false,
		hasPairingAndPasskey: false,
		expectTieBreakBackfill: true,
	},
	{
		tag: 'v0.5.0',
		file: 'v0.5.0.sql',
		sourceUserVersion: 6,
		hasKeyEnvelope: true,
		hasRetainedTrash: false,
		hasLegacyDevicesDropped: false,
		hasModernDevicesPreserved: false,
		hasShares: false,
		hasLegacyPlugins: false,
		hasPairingAndPasskey: false,
		expectTieBreakBackfill: true,
	},
	{
		tag: 'v0.6.1',
		file: 'v0.6.1.sql',
		sourceUserVersion: 7,
		hasKeyEnvelope: true,
		hasRetainedTrash: true,
		hasLegacyDevicesDropped: true,
		hasModernDevicesPreserved: false,
		hasShares: true,
		hasLegacyPlugins: false,
		hasPairingAndPasskey: false,
		expectTieBreakBackfill: true,
	},
	{
		tag: 'v0.7.0',
		file: 'v0.7.0.sql',
		sourceUserVersion: 7,
		hasKeyEnvelope: true,
		hasRetainedTrash: true,
		hasLegacyDevicesDropped: true,
		hasModernDevicesPreserved: false,
		hasShares: true,
		hasLegacyPlugins: false,
		hasPairingAndPasskey: false,
		expectTieBreakBackfill: true,
	},
	{
		tag: 'v0.8.0',
		file: 'v0.8.0.sql',
		sourceUserVersion: 8,
		hasKeyEnvelope: true,
		hasRetainedTrash: true,
		hasLegacyDevicesDropped: true,
		hasModernDevicesPreserved: false,
		hasShares: true,
		hasLegacyPlugins: true,
		hasPairingAndPasskey: false,
		expectTieBreakBackfill: true,
	},
	{
		tag: 'v0.9.0',
		file: 'v0.9.0.sql',
		sourceUserVersion: 12,
		hasKeyEnvelope: true,
		hasRetainedTrash: true,
		hasLegacyDevicesDropped: false,
		hasModernDevicesPreserved: true,
		hasShares: true,
		hasLegacyPlugins: false,
		hasPairingAndPasskey: true,
		expectTieBreakBackfill: false,
	},
];

for (const spec of FIXTURES) {
	Deno.test(`Historical SQLite upgrade fixture ${spec.tag} (v${spec.sourceUserVersion} -> v14)`, async () => {
		const tmpDir = await Deno.makeTempDir({ prefix: `tiddlypwa-fixture-${spec.tag}-` });
		const dbPath = `${tmpDir}/${spec.tag}.sqlite`;
		const fixtureUrl = new URL(`./fixtures/upgrades/${spec.file}`, import.meta.url);
		const sqlText = await Deno.readTextFile(fixtureUrl);

		// 1. Replay canonical .sql dump into a fresh SQLite DB and verify pre-upgrade user_version
		const raw = new DatabaseSync(dbPath);
		try {
			raw.exec(sqlText);
			const preVer = (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
			assertEquals(preVer, spec.sourceUserVersion);
		} finally {
			raw.close();
		}

		// 2. Open with current SQLiteDatastore -> triggers in-place upgrade to v13
		const ds = new SQLiteDatastore(dbPath);
		const app = new TiddlyPWASyncApp(ds, ADMIN_SALT, ADMIN_HASH);
		try {
			assertEquals(ds.query<[number]>('PRAGMA user_version')[0][0], 14);

			// Integrity & FK checks must be completely clean
			assertEquals(ds.query<[string]>('PRAGMA integrity_check'), [['ok']]);
			assertEquals(ds.query('PRAGMA foreign_key_check'), []);

			// Legacy files/wikifiles tables & trigger must be gone (dropped in v9->v10)
			const droppedObjs = ds.query<[string]>(
				`SELECT name FROM sqlite_master WHERE name IN ('files', 'wikifiles', 'files_cleanup')`,
			);
			assertEquals(droppedObjs, []);

			// Server config preserved
			assertEquals(ds.getServerConfig('fixture_origin_tag'), spec.tag);

			// Both wikis preserved with reauth_required = 0 default (v12->v13)
			const wikiA = ds.getWiki(TOKEN_A);
			assertExists(wikiA);
			assertEquals(wikiA.authcode, AUTHCODE_A);
			assertEquals(wikiA.salt, SALT_A);
			assertEquals(wikiA.note, `Fixture Alpha Wiki (${spec.tag})`);
			assertEquals(wikiA.reauth_required, 0);
			if (spec.hasKeyEnvelope) {
				assertExists(wikiA.key_envelope);
				assertEquals(wikiA.key_envelope_version, 1);
			} else {
				assertEquals(wikiA.key_envelope, null);
				assertEquals(wikiA.key_envelope_version, 0);
			}

			const wikiB = ds.getWiki(TOKEN_B);
			assertExists(wikiB);
			assertEquals(wikiB.authcode, AUTHCODE_B);
			assertEquals(wikiB.reauth_required, 0);

			const summaries = ds.listWikis();
			assertEquals(summaries.length, 2);
			for (const summary of summaries) {
				assertEquals(summary.reauthRequired, false);
			}

			// Core tiddlers, blobs, tombstones, and retained trash survive intact
			const live1 = ds.getTiddler(TOKEN_A, THASH_LIVE1);
			assertExists(live1);
			assertEquals(live1.deleted, false);
			assertEquals(live1.iv, IV_LIVE1);
			assertEquals(live1.ct, CT_LIVE1);

			const tieHi = ds.getTiddler(TOKEN_A, THASH_TIE_HI);
			const tieLo = ds.getTiddler(TOKEN_A, THASH_TIE_LO);
			assertExists(tieHi);
			assertExists(tieLo);
			assertEquals(tieHi.mtime.getTime(), tieLo.mtime.getTime());

			// Verify v9->v10 equal-mtime server_seq tie-break: ORDER BY mtime ASC, thash ASC
			if (spec.expectTieBreakBackfill) {
				assertEquals(live1.serverSeq, 1);
				assertEquals(tieLo.serverSeq, 2);
				assertEquals(tieHi.serverSeq, 3);
				assert(
					(tieLo.serverSeq ?? 0) < (tieHi.serverSeq ?? 0),
					'Lower thash (0x22..) must precede higher thash (0xbb..) on equal mtime',
				);
			} else {
				assert((live1.serverSeq ?? 0) > 0);
				assert((tieHi.serverSeq ?? 0) > 0);
				assert((tieLo.serverSeq ?? 0) > 0);
			}

			const blobTid = ds.getTiddler(TOKEN_A, THASH_BLOB);
			assertExists(blobTid);
			assertEquals(blobTid.deleted, false);
			assertEquals(blobTid.iv, IV_BLOB);
			assertEquals(blobTid.ct, CT_BLOB);
			assertEquals(blobTid.sbiv, SBIV_BLOB);
			assertEquals(blobTid.sbct, SBCT_BLOB);

			const tombTid = ds.getTiddler(TOKEN_A, THASH_TOMBSTONE);
			assertExists(tombTid);
			assertEquals(tombTid.deleted, true);
			assertEquals(tombTid.iv ?? null, null);
			assertEquals(tombTid.ct ?? null, null);

			if (spec.hasRetainedTrash) {
				const trashTid = ds.getTiddler(TOKEN_A, THASH_TRASH);
				assertExists(trashTid);
				assertEquals(trashTid.deleted, true);
				assertEquals(trashTid.iv, IV_TRASH);
				assertEquals(trashTid.ct, CT_TRASH);
				assertEquals(trashTid.sbiv, SBIV_TRASH);
				assertEquals(trashTid.sbct, SBCT_TRASH);
			}

			const wikiBTid = ds.getTiddler(TOKEN_B, THASH_WIKIB);
			assertExists(wikiBTid);
			assertEquals(wikiBTid.deleted, false);

			// Ancillary rows survive intact
			assertEquals(ds.listPushSubscriptions(TOKEN_A).length, 1);
			assertEquals(ds.listWatcherModules(TOKEN_A).length, 1);
			assertEquals(ds.listPendingPatches(TOKEN_A).length, 1);
			assertEquals(ds.listScheduledNotifications(TOKEN_A).length, 1);

			// Verify v10->v11 wiki_devices drop/recreate vs v12->v13 preservation
			const devCols = ds.query<[number, string]>('PRAGMA table_info(wiki_devices)').map((r) => r[1]);
			assert(devCols.includes('public_key'));
			assert(devCols.includes('wipe_requested'));
			assertEquals(devCols.includes('device_secret_hash'), false);

			const existingDevices = ds.listWikiDevices(TOKEN_A);
			if (spec.hasLegacyDevicesDropped) {
				assertEquals(existingDevices.length, 0);
			} else if (spec.hasModernDevicesPreserved) {
				assertEquals(existingDevices.length, 1);
				assertEquals(existingDevices[0].device_id, 'modern-dev-v0-9-0');
				assertExists(wikiA.vault_admin_key);
			}

			// Verify shared_tiddlers preservation across v10->v11 and v12->v13
			const shares = ds.listShares(TOKEN_A);
			if (spec.hasShares) {
				assertEquals(shares.length, 1);
				assertEquals(shares[0].share_id, `share_fixture_${spec.tag.replace(/\./g, '_')}_0001`);
			} else {
				assertEquals(shares.length, 0);
			}

			// Verify pairing_sessions & admin_passkeys survive v12->v13
			if (spec.hasPairingAndPasskey) {
				const session = ds.getPairingSession('pairing_session_fixture_v090');
				assertExists(session);
				assertEquals(session.short_code, 'ABCD2345');
				assertEquals(ds.countAdminPasskeys(), 1);
				const passkey = ds.getAdminPasskey('cred_fixture_v090_001');
				assertExists(passkey);
				assertEquals(passkey.sign_count, 7);
			}

			// 3. Verify live read/write operations through current TiddlyPWASyncApp
			let pairingTicket: string | undefined;
			if (spec.hasModernDevicesPreserved) {
				// Existing P-256 device must enforce EPAIRINGREQUIRED for a new ticketless device
				const blockedDev = await createTestDeviceIdentity(`blocked-${spec.tag.replace(/\./g, '-')}`);
				const blockedResp = await postSignedRpc(app, blockedDev, {
					op: 'device_register',
					token: TOKEN_A,
					authcode: AUTHCODE_A,
					deviceId: blockedDev.deviceId,
					publicKey: blockedDev.publicKey,
					vaultAdminKey: blockedDev.vaultAdminKey,
				});
				assertEquals(blockedResp.status, 403);
				assertEquals((await blockedResp.json()).error, 'EPAIRINGREQUIRED');

				pairingTicket = app.mintPairingTicket(TOKEN_A).ticket;
			}

			const devA = await registerTestDevice(app, TOKEN_A, AUTHCODE_A, undefined, { pairingTicket });

			// sync_pull reads all migrated tiddlers and pending patches
			const pullResp = await postSignedRpc(app, devA, {
				op: 'sync_pull',
				token: TOKEN_A,
				authcode: AUTHCODE_A,
				sinceSeq: 0,
				includeBlobs: true,
			});
			assertEquals(pullResp.status, 200);
			const pullJson = await pullResp.json();
			const expectedAlphaCount = spec.hasRetainedTrash ? 6 : 5;
			assertEquals(pullJson.changes.length, expectedAlphaCount);
			assertEquals(pullJson.pendingPatches.length, 1);
			if (spec.hasKeyEnvelope) {
				assertEquals(pullJson.keyEnvelopeVersion, 1);
			}

			// Verify v0.8.0 legacy wiki_plugins preserved and readable via get_legacy_plugins RPC
			if (spec.hasLegacyPlugins) {
				const legacyResp = await postSignedRpc(app, devA, {
					op: 'get_legacy_plugins',
					token: TOKEN_A,
					authcode: AUTHCODE_A,
				});
				assertEquals(legacyResp.status, 200);
				const legacyJson = await legacyResp.json();
				assertEquals(legacyJson.count, 2);
				assertEquals(legacyJson.plugins[0].title, '$:/plugins/fixture/alpha');
				assertEquals(legacyJson.plugins[1].title, '$:/plugins/fixture/beta');
			}

			// Verify share_list RPC reads preserved shares
			if (spec.hasShares) {
				const shareListResp = await postSignedRpc(app, devA, {
					op: 'share_list',
					token: TOKEN_A,
					authcode: AUTHCODE_A,
				});
				assertEquals(shareListResp.status, 200);
				const shareListJson = await shareListResp.json();
				assertEquals(shareListJson.shares.length, 1);
			}

			// sync_push writes a brand-new tiddler cleanly on top of upgraded seq state
			const newThash = makeBytes(0x99, 32);
			const pushResp = await postSignedRpc(app, devA, {
				op: 'sync_push',
				token: TOKEN_A,
				authcode: AUTHCODE_A,
				changes: [
					{
						thash: encodeBase64(newThash),
						iv: encodeBase64(makeBytes(0x91, 12)),
						ct: encodeBase64(makeBytes(0x92, 32)),
						baseSeq: null,
					},
				],
			});
			assertEquals(pushResp.status, 200);
			const pushJson = await pushResp.json();
			assertEquals(pushJson.conflicts, []);
			assertEquals(pushJson.committed.length, 1);
			assert(pushJson.headSeq > pullJson.headSeq);

			// Final integrity check after live writes
			assertEquals(ds.query<[string]>('PRAGMA integrity_check'), [['ok']]);
			assertEquals(ds.query('PRAGMA foreign_key_check'), []);
		} finally {
			app.shutdown();
			ds.checkpointAndClose();
		}

		// 4. Re-open upgraded DB to verify migration idempotency
		const reopened = new SQLiteDatastore(dbPath);
		try {
			assertEquals(reopened.query<[number]>('PRAGMA user_version')[0][0], 14);
			assertEquals(reopened.query<[string]>('PRAGMA integrity_check'), [['ok']]);
			assertEquals(reopened.query('PRAGMA foreign_key_check'), []);
			assertExists(reopened.getTiddler(TOKEN_A, makeBytes(0x99, 32)));
		} finally {
			reopened.checkpointAndClose();
			await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
		}
	});
}
