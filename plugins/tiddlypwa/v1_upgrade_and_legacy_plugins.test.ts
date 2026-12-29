/// <reference lib="dom" />
import { assert, assertEquals, assertExists, assertNotEquals } from '@std/assert';
import { runGetStatus } from '../../src/client/crypto/bootstrap-flow.ts';
import * as pluginLifecycle from '../../src/client/plugins/plugin-lifecycle.ts';
import { ensureInitialKeyEnvelopeUploaded } from '../../src/client/pwa/devices-sharing.ts';
import * as cryptoEnvelope from '../../src/client/shared/crypto_envelope.ts';
import { b64dec, b64encSync } from '../../src/client/shared/encoding.ts';
import { type PwaStorageHost, setTw, type Tw5Runtime, utfenc } from '../../src/client/shared/runtime.ts';

function keyToString(k: unknown): string {
	if (k instanceof ArrayBuffer) return b64encSync(k);
	if (ArrayBuffer.isView(k)) return b64encSync(k);
	return String(k);
}

function createMockIndexedDB() {
	const dbs = new Map<string, Map<string, Map<string, unknown>>>();

	const makeDbWrapper = (stores: Map<string, Map<string, unknown>>) => ({
		objectStoreNames: {
			contains: (name: string) => stores.has(name),
		},
		createObjectStore: (name: string) => {
			if (!stores.has(name)) stores.set(name, new Map());
			return {};
		},
		close: () => {},
		onversionchange: null as (() => void) | null,
		transaction: (_storeNames: string | string[], _mode = 'readonly') => {
			let txErr: unknown = null;
			const tx = {
				error: null as unknown,
				oncomplete: null as (() => void) | null,
				onerror: null as (() => void) | null,
				objectStore: (storeName: string) => {
					const map = stores.get(storeName) ?? new Map<string, unknown>();
					stores.set(storeName, map);
					const makeReq = <T>(fn: () => T) => {
						const req = {
							result: undefined as unknown as T,
							error: null as unknown,
							onsuccess: null as ((evt: { target: unknown }) => void) | null,
							onerror: null as ((evt: { target: unknown; preventDefault?: () => void }) => void) | null,
						};
						queueMicrotask(() => {
							try {
								req.result = fn();
								req.onsuccess?.({ target: req });
							} catch (err) {
								req.error = err;
								txErr = err;
								tx.error = err;
								req.onerror?.({ target: req, preventDefault() {} });
							}
						});
						return req;
					};
					return {
						get: (k: unknown) => makeReq(() => map.get(keyToString(k))),
						getAll: () => makeReq(() => Array.from(map.values())),
						openCursor: () => {
							const values = Array.from(map.values());
							let idx = 0;
							const req = {
								result: null as unknown,
								error: null as unknown,
								onsuccess: null as ((evt: { target: unknown }) => void) | null,
								onerror: null as ((evt: { target: unknown }) => void) | null,
							};
							const step = () => {
								queueMicrotask(() => {
									if (idx < values.length) {
										const val = values[idx++];
										req.result = { value: val, continue: step };
									} else {
										req.result = null;
									}
									req.onsuccess?.({ target: req });
								});
							};
							step();
							return req;
						},
						put: (val: Record<string, unknown>, explicitKey?: unknown) =>
							makeReq(() => {
								const rawKey = explicitKey !== undefined
									? explicitKey
									: (val.thash !== undefined ? val.thash : val.key);
								const ks = keyToString(rawKey);
								map.set(ks, val);
								return rawKey;
							}),
						delete: (k: unknown) =>
							makeReq(() => {
								map.delete(keyToString(k));
								return undefined;
							}),
					};
				},
			};
			queueMicrotask(() => {
				queueMicrotask(() => {
					if (txErr) tx.onerror?.();
					else tx.oncomplete?.();
				});
			});
			return tx;
		},
	});

	const mockIdb = {
		open: (dbName: string, _version?: number) => {
			const req = {
				result: null as unknown,
				error: null as unknown,
				onupgradeneeded: null as ((evt: { target: unknown; oldVersion: number }) => void) | null,
				onsuccess: null as ((evt: { target: unknown }) => void) | null,
				onerror: null as ((evt: { target: unknown }) => void) | null,
				onblocked: null as (() => void) | null,
			};
			queueMicrotask(() => {
				let stores = dbs.get(dbName);
				const isNew = !stores;
				if (!stores) {
					stores = new Map();
					dbs.set(dbName, stores);
				}
				const wrapper = makeDbWrapper(stores);
				req.result = wrapper;
				if (isNew && req.onupgradeneeded) {
					req.onupgradeneeded({ target: req, oldVersion: 0 });
				}
				req.onsuccess?.({ target: req });
			});
			return req;
		},
		deleteDatabase: (dbName: string) => {
			const req = {
				onsuccess: null as (() => void) | null,
				onerror: null as (() => void) | null,
				onblocked: null as (() => void) | null,
			};
			queueMicrotask(() => {
				dbs.delete(dbName);
				req.onsuccess?.();
			});
			return req;
		},
	};

	return { mockIdb, dbs };
}

