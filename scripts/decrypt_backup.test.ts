import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { assert, assertEquals, assertRejects, assertStringIncludes, assertThrows } from '@std/assert';
import { encodeBase64 } from '@std/encoding/base64';
import { hash as argon2Hash, variant as argon2Variant } from 'argon2ian';
import {
	decodeCrockfordBase32,
	decodeFramedPayload,
	decryptBackup,
	encodeCrockfordBase32,
	type KeyEnvelopeV2,
	parseCliArgs,
	sanitizeFilename,
} from './decrypt_backup.ts';

const utfenc = new TextEncoder();

interface SeedTiddler {
	fields: Record<string, string>;
	binaryBytes?: Uint8Array;
	deleted?: boolean;
	nullCiphertextTombstone?: boolean;
	mtime: number;
}

function toExact(u8: Uint8Array): Uint8Array<ArrayBuffer> {
	const copy = new Uint8Array(new ArrayBuffer(u8.byteLength));
	copy.set(u8);
	return copy;
}

async function encodeFramedText(str: string, padTo = 256): Promise<Uint8Array<ArrayBuffer>> {
	let flags = 0;
	let body: Uint8Array;
	if (str.length > 512) {
		flags |= 1 << 1;
		const chunks: Uint8Array[] = [];
		const stream = new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'));
		const reader = stream.getReader();
		let total = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				chunks.push(value);
				total += value.byteLength;
			}
		} finally {
			reader.releaseLock();
		}
		body = new Uint8Array(total);
		let ptr = 0;
		for (const c of chunks) {
			body.set(c, ptr);
			ptr += c.byteLength;
		}
	} else {
		body = utfenc.encode(str);
	}
	const reslen = 5 + body.byteLength;
	const rem = reslen % padTo;
	const totalLen = rem === 0 ? reslen : reslen + (padTo - rem);
	const result = new Uint8Array(new ArrayBuffer(totalLen));
	const dw = new DataView(result.buffer);
	dw.setUint8(0, flags);
	dw.setUint32(1, body.byteLength);
	result.set(body, 5);
	return result;
}

function encodeFramedBinary(bytes: Uint8Array, padTo = 256): Uint8Array<ArrayBuffer> {
	const reslen = 5 + bytes.byteLength;
	const rem = reslen % padTo;
	const totalLen = rem === 0 ? reslen : reslen + (padTo - rem);
	const result = new Uint8Array(new ArrayBuffer(totalLen));
	const dw = new DataView(result.buffer);
	dw.setUint8(0, 1);
	dw.setUint32(1, bytes.byteLength);
	result.set(bytes, 5);
	return result;
}

async function deriveEncryptKeys(basebits: Uint8Array<ArrayBuffer>): Promise<{
	enckeys: CryptoKey[];
	mackey: CryptoKey;
}> {
	const basekey = await crypto.subtle.importKey('raw', basebits, 'HKDF', false, ['deriveKey']);
	const enckeys = await Promise.all(
		Array.from({ length: 8 }, (_, i) =>
			crypto.subtle.deriveKey(
				{
					name: 'HKDF',
					hash: 'SHA-256',
					salt: toExact(utfenc.encode(`tiddly.pwa.tiddlers.${i}`)),
					info: new Uint8Array(0),
				},
				basekey,
				{ name: 'AES-GCM', length: 256 },
				false,
				['encrypt', 'decrypt'],
			)),
	);
	const mackey = await crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: toExact(utfenc.encode('tiddly.pwa.titles')),
			info: new Uint8Array(0),
		},
		basekey,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	return { enckeys, mackey };
}

