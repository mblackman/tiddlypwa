import { assert, assertEquals, assertRejects } from '@std/assert';
import {
	handleRemovePrfSlot,
	handleRotatePassphrase,
	isInstantOpenMode,
	lockVault,
	persistTrustedDeviceSession,
	readAutoLockConfig,
	reflectPrfSlots,
	unwrapBasebitsWithPrfForStepUp,
	verifyAuthWithServer,
} from '../../src/client/crypto/session.ts';
import {
	deviceStorageKey,
	ensureLocalDeviceIdentity,
	handleUpgradeRequired,
	rpcToServer,
} from '../../src/client/pwa/devices-sharing.ts';
import { handleTabCoordEvent } from '../../src/client/pwa/push-watcher-client.ts';
import { getManualLockStorageKey, KNOWN_ERRORS, type PwaStorageHost } from '../../src/client/shared/runtime.ts';
import * as cryptoEnvelope from '../../src/client/shared/crypto_envelope.ts';
import type { KeyEnvelopeV2 } from '../../src/client/shared/crypto_envelope.ts';

function makeMockWiki() {
	const store = new Map<string, string>();
	return {
		store,
		addTiddler(tid: { title: string; text?: string }) {
			store.set(tid.title, String(tid.text ?? ''));
		},
		getTiddlerText(title: string, fallback = '') {
			return store.has(title) ? store.get(title)! : fallback;
		},
		deleteTiddler(title: string) {
			store.delete(title);
		},
		allTitles() {
			return Array.from(store.keys());
		},
		getTiddlersWithTag() {
			return [];
		},
		getTiddler(title: string) {
			return store.has(title) ? { fields: { title, text: store.get(title)! } } : undefined;
		},
		isBinaryTiddler() {
			return false;
		},
	};
}

Deno.test('Milestone 0: persistTrustedDeviceSession persists trusted_device mode and handles DataCloneError', async () => {
	const wiki = makeMockWiki();
	let savedRecord: Record<string, unknown> | null = null;
	let initLockCalls = 0;
	const broadcasts: unknown[] = [];

	const host = {
		wiki,
		enckeys: [{} as CryptoKey],
		mackey: {} as CryptoKey,
		pushKey: null,
		deviceMetaKey: null,
		shareMetaKey: null,
		watcherSignKey: null,
		watcherPubKeyB64: null,
		biometricSession: null,
		putSessionRecord: (rec: Record<string, unknown>) => {
			savedRecord = rec;
			return Promise.resolve();
		},
		initVaultLock: () => {
			initLockCalls++;
		},
		reflectStorageInfo: () => {},
		broadcastTabEvent: (evt: unknown) => {
			broadcasts.push(evt);
			return true;
		},
	} as unknown as PwaStorageHost;

	const ok = await persistTrustedDeviceSession(host, { silent: true });
	assertEquals(ok, true);
	assert(savedRecord !== null);
	assertEquals((savedRecord as Record<string, unknown>).mode, 'trusted_device');
	assertEquals('basebits' in (savedRecord as Record<string, unknown>), false);
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWARemembered'), 'yes');
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWATrustedDevice'), 'yes');
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWABiometricConfigured'), 'no');
	assertEquals(initLockCalls, 1);
	assertEquals(broadcasts.length, 1);

	// DataCloneError fallback (Private Browsing / iOS Lockdown Mode)
	const cloneHost = {
		...host,
		putSessionRecord: () => Promise.reject(Object.assign(new Error('clone failed'), { name: 'DataCloneError' })),
	} as unknown as PwaStorageHost;
	const okClone = await persistTrustedDeviceSession(cloneHost, { silent: true });
	assertEquals(okClone, false);
	assert(wiki.getTiddlerText('$:/status/TiddlyPWACryptoNotice').includes('Private Browsing'));
});

