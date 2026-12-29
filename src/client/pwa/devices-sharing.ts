/**
 * Device Identity, Device Registration & Management, Authenticated Server RPC,
 * and Zero-Knowledge Encrypted Share Links (`src/client/pwa/devices-sharing.ts`).
 */

import {
	buildDeviceProofHeader,
	buildVaultAdminProofHeader,
	deriveVaultAdminKeyB64,
	generateDeviceKeyPair,
} from '../crypto/device-proof.ts';
import * as cryptoEnvelope from '../shared/crypto_envelope.ts';
import type { KeyEnvelopeV2 } from '../shared/crypto_envelope.ts';
import { b64dec, b64enc, b64encSync } from '../shared/encoding.ts';
import {
	type DeviceIdentity,
	FetchError,
	getDeviceRevokedStorageKey,
	getTw,
	KNOWN_ERRORS,
	LOCKED_REASON_SESSION_KEY,
	type PwaStorageHost,
	utfenc,
} from '../shared/runtime.ts';
import type { PrimarySyncServerRecord } from '../storage/idb-store.ts';
import type { Tw5Tiddler } from '../tw5/tw5-bridge.ts';

export interface ShareLinkModLike {
	createShareLink: (opts: Record<string, unknown>) => Promise<{ shareUrl: string; [key: string]: unknown }>;
	listShareLinks: (opts: Record<string, unknown>) => Promise<
		Array<{ shareId: string; title?: string; expiresAt?: number; maxViews?: number | null; viewCount?: number }>
	>;
	revokeShareLink: (opts: Record<string, unknown>) => Promise<unknown>;
	deriveShareMetaKey?: (basekey: CryptoKey) => Promise<CryptoKey>;
}

export function deviceStorageKey(host?: PwaStorageHost): string {
	const scopePath = host?.getScopePath?.() || location.pathname;
	return `tiddlypwa-device:${scopePath}`;
}

export function detectDefaultDevicePlatform(): string {
	const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
	const os = /Android/i.test(ua)
		? 'Android'
		: /iPhone|iPad|iPod/i.test(ua)
		? 'iOS'
		: /Mac OS X/i.test(ua)
		? 'macOS'
		: /Windows/i.test(ua)
		? 'Windows'
		: /Linux/i.test(ua)
		? 'Linux'
		: 'Web';
	const browser = /Edg\//i.test(ua)
		? 'Edge'
		: /Firefox\//i.test(ua)
		? 'Firefox'
		: /Chrome\//i.test(ua)
		? 'Chrome'
		: /Safari\//i.test(ua)
		? 'Safari'
		: 'Browser';
	return `${browser} on ${os}`;
}

export function updateServerClockOffset(host: PwaStorageHost, resp: Response): void {
	const raw = resp.headers?.get?.('x-server-time');
	if (!raw) return;
	const serverMs = Number(raw);
	if (Number.isFinite(serverMs) && serverMs > 1_000_000_000_000) {
		host._serverClockOffsetMs = serverMs - Date.now();
	}
}

export async function ensureLocalDeviceIdentity(host: PwaStorageHost): Promise<DeviceIdentity> {
	if (host._localDeviceIdentity) return host._localDeviceIdentity;
	let stored: DeviceIdentity | null = null;
	try {
		const rec = await host.store?.getDevice?.();
		if (
			rec &&
			typeof rec.deviceId === 'string' && rec.deviceId.length >= 16 &&
			typeof rec.publicKeySpkiB64 === 'string' && rec.publicKeySpkiB64.length >= 64 &&
			rec.keyPair?.privateKey && rec.keyPair?.publicKey
		) {
			stored = {
				deviceId: rec.deviceId,
				keyPair: rec.keyPair,
				publicKeySpkiB64: rec.publicKeySpkiB64,
				deviceName: rec.deviceName || rec.platform || 'Web Browser',
				platform: rec.platform || detectDefaultDevicePlatform(),
				createdAt: rec.createdAt || Date.now(),
			};
		}
	} catch (_e) {
		stored = null;
	}
	if (!stored) {
		const idBytes = new Uint8Array(16);
		crypto.getRandomValues(idBytes);
		const toB64Url = (u8: Uint8Array) => b64encSync(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
		const platform = detectDefaultDevicePlatform();
		const { keyPair, publicKeySpkiB64 } = await generateDeviceKeyPair();
		stored = {
			deviceId: toB64Url(idBytes),
			keyPair,
			publicKeySpkiB64,
			deviceName: platform,
			platform,
			createdAt: Date.now(),
		};
		try {
			await host.store?.putDevice?.({
				deviceId: stored.deviceId,
				keyPair: stored.keyPair,
				publicKeySpkiB64: stored.publicKeySpkiB64,
				deviceName: stored.deviceName || platform,
				platform: stored.platform,
				createdAt: typeof stored.createdAt === 'number' ? stored.createdAt : Date.now(),
			});
		} catch (e) {
			console.warn('Could not persist ECDSA device identity to IDB (using in-memory identity):', e);
		}
		// Clean up legacy plaintext localStorage device secrets on cutover
		try {
			const scopePath = host.getScopePath?.() || location.pathname;
			for (const p of new Set([scopePath, location.pathname])) {
				globalThis.localStorage?.removeItem(`tiddlypwa-device:${p}`);
			}
		} catch (_e) {
			// ignore storage errors
		}
	}
	host._localDeviceIdentity = stored;
	if (host.wiki) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceId', text: stored.deviceId });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceName', text: stored.deviceName || stored.deviceId });
	}
	return stored;
}