async function buildV2Envelope(
	dek: Uint8Array<ArrayBuffer>,
	passphrase: string,
	recoveryKeyBytes: Uint8Array<ArrayBuffer>,
	kdf: { m: number; t: number; p: number },
): Promise<KeyEnvelopeV2> {
	const passSalt = toExact(crypto.getRandomValues(new Uint8Array(32)));
	const passSaltB64 = encodeBase64(passSalt);
	const passKekBytes = toExact(
		argon2Hash(utfenc.encode(passphrase), passSalt, {
			m: kdf.m,
			t: kdf.t,
			p: kdf.p,
			length: 32,
			variant: argon2Variant.Argon2id,
		}),
	);
	const passKek = await crypto.subtle.importKey('raw', passKekBytes, { name: 'AES-GCM', length: 256 }, false, [
		'encrypt',
	]);
	const passIv = toExact(crypto.getRandomValues(new Uint8Array(12)));
	const passWrapped = new Uint8Array(
		await crypto.subtle.encrypt(
			{
				name: 'AES-GCM',
				iv: passIv,
				additionalData: toExact(utfenc.encode(`tiddlypwa:key-envelope:v2:passphrase:${passSaltB64}`)),
			},
			passKek,
			dek,
		),
	);

	const recSalt = toExact(crypto.getRandomValues(new Uint8Array(32)));
	const recSaltB64 = encodeBase64(recSalt);
	const recHkdf = await crypto.subtle.importKey('raw', recoveryKeyBytes, 'HKDF', false, ['deriveKey']);
	const recKek = await crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: recSalt,
			info: toExact(utfenc.encode('tiddlypwa:recovery-kek:v2')),
		},
		recHkdf,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt'],
	);
	const recIv = toExact(crypto.getRandomValues(new Uint8Array(12)));
	const recWrapped = new Uint8Array(
		await crypto.subtle.encrypt(
			{
				name: 'AES-GCM',
				iv: recIv,
				additionalData: toExact(utfenc.encode(`tiddlypwa:key-envelope:v2:recovery:${recSaltB64}`)),
			},
			recKek,
			dek,
		),
	);

	return {
		version: 2,
		kdf: { alg: 'argon2id', m: kdf.m, t: kdf.t, p: kdf.p },
		passphraseSlot: {
			salt: passSaltB64,
			iv: encodeBase64(passIv),
			wrappedDek: encodeBase64(passWrapped),
		},
		recoverySlot: {
			salt: recSaltB64,
			iv: encodeBase64(recIv),
			wrappedDek: encodeBase64(recWrapped),
		},
	};
}

async function seedDatabase(
	dbPath: string,
	options: {
		schemaHasV2Columns: boolean;
		wikis: Array<{
			token: string;
			note: string;
			saltB64: string;
			basebits: Uint8Array<ArrayBuffer>;
			keyEnvelope?: KeyEnvelopeV2;
			tiddlers: SeedTiddler[];
		}>;
	},
): Promise<void> {
	const db = new DatabaseSync(dbPath);
	try {
		if (options.schemaHasV2Columns) {
			db.exec(`
				CREATE TABLE wikis (
					token TEXT PRIMARY KEY NOT NULL,
					authcode TEXT,
					salt TEXT,
					note TEXT,
					key_envelope TEXT,
					key_envelope_version INTEGER
				) STRICT;
			`);
		} else {
			db.exec(`
				CREATE TABLE wikis (
					token TEXT PRIMARY KEY NOT NULL,
					authcode TEXT,
					salt TEXT,
					note TEXT
				) STRICT;
			`);
		}
		db.exec(`
			CREATE TABLE tiddlers (
				token TEXT NOT NULL,
				thash BLOB NOT NULL,
				iv BLOB,
				ct BLOB,
				sbiv BLOB,
				sbct BLOB,
				mtime INTEGER NOT NULL,
				deleted INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (token, thash)
			) STRICT;
		`);

		for (const wiki of options.wikis) {
			const { enckeys, mackey } = await deriveEncryptKeys(wiki.basebits);
			const authSig = new Uint8Array(
				await crypto.subtle.sign('HMAC', mackey, toExact(utfenc.encode(wiki.token))),
			);
			const authcode = encodeBase64(authSig);

			if (options.schemaHasV2Columns) {
				db.prepare(
					'INSERT INTO wikis (token, authcode, salt, note, key_envelope, key_envelope_version) VALUES (?, ?, ?, ?, ?, ?)',
				).run(
					wiki.token,
					authcode,
					wiki.saltB64,
					wiki.note,
					wiki.keyEnvelope ? JSON.stringify(wiki.keyEnvelope) : null,
					wiki.keyEnvelope ? 2 : null,
				);
			} else {
				db.prepare('INSERT INTO wikis (token, authcode, salt, note) VALUES (?, ?, ?, ?)').run(
					wiki.token,
					authcode,
					wiki.saltB64,
					wiki.note,
				);
			}

			const insertTid = db.prepare(
				'INSERT INTO tiddlers (token, thash, iv, ct, sbiv, sbct, mtime, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
			);

			for (const tid of wiki.tiddlers) {
				const thash = new Uint8Array(
					await crypto.subtle.sign('HMAC', mackey, toExact(utfenc.encode(tid.fields.title))),
				);
				if (tid.nullCiphertextTombstone) {
					insertTid.run(wiki.token, thash, null, null, null, null, tid.mtime, 1);
					continue;
				}
				const key = enckeys[thash[0] % 8];
				const isBinary = tid.binaryBytes !== undefined;
				const isSeparateText = !isBinary && (tid.fields.text?.length ?? 0) > 256;
				const metaFields: Record<string, string> = {};
				for (const [k, v] of Object.entries(tid.fields)) {
					if (k === 'text' && (isBinary || isSeparateText)) continue;
					metaFields[k] = v;
				}
				const iv = toExact(crypto.getRandomValues(new Uint8Array(12)));
				const ct = new Uint8Array(
					await crypto.subtle.encrypt(
						{ name: 'AES-GCM', iv },
						key,
						await encodeFramedText(JSON.stringify(metaFields)),
					),
				);
				let sbiv: Uint8Array | null = null;
				let sbct: Uint8Array | null = null;
				if (isBinary && tid.binaryBytes) {
					sbiv = toExact(crypto.getRandomValues(new Uint8Array(12)));
					sbct = new Uint8Array(
						await crypto.subtle.encrypt(
							{ name: 'AES-GCM', iv: toExact(sbiv) },
							key,
							encodeFramedBinary(tid.binaryBytes),
						),
					);
				} else if (isSeparateText && tid.fields.text) {
					sbiv = toExact(crypto.getRandomValues(new Uint8Array(12)));
					sbct = new Uint8Array(
						await crypto.subtle.encrypt(
							{ name: 'AES-GCM', iv: toExact(sbiv) },
							key,
							await encodeFramedText(tid.fields.text),
						),
					);
				}
				insertTid.run(wiki.token, thash, iv, ct, sbiv, sbct, tid.mtime, tid.deleted ? 1 : 0);
			}
		}
	} finally {
		db.close();
	}
}