Deno.test('Milestone 0: readAutoLockConfig disables idle/background timers in Instant Open mode while keeping Privacy Veil', () => {
	const wiki = makeMockWiki();
	wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'yes' });
	wiki.addTiddler({ title: '$:/config/TiddlyPWA/AutoLockIdleMinutes', text: '15' });
	wiki.addTiddler({ title: '$:/config/TiddlyPWA/AutoLockOnBackgroundSeconds', text: '30' });
	wiki.addTiddler({ title: '$:/config/TiddlyPWA/PrivacyVeilEnabled', text: 'yes' });
	wiki.addTiddler({ title: '$:/config/TiddlyPWA/PrivacyVeilOnBlur', text: 'yes' });

	const host = { wiki, biometricSession: null } as unknown as PwaStorageHost;
	assertEquals(isInstantOpenMode(host), true);

	const cfg = readAutoLockConfig(host, {
		parseAutoLockConfig: (raw) => raw,
	});
	assertEquals(cfg.idleMinutes, '0');
	assertEquals(cfg.backgroundSeconds, 'off');
	assertEquals(cfg.privacyVeilEnabled, 'yes');
	assertEquals(cfg.privacyVeilOnBlur, 'yes');
});

Deno.test('Milestone 0: handleRemovePrfSlot refuses to delete synced PRF slot without step-up when basebits is absent', async () => {
	const wiki = makeMockWiki();
	let rpcCalled = false;
	const envelope = {
		version: 2,
		kdf: { alg: 'argon2id', m: 131072, t: 2, p: 1 },
		passphraseSlot: { salt: 'AAAA', iv: 'BBBB', wrappedDek: 'CCCC' },
		prfSlots: [
			{
				slotId: 'slot-1',
				credId: 'AAAA',
				prfSalt: 'BBBB',
				iv: 'CCCC',
				wrappedDek: 'DDDD',
				rpId: 'example.com',
				label: 'MacBook',
				createdAt: '2026-01-01T00:00:00Z',
			},
		],
	} as unknown as KeyEnvelopeV2;

	const host = {
		wiki,
		basebits: undefined,
		keyEnvelope: envelope,
		keyEnvelopeVersion: 1,
		biometricSession: null,
		rpcToServer: () => {
			rpcCalled = true;
			return Promise.resolve({});
		},
	} as unknown as PwaStorageHost;

	await handleRemovePrfSlot(host, 'slot-1');
	assertEquals(rpcCalled, false);
	assertEquals(host.keyEnvelope?.prfSlots?.length, 1);
	assert(wiki.getTiddlerText('$:/status/TiddlyPWABiometricNotice').includes('Step-up verification is required'));
});

Deno.test('Milestone 0: handleUpgradeRequired and rpcToServer handle HTTP 426 EUPGRADEREQUIRED cleanly', async () => {
	const wiki = makeMockWiki();
	let stoppedReason = '';
	let syncUiError = '';

	const host = {
		wiki,
		mackey: await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
		browserToken: 'browser-1',
		_registeredDeviceServers: new Set(['https://sync.example/tid.dly::tok']),
		getScopePath: () => '/wiki/',
		getServerSyncKey: () => 'https://sync.example/tid.dly::tok',
		titlehash: () => Promise.resolve(new ArrayBuffer(32)),
		stopRealtimeMonitor: (reason: string) => {
			stoppedReason = reason;
		},
		updateSyncUiStatus: (opts: { error?: string }) => {
			syncUiError = opts.error || '';
			return 'error';
		},
		ensureDeviceRegistered: () => Promise.resolve(),
		handleDeviceRevoked: () => {
			throw new Error('should not treat 426 as EDEVICEREVOKED');
		},
	} as unknown as PwaStorageHost;

	const origFetch = globalThis.fetch;
	const origLocation = globalThis.location;
	Object.defineProperty(globalThis, 'location', {
		value: { pathname: '/wiki/app.html', origin: 'https://sync.example' },
		configurable: true,
	});
	globalThis.fetch = () =>
		Promise.resolve(
			new Response(JSON.stringify({ error: 'EUPGRADEREQUIRED' }), {
				status: 426,
				headers: { 'content-type': 'application/json' },
			}),
		);

	try {
		await assertRejects(
			() => rpcToServer(host, { url: 'https://sync.example/tid.dly', token: 'tok', lastSeq: 0 }, { op: 'device_list' }),
			Error,
			KNOWN_ERRORS.EUPGRADEREQUIRED,
		);
		assertEquals(stoppedReason, 'paused');
		assertEquals(syncUiError, KNOWN_ERRORS.EUPGRADEREQUIRED);
		assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWAAppUpdateRequired'), 'yes');

		// Also verify direct call
		handleUpgradeRequired(host);
		assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWASyncError'), KNOWN_ERRORS.EUPGRADEREQUIRED);
	} finally {
		globalThis.fetch = origFetch;
		Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true });
	}
});

