/**
 * Device Identity, Device Registration & Management, Authenticated Server RPC,
 * and Zero-Knowledge Encrypted Share Links (`src/client/pwa/devices-sharing.ts`).
 */

import { b64dec, b64enc, b64encSync } from '../shared/encoding.ts';
import {
	type DeviceIdentity,
	FetchError,
	getTw,
	KNOWN_ERRORS,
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

export function ensureLocalDeviceIdentity(host: PwaStorageHost): DeviceIdentity {
	if (host._localDeviceIdentity) return host._localDeviceIdentity;
	const key = deviceStorageKey(host);
	const legacyKey = `tiddlypwa-device:${location.pathname}`;
	let stored: DeviceIdentity | null = null;
	let migratedFromLegacy = false;
	try {
		let raw = localStorage.getItem(key);
		if (!raw && legacyKey !== key) {
			raw = localStorage.getItem(legacyKey);
			if (raw) migratedFromLegacy = true;
		}
		if (raw) {
			const parsed = JSON.parse(raw) as Partial<DeviceIdentity>;
			if (
				parsed && typeof parsed.deviceId === 'string' && parsed.deviceId.length >= 16 &&
				typeof parsed.deviceSecret === 'string' && parsed.deviceSecret.length >= 32
			) {
				stored = {
					deviceId: parsed.deviceId,
					deviceSecret: parsed.deviceSecret,
					deviceName: parsed.deviceName || parsed.name || parsed.platform || 'Web Browser',
					platform: parsed.platform || detectDefaultDevicePlatform(),
				};
				if (migratedFromLegacy) {
					try {
						localStorage.setItem(key, JSON.stringify(stored));
					} catch (_e) {
						// ignore storage quota errors
					}
				}
			}
		}
	} catch (_e) {
		stored = null;
	}
	if (!stored) {
		const idBytes = new Uint8Array(16);
		const secBytes = new Uint8Array(32);
		crypto.getRandomValues(idBytes);
		crypto.getRandomValues(secBytes);
		const toB64Url = (u8: Uint8Array) => b64encSync(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
		const platform = detectDefaultDevicePlatform();
		stored = {
			deviceId: toB64Url(idBytes),
			deviceSecret: toB64Url(secBytes),
			deviceName: platform,
			platform,
		};
		try {
			localStorage.setItem(key, JSON.stringify(stored));
		} catch (_e) {
			// ignore storage quota errors
		}
	}
	host._localDeviceIdentity = stored;
	if (host.wiki) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceId', text: stored.deviceId });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceName', text: stored.deviceName || stored.deviceId });
	}
	return stored;
}

