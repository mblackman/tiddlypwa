import { decodeBase64Url, encodeBase64Url } from '@std/encoding/base64url';
import { Datastore, PushSubscriptionRow } from './data.d.ts';
import { DnsResolverFn, validatePublicEndpointUrl } from './watcher_runner.ts';

const utfenc = new TextEncoder();
const utfdec = new TextDecoder();

async function readCappedText(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
	if (!body) return '';
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (total < maxBytes) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value && value.byteLength > 0) {
				const take = Math.min(value.byteLength, maxBytes - total);
				chunks.push(take === value.byteLength ? value : value.subarray(0, take));
				total += take;
				if (total >= maxBytes) {
					await reader.cancel().catch(() => {});
					break;
				}
			}
		}
	} catch (_e) {
		// ignore read failures on error body
	} finally {
		try {
			reader.releaseLock();
		} catch (_e) {
			// ignore
		}
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return utfdec.decode(out);
}

export type VapidKeys = {
	publicKeyB64Url: string;
	privateKey: CryptoKey;
	publicKey: CryptoKey;
	jwk: JsonWebKey;
};

/** RFC 8291 maximum Web Push encrypted message size in bytes (4 KiB). */
export const MAX_WEBPUSH_ENCRYPTED_BYTES = 4096;

/**
 * RFC 8291 / RFC 8188 aes128gcm framing overhead:
 * 86-byte header + 1-byte final record delimiter (0x02) + 16-byte AES-GCM tag.
 */
export const RFC8291_AES128GCM_OVERHEAD_BYTES = 86 + 1 + 16;

/** Maximum UTF-8 plaintext byte budget that fits within the 4096-byte RFC 8291 limit. */
export const MAX_WEBPUSH_PLAINTEXT_BYTES = MAX_WEBPUSH_ENCRYPTED_BYTES - RFC8291_AES128GCM_OVERHEAD_BYTES;

export type PushNotificationAction = {
	action: string;
	title: string;
	icon?: string;
};

const DEFAULT_PUSH_ACTION_SPECS: Record<string, PushNotificationAction> = {
	open: { action: 'open', title: 'Open Tiddler' },
	snooze: { action: 'snooze', title: 'Snooze' },
	dismiss: { action: 'dismiss', title: 'Dismiss' },
};

const MAX_PUSH_ACTIONS = 4;
const MIN_SNOOZE_MINUTES = 1;
const MAX_SNOOZE_MINUTES = 10080;

/**
 * Validates and normalizes optional notification actions for Web Push payloads.
 */
export function sanitizePushActions(rawActions: unknown): PushNotificationAction[] | undefined {
	if (rawActions === undefined || rawActions === null) return undefined;
	if (rawActions === true || rawActions === 'default') {
		return [
			{ ...DEFAULT_PUSH_ACTION_SPECS.open },
			{ ...DEFAULT_PUSH_ACTION_SPECS.snooze },
			{ ...DEFAULT_PUSH_ACTION_SPECS.dismiss },
		];
	}
	if (!Array.isArray(rawActions)) return undefined;
	const out: PushNotificationAction[] = [];
	const seen = new Set<string>();
	for (const item of rawActions) {
		if (out.length >= MAX_PUSH_ACTIONS) break;
		if (typeof item === 'string') {
			const preset = DEFAULT_PUSH_ACTION_SPECS[item.trim().toLowerCase()];
			if (preset && !seen.has(preset.action)) {
				seen.add(preset.action);
				out.push({ ...preset });
			}
			continue;
		}
		if (item && typeof item === 'object') {
			const rec = item as Record<string, unknown>;
			const actionId = typeof rec.action === 'string' ? rec.action.trim() : '';
			if (!actionId || seen.has(actionId)) continue;
			const preset = DEFAULT_PUSH_ACTION_SPECS[actionId];
			const title = (typeof rec.title === 'string' ? rec.title.trim() : '') || preset?.title || '';
			if (!title) continue;
			seen.add(actionId);
			const normalized: PushNotificationAction = { action: actionId, title };
			if (typeof rec.icon === 'string' && rec.icon.trim().length > 0) {
				normalized.icon = rec.icon.trim();
			}
			out.push(normalized);
		}
	}
	return out.length > 0 ? out : undefined;
}