async function deterministicFakeArgon2(
	pw: Uint8Array,
	salt: Uint8Array,
	opts: Record<string, number>,
): Promise<Uint8Array<ArrayBuffer>> {
	const meta = utfenc.encode(`argon2id:m=${opts.m ?? 0}:t=${opts.t ?? 0}:p=${opts.p ?? 1}:`);
	const buf = new Uint8Array(meta.length + pw.length + salt.length);
	buf.set(meta, 0);
	buf.set(pw, meta.length);
	buf.set(salt, meta.length + pw.length);
	const digest = await crypto.subtle.digest('SHA-256', buf);
	return new Uint8Array(digest);
}

function createMockWiki() {
	const tiddlers = new Map<string, { fields: Record<string, unknown>; getFieldString: (k: string) => string }>();
	const makeTiddler = (fields: Record<string, unknown>) => ({
		fields: { ...fields },
		getFieldString(k: string) {
			const v = this.fields[k];
			return v === undefined || v === null ? '' : String(v);
		},
	});
	const wiki = {
		tiddlers,
		addTiddler(t: Record<string, unknown> | { fields: Record<string, unknown> }) {
			const fields = 'fields' in t && t.fields && typeof t.fields === 'object'
				? (t.fields as Record<string, unknown>)
				: (t as Record<string, unknown>);
			const title = String(fields.title || '');
			if (title) tiddlers.set(title, makeTiddler(fields));
		},
		deleteTiddler(title: string) {
			tiddlers.delete(title);
		},
		getTiddler(title: string) {
			return tiddlers.get(title);
		},
		getTiddlerText(title: string, defaultText = '') {
			const t = tiddlers.get(title);
			return t && typeof t.fields.text === 'string' ? t.fields.text : defaultText;
		},
		tiddlerExists(title: string) {
			return tiddlers.has(title);
		},
		allTitles() {
			return Array.from(tiddlers.keys());
		},
		getTiddlersWithTag(_tag: string) {
			return [] as string[];
		},
		isBinaryTiddler(_title: string) {
			return false;
		},
	};
	return { wiki, makeTiddler };
}

function installMockTw(wiki: ReturnType<typeof createMockWiki>['wiki']) {
	class MockTiddler {
		fields: Record<string, unknown>;
		constructor(fields: Record<string, unknown>) {
			this.fields = { ...fields };
		}
		getFieldString(k: string) {
			const v = this.fields[k];
			return v === undefined || v === null ? '' : String(v);
		}
	}
	const tw = {
		Tiddler: MockTiddler,
		wiki,
		utils: {
			htmlEncode: (s: string) => String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
		},
	} as unknown as Tw5Runtime;
	setTw(tw);
	return tw;
}

