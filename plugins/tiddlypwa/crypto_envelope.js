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
	const utfdec = new TextDecoder();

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
	const MAX_PRF_SLOTS = 8;
	const PRF_SLOT_ID_BYTES = 16;
	const MAX_CRED_ID_BYTES = 1024;
	const MAX_LABEL_CT_BYTES = 256;
	const MAX_LABEL_PLAINTEXT_BYTES = MAX_LABEL_CT_BYTES - GCM_TAG_BYTES;
	const MAX_PRF_TRANSPORTS = 8;
	const PRF_HKDF_INFO = 'tiddlypwa:prf-kek:v2';
	const PRF_LABEL_HKDF_INFO = 'tiddlypwa:prf-label:v2';
	const LEGACY_PRF_HKDF_INFO = 'tiddlypwa.biometric.kek';
	const SLOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
	const TRANSPORT_RE = /^[a-z0-9-]{1,32}$/i;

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
	 * @typedef {Object} PrfKeySlot
	 * @property {string} slotId - Base64url-encoded random 16-byte slot identifier.
	 * @property {string} credId - Base64-encoded WebAuthn credential rawId (1-1024 bytes).
	 * @property {string} prfSalt - Base64-encoded 32-byte WebAuthn PRF evaluation salt.
	 * @property {string} iv - Base64-encoded 12-byte AES-GCM IV.
	 * @property {string} wrappedDek - Base64-encoded AES-GCM-256 ciphertext+tag (48 bytes) of the 32-byte DEK.
	 * @property {string[]} [transports] - Optional WebAuthn authenticator transports.
	 * @property {boolean} [synced] - Whether the credential is a multi-device synced passkey.
	 * @property {string} [labelIv] - Base64-encoded 12-byte AES-GCM IV for the encrypted slot label.
	 * @property {string} [labelCt] - Base64-encoded AES-GCM ciphertext+tag (16-256 bytes) of the UTF-8 slot label.
	 * @property {number} createdAt - Creation timestamp in epoch milliseconds.
	 */

	/**
	 * @typedef {Object} KeyEnvelopeV2
	 * @property {2} version - Envelope format version.
	 * @property {KdfParams} kdf - Argon2id parameters for passphrase slot.
	 * @property {KeySlot} passphraseSlot - Passphrase-wrapped DEK slot.
	 * @property {KeySlot | null} recoverySlot - Recovery-key-wrapped DEK slot, or null if not configured.
	 * @property {PrfKeySlot[]} [prfSlots] - Optional array of up to 8 WebAuthn PRF key slots.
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
	 * Encodes binary data to unpadded base64url.
	 * @param {ArrayBuffer | ArrayBufferView} data - Binary bytes.
	 * @returns {string} Base64url string.
	 */
	function b64urlEnc(data) {
		return b64enc(data).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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
	 * Normalizes a WebAuthn credential rawId from binary or standard base64 string.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} credIdInput - Credential ID bytes or base64 string.
	 * @returns {{ bytes: Uint8Array, b64: string }} Normalized bytes and canonical base64 string.
	 */
	function normalizeCredId(credIdInput) {
		let bytes;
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

	/**
	 * Normalizes optional WebAuthn transports array.
	 * @param {unknown} transports - Candidate transports array.
	 * @returns {string[] | undefined} Validated transports copy, or undefined.
	 */
	function normalizePrfTransports(transports) {
		if (transports === undefined) return undefined;
		if (!Array.isArray(transports) || transports.length > MAX_PRF_TRANSPORTS) {
			throw new Error(`transports must be an array of at most ${MAX_PRF_TRANSPORTS} items`);
		}
		const out = [];
		for (const item of transports) {
			if (typeof item !== 'string' || !TRANSPORT_RE.test(item)) {
				throw new Error('transports contains invalid transport identifier');
			}
			out.push(item);
		}
		return out;
	}

	/**
	 * Deep-clones an array of PRF key slots.
	 * @param {PrfKeySlot[]} prfSlots - Existing PRF slots.
	 * @returns {PrfKeySlot[]} Cloned array.
	 */
	function clonePrfSlots(prfSlots) {
		return prfSlots.map((slot) => ({
			...slot,
			...(Array.isArray(slot.transports) ? { transports: [...slot.transports] } : {}),
		}));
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
	 * Builds the domain-separated Additional Authenticated Data (AAD) for a PRF key slot.
	 * Binds rpId, credId, and prfSalt to defend against cross-origin replay and slot/salt substitution.
	 * @param {string} credIdB64 - Base64-encoded WebAuthn credential rawId.
	 * @param {string} prfSaltB64 - Base64-encoded 32-byte PRF salt.
	 * @param {string} rpId - WebAuthn Relying Party ID (origin hostname).
	 * @returns {Uint8Array} UTF-8 encoded AAD bytes.
	 */
	function buildPrfSlotAad(credIdB64, prfSaltB64, rpId) {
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

	/**
	 * Builds the domain-separated AAD for a PRF slot's encrypted label.
	 * @param {string} slotId - PRF slot identifier.
	 * @returns {Uint8Array} UTF-8 encoded AAD bytes.
	 */
	function buildPrfLabelAad(slotId) {
		if (typeof slotId !== 'string' || !SLOT_ID_RE.test(slotId)) {
			throw new Error('slotId must be a valid base64url identifier');
		}
		return utfenc.encode(`tiddlypwa:key-envelope:v2:prf-label:${slotId}`);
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
	 * Validates a single WebAuthn PRF key slot object.
	 * @param {unknown} slot - Candidate PRF slot object.
	 * @param {string} name - Slot name for error reporting.
	 * @returns {{ valid: boolean, error?: string }} Validation result.
	 */
	function validatePrfSlot(slot, name) {
		if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
			return { valid: false, error: `${name} must be an object` };
		}
		const s = /** @type {Record<string, unknown>} */ (slot);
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
					return { valid: false, error: `${name}.labelCt must decode to ${GCM_TAG_BYTES}-${MAX_LABEL_CT_BYTES} bytes` };
				}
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
		if (env.prfSlots !== undefined) {
			if (!Array.isArray(env.prfSlots)) {
				return { valid: false, error: 'Envelope prfSlots must be an array' };
			}
			if (env.prfSlots.length > MAX_PRF_SLOTS) {
				return { valid: false, error: `Envelope prfSlots exceeds maximum of ${MAX_PRF_SLOTS}` };
			}
			const seenIds = new Set();
			for (let i = 0; i < env.prfSlots.length; i++) {
				const prfCheck = validatePrfSlot(env.prfSlots[i], `prfSlots[${i}]`);
				if (!prfCheck.valid) return prfCheck;
				const sid = /** @type {PrfKeySlot} */ (env.prfSlots[i]).slotId;
				if (seenIds.has(sid)) {
					return { valid: false, error: `Duplicate prfSlot slotId: ${sid}` };
				}
				seenIds.add(sid);
			}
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
			...(Array.isArray(envelope.prfSlots) ? { prfSlots: clonePrfSlots(envelope.prfSlots) } : {}),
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
			...(Array.isArray(envelope.prfSlots) ? { prfSlots: clonePrfSlots(envelope.prfSlots) } : {}),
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

	/**
	 * Derives the AES-GCM-256 PRF KEK from 32-byte WebAuthn PRF output and 32-byte PRF salt using HKDF-SHA-256.
	 * Uses domain-separated HKDF info "tiddlypwa:prf-kek:v2".
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} prfOutput - 32-byte WebAuthn PRF evaluation output.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} prfSalt - 32-byte PRF salt (bytes or base64).
	 * @param {KeyUsage[]} [usages] - WebCrypto key usages (defaults to ['encrypt', 'decrypt']).
	 * @returns {Promise<CryptoKey>} Derived AES-GCM-256 CryptoKey.
	 */
	async function derivePrfKek(prfOutput, prfSalt, usages) {
		const prfBytes = requireBytes(prfOutput, DEK_BYTES, 'prfOutput');
		const { bytes: saltBytes } = normalizeSalt(prfSalt);
		const keyUsages = Array.isArray(usages) && usages.length > 0 ? usages : ['encrypt', 'decrypt'];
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

	/**
	 * Derives the AES-GCM-256 key used to encrypt/decrypt PRF slot labels from the 32-byte DEK.
	 * Allows any unlocked device holding the DEK to decrypt all slot labels without server visibility.
	 * @param {Uint8Array} dekBytes - 32-byte DEK.
	 * @param {KeyUsage[]} usages - WebCrypto key usages.
	 * @returns {Promise<CryptoKey>} Derived AES-GCM-256 CryptoKey.
	 */
	async function derivePrfLabelKey(dekBytes, usages) {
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

	/**
	 * Encrypts a human-readable PRF slot label using a DEK-derived key and slotId-bound AAD.
	 * @param {Object} params
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.dek - 32-byte DEK.
	 * @param {string} params.slotId - PRF slot identifier.
	 * @param {string} params.label - Plaintext UTF-8 label (max 240 UTF-8 bytes).
	 * @returns {Promise<{ labelIv: string, labelCt: string }>} Base64-encoded IV and ciphertext.
	 */
	async function encryptPrfSlotLabel({ dek, slotId, label }) {
		const dekBytes = requireBytes(dek, DEK_BYTES, 'dek');
		if (typeof label !== 'string') {
			throw new TypeError('label must be a string');
		}
		const plaintext = utfenc.encode(label);
		if (plaintext.byteLength > MAX_LABEL_PLAINTEXT_BYTES) {
			throw new Error(`PRF slot label exceeds maximum of ${MAX_LABEL_PLAINTEXT_BYTES} UTF-8 bytes`);
		}
		const aad = buildPrfLabelAad(slotId);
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

	/**
	 * Decrypts a PRF slot's encrypted label using the 32-byte DEK.
	 * Returns an empty string when the slot has no encrypted label.
	 * @param {Object} params
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.dek - 32-byte DEK.
	 * @param {PrfKeySlot} params.slot - PRF key slot containing labelIv and labelCt.
	 * @returns {Promise<string>} Decrypted UTF-8 label string.
	 */
	async function decryptPrfSlotLabel({ dek, slot }) {
		const dekBytes = requireBytes(dek, DEK_BYTES, 'dek');
		if (!slot || typeof slot !== 'object' || !slot.labelIv || !slot.labelCt) {
			return '';
		}
		const aad = buildPrfLabelAad(slot.slotId);
		const labelKey = await derivePrfLabelKey(dekBytes, ['decrypt']);
		const iv = b64dec(slot.labelIv);
		const ct = b64dec(slot.labelCt);
		const ptBuf = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv, additionalData: aad },
			labelKey,
			ct,
		);
		return utfdec.decode(ptBuf);
	}

	/**
	 * Creates a standalone AAD-bound WebAuthn PRF key slot wrapping the 32-byte DEK.
	 * @param {Object} params
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.dek - 32-byte DEK.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.credId - Credential rawId (bytes or base64).
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.prfSalt - 32-byte PRF salt (bytes or base64).
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.prfOutput - 32-byte WebAuthn PRF output.
	 * @param {string} params.rpId - WebAuthn Relying Party ID (origin hostname).
	 * @param {string} [params.label] - Optional human-readable slot label (encrypted under DEK).
	 * @param {string[]} [params.transports] - Optional WebAuthn authenticator transports.
	 * @param {boolean} [params.synced] - Optional flag indicating a synced passkey.
	 * @param {string} [params.slotId] - Optional base64url slot identifier (generated if omitted).
	 * @param {number} [params.createdAt] - Optional epoch ms timestamp (defaults to Date.now()).
	 * @returns {Promise<PrfKeySlot>} Populated PRF key slot.
	 */
	async function createPrfSlot({
		dek,
		credId,
		prfSalt,
		prfOutput,
		rpId,
		label,
		transports,
		synced,
		slotId,
		createdAt,
	}) {
		const dekBytes = requireBytes(dek, DEK_BYTES, 'dek');
		const { b64: credIdB64 } = normalizeCredId(credId);
		const { bytes: saltBytes, b64: saltB64 } = normalizeSalt(prfSalt);
		const prfBytes = requireBytes(prfOutput, DEK_BYTES, 'prfOutput');
		if (typeof rpId !== 'string' || rpId.length === 0) {
			throw new Error('rpId must be a non-empty string');
		}
		const resolvedSlotId = slotId !== undefined
			? slotId
			: b64urlEnc(crypto.getRandomValues(new Uint8Array(PRF_SLOT_ID_BYTES)));
		if (typeof resolvedSlotId !== 'string' || !SLOT_ID_RE.test(resolvedSlotId)) {
			throw new Error('slotId must be a valid base64url identifier');
		}
		const ts = createdAt !== undefined ? createdAt : Date.now();
		if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0) {
			throw new Error('createdAt must be a non-negative integer');
		}
		const normTransports = normalizePrfTransports(transports);
		const prfKek = await derivePrfKek(prfBytes, saltBytes, ['encrypt']);
		const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
		const aad = buildPrfSlotAad(credIdB64, saltB64, rpId);
		const wrappedBuf = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv, additionalData: aad },
			prfKek,
			dekBytes,
		);
		/** @type {PrfKeySlot} */
		const slot = {
			slotId: resolvedSlotId,
			credId: credIdB64,
			prfSalt: saltB64,
			iv: b64enc(iv),
			wrappedDek: b64enc(wrappedBuf),
			...(normTransports !== undefined ? { transports: normTransports } : {}),
			synced: Boolean(synced),
			createdAt: ts,
		};
		if (typeof label === 'string' && label.length > 0) {
			const encLabel = await encryptPrfSlotLabel({ dek: dekBytes, slotId: resolvedSlotId, label });
			slot.labelIv = encLabel.labelIv;
			slot.labelCt = encLabel.labelCt;
		}
		return slot;
	}

	/**
	 * Adds a new WebAuthn PRF key slot to a v2 key envelope (capped at MAX_PRF_SLOTS = 8).
	 * @param {Object} params
	 * @param {KeyEnvelopeV2} params.envelope - Existing v2 key envelope.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.dek - 32-byte DEK.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.credId - Credential rawId (bytes or base64).
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.prfSalt - 32-byte PRF salt (bytes or base64).
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.prfOutput - 32-byte WebAuthn PRF output.
	 * @param {string} params.rpId - WebAuthn Relying Party ID (origin hostname).
	 * @param {string} [params.label] - Optional human-readable slot label (encrypted under DEK).
	 * @param {string[]} [params.transports] - Optional WebAuthn authenticator transports.
	 * @param {boolean} [params.synced] - Optional flag indicating a synced passkey.
	 * @param {string} [params.slotId] - Optional base64url slot identifier.
	 * @param {number} [params.createdAt] - Optional epoch ms timestamp.
	 * @returns {Promise<KeyEnvelopeV2>} Updated v2 key envelope with the new PRF slot appended.
	 */
	async function addPrfSlot({
		envelope,
		dek,
		credId,
		prfSalt,
		prfOutput,
		rpId,
		label,
		transports,
		synced,
		slotId,
		createdAt,
	}) {
		const check = validateEnvelopeStructure(envelope);
		if (!check.valid) {
			throw new Error(`Invalid key envelope: ${check.error}`);
		}
		const existing = Array.isArray(envelope.prfSlots) ? clonePrfSlots(envelope.prfSlots) : [];
		if (existing.length >= MAX_PRF_SLOTS) {
			throw new Error(`Maximum number of PRF slots (${MAX_PRF_SLOTS}) reached`);
		}
		const newSlot = await createPrfSlot({
			dek,
			credId,
			prfSalt,
			prfOutput,
			rpId,
			label,
			transports,
			synced,
			slotId,
			createdAt,
		});
		if (existing.some((s) => s.slotId === newSlot.slotId)) {
			throw new Error(`Duplicate PRF slotId: ${newSlot.slotId}`);
		}
		return {
			version: ENVELOPE_VERSION,
			kdf: { ...envelope.kdf },
			passphraseSlot: { ...envelope.passphraseSlot },
			recoverySlot: envelope.recoverySlot ? { ...envelope.recoverySlot } : null,
			prfSlots: [...existing, newSlot],
		};
	}

	/**
	 * Removes a PRF key slot by slotId from a v2 key envelope.
	 * @param {Object} params
	 * @param {KeyEnvelopeV2} params.envelope - Existing v2 key envelope.
	 * @param {string} params.slotId - Identifier of the PRF slot to remove.
	 * @returns {KeyEnvelopeV2} Updated v2 key envelope.
	 */
	function removePrfSlot({ envelope, slotId }) {
		const check = validateEnvelopeStructure(envelope);
		if (!check.valid) {
			throw new Error(`Invalid key envelope: ${check.error}`);
		}
		if (typeof slotId !== 'string' || slotId.length === 0) {
			throw new Error('slotId must be a non-empty string');
		}
		const updated = {
			version: ENVELOPE_VERSION,
			kdf: { ...envelope.kdf },
			passphraseSlot: { ...envelope.passphraseSlot },
			recoverySlot: envelope.recoverySlot ? { ...envelope.recoverySlot } : null,
		};
		if (Array.isArray(envelope.prfSlots)) {
			updated.prfSlots = clonePrfSlots(envelope.prfSlots.filter((s) => s.slotId !== slotId));
		}
		return updated;
	}

	/**
	 * Unwraps the 32-byte DEK from a v2 PRF key slot (either by envelope + slotId or direct slot object).
	 * Verifies AAD bound to rpId, credId, and prfSalt.
	 * @param {Object} params
	 * @param {KeyEnvelopeV2} [params.envelope] - v2 key envelope containing prfSlots.
	 * @param {string} [params.slotId] - Target PRF slotId inside envelope.prfSlots.
	 * @param {PrfKeySlot} [params.slot] - Direct PRF slot object (e.g. from local IndexedDB).
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.prfOutput - 32-byte WebAuthn PRF output.
	 * @param {string} params.rpId - WebAuthn Relying Party ID (origin hostname).
	 * @returns {Promise<Uint8Array>} Unwrapped 32-byte DEK.
	 */
	async function unwrapDekWithPrfSlot({ envelope, slot, slotId, prfOutput, rpId }) {
		let targetSlot = slot;
		if (targetSlot !== undefined) {
			const slotCheck = validatePrfSlot(targetSlot, 'prfSlot');
			if (!slotCheck.valid) {
				throw new Error(`Invalid PRF slot: ${slotCheck.error}`);
			}
		} else {
			const check = validateEnvelopeStructure(envelope);
			if (!check.valid) {
				throw new Error(`Invalid key envelope: ${check.error}`);
			}
			if (typeof slotId !== 'string' || slotId.length === 0) {
				throw new Error('slotId must be a non-empty string');
			}
			const slots = Array.isArray(envelope.prfSlots) ? envelope.prfSlots : [];
			targetSlot = slots.find((s) => s.slotId === slotId);
			if (!targetSlot) {
				throw new Error(`PRF slot not found: ${slotId}`);
			}
		}
		if (typeof rpId !== 'string' || rpId.length === 0) {
			throw new Error('rpId must be a non-empty string');
		}
		const prfBytes = requireBytes(prfOutput, DEK_BYTES, 'prfOutput');
		const saltBytes = b64dec(targetSlot.prfSalt);
		const iv = b64dec(targetSlot.iv);
		const wrapped = b64dec(targetSlot.wrappedDek);
		const aad = buildPrfSlotAad(targetSlot.credId, targetSlot.prfSalt, rpId);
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

	/**
	 * Read-compatibility helper for legacy v0.5.0 local biometric_prf IndexedDB records
	 * (HKDF info "tiddlypwa.biometric.kek", AES-GCM-256 without AAD).
	 * Callers should silently re-wrap into a v2 PrfKeySlot after successful unlock.
	 * @param {Object} params
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} params.prfOutput - 32-byte WebAuthn PRF output.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.prfSalt - 32-byte PRF salt.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.iv - 12-byte AES-GCM IV.
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} params.ciphertext - 48-byte wrapped basebits.
	 * @returns {Promise<Uint8Array>} Unwrapped 32-byte DEK (basebits).
	 */
	async function unwrapLegacyBiometricPrf({ prfOutput, prfSalt, iv, ciphertext }) {
		const prfBytes = requireBytes(prfOutput, DEK_BYTES, 'prfOutput');
		const { bytes: saltBytes } = normalizeSalt(prfSalt);
		const ivBytes = typeof iv === 'string' ? b64dec(iv) : requireBytes(iv, IV_BYTES, 'iv');
		if (ivBytes.byteLength !== IV_BYTES) {
			throw new Error(`iv must be exactly ${IV_BYTES} bytes`);
		}
		const ctBytes = typeof ciphertext === 'string'
			? b64dec(ciphertext)
			: requireBytes(ciphertext, WRAPPED_DEK_BYTES, 'ciphertext');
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

	const api = {
		ENVELOPE_VERSION,
		DEFAULT_KDF_PARAMS,
		MAX_PRF_SLOTS,
		PRF_HKDF_INFO,
		LEGACY_PRF_HKDF_INFO,
		createV2Envelope,
		unwrapDekWithKek,
		rotatePassphraseSlot,
		generateRecoveryKey,
		formatRecoveryKey,
		parseRecoveryKey,
		addRecoverySlot,
		unwrapDekWithRecoveryKey,
		derivePrfKek,
		buildPrfSlotAad,
		encryptPrfSlotLabel,
		decryptPrfSlotLabel,
		createPrfSlot,
		addPrfSlot,
		removePrfSlot,
		unwrapDekWithPrfSlot,
		unwrapLegacyBiometricPrf,
		validatePrfSlot,
		validateEnvelopeStructure,
	};

	if (typeof module !== 'undefined' && module.exports) {
		module.exports = api;
	}
})();