Deno.test('Crockford Base32 round-trip handles hyphens, spaces, lowercase, and I/L/O normalization', () => {
	const keyBytes = crypto.getRandomValues(new Uint8Array(32));
	const encoded = encodeCrockfordBase32(keyBytes);
	assertEquals(encoded.length, 52);
	const formatted = (encoded.match(/.{1,4}/g) ?? []).join('-').toLowerCase();
	const withAmbiguousChars = formatted.replace(/0/g, 'o').replace(/1/g, 'l');
	const decoded = decodeCrockfordBase32(`  ${withAmbiguousChars}  `);
	assertEquals(decoded, keyBytes);
});

Deno.test('sanitizeFilename prevents path traversal and unsafe characters', () => {
	const traversal = sanitizeFilename('../../etc/passwd');
	assertEquals(traversal, '___etc_passwd');
	assert(!traversal.includes('..') && !traversal.includes('/') && !traversal.includes('\\'));
	assertEquals(sanitizeFilename('$:/plugins/foo:bar?baz*'), '$__plugins_foo_bar_baz_');
	assertEquals(sanitizeFilename('...'), 'untitled');
});

Deno.test('parseCliArgs rejects visible secret flags on argv', () => {
	assertThrows(
		() => parseCliArgs(['--db', 'a.db', '--format', 'json', '--out', 'out.json', '--passphrase', 'secret']),
		Error,
		'Refusing to accept "--passphrase"',
	);
	assertThrows(
		() => parseCliArgs(['--db', 'a.db', '--format', 'json', '--out', 'out.json', '--password=secret']),
		Error,
		'Refusing to accept "--password"',
	);
	assertThrows(
		() => parseCliArgs(['--db', 'a.db', '--format', 'json', '--out', 'out.json', '-p', 'secret']),
		Error,
		'Refusing to accept "-p"',
	);
	assertThrows(
		() => parseCliArgs(['--db', 'a.db', '--format', 'json', '--out', 'out.json', '--recovery-key=ABCD']),
		Error,
		'Refusing to accept a recovery key value',
	);
});