function normalizeSnoozeMinutesValue(value: unknown): number | undefined {
	if (value === undefined || value === null || value === '') return undefined;
	const num = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(num) || num <= 0) return undefined;
	return Math.min(MAX_SNOOZE_MINUTES, Math.max(MIN_SNOOZE_MINUTES, Math.round(num)));
}

function truncateUtf8ToBytes(input: string, maxBytes: number): string {
	if (maxBytes <= 0) return '';
	if (utfenc.encode(input).byteLength <= maxBytes) return input;
	const ellipsis = '...';
	const targetBytes = maxBytes >= 6 ? maxBytes - ellipsis.length : maxBytes;
	let out = '';
	let used = 0;
	for (const ch of input) {
		const chBytes = utfenc.encode(ch).byteLength;
		if (used + chBytes > targetBytes) break;
		out += ch;
		used += chBytes;
	}
	return maxBytes >= 6 ? out + ellipsis : out;
}

function normalizePlainNotificationObject(rawNotif: Record<string, unknown>): Record<string, unknown> {
	const notif: Record<string, unknown> = { ...rawNotif };
	const rawData = notif.data && typeof notif.data === 'object' ? { ...(notif.data as Record<string, unknown>) } : {};

	const sanitizedActions = sanitizePushActions(notif.actions);
	if (sanitizedActions !== undefined) {
		notif.actions = sanitizedActions;
	} else if (notif.actions !== undefined && !Array.isArray(notif.actions)) {
		delete notif.actions;
	}

	const rawTiddlerTitle = typeof notif.tiddlerTitle === 'string'
		? notif.tiddlerTitle.trim()
		: (typeof rawData.tiddlerTitle === 'string' ? rawData.tiddlerTitle.trim() : '');
	if (rawTiddlerTitle) {
		notif.tiddlerTitle = rawTiddlerTitle;
		rawData.tiddlerTitle = rawTiddlerTitle;
	} else {
		delete notif.tiddlerTitle;
		delete rawData.tiddlerTitle;
	}

	const rawSnooze = notif.snoozeMinutes !== undefined ? notif.snoozeMinutes : rawData.snoozeMinutes;
	const snoozeMinutes = normalizeSnoozeMinutesValue(rawSnooze);
	if (snoozeMinutes !== undefined) {
		notif.snoozeMinutes = snoozeMinutes;
		rawData.snoozeMinutes = snoozeMinutes;
	} else {
		delete notif.snoozeMinutes;
		delete rawData.snoozeMinutes;
	}

	if (Object.keys(rawData).length > 0) {
		notif.data = rawData;
	}
	return notif;
}

/**
 * Validates and prepares a Web Push payload against the RFC 8291 4096-byte encrypted budget
 * (3993 bytes max UTF-8 plaintext after 103 bytes of aes128gcm overhead).
 * - Plain payloads normalize optional `actions`, `tiddlerTitle`, and `snoozeMinutes` fields,
 *   and cleanly truncate `body` (or drop non-essential presentation fields) if oversized.
 * - Encrypted envelopes and raw strings cannot be mutated safely and throw a clear error if oversized.
 */
