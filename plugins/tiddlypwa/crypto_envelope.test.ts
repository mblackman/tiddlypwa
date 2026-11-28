import { assert, assertEquals, assertNotEquals, assertRejects, assertThrows } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { SQLiteDatastore } from '../../server/sqlite.ts';
import { TiddlyPWASyncApp } from '../../server/app.ts';

const envelopeSource = Deno.readTextFileSync('./plugins/tiddlypwa/crypto_envelope.js');
const bootstrapSource = Deno.readTextFileSync('./plugins/tiddlypwa/bootstrap.js');

interface KdfParams {
	alg: 'argon2id';
	m: number;
	t: number;
	p: number;
}

interface KeySlot {
	salt: string;
	iv: string;
	wrappedDek: string;
}

interface KeyEnvelopeV2 {
	version: 2;
	kdf: KdfParams;
	passphraseSlot: KeySlot;
	recoverySlot: KeySlot | null;
}

interface CryptoEnvelopeExports {
	ENVELOPE_VERSION: number;
	DEFAULT_KDF_PARAMS: KdfParams;
	createV2Envelope(params: {
		dek: Uint8Array;
		kekBytes: Uint8Array;
		passphraseSalt: Uint8Array | string;
		kdfParams?: Partial<KdfParams>;
	}): Promise<KeyEnvelopeV2>;
	unwrapDekWithKek(params: { envelope: KeyEnvelopeV2; kekBytes: Uint8Array }): Promise<Uint8Array>;
	rotatePassphraseSlot(params: {
		envelope: KeyEnvelopeV2;
		dek: Uint8Array;
		newKekBytes: Uint8Array;
		newPassphraseSalt: Uint8Array | string;
		kdfParams?: Partial<KdfParams>;
	}): Promise<KeyEnvelopeV2>;
	generateRecoveryKey(): { bytes: Uint8Array; formatted: string };
	formatRecoveryKey(bytes: Uint8Array): string;
	parseRecoveryKey(str: string): Uint8Array;
	addRecoverySlot(params: {
		envelope: KeyEnvelopeV2;
		dek: Uint8Array;
		recoveryKeyBytes: Uint8Array | string;
	}): Promise<KeyEnvelopeV2>;
	unwrapDekWithRecoveryKey(params: {
		envelope: KeyEnvelopeV2;
		recoveryKey: string | Uint8Array;
	}): Promise<Uint8Array>;
	validateEnvelopeStructure(envelope: unknown): { valid: boolean; error?: string };
}

function loadEnvelopeModule(): CryptoEnvelopeExports {
	const mod: { exports: Partial<CryptoEnvelopeExports> } = { exports: {} };
	new Function('module', 'exports', envelopeSource)(mod, mod.exports);
	return mod.exports as CryptoEnvelopeExports;
}

const utfenc = new TextEncoder();

async function deriveAuthcodeFromBasebits(basebits: Uint8Array, token: string): Promise<string> {
	const basekey = await crypto.subtle.importKey('raw', basebits.slice(), 'HKDF', false, ['deriveKey']);
	const mackey = await crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.titles'), info: new Uint8Array() },
		basekey,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const sig = await crypto.subtle.sign('HMAC', mackey, utfenc.encode(token));
	return encodeBase64(new Uint8Array(sig));
}

async function mockKdf(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
	const combined = new Uint8Array(utfenc.encode(passphrase).length + salt.length);
	combined.set(utfenc.encode(passphrase), 0);
	combined.set(salt, utfenc.encode(passphrase).length);
	const digest = await crypto.subtle.digest('SHA-256', combined);
	return new Uint8Array(digest);
}