function createMockHostForBootstrap(opts: {
	salt: Uint8Array<ArrayBuffer>;
	freshDb: boolean;
	passwords: string[];
	expectedBasebits: Uint8Array<ArrayBuffer>;
	primaryServer?: { url: string; token: string; lastSeq: number; lastSync: Date } | null;
	verifyAuth?: (url: string, token: string, currentBasebits?: Uint8Array) => { ok: boolean; reason?: string };
	rpcHandler?: (
		server: { url: string; token: string },
		payload: Record<string, unknown>,
		rpcOpts?: unknown,
	) => Promise<Record<string, unknown>>;
}) {
	const { wiki } = createMockWiki();
	installMockTw(wiki);
	const feedbacks: string[] = [];
	const savedMetas: Array<
		{ salt?: Uint8Array; keyEnvelope?: cryptoEnvelope.KeyEnvelopeV2 | null; keyEnvelopeVersion?: number }
	> = [];
	const rpcCalls: Array<{ payload: Record<string, unknown>; opts?: unknown }> = [];
	let pwIndex = 0;
	let backgroundSyncCalls = 0;

	const modal = {
		showModal() {},
		showModalDelayed() {},
		close() {},
		setProgress() {},
		setFeedback(html: string) {
			feedbacks.push(html);
		},
		setBody() {},
		setFresh() {},
		showForm() {},
		hideForm() {},
		showGiveUpButtonDelayed() {},
		abortGiveUpButton() {},
		enableRecoveryKeyOption() {},
		setPairedNotice() {},
		setIosInstallNotice() {},
		setTrustDeviceDefault() {},
		setTrustDeviceVisible() {},
		isTrustDeviceChecked: () => false,
		addTokenInput() {},
		setSaltValidator() {},
		addSaltInput() {},
		isRecoveryMode: () => false,
		showBiometricPrompt() {},
		clearBiometricPrompt() {},
		formSubmitted(): Promise<string> {
			if (pwIndex >= opts.passwords.length) {
				// Simulate modal closed / no more submissions
				host.modal = undefined;
				return Promise.resolve('');
			}
			return Promise.resolve(opts.passwords[pwIndex++]);
		},
	};

	const fakeDb = {
		close() {},
		transaction() {
			return {
				objectStore() {
					return {
						getAll() {
							const req: Record<string, unknown> = {};
							queueMicrotask(() => {
								req.result = opts.freshDb ? [] : [{ salt: opts.salt, keyEnvelope: null, keyEnvelopeVersion: 0 }];
								(req.onsuccess as ((e: { target: unknown }) => void) | undefined)?.({ target: req });
							});
							return req;
						},
						openCursor() {
							const req: Record<string, unknown> = {};
							queueMicrotask(() => {
								req.result = opts.freshDb ? null : { value: { thash: new Uint8Array([1]) } };
								(req.onsuccess as ((e: { target: unknown }) => void) | undefined)?.({ target: req });
							});
							return req;
						},
						put(_val: unknown, _key?: unknown) {
							const req: Record<string, unknown> = {};
							queueMicrotask(() => {
								req.result = _key ?? 'meta';
								(req.onsuccess as ((e: { target: unknown }) => void) | undefined)?.({ target: req });
							});
							return req;
						},
					};
				},
			};
		},
	};

	let currentServer = opts.primaryServer ?? null;

	const host = {
		wiki,
		db: fakeDb,
		store: null,
		ready: false,
		modal,
		logger: { log() {}, alert() {} },
		salt: opts.freshDb ? undefined : opts.salt,
		keyEnvelope: null as cryptoEnvelope.KeyEnvelopeV2 | null,
		keyEnvelopeVersion: 0,
		basebits: undefined as Uint8Array<ArrayBuffer> | undefined,
		enckeys: undefined as CryptoKey[] | undefined,
		mackey: undefined as CryptoKey | undefined,
		biometricSession: null,
		deviceRevoked: false,
		getScopePath: () => '/test-v1-wiki/',
		ensureTabCoordinator: () => null,
		getOsLaunch: () => null,
		getSessionRecord: () => Promise.resolve(null),
		missingFeaturesWarning: () => [false, ''] as [boolean, string],
		releaseBoot() {},
		async deriveKeysFromBasebits(basebits: Uint8Array<ArrayBuffer>) {
			host.enckeys = await cryptoEnvelope.deriveTiddlerEncKeysFromBasebits(basebits);
			host.mackey = host.enckeys[0];
		},
		verifyAuthWithServer(url: string, token: string) {
			if (opts.verifyAuth) {
				return Promise.resolve(opts.verifyAuth(url, token, host.basebits));
			}
			const matches = Boolean(
				host.basebits &&
					host.basebits.length === opts.expectedBasebits.length &&
					host.basebits.every((b, i) => b === opts.expectedBasebits[i]),
			);
			return Promise.resolve(matches ? { ok: true } : { ok: false, reason: 'EAUTH' });
		},
		initialRead() {
			if (opts.freshDb) return Promise.resolve(true);
			const matches = Boolean(
				host.basebits &&
					host.basebits.length === opts.expectedBasebits.length &&
					host.basebits.every((b, i) => b === opts.expectedBasebits[i]),
			);
			return Promise.resolve(matches);
		},
		saveMetadata() {
			savedMetas.push({
				salt: host.salt ? new Uint8Array(host.salt) : undefined,
				keyEnvelope: host.keyEnvelope,
				keyEnvelopeVersion: host.keyEnvelopeVersion,
			});
			return Promise.resolve();
		},
		getPrimarySyncServer: () => Promise.resolve(currentServer),
		getSyncServers: () => Promise.resolve(currentServer ? [currentServer] : []),
		putPrimarySyncServer(s: { url: string; token: string; lastSeq: number; lastSync: Date }) {
			currentServer = s;
			return Promise.resolve();
		},
		async rpcToServer(
			server: { url: string; token: string },
			payload: Record<string, unknown>,
			rpcOpts?: unknown,
		) {
			rpcCalls.push({ payload, opts: rpcOpts });
			if (opts.rpcHandler) return await opts.rpcHandler(server, payload, rpcOpts);
			if (payload.op === 'update_key_envelope') {
				return { ok: true, keyEnvelopeVersion: 1 };
			}
			if (payload.op === 'get_legacy_plugins') {
				return { plugins: [], count: 0 };
			}
			return { ok: true };
		},
		backgroundSync() {
			backgroundSyncCalls++;
		},
		reflectSplashCache() {},
		initVaultLock() {},
		syncWakeLockPin() {},
		syncAppBadge() {},
		ensureLocalDeviceIdentity: () =>
			Promise.resolve({ deviceId: 'dev-1', platform: 'test', publicKeySpkiB64: '', keyPair: {} as CryptoKeyPair }),
		drainStagedCaptures: () => Promise.resolve({ drainedCount: 0, createdTitles: [], failedIds: [] }),
		stripExpiredLocalTrashPayloads: () => Promise.resolve(0),
		updateTrashCount: () => Promise.resolve({ count: 0, bytes: 0 }),
		reflectSyncServers: () => Promise.resolve(),
		reflectStorageInfo() {},
		probeBiometricCapabilities: () => Promise.resolve('no' as const),
		reflectCryptoStatus() {},
		reflectPrfSlots: () => Promise.resolve(),
		updatePairUrl: () => Promise.resolve(),
		ensureSaverHydrationWrapper() {},
		initServiceWorker: () => Promise.resolve(),
		broadcastTabEvent: () => false,
		clearSessionRecord: () => Promise.resolve(),
		deleteDatabaseSafe: () => Promise.resolve(),
	} as unknown as PwaStorageHost;

	return {
		host,
		feedbacks,
		savedMetas,
		rpcCalls,
		getBackgroundSyncCalls: () => backgroundSyncCalls,
	};
}