export function validateAndPrepareWebPushPayload(
	payload: Record<string, unknown> | string,
): { payloadStr: string; byteLength: number; truncated: boolean } {
	if (typeof payload === 'string') {
		const byteLength = utfenc.encode(payload).byteLength;
		if (byteLength > MAX_WEBPUSH_PLAINTEXT_BYTES) {
			throw new Error(
				`Web Push payload exceeds RFC 8291 limit (${byteLength} > ${MAX_WEBPUSH_PLAINTEXT_BYTES} plaintext bytes)`,
			);
		}
		return { payloadStr: payload, byteLength, truncated: false };
	}

	if (payload.mode === 'encrypted') {
		const payloadStr = JSON.stringify(payload);
		const byteLength = utfenc.encode(payloadStr).byteLength;
		if (byteLength > MAX_WEBPUSH_PLAINTEXT_BYTES) {
			throw new Error(
				`Encrypted Web Push payload exceeds RFC 8291 4096-byte limit (${byteLength} > ${MAX_WEBPUSH_PLAINTEXT_BYTES} plaintext bytes)`,
			);
		}
		return { payloadStr, byteLength, truncated: false };
	}

	const isWrappedPlain = payload.mode === 'plain' && payload.notification && typeof payload.notification === 'object';
	const working: Record<string, unknown> = isWrappedPlain
		? { ...payload, notification: normalizePlainNotificationObject(payload.notification as Record<string, unknown>) }
		: normalizePlainNotificationObject(payload);
	const notifRef = isWrappedPlain ? (working.notification as Record<string, unknown>) : working;

	let payloadStr = JSON.stringify(working);
	let byteLength = utfenc.encode(payloadStr).byteLength;
	if (byteLength <= MAX_WEBPUSH_PLAINTEXT_BYTES) {
		return { payloadStr, byteLength, truncated: false };
	}

	// Step 1: Try truncating notification.body to fit within the RFC 8291 plaintext budget
	if (typeof notifRef.body === 'string' && notifRef.body.length > 0) {
		const withoutBody = { ...notifRef, body: '' };
		if (isWrappedPlain) working.notification = withoutBody;
		const baseBytes = utfenc.encode(JSON.stringify(isWrappedPlain ? working : withoutBody)).byteLength;
		const remaining = MAX_WEBPUSH_PLAINTEXT_BYTES - baseBytes;
		if (remaining > 0) {
			// Account for JSON escaping overhead conservatively by iterating if needed
			let budget = remaining;
			while (budget >= 0) {
				withoutBody.body = truncateUtf8ToBytes(notifRef.body, budget);
				payloadStr = JSON.stringify(isWrappedPlain ? working : withoutBody);
				byteLength = utfenc.encode(payloadStr).byteLength;
				if (byteLength <= MAX_WEBPUSH_PLAINTEXT_BYTES) {
					return { payloadStr, byteLength, truncated: true };
				}
				const overflow = byteLength - MAX_WEBPUSH_PLAINTEXT_BYTES;
				budget -= Math.max(overflow, 4);
			}
		}
		if (isWrappedPlain) working.notification = notifRef;
	}

	// Step 2: Drop non-essential presentation fields and retry body truncation
	const stripped: Record<string, unknown> = { ...notifRef };
	delete stripped.icon;
	delete stripped.badge;
	delete stripped.image;
	delete stripped.actions;
	if (isWrappedPlain) working.notification = stripped;
	if (typeof stripped.body === 'string') {
		const origBody = stripped.body;
		stripped.body = '';
		const baseBytes = utfenc.encode(JSON.stringify(isWrappedPlain ? working : stripped)).byteLength;
		const remaining = MAX_WEBPUSH_PLAINTEXT_BYTES - baseBytes;
		if (remaining >= 0) {
			let budget = remaining;
			while (budget >= 0) {
				stripped.body = truncateUtf8ToBytes(origBody, budget);
				payloadStr = JSON.stringify(isWrappedPlain ? working : stripped);
				byteLength = utfenc.encode(payloadStr).byteLength;
				if (byteLength <= MAX_WEBPUSH_PLAINTEXT_BYTES) {
					return { payloadStr, byteLength, truncated: true };
				}
				const overflow = byteLength - MAX_WEBPUSH_PLAINTEXT_BYTES;
				budget -= Math.max(overflow, 4);
			}
		}
	}

	payloadStr = JSON.stringify(isWrappedPlain ? working : stripped);
	byteLength = utfenc.encode(payloadStr).byteLength;
	if (byteLength <= MAX_WEBPUSH_PLAINTEXT_BYTES) {
		return { payloadStr, byteLength, truncated: true };
	}

	throw new Error(
		`Web Push payload exceeds RFC 8291 4096-byte limit even after truncation (${byteLength} > ${MAX_WEBPUSH_PLAINTEXT_BYTES} plaintext bytes)`,
	);
}