Deno.test('v1 backup (legacy schema without key_envelope column, default Argon2id m=131072 t=2 p=1) round-trips json and tid', async () => {
	const tmpDir = await Deno.makeTempDir();
	try {
		const dbPath = join(tmpDir, 'legacy_v1.db');
		const passphrase = 'correct horse battery staple';
		const salt = toExact(crypto.getRandomValues(new Uint8Array(32)));
		const basebits = toExact(
			argon2Hash(utfenc.encode(passphrase), salt, {
				m: 131072,
				t: 2,
				p: 1,
				length: 32,
				variant: argon2Variant.Argon2id,
			}),
		);
		const longText = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(25);
		assert(longText.length > 512);
		const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5]);

		await seedDatabase(dbPath, {
			schemaHasV2Columns: false,
			wikis: [
				{
					token: 'wiki-v1-token-abcdef123456',
					note: 'Legacy v1 wiki',
					saltB64: encodeBase64(salt),
					basebits,
					tiddlers: [
						{
							fields: { title: 'Short Note', tags: 'alpha beta', text: 'Hello v1 world!' },
							mtime: 1000,
						},
						{
							fields: { title: 'Long Gzipped Note', type: 'text/vnd.tiddlywiki', text: longText },
							mtime: 2000,
						},
						{
							fields: { title: 'folder/Logo.png', type: 'image/png' },
							binaryBytes: pngBytes,
							mtime: 3000,
						},
						{
							fields: { title: 'Deleted Tombstone', text: 'Should be excluded by default' },
							deleted: true,
							mtime: 4000,
						},
					],
				},
			],
		});

		const jsonOut = join(tmpDir, 'out.json');
		const resJson = await decryptBackup({
			dbPath,
			format: 'json',
			outPath: jsonOut,
			secret: passphrase,
			secretMode: 'passphrase',
		});
		assertEquals(resJson.envelopeVersion, 1);
		assertEquals(resJson.tiddlerCount, 3);
		assertEquals(resJson.binaryCount, 1);
		assertEquals(resJson.tombstoneCount, 0);

		const parsed = JSON.parse(await Deno.readTextFile(jsonOut)) as Array<Record<string, string>>;
		assertEquals(parsed.length, 3);
		assertEquals(parsed[0].title, 'Short Note');
		assertEquals(parsed[0].text, 'Hello v1 world!');
		assertEquals(parsed[1].title, 'Long Gzipped Note');
		assertEquals(parsed[1].text, longText);
		assertEquals(parsed[2].title, 'folder/Logo.png');
		assertEquals(parsed[2].type, 'image/png');
		assertEquals(parsed[2].text, encodeBase64(pngBytes));

		const tidDir = join(tmpDir, 'tid-export');
		const resTid = await decryptBackup({
			dbPath,
			format: 'tid',
			outPath: tidDir,
			includeDeleted: true,
			secret: passphrase,
			secretMode: 'passphrase',
		});
		assertEquals(resTid.tiddlerCount, 4);
		assertEquals(resTid.tombstoneCount, 1);

		const shortTid = await Deno.readTextFile(join(tidDir, 'Short Note.tid'));
		assertStringIncludes(shortTid, 'title: Short Note\n');
		assertStringIncludes(shortTid, 'tags: alpha beta\n');
		assertStringIncludes(shortTid, '\n\nHello v1 world!');

		const longTid = await Deno.readTextFile(join(tidDir, 'Long Gzipped Note.tid'));
		assertStringIncludes(longTid, `\n\n${longText}`);

		const binFile = await Deno.readFile(join(tidDir, 'folder_Logo.png'));
		assertEquals(binFile, pngBytes);
		const metaFile = await Deno.readTextFile(join(tidDir, 'folder_Logo.png.meta'));
		assertStringIncludes(metaFile, 'title: folder/Logo.png\n');
		assertStringIncludes(metaFile, 'type: image/png\n');

		const deletedTid = await Deno.readTextFile(join(tidDir, 'Deleted Tombstone.tid'));
		assertStringIncludes(deletedTid, '\n\nShould be excluded by default');

		// Wrong passphrase fails cleanly
		await assertRejects(
			() =>
				decryptBackup({
					dbPath,
					format: 'json',
					outPath: join(tmpDir, 'bad.json'),
					secret: 'wrong passphrase',
					secretMode: 'passphrase',
				}),
			Error,
			'authcode verification failed',
		);
	} finally {
		await Deno.remove(tmpDir, { recursive: true });
	}
});

