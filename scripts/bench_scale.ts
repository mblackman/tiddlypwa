import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from '@std/cli/parse-args';
import { encodeBase64 } from '@std/encoding/base64';
import { encodeBase64Url } from '@std/encoding/base64url';
import { hash as argon2Hash, variant as argon2Variant } from 'argon2ian';
import { TiddlyPWASyncApp } from '../server/app.ts';
import type { Tiddler } from '../server/data.d.ts';
import { SQLiteDatastore } from '../server/sqlite.ts';
import type { KeyEnvelopeV2 } from './decrypt_backup.ts';

const utfenc = new TextEncoder();
const utfdec = new TextDecoder('utf-8');

// Fixed epoch (2023-11-14T22:13:20.000Z) so seeded mtimes and ciphertexts are 100% deterministic.
const BASE_EPOCH_MS = 1_700_000_000_000;
const BENCH_PASSPHRASE = 'tiddlypwa-scale-bench-passphrase';
const TEST_ADMIN_SALT = 'dGlkZGx5cHdhLWUyZS1hZG1pbi1zYWx0LTAxMjM0NTY';
const TEST_ADMIN_HASH = '3Baw0uplpPBQDIFmBYTVbsuVYuboLKVUlnf0wP-63PQ';
const V1_ARGON2_PARAMS = { m: 131072, t: 2, p: 1 } as const;
const V2_ARGON2_PARAMS = { m: 16384, t: 2, p: 1 } as const;

export type BenchProfileName = 'ci-fast' | 'text-heavy' | 'media-heavy';
export type EnvelopeVersionOption = 'v1' | 'v2';

export interface ProfileSpec {
	name: BenchProfileName;
	textTiddlers: number;
	binaryTiddlers: number;
	minBinaryBytes: number;
	maxBinaryBytes: number;
	incrementalDeltaCount: number;
	batchPushCount: number;
	cryptoSampleLimit: number;
}

export const BENCH_PROFILES: Record<BenchProfileName, ProfileSpec> = {
	'ci-fast': {
		name: 'ci-fast',
		textTiddlers: 500,
		binaryTiddlers: 20,
		minBinaryBytes: 16 * 1024,
		maxBinaryBytes: 48 * 1024,
		incrementalDeltaCount: 25,
		batchPushCount: 50,
		cryptoSampleLimit: 120,
	},
	'text-heavy': {
		name: 'text-heavy',
		textTiddlers: 10_000,
		binaryTiddlers: 0,
		minBinaryBytes: 0,
		maxBinaryBytes: 0,
		incrementalDeltaCount: 100,
		batchPushCount: 100,
		cryptoSampleLimit: 250,
	},
	'media-heavy': {
		name: 'media-heavy',
		textTiddlers: 2_000,
		binaryTiddlers: 150,
		minBinaryBytes: 384 * 1024,
		maxBinaryBytes: 640 * 1024,
		incrementalDeltaCount: 50,
		batchPushCount: 50,
		cryptoSampleLimit: 150,
	},
};

export interface CliOptions {
	profile: BenchProfileName;
	seed: number;
	envelope: EnvelopeVersionOption;
	json: boolean;
	out?: string;
	db?: string;
	browser: boolean;
	help: boolean;
}

export interface SyntheticTiddlerSpec {
	fields: Record<string, string>;
	binaryBytes: Uint8Array | null;
	mtimeMs: number;
}

export interface SeededTiddlerRecord {
	spec: SyntheticTiddlerSpec;
	thash: Uint8Array<ArrayBuffer>;
	iv: Uint8Array<ArrayBuffer>;
	ct: Uint8Array<ArrayBuffer>;
	sbiv?: Uint8Array<ArrayBuffer>;
	sbct?: Uint8Array<ArrayBuffer>;
}

export interface SeedSummary {
	profile: BenchProfileName;
	seed: number;
	envelopeVersion: 1 | 2;
	wikiToken: string;
	authcode: string;
	passphrase: string;
	textTiddlerCount: number;
	binaryTiddlerCount: number;
	totalTiddlerCount: number;
	rawTextBytes: number;
	rawBinaryBytes: number;
	encryptedDbBytes: number;
	seedDurationMs: number;
	datasetDigestHex: string;
	maxMtimeMs: number;
}

export interface SeededWikiResult {
	summary: SeedSummary;
	enckeys: CryptoKey[];
	mackey: CryptoKey;
	sampleSpecs: SyntheticTiddlerSpec[];
	sampleRecords: SeededTiddlerRecord[];
}

export interface SyncOpMetrics {
	durationMs: number;
	tiddlerCount: number;
	bytes: number;
	tiddlersPerSec: number;
	mibPerSec: number;
	peakRssBytes: number;
	peakRssMiB: number;
}

export interface CryptoBatchMetrics {
	sampleCount: number;
	textSampleCount: number;
	binarySampleCount: number;
	encryptP50Ms: number;
	encryptP95Ms: number;
	encryptMeanMs: number;
	decryptP50Ms: number;
	decryptP95Ms: number;
	decryptMeanMs: number;
	totalEncryptMs: number;
	totalDecryptMs: number;
	encryptTiddlersPerSec: number;
	decryptTiddlersPerSec: number;
}

export interface BrowserBenchMetrics {
	coldBootToInteractiveMs: number;
	unlockToSyncIdleMs: number;
	totalColdBootMs: number;
	jsHeapUsedBytes: number;
	jsHeapTotalBytes: number;
	jsHeapUsedMiB: number;
	jsHeapTotalMiB: number;
	tiddlerCountInWiki: number;
}

export interface ScaleBenchmarkReport {
	version: 1;
	timestamp: string;
	profile: BenchProfileName;
	seed: number;
	envelopeVersion: 1 | 2;
	dataset: {
		wikiToken: string;
		textTiddlerCount: number;
		binaryTiddlerCount: number;
		totalTiddlerCount: number;
		rawTextBytes: number;
		rawBinaryBytes: number;
		encryptedDbBytes: number;
		seedDurationMs: number;
		datasetDigestHex: string;
	};
	serverSync: {
		initialFullPull: SyncOpMetrics;
		incrementalPull: SyncOpMetrics;
		batchPush: SyncOpMetrics;
		peakRssBytes: number;
		peakRssMiB: number;
	};
	clientCrypto: CryptoBatchMetrics;
	browser: BrowserBenchMetrics | null;
}

/**
 * Deterministic Mulberry32 PRNG for reproducible synthetic datasets.
 */
export class SeededPrng {
	#state: number;

	constructor(seed: number) {
		this.#state = seed >>> 0;
	}