Deno.test('Bug #6: legacy v1 wiki unlocks with v1 Argon2id params and auto-upgrades to v2 keyEnvelope', async () => {
	const origLocation = globalThis.location;
	const origFetch = globalThis.fetch;
	const origIndexedDB = globalThis.indexedDB;
	const { mockIdb } = createMockIndexedDB();

	try {
		Object.defineProperty(globalThis, 'location', {
			value: {
				pathname: '/w/app.html',
				search: '',
				hash: '',
				origin: 'https://wiki.example.com',
				href: 'https://wiki.example.com/w/app.html',
			},
			configurable: true,
		});
		Object.defineProperty(globalThis, 'indexedDB', { value: mockIdb, configurable: true });
		globalThis.fetch = (() => Promise.resolve(new Response(JSON.stringify({}), { status: 200 }))) as typeof fetch;

		const v1Salt = new Uint8Array(32).fill(7);
		const passphrase = 'correct-v1-password';
		const expectedBasebits = await deterministicFakeArgon2(utfenc.encode(passphrase), v1Salt, {
			m: 1 << 17,
			t: 2,
			p: 1,
		});
		const argonCalls: Array<{ salt: Uint8Array; opts: Record<string, number> }> = [];

		const mockAW = {
			hashOnce: async (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) => {
				argonCalls.push({ salt: new Uint8Array(salt), opts: { ...opts } });
				return await deterministicFakeArgon2(pw, salt, opts);
			},
			disposePrewarmed() {},
		};

		const { host, feedbacks, savedMetas, rpcCalls } = createMockHostForBootstrap({
			salt: v1Salt,
			freshDb: false,
			passwords: [passphrase],
			expectedBasebits,
			primaryServer: { url: 'https://wiki.example.com/tid.dly', token: 'tok123456', lastSeq: 10, lastSync: new Date() },
		});

		await runGetStatus(host, () => mockAW);
		// Let afterUnlock async IIFE complete
		await new Promise((r) => setTimeout(r, 30));

		// Should NOT have shown legacy v1 unsupported error
		assert(
			!feedbacks.some((f) => f.includes('Unsupported legacy v1')),
			`Unexpected v1 block feedback: ${feedbacks.join(' | ')}`,
		);
		assertExists(host.basebits, 'host.basebits should be populated after v1 unlock');
		assertEquals(
			Array.from(host.basebits!),
			Array.from(expectedBasebits),
			'v1 basebits must match v0.8.0 Argon2id derivation',
		);
		assertExists(host.keyEnvelope, 'v1 unlock must auto-create v2 keyEnvelope');
		assertEquals(host.keyEnvelope!.version, 2);
		assert(cryptoEnvelope.validateEnvelopeStructure(host.keyEnvelope!).valid, 'auto-created envelope must be valid');

		// New v2 salt must differ from v1 salt so KEK != DEK
		const v2Salt = b64dec(host.keyEnvelope!.passphraseSlot.salt);
		assertNotEquals(b64encSync(v2Salt), b64encSync(v1Salt), 'v2 passphraseSlot salt should be fresh');

		// Unwrapping the auto-created v2 envelope with the same passphrase must recover original v1 basebits
		const kekBytes = await deterministicFakeArgon2(
			utfenc.encode(passphrase),
			v2Salt,
			{ m: host.keyEnvelope!.kdf.m, t: host.keyEnvelope!.kdf.t, p: host.keyEnvelope!.kdf.p },
		);
		const unwrappedDek = await cryptoEnvelope.unwrapDekWithKek({ envelope: host.keyEnvelope!, kekBytes });
		assertEquals(Array.from(unwrappedDek), Array.from(expectedBasebits), 'v2 envelope must wrap exact v1 basebits');

		// Metadata must be persisted locally and envelope uploaded to server
		assert(savedMetas.length >= 1, 'host.saveMetadata() must be called after v1 -> v2 auto-upgrade');
		const uploadCall = rpcCalls.find((c) => c.payload.op === 'update_key_envelope');
		assertExists(uploadCall, 'must upload auto-upgraded keyEnvelope to server via update_key_envelope');
		assertEquals(uploadCall!.payload.expectedVersion, 0);
		assertEquals(host.keyEnvelopeVersion, 1, 'keyEnvelopeVersion should update to server-confirmed version');
	} finally {
		Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true });
		Object.defineProperty(globalThis, 'indexedDB', { value: origIndexedDB, configurable: true });
		globalThis.fetch = origFetch;
		setTw(null);
	}
});

