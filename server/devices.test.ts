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
			assertEquals(ver, 15);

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

		// Active dev1 mints a single-use pairing ticket for dev2 (requires vault-admin step-up)
		const ticketRes = await postSignedRpc(app, dev1, {
			op: 'create_pairing_ticket',
			token,
			authcode,
		}, { includeStepUp: true });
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
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		const authcode = 'ecdh-authcode';
		db.createWiki(token);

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
		// Device-only approval (hasDekPayload: false) requires vault-admin step-up
		const approveC = await postSignedRpc(app, devA, {
			op: 'pairing_approve',
			token,
			authcode,
			sessionId: sessionIdC,
			ephPubA: ephA2.publicKeySpkiB64,
			encPayload: encC,
			hasDekPayload: false,
		}, { includeStepUp: true });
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

Deno.test('verify_auth reports deviceRevoked instead of 403 EDEVICEREVOKED and preserves EAUTH / htu checks', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'wiki-verify-revoked-1234567890123456789012';
		const authcode = 'verify-revoked-authcode';
		db.createWiki(token);

		const devA = await createTestDeviceIdentity('dev_verify_a_001');
		const devB = await createTestDeviceIdentity('dev_verify_b_002');
		for (const dev of [devA, devB]) {
			const reg = await postSignedRpc(app, dev, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev.deviceId,
				publicKey: dev.publicKey,
				vaultAdminKey: dev.vaultAdminKey,
				...(dev === devB ? { pairingTicket: app.mintPairingTicket(token).ticket } : {}),
			});
			assertEquals(reg.status, 200);
		}

		// Revoke devB without remote wipe (targeting another device requires vault-admin step-up)
		const revokeRes = await postSignedRpc(app, devA, {
			op: 'device_revoke',
			token,
			authcode,
			targetDeviceId: devB.deviceId,
		}, { includeStepUp: true });
		assertEquals(revokeRes.status, 200);

		// verify_auth from revoked devB with correct authcode must return 200 + deviceRevoked: true
		const verifyRevoked = await postSignedRpc(app, devB, {
			op: 'verify_auth',
			token,
			authcode,
		});
		assertEquals(verifyRevoked.status, 200);
		assertExists(verifyRevoked.headers.get('x-server-time'));
		const verifyRevokedJson = await verifyRevoked.json();
		assertEquals(verifyRevokedJson.ok, true);
		assertEquals(verifyRevokedJson.deviceRegistered, false);
		assertEquals(verifyRevokedJson.pairingRequired, true);
		assertEquals(verifyRevokedJson.deviceRevoked, true);
		assertEquals(verifyRevokedJson.wipeRequested, false);

		// Wrong authcode from revoked devB must STILL fail with 401 EAUTH
		const wrongAuth = await postSignedRpc(app, devB, {
			op: 'verify_auth',
			token,
			authcode: 'wrong-authcode',
		});
		assertEquals(wrongAuth.status, 401);
		assertEquals((await wrongAuth.json()).error, 'EAUTH');

		// Revoke with wipeRequested: true propagates wipeRequested: true
		db.revokeWikiDevice(token, devB.deviceId, Date.now(), true);
		const verifyWiped = await postSignedRpc(app, devB, {
			op: 'verify_auth',
			token,
			authcode,
		});
		assertEquals(verifyWiped.status, 200);
		const verifyWipedJson = await verifyWiped.json();
		assertEquals(verifyWipedJson.deviceRevoked, true);
		assertEquals(verifyWipedJson.wipeRequested, true);

		// Active device with mismatched ECDSA keypair for same deviceId -> 200 deviceRevoked: true
		const spoofedKeySameId = await createTestDeviceIdentity(devA.deviceId, devA.vaultAdminKey);
		const mismatchKeyRes = await postSignedRpc(app, spoofedKeySameId, {
			op: 'verify_auth',
			token,
			authcode,
		});
		assertEquals(mismatchKeyRes.status, 200);
		const mismatchKeyJson = await mismatchKeyRes.json();
		assertEquals(mismatchKeyJson.deviceRevoked, true);
		assertEquals(mismatchKeyJson.deviceRegistered, false);

		// Active device with mismatched htu (proxy path misconfiguration) must NOT be conflated with deviceRevoked
		const bodyStr = JSON.stringify({ tiddlypwa: 1, op: 'verify_auth', token, authcode });
		const { headers: wrongHtuHeaders } = await buildTestDeviceHeaders(devA, {
			method: 'POST',
			pathname: '/wrong-prefix/tid.dly',
			op: 'verify_auth',
			bodyStr,
		});
		const wrongHtuRes = await app.handle(
			new Request('http://localhost/tid.dly', {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...wrongHtuHeaders },
				body: bodyStr,
			}),
		);
		assertEquals(wrongHtuRes.status, 403);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('GET bootstrap.json signed device probe reports active/revoked/timesync with zero existence oracle', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'wiki-bootstrap-probe-123456789012345678901';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		const authcode = 'bootstrap-probe-authcode';
		db.createWiki(token);

		const devA = await createTestDeviceIdentity('dev_probe_a_0001');
		const devB = await createTestDeviceIdentity('dev_probe_b_0002');
		for (const dev of [devA, devB]) {
			const reg = await postSignedRpc(app, dev, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev.deviceId,
				publicKey: dev.publicKey,
				vaultAdminKey: dev.vaultAdminKey,
				...(dev === devB ? { pairingTicket: app.mintPairingTicket(token).ticket } : {}),
			});
			assertEquals(reg.status, 200);
		}
		db.revokeWikiDevice(token, devB.deviceId, Date.now(), true);

		const bootPath = `/${halftoken}/bootstrap.json`;
		const bootUrl = `http://localhost${bootPath}`;

		// 1. Active device -> deviceStatus: 'active' + x-server-time
		const { headers: hActive } = await buildTestDeviceHeaders(devA, {
			method: 'GET',
			pathname: bootPath,
			op: 'bootstrap',
		});
		const activeRes = await app.handle(new Request(bootUrl, { method: 'GET', headers: hActive }));
		assertEquals(activeRes.status, 200);
		assertExists(activeRes.headers.get('x-server-time'));
		const activeJson = await activeRes.json();
		assertEquals(activeJson.deviceStatus, 'active');

		// 2. Revoked device -> deviceStatus: 'revoked' + deviceWipeRequested: true
		const { headers: hRevoked } = await buildTestDeviceHeaders(devB, {
			method: 'GET',
			pathname: bootPath,
			op: 'bootstrap',
		});
		const revokedRes = await app.handle(new Request(bootUrl, { method: 'GET', headers: hRevoked }));
		assertEquals(revokedRes.status, 200);
		const revokedJson = await revokedRes.json();
		assertEquals(revokedJson.deviceStatus, 'revoked');
		assertEquals(revokedJson.deviceWipeRequested, true);

		// 3. Unknown / unregistered device -> deviceStatus omitted
		const devUnknown = await createTestDeviceIdentity('dev_probe_unknown');
		const { headers: hUnknown } = await buildTestDeviceHeaders(devUnknown, {
			method: 'GET',
			pathname: bootPath,
			op: 'bootstrap',
		});
		const unknownRes = await app.handle(new Request(bootUrl, { method: 'GET', headers: hUnknown }));
		assertEquals(unknownRes.status, 200);
		const unknownJson = await unknownRes.json();
		assertEquals('deviceStatus' in unknownJson, false);

		// 4. Forged keypair claiming devB's deviceId -> deviceStatus omitted (zero oracle)
		const forgedDevB = await createTestDeviceIdentity(devB.deviceId);
		const { headers: hForged } = await buildTestDeviceHeaders(forgedDevB, {
			method: 'GET',
			pathname: bootPath,
			op: 'bootstrap',
		});
		const forgedRes = await app.handle(new Request(bootUrl, { method: 'GET', headers: hForged }));
		assertEquals(forgedRes.status, 200);
		const forgedJson = await forgedRes.json();
		assertEquals('deviceStatus' in forgedJson, false);

		// 5. Clock-skewed proof returns deviceStatus: 'timesync' identically for existing AND unknown deviceId
		for (const dev of [devB, devUnknown]) {
			const { headers: hSkew } = await buildTestDeviceHeaders(dev, {
				method: 'GET',
				pathname: bootPath,
				op: 'bootstrap',
				iatOffsetSec: 600,
			});
			const skewRes = await app.handle(new Request(bootUrl, { method: 'GET', headers: hSkew }));
			assertEquals(skewRes.status, 200);
			assertExists(skewRes.headers.get('x-server-time'));
			assertEquals((await skewRes.json()).deviceStatus, 'timesync');
		}
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('Pairing rejects revoked target deviceIdB with 409 ETARGETDEVICEREVOKED without revoking approver and enforces DB public_key immutability', async () => {
	resetPairingRateLimiterForTest();
	const { db, app } = makeApp();
	try {
		const token = 'wiki-pair-target-revoked-12345678901234567';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		const authcode = 'pair-target-authcode';
		db.createWiki(token);

		const devA = await createTestDeviceIdentity('dev_approver_a01');
		const devB = await createTestDeviceIdentity('dev_revoked_b002');
		for (const dev of [devA, devB]) {
			assertEquals(
				(await postSignedRpc(app, dev, {
					op: 'device_register',
					token,
					authcode,
					deviceId: dev.deviceId,
					publicKey: dev.publicKey,
					vaultAdminKey: dev.vaultAdminKey,
					...(dev === devB ? { pairingTicket: app.mintPairingTicket(token).ticket } : {}),
				})).status,
				200,
			);
		}
		db.revokeWikiDevice(token, devB.deviceId, Date.now(), false);

		// 1. Flow B pairing_request_create with revoked devB returns 409 ETARGETDEVICEREVOKED
		const ephB = await generateEphemeralEcdhKeyPair();
		const reqCreate = await rpc(app, {
			op: 'pairing_request_create',
			halftoken,
			deviceIdB: devB.deviceId,
			devicePubB: devB.publicKey,
			ephPubB: ephB.publicKeySpkiB64,
			deviceHint: 'Revoked Browser',
		});
		assertEquals(reqCreate.status, 409);
		assertEquals(reqCreate.json.error, 'ETARGETDEVICEREVOKED');

		// 2. Flow A pairing_claim with revoked devB returns 409 ETARGETDEVICEREVOKED and keeps session 'pending'
		const ephA = await generateEphemeralEcdhKeyPair();
		const initRes = await postSignedRpc(app, devA, {
			op: 'pairing_init',
			token,
			authcode,
			ephPubA: ephA.publicKeySpkiB64,
		});
		assertEquals(initRes.status, 200);
		assertExists(initRes.headers.get('x-server-time'));
		const sessionId = (await initRes.json()).sessionId as string;

		const claimRevoked = await rpc(app, {
			op: 'pairing_claim',
			halftoken,
			sessionId,
			deviceIdB: devB.deviceId,
			devicePubB: devB.publicKey,
			ephPubB: ephB.publicKeySpkiB64,
			deviceHint: 'Revoked Browser',
		});
		assertEquals(claimRevoked.status, 409);
		assertEquals(claimRevoked.json.error, 'ETARGETDEVICEREVOKED');
		assertEquals(db.getPairingSession(sessionId)?.status, 'pending');

		// 3. If a session was already claimed before devC was inserted/revoked, pairing_approve returns 409 ECONFLICT
		// (NEVER 403 EDEVICEREVOKED), deletes the broken session, and leaves devA active.
		const devC = await createTestDeviceIdentity('dev_race_c_00003');
		const ephC = await generateEphemeralEcdhKeyPair();
		const claimC = await rpc(app, {
			op: 'pairing_claim',
			halftoken,
			sessionId,
			deviceIdB: devC.deviceId,
			devicePubB: devC.publicKey,
			ephPubB: ephC.publicKeySpkiB64,
			deviceHint: 'Race Browser',
		});
		assertEquals(claimC.status, 200);
		// Insert and revoke devC before devA clicks approve
		db.upsertWikiDevice({
			token,
			device_id: devC.deviceId,
			public_key: devC.publicKey,
			enc_meta_iv: null,
			enc_meta_ct: null,
			push_endpoint: null,
			created_at: Date.now(),
			last_seen_at: Date.now(),
		});
		db.revokeWikiDevice(token, devC.deviceId, Date.now(), false);

		const approveResp = await postSignedRpc(app, devA, {
			op: 'pairing_approve',
			token,
			authcode,
			sessionId,
			encPayload: 'dummy-enc-payload',
			hasDekPayload: false,
		}, { includeStepUp: true });
		assertEquals(approveResp.status, 409);
		assertEquals((await approveResp.json()).error, 'ECONFLICT');
		assertEquals(db.getPairingSession(sessionId), undefined);

		// Device A remains active and can still sync
		const devASync = await postSignedRpc(app, devA, {
			op: 'sync_pull',
			token,
			authcode,
			sinceSeq: 0,
		});
		assertEquals(devASync.status, 200);

		// 4. DB-layer defense-in-depth: upsertWikiDevice rejects overwriting an active device's public_key
		const otherKey = await createTestDeviceIdentity(devA.deviceId);
		const overwriteRes = db.upsertWikiDevice({
			token,
			device_id: devA.deviceId,
			public_key: otherKey.publicKey,
			enc_meta_iv: null,
			enc_meta_ct: null,
			push_endpoint: null,
			created_at: Date.now(),
			last_seen_at: Date.now(),
		});
		assertEquals(overwriteRes, { ok: false, reason: 'revoked' });
	} finally {
		app.shutdown();
		db.close();
	}
});

