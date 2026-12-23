/// <reference lib="dom" />
import { assert, assertEquals, assertRejects } from '@std/assert';
import { handleDeviceRevoked } from '../../src/client/pwa/devices-sharing.ts';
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
			contains: (name: string) => name === 'tiddlers' || name === 'blobs',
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
	assertEquals(lockVaultCall.storesClearedBeforeLock.sort(), ['blobs', 'tiddlers']);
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