Deno.test('crypto_envelope: v1 compatibility - v1 basebits == v2 DEK yields identical derived keys and authcode', async () => {
	const envMod = loadEnvelopeModule();
	const v1Salt = crypto.getRandomValues(new Uint8Array(32));
	const v1Basebits = await mockKdf('legacy-v1-passphrase', v1Salt);
	const token = 'test-wiki-token-1234567890';
	const v1Authcode = await deriveAuthcodeFromBasebits(v1Basebits, token);

	// Upgrade v1 -> v2 wrapping v1Basebits as the DEK under a new passphrase KEK
	const newSalt = crypto.getRandomValues(new Uint8Array(32));
	const newKek = await mockKdf('new-v2-passphrase', newSalt);
	const envelope = await envMod.createV2Envelope({
		dek: v1Basebits,
		kekBytes: newKek,
		passphraseSalt: newSalt,
	});

	assertEquals(envelope.version, 2);
	assertEquals(envelope.kdf, { alg: 'argon2id', m: 131072, t: 2, p: 1 });
	assertEquals(envelope.recoverySlot, null);
	assertEquals(envMod.validateEnvelopeStructure(envelope).valid, true);

	const unwrappedDek = await envMod.unwrapDekWithKek({ envelope, kekBytes: newKek });
	assertEquals(unwrappedDek, v1Basebits);

	const v2Authcode = await deriveAuthcodeFromBasebits(unwrappedDek, token);
	assertEquals(v2Authcode, v1Authcode);
});

Deno.test('crypto_envelope: passphrase rotation invalidates old passphrase, unlocks with new, preserves DEK and recoverySlot', async () => {
	const envMod = loadEnvelopeModule();
	const dek = crypto.getRandomValues(new Uint8Array(32));
	const salt1 = crypto.getRandomValues(new Uint8Array(32));
	const kek1 = await mockKdf('first-passphrase', salt1);

	let envelope = await envMod.createV2Envelope({
		dek,
		kekBytes: kek1,
		passphraseSalt: salt1,
	});

	const rec = envMod.generateRecoveryKey();
	envelope = await envMod.addRecoverySlot({
		envelope,
		dek,
		recoveryKeyBytes: rec.bytes,
	});

	const salt2 = crypto.getRandomValues(new Uint8Array(32));
	const kek2 = await mockKdf('second-passphrase', salt2);
	const rotated = await envMod.rotatePassphraseSlot({
		envelope,
		dek,
		newKekBytes: kek2,
		newPassphraseSalt: salt2,
	});

	assertNotEquals(rotated.passphraseSlot.salt, envelope.passphraseSlot.salt);
	assertNotEquals(rotated.passphraseSlot.wrappedDek, envelope.passphraseSlot.wrappedDek);
	assertEquals(rotated.recoverySlot, envelope.recoverySlot);

	// Old KEK must fail
	await assertRejects(() => envMod.unwrapDekWithKek({ envelope: rotated, kekBytes: kek1 }));

	// New KEK must succeed and return identical DEK
	const unwrapped = await envMod.unwrapDekWithKek({ envelope: rotated, kekBytes: kek2 });
	assertEquals(unwrapped, dek);

	// Preserved recovery key must still unwrap identical DEK
	const recUnwrapped = await envMod.unwrapDekWithRecoveryKey({
		envelope: rotated,
		recoveryKey: rec.formatted,
	});
	assertEquals(recUnwrapped, dek);
});

Deno.test('crypto_envelope: wrong passphrase KEK is rejected', async () => {
	const envMod = loadEnvelopeModule();
	const dek = crypto.getRandomValues(new Uint8Array(32));
	const salt = crypto.getRandomValues(new Uint8Array(32));
	const rightKek = await mockKdf('right-passphrase', salt);
	const wrongKek = await mockKdf('wrong-passphrase', salt);

	const envelope = await envMod.createV2Envelope({
		dek,
		kekBytes: rightKek,
		passphraseSalt: salt,
	});

	await assertRejects(() => envMod.unwrapDekWithKek({ envelope, kekBytes: wrongKek }));
});