Deno.test('v2 backup decrypts with both passphrase and Crockford Base32 recovery key, and handles multi-wiki selection', async () => {
	const tmpDir = await Deno.makeTempDir();
	try {
		const dbPath = join(tmpDir, 'v2.db');
		const passphrase = 'v2-rotated-passphrase';
		const dek = toExact(crypto.getRandomValues(new Uint8Array(32)));
		const recoveryKeyBytes = toExact(crypto.getRandomValues(new Uint8Array(32)));
		const recoveryKeyFormatted = (encodeCrockfordBase32(recoveryKeyBytes).match(/.{1,4}/g) ?? []).join('-');

		// Fast valid Argon2id params (m=8192 is minimum valid m = 8 * p * 1024) for v2 unit speed
		const envelope = await buildV2Envelope(dek, passphrase, recoveryKeyBytes, { m: 8192, t: 1, p: 1 });
		const binaryPayload = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

		await seedDatabase(dbPath, {
			schemaHasV2Columns: true,
			wikis: [
				{
					token: 'alpha-wiki-token-111111',
					note: 'Primary Wiki',
					saltB64: envelope.passphraseSlot!.salt,
					basebits: dek,
					keyEnvelope: envelope,
					tiddlers: [
						{
							fields: { title: 'Welcome', text: 'Decrypted from v2 envelope!' },
							mtime: 100,
						},
						{
							fields: { title: 'Spec', type: 'application/pdf' },
							binaryBytes: binaryPayload,
							mtime: 200,
						},
						{
							fields: { title: 'Wiped Tombstone' },
							deleted: true,
							nullCiphertextTombstone: true,
							mtime: 300,
						},
					],
				},
				{
					token: 'beta-wiki-token-222222',
					note: 'Secondary Wiki',
					saltB64: encodeBase64(crypto.getRandomValues(new Uint8Array(32))),
					basebits: toExact(crypto.getRandomValues(new Uint8Array(32))),
					tiddlers: [],
				},
			],
		});

		// Omitting --wiki on multi-wiki DB fails and lists available prefixes & notes
		await assertRejects(
			() =>
				decryptBackup({
					dbPath,
					format: 'json',
					outPath: join(tmpDir, 'multi.json'),
					secret: passphrase,
					secretMode: 'passphrase',
				}),
			Error,
			'Primary Wiki',
		);

		// Decrypt via passphrase with --wiki prefix
		const passJson = join(tmpDir, 'v2-pass.json');
		const passRes = await decryptBackup({
			dbPath,
			wikiSelector: 'alpha-wiki',
			format: 'json',
			outPath: passJson,
			secret: passphrase,
			secretMode: 'passphrase',
		});
		assertEquals(passRes.envelopeVersion, 2);
		assertEquals(passRes.tiddlerCount, 2);
		assertEquals(passRes.binaryCount, 1);

		const passTiddlers = JSON.parse(await Deno.readTextFile(passJson)) as Array<Record<string, string>>;
		assertEquals(passTiddlers[0].title, 'Welcome');
		assertEquals(passTiddlers[0].text, 'Decrypted from v2 envelope!');
		assertEquals(passTiddlers[1].text, encodeBase64(binaryPayload));

		// Decrypt via recovery key (including null-ciphertext tombstone when --include-deleted)
		const recJson = join(tmpDir, 'v2-rec.json');
		const recRes = await decryptBackup({
			dbPath,
			wikiSelector: 'alpha-wiki',
			format: 'json',
			outPath: recJson,
			includeDeleted: true,
			secret: recoveryKeyFormatted,
			secretMode: 'recovery-key',
		});
		assertEquals(recRes.envelopeVersion, 2);
		assertEquals(recRes.tiddlerCount, 3);
		assertEquals(recRes.tombstoneCount, 1);

		const recTiddlers = JSON.parse(await Deno.readTextFile(recJson)) as Array<Record<string, string>>;
		assertEquals(recTiddlers[0].text, 'Decrypted from v2 envelope!');
		assertEquals(recTiddlers[2]['tiddlypwa-deleted'], 'yes');

		// Wrong passphrase & wrong recovery key both fail cleanly
		await assertRejects(
			() =>
				decryptBackup({
					dbPath,
					wikiSelector: 'alpha-wiki',
					format: 'json',
					outPath: join(tmpDir, 'wrong-pass.json'),
					secret: 'nope',
					secretMode: 'passphrase',
				}),
			Error,
			'Wrong passphrase',
		);

		const wrongRecKey = encodeCrockfordBase32(crypto.getRandomValues(new Uint8Array(32)));
		await assertRejects(
			() =>
				decryptBackup({
					dbPath,
					wikiSelector: 'alpha-wiki',
					format: 'json',
					outPath: join(tmpDir, 'wrong-rec.json'),
					secret: wrongRecKey,
					secretMode: 'recovery-key',
				}),
			Error,
			'Wrong recovery key',
		);
	} finally {
		await Deno.remove(tmpDir, { recursive: true });
	}
});