Deno.test('Deploy 2: ensureLocalDeviceIdentity creates non-extractable ECDSA P-256 keypair in IDB and cleans legacy localStorage', async () => {
	const wiki = makeMockWiki();
	const storageMap = new Map<string, string>();
	storageMap.set('tiddlypwa-device:/wiki/app.html', JSON.stringify({ deviceId: 'old', deviceSecret: 'old-secret' }));
	let storedDevice: Record<string, unknown> | null = null;

	const origLocation = globalThis.location;
	const origLocalStorage = globalThis.localStorage;
	Object.defineProperty(globalThis, 'location', {
		value: { pathname: '/wiki/app.html' },
		configurable: true,
	});
	Object.defineProperty(globalThis, 'localStorage', {
		value: {
			getItem: (k: string) => storageMap.get(k) ?? null,
			setItem: (k: string, v: string) => storageMap.set(k, v),
			removeItem: (k: string) => storageMap.delete(k),
		},
		configurable: true,
	});

	try {
		const host = {
			wiki,
			getScopePath: () => '/wiki/',
			store: {
				getDevice: () => Promise.resolve(storedDevice),
				putDevice: (rec: Record<string, unknown>) => {
					storedDevice = rec;
					return Promise.resolve();
				},
			},
		} as unknown as PwaStorageHost;
		assertEquals(deviceStorageKey(host), 'tiddlypwa-device:/wiki/');
		const loaded = await ensureLocalDeviceIdentity(host);
		assert(loaded.deviceId.length >= 16);
		assert(loaded.publicKeySpkiB64.length >= 64);
		assertEquals(loaded.keyPair.privateKey.extractable, false);
		assert(storedDevice !== null);
		assertEquals(storageMap.has('tiddlypwa-device:/wiki/app.html'), false);
	} finally {
		Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true });
		Object.defineProperty(globalThis, 'localStorage', { value: origLocalStorage, configurable: true });
	}
});

Deno.test('Milestone 0: lockVault(manual) in Instant Open mode sets scope-keyed localStorage gate and zeroizes pending step-up DEK', async () => {
	const wiki = makeMockWiki();
	wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'yes' });
	const lsMap = new Map<string, string>();
	const ssMap = new Map<string, string>();
	const pendingDek = new Uint8Array([1, 2, 3, 4]);

	const origLocalStorage = globalThis.localStorage;
	const origSessionStorage = globalThis.sessionStorage;
	const origLocation = globalThis.location;
	const origTw = (globalThis as Record<string, unknown>).$tw;
	let reloaded = false;

	Object.defineProperty(globalThis, 'localStorage', {
		value: {
			getItem: (k: string) => lsMap.get(k) ?? null,
			setItem: (k: string, v: string) => lsMap.set(k, v),
			removeItem: (k: string) => lsMap.delete(k),
		},
		configurable: true,
	});
	Object.defineProperty(globalThis, 'sessionStorage', {
		value: {
			getItem: (k: string) => ssMap.get(k) ?? null,
			setItem: (k: string, v: string) => ssMap.set(k, v),
			removeItem: (k: string) => ssMap.delete(k),
		},
		configurable: true,
	});
	Object.defineProperty(globalThis, 'location', {
		value: {
			reload: () => {
				reloaded = true;
			},
		},
		configurable: true,
	});
	(globalThis as Record<string, unknown>).$tw = { syncer: {} };

	try {
		const host = {
			wiki,
			biometricSession: null,
			pendingBiometricStep2: { stepUpDek: pendingDek, stepUpTimer: null },
			getScopePath: () => '/notes/',
			stopRealtimeMonitor: () => {},
			broadcastTabEvent: () => true,
		} as unknown as PwaStorageHost;

		await lockVault(host, { reason: 'manual' });
		assertEquals(lsMap.get(getManualLockStorageKey('/notes/')), '1');
		assertEquals(Array.from(pendingDek), [0, 0, 0, 0]);
		assertEquals(host.pendingBiometricStep2, null);
		assertEquals(reloaded, true);
	} finally {
		Object.defineProperty(globalThis, 'localStorage', { value: origLocalStorage, configurable: true });
		Object.defineProperty(globalThis, 'sessionStorage', { value: origSessionStorage, configurable: true });
		Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true });
		if (origTw === undefined) delete (globalThis as Record<string, unknown>).$tw;
		else (globalThis as Record<string, unknown>).$tw = origTw;
	}
});