Deno.test('crypto_envelope: tampered envelope, mutated salt, and swapped slot AAD are rejected', async () => {
	const envMod = loadEnvelopeModule();
	const dek = crypto.getRandomValues(new Uint8Array(32));
	const salt = crypto.getRandomValues(new Uint8Array(32));
	const kek = await mockKdf('secure-passphrase', salt);
	const rec = envMod.generateRecoveryKey();

	const baseEnv = await envMod.createV2Envelope({
		dek,
		kekBytes: kek,
		passphraseSalt: salt,
	});
	const envelope = await envMod.addRecoverySlot({
		envelope: baseEnv,
		dek,
		recoveryKeyBytes: rec.bytes,
	});

	// 1. Mutated passphraseSlot.salt (breaks AAD authentication)
	const mutatedSaltEnv: KeyEnvelopeV2 = {
		...envelope,
		passphraseSlot: {
			...envelope.passphraseSlot,
			salt: encodeBase64(crypto.getRandomValues(new Uint8Array(32))),
		},
	};
	await assertRejects(() => envMod.unwrapDekWithKek({ envelope: mutatedSaltEnv, kekBytes: kek }));

	// 2. Mutated recoverySlot.salt (breaks both HKDF salt and AAD)
	const mutatedRecSaltEnv: KeyEnvelopeV2 = {
		...envelope,
		recoverySlot: {
			...envelope.recoverySlot!,
			salt: encodeBase64(crypto.getRandomValues(new Uint8Array(32))),
		},
	};
	await assertRejects(() =>
		envMod.unwrapDekWithRecoveryKey({ envelope: mutatedRecSaltEnv, recoveryKey: rec.formatted })
	);

	// 3. Swapped slot attack: place recoverySlot into passphraseSlot (AAD domain mismatch)
	const swappedEnv: KeyEnvelopeV2 = {
		...envelope,
		passphraseSlot: { ...envelope.recoverySlot! },
	};
	// Even if someone derives the exact recovery KEK bytes and tries them in passphraseSlot, AAD fails
	await assertRejects(() => envMod.unwrapDekWithKek({ envelope: swappedEnv, kekBytes: kek }));

	// 4. Bit-flipped wrappedDek ciphertext
	const ctBytes = Uint8Array.from(atob(envelope.passphraseSlot.wrappedDek), (c) => c.charCodeAt(0));
	ctBytes[0] ^= 0x01;
	const tamperedCtEnv: KeyEnvelopeV2 = {
		...envelope,
		passphraseSlot: {
			...envelope.passphraseSlot,
			wrappedDek: encodeBase64(ctBytes),
		},
	};
	await assertRejects(() => envMod.unwrapDekWithKek({ envelope: tamperedCtEnv, kekBytes: kek }));
});

Deno.test('crypto_envelope: recovery key generation, formatting, tolerant parsing, wrap/unwrap, and wrong key rejection', async () => {
	const envMod = loadEnvelopeModule();
	const { bytes, formatted } = envMod.generateRecoveryKey();

	assertEquals(bytes.byteLength, 32);
	// 52 chars in 13 groups of 4 separated by 12 hyphens => 64 chars total
	assertEquals(formatted.length, 64);
	assert(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){12}$/.test(formatted));
	assertEquals(envMod.formatRecoveryKey(bytes), formatted);
	assertEquals(envMod.parseRecoveryKey(formatted), bytes);

	// Tolerant parsing: lowercase, no hyphens, extra spaces, I/L -> 1, O -> 0
	const unhyphenatedLower = formatted.replaceAll('-', '').toLowerCase();
	assertEquals(envMod.parseRecoveryKey(`  ${unhyphenatedLower}  `), bytes);

	const withConfusables = formatted
		.replaceAll('1', 'l')
		.replaceAll('0', 'o');
	assertEquals(envMod.parseRecoveryKey(withConfusables), bytes);
	const withUpperI = formatted.replaceAll('1', 'I').replaceAll('0', 'O');
	assertEquals(envMod.parseRecoveryKey(withUpperI), bytes);

	// Invalid recovery keys throw
	assertThrows(() => envMod.parseRecoveryKey('SHORT'));
	assertThrows(() => envMod.parseRecoveryKey(formatted.slice(0, -1) + 'U')); // 'U' is not in Crockford Base32

	// Wrap & unwrap with recovery key
	const dek = crypto.getRandomValues(new Uint8Array(32));
	const salt = crypto.getRandomValues(new Uint8Array(32));
	const kek = await mockKdf('passphrase', salt);
	const v2 = await envMod.createV2Envelope({ dek, kekBytes: kek, passphraseSalt: salt });
	const withRec = await envMod.addRecoverySlot({ envelope: v2, dek, recoveryKeyBytes: bytes });

	const unwrappedFromFormatted = await envMod.unwrapDekWithRecoveryKey({
		envelope: withRec,
		recoveryKey: formatted,
	});
	assertEquals(unwrappedFromFormatted, dek);

	const unwrappedFromTolerant = await envMod.unwrapDekWithRecoveryKey({
		envelope: withRec,
		recoveryKey: withConfusables.replaceAll('-', ' '),
	});
	assertEquals(unwrappedFromTolerant, dek);

	// Wrong recovery key rejected
	const wrongRec = envMod.generateRecoveryKey();
	await assertRejects(() =>
		envMod.unwrapDekWithRecoveryKey({
			envelope: withRec,
			recoveryKey: wrongRec.formatted,
		})
	);
});

