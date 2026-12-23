import { assertEquals, assertExists } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { DatabaseSync } from 'node:sqlite';
import { TiddlyPWASyncApp } from './app.ts';
import { SQLiteDatastore } from './sqlite.ts';
import { resetPairingRateLimiterForTest } from './routes/pairing.ts';
import { buildTestDeviceHeaders, createTestDeviceIdentity, postSignedRpc } from './test_device_helper.ts';
import {
	decryptPairingPayload,
	derivePairingKeyAndSas,
	encryptPairingPayload,
	generateEphemeralEcdhKeyPair,
} from '../src/client/crypto/device-proof.ts';

function makeApp() {
	const db = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(db, '', '', '', 'mailto:noreply@example.com', {
		sseHeartbeatMs: 0,
	});
	app.resolveDnsFn = (host, type) =>
		Promise.resolve(type === 'A' && host === 'push.example.com' ? ['93.184.216.34'] : []);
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
			assertEquals(ver, 14);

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

Deno.test('Device RPCs: register (ECDSA P-256), list, rename, zero-knowledge enforcement, and throttled last_seen_at', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'wiki-device-crud-123456789012345';
		const authcode = 'wiki-authcode-secret';
		db.createWiki(token);
		db.updateWikiAuthcode(token, authcode);

		// Legacy deviceSecret without PoP returns 426 EUPGRADEREQUIRED
		const legacyReg = await rpc(app, {
			op: 'device_register',
			token,
			authcode,
			deviceId: 'dev_legacy_0001',
			deviceSecret: 'secret-legacy-0001-abcdef',
		});
		assertEquals(legacyReg.status, 426);
		assertEquals(legacyReg.json.error, 'EUPGRADEREQUIRED');

		const dev1 = await createTestDeviceIdentity('dev_alpha_0001');

		// Rejects plaintext name/label (Zero-Knowledge invariant)
		const badZk = await postSignedRpc(app, dev1, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev1.deviceId,
			publicKey: dev1.publicKey,
			name: 'My MacBook',
		});
		assertEquals(badZk.status, 400);
		assertEquals((await badZk.json()).error, 'EPROTO');

		// Register device with encrypted metadata + ECDSA P-256 SPKI public key
		const meta1 = fakeEncMeta(1);
		const reg1 = await postSignedRpc(app, dev1, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev1.deviceId,
			publicKey: dev1.publicKey,
			vaultAdminKey: dev1.vaultAdminKey,
			...meta1,
			pushEndpoint: 'https://push.example.com/sub/alpha',
		});
		assertEquals(reg1.status, 200);
		const reg1Json = await reg1.json();
		assertEquals(reg1Json.ok, true);
		assertEquals(reg1Json.requireDeviceAuth, true);

		// List devices: returns opaque metadata, never exposes raw push endpoint
		const listRes = await postSignedRpc(app, dev1, {
			op: 'device_list',
			token,
			authcode,
		});
		assertEquals(listRes.status, 200);
		const listJson = await listRes.json();
		const devices = listJson.devices as Array<Record<string, unknown>>;
		assertEquals(devices.length, 1);
		assertEquals(devices[0].deviceId, 'dev_alpha_0001');
		assertEquals(devices[0].encMetaIv, meta1.encMetaIv);
		assertEquals(devices[0].encMetaCt, meta1.encMetaCt);
		assertEquals(devices[0].hasPush, true);
		assertEquals(devices[0].revokedAt, null);
		assertEquals(devices[0].push_endpoint, undefined);

		// Rename rejects plaintext label
		const badRename = await postSignedRpc(app, dev1, {
			op: 'device_rename',
			token,
			authcode,
			label: 'Plaintext',
			...fakeEncMeta(2),
		});
		assertEquals(badRename.status, 400);

		// Rename with new encrypted metadata succeeds
		const meta2 = fakeEncMeta(2);
		const renameRes = await postSignedRpc(app, dev1, {
			op: 'device_rename',
			token,
			authcode,
			...meta2,
		});
		assertEquals(renameRes.status, 200);

		const listAfterRename = await postSignedRpc(app, dev1, {
			op: 'device_list',
			token,
			authcode,
		});
		const renamed = ((await listAfterRename.json()).devices as Array<Record<string, unknown>>)[0];
		assertEquals(renamed.encMetaIv, meta2.encMetaIv);
		assertEquals(renamed.encMetaCt, meta2.encMetaCt);

		// Clock skew -> 401 ETIMESYNC with x-server-time header
		const skewResp = await postSignedRpc(
			app,
			dev1,
			{ op: 'device_list', token, authcode },
			{ iatOffsetSec: -300 },
		);
		assertEquals(skewResp.status, 401);
		assertEquals((await skewResp.json()).error, 'ETIMESYNC');
		assertExists(skewResp.headers.get('x-server-time'));

		// Replay of identical signed PoP header -> 401 EREPLAY
		const bodyStr = JSON.stringify({ tiddlypwa: 1, op: 'device_list', token, authcode });
		const { headers: replayHeaders } = await buildTestDeviceHeaders(dev1, {
			method: 'POST',
			pathname: '/tid.dly',
			op: 'device_list',
			bodyStr,
		});
		const r1 = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...replayHeaders },
				body: bodyStr,
			}),
		);
		assertEquals(r1.status, 200);
		const r2 = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...replayHeaders },
				body: bodyStr,
			}),
		);
		assertEquals(r2.status, 401);
		assertEquals((await r2.json()).error, 'EREPLAY');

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

