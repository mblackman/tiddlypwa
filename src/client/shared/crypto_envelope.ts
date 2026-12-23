/**
 * TiddlyPWA v2 Key Envelope Cryptography Module (strict TypeScript).
 * Handles AES-GCM-256 DEK wrapping/unwrapping for passphrase, recovery key, and WebAuthn PRF slots,
 * plus shared HKDF-SHA-256 subkey derivation from 32-byte master DEK (`basebits`).
 */

const utfenc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : (null as unknown as TextEncoder);
const utfdec = typeof TextDecoder !== 'undefined' ? new TextDecoder() : (null as unknown as TextDecoder);

export const ENVELOPE_VERSION = 2 as const;
export const DEFAULT_KDF_PARAMS: Readonly<KdfParams> = Object.freeze({
	alg: 'argon2id',
	m: 131072,
	t: 2,
	p: 1,
});
const DEK_BYTES = 32;
const SALT_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const WRAPPED_DEK_BYTES = DEK_BYTES + GCM_TAG_BYTES;
const RECOVERY_KEY_BYTES = 32;
const RECOVERY_KEY_CHARS = 52;
const RECOVERY_HKDF_INFO = 'tiddlypwa:recovery-kek:v2';
export const MAX_PRF_SLOTS = 8;
const PRF_SLOT_ID_BYTES = 16;
const MAX_CRED_ID_BYTES = 1024;
const MAX_LABEL_CT_BYTES = 256;
const MAX_LABEL_PLAINTEXT_BYTES = MAX_LABEL_CT_BYTES - GCM_TAG_BYTES;
const MAX_PRF_TRANSPORTS = 8;
export const PRF_HKDF_INFO = 'tiddlypwa:prf-kek:v2';
const PRF_LABEL_HKDF_INFO = 'tiddlypwa:prf-label:v2';
export const LEGACY_PRF_HKDF_INFO = 'tiddlypwa.biometric.kek';
const SLOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TRANSPORT_RE = /^[a-z0-9-]{1,32}$/i;

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CROCKFORD_DECODE: Record<string, number> = Object.create(null);
for (let i = 0; i < CROCKFORD_ALPHABET.length; i++) {
	CROCKFORD_DECODE[CROCKFORD_ALPHABET[i]] = i;
}

export type BinaryInput = Uint8Array | ArrayBuffer | ArrayBufferView;

export interface KdfParams {
	alg: 'argon2id';
	m: number;
	t: number;
	p: number;
}

export interface KeySlot {
	salt: string;
	iv: string;
	wrappedDek: string;
}

export interface PrfKeySlot {
	slotId: string;
	credId: string;
	prfSalt: string;
	iv: string;
	wrappedDek: string;
	transports?: string[];
	synced?: boolean;
	labelIv?: string;
	labelCt?: string;
	createdAt: number;
}

export interface KeyEnvelopeV2 {
	version: 2;
	kdf: KdfParams;
	passphraseSlot: KeySlot;
	recoverySlot: KeySlot | null;
	prfSlots?: PrfKeySlot[];
}

export interface ValidationResult {
	valid: boolean;
	error?: string;
}

function toUint8(data: unknown): Uint8Array<ArrayBuffer> | null {
	if (data instanceof Uint8Array) {
		if (data.buffer instanceof ArrayBuffer) return data as Uint8Array<ArrayBuffer>;
		const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
		copy.set(data);
		return copy;
	}
	if (ArrayBuffer.isView(data)) {
		const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
		copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
		return copy;
	}
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	return null;
}

function b64enc(data: BinaryInput): string {
	const bytes = toUint8(data);
	if (!bytes) throw new TypeError('Expected ArrayBuffer or ArrayBufferView');
	const nativeBytes = bytes as Uint8Array & { toBase64?: () => string };
	if (typeof nativeBytes.toBase64 === 'function') {
		return nativeBytes.toBase64();
	}
	let bin = '';
	for (let i = 0; i < bytes.length; i++) {
		bin += String.fromCharCode(bytes[i]);
	}
	return btoa(bin);
}

function b64dec(base64: string): Uint8Array<ArrayBuffer> {
	if (typeof base64 !== 'string' || base64.length === 0) {
		throw new TypeError('Expected non-empty base64 string');
	}
	const u8Ctor = Uint8Array as typeof Uint8Array & { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> };
	if (typeof u8Ctor.fromBase64 === 'function') {
		return u8Ctor.fromBase64(base64);
	}
	const bin = atob(base64);
	const out = new Uint8Array(new ArrayBuffer(bin.length));
	for (let i = 0; i < bin.length; i++) {
		out[i] = bin.charCodeAt(i);
	}
	return out;
}