Deno.test('crypto_envelope: validateEnvelopeStructure rejects malformed envelopes', async () => {
	const envMod = loadEnvelopeModule();
	assertEquals(envMod.validateEnvelopeStructure(null).valid, false);
	assertEquals(envMod.validateEnvelopeStructure({}).valid, false);
	assertEquals(envMod.validateEnvelopeStructure({ version: 1 }).valid, false);

	const dek = crypto.getRandomValues(new Uint8Array(32));
	const salt = crypto.getRandomValues(new Uint8Array(32));
	const kek = await mockKdf('pw', salt);
	const valid = await envMod.createV2Envelope({ dek, kekBytes: kek, passphraseSalt: salt });
	assertEquals(envMod.validateEnvelopeStructure(valid).valid, true);

	assertEquals(
		envMod.validateEnvelopeStructure({ ...valid, kdf: { alg: 'pbkdf2', m: 131072, t: 2, p: 1 } }).valid,
		false,
	);
	assertEquals(
		envMod.validateEnvelopeStructure({
			...valid,
			passphraseSlot: { ...valid.passphraseSlot, iv: encodeBase64(new Uint8Array(8)) },
		}).valid,
		false,
	);
	assertEquals(
		envMod.validateEnvelopeStructure({
			...valid,
			recoverySlot: { salt: 'bad', iv: 'bad', wrappedDek: 'bad' },
		}).valid,
		false,
	);
});