/**
 * Decodes either standard Base64 or URL-safe Base64 (with or without padding).
 */
export function decodeBase64Flexible(input: string): Uint8Array {
	const cleaned = input.trim().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	return decodeBase64Url(cleaned);
}

/**
 * Generates a fresh P-256 ECDSA VAPID keypair.
 */
export async function generateVapidKeys(): Promise<VapidKeys> {
	const keyPair = await crypto.subtle.generateKey(
		{ name: 'ECDSA', namedCurve: 'P-256' },
		true,
		['sign', 'verify'],
	);
	const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
	const jwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
	return {
		publicKeyB64Url: encodeBase64Url(rawPub),
		privateKey: keyPair.privateKey,
		publicKey: keyPair.publicKey,
		jwk,
	};
}

/**
 * Imports a previously generated VAPID keypair from JWK and Base64URL public key.
 */
export async function importVapidKeys(jwk: JsonWebKey, publicKeyB64Url: string): Promise<VapidKeys> {
	const privateKey = await crypto.subtle.importKey(
		'jwk',
		jwk,
		{ name: 'ECDSA', namedCurve: 'P-256' },
		false,
		['sign'],
	);
	const rawPub = decodeBase64Flexible(publicKeyB64Url);
	const publicKey = await crypto.subtle.importKey(
		'raw',
		rawPub as unknown as BufferSource,
		{ name: 'ECDSA', namedCurve: 'P-256' },
		true,
		['verify'],
	);
	return {
		publicKeyB64Url: encodeBase64Url(rawPub),
		privateKey,
		publicKey,
		jwk,
	};
}

/**
 * Loads existing VAPID keys from the SQLite server_config table, or generates and persists new ones.
 */
export async function getOrCreateVapidKeys(db: Datastore): Promise<VapidKeys> {
	const existingJwkStr = db.getServerConfig('vapid_jwk');
	const existingPubStr = db.getServerConfig('vapid_public_key');
	if (existingJwkStr && existingPubStr) {
		try {
			const jwk = JSON.parse(existingJwkStr) as JsonWebKey;
			return await importVapidKeys(jwk, existingPubStr);
		} catch (e) {
			console.warn('Failed to load stored VAPID keys, regenerating:', e);
		}
	}
	const keys = await generateVapidKeys();
	db.transaction(() => {
		db.setServerConfig('vapid_jwk', JSON.stringify(keys.jwk));
		db.setServerConfig('vapid_public_key', keys.publicKeyB64Url);
	});
	return keys;
}

/**
 * Creates an RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<pubKey>`).
 */