Deno.test('Device revoke: kills target SSE stream, deletes push sub, enforces EDEVICEREVOKED & step-up Remote Wipe', async () => {
	const { db, sseBroker, app } = makeApp();
	const abort1 = new AbortController();
	const abort2 = new AbortController();
	try {
		const token = 'wiki-device-revoke-1234567890123';
		const authcode = 'wiki-authcode-revoke';
		db.createWiki(token);
		db.updateWikiAuthcode(token, authcode);

		const dev1 = await createTestDeviceIdentity('dev_phone_lost01');
		const dev2 = await createTestDeviceIdentity('dev_laptop_keep1', dev1.vaultAdminKey);
		const dev3 = await createTestDeviceIdentity('dev_tablet_replay1', dev1.vaultAdminKey);
		const push1 = 'https://push.example.com/sub/lost-phone';
		const push2 = 'https://push.example.com/sub/keep-laptop';

		db.upsertPushSubscription({ token, endpoint: push1, p256dh: 'k1', auth: 'a1', created_at: 1000 });
		db.upsertPushSubscription({ token, endpoint: push2, p256dh: 'k2', auth: 'a2', created_at: 1001 });

		// Register first device (0 active devices -> allowed without ticket)
		assertEquals(
			(await postSignedRpc(app, dev1, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev1.deviceId,
				publicKey: dev1.publicKey,
				vaultAdminKey: dev1.vaultAdminKey,
				pushEndpoint: push1,
				...fakeEncMeta(10),
			})).status,
			200,
		);
		// Second device without pairing ticket must be rejected with 403 EPAIRINGREQUIRED
		const noTicketRes = await postSignedRpc(app, dev2, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev2.deviceId,
			publicKey: dev2.publicKey,
			pushEndpoint: push2,
			...fakeEncMeta(20),
		});
		assertEquals(noTicketRes.status, 403);
		assertEquals((await noTicketRes.json()).error, 'EPAIRINGREQUIRED');

		// Active dev1 mints a single-use pairing ticket for dev2
		const ticketRes = await postSignedRpc(app, dev1, {
			op: 'create_pairing_ticket',
			token,
			authcode,
		});
		assertEquals(ticketRes.status, 200);
		const pairingTicket = (await ticketRes.json()).ticket as string;

		assertEquals(
			(await postSignedRpc(app, dev2, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev2.deviceId,
				publicKey: dev2.publicKey,
				pairingTicket,
				pushEndpoint: push2,
				...fakeEncMeta(20),
			})).status,
			200,
		);

		// Replaying the same pairing ticket for a 3rd device must fail
		const replayRes = await postSignedRpc(app, dev3, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev3.deviceId,
			publicKey: dev3.publicKey,
			pairingTicket,
		});
		assertEquals(replayRes.status, 403);
		assertEquals((await replayRes.json()).error, 'EPAIRINGREQUIRED');

		// Open SSE streams for both devices
		const { headers: sseH1 } = await buildTestDeviceHeaders(dev1, {
			method: 'GET',
			pathname: '/api/events',
			op: 'sse',
		});
		const sseResp1 = await app.handle(
			new Request('http://localhost/api/events', {
				method: 'GET',
				signal: abort1.signal,
				headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': authcode, ...sseH1 },
			}),
		);
		assertEquals(sseResp1.status, 200);
		const reader1 = sseResp1.body!.getReader();
		assertEquals((await reader1.read()).done, false);

		const { headers: sseH2 } = await buildTestDeviceHeaders(dev2, {
			method: 'GET',
			pathname: '/api/events',
			op: 'sse',
		});
		const sseResp2 = await app.handle(
			new Request('http://localhost/api/events', {
				method: 'GET',
				signal: abort2.signal,
				headers: { 'x-tiddlypwa-token': token, 'x-tiddlypwa-authcode': authcode, ...sseH2 },
			}),
		);
		assertEquals(sseResp2.status, 200);
		const reader2 = sseResp2.body!.getReader();
		assertEquals((await reader2.read()).done, false);

		// Revoke & Remote Wipe WITHOUT step-up proof -> 403 ESTEPUPREQUIRED
		const wipeNoStepUp = await postSignedRpc(app, dev2, {
			op: 'device_revoke',
			token,
			authcode,
			targetDeviceId: dev1.deviceId,
			wipeRequested: true,
		});
		assertEquals(wipeNoStepUp.status, 403);
		assertEquals((await wipeNoStepUp.json()).error, 'ESTEPUPREQUIRED');

		// Revoke & Remote Wipe WITH step-up proof -> 200
		const revokeRes = await postSignedRpc(
			app,
			dev2,
			{
				op: 'device_revoke',
				token,
				authcode,
				targetDeviceId: dev1.deviceId,
				wipeRequested: true,
			},
			{ includeStepUp: true },
		);
		assertEquals(revokeRes.status, 200);
		const revokeJson = await revokeRes.json();
		assertEquals(revokeJson.ok, true);
		assertEquals(revokeJson.wipeRequested, true);
		assertEquals(revokeJson.pushDeleted, true);
		assertEquals(revokeJson.disconnectedSse, 1);

		// dev1 SSE stream closes immediately; dev2 remains connected
		assertEquals((await reader1.read()).done, true);
		assertEquals(sseBroker.wikiConnectionCount(token), 1);
		assertEquals(sseBroker.isDeviceOnline(token, dev1.deviceId), false);
		assertEquals(sseBroker.isDeviceOnline(token, dev2.deviceId), true);

		// Linked push subscription for dev1 is deleted; dev2 remains intact
		const remainingSubs = db.listPushSubscriptions(token);
		assertEquals(remainingSubs.length, 1);
		assertEquals(remainingSubs[0].endpoint, push2);

		// Revoked dev1 receives 403 EDEVICEREVOKED with wipeRequested: true
		const syncRevoked = await postSignedRpc(app, dev1, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(syncRevoked.status, 403);
		assertEquals(await syncRevoked.json(), { error: 'EDEVICEREVOKED', wipeRequested: true });

		// Active dev2 still syncs cleanly
		const syncOk = await postSignedRpc(app, dev2, {
			op: 'sync_pull',
			token,
			authcode,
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

Deno.test('Device auth splits EDEVICEUNREGISTERED from EDEVICEREVOKED and rejects legacy deviceSecret with 426', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'wiki-device-policy-1234567890123';
		const authcode = 'wiki-authcode-policy';
		db.createWiki(token);
		db.updateWikiAuthcode(token, authcode);

		// Unregistered client without device proof gets 403 EDEVICEUNREGISTERED
		const unregSync = await rpc(app, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(unregSync.status, 403);
		assertEquals(unregSync.json.error, 'EDEVICEUNREGISTERED');

		// Legacy deviceSecret header gets 426 EUPGRADEREQUIRED
		const legacySync = await rpc(
			app,
			{ op: 'sync_pull', token, authcode, sinceSeq: 0 },
			{ 'x-tiddlypwa-device-id': 'dev_old', 'x-tiddlypwa-device-secret': 'old-secret-1234567890' },
		);
		assertEquals(legacySync.status, 426);
		assertEquals(legacySync.json.error, 'EUPGRADEREQUIRED');

		// verify_auth succeeds during onboarding before device_register
		const dev = await createTestDeviceIdentity('dev_primary_0001');
		const onboardingVerify = await postSignedRpc(app, dev, {
			op: 'verify_auth',
			token,
			authcode,
		});
		assertEquals(onboardingVerify.status, 200);

		// Register device
		const regRes = await postSignedRpc(app, dev, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev.deviceId,
			publicKey: dev.publicKey,
			vaultAdminKey: dev.vaultAdminKey,
		});
		assertEquals(regRes.status, 200);

		// Unknown registered deviceId gets 403 EDEVICEUNREGISTERED
		const unknownDev = await createTestDeviceIdentity('dev_unknown_9999');
		const unknownSync = await postSignedRpc(app, unknownDev, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(unknownSync.status, 403);
		assertEquals((await unknownSync.json()).error, 'EDEVICEUNREGISTERED');

		// Registered device succeeds on sync
		const regSyncOk = await postSignedRpc(app, dev, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(regSyncOk.status, 200);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Deploy 2 E2EE ECDH Pairing: Flow A (QR/Code) and Flow B (pull-only), step-up enforcement, and burn-on-read', async () => {
	resetPairingRateLimiterForTest();
	const { db, app } = makeApp();
	try {
		const token = 'wiki-ecdh-pair-1234567890123456789012345678';
		const halftoken = token.slice(0, 22);
		const authcode = 'ecdh-authcode';
		db.createWiki(token);
		db.updateWikiAuthcode(token, authcode);

		const devA = await createTestDeviceIdentity('dev_trusted_a_01');
		assertEquals(
			(await postSignedRpc(app, devA, {
				op: 'device_register',
				token,
				authcode,
				deviceId: devA.deviceId,
				publicKey: devA.publicKey,
				vaultAdminKey: devA.vaultAdminKey,
			})).status,
			200,
		);

		// --- Flow A: Trusted Device A initiates -> Device B claims -> Device A approves with DEK (step-up) ---
		const ephA = await generateEphemeralEcdhKeyPair();
		const initResp = await postSignedRpc(app, devA, {
			op: 'pairing_init',
			token,
			authcode,
			ephPubA: ephA.publicKeySpkiB64,
		});
		assertEquals(initResp.status, 200);
		const initJson = await initResp.json();
		const sessionId = initJson.sessionId as string;
		const qrSec = 'test-qr-secret-12345678';

		const devB = await createTestDeviceIdentity('dev_new_mobile_b1');
		const ephB = await generateEphemeralEcdhKeyPair();
		const claimResp = await rpc(app, {
			op: 'pairing_claim',
			halftoken,
			sessionId,
			deviceIdB: devB.deviceId,
			devicePubB: devB.publicKey,
			ephPubB: ephB.publicKeySpkiB64,
			deviceHint: 'Pixel PWA',
		});
		assertEquals(claimResp.status, 200);
		assertEquals(claimResp.json.ephPubA, ephA.publicKeySpkiB64);

		// Both sides derive identical 6-digit SAS and AES-GCM key
		const sideA = await derivePairingKeyAndSas({
			myPrivateKey: ephA.keyPair.privateKey,
			peerPublicKeySpkiB64: ephB.publicKeySpkiB64,
			sessionId,
			qrSecretB64: qrSec,
		});
		const sideB = await derivePairingKeyAndSas({
			myPrivateKey: ephB.keyPair.privateKey,
			peerPublicKeySpkiB64: ephA.publicKeySpkiB64,
			sessionId,
			qrSecretB64: qrSec,
		});
		assertEquals(sideA.sasCode, sideB.sasCode);

		const aad = `${sessionId}:${devB.deviceId}:${devB.publicKey}`;
		const encPayload = await encryptPairingPayload(sideA.aesKey, aad, {
			wikiToken: token,
			dek: 'base64-root-dek-32-bytes',
		});

		// Approving with DEK WITHOUT step-up proof -> 403 ESTEPUPREQUIRED
		const noStepUpApprove = await postSignedRpc(app, devA, {
			op: 'pairing_approve',
			token,
			authcode,
			sessionId,
			encPayload,
			hasDekPayload: true,
		});
		assertEquals(noStepUpApprove.status, 403);
		assertEquals((await noStepUpApprove.json()).error, 'ESTEPUPREQUIRED');

		// Approving with DEK WITH step-up proof -> 200 and registers devB
		const approveResp = await postSignedRpc(
			app,
			devA,
			{
				op: 'pairing_approve',
				token,
				authcode,
				sessionId,
				encPayload,
				hasDekPayload: true,
			},
			{ includeStepUp: true },
		);
		assertEquals(approveResp.status, 200);

		// Unauthenticated pairing_complete must be rejected without consuming the session
		const unauthComplete = await rpc(app, {
			op: 'pairing_complete',
			halftoken,
			sessionId,
			deviceIdB: devB.deviceId,
		});
		assertEquals(unauthComplete.status, 401);

		// Device B completes with its PoP signature and decrypts payload (burn-on-read!)
		const complete1Resp = await postSignedRpc(app, devB, {
			op: 'pairing_complete',
			halftoken,
			sessionId,
			deviceIdB: devB.deviceId,
		});
		assertEquals(complete1Resp.status, 200);
		const complete1Json = await complete1Resp.json();
		assertEquals(complete1Json.status, 'approved');
		const decrypted = await decryptPairingPayload(sideB.aesKey, aad, complete1Json.encPayload as string);
		assertEquals(decrypted.wikiToken, token);
		assertEquals(decrypted.dek, 'base64-root-dek-32-bytes');

		// Burn-on-read: second complete returns 404
		const complete2Resp = await postSignedRpc(app, devB, {
			op: 'pairing_complete',
			halftoken,
			sessionId,
			deviceIdB: devB.deviceId,
		});
		assertEquals(complete2Resp.status, 404);

		// Device B can now sync immediately using its new ECDSA P-256 identity!
		const devBSync = await postSignedRpc(app, devB, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(devBSync.status, 200);

		// --- Flow B: New Device C initiates (pull-only) -> Device A looks up by shortCode and approves device-only ---
		const devC = await createTestDeviceIdentity('dev_firefox_c1');
		const ephC = await generateEphemeralEcdhKeyPair();
		const reqC = await rpc(app, {
			op: 'pairing_request_create',
			halftoken,
			deviceIdB: devC.deviceId,
			devicePubB: devC.publicKey,
			ephPubB: ephC.publicKeySpkiB64,
			deviceHint: 'Firefox on Linux',
		});
		assertEquals(reqC.status, 200);
		const codeC = reqC.json.shortCode as string;
		const sessionIdC = reqC.json.sessionId as string;

		const statusC = await postSignedRpc(app, devA, {
			op: 'pairing_status',
			token,
			authcode,
			shortCode: codeC,
		});
		assertEquals(statusC.status, 200);
		const statusCJson = await statusC.json();
		assertEquals(statusCJson.deviceIdB, devC.deviceId);
		assertEquals(statusCJson.deviceHint, 'Firefox on Linux');

		const ephA2 = await generateEphemeralEcdhKeyPair();
		const sideA2 = await derivePairingKeyAndSas({
			myPrivateKey: ephA2.keyPair.privateKey,
			peerPublicKeySpkiB64: ephC.publicKeySpkiB64,
			sessionId: sessionIdC,
		});
		const encC = await encryptPairingPayload(sideA2.aesKey, `${sessionIdC}:${devC.deviceId}:${devC.publicKey}`, {
			wikiToken: token,
		});
		// Device-only approval (hasDekPayload: false) works without step-up
		const approveC = await postSignedRpc(app, devA, {
			op: 'pairing_approve',
			token,
			authcode,
			sessionId: sessionIdC,
			ephPubA: ephA2.publicKeySpkiB64,
			encPayload: encC,
			hasDekPayload: false,
		});
		assertEquals(approveC.status, 200);

		const completeCResp = await postSignedRpc(app, devC, {
			op: 'pairing_complete',
			halftoken,
			sessionId: sessionIdC,
			deviceIdB: devC.deviceId,
		});
		assertEquals(completeCResp.status, 200);
		const completeCJson = await completeCResp.json();
		assertEquals(completeCJson.status, 'approved');
		assertEquals(completeCJson.ephPubA, ephA2.publicKeySpkiB64);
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