const TEST_ADMIN_SALT = 'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o';
const TEST_ADMIN_HASH = 'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ';
const TEST_ADMIN_PASSWORD = 'test';

function makeAppWithAdmin() {
	const db = new SQLiteDatastore(':memory:');
	const app = new TiddlyPWASyncApp(
		db,
		TEST_ADMIN_SALT,
		TEST_ADMIN_HASH,
		'',
		'mailto:noreply@example.com',
		{ sseHeartbeatMs: 0 },
	);
	app.resolveDnsFn = (host, type) =>
		Promise.resolve(type === 'A' && host === 'push.example.com' ? ['93.184.216.34'] : []);
	return { db, sseBroker: app.sseBroker, app };
}

async function adminRpc(
	app: TiddlyPWASyncApp,
	body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const res = await app.handle(
		new Request('http://localhost/api/admin/rpc', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ tiddlypwa: 1, atoken: TEST_ADMIN_PASSWORD, ...body }),
		}),
	);
	const json = (await res.json()) as Record<string, unknown>;
	return { status: res.status, json };
}

Deno.test('H5: sole/last-device revocation lockout via device_revoke and admin_device_revoke', async () => {
	for (const mode of ['device_revoke', 'admin_device_revoke'] as const) {
		const { db, app } = makeAppWithAdmin();
		try {
			const token = mode === 'device_revoke'
				? 'wiki-sole-revoke-self-0123456789abcdefghijkl'
				: 'wiki-sole-revoke-admin-0123456789abcdefghijk';
			const halftoken = token.slice(0, Math.floor(token.length / 2));
			const authcode = `sole-revoke-authcode-${mode}`;
			db.createWiki(token);

			const dev1 = await createTestDeviceIdentity(`dev_sole_1_${mode.slice(0, 6)}`);
			const reg1 = await postSignedRpc(app, dev1, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev1.deviceId,
				publicKey: dev1.publicKey,
				vaultAdminKey: dev1.vaultAdminKey,
			});
			assertEquals(reg1.status, 200);

			if (mode === 'device_revoke') {
				const revokeResp = await postSignedRpc(app, dev1, {
					op: 'device_revoke',
					token,
					authcode,
					targetDeviceId: dev1.deviceId,
				});
				assertEquals(revokeResp.status, 200);
			} else {
				const revokeResp = await adminRpc(app, {
					op: 'admin_device_revoke',
					token,
					deviceId: dev1.deviceId,
				});
				assertEquals(revokeResp.status, 200);
			}

			// (a) Brand-new deviceId + P-256 keypair CANNOT self-enroll without a pairing ticket
			const dev2 = await createTestDeviceIdentity(`dev_sole_2_${mode.slice(0, 6)}`);
			const blockedReg = await postSignedRpc(app, dev2, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev2.deviceId,
				publicKey: dev2.publicKey,
			});
			assertEquals(blockedReg.status, 403, `Expected 403 for mode=${mode}`);
			assertEquals((await blockedReg.json()).error, 'EPAIRINGREQUIRED');

			// (b) GET /:halftoken/bootstrap.json reports pairingRequired: true
			const bootResp = await app.handle(new Request(`http://localhost/${halftoken}/bootstrap.json`));
			assertEquals(bootResp.status, 200);
			const bootJson = (await bootResp.json()) as Record<string, unknown>;
			assertEquals(bootJson.pairingRequired, true);

			// (c) verify_auth for the unregistered device reports pairingRequired: true
			const verifyResp = await postSignedRpc(app, dev2, {
				op: 'verify_auth',
				token,
				authcode,
			});
			assertEquals(verifyResp.status, 200);
			const verifyJson = (await verifyResp.json()) as Record<string, unknown>;
			assertEquals(verifyJson.ok, true);
			assertEquals(verifyJson.deviceRegistered, false);
			assertEquals(verifyJson.pairingRequired, true);

			// (d) Enrolling WITH a valid admin-minted pairingTicket succeeds (200)
			const ticketResp = await adminRpc(app, {
				op: 'admin_pairing_ticket',
				token,
			});
			assertEquals(ticketResp.status, 200);
			const pairingTicket = ticketResp.json.ticket as string;
			assertExists(pairingTicket);

			const allowedReg = await postSignedRpc(app, dev2, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev2.deviceId,
				publicKey: dev2.publicKey,
				pairingTicket,
			});
			assertEquals(allowedReg.status, 200);
			assertEquals((await allowedReg.json()).ok, true);

			const syncOk = await postSignedRpc(app, dev2, {
				op: 'sync_pull',
				token,
				authcode,
				sinceSeq: 0,
			});
			assertEquals(syncOk.status, 200);
		} finally {
			app.shutdown();
			db.close();
		}
	}
});

