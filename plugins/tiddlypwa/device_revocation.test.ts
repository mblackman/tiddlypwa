/// <reference lib="dom" />
import { assert, assertEquals, assertRejects } from '@std/assert';
import { generateEphemeralEcdhKeyPair } from '../../src/client/crypto/device-proof.ts';
import { ensureDeviceRegistered, handleDeviceRevoked, rpcToServer } from '../../src/client/pwa/devices-sharing.ts';
import {
	approveActivePairing,
	lookupPairingCodeForApproval,
	runNewDevicePairingFlow,
} from '../../src/client/pwa/pairing-client.ts';
import { KNOWN_ERRORS, type PwaStorageHost } from '../../src/client/shared/runtime.ts';
import { syncOneUnlocked } from '../../src/client/sync/sync-orchestrator.ts';

function makeMockWiki() {
	const tiddlers = new Map<string, Record<string, unknown>>();
	return {
		tiddlers,
		addTiddler(fields: Record<string, unknown>) {
			if (typeof fields.title === 'string') {
				tiddlers.set(fields.title, { ...fields });
			}
		},
		deleteTiddler(title: string) {
			tiddlers.delete(title);
		},
		getTiddler(title: string) {
			const f = tiddlers.get(title);
			return f ? { fields: f } : undefined;
		},
		getTiddlerText(title: string, defaultText = '') {
			const f = tiddlers.get(title);
			return typeof f?.text === 'string' ? f.text : defaultText;
		},
		allTitles() {
			return [...tiddlers.keys()];
		},
	};
}

function makeFakeKey(): CryptoKey {
	return { type: 'secret' } as unknown as CryptoKey;
}

Deno.test('handleDeviceRevoked(wipeRequested: false) locks vault while keys are present for draft flush, sets ready=false, and zeroes keys', async () => {
	const basebits = new Uint8Array([10, 20, 30, 40]);
	const wiki = makeMockWiki();
	const broadcastEvents: Array<Record<string, unknown>> = [];
	let sessionCleared = false;
	let deviceCleared = false;
	let realtimeStoppedWith: string | null = null;
	const lockVaultCalls: Array<{
		opts?: { reason?: string; fromBroadcast?: boolean };
		hadKeysAtLockEntry: boolean;
		readyAtLockEntry: boolean;
		revokedAtLockEntry: boolean;
	}> = [];

	const host = {
		wiki,
		ready: true,
		deviceRevoked: false,
		basebits,
		enckeys: [makeFakeKey()],
		mackey: makeFakeKey(),
		pushKey: makeFakeKey(),
		deviceMetaKey: makeFakeKey(),
		shareMetaKey: makeFakeKey(),
		watcherSignKey: makeFakeKey(),
		watcherPubKeyB64: 'pub',
		biometricSession: { mode: 'biometric_prf' },
		_localDeviceIdentity: { deviceId: 'revoked-dev-id' },
		store: {
			clearDevice() {
				deviceCleared = true;
				return Promise.resolve();
			},
		},
		stopRealtimeMonitor(reason?: string) {
			realtimeStoppedWith = reason ?? null;
		},
		clearSessionRecord() {
			sessionCleared = true;
			return Promise.resolve();
		},
		broadcastTabEvent(evt: Record<string, unknown>) {
			broadcastEvents.push(evt);
			return true;
		},
		updateSyncUiStatus() {
			return 'error';
		},
		lockVault(opts?: { reason?: string; fromBroadcast?: boolean }) {
			lockVaultCalls.push({
				opts,
				hadKeysAtLockEntry: Boolean(host.mackey && host.enckeys && host.basebits),
				readyAtLockEntry: host.ready,
				revokedAtLockEntry: Boolean(host.deviceRevoked),
			});
			// Simulate lockVault returning early (e.g. already locking) without zeroing keys,
			// to verify handleDeviceRevoked still zeroes keys as defense-in-depth.
			return Promise.resolve();
		},
	} as unknown as PwaStorageHost;

	await handleDeviceRevoked(host, { wipeRequested: false });

	assertEquals(sessionCleared, true);
	assertEquals(deviceCleared, true, 'handleDeviceRevoked must clear permanently revoked device identity');
	assertEquals(host._localDeviceIdentity, undefined);
	assertEquals(realtimeStoppedWith, 'disabled');
	assertEquals(lockVaultCalls.length, 1, 'Expected handleDeviceRevoked to invoke host.lockVault once');
	const lockVaultCall = lockVaultCalls[0];
	assertEquals(lockVaultCall.opts, { reason: 'revoked' });
	assertEquals(
		lockVaultCall.hadKeysAtLockEntry,
		true,
		'Keys must still be present when lockVault runs so drafts can flush',
	);
	assertEquals(lockVaultCall.readyAtLockEntry, false, 'host.ready must be false before lockVault');
	assertEquals(lockVaultCall.revokedAtLockEntry, true, 'host.deviceRevoked must be true before lockVault');

	// Keys must be zeroed after handleDeviceRevoked completes
	assertEquals(host.ready, false);
	assertEquals(host.deviceRevoked, true);
	assertEquals(host.basebits, undefined);
	assertEquals(host.enckeys, undefined);
	assertEquals(host.mackey, undefined);
	assertEquals(host.biometricSession, null);
	assertEquals([...basebits], [0, 0, 0, 0]);
	assert(
		String(wiki.tiddlers.get('$:/status/TiddlyPWADevicesNotice')?.text ?? '').includes('EDEVICEREVOKED'),
	);
	assert(
		broadcastEvents.some((e) => e.type === 'session-updated'),
		'Expected session-updated broadcast',
	);
});