export async function createVapidAuthHeader(
	endpointUrl: string,
	vapidKeys: VapidKeys,
	subject = 'mailto:noreply@example.com',
	expSeconds?: number,
): Promise<{ authorization: string; jwt: string }> {
	const parsed = new URL(endpointUrl);
	const audience = `${parsed.protocol}//${parsed.host}`;
	const exp = expSeconds ?? (Math.floor(Date.now() / 1000) + 12 * 3600);

	const headerB64 = encodeBase64Url(utfenc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
	const payloadB64 = encodeBase64Url(utfenc.encode(JSON.stringify({ aud: audience, exp, sub: subject })));
	const signingInput = `${headerB64}.${payloadB64}`;

	const sigBytes = new Uint8Array(
		await crypto.subtle.sign(
			{ name: 'ECDSA', hash: 'SHA-256' },
			vapidKeys.privateKey,
			utfenc.encode(signingInput),
		),
	);
	const jwt = `${signingInput}.${encodeBase64Url(sigBytes)}`;
	return {
		authorization: `vapid t=${jwt}, k=${vapidKeys.publicKeyB64Url}`,
		jwt,
	};
}

/**
 * Encrypts a UTF-8 or binary payload according to RFC 8291 (Web Push Message Encryption)
 * using the `aes128gcm` content encoding (RFC 8188).
 */
export async function encryptWebPushPayload(
	plaintext: Uint8Array | string,
	clientP256dhB64: string,
	clientAuthB64: string,
): Promise<Uint8Array> {
	const plainBytes = typeof plaintext === 'string' ? utfenc.encode(plaintext) : plaintext;
	if (plainBytes.byteLength > MAX_WEBPUSH_PLAINTEXT_BYTES) {
		throw new Error(
			`Web Push plaintext payload (${plainBytes.byteLength} bytes) exceeds RFC 8291 maximum of ${MAX_WEBPUSH_PLAINTEXT_BYTES} bytes (${MAX_WEBPUSH_ENCRYPTED_BYTES} bytes encrypted)`,
		);
	}
	const uaPublic = decodeBase64Flexible(clientP256dhB64);
	const authSecret = decodeBase64Flexible(clientAuthB64);

	if (uaPublic.byteLength !== 65 || uaPublic[0] !== 0x04) {
		throw new Error('Invalid p256dh public key: expected 65-byte uncompressed P-256 point');
	}
	if (authSecret.byteLength !== 16) {
		throw new Error('Invalid auth secret: expected 16 bytes');
	}

	// 1. Import subscriber's P-256 public key for ECDH
	const uaPublicKey = await crypto.subtle.importKey(
		'raw',
		uaPublic as unknown as BufferSource,
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		[],
	);

	// 2. Generate ephemeral server ECDH P-256 keypair
	const asKeyPair = await crypto.subtle.generateKey(
		{ name: 'ECDH', namedCurve: 'P-256' },
		true,
		['deriveBits'],
	);
	const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));

	// 3. Compute 32-byte ECDH shared secret
	const ecdhSecret = await crypto.subtle.deriveBits(
		{ name: 'ECDH', public: uaPublicKey },
		asKeyPair.privateKey,
		256,
	);

	// 4. Derive 32-byte IKM via HKDF-SHA-256 with salt = authSecret and info = "WebPush: info\0" || ua_public || as_public
	const infoPrefix = utfenc.encode('WebPush: info\0');
	const keyInfo = new Uint8Array(infoPrefix.byteLength + uaPublic.byteLength + asPublic.byteLength);
	keyInfo.set(infoPrefix, 0);
	keyInfo.set(uaPublic, infoPrefix.byteLength);
	keyInfo.set(asPublic, infoPrefix.byteLength + uaPublic.byteLength);

	const ecdhHkdfKey = await crypto.subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits']);
	const ikm = await crypto.subtle.deriveBits(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: authSecret as unknown as BufferSource,
			info: keyInfo,
		},
		ecdhHkdfKey,
		256,
	);

	// 5. Generate 16-byte random salt and derive CEK (16 bytes) and Nonce (12 bytes)
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const ikmKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey', 'deriveBits']);

	const cekInfo = utfenc.encode('Content-Encoding: aes128gcm\0');
	const cek = await crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt, info: cekInfo },
		ikmKey,
		{ name: 'AES-GCM', length: 128 },
		false,
		['encrypt'],
	);

	const nonceInfo = utfenc.encode('Content-Encoding: nonce\0');
	const nonce = new Uint8Array(
		await crypto.subtle.deriveBits(
			{ name: 'HKDF', hash: 'SHA-256', salt, info: nonceInfo },
			ikmKey,
			96,
		),
	);

	// 6. Append RFC 8188 final record delimiter (0x02) and encrypt with AES-128-GCM
	const paddedPlaintext = new Uint8Array(plainBytes.byteLength + 1);
	paddedPlaintext.set(plainBytes, 0);
	paddedPlaintext[plainBytes.byteLength] = 0x02;

	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: nonce, tagLength: 128 },
			cek,
			paddedPlaintext,
		),
	);

	// 7. Prepend 86-byte aes128gcm header: salt(16) || rs(4, 4096) || idlen(1, 65) || keyid(65)
	const header = new Uint8Array(86);
	header.set(salt, 0);
	new DataView(header.buffer).setUint32(16, 4096, false);
	header[20] = 65;
	header.set(asPublic, 21);

	const packet = new Uint8Array(header.byteLength + ciphertext.byteLength);
	packet.set(header, 0);
	packet.set(ciphertext, header.byteLength);
	return packet;
}