function b64urlEnc(data: BinaryInput): string {
	return b64enc(data).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function requireBytes(input: unknown, expectedLen: number, label: string): Uint8Array<ArrayBuffer> {
	const u8 = toUint8(input);
	if (!u8 || u8.byteLength !== expectedLen) {
		throw new Error(`${label} must be exactly ${expectedLen} bytes`);
	}
	return u8;
}

function normalizeSalt(saltInput: BinaryInput | string): { bytes: Uint8Array<ArrayBuffer>; b64: string } {
	if (typeof saltInput === 'string') {
		const bytes = b64dec(saltInput);
		if (bytes.byteLength !== SALT_BYTES) {
			throw new Error(`salt must decode to ${SALT_BYTES} bytes`);
		}
		return { bytes, b64: b64enc(bytes) };
	}
	const bytes = requireBytes(saltInput, SALT_BYTES, 'salt');
	return { bytes, b64: b64enc(bytes) };
}

function normalizeCredId(credIdInput: BinaryInput | string): { bytes: Uint8Array<ArrayBuffer>; b64: string } {
	let bytes: Uint8Array<ArrayBuffer> | null;
	if (typeof credIdInput === 'string') {
		bytes = b64dec(credIdInput);
	} else {
		bytes = toUint8(credIdInput);
		if (!bytes) throw new TypeError('credId must be binary or base64 string');
	}
	if (bytes.byteLength < 1 || bytes.byteLength > MAX_CRED_ID_BYTES) {
		throw new Error(`credId must be between 1 and ${MAX_CRED_ID_BYTES} bytes`);
	}
	return { bytes, b64: b64enc(bytes) };
}

function normalizePrfTransports(transports: unknown): string[] | undefined {
	if (transports === undefined) return undefined;
	if (!Array.isArray(transports) || transports.length > MAX_PRF_TRANSPORTS) {
		throw new Error(`transports must be an array of at most ${MAX_PRF_TRANSPORTS} items`);
	}
	const out: string[] = [];
	for (const item of transports) {
		if (typeof item !== 'string' || !TRANSPORT_RE.test(item)) {
			throw new Error('transports contains invalid transport identifier');
		}
		out.push(item);
	}
	return out;
}

function clonePrfSlots(prfSlots: PrfKeySlot[]): PrfKeySlot[] {
	return prfSlots.map((slot) => ({
		...slot,
		...(Array.isArray(slot.transports) ? { transports: [...slot.transports] } : {}),
	}));
}

function buildSlotAad(slotKind: 'passphrase' | 'recovery', saltB64: string): Uint8Array<ArrayBuffer> {
	return utfenc.encode(`tiddlypwa:key-envelope:v2:${slotKind}:${saltB64}`);
}

export function buildPrfSlotAad(credIdB64: string, prfSaltB64: string, rpId: string): Uint8Array<ArrayBuffer> {
	if (typeof credIdB64 !== 'string' || credIdB64.length === 0) {
		throw new Error('credIdB64 must be a non-empty string');
	}
	if (typeof prfSaltB64 !== 'string' || prfSaltB64.length === 0) {
		throw new Error('prfSaltB64 must be a non-empty string');
	}
	if (typeof rpId !== 'string' || rpId.length === 0) {
		throw new Error('rpId must be a non-empty string');
	}
	return utfenc.encode(`tiddlypwa:key-envelope:v2:prf:${rpId}:${credIdB64}:${prfSaltB64}`);
}

function buildPrfLabelAad(slotId: string): Uint8Array<ArrayBuffer> {
	if (typeof slotId !== 'string' || !SLOT_ID_RE.test(slotId)) {
		throw new Error('slotId must be a valid base64url identifier');
	}
	return utfenc.encode(`tiddlypwa:key-envelope:v2:prf-label:${slotId}`);
}

function normalizeKdfParams(kdfParams?: Partial<KdfParams>): KdfParams {
	const merged: KdfParams = {
		alg: kdfParams?.alg ?? DEFAULT_KDF_PARAMS.alg,
		m: kdfParams?.m ?? DEFAULT_KDF_PARAMS.m,
		t: kdfParams?.t ?? DEFAULT_KDF_PARAMS.t,
		p: kdfParams?.p ?? DEFAULT_KDF_PARAMS.p,
	};
	if (merged.alg !== 'argon2id') {
		throw new Error('Unsupported KDF algorithm');
	}
	if (
		!Number.isInteger(merged.m) || merged.m < 8192 || merged.m > 2097152 || merged.m % 1024 !== 0 ||
		!Number.isInteger(merged.t) || merged.t < 1 || merged.t > 64 ||
		!Number.isInteger(merged.p) || merged.p < 1 || merged.p > 16
	) {
		throw new Error('Invalid Argon2id KDF parameters');
	}
	return merged;
}

function validateSlot(slot: unknown, name: string): ValidationResult {
	if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
		return { valid: false, error: `${name} must be an object` };
	}
	const s = slot as Record<string, unknown>;
	if (typeof s.salt !== 'string' || typeof s.iv !== 'string' || typeof s.wrappedDek !== 'string') {
		return { valid: false, error: `${name} must have string salt, iv, and wrappedDek` };
	}
	try {
		const saltBytes = b64dec(s.salt);
		if (saltBytes.byteLength !== SALT_BYTES) {
			return { valid: false, error: `${name}.salt must decode to ${SALT_BYTES} bytes` };
		}
		const ivBytes = b64dec(s.iv);
		if (ivBytes.byteLength !== IV_BYTES) {
			return { valid: false, error: `${name}.iv must decode to ${IV_BYTES} bytes` };
		}
		const wrappedBytes = b64dec(s.wrappedDek);
		if (wrappedBytes.byteLength !== WRAPPED_DEK_BYTES) {
			return { valid: false, error: `${name}.wrappedDek must decode to ${WRAPPED_DEK_BYTES} bytes` };
		}
	} catch (_e) {
		return { valid: false, error: `${name} contains invalid base64` };
	}
	return { valid: true };
}