Deno.test('handleDeviceRevoked(wipeRequested: true) wipes local stores and zeroes keys BEFORE calling lockVault so drafts are not re-saved', async () => {
	const basebits = new Uint8Array([1, 2, 3, 4]);
	const wiki = makeMockWiki();
	const clearedStores: string[] = [];
	const deletedDbs: string[] = [];
	const lockVaultCalls: Array<{
		opts?: { reason?: string; fromBroadcast?: boolean };
		hadKeysAtLockEntry: boolean;
		storesClearedBeforeLock: string[];
	}> = [];

	const fakeDb = {
		objectStoreNames: {
			contains: (name: string) =>
				name === 'tiddlers' || name === 'blobs' || name === 'syncserver' || name === 'metadata',
		},
		transaction(stores: string[]) {
			const tx: {
				objectStore: (name: string) => { clear: () => void };
				oncomplete: (() => void) | null;
				onerror: (() => void) | null;
			} = {
				objectStore(name: string) {
					return {
						clear() {
							clearedStores.push(name);
						},
					};
				},
				oncomplete: null,
				onerror: null,
			};
			queueMicrotask(() => tx.oncomplete?.());
			void stores;
			return tx;
		},
	};

	const host = {
		wiki,
		db: fakeDb,
		ready: true,
		deviceRevoked: false,
		basebits,
		enckeys: [makeFakeKey()],
		mackey: makeFakeKey(),
		getScopePath: () => '/wiki/',
		stopRealtimeMonitor() {},
		clearSessionRecord() {
			return Promise.resolve();
		},
		deleteDatabaseSafe(name: string) {
			deletedDbs.push(name);
			return Promise.resolve();
		},
		broadcastTabEvent() {
			return true;
		},
		updateSyncUiStatus() {
			return 'error';
		},
		lockVault(opts?: { reason?: string; fromBroadcast?: boolean }) {
			lockVaultCalls.push({
				opts,
				hadKeysAtLockEntry: Boolean(host.mackey || host.enckeys || host.basebits),
				storesClearedBeforeLock: [...clearedStores],
			});
			return Promise.resolve();
		},
	} as unknown as PwaStorageHost;

	await handleDeviceRevoked(host, { wipeRequested: true });

	assertEquals(lockVaultCalls.length, 1, 'Expected handleDeviceRevoked(wipe) to invoke host.lockVault once');
	const lockVaultCall = lockVaultCalls[0];
	assertEquals(lockVaultCall.opts, { reason: 'revoked' });
	assertEquals(
		lockVaultCall.hadKeysAtLockEntry,
		false,
		'Keys must be zeroed BEFORE lockVault on wipeRequested so lockVault skips draft persistence',
	);
	assertEquals(lockVaultCall.storesClearedBeforeLock.sort(), ['blobs', 'metadata', 'syncserver', 'tiddlers']);
	assertEquals(deletedDbs.sort(), ['tiddlypwa-capture:/wiki/', 'tiddlypwa-plugins:/wiki/']);
	assertEquals(host.ready, false);
	assertEquals(host.deviceRevoked, true);
	assertEquals([...basebits], [0, 0, 0, 0]);
});