	nextUint32(): number {
		let t = (this.#state = (this.#state + 0x6d2b79f5) >>> 0);
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return (t ^ (t >>> 14)) >>> 0;
	}

	nextFloat(): number {
		return this.nextUint32() / 0x1_0000_0000;
	}

	nextInt(minInclusive: number, maxInclusive: number): number {
		if (maxInclusive <= minInclusive) return minInclusive;
		const span = maxInclusive - minInclusive + 1;
		return minInclusive + (this.nextUint32() % span);
	}

	nextBytes(length: number): Uint8Array<ArrayBuffer> {
		const out = new Uint8Array(new ArrayBuffer(length));
		let i = 0;
		while (i + 4 <= length) {
			const word = this.nextUint32();
			out[i++] = word & 0xff;
			out[i++] = (word >>> 8) & 0xff;
			out[i++] = (word >>> 16) & 0xff;
			out[i++] = (word >>> 24) & 0xff;
		}
		if (i < length) {
			let word = this.nextUint32();
			while (i < length) {
				out[i++] = word & 0xff;
				word >>>= 8;
			}
		}
		return out;
	}

	nextHex(byteLength: number): string {
		const bytes = this.nextBytes(byteLength);
		let hex = '';
		for (const b of bytes) {
			hex += b.toString(16).padStart(2, '0');
		}
		return hex;
	}

	pick<T>(items: readonly T[]): T {
		return items[this.nextUint32() % items.length];
	}
}

const VOCABULARY = [
	'alpha',
	'archive',
	'architecture',
	'backup',
	'benchmark',
	'browser',
	'cache',
	'cipher',
	'client',
	'cluster',
	'conflict',
	'crypto',
	'delta',
	'document',
	'encrypted',
	'envelope',
	'filter',
	'graph',
	'index',
	'journal',
	'keychain',
	'latency',
	'markdown',
	'memory',
	'merge',
	'metadata',
	'network',
	'note',
	'offline',
	'payload',
	'project',
	'protocol',
	'query',
	'record',
	'replica',
	'schema',
	'search',
	'server',
	'snapshot',
	'sqlite',
	'storage',
	'stream',
	'summary',
	'sync',
	'tag',
	'tiddler',
	'timeline',
	'tombstone',
	'vault',
	'wiki',
] as const;

const TAG_POOL = [
	'Journal',
	'Project',
	'Reference',
	'Architecture',
	'Meeting',
	'Research',
	'Draft',
	'Evergreen',
	'Snippet',
	'Inbox',
] as const;

const BINARY_TYPES = [
	{ mime: 'image/png', ext: 'png', header: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
	{ mime: 'image/jpeg', ext: 'jpg', header: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]) },
	{ mime: 'application/pdf', ext: 'pdf', header: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]) },
	{
		mime: 'application/octet-stream',
		ext: 'bin',
		header: new Uint8Array([0x54, 0x50, 0x57, 0x41, 0x00, 0x01, 0x00, 0x00]),
	},
] as const;

function toExactUint8Array(value: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
	const view = value instanceof Uint8Array ? value : new Uint8Array(value);
	const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
	copy.set(view);
	return copy;
}