export function validatePrfSlot(slot: unknown, name: string): ValidationResult {
	if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
		return { valid: false, error: `${name} must be an object` };
	}
	const s = slot as Record<string, unknown>;
	if (s.label !== undefined) {
		return { valid: false, error: `${name} must not contain plaintext label` };
	}
	if (typeof s.slotId !== 'string' || !SLOT_ID_RE.test(s.slotId)) {
		return { valid: false, error: `${name}.slotId must be a valid base64url identifier` };
	}
	if (
		typeof s.credId !== 'string' ||
		typeof s.prfSalt !== 'string' ||
		typeof s.iv !== 'string' ||
		typeof s.wrappedDek !== 'string'
	) {
		return { valid: false, error: `${name} must have string credId, prfSalt, iv, and wrappedDek` };
	}
	if (typeof s.createdAt !== 'number' || !Number.isSafeInteger(s.createdAt) || s.createdAt < 0) {
		return { valid: false, error: `${name}.createdAt must be a non-negative integer` };
	}
	if (s.synced !== undefined && typeof s.synced !== 'boolean') {
		return { valid: false, error: `${name}.synced must be a boolean` };
	}
	if (s.transports !== undefined) {
		if (!Array.isArray(s.transports) || s.transports.length > MAX_PRF_TRANSPORTS) {
			return { valid: false, error: `${name}.transports must be an array of at most ${MAX_PRF_TRANSPORTS} items` };
		}
		for (const t of s.transports) {
			if (typeof t !== 'string' || !TRANSPORT_RE.test(t)) {
				return { valid: false, error: `${name}.transports contains invalid transport identifier` };
			}
		}
	}
	const hasLabelIv = s.labelIv !== undefined && s.labelIv !== null;
	const hasLabelCt = s.labelCt !== undefined && s.labelCt !== null;
	if (hasLabelIv !== hasLabelCt) {
		return { valid: false, error: `${name}.labelIv and labelCt must both be present or omitted` };
	}
	try {
		const credBytes = b64dec(s.credId);
		if (credBytes.byteLength < 1 || credBytes.byteLength > MAX_CRED_ID_BYTES) {
			return { valid: false, error: `${name}.credId must decode to 1-${MAX_CRED_ID_BYTES} bytes` };
		}
		const saltBytes = b64dec(s.prfSalt);
		if (saltBytes.byteLength !== SALT_BYTES) {
			return { valid: false, error: `${name}.prfSalt must decode to ${SALT_BYTES} bytes` };
		}
		const ivBytes = b64dec(s.iv);
		if (ivBytes.byteLength !== IV_BYTES) {
			return { valid: false, error: `${name}.iv must decode to ${IV_BYTES} bytes` };
		}
		const wrappedBytes = b64dec(s.wrappedDek);
		if (wrappedBytes.byteLength !== WRAPPED_DEK_BYTES) {
			return { valid: false, error: `${name}.wrappedDek must decode to ${WRAPPED_DEK_BYTES} bytes` };
		}
		if (hasLabelIv && hasLabelCt) {
			if (typeof s.labelIv !== 'string' || typeof s.labelCt !== 'string') {
				return { valid: false, error: `${name}.labelIv and labelCt must be base64 strings` };
			}
			const labelIvBytes = b64dec(s.labelIv);
			if (labelIvBytes.byteLength !== IV_BYTES) {
				return { valid: false, error: `${name}.labelIv must decode to ${IV_BYTES} bytes` };
			}
			const labelCtBytes = b64dec(s.labelCt);
			if (labelCtBytes.byteLength < GCM_TAG_BYTES || labelCtBytes.byteLength > MAX_LABEL_CT_BYTES) {
				return {
					valid: false,
					error: `${name}.labelCt must decode to ${GCM_TAG_BYTES}-${MAX_LABEL_CT_BYTES} bytes`,
				};
			}
		}
	} catch (_e) {
		return { valid: false, error: `${name} contains invalid base64` };
	}
	return { valid: true };
}