Deno.test('handleDeviceRevoked falls back cleanly when host.lockVault is absent', async () => {
	const basebits = new Uint8Array([9, 8, 7]);
	const wiki = makeMockWiki();
	const broadcastEvents: Array<Record<string, unknown>> = [];

	const host = {
		wiki,
		ready: true,
		deviceRevoked: false,
		basebits,
		enckeys: [makeFakeKey()],
		mackey: makeFakeKey(),
		stopRealtimeMonitor() {},
		clearSessionRecord() {
			return Promise.resolve();
		},
		broadcastTabEvent(evt: Record<string, unknown>) {
			broadcastEvents.push(evt);
			return true;
		},
		updateSyncUiStatus() {
			return 'error';
		},
	} as unknown as PwaStorageHost;

	await handleDeviceRevoked(host, { wipeRequested: false });

	assertEquals(host.ready, false);
	assertEquals(host.deviceRevoked, true);
	assertEquals(host.basebits, undefined);
	assertEquals(host.enckeys, undefined);
	assertEquals(host.mackey, undefined);
	assertEquals([...basebits], [0, 0, 0]);
	assert(
		broadcastEvents.some((e) => e.type === 'vault-locked' && e.reason === 'revoked'),
		'Expected fallback vault-locked broadcast when lockVault is absent',
	);
});

Deno.test('syncOneUnlocked rejects cleanly without SubtleCrypto TypeError when revoked or keyless at entry', async () => {
	let titlehashCalls = 0;
	const makeHost = (opts: { deviceRevoked: boolean; mackey?: CryptoKey; enckeys?: CryptoKey[] }) =>
		({
			db: {} as IDBDatabase,
			salt: new Uint8Array([1, 2, 3, 4]),
			deviceRevoked: opts.deviceRevoked,
			mackey: opts.mackey,
			enckeys: opts.enckeys,
			wiki: makeMockWiki(),
			logger: { log() {}, alert() {} },
			ackedPatchIds: new Set<string>(),
			store: {
				db: null,
				getDirtyTiddlers() {
					return Promise.resolve([]);
				},
			},
			ensureDeviceRegistered() {
				return Promise.resolve();
			},
			ensureInitialKeyEnvelopeUploaded() {
				return Promise.resolve();
			},
			async titlehash(val: string) {
				titlehashCalls += 1;
				// Simulate real SubtleCrypto HMAC sign throwing TypeError when mackey is undefined
				return await crypto.subtle.sign('HMAC', opts.mackey as CryptoKey, new TextEncoder().encode(val));
			},
		}) as unknown as PwaStorageHost;

	const server = { url: 'https://example.test/sync', token: 'tok', lastSeq: 0, lastSync: new Date(0) };

	const revokedHost = makeHost({ deviceRevoked: true, mackey: undefined, enckeys: undefined });
	const revokedErr = await assertRejects(
		() => syncOneUnlocked(revokedHost, null, server, false),
		Error,
	);
	assert(!(revokedErr instanceof TypeError), `Expected non-TypeError, got ${revokedErr}`);
	assert(revokedErr.message.includes('EDEVICEREVOKED'), `Expected EDEVICEREVOKED message, got: ${revokedErr.message}`);
	assertEquals(titlehashCalls, 0);

	const lockedHost = makeHost({ deviceRevoked: false, mackey: undefined, enckeys: undefined });
	const lockedErr = await assertRejects(
		() => syncOneUnlocked(lockedHost, null, server, false),
		Error,
	);
	assert(!(lockedErr instanceof TypeError), `Expected non-TypeError, got ${lockedErr}`);
	assertEquals(titlehashCalls, 0);
});

Deno.test('syncOneUnlocked guards before host.titlehash(token) when revocation clears keys mid-flight', async () => {
	let titlehashCalls = 0;
	const fakeDb = {} as IDBDatabase;
	const host = {
		db: fakeDb,
		salt: new Uint8Array([1, 2, 3, 4]),
		deviceRevoked: false,
		mackey: makeFakeKey(),
		enckeys: [makeFakeKey()],
		wiki: makeMockWiki(),
		logger: { log() {}, alert() {} },
		ackedPatchIds: new Set<string>(),
		store: {
			db: fakeDb,
			getDirtyTiddlers() {
				return Promise.resolve([]);
			},
		},
		ensureDeviceRegistered() {
			// Simulate concurrent revocation arriving while syncOneUnlocked is awaiting registration
			host.deviceRevoked = true;
			host.mackey = undefined;
			host.enckeys = undefined;
			return Promise.resolve();
		},
		ensureInitialKeyEnvelopeUploaded() {
			return Promise.resolve();
		},
		async titlehash(val: string) {
			titlehashCalls += 1;
			return await crypto.subtle.sign('HMAC', host.mackey as CryptoKey, new TextEncoder().encode(val));
		},
	} as unknown as PwaStorageHost;

	const server = { url: 'https://example.test/sync', token: 'tok', lastSeq: 0, lastSync: new Date(0) };

	const err = await assertRejects(
		() => syncOneUnlocked(host, null, server, false),
		Error,
	);
	assert(!(err instanceof TypeError), `Expected non-TypeError, got ${err}`);
	assertEquals(err.message, KNOWN_ERRORS.EDEVICEREVOKED);
	assertEquals(titlehashCalls, 0);
});