Deno.test('Bug #6: wrong v1 passphrase fails cleanly without saving or uploading a bogus envelope, and retry succeeds', async () => {
	const origLocation = globalThis.location;
	const origFetch = globalThis.fetch;
	const origIndexedDB = globalThis.indexedDB;
	const { mockIdb } = createMockIndexedDB();

	try {
		Object.defineProperty(globalThis, 'location', {
			value: {
				pathname: '/w/app.html',
				search: '',
				hash: '',
				origin: 'https://wiki.example.com',
				href: 'https://wiki.example.com/w/app.html',
			},
			configurable: true,
		});
		Object.defineProperty(globalThis, 'indexedDB', { value: mockIdb, configurable: true });
		globalThis.fetch = (() => Promise.resolve(new Response(JSON.stringify({}), { status: 200 }))) as typeof fetch;

		const v1Salt = new Uint8Array(32).fill(9);
		const goodPass = 'right-v1-pass';
		const expectedBasebits = await deterministicFakeArgon2(utfenc.encode(goodPass), v1Salt, { m: 1 << 17, t: 2, p: 1 });

		const mockAW = {
			hashOnce: (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) =>
				deterministicFakeArgon2(pw, salt, opts),
			disposePrewarmed() {},
		};

		// Attempt 1: only wrong password -> modal closes without unlocking
		const badRun = createMockHostForBootstrap({
			salt: v1Salt,
			freshDb: false,
			passwords: ['wrong-password'],
			expectedBasebits,
			primaryServer: { url: 'https://wiki.example.com/tid.dly', token: 'tok123456', lastSeq: 10, lastSync: new Date() },
		});
		await runGetStatus(badRun.host, () => mockAW);
		await new Promise((r) => setTimeout(r, 20));
		assertEquals(badRun.host.keyEnvelope, null, 'wrong v1 password must NOT create keyEnvelope');
		assertEquals(badRun.savedMetas.length, 0, 'wrong v1 password must NOT save metadata');
		assertEquals(
			badRun.rpcCalls.filter((c) => c.payload.op === 'update_key_envelope').length,
			0,
			'wrong v1 password must NOT upload keyEnvelope',
		);
		assert(badRun.feedbacks.some((f) => f.includes('Wrong password!')), 'wrong v1 password must show feedback');

		// Attempt 2: wrong password first, then right password -> recovers and upgrades
		const retryRun = createMockHostForBootstrap({
			salt: v1Salt,
			freshDb: false,
			passwords: ['wrong-password', goodPass],
			expectedBasebits,
			primaryServer: { url: 'https://wiki.example.com/tid.dly', token: 'tok123456', lastSeq: 10, lastSync: new Date() },
		});
		await runGetStatus(retryRun.host, () => mockAW);
		await new Promise((r) => setTimeout(r, 30));
		assertExists(retryRun.host.keyEnvelope, 'retry with right password must upgrade to v2');
		assertEquals(retryRun.host.keyEnvelopeVersion, 1);
	} finally {
		Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true });
		Object.defineProperty(globalThis, 'indexedDB', { value: origIndexedDB, configurable: true });
		globalThis.fetch = origFetch;
		setTw(null);
	}
});