export function getDeviceAuthHeaders(host: PwaStorageHost): Record<string, string> {
	const id = ensureLocalDeviceIdentity(host);
	return {
		'X-TiddlyPWA-Device-Id': id.deviceId,
		'X-TiddlyPWA-Device-Secret': id.deviceSecret,
	};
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

export function handleDeviceRevoked(host: PwaStorageHost): void {
	host.deviceRevoked = true;
	host.stopRealtimeMonitor('disabled');
	if (host.wiki) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text:
				'This device has been revoked (EDEVICEREVOKED). Sync and realtime updates are stopped. Clear site data or re-pair to enroll a new device.',
		});
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWASyncError',
			text: KNOWN_ERRORS.EDEVICEREVOKED,
		});
	}
	host.updateSyncUiStatus?.({ state: 'error', error: KNOWN_ERRORS.EDEVICEREVOKED });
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
	const inFlight = host._deviceRegisterPromises.get(serverKey);
	if (inFlight) return await inFlight;
	const promise = (async () => {
		const id = ensureLocalDeviceIdentity(host);
		const { encMetaIv, encMetaCt } = await encryptDeviceMeta(
			host,
			id.deviceName || id.platform || 'Web Browser',
			id.platform || detectDefaultDevicePlatform(),
		);
		const pairingTicket = host._pendingPairingTicket || undefined;
		await rpcToServer(host, server, {
			op: 'device_register',
			deviceId: id.deviceId,
			deviceSecret: id.deviceSecret,
			...(pairingTicket ? { pairingTicket } : {}),
			...(encMetaIv && encMetaCt ? { encMetaIv, encMetaCt } : {}),
		});
		if (pairingTicket) {
			host._pendingPairingTicket = null;
		}
		host._registeredDeviceServers.add(serverKey);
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
	retriedDeviceAuth = false,
): Promise<Record<string, unknown>> {
	if (!server || !host.mackey) {
		throw new Error('Sync server or encryption keys not ready');
	}
	if (payload?.op !== 'device_register') {
		await ensureDeviceRegistered(host, server);
	}
	const authcode = await b64enc(await host.titlehash(server.token));
	let resp: Response;
	try {
		resp = await fetch(server.url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...(host.browserToken ? { 'X-Client-Id': host.browserToken } : {}),
				...getDeviceAuthHeaders(host),
			},
			body: JSON.stringify({
				tiddlypwa: 1,
				token: server.token,
				authcode,
				...payload,
			}),
		});
	} catch (e) {
		throw new FetchError(e);
	}
	const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
	if (!resp.ok) {
		const errCode = typeof json?.error === 'string'
			? json.error
			: (resp.status === 426 ? 'EUPGRADEREQUIRED' : `HTTP_${resp.status}`);
		if (resp.status === 426 || errCode === 'EUPGRADEREQUIRED') {
			handleUpgradeRequired(host);
		} else if (errCode === 'EDEVICEREVOKED') {
			const serverKey = host.getServerSyncKey(server);
			if (
				payload?.op !== 'device_register' && !retriedDeviceAuth && host._registeredDeviceServers?.has(serverKey)
			) {
				host._registeredDeviceServers.delete(serverKey);
				await ensureDeviceRegistered(host, server);
				return await rpcToServer(host, server, payload, true);
			}
			handleDeviceRevoked(host);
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

export async function ensureInitialKeyEnvelopeUploaded(
	host: PwaStorageHost,
	server: PrimarySyncServerRecord,
): Promise<void> {
	if (!server || !host.keyEnvelope || host.keyEnvelopeVersion || !host.mackey) return;
	try {
		const res = await rpcToServer(host, server, {
			op: 'update_key_envelope',
			keyEnvelope: host.keyEnvelope,
			expectedVersion: 0,
		});
		if (typeof res?.keyEnvelopeVersion === 'number') {
			host.keyEnvelopeVersion = res.keyEnvelopeVersion;
			await host.saveMetadata();
			host.reflectCryptoStatus();
		}
	} catch (e) {
		const rpcErr = e as { status?: number } | null;
		if (rpcErr?.status === 409) {
			return;
		}
		throw e;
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
		const currentId = ensureLocalDeviceIdentity(host).deviceId;
		for (const oldTitle of host.wiki.getTiddlersWithTag('$:/temp/TiddlyPWADeviceItem')) {
			host.wiki.deleteTiddler(oldTitle);
		}
		const devices = Array.isArray(res.devices) ? (res.devices as Array<Record<string, unknown>>) : [];
		for (const dev of devices) {
			const devId = String(dev.deviceId || '');
			const meta = await decryptDeviceMeta(
				host,
				typeof dev.encMetaIv === 'string' ? dev.encMetaIv : null,
				typeof dev.encMetaCt === 'string' ? dev.encMetaCt : null,
			);
			const displayName = meta?.name || devId;
			const platform = meta?.platform || '';
			const lastSeen = typeof dev.lastSeenAt === 'number' && dev.lastSeenAt > 0
				? new Date(dev.lastSeenAt).toISOString()
				: '';
			host.wiki.addTiddler({
				title: `$:/temp/TiddlyPWADeviceItem/${devId}`,
				tags: '$:/temp/TiddlyPWADeviceItem',
				'device-id': devId,
				'device-name': displayName,
				'device-platform': platform,
				'device-online': dev.isOnline ? 'yes' : 'no',
				'device-last-seen': lastSeen,
				'device-revoked': dev.revokedAt ? 'yes' : 'no',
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
	const id = ensureLocalDeviceIdentity(host);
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
				localStorage.setItem(deviceStorageKey(), JSON.stringify(id));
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

export async function revokeDevice(host: PwaStorageHost, targetDeviceId: string): Promise<void> {
	const server = await host.getPrimarySyncServer();
	if (!server || !targetDeviceId) return;
	try {
		await rpcToServer(host, server, {
			op: 'device_revoke',
			targetDeviceId,
		});
		if (targetDeviceId === ensureLocalDeviceIdentity(host).deviceId) {
			handleDeviceRevoked(host);
			return;
		}
		await refreshDevicesList(host);
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Revoked device ${targetDeviceId}. Active SSE stream closed and future syncs blocked.`,
		});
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
	const shares = await shareLinkMod.listShareLinks({
		rpcRequest: (payload: Record<string, unknown>) => rpcToServer(host, server, payload),
		shareMetaKey: host.shareMetaKey,
	});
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
	await shareLinkMod.revokeShareLink({
		rpcRequest: (payload: Record<string, unknown>) => rpcToServer(host, server, payload),
		shareId,
	});
	await refreshShareLinks(host, shareLinkMod).catch(() => {});
}