Deno.test('ensureDeviceRegistered rotates revoked deviceId on 403 EDEVICEREVOKED when explicit pairingTicket is present', async () => {
	const wiki = makeMockWiki();
	const mackey = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const oldKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
	let storedDevice: Record<string, unknown> | null = {
		deviceId: 'old_revoked_dev_id_1234',
		keyPair: oldKp,
		publicKeySpkiB64: 'A'.repeat(80),
		deviceName: 'Old Browser',
		platform: 'Chrome on macOS',
		createdAt: 1000,
	};
	let revokeCalled = false;
	const seenDeviceIds: string[] = [];

	const host = {
		wiki,
		mackey,
		deviceRevoked: false,
		_pendingPairingTicket: 'one-time-admin-ticket-1234567890',
		_registeredDeviceServers: new Set<string>(),
		_deviceRegisterPromises: new Map<string, Promise<void>>(),
		getScopePath: () => '/wiki/',
		getServerSyncKey: (s: { url: string; token: string }) => `${s.url}|${s.token}`,
		titlehash: () => Promise.resolve(new ArrayBuffer(32)),
		store: {
			getDevice: () => Promise.resolve(storedDevice),
			putDevice: (rec: Record<string, unknown>) => {
				storedDevice = rec;
				return Promise.resolve();
			},
			clearDevice: () => {
				storedDevice = null;
				return Promise.resolve();
			},
		},
		handleDeviceRevoked: () => {
			revokeCalled = true;
			return Promise.resolve();
		},
		updateSyncUiStatus: () => 'error',
		stopRealtimeMonitor: () => {},
		clearSessionRecord: () => Promise.resolve(),
	} as unknown as PwaStorageHost;

	const origFetch = globalThis.fetch;
	globalThis.fetch = (_input, init) => {
		const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
		seenDeviceIds.push(String(body.deviceId || ''));
		if (body.deviceId === 'old_revoked_dev_id_1234') {
			return Promise.resolve(new Response(JSON.stringify({ error: 'EDEVICEREVOKED' }), { status: 403 }));
		}
		return Promise.resolve(new Response(JSON.stringify({ ok: true, deviceId: body.deviceId }), { status: 200 }));
	};
	try {
		await ensureDeviceRegistered(host, {
			url: 'https://sync.example/tid.dly',
			token: 'full-wiki-token-123456789012345678901234567890',
			lastSeq: 0,
		});
		assertEquals(revokeCalled, false, 'Ticket-backed registration must rotate dead ID without self-revoking');
		assertEquals(seenDeviceIds.length, 2);
		assertEquals(seenDeviceIds[0], 'old_revoked_dev_id_1234');
		assert(seenDeviceIds[1] !== 'old_revoked_dev_id_1234');
		assertEquals(host._pendingPairingTicket, null);
	} finally {
		globalThis.fetch = origFetch;
	}
});