export async function buildSignedDeviceHeaders(
	host: PwaStorageHost,
	opts: {
		method: string;
		url: string;
		op: string;
		bodyStr?: string;
		stepUpDek?: Uint8Array<ArrayBuffer> | null;
	},
): Promise<Record<string, string>> {
	const id = host._localDeviceIdentity || (await ensureLocalDeviceIdentity(host));
	const pathname = new URL(opts.url, typeof location !== 'undefined' ? location.href : 'https://localhost').pathname;
	const { header, claims } = await buildDeviceProofHeader(id, {
		method: opts.method,
		pathname,
		op: opts.op,
		bodyStr: opts.bodyStr,
		clockOffsetMs: host._serverClockOffsetMs || 0,
	});
	const headers: Record<string, string> = {
		'X-TiddlyPWA-Device-Id': id.deviceId,
		'X-TiddlyPWA-Device-Proof': header,
	};
	if (opts.stepUpDek) {
		const adminKeyB64 = await deriveVaultAdminKeyB64(opts.stepUpDek);
		headers['X-TiddlyPWA-Vault-Admin-Proof'] = await buildVaultAdminProofHeader(adminKeyB64, claims);
	}
	return headers;
}

export async function encryptDeviceMeta(
	host: PwaStorageHost,
	name: string,
	platform: string,
): Promise<{ encMetaIv: string | null; encMetaCt: string | null }> {
	if (!host.deviceMetaKey) return { encMetaIv: null, encMetaCt: null };
	const iv = new Uint8Array(12);
	crypto.getRandomValues(iv);
	const plaintext = utfenc.encode(JSON.stringify({ name: String(name || ''), platform: String(platform || '') }));
	const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, host.deviceMetaKey, plaintext);
	return {
		encMetaIv: await b64enc(iv),
		encMetaCt: await b64enc(new Uint8Array(ctBuf)),
	};
}

export async function decryptDeviceMeta(
	host: PwaStorageHost,
	ivB64?: string | null,
	ctB64?: string | null,
): Promise<{ name: string; platform: string } | null> {
	if (!host.deviceMetaKey || !ivB64 || !ctB64) return null;
	try {
		const iv = b64dec(ivB64);
		const ct = b64dec(ctB64);
		const ptBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, host.deviceMetaKey, ct);
		const parsed = JSON.parse(new TextDecoder('utf-8').decode(ptBuf)) as { name?: unknown; platform?: unknown };
		if (parsed && typeof parsed === 'object') {
			return {
				name: typeof parsed.name === 'string' ? parsed.name : '',
				platform: typeof parsed.platform === 'string' ? parsed.platform : '',
			};
		}
	} catch (_e) {
		// ignore decryption failure
	}
	return null;
}

export function handleUpgradeRequired(host: PwaStorageHost): void {
	host.stopRealtimeMonitor('paused');
	try {
		if (typeof navigator !== 'undefined' && navigator.serviceWorker?.getRegistration) {
			navigator.serviceWorker.getRegistration().then((reg) => reg?.update?.()).catch(() => {});
		}
	} catch (_e) {
		// ignore SW update errors
	}
	if (host.wiki) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAAppUpdateRequired', text: 'yes' });
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'App update required to sync with this server (EUPGRADEREQUIRED). Reload to apply the latest version.',
		});
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWASyncError',
			text: KNOWN_ERRORS.EUPGRADEREQUIRED,
		});
	}
	host.updateSyncUiStatus?.({ state: 'error', error: KNOWN_ERRORS.EUPGRADEREQUIRED });
}

function clearRevokedKeyMaterial(host: PwaStorageHost): void {
	if (host.basebits instanceof Uint8Array) {
		host.basebits.fill(0);
	}
	host.basebits = undefined;
	host.enckeys = undefined;
	host.mackey = undefined;
	host.pushKey = null;
	host.deviceMetaKey = null;
	host.shareMetaKey = null;
	host.watcherSignKey = null;
	host.watcherPubKeyB64 = null;
	host.biometricSession = null;
}

export async function clearLocalDeviceIdentity(host: PwaStorageHost): Promise<void> {
	host._localDeviceIdentity = undefined;
	host._registeredDeviceServers?.clear();
	try {
		await host.store?.clearDevice?.();
	} catch (_e) {
		// ignore device store clear errors
	}
}

export async function rotateLocalDeviceIdentity(host: PwaStorageHost): Promise<DeviceIdentity> {
	await clearLocalDeviceIdentity(host);
	return await ensureLocalDeviceIdentity(host);
}

