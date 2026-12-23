import { assert, assertEquals } from '@std/assert';
import { createPrfSlot } from '../../src/client/shared/crypto_envelope.ts';
import { encodeData } from '../../src/client/shared/encoding.ts';

const prebootSource = await Deno.readTextFile(new URL('../../output/plugins/tiddlypwa/preboot.js', import.meta.url));

Deno.test('preboot.js: ?safe=1 sets safe mode flag and boots immediately without touching user plugins', async () => {
	let bootCalls = 0;
	const storage = new Map<string, string>();
	const mockWindow: Record<string, unknown> = {
		__TIDDLYPWA_PREBOOT_MANUAL__: true,
		$tw: {
			boot: {
				suppressBoot: true,
				boot: () => {
					bootCalls++;
				},
			},
		},
		localStorage: {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
		},
		addEventListener: () => {},
		removeEventListener: () => {},
	};
	const mockLocation = {
		pathname: '/wiki/app.html',
		search: '?safe=1',
		href: 'https://example.com/wiki/app.html?safe=1',
	};
	const mockDoc = {
		querySelector: () => null,
		getElementById: () => null,
	};

	new Function('globalThis', 'document', 'location', prebootSource)(mockWindow, mockDoc, mockLocation);
	await (mockWindow.__tiddlypwaPreboot as () => Promise<void>)();

	assertEquals(mockWindow.__TIDDLYPWA_SAFE_MODE__, true);
	assertEquals(bootCalls, 1);
});

Deno.test('preboot.js: crash watchdog tracks boot state, marks healthy, and strips removedBaseTitles from DOM store without touching protected titles', () => {
	const storage = new Map<string, string>();
	const storeEl = {
		textContent: JSON.stringify([
			{ title: '$:/core', text: '{}' },
			{ title: '$:/themes/tiddlywiki/snowwhite', text: '{}' },
			{ title: '$:/themes/tiddlywiki/vanilla', text: '{}' },
		]),
	};
	const mockWindow: Record<string, unknown> = {
		__TIDDLYPWA_PREBOOT_MANUAL__: true,
		$tw: { boot: { suppressBoot: true, boot: () => {} } },
		localStorage: {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
		},
		addEventListener: () => {},
		removeEventListener: () => {},
	};
	const mockLocation = { pathname: '/wiki/app.html', search: '', href: 'https://example.com/wiki/app.html' };
	const mockDoc = {
		querySelector: (sel: string) => (sel === 'script.tiddlywiki-tiddler-store' ? storeEl : null),
		getElementById: () => null,
	};

	new Function('globalThis', 'document', 'location', prebootSource)(mockWindow, mockDoc, mockLocation);
	const helpers = mockWindow.__tiddlypwaPrebootHelpers as {
		readBootState: () => { status: string; crashCount: number; lastChangedTitles: string[]; lastError: string };
		writeBootState: (s: Record<string, unknown>) => void;
		stripRemovedBaseFromDomStore: (titles: string[]) => void;
	};

	helpers.writeBootState({
		status: 'booting',
		crashCount: 2,
		lastChangedTitles: ['$:/plugins/ex/bad'],
		lastError: 'boom',
	});
	assertEquals(helpers.readBootState().crashCount, 2);

	(mockWindow.__tiddlypwaMarkBootHealthy as () => void)();
	assertEquals(helpers.readBootState().status, 'healthy');
	assertEquals(helpers.readBootState().crashCount, 0);
	assertEquals(helpers.readBootState().lastError, '');

	// Stripping snowwhite + attempting to strip protected $:/core leaves $:/core intact and removes snowwhite
	helpers.stripRemovedBaseFromDomStore(['$:/themes/tiddlywiki/snowwhite', '$:/core']);
	const parsed = JSON.parse(storeEl.textContent) as Array<{ title: string }>;
	assertEquals(parsed.map((t) => t.title), ['$:/core', '$:/themes/tiddlywiki/vanilla']);
});