Deno.test('SQLite v6 & Server API: bootstrap.json, update_key_envelope OCC, get_key_envelope, sync trailer, and clearWikiAuth', async () => {
	const envMod = loadEnvelopeModule();
	const db = new SQLiteDatastore(':memory:');
	const server = new TiddlyPWASyncApp(
		db,
		'q6kQ8SNKeaVVQDbhb7TgyqdTp8KAO31rU-6AGT1xG0o',
		'ZnPOVo2E_oWm71aQ-eOX9U3-gIE2hR6nfksboNcLNPQ',
	);
	const token = 'abcdefghijklmnopqrstuvwxyz1234567890ABCDEFG';
	const halftoken = token.slice(0, 22);
	db.createWiki(token, 'envelope-test');

	// Verify user_version is 6 and initial bootstrap.json is fresh with null envelope
	assertEquals(db.query<[number]>('PRAGMA user_version')[0][0], 6);
	const freshBoot = await server.handle(new Request(`http://localhost/${halftoken}/bootstrap.json`));
	assertEquals(freshBoot.status, 200);
	const freshBootJson = await freshBoot.json();
	assertEquals(freshBootJson.state, 'fresh');
	assertEquals(freshBootJson.keyEnvelope, null);
	assertEquals(freshBootJson.keyEnvelopeVersion, 0);

	// Create valid v2 envelope
	const dek = crypto.getRandomValues(new Uint8Array(32));
	const salt1 = crypto.getRandomValues(new Uint8Array(32));
	const kek1 = await mockKdf('pass-1', salt1);
	const env1 = await envMod.createV2Envelope({ dek, kekBytes: kek1, passphraseSalt: salt1 });
	const authcode = await deriveAuthcodeFromBasebits(dek, token);

	// Reject malformed envelope (400)
	const badResp = await server.handle(
		new Request('http://localhost/tid.dly', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'update_key_envelope',
				token,
				authcode,
				keyEnvelope: { version: 1 },
				expectedVersion: 0,
			}),
		}),
	);
	assertEquals(badResp.status, 400);

	// Push initial v2 envelope (expectedVersion: 0 -> 1)
	const upd1 = await server.handle(
		new Request('http://localhost/tid.dly', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'update_key_envelope',
				token,
				authcode,
				keyEnvelope: env1,
				expectedVersion: 0,
			}),
		}),
	);
	assertEquals(upd1.status, 200);
	const upd1Json = await upd1.json();
	assertEquals(upd1Json.ok, true);
	assertEquals(upd1Json.keyEnvelopeVersion, 1);

	// bootstrap.json now reports existing + keyEnvelope + version 1
	const bootAfter = await server.handle(new Request(`http://localhost/${halftoken}/bootstrap.json`));
	assertEquals(bootAfter.status, 200);
	const bootAfterJson = await bootAfter.json();
	assertEquals(bootAfterJson.state, 'existing');
	assertEquals(bootAfterJson.keyEnvelopeVersion, 1);
	assertEquals(bootAfterJson.keyEnvelope, env1);

	// Wrong authcode is rejected (401)
	const badAuthResp = await server.handle(
		new Request('http://localhost/tid.dly', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'get_key_envelope',
				token,
				authcode: 'wrong-authcode',
			}),
		}),
	);
	assertEquals(badAuthResp.status, 401);

	// get_key_envelope succeeds with valid authcode
	const getEnvResp = await server.handle(
		new Request('http://localhost/tid.dly', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'get_key_envelope',
				token,
				authcode,
			}),
		}),
	);
	assertEquals(getEnvResp.status, 200);
	const getEnvJson = await getEnvResp.json();
	assertEquals(getEnvJson.keyEnvelopeVersion, 1);
	assertEquals(getEnvJson.keyEnvelope, env1);

	// Stale expectedVersion (0 instead of 1) returns 409 ECONFLICT with current envelope
	const salt2 = crypto.getRandomValues(new Uint8Array(32));
	const kek2 = await mockKdf('pass-2', salt2);
	const env2 = await envMod.rotatePassphraseSlot({
		envelope: env1,
		dek,
		newKekBytes: kek2,
		newPassphraseSalt: salt2,
	});
	const conflictResp = await server.handle(
		new Request('http://localhost/tid.dly', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'update_key_envelope',
				token,
				authcode,
				keyEnvelope: env2,
				expectedVersion: 0,
			}),
		}),
	);
	assertEquals(conflictResp.status, 409);
	const conflictJson = await conflictResp.json();
	assertEquals(conflictJson.error, 'ECONFLICT');
	assertEquals(conflictJson.keyEnvelopeVersion, 1);
	assertEquals(conflictJson.keyEnvelope, env1);

	// Valid OCC update (expectedVersion: 1 -> 2)
	const upd2 = await server.handle(
		new Request('http://localhost/tid.dly', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'update_key_envelope',
				token,
				authcode,
				keyEnvelope: env2,
				expectedVersion: 1,
			}),
		}),
	);
	assertEquals(upd2.status, 200);
	assertEquals((await upd2.json()).keyEnvelopeVersion, 2);

	// handleSync trailer includes keyEnvelope & keyEnvelopeVersion
	const syncResp = await server.handle(
		new Request('http://localhost/tid.dly', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'sync',
				token,
				authcode,
				now: new Date().toISOString(),
				lastSync: new Date(0).toISOString(),
				clientChanges: [],
			}),
		}),
	);
	assertEquals(syncResp.status, 200);
	const syncJson = await syncResp.json();
	assertEquals(syncJson.keyEnvelopeVersion, 2);
	assertEquals(syncJson.keyEnvelope, env2);

	// clearWikiAuth resets key_envelope and key_envelope_version
	db.clearWikiAuth(token);
	const cleared = db.getWiki(token);
	assertEquals(cleared?.key_envelope, null);
	assertEquals(cleared?.key_envelope_version, 0);
	db.close();
});