export function validateEnvelopeStructure(envelope: unknown): ValidationResult {
	if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
		return { valid: false, error: 'Envelope must be a non-null object' };
	}
	const env = envelope as Record<string, unknown>;
	if (env.version !== ENVELOPE_VERSION) {
		return { valid: false, error: `Unsupported envelope version: ${String(env.version)}` };
	}
	if (!env.kdf || typeof env.kdf !== 'object' || Array.isArray(env.kdf)) {
		return { valid: false, error: 'Envelope kdf must be an object' };
	}
	const kdf = env.kdf as Record<string, unknown>;
	if (kdf.alg !== 'argon2id') {
		return { valid: false, error: 'Envelope kdf.alg must be argon2id' };
	}
	if (
		typeof kdf.m !== 'number' || !Number.isInteger(kdf.m) || kdf.m < 8192 || kdf.m > 2097152 || kdf.m % 1024 !== 0 ||
		typeof kdf.t !== 'number' || !Number.isInteger(kdf.t) || kdf.t < 1 || kdf.t > 64 ||
		typeof kdf.p !== 'number' || !Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > 16
	) {
		return { valid: false, error: 'Envelope kdf parameters out of range' };
	}
	const passCheck = validateSlot(env.passphraseSlot, 'passphraseSlot');
	if (!passCheck.valid) return passCheck;
	if (env.recoverySlot !== null && env.recoverySlot !== undefined) {
		const recCheck = validateSlot(env.recoverySlot, 'recoverySlot');
		if (!recCheck.valid) return recCheck;
	}
	if (env.prfSlots !== undefined) {
		if (!Array.isArray(env.prfSlots)) {
			return { valid: false, error: 'Envelope prfSlots must be an array' };
		}
		if (env.prfSlots.length > MAX_PRF_SLOTS) {
			return { valid: false, error: `Envelope prfSlots exceeds maximum of ${MAX_PRF_SLOTS}` };
		}
		const seenIds = new Set<string>();
		for (let i = 0; i < env.prfSlots.length; i++) {
			const prfCheck = validatePrfSlot(env.prfSlots[i], `prfSlots[${i}]`);
			if (!prfCheck.valid) return prfCheck;
			const sid = (env.prfSlots[i] as PrfKeySlot).slotId;
			if (seenIds.has(sid)) {
				return { valid: false, error: `Duplicate prfSlot slotId: ${sid}` };
			}
			seenIds.add(sid);
		}
	}
	return { valid: true };
}

async function deriveRecoveryKek(
	recoveryKeyBytes: Uint8Array<ArrayBuffer>,
	saltBytes: Uint8Array<ArrayBuffer>,
	usages: KeyUsage[],
): Promise<CryptoKey> {
	const ikm = await crypto.subtle.importKey('raw', recoveryKeyBytes, 'HKDF', false, ['deriveKey']);
	return await crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: saltBytes,
			info: utfenc.encode(RECOVERY_HKDF_INFO),
		},
		ikm,
		{ name: 'AES-GCM', length: 256 },
		false,
		usages,
	);
}

async function wrapDekForPassphraseSlot(
	dekBytes: Uint8Array<ArrayBuffer>,
	kekBytes: Uint8Array<ArrayBuffer>,
	saltB64: string,
): Promise<KeySlot> {
	const kekKey = await crypto.subtle.importKey('raw', kekBytes, { name: 'AES-GCM' }, false, ['encrypt']);
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const aad = buildSlotAad('passphrase', saltB64);
	const wrappedBuf = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		kekKey,
		dekBytes,
	);
	return {
		salt: saltB64,
		iv: b64enc(iv),
		wrappedDek: b64enc(wrappedBuf),
	};
}

export async function createV2Envelope(params: {
	dek: BinaryInput;
	kekBytes: BinaryInput;
	passphraseSalt: BinaryInput | string;
	kdfParams?: Partial<KdfParams>;
}): Promise<KeyEnvelopeV2> {
	const dekBytes = requireBytes(params.dek, DEK_BYTES, 'dek');
	const kekU8 = requireBytes(params.kekBytes, DEK_BYTES, 'kekBytes');
	const { b64: saltB64 } = normalizeSalt(params.passphraseSalt);
	const kdf = normalizeKdfParams(params.kdfParams);
	const passphraseSlot = await wrapDekForPassphraseSlot(dekBytes, kekU8, saltB64);
	return {
		version: ENVELOPE_VERSION,
		kdf,
		passphraseSlot,
		recoverySlot: null,
	};
}

export async function unwrapDekWithKek(params: {
	envelope: KeyEnvelopeV2;
	kekBytes: BinaryInput;
}): Promise<Uint8Array<ArrayBuffer>> {
	const check = validateEnvelopeStructure(params.envelope);
	if (!check.valid) {
		throw new Error(`Invalid key envelope: ${check.error}`);
	}
	const kekU8 = requireBytes(params.kekBytes, DEK_BYTES, 'kekBytes');
	const slot = params.envelope.passphraseSlot;
	const iv = b64dec(slot.iv);
	const wrapped = b64dec(slot.wrappedDek);
	const aad = buildSlotAad('passphrase', slot.salt);
	const kekKey = await crypto.subtle.importKey('raw', kekU8, { name: 'AES-GCM' }, false, ['decrypt']);
	const dekBuf = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		kekKey,
		wrapped,
	);
	const dek = new Uint8Array(dekBuf);
	if (dek.byteLength !== DEK_BYTES) {
		throw new Error('Unwrapped DEK has unexpected length');
	}
	return dek;
}

