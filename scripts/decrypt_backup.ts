import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from '@std/cli/parse-args';
import { decodeBase64, encodeBase64 } from '@std/encoding/base64';
import { hash as argon2Hash, variant as argon2Variant } from 'argon2ian';
import { Secret } from 'cliffy/prompt/secret';

const utfenc = new TextEncoder();
const utfdec = new TextDecoder('utf-8');
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const V1_ARGON2_PARAMS = { m: 131072, t: 2, p: 1 } as const;

export type ExportFormat = 'tid' | 'json';
export type SecretMode = 'passphrase' | 'recovery-key';

export interface KeyEnvelopeKdf {
	alg: string;
	m: number;
	t: number;
	p: number;
}

export interface KeyEnvelopeSlot {
	salt: string;
	iv: string;
	wrappedDek: string;
}

export interface KeyEnvelopeV2 {
	version: 2;
	kdf: KeyEnvelopeKdf;
	passphraseSlot?: KeyEnvelopeSlot;
	recoverySlot?: KeyEnvelopeSlot;
}

export interface WikiRow {
	token: string;
	authcode: string | null;
	salt: string | null;
	note: string | null;
	key_envelope: string | null;
	key_envelope_version: number | null;
}

export interface TiddlerRow {
	thash: Uint8Array;
	iv: Uint8Array | null;
	ct: Uint8Array | null;
	sbiv: Uint8Array | null;
	sbct: Uint8Array | null;
	mtime: number;
	deleted: number;
}

export interface DecryptedTiddler {
	fields: Record<string, string>;
	binaryBytes: Uint8Array | null;
	deleted: boolean;
	mtime: number;
}

export interface CliOptions {
	db: string;
	wiki?: string;
	format: ExportFormat;
	out: string;
	includeDeleted: boolean;
	recoveryKey: boolean;
	help: boolean;
}

export interface DecryptBackupOptions {
	dbPath: string;
	wikiSelector?: string;
	format: ExportFormat;
	outPath: string;
	includeDeleted?: boolean;
	secret: string;
	secretMode: SecretMode;
}

export interface DecryptBackupResult {
	wikiToken: string;
	envelopeVersion: 1 | 2;
	tiddlerCount: number;
	binaryCount: number;
	tombstoneCount: number;
	outPath: string;
}

const MIME_EXTENSIONS: Record<string, string> = {
	'image/png': '.png',
	'image/jpeg': '.jpg',
	'image/jpg': '.jpg',
	'image/gif': '.gif',
	'image/webp': '.webp',
	'image/svg+xml': '.svg',
	'image/x-icon': '.ico',
	'image/avif': '.avif',
	'application/pdf': '.pdf',
	'audio/mpeg': '.mp3',
	'audio/ogg': '.ogg',
	'audio/wav': '.wav',
	'audio/webm': '.weba',
	'video/mp4': '.mp4',
	'video/webm': '.webm',
	'application/zip': '.zip',
	'application/octet-stream': '.bin',
};

const FORBIDDEN_SECRET_FLAGS = new Set([
	'--passphrase',
	'--password',
	'-p',
	'--secret',
]);

export function decodeBase64Flex(input: string): Uint8Array {
	const trimmed = input.trim();
	const norm = trimmed.replace(/-/g, '+').replace(/_/g, '/');
	const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
	return decodeBase64(padded);
}

export function encodeCrockfordBase32(bytes: Uint8Array): string {
	let buffer = 0;
	let bitsLeft = 0;
	let out = '';
	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bitsLeft += 8;
		while (bitsLeft >= 5) {
			bitsLeft -= 5;
			out += CROCKFORD_ALPHABET[(buffer >>> bitsLeft) & 0x1f];
		}
	}
	if (bitsLeft > 0) {
		out += CROCKFORD_ALPHABET[(buffer << (5 - bitsLeft)) & 0x1f];
	}
	return out;
}