function formatTwTimestamp(ms: number): string {
	const d = new Date(ms);
	const pad2 = (n: number) => String(n).padStart(2, '0');
	const pad3 = (n: number) => String(n).padStart(3, '0');
	return (
		`${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
		`${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}${pad3(d.getUTCMilliseconds())}`
	);
}

/**
 * Encodes UTF-8 text into TiddlyPWA's 5-byte framed format (gzip if > 512 chars, padded to 256 bytes).
 */
export async function encodeFramedText(str: string, padTo = 256): Promise<Uint8Array<ArrayBuffer>> {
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

/**
 * Encodes raw binary bytes into TiddlyPWA's 5-byte framed format (flags=1, padded to 256 bytes).
 */
export function encodeFramedBinary(bytes: Uint8Array, padTo = 256): Uint8Array<ArrayBuffer> {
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

/**
 * Decodes TiddlyPWA's 5-byte framed payload back into UTF-8 text or raw binary bytes.
 */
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
		throw new Error('Corrupt framed payload: body exceeds buffer');
	}
	const body = u8.subarray(5, 5 + bodylen);
	if (isGzipped) {
		if (isBin) throw new Error('Unsupported gzipped binary payload');
		const copy = toExactUint8Array(body);
		const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
		const reader = stream.getReader();
		let str = '';
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				str += utfdec.decode(value, { stream: true });
			}
			str += utfdec.decode();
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
				['encrypt', 'decrypt'],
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

async function buildDeterministicV2Envelope(
	prng: SeededPrng,
	dek: Uint8Array<ArrayBuffer>,
	passphrase: string,
): Promise<{ envelope: KeyEnvelopeV2; passphraseSalt: string }> {
	const passSalt = prng.nextBytes(32);
	const passSaltB64 = encodeBase64(passSalt);
	const passKekBytes = toExactUint8Array(
		argon2Hash(utfenc.encode(passphrase), passSalt, {
			m: V2_ARGON2_PARAMS.m,
			t: V2_ARGON2_PARAMS.t,
			p: V2_ARGON2_PARAMS.p,
			length: 32,
			variant: argon2Variant.Argon2id,
		}),
	);
	const passKek = await crypto.subtle.importKey('raw', passKekBytes, { name: 'AES-GCM', length: 256 }, false, [
		'encrypt',
	]);
	const passIv = prng.nextBytes(12);
	const passWrapped = new Uint8Array(
		await crypto.subtle.encrypt(
			{
				name: 'AES-GCM',
				iv: passIv,
				additionalData: toExactUint8Array(utfenc.encode(`tiddlypwa:key-envelope:v2:passphrase:${passSaltB64}`)),
			},
			passKek,
			dek,
		),
	);

	const recoveryKeyBytes = prng.nextBytes(32);
	const recSalt = prng.nextBytes(32);
	const recSaltB64 = encodeBase64(recSalt);
	const hkdfKey = await crypto.subtle.importKey('raw', recoveryKeyBytes, 'HKDF', false, ['deriveKey']);
	const recKek = await crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: recSalt,
			info: toExactUint8Array(utfenc.encode('tiddlypwa:recovery-kek:v2')),
		},
		hkdfKey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt'],
	);
	const recIv = prng.nextBytes(12);
	const recWrapped = new Uint8Array(
		await crypto.subtle.encrypt(
			{
				name: 'AES-GCM',
				iv: recIv,
				additionalData: toExactUint8Array(utfenc.encode(`tiddlypwa:key-envelope:v2:recovery:${recSaltB64}`)),
			},
			recKek,
			dek,
		),
	);

	const envelope: KeyEnvelopeV2 = {
		version: 2,
		kdf: {
			alg: 'argon2id',
			m: V2_ARGON2_PARAMS.m,
			t: V2_ARGON2_PARAMS.t,
			p: V2_ARGON2_PARAMS.p,
		},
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
	return { envelope, passphraseSalt: passSaltB64 };
}

function generateDeterministicText(prng: SeededPrng, wordCount: number): string {
	const words: string[] = [];
	for (let i = 0; i < wordCount; i++) {
		words.push(prng.pick(VOCABULARY));
	}
	const paragraphs: string[] = [];
	for (let i = 0; i < words.length; i += 24) {
		paragraphs.push(words.slice(i, i + 24).join(' ') + '.');
	}
	return paragraphs.join('\n\n');
}

function generateTextSpec(prng: SeededPrng, index: number, mtimeMs: number, prefix = 'Note'): SyntheticTiddlerSpec {
	const title = `${prefix}/${String(index).padStart(5, '0')}`;
	const tagCount = prng.nextInt(1, 3);
	const tags: string[] = [];
	for (let t = 0; t < tagCount; t++) {
		const tag = prng.pick(TAG_POOL);
		if (!tags.includes(tag)) tags.push(tag);
	}
	// Mix short inline notes (<= 256 bytes) and longer separate-body notes (> 512 bytes for gzip).
	const isLong = index % 3 !== 0;
	const wordCount = isLong ? prng.nextInt(80, 220) : prng.nextInt(10, 28);
	const text = generateDeterministicText(prng, wordCount);
	const twTime = formatTwTimestamp(mtimeMs);
	return {
		fields: {
			title,
			created: twTime,
			modified: twTime,
			tags: tags.join(' '),
			type: 'text/vnd.tiddlywiki',
			text,
		},
		binaryBytes: null,
		mtimeMs,
	};
}

function generateBinarySpec(
	prng: SeededPrng,
	index: number,
	mtimeMs: number,
	minBytes: number,
	maxBytes: number,
	prefix = 'Media',
): SyntheticTiddlerSpec {
	const kind = BINARY_TYPES[index % BINARY_TYPES.length];
	const title = `${prefix}/${String(index).padStart(4, '0')}.${kind.ext}`;
	const size = prng.nextInt(minBytes, maxBytes);
	const raw = prng.nextBytes(size);
	raw.set(kind.header.subarray(0, Math.min(kind.header.byteLength, size)), 0);
	const twTime = formatTwTimestamp(mtimeMs);
	return {
		fields: {
			title,
			created: twTime,
			modified: twTime,
			tags: 'Media Binary',
			type: kind.mime,
		},
		binaryBytes: raw,
		mtimeMs,
	};
}

export async function encryptSyntheticTiddler(
	spec: SyntheticTiddlerSpec,
	enckeys: CryptoKey[],
	mackey: CryptoKey,
	prng: SeededPrng,
): Promise<SeededTiddlerRecord> {
	const title = spec.fields.title;
	const thash = toExactUint8Array(await crypto.subtle.sign('HMAC', mackey, toExactUint8Array(utfenc.encode(title))));
	const key = enckeys[thash[0] % 8];

	const isBinary = spec.binaryBytes !== null;
	const textVal = spec.fields.text ?? '';
	const hasSeparateTextBody = !isBinary && textVal.length > 256;

	const metaFields: Record<string, string> = {};
	for (const [k, v] of Object.entries(spec.fields)) {
		if (k === 'text' && (isBinary || hasSeparateTextBody)) continue;
		metaFields[k] = v;
	}

	const iv = prng.nextBytes(12);
	const metaFramed = await encodeFramedText(JSON.stringify(metaFields), 256);
	const ct = toExactUint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, metaFramed));

	let sbiv: Uint8Array<ArrayBuffer> | undefined;
	let sbct: Uint8Array<ArrayBuffer> | undefined;
	if (isBinary && spec.binaryBytes) {
		sbiv = prng.nextBytes(12);
		const bodyFramed = encodeFramedBinary(spec.binaryBytes, 256);
		sbct = toExactUint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: sbiv }, key, bodyFramed));
	} else if (hasSeparateTextBody) {
		sbiv = prng.nextBytes(12);
		const bodyFramed = await encodeFramedText(textVal, 256);
		sbct = toExactUint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: sbiv }, key, bodyFramed));
	}

	return { spec, thash, iv, ct, sbiv, sbct };
}

export async function decryptSyntheticTiddler(
	record: SeededTiddlerRecord,
	enckeys: CryptoKey[],
): Promise<{ title: string; bodyBytes: number }> {
	const key = enckeys[record.thash[0] % 8];
	const metaPlain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv }, key, record.ct);
	const metaDecoded = await decodeFramedPayload(metaPlain);
	if (metaDecoded.isBinary) {
		throw new Error('Unexpected binary framing in metadata');
	}
	const meta = JSON.parse(metaDecoded.text) as Record<string, string>;
	let bodyBytes = typeof meta.text === 'string' ? utfenc.encode(meta.text).byteLength : 0;
	if (record.sbiv && record.sbct) {
		const bodyPlain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.sbiv }, key, record.sbct);
		const bodyDecoded = await decodeFramedPayload(bodyPlain);
		bodyBytes = bodyDecoded.isBinary ? bodyDecoded.bytes.byteLength : utfenc.encode(bodyDecoded.text).byteLength;
	}
	return { title: meta.title ?? '', bodyBytes };
}

/**
 * Seeds a deterministic encrypted SQLiteDatastore compatible with TiddlyPWA server & decrypt_backup.ts.
 */
export async function seedSyntheticWiki(
	db: SQLiteDatastore,
	options: {
		profile: BenchProfileName;
		seed: number;
		envelope?: EnvelopeVersionOption;
		dbPath?: string;
	},
): Promise<SeededWikiResult> {
	const t0 = performance.now();
	const spec = BENCH_PROFILES[options.profile];
	const envelopeMode = options.envelope ?? 'v2';
	const prng = new SeededPrng(options.seed);

	// 32-byte Base64URL token (43 chars; halftoken = 21 chars) matching server/app.ts route validation.
	const wikiToken = encodeBase64Url(prng.nextBytes(32));
	let basebits: Uint8Array<ArrayBuffer>;
	let saltB64: string;
	let envelopeJson: string | null = null;
	let envelopeVersion: 1 | 2;

	if (envelopeMode === 'v1') {
		const saltBytes = prng.nextBytes(32);
		saltB64 = encodeBase64(saltBytes);
		basebits = toExactUint8Array(
			argon2Hash(utfenc.encode(BENCH_PASSPHRASE), saltBytes, {
				m: V1_ARGON2_PARAMS.m,
				t: V1_ARGON2_PARAMS.t,
				p: V1_ARGON2_PARAMS.p,
				length: 32,
				variant: argon2Variant.Argon2id,
			}),
		);
		envelopeVersion = 1;
	} else {
		basebits = prng.nextBytes(32);
		const built = await buildDeterministicV2Envelope(prng, basebits, BENCH_PASSPHRASE);
		saltB64 = built.passphraseSalt;
		envelopeJson = JSON.stringify(built.envelope);
		envelopeVersion = 2;
	}

	const { enckeys, mackey } = await deriveOperationalKeys(basebits);
	const authcodeBytes = new Uint8Array(
		await crypto.subtle.sign('HMAC', mackey, toExactUint8Array(utfenc.encode(wikiToken))),
	);
	const authcode = encodeBase64(authcodeBytes);

	db.transaction(() => {
		db.createWiki(wikiToken, `bench:${options.profile}:seed=${options.seed}`);
		db.updateWikiAuthcode(wikiToken, authcode);
		db.updateWikiSalt(wikiToken, saltB64);
		if (envelopeJson) {
			const res = db.updateWikiKeyEnvelope(wikiToken, envelopeJson, 0, saltB64);
			if (!res.ok) {
				throw new Error('Failed to store v2 key envelope during seeding');
			}
		}
	});

	const digest = createHash('sha256');
	digest.update(wikiToken);
	digest.update(authcode);
	digest.update(saltB64);

	let rawTextBytes = 0;
	let rawBinaryBytes = 0;
	let maxMtimeMs = BASE_EPOCH_MS;

	const sampleSpecs: SyntheticTiddlerSpec[] = [];
	const sampleRecords: SeededTiddlerRecord[] = [];
	const textSampleTarget = Math.min(spec.textTiddlers, Math.max(1, spec.cryptoSampleLimit - spec.binaryTiddlers));
	const binarySampleTarget = Math.min(spec.binaryTiddlers, Math.max(0, spec.cryptoSampleLimit - textSampleTarget));

	const BATCH_TXN_SIZE = 250;
	const pendingInsert: Array<{ rec: SeededTiddlerRecord; mtimeMs: number }> = [];

	const flushBatch = () => {
		if (pendingInsert.length === 0) return;
		db.transaction(() => {
			for (const item of pendingInsert) {
				const tid: Tiddler = {
					thash: item.rec.thash,
					iv: item.rec.iv,
					ct: item.rec.ct,
					sbiv: item.rec.sbiv,
					sbct: item.rec.sbct,
					mtime: new Date(item.mtimeMs),
					deleted: false,
				};
				const res = db.upsertTiddler(wikiToken, tid, item.mtimeMs);
				if (!res.success) {
					throw new Error(`Failed to upsert synthetic tiddler: ${item.rec.spec.fields.title}`);
				}
			}
		});
		pendingInsert.length = 0;
	};

	for (let i = 0; i < spec.textTiddlers; i++) {
		const mtimeMs = BASE_EPOCH_MS + (i + 1) * 1000;
		if (mtimeMs > maxMtimeMs) maxMtimeMs = mtimeMs;
		const tSpec = generateTextSpec(prng, i, mtimeMs);
		rawTextBytes += utfenc.encode(tSpec.fields.text ?? '').byteLength;
		const rec = await encryptSyntheticTiddler(tSpec, enckeys, mackey, prng);

		digest.update(rec.thash);
		digest.update(rec.iv);
		digest.update(rec.ct);
		if (rec.sbiv && rec.sbct) {
			digest.update(rec.sbiv);
			digest.update(rec.sbct);
		}

		if (sampleSpecs.length < textSampleTarget) {
			sampleSpecs.push(tSpec);
			sampleRecords.push(rec);
		}

		pendingInsert.push({ rec, mtimeMs });
		if (pendingInsert.length >= BATCH_TXN_SIZE) {
			flushBatch();
		}
	}

	for (let i = 0; i < spec.binaryTiddlers; i++) {
		const mtimeMs = BASE_EPOCH_MS + (spec.textTiddlers + i + 1) * 1000;
		if (mtimeMs > maxMtimeMs) maxMtimeMs = mtimeMs;
		const bSpec = generateBinarySpec(prng, i, mtimeMs, spec.minBinaryBytes, spec.maxBinaryBytes);
		rawBinaryBytes += bSpec.binaryBytes?.byteLength ?? 0;
		const rec = await encryptSyntheticTiddler(bSpec, enckeys, mackey, prng);

		digest.update(rec.thash);
		digest.update(rec.iv);
		digest.update(rec.ct);
		if (rec.sbiv && rec.sbct) {
			digest.update(rec.sbiv);
			digest.update(rec.sbct);
		}

		if (sampleSpecs.length < textSampleTarget + binarySampleTarget) {
			sampleSpecs.push(bSpec);
			sampleRecords.push(rec);
		}

		pendingInsert.push({ rec, mtimeMs });
		if (pendingInsert.length >= 25) {
			flushBatch();
		}
	}
	flushBatch();

	let encryptedDbBytes = 0;
	if (options.dbPath && options.dbPath !== ':memory:') {
		try {
			db.execute('PRAGMA wal_checkpoint(TRUNCATE);');
		} catch {
			// ignore checkpoint errors
		}
		try {
			const stat = await Deno.stat(options.dbPath);
			encryptedDbBytes = stat.size;
		} catch {
			encryptedDbBytes = 0;
		}
	}

	const seedDurationMs = roundMs(performance.now() - t0);
	const datasetDigestHex = digest.digest('hex');

	return {
		summary: {
			profile: options.profile,
			seed: options.seed,
			envelopeVersion,
			wikiToken,
			authcode,
			passphrase: BENCH_PASSPHRASE,
			textTiddlerCount: spec.textTiddlers,
			binaryTiddlerCount: spec.binaryTiddlers,
			totalTiddlerCount: spec.textTiddlers + spec.binaryTiddlers,
			rawTextBytes,
			rawBinaryBytes,
			encryptedDbBytes,
			seedDurationMs,
			datasetDigestHex,
			maxMtimeMs,
		},
		enckeys,
		mackey,
		sampleSpecs,
		sampleRecords,
	};
}

function roundMs(value: number): number {
	return Math.round(value * 100) / 100;
}

function bytesToMiB(bytes: number): number {
	return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

export function percentile(sortedValues: number[], p: number): number {
	if (sortedValues.length === 0) return 0;
	const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1));
	return roundMs(sortedValues[idx]);
}

async function consumeStreamingSyncResponse(resp: Response): Promise<{
	bytes: number;
	tiddlerCount: number;
	serverTime: string;
	peakRssBytes: number;
}> {
	if (!resp.ok) {
		const errBody = await resp.text().catch(() => '');
		throw new Error(`Sync request failed with HTTP ${resp.status}: ${errBody.slice(0, 200)}`);
	}
	const serverTime = resp.headers.get('x-server-time') ?? new Date(0).toISOString();
	if (!resp.body) {
		return { bytes: 0, tiddlerCount: 0, serverTime, peakRssBytes: Deno.memoryUsage().rss };
	}

	const reader = resp.body.getReader();
	const dec = new TextDecoder('utf-8');
	let bytes = 0;
	let tiddlerCount = 0;
	let peakRssBytes = Deno.memoryUsage().rss;
	let lineCarry = '';
	let chunkCounter = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			bytes += value.byteLength;
			const text = lineCarry + dec.decode(value, { stream: true });
			const lines = text.split('\n');
			lineCarry = lines.pop() ?? '';
			for (const line of lines) {
				if (line.startsWith('{"thash":') || line.startsWith(',{"thash":')) {
					tiddlerCount++;
				}
			}
			chunkCounter++;
			if (chunkCounter % 8 === 0) {
				const rss = Deno.memoryUsage().rss;
				if (rss > peakRssBytes) peakRssBytes = rss;
			}
		}
		const tail = lineCarry + dec.decode();
		for (const line of tail.split('\n')) {
			if (line.startsWith('{"thash":') || line.startsWith(',{"thash":')) {
				tiddlerCount++;
			}
		}
	} finally {
		reader.releaseLock();
	}

	const finalRss = Deno.memoryUsage().rss;
	if (finalRss > peakRssBytes) peakRssBytes = finalRss;

	return { bytes, tiddlerCount, serverTime, peakRssBytes };
}

async function measureClientCryptoBatch(
	sampleSpecs: SyntheticTiddlerSpec[],
	enckeys: CryptoKey[],
	mackey: CryptoKey,
	seed: number,
): Promise<CryptoBatchMetrics> {
	const prng = new SeededPrng(seed ^ 0x5a5a_a5a5);
	const encryptLatencies: number[] = [];
	const decryptLatencies: number[] = [];
	const encryptedBatch: SeededTiddlerRecord[] = [];
	let textSampleCount = 0;
	let binarySampleCount = 0;

	const encStart = performance.now();
	for (const spec of sampleSpecs) {
		if (spec.binaryBytes) binarySampleCount++;
		else textSampleCount++;
		const t0 = performance.now();
		const rec = await encryptSyntheticTiddler(spec, enckeys, mackey, prng);
		encryptLatencies.push(performance.now() - t0);
		encryptedBatch.push(rec);
	}
	const totalEncryptMs = performance.now() - encStart;

	const decStart = performance.now();
	for (const rec of encryptedBatch) {
		const t0 = performance.now();
		await decryptSyntheticTiddler(rec, enckeys);
		decryptLatencies.push(performance.now() - t0);
	}
	const totalDecryptMs = performance.now() - decStart;

	encryptLatencies.sort((a, b) => a - b);
	decryptLatencies.sort((a, b) => a - b);

	const mean = (arr: number[]) => arr.length === 0 ? 0 : roundMs(arr.reduce((s, v) => s + v, 0) / arr.length);

	return {
		sampleCount: sampleSpecs.length,
		textSampleCount,
		binarySampleCount,
		encryptP50Ms: percentile(encryptLatencies, 50),
		encryptP95Ms: percentile(encryptLatencies, 95),
		encryptMeanMs: mean(encryptLatencies),
		decryptP50Ms: percentile(decryptLatencies, 50),
		decryptP95Ms: percentile(decryptLatencies, 95),
		decryptMeanMs: mean(decryptLatencies),
		totalEncryptMs: roundMs(totalEncryptMs),
		totalDecryptMs: roundMs(totalDecryptMs),
		encryptTiddlersPerSec: totalEncryptMs > 0 ? roundMs((sampleSpecs.length * 1000) / totalEncryptMs) : 0,
		decryptTiddlersPerSec: totalDecryptMs > 0 ? roundMs((sampleSpecs.length * 1000) / totalDecryptMs) : 0,
	};
}

async function runBrowserBenchmark(options: {
	baseUrl: string;
	wikiToken: string;
	passphrase: string;
	repoRoot: string;
}): Promise<BrowserBenchMetrics> {
	const playwrightModulePath = resolve(options.repoRoot, 'e2e/node_modules/playwright-core/index.mjs');
	const playwrightPkgPath = resolve(options.repoRoot, 'e2e/node_modules/@playwright/test/index.mjs');
	let resolvedPlaywrightPath: string | null = null;
	for (const candidate of [playwrightPkgPath, playwrightModulePath]) {
		try {
			await Deno.stat(candidate);
			resolvedPlaywrightPath = candidate;
			break;
		} catch {
			// continue
		}
	}
	if (!resolvedPlaywrightPath) {
		throw new Error(
			'Playwright is not installed under e2e/node_modules. Run "npm --prefix e2e install" and "deno task build:all" to use --browser.',
		);
	}

	const defaultAppPath = resolve(options.repoRoot, 'server/default_app/app.html.br');
	try {
		await Deno.stat(defaultAppPath);
	} catch {
		throw new Error(
			'Default app bundle is missing at server/default_app/app.html.br. Run "deno task build:all" before using --browser.',
		);
	}

	const halftoken = options.wikiToken.slice(0, Math.floor(options.wikiToken.length / 2));
	const wikiUrl = `${options.baseUrl}/${halftoken}/app.html?token=${encodeURIComponent(options.wikiToken)}`;

	const runnerCode = `
import { pathToFileURL } from 'node:url';
const pw = await import(pathToFileURL(process.env.PW_MODULE).href);
const chromium = pw.chromium;
const browser = await chromium.launch({ headless: true });
try {
	const context = await browser.newContext();
	const page = await context.newPage();
	const cdp = await context.newCDPSession(page);
	await cdp.send('Performance.enable');

	const navStart = performance.now();
	await page.goto(process.env.WIKI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
	const passInput = page.locator('#tiddlypwa-password');
	await passInput.waitFor({ state: 'visible', timeout: 60000 });
	await passInput.fill(process.env.WIKI_PASSPHRASE);
	const confirmInput = page.locator('#tiddlypwa-password-confirm');
	if (await confirmInput.isVisible()) {
		await confirmInput.fill(process.env.WIKI_PASSPHRASE);
	}
	const unlockStart = performance.now();
	await page.locator('.tiddlypwa-form button[type="submit"]').click();
	await page.waitForFunction(
		() => Boolean(
			window.$tw?.wiki &&
			window.$tw?.syncadaptor?.isReady?.() &&
			!document.querySelector('.tiddlypwa-modal-wrapper') &&
			document.querySelector('.tc-page-container')
		),
		undefined,
		{ timeout: 120000 }
	);
	const interactiveTime = performance.now();

	await page.waitForFunction(
		() => {
			const tw = window.$tw;
			const adaptor = tw?.syncadaptor;
			if (!tw?.wiki || !adaptor?.isReady?.()) return false;
			if (adaptor.isSyncing || adaptor.syncTimer) return false;
			if (tw.wiki.getTiddlerText('$:/status/TiddlyPWASyncing') === 'yes') return false;
			const state = tw.wiki.getTiddlerText('$:/status/TiddlyPWASyncState') || '';
			return state === 'synced' || state === 'local-only';
		},
		undefined,
		{ timeout: 120000 }
	);
	const syncIdleTime = performance.now();

	const metricsResp = await cdp.send('Performance.getMetrics');
	const metricMap = new Map(metricsResp.metrics.map((m) => [m.name, m.value]));
	const jsHeapUsedBytes = Number(metricMap.get('JSHeapUsedSize') || 0);
	const jsHeapTotalBytes = Number(metricMap.get('JSHeapTotalSize') || 0);
	const tiddlerCountInWiki = await page.evaluate(() => {
		const tw = window.$tw;
		return tw?.wiki ? tw.wiki.filterTiddlers('[!is[system]]').length : 0;
	});

	console.log(JSON.stringify({
		coldBootToInteractiveMs: Math.round((interactiveTime - navStart) * 100) / 100,
		unlockToSyncIdleMs: Math.round((syncIdleTime - unlockStart) * 100) / 100,
		totalColdBootMs: Math.round((syncIdleTime - navStart) * 100) / 100,
		jsHeapUsedBytes,
		jsHeapTotalBytes,
		tiddlerCountInWiki,
	}));
} finally {
	await browser.close();
}
`;

	const cmd = new Deno.Command('node', {
		args: ['--input-type=module', '-e', runnerCode],
		env: {
			...Deno.env.toObject(),
			PW_MODULE: resolvedPlaywrightPath,
			WIKI_URL: wikiUrl,
			WIKI_PASSPHRASE: options.passphrase,
		},
		stdout: 'piped',
		stderr: 'piped',
	});
	const output = await cmd.output();
	if (!output.success) {
		const stderr = utfdec.decode(output.stderr).trim();
		throw new Error(`Browser benchmark failed (exit=${output.code}): ${stderr}`);
	}
	const stdout = utfdec.decode(output.stdout).trim();
	const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop() ?? '{}';
	const parsed = JSON.parse(lastLine) as {
		coldBootToInteractiveMs: number;
		unlockToSyncIdleMs: number;
		totalColdBootMs: number;
		jsHeapUsedBytes: number;
		jsHeapTotalBytes: number;
		tiddlerCountInWiki: number;
	};
	return {
		coldBootToInteractiveMs: parsed.coldBootToInteractiveMs,
		unlockToSyncIdleMs: parsed.unlockToSyncIdleMs,
		totalColdBootMs: parsed.totalColdBootMs,
		jsHeapUsedBytes: parsed.jsHeapUsedBytes,
		jsHeapTotalBytes: parsed.jsHeapTotalBytes,
		jsHeapUsedMiB: bytesToMiB(parsed.jsHeapUsedBytes),
		jsHeapTotalMiB: bytesToMiB(parsed.jsHeapTotalBytes),
		tiddlerCountInWiki: parsed.tiddlerCountInWiki,
	};
}

export async function runScaleBenchmark(options: {
	profile: BenchProfileName;
	seed: number;
	envelope?: EnvelopeVersionOption;
	dbPath?: string;
	browser?: boolean;
	repoRoot?: string;
}): Promise<ScaleBenchmarkReport> {
	const spec = BENCH_PROFILES[options.profile];
	const repoRoot = options.repoRoot ?? Deno.cwd();
	let tempDir: string | null = null;
	let effectiveDbPath = options.dbPath;
	if (!effectiveDbPath) {
		tempDir = await Deno.makeTempDir({ prefix: 'tiddlypwa-bench-scale-' });
		effectiveDbPath = join(tempDir, 'pwa.db');
	} else if (effectiveDbPath !== ':memory:') {
		await Deno.mkdir(dirname(resolve(effectiveDbPath)), { recursive: true });
	}

	const db = new SQLiteDatastore(effectiveDbPath);
	const app = new TiddlyPWASyncApp(db, TEST_ADMIN_SALT, TEST_ADMIN_HASH, '', 'mailto:bench@example.com');
	const serveAbort = new AbortController();
	let server: Deno.HttpServer<Deno.NetAddr> | null = null;

	try {
		const seeded = await seedSyntheticWiki(db, {
			profile: options.profile,
			seed: options.seed,
			envelope: options.envelope ?? 'v2',
			dbPath: effectiveDbPath,
		});

		if (options.browser) {
			await app.loadDefaultApp(join(repoRoot, 'server/default_app'));
		}

		server = Deno.serve(
			{
				hostname: '127.0.0.1',
				port: 0,
				signal: serveAbort.signal,
				onListen: () => {},
			},
			(req, info) => app.handle(req, info),
		);
		const addr = server.addr;
		const baseUrl = `http://127.0.0.1:${addr.port}`;
		const syncUrl = `${baseUrl}/tid.dly`;
		const benchDeviceId = 'dev_bench_scale_01';
		const benchDeviceSecret = 'secret-bench-scale-0001';
		const regResp = await fetch(syncUrl, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'device_register',
				token: seeded.summary.wikiToken,
				authcode: seeded.summary.authcode,
				deviceId: benchDeviceId,
				deviceSecret: benchDeviceSecret,
			}),
		});
		if (!regResp.ok) {
			throw new Error(`Benchmark device_register failed with HTTP ${regResp.status}`);
		}
		await regResp.body?.cancel();
		const devHeaders = {
			'content-type': 'application/json',
			'x-tiddlypwa-device-id': benchDeviceId,
			'x-tiddlypwa-device-secret': benchDeviceSecret,
		};

		let overallPeakRss = Deno.memoryUsage().rss;
		const trackRss = (rss: number) => {
			if (rss > overallPeakRss) overallPeakRss = rss;
		};

		// 1. Initial full pull (streaming)
		const fullStart = performance.now();
		const fullResp = await fetch(syncUrl, {
			method: 'POST',
			headers: devHeaders,
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'sync',
				token: seeded.summary.wikiToken,
				authcode: seeded.summary.authcode,
				browserToken: 'bench-pull-full',
				now: new Date().toISOString(),
				lastSync: new Date(0).toISOString(),
				clientChanges: [],
			}),
		});
		const fullStream = await consumeStreamingSyncResponse(fullResp);
		const fullDurationMs = Math.max(0.01, performance.now() - fullStart);
		trackRss(fullStream.peakRssBytes);

		const initialFullPull: SyncOpMetrics = {
			durationMs: roundMs(fullDurationMs),
			tiddlerCount: fullStream.tiddlerCount,
			bytes: fullStream.bytes,
			tiddlersPerSec: roundMs((fullStream.tiddlerCount * 1000) / fullDurationMs),
			mibPerSec: roundMs((fullStream.bytes / (1024 * 1024)) / (fullDurationMs / 1000)),
			peakRssBytes: fullStream.peakRssBytes,
			peakRssMiB: bytesToMiB(fullStream.peakRssBytes),
		};

		// 2. Incremental pull: insert deterministic delta batch after serverTime, then pull since serverTime
		const deltaPrng = new SeededPrng((options.seed + 1009) >>> 0);
		const deltaBaseMtime = Math.max(
			seeded.summary.maxMtimeMs + 10_000,
			new Date(fullStream.serverTime).getTime() + 1000,
		);
		const deltaRecords: Array<{ rec: SeededTiddlerRecord; mtimeMs: number }> = [];
		for (let i = 0; i < spec.incrementalDeltaCount; i++) {
			const mtimeMs = deltaBaseMtime + i * 100;
			const tSpec = generateTextSpec(deltaPrng, i, mtimeMs, 'Delta');
			const rec = await encryptSyntheticTiddler(tSpec, seeded.enckeys, seeded.mackey, deltaPrng);
			deltaRecords.push({ rec, mtimeMs });
		}
		db.transaction(() => {
			for (const item of deltaRecords) {
				db.upsertTiddler(
					seeded.summary.wikiToken,
					{
						thash: item.rec.thash,
						iv: item.rec.iv,
						ct: item.rec.ct,
						sbiv: item.rec.sbiv,
						sbct: item.rec.sbct,
						mtime: new Date(item.mtimeMs),
						deleted: false,
					},
					item.mtimeMs,
				);
			}
		});

		const incStart = performance.now();
		const incResp = await fetch(syncUrl, {
			method: 'POST',
			headers: devHeaders,
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'sync',
				token: seeded.summary.wikiToken,
				authcode: seeded.summary.authcode,
				browserToken: 'bench-pull-inc',
				now: new Date().toISOString(),
				lastSync: fullStream.serverTime,
				clientChanges: [],
			}),
		});
		const incStream = await consumeStreamingSyncResponse(incResp);
		const incDurationMs = Math.max(0.01, performance.now() - incStart);
		trackRss(incStream.peakRssBytes);

		const incrementalPull: SyncOpMetrics = {
			durationMs: roundMs(incDurationMs),
			tiddlerCount: incStream.tiddlerCount,
			bytes: incStream.bytes,
			tiddlersPerSec: roundMs((incStream.tiddlerCount * 1000) / incDurationMs),
			mibPerSec: roundMs((incStream.bytes / (1024 * 1024)) / (incDurationMs / 1000)),
			peakRssBytes: incStream.peakRssBytes,
			peakRssMiB: bytesToMiB(incStream.peakRssBytes),
		};

		// 3. Batch push: encrypt a deterministic clientChanges payload and POST to /tid.dly
		const pushPrng = new SeededPrng((options.seed + 2027) >>> 0);
		const pushChanges: Array<Record<string, unknown>> = [];
		const pushNow = Date.now();
		for (let i = 0; i < spec.batchPushCount; i++) {
			const mtimeMs = pushNow + i;
			const tSpec = generateTextSpec(pushPrng, i, mtimeMs, 'Push');
			const rec = await encryptSyntheticTiddler(tSpec, seeded.enckeys, seeded.mackey, pushPrng);
			pushChanges.push({
				thash: encodeBase64(rec.thash),
				iv: encodeBase64(rec.iv),
				ct: encodeBase64(rec.ct),
				...(rec.sbiv && rec.sbct ? { sbiv: encodeBase64(rec.sbiv), sbct: encodeBase64(rec.sbct) } : {}),
				mtime: new Date(mtimeMs).toISOString(),
				deleted: false,
				baseMtime: null,
			});
		}

		const pushBody = JSON.stringify({
			tiddlypwa: 1,
			op: 'sync',
			token: seeded.summary.wikiToken,
			authcode: seeded.summary.authcode,
			browserToken: 'bench-push',
			now: new Date().toISOString(),
			lastSync: incStream.serverTime,
			clientChanges: pushChanges,
		});
		const pushRequestBytes = utfenc.encode(pushBody).byteLength;

		const pushStart = performance.now();
		const pushResp = await fetch(syncUrl, {
			method: 'POST',
			headers: devHeaders,
			body: pushBody,
		});
		const pushStream = await consumeStreamingSyncResponse(pushResp);
		const pushDurationMs = Math.max(0.01, performance.now() - pushStart);
		trackRss(pushStream.peakRssBytes);

		const batchPush: SyncOpMetrics = {
			durationMs: roundMs(pushDurationMs),
			tiddlerCount: pushChanges.length,
			bytes: pushRequestBytes,
			tiddlersPerSec: roundMs((pushChanges.length * 1000) / pushDurationMs),
			mibPerSec: roundMs((pushRequestBytes / (1024 * 1024)) / (pushDurationMs / 1000)),
			peakRssBytes: pushStream.peakRssBytes,
			peakRssMiB: bytesToMiB(pushStream.peakRssBytes),
		};

		// 4. Client batch AES-GCM encrypt/decrypt p50 and p95 latency
		const clientCrypto = await measureClientCryptoBatch(
			seeded.sampleSpecs,
			seeded.enckeys,
			seeded.mackey,
			options.seed,
		);
		trackRss(Deno.memoryUsage().rss);

		// 5. Optional Playwright/Chromium browser cold-boot benchmark
		let browserMetrics: BrowserBenchMetrics | null = null;
		if (options.browser) {
			browserMetrics = await runBrowserBenchmark({
				baseUrl,
				wikiToken: seeded.summary.wikiToken,
				passphrase: seeded.summary.passphrase,
				repoRoot,
			});
		}

		return {
			version: 1,
			timestamp: new Date().toISOString(),
			profile: options.profile,
			seed: options.seed,
			envelopeVersion: seeded.summary.envelopeVersion,
			dataset: {
				wikiToken: seeded.summary.wikiToken,
				textTiddlerCount: seeded.summary.textTiddlerCount,
				binaryTiddlerCount: seeded.summary.binaryTiddlerCount,
				totalTiddlerCount: seeded.summary.totalTiddlerCount,
				rawTextBytes: seeded.summary.rawTextBytes,
				rawBinaryBytes: seeded.summary.rawBinaryBytes,
				encryptedDbBytes: seeded.summary.encryptedDbBytes,
				seedDurationMs: seeded.summary.seedDurationMs,
				datasetDigestHex: seeded.summary.datasetDigestHex,
			},
			serverSync: {
				initialFullPull,
				incrementalPull,
				batchPush,
				peakRssBytes: overallPeakRss,
				peakRssMiB: bytesToMiB(overallPeakRss),
			},
			clientCrypto,
			browser: browserMetrics,
		};
	} finally {
		app.shutdown();
		serveAbort.abort();
		if (server) {
			await server.finished.catch(() => {});
		}
		db.checkpointAndClose();
		if (tempDir) {
			await Deno.remove(tempDir, { recursive: true }).catch(() => {});
		}
	}
}