export function clearDeviceRevokedFlags(host: PwaStorageHost): void {
	host.deviceRevoked = false;
	const scopePath = host.getScopePath?.() || (typeof location !== 'undefined' ? location.pathname : '/');
	try {
		globalThis.localStorage?.removeItem(getDeviceRevokedStorageKey(scopePath));
	} catch (_e) {
		// ignore localStorage errors
	}
	try {
		const lockKey = `${LOCKED_REASON_SESSION_KEY}:${scopePath || '/'}`;
		if (globalThis.sessionStorage?.getItem(lockKey) === 'revoked') {
			globalThis.sessionStorage.removeItem(lockKey);
		}
	} catch (_e) {
		// ignore sessionStorage errors
	}
}

export async function handleDeviceRevoked(
	host: PwaStorageHost,
	opts: { wipeRequested?: boolean } = {},
): Promise<void> {
	const wipeRequested = Boolean(opts.wipeRequested);
	host.deviceRevoked = true;
	host.ready = false;
	host.stopRealtimeMonitor('disabled');
	// Permanently revoked device IDs can never be re-registered on the server; clear the dead
	// identity so this browser generates a fresh ECDSA P-256 identity when re-pairing.
	await clearLocalDeviceIdentity(host);
	try {
		const scopePath = host.getScopePath?.() || location.pathname;
		globalThis.localStorage?.setItem(getDeviceRevokedStorageKey(scopePath), '1');
	} catch (_e) {
		// ignore localStorage errors
	}
	try {
		await host.clearSessionRecord?.();
	} catch (_e) {
		// ignore session clear errors
	}
	try {
		const pushDb = await host.openPushDb?.();
		if (pushDb) {
			try {
				await new Promise<void>((resolve) => {
					const tx = pushDb.transaction('state', 'readwrite');
					tx.objectStore('state').delete('pushKey');
					tx.oncomplete = () => resolve();
					tx.onerror = () => resolve();
				});
			} finally {
				pushDb.close();
			}
		}
	} catch (_e) {
		// ignore push DB clear errors
	}
	try {
		if (typeof navigator !== 'undefined' && navigator.serviceWorker?.getRegistration) {
			const reg = await navigator.serviceWorker.getRegistration();
			const sub = await reg?.pushManager?.getSubscription?.();
			if (sub) await sub.unsubscribe().catch(() => {});
		}
	} catch (_e) {
		// ignore PushManager unsubscribe errors
	}
	if (wipeRequested) {
		const scopePath = host.getScopePath?.() || location.pathname;
		try {
			if (host.db) {
				const stores = ['tiddlers', 'blobs', 'syncserver', 'metadata'].filter((s) =>
					host.db!.objectStoreNames.contains(s)
				);
				if (stores.length > 0) {
					await new Promise<void>((resolve) => {
						const tx = host.db!.transaction(stores, 'readwrite');
						for (const s of stores) tx.objectStore(s).clear();
						tx.oncomplete = () => resolve();
						tx.onerror = () => resolve();
					});
				}
			}
		} catch (_e) {
			// ignore local cache wipe error
		}
		if (host.store) {
			host.store.dirtyCount = 0;
			host.store.oversizedCount = 0;
			host.store.trashCount = 0;
			host.store.trashBytes = 0;
			host.store.countersHydrated = false;
		}
		await Promise.all([
			host.deleteDatabaseSafe?.(`tiddlypwa-plugins:${scopePath}`),
			host.deleteDatabaseSafe?.(`tiddlypwa-capture:${scopePath}`),
		]).catch(() => {});
		// Zero keys before lockVault so lockVault skips persisting drafts into the wiped IDB.
		clearRevokedKeyMaterial(host);
	} else {
		host.biometricSession = null;
	}
	host.broadcastTabEvent?.({ type: 'session-updated', remembered: false, biometric: false });
	if (host.wiki) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'no' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrustedDevice', text: 'no' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'no' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: 'no' });
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: wipeRequested
				? 'This device has been revoked and its local cached notes were wiped (EDEVICEREVOKED). Re-pair to enroll a new device.'
				: 'This device has been revoked (EDEVICEREVOKED). Session cleared and sync stopped. Local encrypted notes were preserved.',
		});
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWASyncError',
			text: KNOWN_ERRORS.EDEVICEREVOKED,
		});
	}
	host.updateSyncUiStatus?.({ state: 'error', error: KNOWN_ERRORS.EDEVICEREVOKED });
	if (typeof host.lockVault === 'function') {
		try {
			await host.lockVault({ reason: 'revoked' });
		} finally {
			clearRevokedKeyMaterial(host);
		}
	} else {
		clearRevokedKeyMaterial(host);
		host.broadcastTabEvent?.({ type: 'vault-locked', reason: 'revoked' });
	}
}

const reenrollRequiredServers = new WeakMap<PwaStorageHost, Set<string>>();
let pageTeardownInProgress = false;

if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function') {
	try {
		globalThis.addEventListener('pagehide', () => {
			pageTeardownInProgress = true;
		});
		globalThis.addEventListener('beforeunload', () => {
			pageTeardownInProgress = true;
		});
		globalThis.addEventListener('pageshow', () => {
			pageTeardownInProgress = false;
		});
	} catch (_e) {
		// Ignore restricted global event target errors
	}
}

function isTeardownInProgress(host: PwaStorageHost): boolean {
	return pageTeardownInProgress || Boolean((host as unknown as { _isReloading?: boolean })._isReloading);
}