export async function rotatePassphraseSlot(params: {
	envelope: KeyEnvelopeV2;
	dek: BinaryInput;
	newKekBytes: BinaryInput;
	newPassphraseSalt: BinaryInput | string;
	kdfParams?: Partial<KdfParams>;
}): Promise<KeyEnvelopeV2> {
	const check = validateEnvelopeStructure(params.envelope);
	if (!check.valid) {
		throw new Error(`Invalid key envelope: ${check.error}`);
	}
	const dekBytes = requireBytes(params.dek, DEK_BYTES, 'dek');
	const kekU8 = requireBytes(params.newKekBytes, DEK_BYTES, 'newKekBytes');
	const { b64: saltB64 } = normalizeSalt(params.newPassphraseSalt);
	const kdf = normalizeKdfParams(params.kdfParams || params.envelope.kdf);
	const passphraseSlot = await wrapDekForPassphraseSlot(dekBytes, kekU8, saltB64);
	return {
		version: ENVELOPE_VERSION,
		kdf,
		passphraseSlot,
		recoverySlot: params.envelope.recoverySlot ? { ...params.envelope.recoverySlot } : null,
		...(Array.isArray(params.envelope.prfSlots) ? { prfSlots: clonePrfSlots(params.envelope.prfSlots) } : {}),
	};
}

export function formatRecoveryKey(bytes: BinaryInput): string {
	const u8 = requireBytes(bytes, RECOVERY_KEY_BYTES, 'recoveryKeyBytes');
	let bits = 0;
	let value = 0;
	let encoded = '';
	for (let i = 0; i < u8.length; i++) {
		value = (value << 8) | u8[i];
		bits += 8;
		while (bits >= 5) {
			encoded += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) {
		encoded += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31];
	}
	const groups: string[] = [];
	for (let i = 0; i < encoded.length; i += 4) {
		groups.push(encoded.slice(i, i + 4));
	}
	return groups.join('-');
}

export function parseRecoveryKey(str: string): Uint8Array<ArrayBuffer> {
	if (typeof str !== 'string') {
		throw new Error('Recovery key must be a string');
	}
	const cleaned = str
		.replace(/[\s-]+/g, '')
		.toUpperCase()
		.replace(/[IL]/g, '1')
		.replace(/O/g, '0');
	if (cleaned.length !== RECOVERY_KEY_CHARS) {
		throw new Error(`Invalid recovery key length: expected ${RECOVERY_KEY_CHARS} characters`);
	}
	let bits = 0;
	let value = 0;
	const out = new Uint8Array(new ArrayBuffer(RECOVERY_KEY_BYTES));
	let idx = 0;
	for (let i = 0; i < cleaned.length; i++) {
		const v = CROCKFORD_DECODE[cleaned[i]];
		if (v === undefined) {
			throw new Error(`Invalid recovery key character at position ${i}`);
		}
		value = (value << 5) | v;
		bits += 5;
		if (bits >= 8) {
			out[idx++] = (value >>> (bits - 8)) & 0xff;
			bits -= 8;
		}
	}
	if (idx !== RECOVERY_KEY_BYTES || (bits > 0 && (value & ((1 << bits) - 1)) !== 0)) {
		throw new Error('Invalid recovery key encoding');
	}
	return out;
}

export function generateRecoveryKey(): { bytes: Uint8Array<ArrayBuffer>; formatted: string } {
	const bytes = crypto.getRandomValues(new Uint8Array(RECOVERY_KEY_BYTES));
	return {
		bytes,
		formatted: formatRecoveryKey(bytes),
	};
}

export async function addRecoverySlot(params: {
	envelope: KeyEnvelopeV2;
	dek: BinaryInput;
	recoveryKeyBytes: BinaryInput | string;
}): Promise<KeyEnvelopeV2> {
	const check = validateEnvelopeStructure(params.envelope);
	if (!check.valid) {
		throw new Error(`Invalid key envelope: ${check.error}`);
	}
	const dekBytes = requireBytes(params.dek, DEK_BYTES, 'dek');
	const recBytes = typeof params.recoveryKeyBytes === 'string'
		? parseRecoveryKey(params.recoveryKeyBytes)
		: requireBytes(params.recoveryKeyBytes, RECOVERY_KEY_BYTES, 'recoveryKeyBytes');
	const saltBytes = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
	const saltB64 = b64enc(saltBytes);
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const aad = buildSlotAad('recovery', saltB64);
	const recKek = await deriveRecoveryKek(recBytes, saltBytes, ['encrypt']);
	const wrappedBuf = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		recKek,
		dekBytes,
	);
	return {
		version: ENVELOPE_VERSION,
		kdf: { ...params.envelope.kdf },
		passphraseSlot: { ...params.envelope.passphraseSlot },
		recoverySlot: {
			salt: saltB64,
			iv: b64enc(iv),
			wrappedDek: b64enc(wrappedBuf),
		},
		...(Array.isArray(params.envelope.prfSlots) ? { prfSlots: clonePrfSlots(params.envelope.prfSlots) } : {}),
	};
}