Deno.test('preboot.js: decryptBootRecords decrypts AES-GCM boot records and removedBaseTitles', async () => {
	const basebits = crypto.getRandomValues(new Uint8Array(32));
	const basekey = await crypto.subtle.importKey('raw', basebits, 'HKDF', false, ['deriveKey']);
	const enckeys = await Promise.all(
		[0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
			crypto.subtle.deriveKey(
				{
					name: 'HKDF',
					hash: 'SHA-256',
					salt: new TextEncoder().encode('tiddly.pwa.tiddlers.' + i),
					info: new Uint8Array(),
				},
				basekey,
				{ name: 'AES-GCM', length: 256 },
				false,
				['encrypt', 'decrypt'],
			)
		),
	);

	const thash = new Uint8Array(32);
	thash[0] = 3;
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const headerBytes = await encodeData(
		JSON.stringify({ title: '$:/plugins/ex/boot', type: 'application/json', 'plugin-type': 'plugin' }),
		false,
		256,
	);
	const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, enckeys[3], headerBytes as BufferSource);

	const sbiv = crypto.getRandomValues(new Uint8Array(12));
	const bodyBytes = await encodeData('{"tiddlers":{}}', false, 256);
	const sbct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: sbiv }, enckeys[3], bodyBytes as BufferSource);

	const remIv = crypto.getRandomValues(new Uint8Array(12));
	const remBytes = await encodeData(JSON.stringify(['$:/themes/tiddlywiki/snowwhite']), false, 256);
	const remCt = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: remIv }, enckeys[0], remBytes as BufferSource);

	const mockWindow: Record<string, unknown> = {
		__TIDDLYPWA_PREBOOT_MANUAL__: true,
		$tw: { boot: { suppressBoot: true, boot: () => {} } },
		addEventListener: () => {},
		removeEventListener: () => {},
	};
	new Function('globalThis', 'document', 'location', prebootSource)(
		mockWindow,
		{ querySelector: () => null, getElementById: () => null },
		{ pathname: '/wiki/app.html', search: '', href: 'https://example.com/wiki/app.html' },
	);
	const helpers = mockWindow.__tiddlypwaPrebootHelpers as {
		decryptBootRecords: (
			keys: CryptoKey[],
			recs: unknown[],
			rem: unknown,
		) => Promise<{ bootTiddlers: Array<Record<string, string>>; removedBaseTitles: string[] }>;
	};

	const result = await helpers.decryptBootRecords(
		enckeys,
		[{ thash, iv, ct, sbiv, sbct }],
		{ iv: remIv, ct: remCt },
	);
	assertEquals(result.bootTiddlers.length, 1);
	assertEquals(result.bootTiddlers[0].title, '$:/plugins/ex/boot');
	assertEquals(result.bootTiddlers[0].text, '{"tiddlers":{}}');
	assertEquals(result.removedBaseTitles, ['$:/themes/tiddlywiki/snowwhite']);
	assert(!prebootSource.includes('</script>'), 'preboot.js must never contain literal closing script tag');
});