export function formatJsonReport(report: ScaleBenchmarkReport): string {
	return JSON.stringify(report, null, 2);
}

export function formatMarkdownReport(report: ScaleBenchmarkReport): string {
	const d = report.dataset;
	const s = report.serverSync;
	const c = report.clientCrypto;
	const lines: string[] = [
		`# TiddlyPWA Scale Benchmark Report (${report.profile})`,
		'',
		`- Profile: \`${report.profile}\` | Seed: \`${report.seed}\` | Key Envelope: \`v${report.envelopeVersion}\``,
		`- Dataset Digest: \`${d.datasetDigestHex.slice(0, 16)}\` | Seed Time: \`${d.seedDurationMs} ms\``,
		`- Tiddlers: \`${d.totalTiddlerCount}\` (${d.textTiddlerCount} text, ${d.binaryTiddlerCount} binary)`,
		`- Raw Payload: \`${bytesToMiB(d.rawTextBytes)} MiB\` text, \`${
			bytesToMiB(d.rawBinaryBytes)
		} MiB\` binary | Encrypted DB: \`${bytesToMiB(d.encryptedDbBytes)} MiB\``,
		'',
		'## Server Streaming Sync Throughput',
		'',
		'| Operation | Tiddlers | Payload (MiB) | Duration (ms) | Tiddlers/sec | MiB/sec | Peak RSS (MiB) |',
		'| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
		`| Initial Full Pull | ${s.initialFullPull.tiddlerCount} | ${
			bytesToMiB(s.initialFullPull.bytes)
		} | ${s.initialFullPull.durationMs} | ${s.initialFullPull.tiddlersPerSec} | ${s.initialFullPull.mibPerSec} | ${s.initialFullPull.peakRssMiB} |`,
		`| Incremental Pull | ${s.incrementalPull.tiddlerCount} | ${
			bytesToMiB(s.incrementalPull.bytes)
		} | ${s.incrementalPull.durationMs} | ${s.incrementalPull.tiddlersPerSec} | ${s.incrementalPull.mibPerSec} | ${s.incrementalPull.peakRssMiB} |`,
		`| Batch Push | ${s.batchPush.tiddlerCount} | ${
			bytesToMiB(s.batchPush.bytes)
		} | ${s.batchPush.durationMs} | ${s.batchPush.tiddlersPerSec} | ${s.batchPush.mibPerSec} | ${s.batchPush.peakRssMiB} |`,
		'',
		`- Overall Server Peak RSS: \`${s.peakRssMiB} MiB\``,
		'',
		'## Client Batch AES-GCM Crypto Latency',
		'',
		`| Operation | Samples | p50 (ms) | p95 (ms) | Mean (ms) | Total (ms) | Tiddlers/sec |`,
		'| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
		`| Encrypt (${c.textSampleCount} text, ${c.binarySampleCount} binary) | ${c.sampleCount} | ${c.encryptP50Ms} | ${c.encryptP95Ms} | ${c.encryptMeanMs} | ${c.totalEncryptMs} | ${c.encryptTiddlersPerSec} |`,
		`| Decrypt (${c.textSampleCount} text, ${c.binarySampleCount} binary) | ${c.sampleCount} | ${c.decryptP50Ms} | ${c.decryptP95Ms} | ${c.decryptMeanMs} | ${c.totalDecryptMs} | ${c.decryptTiddlersPerSec} |`,
	];

	if (report.browser) {
		const b = report.browser;
		lines.push(
			'',
			'## Browser Cold Boot & Heap (Playwright Chromium)',
			'',
			'| Metric | Value |',
			'| --- | ---: |',
			`| Cold Boot to Interactive | ${b.coldBootToInteractiveMs} ms |`,
			`| Unlock to Sync Idle | ${b.unlockToSyncIdleMs} ms |`,
			`| Total Cold Boot | ${b.totalColdBootMs} ms |`,
			`| JS Heap Used | ${b.jsHeapUsedMiB} MiB |`,
			`| JS Heap Total | ${b.jsHeapTotalMiB} MiB |`,
			`| Non-system Tiddlers Loaded | ${b.tiddlerCountInWiki} |`,
		);
	}

	return lines.join('\n');
}