Deno.test('Bug #5: migrateLegacyServerPlugins imports preserved v0.8.0 plugins into wiki + encrypted IDB + boot_records and clears server', async () => {
	const origIndexedDB = globalThis.indexedDB;
	const { mockIdb, dbs } = createMockIndexedDB();

	try {
		Object.defineProperty(globalThis, 'indexedDB', { value: mockIdb, configurable: true });

		const { wiki } = createMockWiki();
		installMockTw(wiki);

		const basebits = crypto.getRandomValues(new Uint8Array(32));
		const enckeys = await cryptoEnvelope.deriveTiddlerEncKeysFromBasebits(basebits);
		const mackey = enckeys[0];
		const savedTitles: string[] = [];
		const rpcOps: string[] = [];
		let flushed = false;
		let synced = false;

		const tier2Plugin = {
			title: '$:/plugins/user/custom-js',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/user/custom-js/macro.js': {
						title: '$:/plugins/user/custom-js/macro.js',
						type: 'application/javascript',
						'module-type': 'macro',
						text: 'exports.name = "hello";',
					},
				},
			}),
		};
		const tier1Theme = {
			title: '$:/themes/user/clean-theme',
			type: 'application/json',
			'plugin-type': 'theme',
			text: JSON.stringify({
				tiddlers: {
					'$:/themes/user/clean-theme/styles.css': {
						title: '$:/themes/user/clean-theme/styles.css',
						tags: '$:/tags/Stylesheet',
						text: 'body { color: inherit; }',
					},
				},
			}),
		};
		const protectedPlugin = {
			title: '$:/plugins/mblackman/tiddlypwa',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: '{"tiddlers":{}}',
		};

		const host = {
			wiki,
			db: {} as IDBDatabase,
			enckeys,
			mackey,
			deviceRevoked: false,
			logger: { log() {}, alert() {} },
			getScopePath: () => '/legacy-plugins-scope/',
			deleteDatabaseSafe: () => Promise.resolve(),
			getPrimarySyncServer: () =>
				Promise.resolve({ url: 'https://wiki.example.com/tid.dly', token: 'tok123', lastSeq: 1, lastSync: new Date() }),
			rpcToServer(_server: unknown, payload: Record<string, unknown>) {
				const op = String(payload.op || '');
				rpcOps.push(op);
				if (op === 'get_legacy_plugins') {
					return Promise.resolve({ plugins: [tier2Plugin, tier1Theme, protectedPlugin], count: 3 });
				}
				if (op === 'clear_legacy_plugins') {
					assert(flushed, 'clear_legacy_plugins must only be called AFTER local writes are flushed');
					return Promise.resolve({ ok: true, cleared: true });
				}
				return Promise.resolve({ ok: true });
			},
			async _saveTiddler(tiddler: { fields: Record<string, unknown> }) {
				const title = String(tiddler.fields.title || '');
				savedTitles.push(title);
				const thash = await crypto.subtle.digest('SHA-256', utfenc.encode(title));
				return {
					thash,
					iv: crypto.getRandomValues(new Uint8Array(12)),
					ct: new Uint8Array([1, 2, 3, 4]).buffer,
				};
			},
			mirrorBootPluginRecord(rec: Record<string, unknown>, title?: string, opts?: { skipSnapshot?: boolean }) {
				return pluginLifecycle.mirrorBootPluginRecord(host, rec, title, opts);
			},
			flushLocalWrites: () => {
				flushed = true;
				return Promise.resolve();
			},
			drainPendingWrites: () => {
				flushed = true;
				return Promise.resolve();
			},
			backgroundSync() {
				synced = true;
			},
			broadcastTabEvent: () => false,
		} as unknown as PwaStorageHost;

		const res = await pluginLifecycle.migrateLegacyServerPlugins(host);
		assertEquals(res.migrated, 2, 'should import 2 user plugins and skip protected app plugin');
		assertEquals(res.requiresReload, true, 'JS/Tier-2 plugin must require reload');
		assertEquals(res.cleared, true, 'should clear legacy server plugins after local persistence');

		// Imported into wiki
		assert(wiki.tiddlerExists('$:/plugins/user/custom-js'));
		assert(wiki.tiddlerExists('$:/themes/user/clean-theme'));
		assert(!wiki.tiddlerExists('$:/plugins/mblackman/tiddlypwa'), 'protected app plugin must be skipped');

		// Persisted to IDB
		assertEquals(savedTitles.sort(), ['$:/plugins/user/custom-js', '$:/themes/user/clean-theme']);

		// Tier-2 plugin mirrored to tiddlypwa-plugins:<scope> boot_records
		const pluginsDb = dbs.get('tiddlypwa-plugins:/legacy-plugins-scope/');
		assertExists(pluginsDb, 'tiddlypwa-plugins DB must be created');
		assertEquals(pluginsDb!.get('boot_records')?.size, 1, 'Tier-2 JS plugin must be mirrored to boot_records');

		// Reload status tiddler set & RPC order verified
		assertEquals(wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'yes');
		assertEquals(rpcOps, ['get_legacy_plugins', 'clear_legacy_plugins']);
		assertEquals(synced, true, 'must trigger backgroundSync after migration');

		// Subsequent call on same server is a no-op (marker persisted in meta store)
		const secondRes = await pluginLifecycle.migrateLegacyServerPlugins(host);
		assertEquals(secondRes.migrated, 0);
		assertEquals(rpcOps, ['get_legacy_plugins', 'clear_legacy_plugins'], 'second call must not re-query server');
	} finally {
		Object.defineProperty(globalThis, 'indexedDB', { value: origIndexedDB, configurable: true });
		setTw(null);
	}
});

