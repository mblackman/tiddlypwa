import { assertEquals, assertExists } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { DatabaseSync } from 'node:sqlite';
import { TiddlyPWASyncApp } from './app.ts';
import { SQLiteDatastore } from './sqlite.ts';

function makeApp() {
	const db = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(db, '', '', '', 'mailto:noreply@example.com', {
		sseHeartbeatMs: 0,
	});
	return { db, sseBroker: app.sseBroker, app };
}

async function rpc(
	app: TiddlyPWASyncApp,
	body: Record<string, unknown>,
	extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const req = new Request('http://localhost/tid.dly', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			...(extraHeaders ?? {}),
		},
		body: JSON.stringify({ tiddlypwa: 1, ...body }),
	});
	const res = await app.handle(req);
	const json = (await res.json()) as Record<string, unknown>;
	return { status: res.status, json };
}

function fakeEncMeta(seed: number): { encMetaIv: string; encMetaCt: string } {
	const iv = new Uint8Array(12).fill(seed);
	const ct = new Uint8Array(32).fill(seed ^ 0xaa);
	return {
		encMetaIv: encodeBase64(iv),
		encMetaCt: encodeBase64(ct),
	};
}

Deno.test('SQLite v6 -> v7 migration creates wiki_devices, shared_tiddlers, and require_device_auth = 1', () => {
	const dir = Deno.makeTempDirSync();
	const dbPath = `${dir}/v6_upgrade.db`;
	try {
		// Create a genuine v6 database manually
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
				key_envelope_version INTEGER NOT NULL DEFAULT 0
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
			CREATE TABLE server_config (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT;
			CREATE TABLE push_subscriptions (
				token TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
				ua_hint TEXT, created_at INTEGER NOT NULL,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				PRIMARY KEY (token, endpoint)
			) STRICT;
			CREATE TABLE watcher_modules (
				token TEXT NOT NULL, watcher_id TEXT NOT NULL, code_hash TEXT NOT NULL, code_source TEXT NOT NULL,
				allowed_hosts TEXT NOT NULL, schedule_cron TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'UTC',
				watched_items TEXT NOT NULL, signature TEXT NOT NULL, state_json TEXT NOT NULL DEFAULT '{}',
				last_run_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				PRIMARY KEY (token, watcher_id)
			) STRICT;
			CREATE TABLE pending_watcher_patches (
				patch_id TEXT NOT NULL, token TEXT NOT NULL, watcher_id TEXT NOT NULL,
				patch_json TEXT NOT NULL, created_at INTEGER NOT NULL,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				PRIMARY KEY (token, patch_id)
			) STRICT;
			CREATE TABLE scheduled_notifications (
				token TEXT NOT NULL, schedule_id TEXT NOT NULL, trigger_at INTEGER NOT NULL,
				payload_json TEXT NOT NULL, target_endpoint TEXT, created_at INTEGER NOT NULL,
				FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
				PRIMARY KEY (token, schedule_id)
			) STRICT;
			INSERT INTO wikis (token, authcode, note) VALUES ('legacy-wiki-token-1234567890', 'auth-1', 'v6 wiki');
			PRAGMA user_version = 6;
		`);
		raw.close();

		const db = new SQLiteDatastore(dbPath);
		try {
			const ver = db.query<[number]>('PRAGMA user_version')[0][0];
			assertEquals(ver, 10);

			const wiki = db.getWiki('legacy-wiki-token-1234567890');
			assertExists(wiki);
			assertEquals(wiki.note, 'v6 wiki');
			assertEquals(wiki.require_device_auth, 1);

			const tables = db.query<[string]>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('wiki_devices', 'shared_tiddlers') ORDER BY name",
			).map((r) => r[0]);
			assertEquals(tables, ['shared_tiddlers', 'wiki_devices']);

			const indexes = db.query<[string]>(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_wiki_devices_token_active', 'idx_shared_tiddlers_token', 'idx_shared_tiddlers_expires') ORDER BY name",
			).map((r) => r[0]);
			assertEquals(indexes, [
				'idx_shared_tiddlers_expires',
				'idx_shared_tiddlers_token',
				'idx_wiki_devices_token_active',
			]);
		} finally {
			db.checkpointAndClose();
		}
	} finally {
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('Device RPCs: register, list, rename, zero-knowledge enforcement, and throttled last_seen_at', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'wiki-device-crud-123456789012345';
		const authcode = 'wiki-authcode-secret';
		db.createWiki(token);
		db.updateWikiAuthcode(token, authcode);

		// Rejects plaintext name/label (Zero-Knowledge invariant)
		const badZk = await rpc(app, {
			op: 'device_register',
			token,
			authcode,
			deviceId: 'dev_alpha_0001',
			deviceSecret: 'secret-alpha-0001-abcdef',
			name: 'My MacBook',
		});
		assertEquals(badZk.status, 400);
		assertEquals(badZk.json.error, 'EPROTO');

		// Register device with encrypted metadata
		const meta1 = fakeEncMeta(1);
		const reg1 = await rpc(app, {
			op: 'device_register',
			token,
			authcode,
			deviceId: 'dev_alpha_0001',
			deviceSecret: 'secret-alpha-0001-abcdef',
			...meta1,
			pushEndpoint: 'https://push.example.com/sub/alpha',
		});
		assertEquals(reg1.status, 200);
		assertEquals(reg1.json.ok, true);
		assertEquals(reg1.json.requireDeviceAuth, true);

		// List devices: returns opaque metadata, never exposes secret hash or raw push endpoint
		const listRes = await rpc(app, {
			op: 'device_list',
			token,
			authcode,
			deviceId: 'dev_alpha_0001',
			deviceSecret: 'secret-alpha-0001-abcdef',
		});
		assertEquals(listRes.status, 200);
		const devices = listRes.json.devices as Array<Record<string, unknown>>;
		assertEquals(devices.length, 1);
		assertEquals(devices[0].deviceId, 'dev_alpha_0001');
		assertEquals(devices[0].encMetaIv, meta1.encMetaIv);
		assertEquals(devices[0].encMetaCt, meta1.encMetaCt);
		assertEquals(devices[0].hasPush, true);
		assertEquals(devices[0].revokedAt, null);
		assertEquals(devices[0].device_secret_hash, undefined);
		assertEquals(devices[0].push_endpoint, undefined);

		// Rename rejects plaintext label
		const badRename = await rpc(app, {
			op: 'device_rename',
			token,
			authcode,
			deviceId: 'dev_alpha_0001',
			deviceSecret: 'secret-alpha-0001-abcdef',
			label: 'Plaintext',
			...fakeEncMeta(2),
		});
		assertEquals(badRename.status, 400);

		// Rename with new encrypted metadata succeeds
		const meta2 = fakeEncMeta(2);
		const renameRes = await rpc(app, {
			op: 'device_rename',
			token,
			authcode,
			deviceId: 'dev_alpha_0001',
			deviceSecret: 'secret-alpha-0001-abcdef',
			...meta2,
		});
		assertEquals(renameRes.status, 200);

		const listAfterRename = await rpc(app, {
			op: 'device_list',
			token,
			authcode,
			deviceId: 'dev_alpha_0001',
			deviceSecret: 'secret-alpha-0001-abcdef',
		});
		const renamed = (listAfterRename.json.devices as Array<Record<string, unknown>>)[0];
		assertEquals(renamed.encMetaIv, meta2.encMetaIv);
		assertEquals(renamed.encMetaCt, meta2.encMetaCt);

		// Throttled last_seen_at (5 min window)
		const initialRow = db.getWikiDevice(token, 'dev_alpha_0001')!;
		const t0 = initialRow.last_seen_at;
		assertEquals(db.touchWikiDeviceLastSeen(token, 'dev_alpha_0001', t0 + 60_000, 5 * 60 * 1000), false);
		assertEquals(db.getWikiDevice(token, 'dev_alpha_0001')!.last_seen_at, t0);
		assertEquals(db.touchWikiDeviceLastSeen(token, 'dev_alpha_0001', t0 + 5 * 60 * 1000, 5 * 60 * 1000), true);
		assertEquals(db.getWikiDevice(token, 'dev_alpha_0001')!.last_seen_at, t0 + 5 * 60 * 1000);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Device revoke: kills target SSE stream, deletes linked push subscription, enforces EDEVICEREVOKED', async () => {
	const { db, sseBroker, app } = makeApp();
	const abort1 = new AbortController();
	const abort2 = new AbortController();
	try {
		const token = 'wiki-device-revoke-1234567890123';
		const authcode = 'wiki-authcode-revoke';
		db.createWiki(token);
		db.updateWikiAuthcode(token, authcode);

		const dev1Id = 'dev_phone_lost01';
		const dev1Secret = 'secret-phone-lost-1234567890';
		const dev2Id = 'dev_laptop_keep1';
		const dev2Secret = 'secret-laptop-keep-1234567890';
		const push1 = 'https://push.example.com/sub/lost-phone';
		const push2 = 'https://push.example.com/sub/keep-laptop';

		// Insert push subscriptions for both devices
		db.upsertPushSubscription({ token, endpoint: push1, p256dh: 'k1', auth: 'a1', created_at: 1000 });
		db.upsertPushSubscription({ token, endpoint: push2, p256dh: 'k2', auth: 'a2', created_at: 1001 });

		// Register first device (0 active devices -> allowed without ticket)
		assertEquals(
			(await rpc(app, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev1Id,
				deviceSecret: dev1Secret,
				pushEndpoint: push1,
				...fakeEncMeta(10),
			})).status,
			200,
		);
		// Second device without pairing ticket must be rejected with 403 EPAIRINGREQUIRED
		const noTicketRes = await rpc(app, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev2Id,
			deviceSecret: dev2Secret,
			pushEndpoint: push2,
			...fakeEncMeta(20),
		});
		assertEquals(noTicketRes.status, 403);
		assertEquals(noTicketRes.json.error, 'EPAIRINGREQUIRED');

		// Active dev1 mints a single-use pairing ticket for dev2
		const ticketRes = await rpc(app, {
			op: 'create_pairing_ticket',
			token,
			authcode,
			deviceId: dev1Id,
			deviceSecret: dev1Secret,
		});
		assertEquals(ticketRes.status, 200);
		const pairingTicket = ticketRes.json.ticket as string;
		assertEquals(typeof pairingTicket, 'string');

		assertEquals(
			(await rpc(app, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev2Id,
				deviceSecret: dev2Secret,
				pairingTicket,
				pushEndpoint: push2,
				...fakeEncMeta(20),
			})).status,
			200,
		);

		// Replaying the same pairing ticket for a 3rd device must fail
		const replayRes = await rpc(app, {
			op: 'device_register',
			token,
			authcode,
			deviceId: 'dev_tablet_replay1',
			deviceSecret: 'secret-tablet-replay-12345678',
			pairingTicket,
		});
		assertEquals(replayRes.status, 403);
		assertEquals(replayRes.json.error, 'EPAIRINGREQUIRED');

		// Open SSE streams for both devices
		const sseResp1 = await app.handle(
			new Request('http://localhost/api/events', {
				method: 'GET',
				signal: abort1.signal,
				headers: {
					'x-tiddlypwa-token': token,
					'x-tiddlypwa-authcode': authcode,
					'x-tiddlypwa-device-id': dev1Id,
					'x-tiddlypwa-device-secret': dev1Secret,
				},
			}),
		);
		assertEquals(sseResp1.status, 200);
		const reader1 = sseResp1.body!.getReader();
		const firstChunk1 = await reader1.read();
		assertEquals(firstChunk1.done, false);

		const sseResp2 = await app.handle(
			new Request('http://localhost/api/events', {
				method: 'GET',
				signal: abort2.signal,
				headers: {
					'x-tiddlypwa-token': token,
					'x-tiddlypwa-authcode': authcode,
					'x-tiddlypwa-device-id': dev2Id,
					'x-tiddlypwa-device-secret': dev2Secret,
				},
			}),
		);
		assertEquals(sseResp2.status, 200);
		const reader2 = sseResp2.body!.getReader();
		const firstChunk2 = await reader2.read();
		assertEquals(firstChunk2.done, false);

		assertEquals(sseBroker.wikiConnectionCount(token), 2);
		assertEquals(sseBroker.isDeviceOnline(token, dev1Id), true);
		assertEquals(sseBroker.isDeviceOnline(token, dev2Id), true);

		// Revoke dev1 from dev2
		const revokeRes = await rpc(app, {
			op: 'device_revoke',
			token,
			authcode,
			deviceId: dev2Id,
			deviceSecret: dev2Secret,
			targetDeviceId: dev1Id,
		});
		assertEquals(revokeRes.status, 200);
		assertEquals(revokeRes.json.ok, true);
		assertEquals(revokeRes.json.pushDeleted, true);
		assertEquals(revokeRes.json.disconnectedSse, 1);

		// dev1 SSE stream closes immediately; dev2 remains connected
		const closedChunk1 = await reader1.read();
		assertEquals(closedChunk1.done, true);
		assertEquals(sseBroker.wikiConnectionCount(token), 1);
		assertEquals(sseBroker.isDeviceOnline(token, dev1Id), false);
		assertEquals(sseBroker.isDeviceOnline(token, dev2Id), true);

		// Linked push subscription for dev1 is deleted; dev2 remains intact
		const remainingSubs = db.listPushSubscriptions(token);
		assertEquals(remainingSubs.length, 1);
		assertEquals(remainingSubs[0].endpoint, push2);

		// Revoked dev1 receives 403 EDEVICEREVOKED on sync, verify_auth, device_register, and SSE
		const syncRevoked = await rpc(app, {
			op: 'sync_pull',
			token,
			authcode,
			deviceId: dev1Id,
			deviceSecret: dev1Secret,
			sinceSeq: 0,
		});
		assertEquals(syncRevoked.status, 403);
		assertEquals(syncRevoked.json.error, 'EDEVICEREVOKED');

		const verifyRevoked = await rpc(app, {
			op: 'verify_auth',
			token,
			authcode,
			deviceId: dev1Id,
			deviceSecret: dev1Secret,
		});
		assertEquals(verifyRevoked.status, 403);
		assertEquals(verifyRevoked.json.error, 'EDEVICEREVOKED');

		const reregRevoked = await rpc(app, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev1Id,
			deviceSecret: dev1Secret,
		});
		assertEquals(reregRevoked.status, 403);
		assertEquals(reregRevoked.json.error, 'EDEVICEREVOKED');

		const sseRevoked = await app.handle(
			new Request('http://localhost/api/events', {
				method: 'GET',
				headers: {
					'x-tiddlypwa-token': token,
					'x-tiddlypwa-authcode': authcode,
					'x-tiddlypwa-device-id': dev1Id,
					'x-tiddlypwa-device-secret': dev1Secret,
				},
			}),
		);
		assertEquals(sseRevoked.status, 403);
		assertEquals(((await sseRevoked.json()) as Record<string, unknown>).error, 'EDEVICEREVOKED');

		// Wrong deviceSecret for active dev2 also returns 403 EDEVICEREVOKED
		const wrongSecret = await rpc(app, {
			op: 'verify_auth',
			token,
			authcode,
			deviceId: dev2Id,
			deviceSecret: 'wrong-secret-0000000000000',
		});
		assertEquals(wrongSecret.status, 403);
		assertEquals(wrongSecret.json.error, 'EDEVICEREVOKED');

		// Active dev2 still syncs cleanly
		const syncOk = await rpc(app, {
			op: 'sync_pull',
			token,
			authcode,
			deviceId: dev2Id,
			deviceSecret: dev2Secret,
			sinceSeq: 0,
		});
		assertEquals(syncOk.status, 200);

		reader2.cancel().catch(() => {});
	} finally {
		abort1.abort();
		abort2.abort();
		app.shutdown();
		db.close();
	}
});

Deno.test('Device auth is unconditionally enforced for sync, SSE, and RPCs while allowing onboarding via device_register and verify_auth', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'wiki-device-policy-1234567890123';
		const authcode = 'wiki-authcode-policy';
		db.createWiki(token);
		db.updateWikiAuthcode(token, authcode);

		// Unregistered client without deviceId is rejected on sync with 403 EDEVICEREVOKED
		const unregSync = await rpc(app, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(unregSync.status, 403);
		assertEquals(unregSync.json.error, 'EDEVICEREVOKED');

		// Legacy device_set_policy op is rejected as unknown (400 EPROTO)
		const deprecatedPolicyOp = await rpc(app, {
			op: 'device_set_policy',
			token,
			authcode,
			requireDeviceAuth: false,
		});
		assertEquals(deprecatedPolicyOp.status, 400);
		assertEquals(deprecatedPolicyOp.json.error, 'EPROTO');

		// verify_auth succeeds during initial device onboarding before device_register
		const onboardingVerify = await rpc(app, {
			op: 'verify_auth',
			token,
			authcode,
			deviceId: 'dev_onboarding_1',
			deviceSecret: 'secret-onboarding-1-abcdef',
		});
		assertEquals(onboardingVerify.status, 200);

		// Register device
		const devId = 'dev_primary_0001';
		const devSecret = 'secret-primary-0001-abcdef';
		const regRes = await rpc(app, {
			op: 'device_register',
			token,
			authcode,
			deviceId: devId,
			deviceSecret: devSecret,
		});
		assertEquals(regRes.status, 200);
		assertEquals(regRes.json.requireDeviceAuth, true);

		// Client without deviceId is rejected with 403 EDEVICEREVOKED on sync & SSE
		const missingDevSync = await rpc(app, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(missingDevSync.status, 403);
		assertEquals(missingDevSync.json.error, 'EDEVICEREVOKED');

		const missingDevSse = await app.handle(
			new Request('http://localhost/api/events', {
				method: 'GET',
				headers: {
					'x-tiddlypwa-token': token,
					'x-tiddlypwa-authcode': authcode,
				},
			}),
		);
		assertEquals(missingDevSse.status, 403);
		assertEquals(((await missingDevSse.json()) as Record<string, unknown>).error, 'EDEVICEREVOKED');

		// Unregistered deviceId is also rejected on sync & device_list
		const unknownSync = await rpc(app, {
			op: 'sync_pull',
			token,
			authcode,
			deviceId: 'dev_unknown_9999',
			deviceSecret: 'secret-unknown-9999-abcdef',
			sinceSeq: 0,
		});
		assertEquals(unknownSync.status, 403);
		assertEquals(unknownSync.json.error, 'EDEVICEREVOKED');

		// Registered device succeeds on sync & verify_auth
		const regSyncOk = await rpc(app, {
			op: 'sync_pull',
			token,
			authcode,
			deviceId: devId,
			deviceSecret: devSecret,
			sinceSeq: 0,
		});
		assertEquals(regSyncOk.status, 200);

		const regVerifyOk = await rpc(app, {
			op: 'verify_auth',
			token,
			authcode,
			deviceId: devId,
			deviceSecret: devSecret,
		});
		assertEquals(regVerifyOk.status, 200);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('shared_tiddlers SQLite CRUD: createShare, getShareMeta, atomic burn-after-read, listShares, revokeShare, pruneExpiredShares', () => {
	const db = new SQLiteDatastore(':memory:');
	try {
		const tokenA = 'wiki-share-a-1234567890123456789';
		const tokenB = 'wiki-share-b-1234567890123456789';
		db.createWiki(tokenA);
		db.createWiki(tokenB);

		const now = 1_800_000_000_000;
		const iv = new Uint8Array(12).fill(7);
		const ct = new Uint8Array(64).fill(9);
		const metaIv = new Uint8Array(12).fill(3);
		const metaCt = new Uint8Array(24).fill(5);

		// 1. Burn-after-read (max_views = 1)
		const createBurn = db.createShare({
			share_id: 'share-burn-1',
			token: tokenA,
			iv,
			ct,
			meta_iv: metaIv,
			meta_ct: metaCt,
			created_at: now,
			expires_at: now + 3600_000,
			max_views: 1,
		});
		assertEquals(createBurn, { ok: true });

		// Duplicate share_id rejected
		assertEquals(
			db.createShare({
				share_id: 'share-burn-1',
				token: tokenA,
				iv,
				ct,
				created_at: now,
				expires_at: now + 3600_000,
				max_views: 1,
			}),
			{ ok: false, reason: 'duplicate' },
		);

		// getShareMeta does NOT return ciphertext and does NOT consume a view
		const meta = db.getShareMeta('share-burn-1');
		assertExists(meta);
		assertEquals(meta.views_used, 0);
		assertEquals(meta.max_views, 1);
		assertEquals(meta.size_bytes, ct.byteLength);
		assertEquals((meta as unknown as Record<string, unknown>).ct, undefined);

		// First fetchAndConsumeShare succeeds and burns the share atomically
		const consumed1 = db.fetchAndConsumeShare('share-burn-1', now + 1000);
		assertEquals(consumed1.ok, true);
		if (consumed1.ok) {
			assertEquals(consumed1.burned, true);
			assertEquals(consumed1.remainingViews, 0);
			assertEquals(consumed1.share.views_used, 1);
			assertEquals(consumed1.share.ct.byteLength, 64);
		}

		// Second fetchAndConsumeShare returns not_found because burned row was deleted
		const consumed2 = db.fetchAndConsumeShare('share-burn-1', now + 2000);
		assertEquals(consumed2, { ok: false, reason: 'not_found' });

		// 2. Multi-view share (max_views = 2)
		assertEquals(
			db.createShare({
				share_id: 'share-two-views',
				token: tokenA,
				iv,
				ct,
				created_at: now,
				expires_at: now + 3600_000,
				max_views: 2,
			}),
			{ ok: true },
		);
		const mv1 = db.fetchAndConsumeShare('share-two-views', now + 1000);
		assertEquals(mv1.ok, true);
		if (mv1.ok) {
			assertEquals(mv1.remainingViews, 1);
			assertEquals(mv1.burned, false);
		}
		const mv2 = db.fetchAndConsumeShare('share-two-views', now + 2000);
		assertEquals(mv2.ok, true);
		if (mv2.ok) {
			assertEquals(mv2.remainingViews, 0);
			assertEquals(mv2.burned, true);
		}
		assertEquals(db.fetchAndConsumeShare('share-two-views', now + 3000), { ok: false, reason: 'not_found' });

		// 3. Unlimited share + listShares + cross-wiki revoke guard
		assertEquals(
			db.createShare({
				share_id: 'share-unlim',
				token: tokenA,
				iv,
				ct,
				meta_iv: metaIv,
				meta_ct: metaCt,
				created_at: now,
				expires_at: now + 7200_000,
				max_views: null,
			}),
			{ ok: true },
		);
		const u1 = db.fetchAndConsumeShare('share-unlim', now + 1000);
		assertEquals(u1.ok, true);
		if (u1.ok) {
			assertEquals(u1.remainingViews, null);
			assertEquals(u1.burned, false);
		}
		assertEquals(db.listShares(tokenA, now + 1000).length, 1);
		assertEquals(db.revokeShare(tokenB, 'share-unlim'), false);
		assertEquals(db.revokeShare(tokenA, 'share-unlim'), true);
		assertEquals(db.listShares(tokenA, now + 1000).length, 0);

		// 4. Expired share + pruneExpiredShares
		assertEquals(
			db.createShare({
				share_id: 'share-expiring-1',
				token: tokenA,
				iv,
				ct,
				created_at: now,
				expires_at: now + 1000,
				max_views: null,
			}),
			{ ok: true },
		);
		assertEquals(
			db.createShare({
				share_id: 'share-expiring-2',
				token: tokenA,
				iv,
				ct,
				created_at: now,
				expires_at: now + 2000,
				max_views: null,
			}),
			{ ok: true },
		);
		assertEquals(db.fetchAndConsumeShare('share-expiring-1', now + 1500), { ok: false, reason: 'expired' });
		assertEquals(db.pruneExpiredShares(now + 5000), 1);
		assertEquals(db.getShareMeta('share-expiring-2'), undefined);
	} finally {
		db.close();
	}
});