export async function unwrapDekWithRecoveryKey(params: {
	envelope: KeyEnvelopeV2;
	recoveryKey: BinaryInput | string;
}): Promise<Uint8Array<ArrayBuffer>> {
	const check = validateEnvelopeStructure(params.envelope);
	if (!check.valid) {
		throw new Error(`Invalid key envelope: ${check.error}`);
	}
	if (!params.envelope.recoverySlot) {
		throw new Error('Envelope does not have a recovery slot configured');
	}
	const recBytes = typeof params.recoveryKey === 'string'
		? parseRecoveryKey(params.recoveryKey)
		: requireBytes(params.recoveryKey, RECOVERY_KEY_BYTES, 'recoveryKey');
	const slot = params.envelope.recoverySlot;
	const saltBytes = b64dec(slot.salt);
	const iv = b64dec(slot.iv);
	const wrapped = b64dec(slot.wrappedDek);
	const aad = buildSlotAad('recovery', slot.salt);
	const recKek = await deriveRecoveryKek(recBytes, saltBytes, ['decrypt']);
	const dekBuf = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		recKek,
		wrapped,
	);
	const dek = new Uint8Array(dekBuf);
	if (dek.byteLength !== DEK_BYTES) {
		throw new Error('Unwrapped DEK has unexpected length');
	}
	return dek;
}

export async function derivePrfKek(
	prfOutput: BinaryInput,
	prfSalt: BinaryInput | string,
	usages?: KeyUsage[],
): Promise<CryptoKey> {
	const prfBytes = requireBytes(prfOutput, DEK_BYTES, 'prfOutput');
	const { bytes: saltBytes } = normalizeSalt(prfSalt);
	const keyUsages: KeyUsage[] = Array.isArray(usages) && usages.length > 0 ? usages : ['encrypt', 'decrypt'];
	const ikm = await crypto.subtle.importKey('raw', prfBytes, 'HKDF', false, ['deriveKey']);
	return await crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: saltBytes,
			info: utfenc.encode(PRF_HKDF_INFO),
		},
		ikm,
		{ name: 'AES-GCM', length: 256 },
		false,
		keyUsages,
	);
}

async function derivePrfLabelKey(dekBytes: Uint8Array<ArrayBuffer>, usages: KeyUsage[]): Promise<CryptoKey> {
	const ikm = await crypto.subtle.importKey('raw', dekBytes, 'HKDF', false, ['deriveKey']);
	return await crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: utfenc.encode(PRF_LABEL_HKDF_INFO),
			info: utfenc.encode(PRF_LABEL_HKDF_INFO),
		},
		ikm,
		{ name: 'AES-GCM', length: 256 },
		false,
		usages,
	);
}

export async function encryptPrfSlotLabel(params: {
	dek: BinaryInput;
	slotId: string;
	label: string;
}): Promise<{ labelIv: string; labelCt: string }> {
	const dekBytes = requireBytes(params.dek, DEK_BYTES, 'dek');
	if (typeof params.label !== 'string') {
		throw new TypeError('label must be a string');
	}
	const plaintext = utfenc.encode(params.label);
	if (plaintext.byteLength > MAX_LABEL_PLAINTEXT_BYTES) {
		throw new Error(`PRF slot label exceeds maximum of ${MAX_LABEL_PLAINTEXT_BYTES} UTF-8 bytes`);
	}
	const aad = buildPrfLabelAad(params.slotId);
	const labelKey = await derivePrfLabelKey(dekBytes, ['encrypt']);
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const ctBuf = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		labelKey,
		plaintext,
	);
	return {
		labelIv: b64enc(iv),
		labelCt: b64enc(ctBuf),
	};
}

export async function decryptPrfSlotLabel(params: {
	dek: BinaryInput;
	slot: PrfKeySlot;
}): Promise<string> {
	const dekBytes = requireBytes(params.dek, DEK_BYTES, 'dek');
	if (!params.slot || typeof params.slot !== 'object' || !params.slot.labelIv || !params.slot.labelCt) {
		return '';
	}
	const aad = buildPrfLabelAad(params.slot.slotId);
	const labelKey = await derivePrfLabelKey(dekBytes, ['decrypt']);
	const iv = b64dec(params.slot.labelIv);
	const ct = b64dec(params.slot.labelCt);
	const ptBuf = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		labelKey,
		ct,
	);
	return utfdec.decode(ptBuf);
}