function isAbortLikeNetworkError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const e = err as { name?: unknown; message?: unknown };
	if (e.name === 'AbortError') return true;
	if (typeof e.message === 'string') {
		const msg = e.message.toLowerCase();
		if (
			msg.includes('load failed') ||
			msg.includes('cancelled') ||
			msg.includes('canceled') ||
			msg.includes('aborted') ||
			msg.includes('networkerror')
		) {
			return true;
		}
	}
	return false;
}

export function handleDevicePairingRequired(
	host: PwaStorageHost,
	server?: PrimarySyncServerRecord | null,
	reason: 'EPAIRINGREQUIRED' | 'EDEVICEUNREGISTERED' = 'EDEVICEUNREGISTERED',
): void {
	if (server) {
		const serverKey = host.getServerSyncKey(server);
		host._registeredDeviceServers?.delete(serverKey);
		let set = reenrollRequiredServers.get(host);
		if (!set) {
			set = new Set();
			reenrollRequiredServers.set(host, set);
		}
		set.add(serverKey);
	}
	host.stopRealtimeMonitor?.('paused');
	const knownMsg = KNOWN_ERRORS[reason] || KNOWN_ERRORS.EDEVICEUNREGISTERED;
	const notice =
		'This browser needs approval from a signed-in device before it can sync. Use "Pair This Browser" below or open a one-time Pair Link from the Server Admin Panel.';
	if (host.wiki) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: notice });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncError', text: knownMsg });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceReenrollRequired', text: 'yes' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceReenrollReason', text: reason });
	}
	host.updateSyncUiStatus?.({ state: 'error', error: knownMsg });
}

export function handleDeviceUnregistered(
	host: PwaStorageHost,
	server?: PrimarySyncServerRecord | null,
): void {
	handleDevicePairingRequired(host, server, 'EDEVICEUNREGISTERED');
}

export function clearDeviceReenrollBlock(
	host: PwaStorageHost,
	server?: PrimarySyncServerRecord | null,
	opts: { markRegistered?: boolean } = {},
): void {
	if (server) {
		const serverKey = host.getServerSyncKey(server);
		reenrollRequiredServers.get(host)?.delete(serverKey);
		if (opts.markRegistered) {
			if (!host._registeredDeviceServers) host._registeredDeviceServers = new Set();
			host._registeredDeviceServers.add(serverKey);
			clearDeviceRevokedFlags(host);
		}
	}
	if (host.wiki) {
		host.wiki.deleteTiddler('$:/status/TiddlyPWADeviceReenrollRequired');
		host.wiki.deleteTiddler('$:/status/TiddlyPWADeviceReenrollReason');
		host.wiki.deleteTiddler('$:/status/TiddlyPWASyncError');
	}
}

export async function ensureDeviceRegistered(
	host: PwaStorageHost,
	server: PrimarySyncServerRecord,
): Promise<void> {
	if (!server || !host.mackey || host.deviceRevoked) return;
	if (!host._registeredDeviceServers) host._registeredDeviceServers = new Set();
	if (!host._deviceRegisterPromises) host._deviceRegisterPromises = new Map();
	const serverKey = host.getServerSyncKey(server);
	if (host._registeredDeviceServers.has(serverKey)) return;
	const blockedServers = reenrollRequiredServers.get(host);
	if (blockedServers?.has(serverKey)) {
		if (host._pendingPairingTicket) {
			blockedServers.delete(serverKey);
		} else {
			const err = new Error(KNOWN_ERRORS.EDEVICEUNREGISTERED) as Error & { code?: string; status?: number };
			err.code = 'EDEVICEUNREGISTERED';
			err.status = 403;
			throw err;
		}
	}
	const inFlight = host._deviceRegisterPromises.get(serverKey);
	if (inFlight) return await inFlight;
	const promise = (async () => {
		let id = await ensureLocalDeviceIdentity(host);
		const pairingTicket = host._pendingPairingTicket || undefined;
		const vaultAdminKey = host.basebits ? await deriveVaultAdminKeyB64(host.basebits) : undefined;
		const registerWithIdentity = async (
			devId: DeviceIdentity,
			suppressRevoke: boolean,
		): Promise<void> => {
			const { encMetaIv, encMetaCt } = await encryptDeviceMeta(
				host,
				devId.deviceName || devId.platform || 'Web Browser',
				devId.platform || detectDefaultDevicePlatform(),
			);
			await rpcToServer(
				host,
				server,
				{
					op: 'device_register',
					deviceId: devId.deviceId,
					publicKey: devId.publicKeySpkiB64,
					...(vaultAdminKey ? { vaultAdminKey } : {}),
					...(pairingTicket ? { pairingTicket } : {}),
					...(encMetaIv && encMetaCt ? { encMetaIv, encMetaCt } : {}),
				},
				suppressRevoke ? { suppressRevokeOnDeviceRegister: true } : {},
			);
		};
		try {
			await registerWithIdentity(id, Boolean(pairingTicket));
		} catch (e) {
			const err = e as { code?: string } | null;
			if (pairingTicket && err?.code === 'EDEVICEREVOKED') {
				// Server rejects revoked device_id before consuming pairingTicket; rotate to a fresh identity and retry once.
				id = await rotateLocalDeviceIdentity(host);
				await registerWithIdentity(id, false);
			} else {
				throw e;
			}
		}
		if (pairingTicket) {
			host._pendingPairingTicket = null;
		}
		reenrollRequiredServers.get(host)?.delete(serverKey);
		if (host.wiki) {
			host.wiki.deleteTiddler?.('$:/status/TiddlyPWADeviceReenrollRequired');
			host.wiki.deleteTiddler?.('$:/status/TiddlyPWADeviceReenrollReason');
			host.wiki.deleteTiddler?.('$:/status/TiddlyPWASyncError');
		}
		host._registeredDeviceServers.add(serverKey);
		clearDeviceRevokedFlags(host);
	})();
	host._deviceRegisterPromises.set(serverKey, promise);
	try {
		await promise;
	} finally {
		host._deviceRegisterPromises.delete(serverKey);
	}
}