Deno.test('Milestone 0: multi-tab session-updated and vault-locked keep TrustedDevice status and Auto-Lock synced', async () => {
	const wiki = makeMockWiki();
	let syncLockCalls = 0;
	const host = {
		wiki,
		biometricSession: null,
		syncVaultLockConfig: () => {
			syncLockCalls++;
		},
	} as unknown as PwaStorageHost;

	await handleTabCoordEvent(host, { type: 'session-updated', remembered: true, biometric: false });
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWARemembered'), 'yes');
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWATrustedDevice'), 'yes');
	assertEquals(syncLockCalls, 1);

	await handleTabCoordEvent(host, { type: 'vault-locked' });
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWARemembered'), 'no');
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWATrustedDevice'), 'no');
	assertEquals(syncLockCalls, 2);
});

Deno.test('Milestone 0: verifyAuthWithServer delegates HTTP 426 to handleUpgradeRequired', async () => {
	let upgradeCalled = false;
	const host = {
		mackey: await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
		titlehash: () => Promise.resolve(new ArrayBuffer(32)),
		buildSignedDeviceHeaders: () =>
			Promise.resolve({ 'X-TiddlyPWA-Device-Id': 'dev-1', 'X-TiddlyPWA-Device-Proof': 'p.s' }),
		handleUpgradeRequired: () => {
			upgradeCalled = true;
		},
	} as unknown as PwaStorageHost;

	const origFetch = globalThis.fetch;
	globalThis.fetch = () =>
		Promise.resolve(new Response(JSON.stringify({ error: 'EUPGRADEREQUIRED' }), { status: 426 }));
	try {
		const res = await verifyAuthWithServer(host, 'https://sync.example/tid.dly', 'tok');
		assertEquals(res.ok, false);
		assertEquals(res.reason, 'EUPGRADEREQUIRED');
		assertEquals(upgradeCalled, true);
	} finally {
		globalThis.fetch = origFetch;
	}
});