Deno.test('runNewDevicePairingFlow auto-rotates deviceId on 409 ETARGETDEVICEREVOKED and adjusts for fast client clock', async () => {
	try {
		globalThis.localStorage?.removeItem('tiddlypwa:device-revoked:/wiki/');
	} catch (_e) {
		// ignore
	}
	const wiki = makeMockWiki();
	const oldKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
	let storedDevice: Record<string, unknown> | null = {
		deviceId: 'old_revoked_pair_id_1234',
		keyPair: oldKp,
		publicKeySpkiB64: 'B'.repeat(80),
		deviceName: 'Old Browser',
		platform: 'Chrome on macOS',
		createdAt: 1000,
	};
	const host = {
		wiki,
		_serverClockOffsetMs: 0,
		getScopePath: () => '/wiki/',
		store: {
			getDevice: () => Promise.resolve(storedDevice),
			putDevice: (rec: Record<string, unknown>) => {
				storedDevice = rec;
				return Promise.resolve();
			},
			clearDevice: () => {
				storedDevice = null;
				return Promise.resolve();
			},
		},
	} as unknown as PwaStorageHost;

	const seenDeviceIds: string[] = [];
	const ac = new AbortController();
	let pollSawClockAdjusted = false;
	// Server clock is 5 minutes behind client clock (so server expiresAt < Date.now()!)
	const serverNow = Date.now() - 300_000;
	const serverExpiresAt = serverNow + 180_000;

	const origFetch = globalThis.fetch;
	const origSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((fn: () => void) => origSetTimeout(fn, 1)) as typeof setTimeout;
	globalThis.fetch = (_input, init) => {
		const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
		if (body.op === 'pairing_request_create') {
			seenDeviceIds.push(String(body.deviceIdB || ''));
			if (body.deviceIdB === 'old_revoked_pair_id_1234') {
				return Promise.resolve(
					new Response(JSON.stringify({ error: 'ETARGETDEVICEREVOKED' }), {
						status: 409,
						headers: { 'x-server-time': String(serverNow) },
					}),
				);
			}
			return Promise.resolve(
				new Response(
					JSON.stringify({
						ok: true,
						sessionId: 'sess-clock-12345678',
						shortCode: 'ABCD-EFGH',
						expiresAt: serverExpiresAt,
					}),
					{
						status: 200,
						headers: { 'x-server-time': String(serverNow) },
					},
				),
			);
		}
		if (body.op === 'pairing_complete') {
			pollSawClockAdjusted = true;
			ac.abort();
			return Promise.resolve(
				new Response(JSON.stringify({ ok: true, status: 'claimed', expiresAt: serverExpiresAt }), { status: 200 }),
			);
		}
		return Promise.resolve(new Response('{}', { status: 404 }));
	};
	try {
		await runNewDevicePairingFlow(host, {
			mode: 'new_device_init',
			serverUrl: 'https://sync.example/tid.dly',
			halftoken: 'halftoken_1234567890123456',
			signal: ac.signal,
			onStatus: () => {},
		});
		assertEquals(seenDeviceIds.length, 2);
		assertEquals(seenDeviceIds[0], 'old_revoked_pair_id_1234');
		assert(seenDeviceIds[1] !== 'old_revoked_pair_id_1234');
		assertEquals(
			pollSawClockAdjusted,
			true,
			'Poll loop must enter using server-adjusted clock even when client clock is fast',
		);
	} finally {
		globalThis.fetch = origFetch;
		globalThis.setTimeout = origSetTimeout;
	}
});

Deno.test('ensureDeviceRegistered without explicit pairingTicket still invokes handleDeviceRevoked on 403 EDEVICEREVOKED', async () => {
	const wiki = makeMockWiki();
	const mackey = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const oldKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
	let storedDevice: Record<string, unknown> | null = {
		deviceId: 'revoked_no_ticket_dev_1234',
		keyPair: oldKp,
		publicKeySpkiB64: 'C'.repeat(80),
		deviceName: 'Revoked Browser',
		platform: 'Chrome on macOS',
		createdAt: 1000,
	};

	const host = {
		wiki,
		mackey,
		deviceRevoked: false,
		_pendingPairingTicket: null,
		_registeredDeviceServers: new Set<string>(),
		_deviceRegisterPromises: new Map<string, Promise<void>>(),
		getScopePath: () => '/wiki/',
		getServerSyncKey: (s: { url: string; token: string }) => `${s.url}|${s.token}`,
		titlehash: () => Promise.resolve(new ArrayBuffer(32)),
		store: {
			getDevice: () => Promise.resolve(storedDevice),
			putDevice: (rec: Record<string, unknown>) => {
				storedDevice = rec;
				return Promise.resolve();
			},
			clearDevice: () => {
				storedDevice = null;
				return Promise.resolve();
			},
		},
		updateSyncUiStatus: () => 'error',
		stopRealtimeMonitor: () => {},
		clearSessionRecord: () => Promise.resolve(),
	} as unknown as PwaStorageHost;

	const origFetch = globalThis.fetch;
	globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ error: 'EDEVICEREVOKED' }), { status: 403 }));
	try {
		await assertRejects(
			() =>
				ensureDeviceRegistered(host, {
					url: 'https://sync.example/tid.dly',
					token: 'full-wiki-token-123456789012345678901234567890',
					lastSeq: 0,
				}),
		);
		assertEquals(
			host.deviceRevoked,
			true,
			'403 EDEVICEREVOKED without an explicit pairingTicket must still revoke the local device',
		);
		assertEquals(storedDevice, null, 'handleDeviceRevoked must clear the permanently revoked device record');
	} finally {
		globalThis.fetch = origFetch;
		try {
			globalThis.localStorage?.removeItem('tiddlypwa:device-revoked:/wiki/');
		} catch (_e) {
			// ignore
		}
	}
});