Deno.test('CLI subprocess runs with zero network permission, env vars, and rejects --passphrase', async () => {
	const tmpDir = await Deno.makeTempDir();
	try {
		const dbPath = join(tmpDir, 'cli.db');
		const passphrase = 'cli-test-passphrase';
		const dek = toExact(crypto.getRandomValues(new Uint8Array(32)));
		const recoveryKeyBytes = toExact(crypto.getRandomValues(new Uint8Array(32)));
		const recoveryKeyStr = encodeCrockfordBase32(recoveryKeyBytes);
		const envelope = await buildV2Envelope(dek, passphrase, recoveryKeyBytes, { m: 8192, t: 1, p: 1 });

		await seedDatabase(dbPath, {
			schemaHasV2Columns: true,
			wikis: [
				{
					token: 'solo-cli-wiki',
					note: 'Solo CLI Wiki',
					saltB64: envelope.passphraseSlot!.salt,
					basebits: dek,
					keyEnvelope: envelope,
					tiddlers: [
						{ fields: { title: 'CLI Hello', text: 'Zero-network verified!' }, mtime: 500 },
					],
				},
			],
		});

		const scriptPath = join(Deno.cwd(), 'scripts', 'decrypt_backup.ts');

		// 1. Run via TIDDLYPWA_RECOVERY_KEY env var (auto-detected without --recovery-key flag) and NO --allow-net
		const outJson = join(tmpDir, 'cli-out.json');
		const okCmd = new Deno.Command(Deno.execPath(), {
			args: [
				'run',
				'--allow-read',
				'--allow-write',
				'--allow-env',
				scriptPath,
				'--db',
				dbPath,
				'--format',
				'json',
				'--out',
				outJson,
			],
			env: { TIDDLYPWA_RECOVERY_KEY: recoveryKeyStr },
			stdout: 'piped',
			stderr: 'piped',
		});
		const okRes = await okCmd.output();
		assertEquals(okRes.code, 0, new TextDecoder().decode(okRes.stderr));
		const exported = JSON.parse(await Deno.readTextFile(outJson)) as Array<Record<string, string>>;
		assertEquals(exported.length, 1);
		assertEquals(exported[0].text, 'Zero-network verified!');

		// 2. Reject --passphrase CLI flag
		const badCmd = new Deno.Command(Deno.execPath(), {
			args: [
				'run',
				'--allow-read',
				'--allow-write',
				'--allow-env',
				scriptPath,
				'--db',
				dbPath,
				'--format',
				'json',
				'--out',
				join(tmpDir, 'rejected.json'),
				'--passphrase',
				passphrase,
			],
			stdout: 'piped',
			stderr: 'piped',
		});
		const badRes = await badCmd.output();
		assert(badRes.code !== 0);
		assertStringIncludes(new TextDecoder().decode(badRes.stderr), 'Refusing to accept "--passphrase"');
	} finally {
		await Deno.remove(tmpDir, { recursive: true });
	}
});

Deno.test('decodeFramedPayload handles concurrent multi-chunk gzipped UTF-8 payloads without corruption', async () => {
	const alphabet = Array.from('日日本語のテストαβγ🚀✨🔧📦🧩🎨⚡🔥💡🎉ÄÖÜéèêë');
	const makePayload = (seed: number, len: number): string => {
		let s = seed >>> 0;
		let out = 'a'.repeat(seed % 4);
		for (let i = 0; i < len; i++) {
			s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
			out += alphabet[s % alphabet.length];
		}
		return out;
	};
	const payloads = Array.from({ length: 8 }, (_, i) => makePayload(i + 101, 16000));
	const encoded = await Promise.all(payloads.map((p) => encodeFramedText(p, 256)));

	const origStream = Blob.prototype.stream;
	Blob.prototype.stream = function () {
		const bufPromise = this.arrayBuffer();
		return new ReadableStream<Uint8Array<ArrayBuffer>>({
			async start(controller) {
				const buf = new Uint8Array(await bufPromise);
				for (let off = 0; off < buf.byteLength; off += 4096) {
					controller.enqueue(buf.slice(off, Math.min(off + 4096, buf.byteLength)));
					await new Promise((r) => setTimeout(r, 0));
				}
				controller.close();
			},
		});
	};
	try {
		const decoded = await Promise.all(encoded.map((buf) => decodeFramedPayload(buf)));
		for (let i = 0; i < payloads.length; i++) {
			const res = decoded[i];
			assertEquals(res.isBinary, false);
			if (!res.isBinary) {
				assertEquals(res.text, payloads[i], `Backup payload ${i} corrupted during concurrent gzip decode`);
			}
		}
	} finally {
		Blob.prototype.stream = origStream;
	}
});