export function parseCliArgs(rawArgs: string[]): CliOptions {
	const parsed = parseArgs(rawArgs, {
		string: ['profile', 'seed', 'envelope', 'out', 'db'],
		boolean: ['json', 'browser', 'help'],
		alias: { h: 'help', p: 'profile' },
		default: {
			profile: 'ci-fast',
			seed: '42',
			envelope: 'v2',
			json: false,
			browser: false,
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
			profile: 'ci-fast',
			seed: 42,
			envelope: 'v2',
			json: false,
			browser: false,
			help: true,
		};
	}

	const profile = parsed.profile as string;
	if (profile !== 'ci-fast' && profile !== 'text-heavy' && profile !== 'media-heavy') {
		throw new Error(`Invalid --profile "${profile}": expected "ci-fast", "text-heavy", or "media-heavy"`);
	}

	const seedNum = Number(parsed.seed);
	if (!Number.isInteger(seedNum) || seedNum < 0) {
		throw new Error(`Invalid --seed "${parsed.seed}": expected a non-negative integer`);
	}

	const envelope = parsed.envelope as string;
	if (envelope !== 'v1' && envelope !== 'v2') {
		throw new Error(`Invalid --envelope "${envelope}": expected "v1" or "v2"`);
	}

	return {
		profile,
		seed: seedNum,
		envelope,
		json: Boolean(parsed.json),
		out: parsed.out,
		db: parsed.db,
		browser: Boolean(parsed.browser),
		help: false,
	};
}

function usageText(): string {
	return [
		'TiddlyPWA Synthetic Scale Seeder & Benchmark Harness',
		'',
		'Usage:',
		'  deno task bench:scale [options]',
		'',
		'Options:',
		'  -p, --profile <name>   Workload profile: ci-fast (default), text-heavy, media-heavy',
		'  --seed <int>           Deterministic PRNG seed (default: 42)',
		'  --envelope <v2|v1>     Wiki key envelope version (default: v2)',
		'  --json                 Emit structured JSON report only to stdout',
		'  --out <path>           Write structured JSON report to a file',
		'  --db <path>            Persist seeded SQLite DB at <path> instead of a temp file',
		'  --browser              Run Playwright/Chromium cold-boot and JS heap benchmark',
		'  -h, --help             Show this help message',
	].join('\n');
}

if (import.meta.main) {
	try {
		const opts = parseCliArgs(Deno.args);
		if (opts.help) {
			console.log(usageText());
			Deno.exit(0);
		}
		const report = await runScaleBenchmark({
			profile: opts.profile,
			seed: opts.seed,
			envelope: opts.envelope,
			dbPath: opts.db,
			browser: opts.browser,
		});
		const jsonOutput = formatJsonReport(report);
		if (opts.out) {
			const outResolved = resolve(opts.out);
			await Deno.mkdir(dirname(outResolved), { recursive: true });
			await Deno.writeTextFile(outResolved, jsonOutput + '\n');
		}
		if (opts.json) {
			console.log(jsonOutput);
		} else {
			console.log(formatMarkdownReport(report));
			console.log('\n```json\n' + jsonOutput + '\n```');
		}
	} catch (err) {
		console.error(`bench:scale error: ${err instanceof Error ? err.message : String(err)}`);
		Deno.exit(1);
	}
}