Deno.test('M2: device_register enforces wiki auth before DNS lookup and pubKeyCache import', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'wiki-auth-before-dns-0123456789abcdefghijklm';
		const authcode = 'correct-authcode-m2';
		db.createWiki(token);

		const dev1 = await createTestDeviceIdentity('dev_dns_owner_01');
		assertEquals(
			(await postSignedRpc(app, dev1, {
				op: 'device_register',
				token,
				authcode,
				deviceId: dev1.deviceId,
				publicKey: dev1.publicKey,
				vaultAdminKey: dev1.vaultAdminKey,
			})).status,
			200,
		);

		let dnsCalls = 0;
		app.resolveDnsFn = (_host, type) => {
			dnsCalls++;
			return Promise.resolve(type === 'A' ? ['93.184.216.34'] : []);
		};

		// Wrong authcode + attacker pushEndpoint + valid publicKey -> 401 EAUTH with zero DNS calls
		const devAttacker = await createTestDeviceIdentity('dev_dns_attacker1');
		const wrongAuthResp = await postSignedRpc(app, devAttacker, {
			op: 'device_register',
			token,
			authcode: 'wrong-authcode-m2',
			deviceId: devAttacker.deviceId,
			publicKey: devAttacker.publicKey,
			pushEndpoint: 'https://push.attacker.example/sub',
		});
		assertEquals(wrongAuthResp.status, 401);
		assertEquals((await wrongAuthResp.json()).error, 'EAUTH');
		assertEquals(dnsCalls, 0);

		// Wrong authcode + malformed SPKI publicKey -> 401 EAUTH (not 400 EPROTO), proving key import/cache did not run
		const badKeyWrongAuth = await rpc(app, {
			op: 'device_register',
			token,
			authcode: 'wrong-authcode-m2',
			deviceId: 'dev_bad_key_0001',
			publicKey: 'not-a-valid-p256-spki-key-' + 'A'.repeat(64),
			pushEndpoint: 'https://push.attacker.example/sub',
		});
		assertEquals(badKeyWrongAuth.status, 401);
		assertEquals(badKeyWrongAuth.json.error, 'EAUTH');
		assertEquals(dnsCalls, 0);

		// Non-existent token + attacker pushEndpoint + valid publicKey -> 401 EAUTH with zero DNS calls
		const missingTokenResp = await postSignedRpc(app, devAttacker, {
			op: 'device_register',
			token: 'nonexistent-token-m2-0123456789abcdefghijkl',
			authcode: 'any-authcode',
			deviceId: devAttacker.deviceId,
			publicKey: devAttacker.publicKey,
			pushEndpoint: 'https://push.attacker.example/sub',
		});
		assertEquals(missingTokenResp.status, 401);
		assertEquals((await missingTokenResp.json()).error, 'EAUTH');
		assertEquals(dnsCalls, 0);

		// Positive control: authenticated registration with ticket triggers DNS validation
		const ticket = app.mintPairingTicket(token).ticket;
		const validRegResp = await postSignedRpc(app, devAttacker, {
			op: 'device_register',
			token,
			authcode,
			deviceId: devAttacker.deviceId,
			publicKey: devAttacker.publicKey,
			pairingTicket: ticket,
			pushEndpoint: 'https://push.attacker.example/sub',
		});
		assertEquals(validRegResp.status, 200);
		assertEquals(dnsCalls > 0, true);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('M2: authenticated RPCs eliminate token-existence oracle on missing or invalid authcode', async () => {
	const { db, app } = makeApp();
	try {
		const existingToken = 'wiki-oracle-exists-0123456789abcdefghijklmno';
		const missingToken = 'wiki-oracle-missing-0123456789abcdefghijklmn';
		const authcode = 'oracle-real-authcode';
		db.createWiki(existingToken);

		const dev = await createTestDeviceIdentity('dev_oracle_00001');
		assertEquals(
			(await postSignedRpc(app, dev, {
				op: 'device_register',
				token: existingToken,
				authcode,
				deviceId: dev.deviceId,
				publicKey: dev.publicKey,
				vaultAdminKey: dev.vaultAdminKey,
			})).status,
			200,
		);

		const rpcPayloads: Array<Record<string, unknown>> = [
			{ op: 'sync_pull', sinceSeq: 0 },
			{ op: 'sync_push', changes: [] },
			{ op: 'device_list' },
			{ op: 'get_key_envelope' },
			{ op: 'verify_auth' },
			{ op: 'push_info' },
			{ op: 'list_watchers' },
			{ op: 'share_list' },
		];
		const badAuthcodes: Array<unknown> = [undefined, '', 12345, 'a'.repeat(513)];

		for (const base of rpcPayloads) {
			for (const badAuth of badAuthcodes) {
				const existingBody: Record<string, unknown> = { ...base, token: existingToken };
				const missingBody: Record<string, unknown> = { ...base, token: missingToken };
				if (badAuth !== undefined) {
					existingBody.authcode = badAuth;
					missingBody.authcode = badAuth;
				}
				const resExisting = await rpc(app, existingBody);
				const resMissing = await rpc(app, missingBody);
				assertEquals(
					resExisting.status,
					400,
					`Expected 400 for existing token on op=${String(base.op)} authcode=${String(badAuth)}`,
				);
				assertEquals(resExisting.json.error, 'EPROTO');
				assertEquals(
					resMissing.status,
					400,
					`Expected 400 for missing token on op=${String(base.op)} authcode=${String(badAuth)}`,
				);
				assertEquals(resMissing.json.error, 'EPROTO');
			}
		}
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('M3: device_register updating an existing non-revoked device requires valid x-tiddlypwa-device-proof', async () => {
	const { db, app } = makeApp();
	try {
		const token = 'wiki-m3-dev-reg-proof-12345678901234567890';
		const authcode = 'm3-reg-proof-authcode';
		db.createWiki(token);

		const dev1 = await createTestDeviceIdentity('dev_m3_proof_001');
		const origMeta = fakeEncMeta(11);
		const origPush = 'https://push.example.com/sub/original-1';
		const newMeta = fakeEncMeta(22);
		const newPush = 'https://push.example.com/sub/updated-2';

		// Initial registration (without vaultAdminKey yet) succeeds
		const reg1 = await postSignedRpc(app, dev1, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev1.deviceId,
			publicKey: dev1.publicKey,
			pushEndpoint: origPush,
			...origMeta,
		});
		assertEquals(reg1.status, 200);
		assertEquals(db.getWiki(token)?.vault_admin_key, null);

		// 1. Unsigned update attempting to overwrite metadata, pushEndpoint, and bind unset vault_admin_key -> 401 EAUTH
		const unsignedUpdate = await rpc(app, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev1.deviceId,
			publicKey: dev1.publicKey,
			vaultAdminKey: dev1.vaultAdminKey,
			pushEndpoint: newPush,
			...newMeta,
		});
		assertEquals(unsignedUpdate.status, 401);
		assertEquals(unsignedUpdate.json.error, 'EAUTH');

		// 2. Forged signature from a different keypair claiming dev1.deviceId -> 401 EAUTH
		const attacker = await createTestDeviceIdentity(dev1.deviceId);
		const forgedUpdate = await postSignedRpc(app, attacker, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev1.deviceId,
			publicKey: dev1.publicKey,
			vaultAdminKey: attacker.vaultAdminKey,
			pushEndpoint: newPush,
			...newMeta,
		});
		assertEquals(forgedUpdate.status, 401);
		assertEquals((await forgedUpdate.json()).error, 'EAUTH');

		// Original device row and unset vault_admin_key must remain untouched
		const afterRejected = db.getWikiDevice(token, dev1.deviceId)!;
		assertEquals(afterRejected.push_endpoint, origPush);
		assertEquals(encodeBase64(afterRejected.enc_meta_iv!), origMeta.encMetaIv);
		assertEquals(db.getWiki(token)?.vault_admin_key, null);

		// 3. Properly signed update from dev1 succeeds and applies metadata, pushEndpoint, and unset vault_admin_key
		const validUpdate = await postSignedRpc(app, dev1, {
			op: 'device_register',
			token,
			authcode,
			deviceId: dev1.deviceId,
			publicKey: dev1.publicKey,
			vaultAdminKey: dev1.vaultAdminKey,
			pushEndpoint: newPush,
			...newMeta,
		});
		assertEquals(validUpdate.status, 200);

		const afterValid = db.getWikiDevice(token, dev1.deviceId)!;
		assertEquals(afterValid.push_endpoint, newPush);
		assertEquals(encodeBase64(afterValid.enc_meta_iv!), newMeta.encMetaIv);
		assertEquals(db.getWiki(token)?.vault_admin_key, dev1.vaultAdminKey);
	} finally {
		app.shutdown();
		db.close();
	}
});

Deno.test('M3: create_pairing_ticket, pairing_approve (hasDekPayload: false), and cross-device revoke enforce step-up while self-revoke stays allowed', async () => {
	resetPairingRateLimiterForTest();
	const { db, app } = makeApp();
	try {
		const token = 'wiki-m3-stepup-policy-12345678901234567890';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		const authcode = 'm3-stepup-authcode';
		db.createWiki(token);

		const devA = await createTestDeviceIdentity('dev_m3_stepup_a1');
		const devB = await createTestDeviceIdentity('dev_m3_stepup_b2', devA.vaultAdminKey);
		const devC = await createTestDeviceIdentity('dev_m3_stepup_c3', devA.vaultAdminKey);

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

		// 1. create_pairing_ticket without step-up -> 403 ESTEPUPREQUIRED; with step-up -> 200
		const ticketNoStepUp = await postSignedRpc(app, devA, {
			op: 'create_pairing_ticket',
			token,
			authcode,
		});
		assertEquals(ticketNoStepUp.status, 403);
		assertEquals((await ticketNoStepUp.json()).error, 'ESTEPUPREQUIRED');

		const ticketWithStepUp = await postSignedRpc(app, devA, {
			op: 'create_pairing_ticket',
			token,
			authcode,
		}, { includeStepUp: true });
		assertEquals(ticketWithStepUp.status, 200);
		const pairingTicket = (await ticketWithStepUp.json()).ticket as string;
		assertExists(pairingTicket);

		assertEquals(
			(await postSignedRpc(app, devB, {
				op: 'device_register',
				token,
				authcode,
				deviceId: devB.deviceId,
				publicKey: devB.publicKey,
				pairingTicket,
			})).status,
			200,
		);

		// 2. pairing_approve (hasDekPayload: false) without step-up -> 403 ESTEPUPREQUIRED; with step-up -> 200
		const ephC = await generateEphemeralEcdhKeyPair();
		const reqC = await rpc(app, {
			op: 'pairing_request_create',
			halftoken,
			deviceIdB: devC.deviceId,
			devicePubB: devC.publicKey,
			ephPubB: ephC.publicKeySpkiB64,
			deviceHint: 'M3 StepUp Device C',
		});
		assertEquals(reqC.status, 200);
		const sessionIdC = reqC.json.sessionId as string;
		const ephA = await generateEphemeralEcdhKeyPair();

		const approveNoStepUp = await postSignedRpc(app, devA, {
			op: 'pairing_approve',
			token,
			authcode,
			sessionId: sessionIdC,
			ephPubA: ephA.publicKeySpkiB64,
			encPayload: 'encrypted-device-only-payload',
			hasDekPayload: false,
		});
		assertEquals(approveNoStepUp.status, 403);
		assertEquals((await approveNoStepUp.json()).error, 'ESTEPUPREQUIRED');

		const approveWithStepUp = await postSignedRpc(app, devA, {
			op: 'pairing_approve',
			token,
			authcode,
			sessionId: sessionIdC,
			ephPubA: ephA.publicKeySpkiB64,
			encPayload: 'encrypted-device-only-payload',
			hasDekPayload: false,
		}, { includeStepUp: true });
		assertEquals(approveWithStepUp.status, 200);

		// 3. device_revoke targeting another device (wipeRequested: false) without step-up -> 403 ESTEPUPREQUIRED
		const revokeOtherNoStepUp = await postSignedRpc(app, devA, {
			op: 'device_revoke',
			token,
			authcode,
			targetDeviceId: devB.deviceId,
			wipeRequested: false,
		});
		assertEquals(revokeOtherNoStepUp.status, 403);
		assertEquals((await revokeOtherNoStepUp.json()).error, 'ESTEPUPREQUIRED');

		const revokeOtherWithStepUp = await postSignedRpc(app, devA, {
			op: 'device_revoke',
			token,
			authcode,
			targetDeviceId: devB.deviceId,
			wipeRequested: false,
		}, { includeStepUp: true });
		assertEquals(revokeOtherWithStepUp.status, 200);
		assertExists(db.getWikiDevice(token, devB.deviceId)?.revoked_at);

		// 4. Self-revocation with wipeRequested: true without step-up -> 403 ESTEPUPREQUIRED
		const selfWipeNoStepUp = await postSignedRpc(app, devC, {
			op: 'device_revoke',
			token,
			authcode,
			targetDeviceId: devC.deviceId,
			wipeRequested: true,
		});
		assertEquals(selfWipeNoStepUp.status, 403);
		assertEquals((await selfWipeNoStepUp.json()).error, 'ESTEPUPREQUIRED');

		// 5. Self-revocation with wipeRequested: false without step-up -> 200
		const selfRevokeNoStepUp = await postSignedRpc(app, devC, {
			op: 'device_revoke',
			token,
			authcode,
			targetDeviceId: devC.deviceId,
			wipeRequested: false,
		});
		assertEquals(selfRevokeNoStepUp.status, 200);
		assertExists(db.getWikiDevice(token, devC.deviceId)?.revoked_at);
	} finally {
		resetPairingRateLimiterForTest();
		app.shutdown();
		db.close();
	}
});

Deno.test('M3: pairing_approve rejects colliding active device_id_b with 409 ECONFLICT and preserves original public_key', async () => {
	resetPairingRateLimiterForTest();
	const { db, app } = makeApp();
	try {
		const token = 'wiki-m3-pair-collision-1234567890123456789';
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		const authcode = 'm3-collision-authcode';
		db.createWiki(token);

		const devA = await createTestDeviceIdentity('dev_m3_coll_a001');
		const devVictim = await createTestDeviceIdentity('dev_m3_coll_vic2', devA.vaultAdminKey);
		const devAttackerSameId = await createTestDeviceIdentity(devVictim.deviceId);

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

		// Attacker claims a pairing session with victim's future deviceId before victim registers
		const ephA = await generateEphemeralEcdhKeyPair();
		const initRes = await postSignedRpc(app, devA, {
			op: 'pairing_init',
			token,
			authcode,
			ephPubA: ephA.publicKeySpkiB64,
		});
		assertEquals(initRes.status, 200);
		const sessionId = (await initRes.json()).sessionId as string;

		const ephAttacker = await generateEphemeralEcdhKeyPair();
		const claimRes = await rpc(app, {
			op: 'pairing_claim',
			halftoken,
			sessionId,
			deviceIdB: devVictim.deviceId,
			devicePubB: devAttackerSameId.publicKey,
			ephPubB: ephAttacker.publicKeySpkiB64,
			deviceHint: 'Colliding Attacker',
		});
		assertEquals(claimRes.status, 200);

		// Legitimate victim registers devVictim with its own genuine public_key before approval runs
		const ticketRes = await postSignedRpc(app, devA, {
			op: 'create_pairing_ticket',
			token,
			authcode,
		}, { includeStepUp: true });
		assertEquals(ticketRes.status, 200);
		const ticket = (await ticketRes.json()).ticket as string;
		assertEquals(
			(await postSignedRpc(app, devVictim, {
				op: 'device_register',
				token,
				authcode,
				deviceId: devVictim.deviceId,
				publicKey: devVictim.publicKey,
				pairingTicket: ticket,
			})).status,
			200,
		);

		// Approving the colliding session must fail with 409 ECONFLICT, delete the session, and keep victim's public_key intact
		const approveRes = await postSignedRpc(app, devA, {
			op: 'pairing_approve',
			token,
			authcode,
			sessionId,
			encPayload: 'collision-test-payload',
			hasDekPayload: false,
		}, { includeStepUp: true });
		assertEquals(approveRes.status, 409);
		assertEquals((await approveRes.json()).error, 'ECONFLICT');
		assertEquals(db.getPairingSession(sessionId), undefined);

		const storedVictim = db.getWikiDevice(token, devVictim.deviceId)!;
		assertEquals(storedVictim.public_key, devVictim.publicKey);
		assertEquals(storedVictim.revoked_at, null);
	} finally {
		resetPairingRateLimiterForTest();
		app.shutdown();
		db.close();
	}
});