export async function rpcToServer(
	host: PwaStorageHost,
	server: PrimarySyncServerRecord,
	payload: Record<string, unknown>,
	optsOrRetried:
		| boolean
		| {
			retriedDeviceAuth?: boolean;
			retriedTimeSync?: boolean;
			retriedReplay?: boolean;
			suppressRevokeOnDeviceRegister?: boolean;
			stepUpDek?: Uint8Array<ArrayBuffer> | null;
		} = {},
): Promise<Record<string, unknown>> {
	const opts = typeof optsOrRetried === 'boolean' ? { retriedDeviceAuth: optsOrRetried } : (optsOrRetried || {});
	if (!server || !host.mackey) {
		throw new Error('Sync server or encryption keys not ready');
	}
	const op = String(payload?.op || '');
	if (op !== 'device_register') {
		await ensureDeviceRegistered(host, server);
	}
	const authcode = await b64enc(await host.titlehash(server.token));
	const bodyObj: Record<string, unknown> = {
		tiddlypwa: 1,
		token: server.token,
		authcode,
		...payload,
	};
	if (opts.stepUpDek && bodyObj.vaultAdminKey === undefined) {
		bodyObj.vaultAdminKey = await deriveVaultAdminKeyB64(opts.stepUpDek);
	}
	const bodyStr = JSON.stringify(bodyObj);
	const signedHeaders = await buildSignedDeviceHeaders(host, {
		method: 'POST',
		url: server.url,
		op,
		bodyStr,
		stepUpDek: opts.stepUpDek,
	});
	let resp: Response;
	try {
		resp = await fetch(server.url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...(host.browserToken ? { 'X-Client-Id': host.browserToken } : {}),
				...signedHeaders,
			},
			body: bodyStr,
		});
	} catch (e) {
		if (isTeardownInProgress(host) && isAbortLikeNetworkError(e)) {
			return { ok: false, aborted: true };
		}
		throw new FetchError(e);
	}
	updateServerClockOffset(host, resp);
	const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
	if (!resp.ok) {
		const errCode = typeof json?.error === 'string'
			? json.error
			: (resp.status === 426 ? 'EUPGRADEREQUIRED' : `HTTP_${resp.status}`);
		if (resp.status === 426 || errCode === 'EUPGRADEREQUIRED') {
			handleUpgradeRequired(host);
		} else if (errCode === 'ETIMESYNC' && !opts.retriedTimeSync) {
			return await rpcToServer(host, server, payload, { ...opts, retriedTimeSync: true });
		} else if (resp.status === 401 && errCode === 'EREPLAY' && !opts.retriedReplay) {
			return await rpcToServer(host, server, payload, { ...opts, retriedReplay: true });
		} else if (errCode === 'EPAIRINGREQUIRED') {
			handleDevicePairingRequired(host, server, 'EPAIRINGREQUIRED');
		} else if (errCode === 'EDEVICEUNREGISTERED') {
			handleDevicePairingRequired(host, server, 'EDEVICEUNREGISTERED');
		} else if (errCode === 'EDEVICEREVOKED') {
			const suppressForTicketRegister = op === 'device_register' &&
				Boolean(payload?.pairingTicket) &&
				Boolean(opts.suppressRevokeOnDeviceRegister);
			if (!suppressForTicketRegister) {
				await handleDeviceRevoked(host, { wipeRequested: Boolean(json?.wipeRequested) });
			}
		}
		const err = new Error(KNOWN_ERRORS[errCode] || errCode) as Error & {
			code?: string;
			status?: number;
			data?: Record<string, unknown>;
		};
		err.code = errCode;
		err.status = resp.status;
		err.data = json;
		throw err;
	}
	return json;
}

const inFlightInitialKeyEnvelopeUploads = new WeakMap<PwaStorageHost, Map<string, Promise<void>>>();