Deno.test('Bug #5: migrateLegacyServerPlugins does NOT clear server plugins on local save failure and swallows 400 EPROTO', async () => {
	const origIndexedDB = globalThis.indexedDB;
	const { mockIdb } = createMockIndexedDB();

	try {
		Object.defineProperty(globalThis, 'indexedDB', { value: mockIdb, configurable: true });
		const { wiki } = createMockWiki();
		installMockTw(wiki);

		const basebits = crypto.getRandomValues(new Uint8Array(32));
		const enckeys = await cryptoEnvelope.deriveTiddlerEncKeysFromBasebits(basebits);
		const mackey = enckeys[0];

		// Case 1: local persistence fails -> must NOT call clear_legacy_plugins
		const ops1: string[] = [];
		const hostFail = {
			wiki,
			db: {} as IDBDatabase,
			enckeys,
			mackey,
			deviceRevoked: false,
			logger: { log() {}, alert() {} },
			getScopePath: () => '/fail-save-scope/',
			deleteDatabaseSafe: () => Promise.resolve(),
			getPrimarySyncServer: () =>
				Promise.resolve({ url: 'https://wiki.example.com/tid.dly', token: 'tok123', lastSeq: 1, lastSync: new Date() }),
			rpcToServer(_server: unknown, payload: Record<string, unknown>) {
				ops1.push(String(payload.op || ''));
				return Promise.resolve({
					plugins: [{
						title: '$:/plugins/user/fail-me',
						type: 'application/json',
						'plugin-type': 'plugin',
						text: '{}',
					}],
					count: 1,
				});
			},
			_saveTiddler: () => Promise.reject(new Error('IDB disk full')),
			mirrorBootPluginRecord: () => Promise.resolve(),
			flushLocalWrites: () => Promise.resolve(),
			drainPendingWrites: () => Promise.resolve(),
			backgroundSync() {},
			broadcastTabEvent: () => false,
		} as unknown as PwaStorageHost;

		const res1 = await pluginLifecycle.migrateLegacyServerPlugins(hostFail);
		assertEquals(res1.cleared, false);
		assertEquals(ops1, ['get_legacy_plugins'], 'must NOT call clear_legacy_plugins when local save fails');

		// Case 2: server returns 400 EPROTO -> swallowed gracefully
		const hostProto = {
			...hostFail,
			getScopePath: () => '/eproto-scope/',
			rpcToServer() {
				const err = new Error('Protocol incompatibility') as Error & { status?: number; code?: string };
				err.status = 400;
				err.code = 'EPROTO';
				return Promise.reject(err);
			},
		} as unknown as PwaStorageHost;

		const res2 = await pluginLifecycle.migrateLegacyServerPlugins(hostProto);
		assertEquals(res2.migrated, 0);
		assertEquals(res2.cleared, false);
	} finally {
		Object.defineProperty(globalThis, 'indexedDB', { value: origIndexedDB, configurable: true });
		setTw(null);
	}
});