export async function createPrfSlot(params: {
	dek: BinaryInput;
	credId: BinaryInput | string;
	prfSalt: BinaryInput | string;
	prfOutput: BinaryInput;
	rpId: string;
	label?: string;
	transports?: string[];
	synced?: boolean;
	slotId?: string;
	createdAt?: number;
}): Promise<PrfKeySlot> {
	const dekBytes = requireBytes(params.dek, DEK_BYTES, 'dek');
	const { b64: credIdB64 } = normalizeCredId(params.credId);
	const { bytes: saltBytes, b64: saltB64 } = normalizeSalt(params.prfSalt);
	const prfBytes = requireBytes(params.prfOutput, DEK_BYTES, 'prfOutput');
	if (typeof params.rpId !== 'string' || params.rpId.length === 0) {
		throw new Error('rpId must be a non-empty string');
	}
	const resolvedSlotId = params.slotId !== undefined
		? params.slotId
		: b64urlEnc(crypto.getRandomValues(new Uint8Array(PRF_SLOT_ID_BYTES)));
	if (typeof resolvedSlotId !== 'string' || !SLOT_ID_RE.test(resolvedSlotId)) {
		throw new Error('slotId must be a valid base64url identifier');
	}
	const ts = params.createdAt !== undefined ? params.createdAt : Date.now();
	if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0) {
		throw new Error('createdAt must be a non-negative integer');
	}
	const normTransports = normalizePrfTransports(params.transports);
	const prfKek = await derivePrfKek(prfBytes, saltBytes, ['encrypt']);
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const aad = buildPrfSlotAad(credIdB64, saltB64, params.rpId);
	const wrappedBuf = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		prfKek,
		dekBytes,
	);
	const slot: PrfKeySlot = {
		slotId: resolvedSlotId,
		credId: credIdB64,
		prfSalt: saltB64,
		iv: b64enc(iv),
		wrappedDek: b64enc(wrappedBuf),
		...(normTransports !== undefined ? { transports: normTransports } : {}),
		synced: Boolean(params.synced),
		createdAt: ts,
	};
	if (typeof params.label === 'string' && params.label.length > 0) {
		const encLabel = await encryptPrfSlotLabel({ dek: dekBytes, slotId: resolvedSlotId, label: params.label });
		slot.labelIv = encLabel.labelIv;
		slot.labelCt = encLabel.labelCt;
	}
	return slot;
}

export async function addPrfSlot(params: {
	envelope: KeyEnvelopeV2;
	dek: BinaryInput;
	credId: BinaryInput | string;
	prfSalt: BinaryInput | string;
	prfOutput: BinaryInput;
	rpId: string;
	label?: string;
	transports?: string[];
	synced?: boolean;
	slotId?: string;
	createdAt?: number;
}): Promise<KeyEnvelopeV2> {
	const check = validateEnvelopeStructure(params.envelope);
	if (!check.valid) {
		throw new Error(`Invalid key envelope: ${check.error}`);
	}
	const existing = Array.isArray(params.envelope.prfSlots) ? clonePrfSlots(params.envelope.prfSlots) : [];
	if (existing.length >= MAX_PRF_SLOTS) {
		throw new Error(`Maximum number of PRF slots (${MAX_PRF_SLOTS}) reached`);
	}
	const newSlot = await createPrfSlot({
		dek: params.dek,
		credId: params.credId,
		prfSalt: params.prfSalt,
		prfOutput: params.prfOutput,
		rpId: params.rpId,
		label: params.label,
		transports: params.transports,
		synced: params.synced,
		slotId: params.slotId,
		createdAt: params.createdAt,
	});
	if (existing.some((s) => s.slotId === newSlot.slotId)) {
		throw new Error(`Duplicate PRF slotId: ${newSlot.slotId}`);
	}
	return {
		version: ENVELOPE_VERSION,
		kdf: { ...params.envelope.kdf },
		passphraseSlot: { ...params.envelope.passphraseSlot },
		recoverySlot: params.envelope.recoverySlot ? { ...params.envelope.recoverySlot } : null,
		prfSlots: [...existing, newSlot],
	};
}

export function removePrfSlot(params: { envelope: KeyEnvelopeV2; slotId: string }): KeyEnvelopeV2 {
	const check = validateEnvelopeStructure(params.envelope);
	if (!check.valid) {
		throw new Error(`Invalid key envelope: ${check.error}`);
	}
	if (typeof params.slotId !== 'string' || params.slotId.length === 0) {
		throw new Error('slotId must be a non-empty string');
	}
	const updated: KeyEnvelopeV2 = {
		version: ENVELOPE_VERSION,
		kdf: { ...params.envelope.kdf },
		passphraseSlot: { ...params.envelope.passphraseSlot },
		recoverySlot: params.envelope.recoverySlot ? { ...params.envelope.recoverySlot } : null,
	};
	if (Array.isArray(params.envelope.prfSlots)) {
		updated.prfSlots = clonePrfSlots(params.envelope.prfSlots.filter((s) => s.slotId !== params.slotId));
	}
	return updated;
}