export async function ensureInitialKeyEnvelopeUploaded(
	host: PwaStorageHost,
	server: PrimarySyncServerRecord,
): Promise<void> {
	if (!server || !host.keyEnvelope || host.keyEnvelopeVersion || !host.mackey || !host.basebits) return;
	const serverKey = typeof host.getServerSyncKey === 'function'
		? host.getServerSyncKey(server)
		: `${server.url}\0${server.token}`;
	let hostInFlight = inFlightInitialKeyEnvelopeUploads.get(host);
	if (!hostInFlight) {
		hostInFlight = new Map();
		inFlightInitialKeyEnvelopeUploads.set(host, hostInFlight);
	}
	const existing = hostInFlight.get(serverKey);
	if (existing) {
		return await existing;
	}
	const envelopeToUpload = host.keyEnvelope;
	const stepUpDek = host.basebits;
	const uploadPromise = (async () => {
		try {
			const res = typeof host.rpcToServer === 'function'
				? await host.rpcToServer(
					server,
					{
						op: 'update_key_envelope',
						keyEnvelope: envelopeToUpload,
						expectedVersion: 0,
					},
					{ stepUpDek },
				)
				: await rpcToServer(
					host,
					server,
					{
						op: 'update_key_envelope',
						keyEnvelope: envelopeToUpload,
						expectedVersion: 0,
					},
					{ stepUpDek },
				);
			if (typeof res?.keyEnvelopeVersion === 'number') {
				host.keyEnvelopeVersion = res.keyEnvelopeVersion;
				await host.saveMetadata();
				host.reflectCryptoStatus();
			}
		} catch (e) {
			const rpcErr = e as
				| { status?: number; data?: { keyEnvelope?: KeyEnvelopeV2; keyEnvelopeVersion?: number } }
				| null;
			if (rpcErr?.status === 409) {
				const conflictData = rpcErr.data || {};
				if (
					conflictData.keyEnvelope &&
					cryptoEnvelope.validateEnvelopeStructure(conflictData.keyEnvelope).valid &&
					typeof conflictData.keyEnvelopeVersion === 'number'
				) {
					host.keyEnvelope = conflictData.keyEnvelope;
					host.keyEnvelopeVersion = conflictData.keyEnvelopeVersion;
					host.salt = b64dec(conflictData.keyEnvelope.passphraseSlot.salt);
					await host.saveMetadata();
					host.reflectCryptoStatus();
				}
				return;
			}
			throw e;
		}
	})();
	hostInFlight.set(serverKey, uploadPromise);
	try {
		await uploadPromise;
	} finally {
		hostInFlight.delete(serverKey);
		if (hostInFlight.size === 0) {
			inFlightInitialKeyEnvelopeUploads.delete(host);
		}
	}
}

export async function refreshDevicesList(host: PwaStorageHost): Promise<void> {
	const server = await host.getPrimarySyncServer();
	if (!server) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: 'No sync server configured.' });
		return;
	}
	if (typeof navigator !== 'undefined' && navigator.onLine === false) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesOffline', text: 'yes' });
		return;
	}
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesOffline', text: 'no' });
	try {
		await ensureDeviceRegistered(host, server);
		const res = await rpcToServer(host, server, { op: 'device_list' });
		const currentId = (await ensureLocalDeviceIdentity(host)).deviceId;
		for (const oldTitle of host.wiki.getTiddlersWithTag('$:/temp/TiddlyPWADeviceItem')) {
			host.wiki.deleteTiddler(oldTitle);
		}
		const devices = Array.isArray(res.devices) ? (res.devices as Array<Record<string, unknown>>) : [];
		const nowMs = Date.now();
		const staleThresholdMs = 90 * 24 * 60 * 60 * 1000;
		for (const dev of devices) {
			const devId = String(dev.deviceId || '');
			const meta = await decryptDeviceMeta(
				host,
				typeof dev.encMetaIv === 'string' ? dev.encMetaIv : null,
				typeof dev.encMetaCt === 'string' ? dev.encMetaCt : null,
			);
			const displayName = meta?.name || devId;
			const platform = meta?.platform || '';
			const lastSeenMs = typeof dev.lastSeenAt === 'number' && dev.lastSeenAt > 0 ? dev.lastSeenAt : 0;
			const lastSeen = lastSeenMs > 0 ? new Date(lastSeenMs).toISOString() : '';
			const isStale = Boolean(!dev.revokedAt && lastSeenMs > 0 && (nowMs - lastSeenMs) > staleThresholdMs);
			host.wiki.addTiddler({
				title: `$:/temp/TiddlyPWADeviceItem/${devId}`,
				tags: '$:/temp/TiddlyPWADeviceItem',
				'device-id': devId,
				'device-name': displayName,
				'device-platform': platform,
				'device-online': dev.isOnline ? 'yes' : 'no',
				'device-last-seen': lastSeen,
				'device-stale': isStale ? 'yes' : 'no',
				'device-revoked': dev.revokedAt ? 'yes' : 'no',
				'device-wipe-requested': dev.wipeRequested ? 'yes' : 'no',
				'device-is-current': devId === currentId ? 'yes' : 'no',
				'device-has-push': dev.hasPush ? 'yes' : 'no',
			});
			if (devId === currentId && meta?.name && host._localDeviceIdentity) {
				host._localDeviceIdentity.deviceName = meta.name;
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceName', text: meta.name });
			}
		}
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: '' });
	} catch (e) {
		const err = e as { message?: string } | null;
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Failed to load devices: ${err?.message || String(e)}`,
		});
	}
}

export async function renameDevice(host: PwaStorageHost, targetDeviceId?: string): Promise<void> {
	const server = await host.getPrimarySyncServer();
	if (!server) return;
	const newName = (host.wiki.getTiddlerText('$:/temp/TiddlyPWADeviceRenameInput', '') || '').trim();
	if (!newName) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: 'Enter a device name first.' });
		return;
	}
	if (!host.deviceMetaKey) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text:
				'Device encryption key is missing from this older remembered session. Lock and unlock once with your passphrase (then re-enable Remember Password) to upgrade your session keys.',
		});
		return;
	}
	const id = await ensureLocalDeviceIdentity(host);
	const targetId = targetDeviceId || id.deviceId;
	const platform = id.platform || detectDefaultDevicePlatform();
	const { encMetaIv, encMetaCt } = await encryptDeviceMeta(host, newName, platform);
	try {
		await ensureDeviceRegistered(host, server);
		await rpcToServer(host, server, {
			op: 'device_rename',
			targetDeviceId: targetId,
			encMetaIv,
			encMetaCt,
		});
		if (targetId === id.deviceId) {
			id.deviceName = newName;
			try {
				await host.store?.putDevice?.({
					deviceId: id.deviceId,
					keyPair: id.keyPair,
					publicKeySpkiB64: id.publicKeySpkiB64,
					deviceName: id.deviceName,
					platform: id.platform,
					createdAt: typeof id.createdAt === 'number' ? id.createdAt : Date.now(),
				});
			} catch (_e) {
				// ignore
			}
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceName', text: newName });
		}
		host.wiki.deleteTiddler('$:/temp/TiddlyPWADeviceRenameInput');
		await refreshDevicesList(host);
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: `Device renamed to "${newName}".` });
	} catch (e) {
		const err = e as { message?: string } | null;
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Failed to rename device: ${err?.message || String(e)}`,
		});
	}
}