Deno.test('Bug #6: freshDb legacy v1 unlock verifies auth before upgrading and handles 409 ECONFLICT cleanly', async () => {
	const origLocation = globalThis.location;
	const origHistory = globalThis.history;
	const origDocument = globalThis.document;
	const origFetch = globalThis.fetch;
	const origIndexedDB = globalThis.indexedDB;
	const { mockIdb } = createMockIndexedDB();

	try {
		const mockLoc = {
			pathname: '/w/app.html',
			search: '?token=sync-tok-123',
			hash: '',
			origin: 'https://wiki.example.com',
			href: 'https://wiki.example.com/w/app.html?token=sync-tok-123',
		};
		Object.defineProperty(globalThis, 'location', {
			value: mockLoc,
			configurable: true,
		});
		Object.defineProperty(globalThis, 'document', {
			value: { location: mockLoc },
			configurable: true,
		});
		Object.defineProperty(globalThis, 'history', {
			value: { replaceState() {} },
			configurable: true,
		});
		Object.defineProperty(globalThis, 'indexedDB', { value: mockIdb, configurable: true });

		const v1Salt = new Uint8Array(32).fill(11);
		const goodPass = 'fresh-v1-password';
		const expectedBasebits = await deterministicFakeArgon2(utfenc.encode(goodPass), v1Salt, { m: 1 << 17, t: 2, p: 1 });

		// Server's competing v2 envelope (as if another device upgraded concurrently)
		const peerSalt = new Uint8Array(32).fill(22);
		const peerKek = await deterministicFakeArgon2(utfenc.encode(goodPass), peerSalt, {
			m: cryptoEnvelope.DEFAULT_KDF_PARAMS.m,
			t: cryptoEnvelope.DEFAULT_KDF_PARAMS.t,
			p: cryptoEnvelope.DEFAULT_KDF_PARAMS.p,
		});
		const peerEnvelope = await cryptoEnvelope.createV2Envelope({
			dek: expectedBasebits,
			kekBytes: peerKek,
			passphraseSalt: peerSalt,
			kdfParams: cryptoEnvelope.DEFAULT_KDF_PARAMS,
		});

		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						state: 'existing',
						endpoint: 'https://wiki.example.com/tid.dly',
						salt: b64encSync(v1Salt),
					}),
					{ status: 200 },
				),
			)) as typeof fetch;

		const mockAW = {
			hashOnce: (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) =>
				deterministicFakeArgon2(pw, salt, opts),
			disposePrewarmed() {},
		};

		const run = createMockHostForBootstrap({
			salt: v1Salt,
			freshDb: true,
			passwords: ['wrong-fresh-pass', goodPass],
			expectedBasebits,
			rpcHandler: (_server, payload) => {
				if (payload.op === 'update_key_envelope') {
					const err = new Error('Conflict') as Error & { status?: number; data?: Record<string, unknown> };
					err.status = 409;
					err.data = { keyEnvelope: peerEnvelope, keyEnvelopeVersion: 2 };
					return Promise.reject(err);
				}
				if (payload.op === 'get_legacy_plugins') {
					return Promise.resolve({ plugins: [], count: 0 });
				}
				return Promise.resolve({ ok: true });
			},
		});

		await runGetStatus(run.host, () => mockAW);
		await new Promise((r) => setTimeout(r, 40));

		// First attempt failed auth with feedback, second succeeded and adopted server's 409 envelope
		assert(run.feedbacks.some((f) => f.includes('Wrong password or sync token!')));
		assertEquals(run.host.keyEnvelopeVersion, 2, '409 conflict must adopt server keyEnvelopeVersion');
		assertEquals(
			run.host.keyEnvelope?.passphraseSlot.salt,
			peerEnvelope.passphraseSlot.salt,
			'409 conflict must adopt server keyEnvelope',
		);
	} finally {
		Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true });
		Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true });
		Object.defineProperty(globalThis, 'history', { value: origHistory, configurable: true });
		Object.defineProperty(globalThis, 'indexedDB', { value: origIndexedDB, configurable: true });
		globalThis.fetch = origFetch;
		setTw(null);
	}
});

Deno.test('v1 -> v2 upgrade: concurrent bootstrap-flow and sync ensureInitialKeyEnvelopeUploaded share a single update_key_envelope RPC', async () => {
	const v1Salt = new Uint8Array(32).fill(33);
	const dek = new Uint8Array(32).fill(44);
	const kek = new Uint8Array(32).fill(55);
	const envelope = await cryptoEnvelope.createV2Envelope({
		dek,
		kekBytes: kek,
		passphraseSalt: v1Salt,
		kdfParams: cryptoEnvelope.DEFAULT_KDF_PARAMS,
	});
	const server = { url: 'https://wiki.example.com/tid.dly', token: 'tok-race', lastSeq: 0, lastSync: new Date(0) };

	let updateCalls = 0;
	let releaseRpc!: () => void;
	const rpcGate = new Promise<void>((resolve) => {
		releaseRpc = resolve;
	});

	const run = createMockHostForBootstrap({
		salt: v1Salt,
		freshDb: false,
		passwords: ['race-pass'],
		expectedBasebits: dek,
		primaryServer: server,
		rpcHandler: async (_srv, payload) => {
			if (payload.op === 'update_key_envelope') {
				updateCalls++;
				await rpcGate;
				if (updateCalls > 1) {
					const err = new Error('Conflict') as Error & { status?: number; data?: Record<string, unknown> };
					err.status = 409;
					err.data = { error: 'ECONFLICT', keyEnvelope: envelope, keyEnvelopeVersion: 1 };
					throw err;
				}
				return { ok: true, keyEnvelopeVersion: 1 };
			}
			if (payload.op === 'get_legacy_plugins') {
				return { plugins: [], count: 0 };
			}
			return { ok: true };
		},
	});

	// Simulate finishBoot() releasing boot while both bootstrap-flow and initial sync upload the v2 envelope concurrently.
	run.host.keyEnvelope = envelope;
	run.host.keyEnvelopeVersion = 0;
	run.host.basebits = dek;
	run.host.mackey = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

	const p1 = ensureInitialKeyEnvelopeUploaded(run.host, server);
	const p2 = ensureInitialKeyEnvelopeUploaded(run.host, server);
	releaseRpc();
	await Promise.all([p1, p2]);

	assertEquals(updateCalls, 1, 'concurrent ensureInitialKeyEnvelopeUploaded calls must single-flight to 1 RPC');
	assertEquals(run.host.keyEnvelopeVersion, 1);

	setTw(null);
});