/**
 * Decrypts an RFC 8291 `aes128gcm` Web Push payload (used in unit tests to verify end-to-end compliance).
 */
export async function decryptWebPushPayload(
	packet: Uint8Array,
	uaPrivateKey: CryptoKey,
	uaPublicBytes: Uint8Array,
	authSecretBytes: Uint8Array,
): Promise<string> {
	if (packet.byteLength < 86 + 17) {
		throw new Error('Packet too short to be a valid aes128gcm payload');
	}
	const salt = packet.slice(0, 16);
	const idlen = packet[20];
	if (idlen !== 65) {
		throw new Error(`Unexpected keyid length: ${idlen}`);
	}
	const asPublic = packet.slice(21, 86);
	const ciphertext = packet.slice(86);

	const asPublicKey = await crypto.subtle.importKey(
		'raw',
		asPublic,
		{ name: 'ECDH', namedCurve: 'P-256' },
		false,
		[],
	);

	const ecdhSecret = await crypto.subtle.deriveBits(
		{ name: 'ECDH', public: asPublicKey },
		uaPrivateKey,
		256,
	);

	const infoPrefix = utfenc.encode('WebPush: info\0');
	const keyInfo = new Uint8Array(infoPrefix.byteLength + uaPublicBytes.byteLength + asPublic.byteLength);
	keyInfo.set(infoPrefix, 0);
	keyInfo.set(uaPublicBytes, infoPrefix.byteLength);
	keyInfo.set(asPublic, infoPrefix.byteLength + uaPublicBytes.byteLength);

	const ecdhHkdfKey = await crypto.subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits']);
	const ikm = await crypto.subtle.deriveBits(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: authSecretBytes as unknown as BufferSource,
			info: keyInfo,
		},
		ecdhHkdfKey,
		256,
	);

	const ikmKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey', 'deriveBits']);
	const cek = await crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt, info: utfenc.encode('Content-Encoding: aes128gcm\0') },
		ikmKey,
		{ name: 'AES-GCM', length: 128 },
		false,
		['decrypt'],
	);
	const nonce = new Uint8Array(
		await crypto.subtle.deriveBits(
			{ name: 'HKDF', hash: 'SHA-256', salt, info: utfenc.encode('Content-Encoding: nonce\0') },
			ikmKey,
			96,
		),
	);

	const decryptedPadded = new Uint8Array(
		await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: nonce, tagLength: 128 },
			cek,
			ciphertext,
		),
	);

	// Strip trailing 0x00 padding bytes and verify 0x02 delimiter
	let end = decryptedPadded.byteLength - 1;
	while (end >= 0 && decryptedPadded[end] === 0x00) {
		end--;
	}
	if (end < 0 || decryptedPadded[end] !== 0x02) {
		throw new Error('Missing 0x02 record delimiter in decrypted payload');
	}
	return utfdec.decode(decryptedPadded.slice(0, end));
}

export type PushDeliveryResult = {
	endpoint: string;
	ok: boolean;
	status: number;
	expired: boolean;
};

/**
 * Sends an encrypted Web Push message to a single subscription endpoint.
 */