export async function revokeDevice(
	host: PwaStorageHost,
	targetDeviceId: string,
	opts: { wipeRequested?: boolean } = {},
): Promise<void> {
	const server = await host.getPrimarySyncServer();
	if (!server || !targetDeviceId) return;
	const wipeRequested = Boolean(opts.wipeRequested);
	const currentId = (await ensureLocalDeviceIdentity(host)).deviceId;
	const needsStepUp = wipeRequested || targetDeviceId !== currentId;
	const doRevoke = async (stepUpDek?: Uint8Array<ArrayBuffer> | null) => {
		await rpcToServer(
			host,
			server,
			{
				op: 'device_revoke',
				targetDeviceId,
				...(wipeRequested ? { wipeRequested: true } : {}),
			},
			stepUpDek ? { stepUpDek } : {},
		);
		if (targetDeviceId === currentId) {
			await handleDeviceRevoked(host, { wipeRequested });
			return;
		}
		await refreshDevicesList(host);
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: wipeRequested
				? `Revoked device ${targetDeviceId} with Remote Wipe requested. Cached notes will be wiped when it next opens online.`
				: `Revoked device ${targetDeviceId}. Active SSE stream closed and future syncs blocked.`,
		});
	};
	try {
		if (needsStepUp) {
			if (!host.withStepUpBasebits) {
				host.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text: wipeRequested
						? 'Step-up verification is required for Revoke & Remote Wipe.'
						: 'Step-up verification is required to revoke another device.',
				});
				return;
			}
			const ran = await host.withStepUpBasebits(
				wipeRequested ? 'revoke and remotely wipe this device' : 'revoke another device',
				async (dek) => await doRevoke(dek),
			);
			if (ran === null) {
				host.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text: wipeRequested ? 'Revoke & Remote Wipe cancelled.' : 'Device revocation cancelled.',
				});
			}
			return;
		}
		await doRevoke();
	} catch (e) {
		const err = e as { message?: string } | null;
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Failed to revoke device: ${err?.message || String(e)}`,
		});
	}
}

export function buildShareBaseUrl(server: PrimarySyncServerRecord): string {
	const parsed = new URL(server.url, document.location.href);
	parsed.search = '';
	parsed.hash = '';
	const token = typeof server.token === 'string' ? server.token : '';
	const halftoken = token.length >= 2 ? token.slice(0, Math.floor(token.length / 2)) : '';
	const dupSuffix = halftoken ? `/${halftoken}/tid.dly` : '';
	if (dupSuffix && parsed.pathname.endsWith(dupSuffix)) {
		parsed.pathname = parsed.pathname.slice(0, -dupSuffix.length);
	} else if (parsed.pathname.endsWith('/tid.dly')) {
		parsed.pathname = parsed.pathname.slice(0, -'/tid.dly'.length);
	}
	return parsed.href.replace(/\/+$/, '');
}

export async function openShareDialog(
	host: PwaStorageHost,
	shareLinkMod: ShareLinkModLike | null,
	title: string,
): Promise<void> {
	if (!title) return;
	const $tw = getTw();
	host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareTarget', text: title });
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAShareUrl');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAShareError');
	if (!host.wiki.tiddlerExists('$:/temp/TiddlyPWAShareTtl')) {
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareTtl', text: '604800' });
	}
	if (!host.wiki.tiddlerExists('$:/temp/TiddlyPWAShareMaxViews')) {
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareMaxViews', text: '' });
	}
	$tw.modal.display('$:/plugins/mblackman/tiddlypwa/share-dialog');
	await refreshShareLinks(host, shareLinkMod).catch(() => {});
}

export async function createEncryptedShare(
	host: PwaStorageHost,
	shareLinkMod: ShareLinkModLike | null,
	params: { title?: string; ttlSeconds?: number | string; maxViews?: number | string | null; includeTags?: boolean } =
		{},
): Promise<{ shareUrl: string; [key: string]: unknown } | null> {
	if (!shareLinkMod) {
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareError', text: 'Share module unavailable.' });
		return null;
	}
	const server = await host.getPrimarySyncServer();
	if (!server) {
		host.wiki.addTiddler({
			title: '$:/temp/TiddlyPWAShareError',
			text: 'Configure a sync server first to create encrypted share links.',
		});
		return null;
	}
	const targetTitle = params.title || host.wiki.getTiddlerText('$:/temp/TiddlyPWAShareTarget', '').trim();
	const tiddler: Tw5Tiddler | undefined = targetTitle ? host.wiki.getTiddler(targetTitle) : undefined;
	if (!tiddler) {
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareError', text: 'Tiddler not found.' });
		return null;
	}
	const rawTtl = params.ttlSeconds ?? host.wiki.getTiddlerText('$:/temp/TiddlyPWAShareTtl', '604800');
	const ttlSeconds = Number(rawTtl) || 604800;
	const rawMaxViews = params.maxViews !== undefined
		? params.maxViews
		: host.wiki.getTiddlerText('$:/temp/TiddlyPWAShareMaxViews', '').trim();
	const maxViews = rawMaxViews !== '' && rawMaxViews !== null && rawMaxViews !== undefined ? Number(rawMaxViews) : null;
	const includeTags = params.includeTags !== undefined
		? Boolean(params.includeTags)
		: host.wiki.getTiddlerText('$:/temp/TiddlyPWAShareIncludeTags', 'no').trim() === 'yes';

	try {
		host.wiki.deleteTiddler('$:/temp/TiddlyPWAShareError');
		const result = await shareLinkMod.createShareLink({
			rpcRequest: (payload: Record<string, unknown>) => rpcToServer(host, server, payload),
			tiddler,
			wiki: host.wiki,
			shareMetaKey: host.shareMetaKey,
			baseUrl: buildShareBaseUrl(server),
			ttlSeconds,
			maxViews: maxViews !== null && Number.isFinite(maxViews) && maxViews > 0 ? maxViews : null,
			includeTags,
		});
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAShareUrl', text: result.shareUrl });
		await refreshShareLinks(host, shareLinkMod).catch(() => {});
		return result;
	} catch (e) {
		const err = e as { message?: string } | null;
		host.wiki.addTiddler({
			title: '$:/temp/TiddlyPWAShareError',
			text: `Failed to create share link: ${err?.message || String(e)}`,
		});
		return null;
	}
}

export async function refreshShareLinks(
	host: PwaStorageHost,
	shareLinkMod: ShareLinkModLike | null,
): Promise<Array<Record<string, unknown>>> {
	if (!shareLinkMod) return [];
	const server = await host.getPrimarySyncServer();
	if (!server) return [];
	let shares: Array<{
		shareId: string;
		title?: string;
		expiresAt?: number;
		maxViews?: number | null;
		viewCount?: number;
	}>;
	try {
		shares = await shareLinkMod.listShareLinks({
			rpcRequest: (payload: Record<string, unknown>) => rpcToServer(host, server, payload),
			shareMetaKey: host.shareMetaKey,
		});
	} catch (e) {
		if (isTeardownInProgress(host) || isAbortLikeNetworkError(e)) {
			return [];
		}
		throw e;
	}
	for (const oldTitle of host.wiki.getTiddlersWithTag('$:/temp/TiddlyPWAShareItem')) {
		host.wiki.deleteTiddler(oldTitle);
	}
	for (const s of shares) {
		host.wiki.addTiddler({
			title: `$:/temp/TiddlyPWAShareItem/${s.shareId}`,
			tags: '$:/temp/TiddlyPWAShareItem',
			'share-id': s.shareId,
			'share-title': s.title || '(Encrypted)',
			'share-expires': s.expiresAt ? new Date(s.expiresAt).toISOString() : '',
			'share-views': s.maxViews ? `${s.viewCount}/${s.maxViews}` : String(s.viewCount ?? 0),
		});
	}
	return shares;
}

export async function revokeEncryptedShare(
	host: PwaStorageHost,
	shareLinkMod: ShareLinkModLike | null,
	shareId: string,
): Promise<void> {
	if (!shareLinkMod || !shareId) return;
	const server = await host.getPrimarySyncServer();
	if (!server) return;
	try {
		await shareLinkMod.revokeShareLink({
			rpcRequest: (payload: Record<string, unknown>) => rpcToServer(host, server, payload),
			shareId,
		});
	} catch (e) {
		if (isTeardownInProgress(host) || isAbortLikeNetworkError(e)) {
			return;
		}
		throw e;
	}
	await refreshShareLinks(host, shareLinkMod).catch(() => {});
}