Deno.test('BootstrapModal: recovery key toggle switches form mode and submits recovery key', async () => {
	// deno-lint-ignore no-explicit-any
	function makeEl(tag: string, opts: any = {}) {
		// deno-lint-ignore no-explicit-any
		const listeners = new Map<string, Array<(evt: any) => any>>();
		// deno-lint-ignore no-explicit-any
		const el: any = {
			tagName: tag.toUpperCase(),
			children: [],
			parentNode: null,
			style: { display: '', setProperty() {} },
			attributes: { ...(opts.attributes || {}) },
			className: opts.class || '',
			innerHTML: opts.innerHTML || '',
			textContent: opts.text || '',
			value: '',
			type: opts.attributes?.type || '',
			name: opts.attributes?.name || '',
			id: opts.attributes?.id || '',
			disabled: false,
			required: false,
			setAttribute(k: string, v: string) {
				this.attributes[k] = String(v);
				if (k === 'type') this.type = String(v);
			},
			getAttribute(k: string) {
				return this.attributes[k];
			},
			// deno-lint-ignore no-explicit-any
			appendChild(child: any) {
				child.parentNode = this;
				this.children.push(child);
				return child;
			},
			// deno-lint-ignore no-explicit-any
			removeChild(child: any) {
				// deno-lint-ignore no-explicit-any
				this.children = this.children.filter((c: any) => c !== child);
			},
			// deno-lint-ignore no-explicit-any
			addEventListener(name: string, fn: (evt: any) => any) {
				const arr = listeners.get(name) || [];
				arr.push(fn);
				listeners.set(name, arr);
			},
			// deno-lint-ignore no-explicit-any
			dispatchEvent(evt: any) {
				if (!evt.preventDefault) evt.preventDefault = () => {};
				for (const fn of listeners.get(evt.type) || []) fn(evt);
				if (evt.type === 'submit' && typeof this.onsubmit === 'function') this.onsubmit(evt);
			},
			focus() {},
			// deno-lint-ignore no-explicit-any
			querySelector(sel: string): any {
				for (const c of this.children) {
					if (sel === 'input' && c.tagName === 'INPUT') return c;
					const nested = c.querySelector?.(sel);
					if (nested) return nested;
				}
				return null;
			},
			// deno-lint-ignore no-explicit-any
			querySelectorAll(sel: string): any[] {
				const tags = sel.split(',').map((s) => s.trim().toUpperCase());
				// deno-lint-ignore no-explicit-any
				const out: any[] = [];
				// deno-lint-ignore no-explicit-any
				const walk = (n: any) => {
					for (const c of n.children || []) {
						if (tags.includes(c.tagName)) out.push(c);
						walk(c);
					}
				};
				walk(this);
				return out;
			},
		};
		for (const l of opts.eventListeners || []) el.addEventListener(l.name, l.handlerFunction);
		return el;
	}

	const doc = {
		body: makeEl('body'),
		createElement: (tag: string) => makeEl(tag),
		getElementById: () => null,
		querySelector: () => null,
	};
	const $tw = {
		browser: true,
		utils: {
			// deno-lint-ignore no-explicit-any
			domMaker: (tag: string, opts: any) => makeEl(tag, opts),
			addClass() {},
			removeClass() {},
			htmlEncode: (s: string) => String(s),
		},
		wiki: { renderTiddler: () => '' },
	};
	// deno-lint-ignore no-explicit-any
	const bootMod: any = { exports: {} };
	new Function('$tw', 'module', 'document', 'location', bootstrapSource)(
		$tw,
		bootMod,
		doc,
		{ pathname: '/w/app.html', origin: 'https://wiki.example.com' },
	);

	const modal = new bootMod.exports.BootstrapModal();
	modal.enableRecoveryKeyOption();
	modal.showForm(false);

	assertEquals(modal.isRecoveryMode(), false);
	assertEquals(modal.recoveryToggleBtn.getAttribute('data-testid'), 'unlock-use-recovery-key-toggle');
	assertEquals(modal.recoveryInput.getAttribute('data-testid'), 'unlock-recovery-key-input');

	modal.recoveryToggleBtn.dispatchEvent({ type: 'click' });
	assertEquals(modal.isRecoveryMode(), true);
	assertEquals(modal.passLbl.style.display, 'none');

	const sub = modal.formSubmitted();
	modal.recoveryInput.value = 'AAAA-BBBB-CCCC-DDDD';
	modal.form.dispatchEvent({ type: 'submit' });
	assertEquals(await sub, 'AAAA-BBBB-CCCC-DDDD');
});