export function decodeCrockfordBase32(input: string): Uint8Array {
	const normalized = input
		.replace(/[\s-]+/g, '')
		.toUpperCase()
		.replace(/[IL]/g, '1')
		.replace(/O/g, '0');
	if (normalized.length === 0) {
		throw new Error('Recovery key is empty');
	}
	let buffer = 0;
	let bitsLeft = 0;
	const out: number[] = [];
	for (const ch of normalized) {
		const val = CROCKFORD_ALPHABET.indexOf(ch);
		if (val === -1) {
			throw new Error(`Invalid Crockford Base32 character in recovery key: "${ch}"`);
		}
		buffer = (buffer << 5) | val;
		bitsLeft += 5;
		if (bitsLeft >= 8) {
			bitsLeft -= 8;
			out.push((buffer >>> bitsLeft) & 0xff);
		}
	}
	if (bitsLeft > 0 && (buffer & ((1 << bitsLeft) - 1)) !== 0) {
		throw new Error('Invalid Crockford Base32 recovery key padding');
	}
	const result = new Uint8Array(out);
	if (result.byteLength !== 32) {
		throw new Error(`Invalid recovery key length: expected 32 bytes, got ${result.byteLength}`);
	}
	return result;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	let diff = 0;
	for (let i = 0; i < a.byteLength; i++) {
		diff |= a[i] ^ b[i];
	}
	return diff === 0;
}

function toHex(bytes: Uint8Array): string {
	let hex = '';
	for (const b of bytes) {
		hex += b.toString(16).padStart(2, '0');
	}
	return hex;
}

function toExactUint8Array(value: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
	const view = value instanceof Uint8Array
		? value
		: ArrayBuffer.isView(value)
		? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
		: new Uint8Array(value);
	const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
	copy.set(view);
	return copy;
}

export async function decodeFramedPayload(
	bin: ArrayBuffer | Uint8Array,
): Promise<{ isBinary: true; bytes: Uint8Array } | { isBinary: false; text: string }> {
	const u8 = bin instanceof Uint8Array ? bin : new Uint8Array(bin);
	if (u8.byteLength < 5) {
		throw new Error('Corrupt framed payload: shorter than 5-byte header');
	}
	const dw = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	const flags = dw.getUint8(0);
	const isBin = (flags & 1) !== 0;
	const isGzipped = (flags & (1 << 1)) !== 0;
	const bodylen = dw.getUint32(1);
	if (5 + bodylen > u8.byteLength) {
		throw new Error('Corrupt framed payload: declared body length exceeds buffer');
	}
	const body = u8.subarray(5, 5 + bodylen);
	if (isGzipped) {
		if (isBin) {
			throw new Error('Unsupported framed payload encoding: gzipped binary');
		}
		const copy = toExactUint8Array(body);
		const decoder = new TextDecoder('utf-8');
		const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
		const reader = stream.getReader();
		let str = '';
		let totalBytes = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				totalBytes += value.byteLength;
				if (totalBytes > MAX_DECOMPRESSED_BYTES) {
					await reader.cancel().catch(() => {});
					throw new Error('Compressed payload exceeds 128 MiB limit');
				}
				str += decoder.decode(value, { stream: true });
			}
			str += decoder.decode();
		} finally {
			reader.releaseLock();
		}
		return { isBinary: false, text: str };
	}
	if (isBin) {
		return { isBinary: true, bytes: body.slice() };
	}
	return { isBinary: false, text: utfdec.decode(body) };
}

function validateArgonParams(m: number, t: number, p: number): void {
	if (!Number.isInteger(p) || p < 1) {
		throw new Error(`Invalid Argon2id parallelism parameter p=${p}`);
	}
	if (!Number.isInteger(t) || t < 1) {
		throw new Error(`Invalid Argon2id time cost parameter t=${t}`);
	}
	if (!Number.isInteger(m) || m < 8 * p * 1024 || m % 1024 !== 0) {
		throw new Error(`Invalid Argon2id memory parameter m=${m}`);
	}
}