export async function unwrapDekWithPrfSlot(params: {
	envelope?: KeyEnvelopeV2;
	slot?: PrfKeySlot;
	slotId?: string;
	prfOutput: BinaryInput;
	rpId: string;
}): Promise<Uint8Array<ArrayBuffer>> {
	let targetSlot = params.slot;
	if (targetSlot !== undefined) {
		const slotCheck = validatePrfSlot(targetSlot, 'prfSlot');
		if (!slotCheck.valid) {
			throw new Error(`Invalid PRF slot: ${slotCheck.error}`);
		}
	} else {
		const check = validateEnvelopeStructure(params.envelope);
		if (!check.valid) {
			throw new Error(`Invalid key envelope: ${check.error}`);
		}
		if (typeof params.slotId !== 'string' || params.slotId.length === 0) {
			throw new Error('slotId must be a non-empty string');
		}
		const slots = Array.isArray(params.envelope?.prfSlots) ? params.envelope.prfSlots : [];
		targetSlot = slots.find((s) => s.slotId === params.slotId);
		if (!targetSlot) {
			throw new Error(`PRF slot not found: ${params.slotId}`);
		}
	}
	if (typeof params.rpId !== 'string' || params.rpId.length === 0) {
		throw new Error('rpId must be a non-empty string');
	}
	const prfBytes = requireBytes(params.prfOutput, DEK_BYTES, 'prfOutput');
	const saltBytes = b64dec(targetSlot.prfSalt);
	const iv = b64dec(targetSlot.iv);
	const wrapped = b64dec(targetSlot.wrappedDek);
	const aad = buildPrfSlotAad(targetSlot.credId, targetSlot.prfSalt, params.rpId);
	const prfKek = await derivePrfKek(prfBytes, saltBytes, ['decrypt']);
	const dekBuf = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		prfKek,
		wrapped,
	);
	const dek = new Uint8Array(dekBuf);
	if (dek.byteLength !== DEK_BYTES) {
		throw new Error('Unwrapped DEK has unexpected length');
	}
	return dek;
}

export async function unwrapLegacyBiometricPrf(params: {
	prfOutput: BinaryInput;
	prfSalt: BinaryInput | string;
	iv: BinaryInput | string;
	ciphertext: BinaryInput | string;
}): Promise<Uint8Array<ArrayBuffer>> {
	const prfBytes = requireBytes(params.prfOutput, DEK_BYTES, 'prfOutput');
	const { bytes: saltBytes } = normalizeSalt(params.prfSalt);
	const ivBytes = typeof params.iv === 'string' ? b64dec(params.iv) : requireBytes(params.iv, IV_BYTES, 'iv');
	if (ivBytes.byteLength !== IV_BYTES) {
		throw new Error(`iv must be exactly ${IV_BYTES} bytes`);
	}
	const ctBytes = typeof params.ciphertext === 'string'
		? b64dec(params.ciphertext)
		: requireBytes(params.ciphertext, WRAPPED_DEK_BYTES, 'ciphertext');
	if (ctBytes.byteLength !== WRAPPED_DEK_BYTES) {
		throw new Error(`ciphertext must be exactly ${WRAPPED_DEK_BYTES} bytes`);
	}
	const ikm = await crypto.subtle.importKey('raw', prfBytes, 'HKDF', false, ['deriveKey']);
	const wrappingKey = await crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: saltBytes,
			info: utfenc.encode(LEGACY_PRF_HKDF_INFO),
		},
		ikm,
		{ name: 'AES-GCM', length: 256 },
		false,
		['decrypt'],
	);
	const dekBuf = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv: ivBytes },
		wrappingKey,
		ctBytes,
	);
	const dek = new Uint8Array(dekBuf);
	if (dek.byteLength !== DEK_BYTES) {
		throw new Error('Unwrapped DEK has unexpected length');
	}
	return dek;
}

/**
 * Shared HKDF-SHA-256 derivation of the 8 AES-GCM-256 tiddler encryption keys from a 32-byte DEK (`basebits`).
 * Used by both `preboot.ts` and `session.ts` so key derivation logic is defined in a single place.
 */
export async function deriveTiddlerEncKeysFromBasebits(
	basebits: BinaryInput,
): Promise<CryptoKey[]> {
	const dekBytes = requireBytes(basebits, DEK_BYTES, 'basebits');
	const basekey = await crypto.subtle.importKey('raw', dekBytes, 'HKDF', false, ['deriveKey']);
	return await Promise.all(
		[0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
			crypto.subtle.deriveKey(
				{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode(`tiddly.pwa.tiddlers.${i}`), info: new Uint8Array() },
				basekey,
				{ name: 'AES-GCM', length: 256 },
				false,
				['encrypt', 'decrypt'],
			)
		),
	);
}