export async function sendWebPushNotification(
	sub: Pick<PushSubscriptionRow, 'endpoint' | 'p256dh' | 'auth'>,
	payload: Record<string, unknown> | string,
	vapidKeys: VapidKeys,
	options: {
		subject?: string;
		ttlSeconds?: number;
		urgency?: 'very-low' | 'low' | 'normal' | 'high';
		fetchFn?: typeof fetch;
		resolveDnsFn?: DnsResolverFn;
		timeoutMs?: number;
	} = {},
): Promise<PushDeliveryResult> {
	const parsedEndpoint = await validatePublicEndpointUrl(sub.endpoint, {
		resolveDnsFn: options.resolveDnsFn,
		skipDns: Boolean(options.fetchFn && !options.resolveDnsFn),
	});
	const { payloadStr } = validateAndPrepareWebPushPayload(payload);
	const body = await encryptWebPushPayload(payloadStr, sub.p256dh, sub.auth);
	const { authorization } = await createVapidAuthHeader(
		sub.endpoint,
		vapidKeys,
		options.subject ?? 'mailto:noreply@example.com',
	);

	const fetchImpl = options.fetchFn ?? fetch;
	const timeoutMs = options.timeoutMs ?? 10_000;
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), timeoutMs);
	let resp: Response;
	try {
		resp = await fetchImpl(sub.endpoint, {
			method: 'POST',
			headers: {
				'Authorization': authorization,
				'Content-Encoding': 'aes128gcm',
				'Content-Type': 'application/octet-stream',
				'Content-Length': body.byteLength.toString(),
				'TTL': String(options.ttlSeconds ?? 86400),
				'Urgency': options.urgency ?? 'normal',
			},
			body: body as unknown as BodyInit,
			redirect: 'manual',
			signal: ac.signal,
		});

		if (!resp.ok) {
			const errText = await readCappedText(resp.body, 512);
			// deno-lint-ignore no-control-regex
			const safeErrText = errText.replace(/[\r\n\x00-\x1f\x7f]/g, ' ');
			console.warn(`Web Push delivery failed (${resp.status}) for ${parsedEndpoint.origin}: ${safeErrText}`);
		} else {
			await resp.body?.cancel().catch(() => {});
		}
	} finally {
		clearTimeout(timer);
	}

	const expired = resp.status === 404 || resp.status === 410;
	return {
		endpoint: sub.endpoint,
		ok: resp.ok,
		status: resp.status,
		expired,
	};
}

/**
 * Sends a Web Push payload to all subscriptions for a wiki (or a specific target endpoint),
 * automatically pruning expired (404/410) subscriptions from SQLite.
 */
export async function broadcastWikiPush(
	db: Datastore,
	token: string,
	payload: Record<string, unknown> | string,
	vapidKeys: VapidKeys,
	options: {
		targetEndpoint?: string | null;
		subject?: string;
		ttlSeconds?: number;
		urgency?: 'very-low' | 'low' | 'normal' | 'high';
		fetchFn?: typeof fetch;
		resolveDnsFn?: DnsResolverFn;
		timeoutMs?: number;
	} = {},
): Promise<{ sent: number; failed: number; pruned: number }> {
	const allSubs = db.listPushSubscriptions(token);
	const subs = options.targetEndpoint ? allSubs.filter((s) => s.endpoint === options.targetEndpoint) : allSubs;

	let sent = 0;
	let failed = 0;
	let pruned = 0;

	const BATCH_SIZE = 8;
	for (let i = 0; i < subs.length; i += BATCH_SIZE) {
		const batch = subs.slice(i, i + BATCH_SIZE);
		await Promise.all(
			batch.map(async (sub) => {
				try {
					const res = await sendWebPushNotification(sub, payload, vapidKeys, options);
					if (res.ok) {
						sent++;
					} else {
						failed++;
						if (res.expired) {
							db.deletePushSubscription(token, sub.endpoint);
							pruned++;
						}
					}
				} catch (_e) {
					failed++;
				}
			}),
		);
	}

	return { sent, failed, pruned };
}