function parseKeyEnvelope(raw: string): KeyEnvelopeV2 {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(`Malformed key_envelope JSON: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!parsed || typeof parsed !== 'object') {
		throw new Error('Malformed key_envelope: expected JSON object');
	}
	const env = parsed as Record<string, unknown>;
	if (env.version !== 2) {
		throw new Error(`Unsupported key_envelope version: ${String(env.version)}`);
	}
	const kdf = env.kdf as Record<string, unknown> | undefined;
	if (!kdf || typeof kdf !== 'object' || kdf.alg !== 'argon2id') {
		throw new Error(`Unsupported key_envelope KDF: ${String(kdf?.alg)}`);
	}
	validateArgonParams(Number(kdf.m), Number(kdf.t), Number(kdf.p));
	return env as unknown as KeyEnvelopeV2;
}

function assertSlot(slot: KeyEnvelopeSlot | undefined, slotName: string): KeyEnvelopeSlot {
	if (!slot || typeof slot.salt !== 'string' || typeof slot.iv !== 'string' || typeof slot.wrappedDek !== 'string') {
		throw new Error(`Key envelope is missing a valid ${slotName}`);
	}
	return slot;
}

export async function deriveBasebits(
	wiki: WikiRow,
	secret: string,
	secretMode: SecretMode,
): Promise<{ basebits: Uint8Array<ArrayBuffer>; envelopeVersion: 1 | 2 }> {
	if (!wiki.key_envelope) {
		if (secretMode === 'recovery-key') {
			throw new Error('This wiki uses v1 encryption (no key envelope) and does not support recovery keys');
		}
		if (!wiki.salt) {
			throw new Error('Wiki row is missing salt required for v1 key derivation');
		}
		const salt = decodeBase64Flex(wiki.salt);
		const raw = argon2Hash(utfenc.encode(secret), salt, {
			m: V1_ARGON2_PARAMS.m,
			t: V1_ARGON2_PARAMS.t,
			p: V1_ARGON2_PARAMS.p,
			length: 32,
			variant: argon2Variant.Argon2id,
		});
		return { basebits: toExactUint8Array(raw), envelopeVersion: 1 };
	}

	const envelope = parseKeyEnvelope(wiki.key_envelope);
	if (secretMode === 'passphrase') {
		const slot = assertSlot(envelope.passphraseSlot, 'passphraseSlot');
		const saltBytes = decodeBase64Flex(slot.salt);
		const kekBytes = toExactUint8Array(
			argon2Hash(utfenc.encode(secret), saltBytes, {
				m: envelope.kdf.m,
				t: envelope.kdf.t,
				p: envelope.kdf.p,
				length: 32,
				variant: argon2Variant.Argon2id,
			}),
		);
		const kek = await crypto.subtle.importKey('raw', kekBytes, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
		const iv = toExactUint8Array(decodeBase64Flex(slot.iv));
		const wrappedDek = toExactUint8Array(decodeBase64Flex(slot.wrappedDek));
		const additionalData = toExactUint8Array(utfenc.encode(`tiddlypwa:key-envelope:v2:passphrase:${slot.salt}`));
		try {
			const unwrapped = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, kek, wrappedDek);
			const basebits = toExactUint8Array(unwrapped);
			if (basebits.byteLength !== 32) {
				throw new Error(`Unexpected unwrapped DEK length: ${basebits.byteLength}`);
			}
			return { basebits, envelopeVersion: 2 };
		} catch (err) {
			if (err instanceof Error && err.message.startsWith('Unexpected unwrapped DEK')) throw err;
			throw new Error('Wrong passphrase: failed to unwrap v2 key envelope');
		}
	}

	const slot = assertSlot(envelope.recoverySlot, 'recoverySlot');
	const recoveryKeyBytes = toExactUint8Array(decodeCrockfordBase32(secret));
	const hkdfKey = await crypto.subtle.importKey('raw', recoveryKeyBytes, 'HKDF', false, ['deriveKey']);
	const saltBytes = toExactUint8Array(decodeBase64Flex(slot.salt));
	const kek = await crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: saltBytes,
			info: toExactUint8Array(utfenc.encode('tiddlypwa:recovery-kek:v2')),
		},
		hkdfKey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['decrypt'],
	);
	const iv = toExactUint8Array(decodeBase64Flex(slot.iv));
	const wrappedDek = toExactUint8Array(decodeBase64Flex(slot.wrappedDek));
	const additionalData = toExactUint8Array(utfenc.encode(`tiddlypwa:key-envelope:v2:recovery:${slot.salt}`));
	try {
		const unwrapped = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, kek, wrappedDek);
		const basebits = toExactUint8Array(unwrapped);
		if (basebits.byteLength !== 32) {
			throw new Error(`Unexpected unwrapped DEK length: ${basebits.byteLength}`);
		}
		return { basebits, envelopeVersion: 2 };
	} catch (err) {
		if (err instanceof Error && err.message.startsWith('Unexpected unwrapped DEK')) throw err;
		throw new Error('Wrong recovery key: failed to unwrap v2 key envelope');
	}
}

export async function deriveOperationalKeys(basebits: Uint8Array<ArrayBuffer>): Promise<{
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
					salt: toExactUint8Array(utfenc.encode(`tiddly.pwa.tiddlers.${i}`)),
					info: new Uint8Array(0),
				},
				basekey,
				{ name: 'AES-GCM', length: 256 },
				false,
				['decrypt'],
			)),
	);
	const mackey = await crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: toExactUint8Array(utfenc.encode('tiddly.pwa.titles')),
			info: new Uint8Array(0),
		},
		basekey,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	return { enckeys, mackey };
}

export async function verifyWikiAuthcode(wiki: WikiRow, mackey: CryptoKey): Promise<void> {
	if (!wiki.authcode) return;
	const expected = decodeBase64Flex(wiki.authcode);
	const computed = new Uint8Array(
		await crypto.subtle.sign('HMAC', mackey, toExactUint8Array(utfenc.encode(wiki.token))),
	);
	if (!constantTimeEqual(computed, expected)) {
		throw new Error('Wrong passphrase or recovery key (authcode verification failed)');
	}
}

function loadWikis(db: DatabaseSync): WikiRow[] {
	const columns = db.prepare('PRAGMA table_info(wikis)').all() as Array<{ name: string }>;
	const colNames = new Set(columns.map((c) => c.name));
	const hasKeyEnvelope = colNames.has('key_envelope');
	const hasKeyEnvelopeVersion = colNames.has('key_envelope_version');
	const query = `SELECT token, authcode, salt, note, ${hasKeyEnvelope ? 'key_envelope' : 'NULL AS key_envelope'}, ${
		hasKeyEnvelopeVersion ? 'key_envelope_version' : 'NULL AS key_envelope_version'
	} FROM wikis ORDER BY token ASC`;
	return db.prepare(query).all() as unknown as WikiRow[];
}

function formatWikiChoices(wikis: WikiRow[]): string {
	return wikis
		.map((w) => {
			const prefix = w.token.length > 12 ? `${w.token.slice(0, 12)}...` : w.token;
			const note = w.note ? ` (${w.note})` : '';
			return `  - ${prefix}${note}`;
		})
		.join('\n');
}

function selectWiki(wikis: WikiRow[], selector?: string): WikiRow {
	if (wikis.length === 0) {
		throw new Error('No wikis found in database');
	}
	if (!selector) {
		if (wikis.length === 1) {
			return wikis[0];
		}
		throw new Error(
			`Database contains ${wikis.length} wikis; specify one with --wiki <token-or-prefix>:\n${
				formatWikiChoices(wikis)
			}`,
		);
	}
	const exact = wikis.find((w) => w.token === selector);
	if (exact) return exact;
	const matches = wikis.filter((w) => w.token.startsWith(selector));
	if (matches.length === 1) return matches[0];
	if (matches.length === 0) {
		throw new Error(`No wiki matched "${selector}". Available wikis:\n${formatWikiChoices(wikis)}`);
	}
	throw new Error(
		`Wiki prefix "${selector}" is ambiguous (${matches.length} matches):\n${formatWikiChoices(matches)}`,
	);
}

export function sanitizeFilename(title: string): string {
	const withoutControls = Array.from(title, (ch) => {
		const code = ch.charCodeAt(0);
		return code === 0 ? '' : code < 32 ? '_' : ch;
	}).join('');
	const cleaned = withoutControls
		.replace(/[<>:"/\\|?*]/g, '_')
		.replace(/^\.+/, '')
		.replace(/\.\.+/g, '_')
		.replace(/[\s.]+$/, '')
		.trim();
	const safe = cleaned.length > 0 ? cleaned : 'untitled';
	return safe.slice(0, 120);
}

function extensionForMime(type: string | undefined): string {
	if (!type) return '.bin';
	const normalized = type.split(';')[0].trim().toLowerCase();
	return MIME_EXTENSIONS[normalized] ?? '.bin';
}

function serializeHeaderFields(fields: Record<string, string>): string {
	const keys = Object.keys(fields)
		.filter((k) => k !== 'text' && fields[k] !== undefined && fields[k] !== null)
		.sort((a, b) => {
			if (a === 'title') return -1;
			if (b === 'title') return 1;
			return a.localeCompare(b);
		});
	return keys
		.map((k) => {
			const cleanKey = k.replace(/[\r\n:]/g, '_');
			const cleanVal = String(fields[k]).replace(/\r?\n/g, ' ');
			return `${cleanKey}: ${cleanVal}`;
		})
		.join('\n');
}

export function formatTidFile(fields: Record<string, string>): string {
	const header = serializeHeaderFields(fields);
	const body = fields.text ?? '';
	return `${header}\n\n${body}`;
}

export function formatMetaFile(fields: Record<string, string>): string {
	const header = serializeHeaderFields(fields);
	return `${header}\n`;
}

function allocateSafePath(
	outDir: string,
	baseName: string,
	ext: string,
	usedLowerNames: Set<string>,
): { filePath: string; fileName: string } {
	const resolvedDir = resolve(outDir);
	let candidate = `${baseName}${ext}`;
	let counter = 1;
	while (usedLowerNames.has(candidate.toLowerCase())) {
		candidate = `${baseName}_${counter++}${ext}`;
	}
	usedLowerNames.add(candidate.toLowerCase());
	const filePath = resolve(join(resolvedDir, candidate));
	if (!filePath.startsWith(resolvedDir + '/') && filePath !== resolvedDir) {
		throw new Error(`Refusing to write outside output directory: ${candidate}`);
	}
	return { filePath, fileName: candidate };
}

async function decryptTiddlerRow(row: TiddlerRow, enckeys: CryptoKey[]): Promise<DecryptedTiddler> {
	const deleted = row.deleted !== 0;
	if (!row.iv || !row.ct) {
		const thashHex = toHex(row.thash);
		return {
			fields: {
				title: `$:/tiddlypwa/tombstone/${thashHex}`,
				'tiddlypwa-deleted': 'yes',
				'tiddlypwa-mtime': String(row.mtime),
				text: '',
			},
			binaryBytes: null,
			deleted,
			mtime: row.mtime,
		};
	}

	const keyIdx = row.thash[0] % 8;
	const key = enckeys[keyIdx];
	let metaPlain: ArrayBuffer;
	try {
		metaPlain = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: toExactUint8Array(row.iv) },
			key,
			toExactUint8Array(row.ct),
		);
	} catch {
		throw new Error(
			'Failed to decrypt tiddler metadata (wrong passphrase/recovery key or corrupt ciphertext)',
		);
	}

	const metaDecoded = await decodeFramedPayload(metaPlain);
	if (metaDecoded.isBinary) {
		throw new Error('Unexpected binary framing in tiddler metadata payload');
	}
	const parsedMeta = JSON.parse(metaDecoded.text) as Record<string, unknown>;
	const fields: Record<string, string> = {};
	for (const [k, v] of Object.entries(parsedMeta)) {
		if (v !== undefined && v !== null) {
			fields[k] = String(v);
		}
	}

	let binaryBytes: Uint8Array | null = null;
	if (row.sbiv && row.sbct) {
		let bodyPlain: ArrayBuffer;
		try {
			bodyPlain = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: toExactUint8Array(row.sbiv) },
				key,
				toExactUint8Array(row.sbct),
			);
		} catch {
			throw new Error(
				`Failed to decrypt separate body for tiddler "${fields.title ?? '(unknown)'}"`,
			);
		}
		const bodyDecoded = await decodeFramedPayload(bodyPlain);
		if (bodyDecoded.isBinary) {
			binaryBytes = bodyDecoded.bytes;
		} else {
			fields.text = bodyDecoded.text;
		}
	}

	return { fields, binaryBytes, deleted, mtime: row.mtime };
}

async function writeJsonExport(outPath: string, tiddlers: DecryptedTiddler[]): Promise<void> {
	const parent = dirname(resolve(outPath));
	await Deno.mkdir(parent, { recursive: true });
	const exported = tiddlers.map((t) => {
		if (t.binaryBytes) {
			return {
				...t.fields,
				text: encodeBase64(t.binaryBytes),
			};
		}
		return { ...t.fields };
	});
	await Deno.writeTextFile(outPath, JSON.stringify(exported, null, 2) + '\n');
}

async function writeTidExport(outDir: string, tiddlers: DecryptedTiddler[]): Promise<void> {
	await Deno.mkdir(outDir, { recursive: true });
	const usedLowerNames = new Set<string>();
	for (const t of tiddlers) {
		const title = t.fields.title ?? 'untitled';
		const base = sanitizeFilename(title);
		if (t.binaryBytes) {
			const ext = extensionForMime(t.fields.type);
			const adjustedBase = base.toLowerCase().endsWith(ext.toLowerCase()) ? base.slice(0, -ext.length) : base;
			const finalBase = adjustedBase.length > 0 ? adjustedBase : base;
			const { filePath } = allocateSafePath(outDir, finalBase, ext, usedLowerNames);
			const metaPath = `${filePath}.meta`;
			usedLowerNames.add(`${finalBase}${ext}.meta`.toLowerCase());
			await Deno.writeFile(filePath, t.binaryBytes);
			await Deno.writeTextFile(metaPath, formatMetaFile(t.fields));
		} else {
			const { filePath } = allocateSafePath(outDir, base, '.tid', usedLowerNames);
			await Deno.writeTextFile(filePath, formatTidFile(t.fields));
		}
	}
}

export async function decryptBackup(options: DecryptBackupOptions): Promise<DecryptBackupResult> {
	const db = new DatabaseSync(options.dbPath, { readOnly: true });
	try {
		const wikis = loadWikis(db);
		const wiki = selectWiki(wikis, options.wikiSelector);
		const { basebits, envelopeVersion } = await deriveBasebits(wiki, options.secret, options.secretMode);
		const { enckeys, mackey } = await deriveOperationalKeys(basebits);
		await verifyWikiAuthcode(wiki, mackey);

		const includeDeleted = Boolean(options.includeDeleted);
		const query = includeDeleted
			? 'SELECT thash, iv, ct, sbiv, sbct, mtime, deleted FROM tiddlers WHERE token = ? ORDER BY mtime ASC, thash ASC'
			: 'SELECT thash, iv, ct, sbiv, sbct, mtime, deleted FROM tiddlers WHERE token = ? AND deleted = 0 ORDER BY mtime ASC, thash ASC';
		const rows = db.prepare(query).all(wiki.token) as unknown as TiddlerRow[];

		const decrypted: DecryptedTiddler[] = [];
		let binaryCount = 0;
		let tombstoneCount = 0;
		for (const row of rows) {
			const tid = await decryptTiddlerRow(row, enckeys);
			if (tid.binaryBytes) binaryCount++;
			if (tid.deleted) tombstoneCount++;
			decrypted.push(tid);
		}

		if (options.format === 'json') {
			await writeJsonExport(options.outPath, decrypted);
		} else {
			await writeTidExport(options.outPath, decrypted);
		}

		return {
			wikiToken: wiki.token,
			envelopeVersion,
			tiddlerCount: decrypted.length,
			binaryCount,
			tombstoneCount,
			outPath: options.outPath,
		};
	} finally {
		db.close();
	}
}

export function parseCliArgs(rawArgs: string[]): CliOptions {
	for (const arg of rawArgs) {
		const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
		if (FORBIDDEN_SECRET_FLAGS.has(flagName)) {
			throw new Error(
				`Refusing to accept "${flagName}" on the command line (secrets in argv are visible to other processes). ` +
					'Set TIDDLYPWA_PASSPHRASE or TIDDLYPWA_RECOVERY_KEY, pipe via stdin, or use the interactive prompt.',
			);
		}
		if (arg.startsWith('--recovery-key=')) {
			throw new Error(
				'Refusing to accept a recovery key value in --recovery-key=<value>. ' +
					'Pass --recovery-key as a boolean flag and provide the key via TIDDLYPWA_RECOVERY_KEY, stdin, or prompt.',
			);
		}
	}

	const parsed = parseArgs(rawArgs, {
		string: ['db', 'wiki', 'format', 'out'],
		boolean: ['include-deleted', 'recovery-key', 'help'],
		alias: { h: 'help' },
		default: {
			'include-deleted': false,
			'recovery-key': false,
			help: false,
		},
		unknown: (arg: string) => {
			if (arg.startsWith('-')) {
				throw new Error(`Unknown option: ${arg}`);
			}
			return true;
		},
	});

	if (parsed.help) {
		return {
			db: '',
			format: 'json',
			out: '',
			includeDeleted: false,
			recoveryKey: false,
			help: true,
		};
	}

	if (!parsed.db) {
		throw new Error('Missing required flag: --db <path>');
	}
	if (!parsed.format || (parsed.format !== 'tid' && parsed.format !== 'json')) {
		throw new Error('Missing or invalid --format flag: expected "tid" or "json"');
	}
	if (!parsed.out) {
		throw new Error('Missing required flag: --out <path>');
	}

	return {
		db: parsed.db,
		wiki: parsed.wiki,
		format: parsed.format,
		out: parsed.out,
		includeDeleted: Boolean(parsed['include-deleted']),
		recoveryKey: Boolean(parsed['recovery-key']),
		help: false,
	};
}

function usageText(): string {
	return [
		'TiddlyPWA Offline Emergency Decryptor (zero-network)',
		'',
		'Usage:',
		'  deno task decrypt-backup -- --db <path> --format <tid|json> --out <path> [options]',
		'',
		'Options:',
		'  --db <path>               Path to SQLite backup database (required, opened read-only)',
		'  --wiki <token-or-prefix>  Wiki token or prefix (optional if DB contains exactly 1 wiki)',
		'  --format <tid|json>       Export format: "tid" (directory) or "json" (single file) (required)',
		'  --out <path>              Output directory (for tid) or file path (for json) (required)',
		'  --include-deleted         Include deleted tombstone rows (default: false)',
		'  --recovery-key            Treat secret input as a Crockford Base32 recovery key',
		'  -h, --help                Show this help message',
		'',
		'Secret Input (CLI flags for passphrases/keys are forbidden):',
		'  1. TIDDLYPWA_PASSPHRASE or TIDDLYPWA_RECOVERY_KEY environment variable',
		'  2. Piped stdin (non-TTY)',
		'  3. Interactive masked prompt (TTY)',
	].join('\n');
}

async function readStdinSecret(): Promise<string> {
	const chunks: Uint8Array[] = [];
	const reader = Deno.stdin.readable.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	let total = 0;
	for (const c of chunks) total += c.byteLength;
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		combined.set(c, offset);
		offset += c.byteLength;
	}
	return utfdec.decode(combined).replace(/\r?\n$/, '');
}

async function resolveSecretInput(
	recoveryKeyFlag: boolean,
): Promise<{ secret: string; secretMode: SecretMode }> {
	const envPassphrase = Deno.env.get('TIDDLYPWA_PASSPHRASE');
	const envRecoveryKey = Deno.env.get('TIDDLYPWA_RECOVERY_KEY');

	if (recoveryKeyFlag) {
		if (envRecoveryKey && envRecoveryKey.trim().length > 0) {
			return { secret: envRecoveryKey.trim(), secretMode: 'recovery-key' };
		}
		if (!Deno.stdin.isTerminal()) {
			const input = (await readStdinSecret()).trim();
			if (!input) throw new Error('No recovery key provided on stdin');
			return { secret: input, secretMode: 'recovery-key' };
		}
		const prompted = await Secret.prompt('Recovery key');
		if (!prompted.trim()) throw new Error('Recovery key cannot be empty');
		return { secret: prompted.trim(), secretMode: 'recovery-key' };
	}

	if (envPassphrase && envPassphrase.length > 0) {
		return { secret: envPassphrase, secretMode: 'passphrase' };
	}
	if (envRecoveryKey && envRecoveryKey.trim().length > 0) {
		return { secret: envRecoveryKey.trim(), secretMode: 'recovery-key' };
	}
	if (!Deno.stdin.isTerminal()) {
		const input = await readStdinSecret();
		if (!input) throw new Error('No passphrase provided on stdin');
		return { secret: input, secretMode: 'passphrase' };
	}
	const prompted = await Secret.prompt('Wiki passphrase');
	if (!prompted) throw new Error('Passphrase cannot be empty');
	return { secret: prompted, secretMode: 'passphrase' };
}

export async function main(rawArgs: string[] = Deno.args): Promise<number> {
	let opts: CliOptions;
	try {
		opts = parseCliArgs(rawArgs);
	} catch (err) {
		console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}

	if (opts.help) {
		console.log(usageText());
		return 0;
	}

	try {
		const { secret, secretMode } = await resolveSecretInput(opts.recoveryKey);
		const result = await decryptBackup({
			dbPath: opts.db,
			wikiSelector: opts.wiki,
			format: opts.format,
			outPath: opts.out,
			includeDeleted: opts.includeDeleted,
			secret,
			secretMode,
		});
		console.log(
			`Decrypted ${result.tiddlerCount} tiddler(s)` +
				` (${result.binaryCount} binary, ${result.tombstoneCount} deleted)` +
				` from v${result.envelopeVersion} wiki to ${result.outPath}`,
		);
		return 0;
	} catch (err) {
		console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}

if (import.meta.main) {
	const code = await main(Deno.args);
	if (code !== 0) {
		Deno.exit(code);
	}
}