Deno.test('Milestone 0: unwrapBasebitsWithPrfForStepUp includes single-slot eval fallback and transports', async () => {
	const dek = crypto.getRandomValues(new Uint8Array(32));
	const credId = crypto.getRandomValues(new Uint8Array(16));
	const prfSalt = crypto.getRandomValues(new Uint8Array(32));
	const prfOutput = crypto.getRandomValues(new Uint8Array(32));
	const slot = await cryptoEnvelope.createPrfSlot({
		dek,
		credId,
		prfSalt,
		prfOutput,
		rpId: 'example.com',
		label: 'Phone',
		transports: ['hybrid', 'internal'],
		synced: true,
	});

	let capturedOptions: CredentialRequestOptions | undefined;
	const origNav = globalThis.navigator;
	const origLocation = globalThis.location;
	const origPkc = (globalThis as Record<string, unknown>).PublicKeyCredential;
	const origSecure = (globalThis as Record<string, unknown>).isSecureContext;
	Object.defineProperty(globalThis, 'PublicKeyCredential', {
		value: function PublicKeyCredential() {},
		configurable: true,
	});
	Object.defineProperty(globalThis, 'isSecureContext', {
		value: true,
		configurable: true,
	});
	Object.defineProperty(globalThis, 'location', {
		value: { hostname: 'example.com' },
		configurable: true,
	});
	Object.defineProperty(globalThis, 'navigator', {
		value: {
			credentials: {
				get: (opts: CredentialRequestOptions) => {
					capturedOptions = opts;
					return Promise.resolve({
						rawId: credId.buffer,
						getClientExtensionResults: () => ({ prf: { results: { first: prfOutput.buffer } } }),
					});
				},
			},
		},
		configurable: true,
	});

	try {
		const host = {
			biometricSession: null,
			keyEnvelope: { version: 2, prfSlots: [slot] },
		} as unknown as PwaStorageHost;
		const unwrapped = await unwrapBasebitsWithPrfForStepUp(host);
		assertEquals(Array.from(unwrapped), Array.from(dek));
		const pk = capturedOptions?.publicKey;
		assert(pk && pk.allowCredentials && pk.allowCredentials.length === 1);
		assertEquals(pk.allowCredentials[0].transports, ['hybrid', 'internal']);
		const prfExt = (pk.extensions as Record<string, Record<string, unknown>>)?.prf;
		assert(prfExt && 'eval' in prfExt && 'evalByCredential' in prfExt);
	} finally {
		Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true });
		Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true });
		if (origPkc === undefined) delete (globalThis as Record<string, unknown>).PublicKeyCredential;
		else Object.defineProperty(globalThis, 'PublicKeyCredential', { value: origPkc, configurable: true });
		if (origSecure === undefined) delete (globalThis as Record<string, unknown>).isSecureContext;
		else Object.defineProperty(globalThis, 'isSecureContext', { value: origSecure, configurable: true });
	}
});

Deno.test('Milestone 0: handleRotatePassphrase surfaces non-OperationError failures accurately', async () => {
	const wiki = makeMockWiki();
	wiki.addTiddler({ title: '$:/temp/TiddlyPWACurrentPassphrase', text: 'old-pass' });
	wiki.addTiddler({ title: '$:/temp/TiddlyPWANewPassphrase', text: 'new-pass-123' });
	wiki.addTiddler({ title: '$:/temp/TiddlyPWAConfirmPassphrase', text: 'new-pass-123' });

	const host = {
		wiki,
		basebits: undefined,
		keyEnvelope: null,
	} as unknown as PwaStorageHost;

	await handleRotatePassphrase(host, () => {
		throw new Error('should not run worker without v2 envelope');
	});
	const notice = wiki.getTiddlerText('$:/status/TiddlyPWACryptoNotice');
	assert(notice.includes('Failed to verify current passphrase'));
	assert(!notice.includes('Current passphrase is incorrect'));
});

Deno.test('Milestone 0: banner-upgrade.tid exposes 1-tap reload prompt for TiddlyPWAAppUpdateRequired', async () => {
	const text = await Deno.readTextFile('plugins/tiddlypwa/banner-upgrade.tid');
	assert(text.includes('$:/status/TiddlyPWAAppUpdateRequired'));
	assert(text.includes('tiddlypwa-reload-plugins'));
});

Deno.test('Milestone 3: reflectPrfSlots separates wiki-wide BiometricConfigured from device-local LocalBiometric', async () => {
	const wiki = makeMockWiki();
	const host = {
		wiki,
		biometricSession: null,
		keyEnvelope: {
			version: 2,
			prfSlots: [{ slotId: 'slot-other-device', synced: true, createdAt: 1000 }],
		},
	} as unknown as PwaStorageHost;

	await reflectPrfSlots(host);
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWABiometricConfigured'), 'yes');
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWALocalBiometric'), 'no');

	host.biometricSession = {
		mode: 'biometric_prf',
		slotId: 'slot-this-device',
		createdAt: 2000,
	} as unknown as PwaStorageHost['biometricSession'];
	await reflectPrfSlots(host);
	assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWALocalBiometric'), 'yes');

	const devicesTid = await Deno.readTextFile('plugins/tiddlypwa/config-devices.tid');
	assert(devicesTid.includes('$:/status/TiddlyPWALocalBiometric'));
	assert(!devicesTid.includes('tiddlypwa-status-pill-warning'));
	assert(devicesTid.includes('tiddlypwa-status-pill-warn'));
});