Deno.test('approveActivePairing cancels pairing card without revoking approving Device A on 409 ETARGETDEVICEREVOKED and 409 ECONFLICT', async () => {
	for (const errCode of ['ETARGETDEVICEREVOKED', 'ECONFLICT'] as const) {
		const wiki = makeMockWiki();
		const mackey = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const deviceAKp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
			'sign',
			'verify',
		]);
		const { publicKeySpkiB64: ephPubB } = await generateEphemeralEcdhKeyPair();
		const server = {
			url: 'https://sync.example/tid.dly',
			token: 'full-wiki-token-123456789012345678901234567890',
			lastSeq: 0,
		};
		let deviceACleared = false;
		let stepUpCalled = false;
		let sawStepUpProofHeader = false;

		const host = {
			wiki,
			mackey,
			deviceRevoked: false,
			_registeredDeviceServers: new Set([`${server.url}|${server.token}`]),
			getScopePath: () => '/wiki/',
			getServerSyncKey: (s: { url: string; token: string }) => `${s.url}|${s.token}`,
			getPrimarySyncServer: () => Promise.resolve(server),
			titlehash: () => Promise.resolve(new ArrayBuffer(32)),
			withStepUpBasebits: async (_reason: string, fn: (dek: Uint8Array<ArrayBuffer>) => Promise<unknown>) => {
				stepUpCalled = true;
				return await fn(new Uint8Array(new ArrayBuffer(32)).fill(7));
			},
			store: {
				getDevice: () =>
					Promise.resolve({
						deviceId: 'device_a_active_123456',
						keyPair: deviceAKp,
						publicKeySpkiB64: 'D'.repeat(80),
						deviceName: 'Laptop A',
						platform: 'Chrome on macOS',
						createdAt: 1000,
					}),
				putDevice: () => Promise.resolve(),
				clearDevice: () => {
					deviceACleared = true;
					return Promise.resolve();
				},
			},
		} as unknown as PwaStorageHost;
		host.rpcToServer = (srv, payload, opts) => rpcToServer(host, srv, payload, opts);

		const origFetch = globalThis.fetch;
		globalThis.fetch = (_input, init) => {
			const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
			if (body.op === 'pairing_status') {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							ok: true,
							status: 'claimed',
							sessionId: 'sess-target-revoked-1234',
							shortCode: 'WXYZ-1234',
							ephPubB,
							deviceIdB: 'revoked_target_b_123456',
							devicePubB: 'E'.repeat(80),
							deviceHint: 'Revoked Phone B',
							expiresAt: Date.now() + 180_000,
						}),
						{ status: 200 },
					),
				);
			}
			if (body.op === 'pairing_approve') {
				const hdrs = new Headers(init?.headers);
				sawStepUpProofHeader = Boolean(hdrs.get('X-TiddlyPWA-Vault-Admin-Proof'));
				return Promise.resolve(
					new Response(
						JSON.stringify({
							error: errCode,
							message: 'Target device conflict',
						}),
						{ status: 409 },
					),
				);
			}
			return Promise.resolve(new Response('{}', { status: 404 }));
		};
		try {
			wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairApproveCode', text: 'WXYZ-1234' });
			await lookupPairingCodeForApproval(host);
			assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWAPairStatus'), 'claimed');

			await approveActivePairing(host, { includeDek: false });

			assertEquals(stepUpCalled, true, `Expected step-up verification for includeDek: false (${errCode})`);
			assertEquals(sawStepUpProofHeader, true, `Expected X-TiddlyPWA-Vault-Admin-Proof header (${errCode})`);
			assertEquals(host.deviceRevoked, false, `Approving Device A must NOT be self-revoked on 409 ${errCode}`);
			assertEquals(deviceACleared, false, `Approving Device A identity must remain intact on 409 ${errCode}`);
			assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWAPairStatus'), 'idle');
			assert(
				wiki.getTiddlerText('$:/status/TiddlyPWADevicesNotice').includes('Failed to approve pairing'),
				'Expected pairing failure notice to be displayed',
			);
		} finally {
			globalThis.fetch = origFetch;
		}
	}
});