Deno.test('preboot.js: versionless IDB open, biometric_prf bypass, and Skip escape hatch', () => {
	const prebootSource = Deno.readTextFileSync(new URL('../../output/plugins/tiddlypwa/preboot.js', import.meta.url));
	assert(
		prebootSource.includes('indexedDB.open(dbName)') && prebootSource.includes('openExistingDbByName(WIKI_DB_NAME)'),
		'preboot.js must open wiki IDB versionlessly so v2 upgrades never throw VersionError',
	);
	assert(
		!prebootSource.includes('indexedDB.open(WIKI_DB_NAME, 1)'),
		'preboot.js must not hardcode version 1 when opening wiki IDB',
	);
	assert(
		!prebootSource.includes('wikiMeta.biometricOnly'),
		'preboot.js must not guard unlock on dead wikiMeta.biometricOnly property',
	);
	assert(
		/sess\?\.mode === ['"]biometric_prf['"]/.test(prebootSource) &&
			prebootSource.includes('unlockPrebootWithPrf') &&
			prebootSource.includes('tiddlypwa-preboot-prf'),
		'preboot.js must support native WebAuthn PRF unlock for biometric_prf and synced prfSlots',
	);
	assert(
		prebootSource.includes('tiddlypwa-preboot-skip'),
		'preboot.js passphrase prompt must expose a Skip escape button for passkey/recovery users',
	);
});

Deno.test('preboot.js: unlockPrebootWithPrf unwraps local biometric_prf and synced prfSlots cleanly', async () => {
	const dek = crypto.getRandomValues(new Uint8Array(32));
	const prfOutput = crypto.getRandomValues(new Uint8Array(32));
	const credId = crypto.getRandomValues(new Uint8Array(16));
	const prfSalt = crypto.getRandomValues(new Uint8Array(32));
	const rpId = 'wiki.example.test';
	const slot = await createPrfSlot({
		dek,
		prfOutput,
		credId,
		prfSalt,
		rpId,
		label: 'Test Passkey',
	});

	const mockNavigator = {
		credentials: {
			get: () =>
				Promise.resolve({
					rawId: credId.buffer.slice(0),
					getClientExtensionResults: () => ({
						prf: { results: { first: prfOutput.buffer.slice(0) } },
					}),
				}),
		},
	};
	const mockWindow: Record<string, unknown> = {
		__TIDDLYPWA_PREBOOT_MANUAL__: true,
		$tw: { boot: { suppressBoot: true, boot: () => {} } },
		location: { hostname: rpId, pathname: '/wiki/app.html', search: '', href: `https://${rpId}/wiki/app.html` },
		addEventListener: () => {},
		removeEventListener: () => {},
	};
	new Function('globalThis', 'document', 'location', 'navigator', prebootSource)(
		mockWindow,
		{ querySelector: () => null, getElementById: () => null },
		mockWindow.location,
		mockNavigator,
	);
	const helpers = mockWindow.__tiddlypwaPrebootHelpers as {
		unlockPrebootWithPrf: (params: {
			biometricSession?: Record<string, unknown> | null;
			prfSlots?: Record<string, unknown>[];
		}) => Promise<{ basebits: Uint8Array; enckeys: CryptoKey[] }>;
	};

	// 1. Local biometric_prf v2 session
	const localRes = await helpers.unlockPrebootWithPrf({
		biometricSession: { mode: 'biometric_prf', version: 2, credId, prfSalt, rpId, slot },
		prfSlots: [],
	});
	assertEquals(Array.from(localRes.basebits), Array.from(dek));
	assertEquals(localRes.enckeys.length, 8);

	// 2. Synced keyEnvelope.prfSlots[] (cross-device passkey)
	const syncedRes = await helpers.unlockPrebootWithPrf({
		biometricSession: null,
		prfSlots: [slot as unknown as Record<string, unknown>],
	});
	assertEquals(Array.from(syncedRes.basebits), Array.from(dek));
	assertEquals(syncedRes.enckeys.length, 8);
});

Deno.test('preboot.js: crash watchdog triggers after 2 silent crashes or 1 lastError, sets __TIDDLYPWA_PENDING_RECOVERY__ and __TIDDLYPWA_PREBOOT_REMOVED_BASE__', async () => {
	const buildRecoveryEnv = (
		initialBootState: { status: string; crashCount: number; lastChangedTitles: string[]; lastError: string },
		clickAction: 'rollback' | 'disable-recent' | 'safe',
	) => {
		const storage = new Map<string, string>();
		storage.set('tiddlypwa:bootState:/wiki/', JSON.stringify(initialBootState));
		let overlayShown = false;
		let bootCalls = 0;

		const makeEl = (tag: string): Record<string, unknown> => {
			const attrs = new Map<string, string>();
			const el: Record<string, unknown> = {
				tagName: tag.toUpperCase(),
				className: '',
				style: {},
				textContent: '',
				children: [] as Record<string, unknown>[],
				remove: () => {},
				setAttribute: (k: string, v: string) => {
					attrs.set(k, v);
					if (k === 'data-recovery-action') {
						overlayShown = true;
						if (v === clickAction) {
							queueMicrotask(() => {
								if (typeof el.onclick === 'function') (el.onclick as () => void)();
							});
						}
					}
				},
				getAttribute: (k: string) => attrs.get(k) ?? null,
				removeAttribute: (k: string) => attrs.delete(k),
				appendChild: (c: Record<string, unknown>) => {
					(el.children as Record<string, unknown>[]).push(c);
					return c;
				},
				addEventListener: (evt: string, fn: () => void) => {
					if (evt === 'click' && attrs.get('data-recovery-action') === clickAction) {
						queueMicrotask(fn);
					}
				},
			};
			return el;
		};

		const mockLocation = { pathname: '/wiki/app.html', search: '', href: 'https://example.com/wiki/app.html' };
		const mockWindow: Record<string, unknown> = {
			__TIDDLYPWA_PREBOOT_MANUAL__: true,
			location: mockLocation,
			$tw: {
				boot: {
					suppressBoot: true,
					boot: () => {
						bootCalls++;
					},
				},
			},
			localStorage: {
				getItem: (k: string) => storage.get(k) ?? null,
				setItem: (k: string, v: string) => storage.set(k, v),
			},
			addEventListener: () => {},
			removeEventListener: () => {},
		};
		const mockDoc = {
			body: makeEl('body'),
			documentElement: makeEl('html'),
			createElement: (tag: string) => makeEl(tag),
			querySelector: () => null,
			getElementById: () => null,
		};
		new Function('globalThis', 'document', 'location', prebootSource)(mockWindow, mockDoc, mockLocation);
		const helpers = mockWindow.__tiddlypwaPrebootHelpers as {
			writeBootState: (s: Record<string, unknown>) => void;
		};
		helpers.writeBootState(initialBootState);
		return { mockWindow, storage, getOverlayShown: () => overlayShown, getBootCalls: () => bootCalls };
	};

	// 1. Single silent crash sets crashCount=1 (no overlay yet); second silent crash triggers overlay on 3rd boot?
	// Wait: normal boot writes crashCount=1, next boot after crash writes crashCount=2, and next boot sees crashCount>=2.
	// And a single boot with lastError triggers immediately:
	const rollbackEnv = buildRecoveryEnv(
		{ status: 'booting', crashCount: 1, lastChangedTitles: ['$:/plugins/ex/bad'], lastError: 'ReferenceError' },
		'rollback',
	);
	await (rollbackEnv.mockWindow.__tiddlypwaPreboot as () => Promise<void>)();
	assertEquals(rollbackEnv.getOverlayShown(), true);
	assertEquals(rollbackEnv.mockWindow.__TIDDLYPWA_SAFE_MODE__, false);
	assertEquals(rollbackEnv.mockWindow.__TIDDLYPWA_PENDING_RECOVERY__, { action: 'rollback', titles: [] });
	assertEquals(rollbackEnv.getBootCalls(), 1);

	// 2. disable-recent sets __TIDDLYPWA_PENDING_RECOVERY__ with lastChangedTitles
	const disableEnv = buildRecoveryEnv(
		{ status: 'booting', crashCount: 2, lastChangedTitles: ['$:/plugins/ex/bad'], lastError: '' },
		'disable-recent',
	);
	await (disableEnv.mockWindow.__tiddlypwaPreboot as () => Promise<void>)();
	assertEquals(disableEnv.getOverlayShown(), true);
	assertEquals(disableEnv.mockWindow.__TIDDLYPWA_SAFE_MODE__, false);
	assertEquals(disableEnv.mockWindow.__TIDDLYPWA_PENDING_RECOVERY__, {
		action: 'disable-recent',
		titles: ['$:/plugins/ex/bad'],
	});
	assertEquals(disableEnv.getBootCalls(), 1);

	// 3. Verify compiled preboot.js assigns __TIDDLYPWA_PREBOOT_REMOVED_BASE__ and never uses old __TIDDLYPWA_PREBOOT_RECOVERY__
	const rebuilt = Deno.readTextFileSync(new URL('../../output/plugins/tiddlypwa/preboot.js', import.meta.url));
	assert(rebuilt.includes('__TIDDLYPWA_PREBOOT_REMOVED_BASE__'));
	assert(rebuilt.includes('__TIDDLYPWA_PENDING_RECOVERY__'));
	assert(!rebuilt.includes('__TIDDLYPWA_PREBOOT_RECOVERY__'));
});
