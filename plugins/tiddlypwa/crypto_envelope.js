/*\
title: $:/plugins/mblackman/tiddlypwa/crypto_envelope.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
/// <reference types="npm:tw5-typed" />
(function () {
	'use strict';

	const utfenc = new TextEncoder();

	const ENVELOPE_VERSION = 2;
	const DEFAULT_KDF_PARAMS = Object.freeze({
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

	const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
	const CROCKFORD_DECODE = Object.create(null);
	for (let i = 0; i < CROCKFORD_ALPHABET.length; i++) {
		CROCKFORD_DECODE[CROCKFORD_ALPHABET[i]] = i;
	}

	/**
	 * @typedef {Object} KdfParams
	 * @property {'argon2id'} alg - Key derivation algorithm identifier.
	 * @property {number} m - Memory cost in KiB.
	 * @property {number} t - Iteration count.
	 * @property {number} p - Parallelism factor.
	 */

	/**
	 * @typedef {Object} KeySlot
	 * @property {string} salt - Base64-encoded 32-byte salt.
	 * @property {string} iv - Base64-encoded 12-byte AES-GCM IV.
	 * @property {string} wrappedDek - Base64-encoded AES-GCM-256 ciphertext+tag (48 bytes) of the 32-byte DEK.
	 */

	/**
	 * @typedef {Object} KeyEnvelopeV2
	 * @property {2} version - Envelope format version.
	 * @property {KdfParams} kdf - Argon2id parameters for passphrase slot.
	 * @property {KeySlot} passphraseSlot - Passphrase-wrapped DEK slot.
	 * @property {KeySlot | null} recoverySlot - Recovery-key-wrapped DEK slot, or null if not configured.
	 */

	/**
	 * Converts an ArrayBuffer or ArrayBufferView into a Uint8Array view.
	 * @param {unknown} data - Candidate binary input.
	 * @returns {Uint8Array | null} Uint8Array view or null.
	 */
	function toUint8(data) {
		if (data instanceof Uint8Array) return data;
		if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		if (data instanceof ArrayBuffer) return new Uint8Array(data);
		return null;
	}

	/**
	 * Encodes binary data to standard base64.
	 * @param {ArrayBuffer | ArrayBufferView} data - Binary bytes.
	 * @returns {string} Standard base64 string.
	 */
	function b64enc(data) {
		const bytes = toUint8(data);
		if (!bytes) throw new TypeError('Expected ArrayBuffer or ArrayBufferView');
		if (typeof bytes.toBase64 === 'function') {
			return bytes.toBase64();
		}
		let bin = '';
		for (let i = 0; i < bytes.length; i++) {
			bin += String.fromCharCode(bytes[i]);
		}
		return btoa(bin);
	}

	/**
	 * Decodes standard base64 into a Uint8Array.
	 * @param {string} base64 - Standard base64 string.
	 * @returns {Uint8Array} Decoded bytes.
	 */
	function b64dec(base64) {
		if (typeof base64 !== 'string' || base64.length === 0) {
			throw new TypeError('Expected non-empty base64 string');
		}
		if (typeof Uint8Array.fromBase64 === 'function') {
			return Uint8Array.fromBase64(base64);
		}
		const bin = atob(base64);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) {
			out[i] = bin.charCodeAt(i);
		}
		return out;
	}

	/**
	 * Ensures binary input has an exact expected byte length.
	 * @param {unknown} input - Binary input.
	 * @param {number} expectedLen - Required byte length.
	 * @param {string} label - Parameter label for error messages.
	 * @returns {Uint8Array} Validated Uint8Array view.
	 */
	function requireBytes(input, expectedLen, label) {
		const u8 = toUint8(input);
		if (!u8 || u8.byteLength !== expectedLen) {
			throw new Error(`${label} must be exactly ${expectedLen} bytes`);
		}
		return u8;
	}

	/**
	 * Normalizes a 32-byte salt from either Uint8Array/ArrayBuffer or standard base64 string.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} saltInput - Salt bytes or base64 string.
	 * @returns {{ bytes: Uint8Array, b64: string }} Normalized salt bytes and canonical base64 string.
	 */
	function normalizeSalt(saltInput) {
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

	/**
	 * Builds the domain-separated Additional Authenticated Data (AAD) for a slot.
	 * @param {'passphrase' | 'recovery'} slotKind - Slot type.
	 * @param {string} saltB64 - Base64-encoded slot salt.
	 * @returns {Uint8Array} UTF-8 encoded AAD bytes.
	 */
	function buildSlotAad(slotKind, saltB64) {
		return utfenc.encode(`tiddlypwa:key-envelope:v2:${slotKind}:${saltB64}`);
	}

	/**
	 * Validates and normalizes KDF parameters.
	 * @param {Partial<KdfParams> | undefined} kdfParams - Optional KDF parameter overrides.
	 * @returns {KdfParams} Validated KDF parameters.
	 */
	function normalizeKdfParams(kdfParams) {
		const merged = {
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

	/**
	 * Validates a single key slot object.
	 * @param {unknown} slot - Candidate slot object.
	 * @param {string} name - Slot name for error reporting.
	 * @returns {{ valid: boolean, error?: string }} Validation result.
	 */
	function validateSlot(slot, name) {
		if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
			return { valid: false, error: `${name} must be an object` };
		}
		const s = /** @type {Record<string, unknown>} */ (slot);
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

	/**
	 * Validates the structure and field constraints of a v2 key envelope.
	 * @param {unknown} envelope - Candidate key envelope object.
	 * @returns {{ valid: boolean, error?: string }} Validation result.
	 */
	function validateEnvelopeStructure(envelope) {
		if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
			return { valid: false, error: 'Envelope must be a non-null object' };
		}
		const env = /** @type {Record<string, unknown>} */ (envelope);
		if (env.version !== ENVELOPE_VERSION) {
			return { valid: false, error: `Unsupported envelope version: ${String(env.version)}` };
		}
		if (!env.kdf || typeof env.kdf !== 'object' || Array.isArray(env.kdf)) {
			return { valid: false, error: 'Envelope kdf must be an object' };
		}
		const kdf = /** @type {Record<string, unknown>} */ (env.kdf);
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
		return { valid: true };
	}

	/**
	 * Derives the AES-GCM-256 recovery KEK from 32-byte recovery key material and slot salt using HKDF-SHA-256.
	 * @param {Uint8Array} recoveryKeyBytes - 32-byte recovery key.
	 * @param {Uint8Array} saltBytes - 32-byte recovery slot salt.
	 * @param {KeyUsage[]} usages - WebCrypto key usages.
	 * @returns {Promise<CryptoKey>} Derived AES-GCM-256 CryptoKey.
	 */
	async function deriveRecoveryKek(recoveryKeyBytes, saltBytes, usages) {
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

	/**
	 * Wraps a 32-byte DEK with a 32-byte passphrase KEK using AES-GCM-256 and domain-separated AAD.
	 * @param {Uint8Array} dekBytes - 32-byte DEK.
	 * @param {Uint8Array} kekBytes - 32-byte passphrase KEK.
	 * @param {string} saltB64 - Canonical base64 salt string.
	 * @returns {Promise<KeySlot>} Populated passphrase key slot.
	 */
	async function wrapDekForPassphraseSlot(dekBytes, kekBytes, saltB64) {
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

	/**
	 * Creates a new v2 key envelope wrapping the 32-byte DEK with a passphrase-derived KEK.
	 * @param {Object} params
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.dek - 32-byte Data Encryption Key (basebits).
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.kekBytes - 32-byte Argon2id-derived KEK.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.passphraseSalt - 32-byte salt (bytes or base64).
	 * @param {Partial<KdfParams>} [params.kdfParams] - Optional Argon2id KDF parameters.
	 * @returns {Promise<KeyEnvelopeV2>} New v2 key envelope with recoverySlot set to null.
	 */
	async function createV2Envelope({ dek, kekBytes, passphraseSalt, kdfParams }) {
		const dekBytes = requireBytes(dek, DEK_BYTES, 'dek');
		const kekU8 = requireBytes(kekBytes, DEK_BYTES, 'kekBytes');
		const { b64: saltB64 } = normalizeSalt(passphraseSalt);
		const kdf = normalizeKdfParams(kdfParams);
		const passphraseSlot = await wrapDekForPassphraseSlot(dekBytes, kekU8, saltB64);
		return {
			version: ENVELOPE_VERSION,
			kdf,
			passphraseSlot,
			recoverySlot: null,
		};
	}

	/**
	 * Unwraps the 32-byte DEK from a v2 key envelope using the passphrase-derived KEK.
	 * @param {Object} params
	 * @param {KeyEnvelopeV2} params.envelope - v2 key envelope.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.kekBytes - 32-byte Argon2id-derived KEK.
	 * @returns {Promise<Uint8Array>} Unwrapped 32-byte DEK.
	 */
	async function unwrapDekWithKek({ envelope, kekBytes }) {
		const check = validateEnvelopeStructure(envelope);
		if (!check.valid) {
			throw new Error(`Invalid key envelope: ${check.error}`);
		}
		const kekU8 = requireBytes(kekBytes, DEK_BYTES, 'kekBytes');
		const slot = envelope.passphraseSlot;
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

	/**
	 * Rotates the passphrase slot of an existing v2 envelope while preserving the DEK and any recoverySlot.
	 * @param {Object} params
	 * @param {KeyEnvelopeV2} params.envelope - Existing v2 key envelope.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.dek - 32-byte DEK to re-wrap.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.newKekBytes - 32-byte new passphrase-derived KEK.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.newPassphraseSalt - Fresh 32-byte salt.
	 * @param {Partial<KdfParams>} [params.kdfParams] - Optional updated KDF parameters (defaults to existing envelope.kdf).
	 * @returns {Promise<KeyEnvelopeV2>} Updated v2 key envelope.
	 */
	async function rotatePassphraseSlot({ envelope, dek, newKekBytes, newPassphraseSalt, kdfParams }) {
		const check = validateEnvelopeStructure(envelope);
		if (!check.valid) {
			throw new Error(`Invalid key envelope: ${check.error}`);
		}
		const dekBytes = requireBytes(dek, DEK_BYTES, 'dek');
		const kekU8 = requireBytes(newKekBytes, DEK_BYTES, 'newKekBytes');
		const { b64: saltB64 } = normalizeSalt(newPassphraseSalt);
		const kdf = normalizeKdfParams(kdfParams || envelope.kdf);
		const passphraseSlot = await wrapDekForPassphraseSlot(dekBytes, kekU8, saltB64);
		return {
			version: ENVELOPE_VERSION,
			kdf,
			passphraseSlot,
			recoverySlot: envelope.recoverySlot ? { ...envelope.recoverySlot } : null,
		};
	}

	/**
	 * Formats 32 random bytes into a hyphenated 4-character-grouped Crockford Base32 recovery key (52 chars).
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} bytes - 32-byte recovery key material.
	 * @returns {string} Hyphenated Crockford Base32 recovery key string.
	 */
	function formatRecoveryKey(bytes) {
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
		const groups = [];
		for (let i = 0; i < encoded.length; i += 4) {
			groups.push(encoded.slice(i, i + 4));
		}
		return groups.join('-');
	}

	/**
	 * Parses a Crockford Base32 recovery key string back into its exact 32-byte Uint8Array.
	 * Tolerates whitespace, hyphens, lowercase characters, and Crockford confusables (I/L->1, O->0).
	 * @param {string} str - User-entered recovery key string.
	 * @returns {Uint8Array} Exact 32-byte recovery key.
	 */
	function parseRecoveryKey(str) {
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
		const out = new Uint8Array(RECOVERY_KEY_BYTES);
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

	/**
	 * Generates a new cryptographically random 32-byte recovery key and its formatted Crockford Base32 representation.
	 * @returns {{ bytes: Uint8Array, formatted: string }} Raw 32-byte key and hyphenated formatted string.
	 */
	function generateRecoveryKey() {
		const bytes = crypto.getRandomValues(new Uint8Array(RECOVERY_KEY_BYTES));
		return {
			bytes,
			formatted: formatRecoveryKey(bytes),
		};
	}

	/**
	 * Adds or replaces the recoverySlot in a v2 envelope by wrapping the DEK with the recovery key.
	 * @param {Object} params
	 * @param {KeyEnvelopeV2} params.envelope - Existing v2 key envelope.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.dek - 32-byte DEK.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.recoveryKeyBytes - 32-byte recovery key or string.
	 * @returns {Promise<KeyEnvelopeV2>} Updated v2 key envelope with recoverySlot populated.
	 */
	async function addRecoverySlot({ envelope, dek, recoveryKeyBytes }) {
		const check = validateEnvelopeStructure(envelope);
		if (!check.valid) {
			throw new Error(`Invalid key envelope: ${check.error}`);
		}
		const dekBytes = requireBytes(dek, DEK_BYTES, 'dek');
		const recBytes = typeof recoveryKeyBytes === 'string'
			? parseRecoveryKey(recoveryKeyBytes)
			: requireBytes(recoveryKeyBytes, RECOVERY_KEY_BYTES, 'recoveryKeyBytes');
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
			kdf: { ...envelope.kdf },
			passphraseSlot: { ...envelope.passphraseSlot },
			recoverySlot: {
				salt: saltB64,
				iv: b64enc(iv),
				wrappedDek: b64enc(wrappedBuf),
			},
		};
	}

	/**
	 * Unwraps the 32-byte DEK from a v2 key envelope using a recovery key (formatted string or 32-byte Uint8Array).
	 * @param {Object} params
	 * @param {KeyEnvelopeV2} params.envelope - v2 key envelope containing a recoverySlot.
	 * @param {string | Uint8Array | ArrayBuffer | ArrayBufferView} params.recoveryKey - Recovery key string or bytes.
	 * @returns {Promise<Uint8Array>} Unwrapped 32-byte DEK.
	 */
	async function unwrapDekWithRecoveryKey({ envelope, recoveryKey }) {
		const check = validateEnvelopeStructure(envelope);
		if (!check.valid) {
			throw new Error(`Invalid key envelope: ${check.error}`);
		}
		if (!envelope.recoverySlot) {
			throw new Error('Envelope does not have a recovery slot configured');
		}
		const recBytes = typeof recoveryKey === 'string'
			? parseRecoveryKey(recoveryKey)
			: requireBytes(recoveryKey, RECOVERY_KEY_BYTES, 'recoveryKey');
		const slot = envelope.recoverySlot;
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

	const api = {
		ENVELOPE_VERSION,
		DEFAULT_KDF_PARAMS,
		createV2Envelope,
		unwrapDekWithKek,
		rotatePassphraseSlot,
		generateRecoveryKey,
		formatRecoveryKey,
		parseRecoveryKey,
		addRecoverySlot,
		unwrapDekWithRecoveryKey,
		validateEnvelopeStructure,
	};

	if (typeof module !== 'undefined' && module.exports) {
		module.exports = api;
	}
})();