Deno.test('verifyAuthWithServer recovers from 401 ETIMESYNC/EREPLAY, 200 deviceRevoked, and 403 EDEVICEREVOKED fallback', async () => {
	const mackey = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const makeHost = () => {
		let cleared = 0;
		const host = {
			mackey,
			_localDeviceIdentity: { deviceId: 'revoked-dev-1' },
			_registeredDeviceServers: new Set(['srv']),
			_serverClockOffsetMs: 0,
			store: {
				clearDevice: () => {
					cleared++;
					return Promise.resolve();
				},
			},
			titlehash: () => Promise.resolve(new ArrayBuffer(32)),
			buildSignedDeviceHeaders: () =>
				Promise.resolve({ 'X-TiddlyPWA-Device-Id': 'revoked-dev-1', 'X-TiddlyPWA-Device-Proof': 'p.s' }),
		} as unknown as PwaStorageHost;
		return { host, getCleared: () => cleared };
	};

	const origFetch = globalThis.fetch;
	try {
		// 1. 401 ETIMESYNC updates clock offset and retries once
		let calls = 0;
		const futureServerMs = Date.now() + 180_000;
		globalThis.fetch = () => {
			calls++;
			if (calls === 1) {
				return Promise.resolve(
					new Response(JSON.stringify({ error: 'ETIMESYNC' }), {
						status: 401,
						headers: { 'x-server-time': String(futureServerMs) },
					}),
				);
			}
			return Promise.resolve(
				new Response(JSON.stringify({ ok: true, deviceRegistered: true, pairingRequired: false }), { status: 200 }),
			);
		};
		const { host: h1 } = makeHost();
		const res1 = await verifyAuthWithServer(h1, 'https://sync.example/tid.dly', 'tok');
		assertEquals(calls, 2);
		assertEquals(res1.ok, true);
		assert(Math.abs((h1._serverClockOffsetMs || 0) - 180_000) < 5_000);

		// 2. 200 { deviceRevoked: true } clears local dead device identity
		globalThis.fetch = () =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						ok: true,
						deviceRegistered: false,
						pairingRequired: true,
						deviceRevoked: true,
						wipeRequested: false,
					}),
					{ status: 200 },
				),
			);
		const { host: h2, getCleared: getCleared2 } = makeHost();
		const res2 = await verifyAuthWithServer(h2, 'https://sync.example/tid.dly', 'tok');
		assertEquals(res2.ok, true);
		assertEquals(res2.deviceRegistered, false);
		assertEquals((res2 as { deviceRevoked?: boolean }).deviceRevoked, true);
		assertEquals(getCleared2(), 1);
		assertEquals(h2._localDeviceIdentity, undefined);

		// 3. Older-server 403 EDEVICEREVOKED fallback clears dead device identity and retries once
		let fallbackCalls = 0;
		globalThis.fetch = () => {
			fallbackCalls++;
			if (fallbackCalls === 1) {
				return Promise.resolve(new Response(JSON.stringify({ error: 'EDEVICEREVOKED' }), { status: 403 }));
			}
			return Promise.resolve(
				new Response(JSON.stringify({ ok: true, deviceRegistered: false, pairingRequired: true }), { status: 200 }),
			);
		};
		const { host: h3, getCleared: getCleared3 } = makeHost();
		const res3 = await verifyAuthWithServer(h3, 'https://sync.example/tid.dly', 'tok');
		assertEquals(fallbackCalls, 2);
		assertEquals(res3.ok, true);
		assertEquals(getCleared3(), 1);
	} finally {
		globalThis.fetch = origFetch;
	}
});
