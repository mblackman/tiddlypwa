/// <reference lib="webworker" />
import { b64dec } from '../shared/encoding.ts';
import {
	buildNotificationOptions,
	DEFAULT_NOTIFICATION_ICON,
	DEFAULT_SNOOZE_MINUTES,
	resolveNotificationClick,
} from '../shared/push_actions.ts';
import {
	MAX_FILE_BYTES as MAX_CAPTURE_FILE_BYTES,
	MAX_ITEMS as MAX_CAPTURE_ITEMS,
	MAX_TOTAL_BYTES as MAX_CAPTURE_TOTAL_BYTES,
	stageCaptureItem,
	type StagedCaptureFile,
} from '../shared/capture_store.ts';

declare const self: ServiceWorkerGlobalScope & {
	TiddlyPWACaptureStore?: {
		stageCaptureItem?: typeof stageCaptureItem;
	};
	__tiddlypwaProtocolUpgradeRebroadcastDelayMs?: number;
};

export const SW_PROTOCOL_VERSION = 3;

interface SwPersistentMeta {
	protocolVersion: number;
	activeAppEtag: string | null;
	cacheWriteGen: Record<string, number>;
	updatedAt: number;
}

interface BadgeState {
	unreadPushCount: number;
	conflictCount: number;
	unsyncedCount: number;
	enabled: boolean;
	includeUnsynced: boolean;
	badgeCount: number;
}

interface BadgePatch {
	incrementUnreadPush?: number;
	decrementUnreadPush?: number;
	clearUnreadPush?: boolean;
	conflictCount?: number;
	unsyncedCount?: number;
	enabled?: boolean;
	includeUnsynced?: boolean;
	skipApply?: boolean;
}

const SCOPE_HREF = new URL('.', self.registration ? self.registration.scope : self.location.href).href;
const SCOPE_PATH = new URL(SCOPE_HREF).pathname;
const CACHE = `tiddlypwa:v2:${SCOPE_PATH}`;
const SW_META_KEY = 'swMeta';

const DEFAULT_SW_META: SwPersistentMeta = {
	protocolVersion: SW_PROTOCOL_VERSION,
	activeAppEtag: null,
	cacheWriteGen: {},
	updatedAt: 0,
};

let cachedSwMeta: SwPersistentMeta = { ...DEFAULT_SW_META, cacheWriteGen: {} };
let swMetaLoaded = false;
const clientsOnCurrentProtocol = new Set<string>();
const MAX_TRACKED_PROTOCOL_CLIENTS = 200;

function markClientOnCurrentProtocol(clientId: string | undefined | null): void {
	if (!clientId) return;
	if (clientsOnCurrentProtocol.size >= MAX_TRACKED_PROTOCOL_CLIENTS && !clientsOnCurrentProtocol.has(clientId)) {
		const oldest = clientsOnCurrentProtocol.values().next().value;
		if (oldest !== undefined) clientsOnCurrentProtocol.delete(oldest);
	}
	clientsOnCurrentProtocol.add(clientId);
}

function isDocumentRequest(req: Request): boolean {
	if (req.mode === 'navigate' || req.destination === 'document') return true;
	const accept = req.headers?.get?.('accept') || '';
	if (accept.includes('text/html')) return true;
	try {
		const u = new URL(req.url);
		return u.pathname.endsWith('.html') || u.pathname === SCOPE_PATH;
	} catch (_e) {
		return false;
	}
}

function stripWeakEtag(x: string | null | undefined): string | null {
	return x ? (x.startsWith('W/') ? x.slice(2) : x) : null;
}

function etagCoreHash(etag: string | null | undefined): string | null {
	const stripped = stripWeakEtag(etag);
	if (!stripped) return null;
	return stripped.replace(/^"|"$/g, '').replace(/-(?:b|x)$/, '');
}

function cacheKeyFor(req: Request | string): Request {
	const u = new URL(typeof req === 'string' ? req : req.url);
	return new Request(u.origin + u.pathname, { method: 'GET' });
}

function getPushDbName(): string {
	const scopeUrl = new URL('.', self.registration ? self.registration.scope : self.location.href);
	return `tiddlypwa-push:${scopeUrl.pathname}`;
}

function openPushDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(getPushDbName(), 1);
		req.onupgradeneeded = (evt) => {
			const db = (evt.target as IDBOpenDBRequest).result;
			if (!db.objectStoreNames.contains('state')) {
				db.createObjectStore('state');
			}
		};
		req.onsuccess = (evt) => {
			const db = (evt.target as IDBOpenDBRequest).result;
			db.onversionchange = () => {
				try {
					db.close();
				} catch (_e) {
					// ignore
				}
			};
			resolve(db);
		};
		req.onerror = (evt) => reject((evt.target as IDBOpenDBRequest).error);
	});
}

async function readPushState(key: string): Promise<unknown> {
	const db = await openPushDb();
	try {
		return await new Promise((resolve, reject) => {
			const txn = db.transaction('state', 'readonly');
			const req = txn.objectStore('state').get(key);
			req.onsuccess = (evt) => resolve((evt.target as IDBRequest).result);
			req.onerror = (evt) => reject((evt.target as IDBRequest).error);
		});
	} finally {
		db.close();
	}
}

function normalizeSwMeta(raw: unknown): SwPersistentMeta {
	if (!raw || typeof raw !== 'object') {
		return { ...DEFAULT_SW_META, cacheWriteGen: {} };
	}
	const rec = raw as Partial<SwPersistentMeta>;
	const genMap: Record<string, number> = {};
	if (rec.cacheWriteGen && typeof rec.cacheWriteGen === 'object') {
		for (const [k, v] of Object.entries(rec.cacheWriteGen)) {
			if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
				genMap[k] = Math.floor(v);
			}
		}
	}
	return {
		protocolVersion: typeof rec.protocolVersion === 'number' && Number.isFinite(rec.protocolVersion)
			? rec.protocolVersion
			: SW_PROTOCOL_VERSION,
		activeAppEtag: typeof rec.activeAppEtag === 'string' ? rec.activeAppEtag : null,
		cacheWriteGen: genMap,
		updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
	};
}

async function loadSwMeta(): Promise<SwPersistentMeta> {
	if (swMetaLoaded) return cachedSwMeta;
	try {
		const raw = await readPushState(SW_META_KEY);
		if (raw && typeof raw === 'object') {
			cachedSwMeta = normalizeSwMeta(raw);
		}
	} catch (_e) {
		// Fall back to in-memory meta when IDB is unavailable
	}
	swMetaLoaded = true;
	return cachedSwMeta;
}

async function persistSwMeta(
	updater: (prev: SwPersistentMeta) => SwPersistentMeta,
): Promise<SwPersistentMeta> {
	let next = updater(cachedSwMeta);
	try {
		const db = await openPushDb();
		try {
			await new Promise<void>((resolve, reject) => {
				const txn = db.transaction('state', 'readwrite');
				const store = txn.objectStore('state');
				const getReq = store.get(SW_META_KEY);
				getReq.onsuccess = () => {
					const stored = getReq.result ? normalizeSwMeta(getReq.result) : cachedSwMeta;
					next = updater(stored);
					store.put(next, SW_META_KEY);
				};
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			db.close();
		}
	} catch (_e) {
		// Keep in-memory meta if IDB is unavailable
	}
	cachedSwMeta = next;
	swMetaLoaded = true;
	return next;
}

async function getCacheWriteGen(keyUrl: string): Promise<number> {
	const meta = await loadSwMeta();
	return meta.cacheWriteGen[keyUrl] || 0;
}

async function bumpCacheWriteGen(keyUrl: string): Promise<number> {
	let nextGen = 0;
	await persistSwMeta((prev) => {
		nextGen = (prev.cacheWriteGen[keyUrl] || 0) + 1;
		return {
			...prev,
			cacheWriteGen: { ...prev.cacheWriteGen, [keyUrl]: nextGen },
			updatedAt: Date.now(),
		};
	});
	return nextGen;
}

const BADGE_STATE_KEY = 'badgeState';
let swBadgeState: BadgeState = {
	unreadPushCount: 0,
	conflictCount: 0,
	unsyncedCount: 0,
	enabled: true,
	includeUnsynced: false,
	badgeCount: 0,
};

function normalizeBadgeCount(value: unknown): number {
	if (value === undefined || value === null || value === '') return 0;
	const num = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(num) || num <= 0) return 0;
	return Math.floor(num);
}

async function applySwAppBadge(count: number, enabled: boolean): Promise<void> {
	const nav = self.navigator as Navigator & {
		setAppBadge?: (n?: number) => Promise<void>;
		clearAppBadge?: () => Promise<void>;
	};
	if (!nav || typeof nav.setAppBadge !== 'function') return;
	if (typeof nav.userAgent === 'string' && nav.userAgent.includes('HeadlessChrome')) return;
	const effective = enabled ? normalizeBadgeCount(count) : 0;
	try {
		if (effective > 0) {
			await nav.setAppBadge(effective);
		} else if (typeof nav.clearAppBadge === 'function') {
			await nav.clearAppBadge();
		} else {
			await nav.setAppBadge(0);
		}
	} catch (_e) {
		// Ignore platform badging rejections
	}
}

function computeNextSwBadgeState(prev: BadgeState, patch: BadgePatch): BadgeState {
	let unreadPushCount = normalizeBadgeCount(prev.unreadPushCount);
	if (patch.clearUnreadPush) {
		unreadPushCount = 0;
	} else {
		if (patch.incrementUnreadPush) {
			unreadPushCount += normalizeBadgeCount(patch.incrementUnreadPush);
		}
		if (patch.decrementUnreadPush) {
			unreadPushCount = Math.max(0, unreadPushCount - normalizeBadgeCount(patch.decrementUnreadPush));
		}
	}

	const conflictCount = patch.conflictCount !== undefined
		? normalizeBadgeCount(patch.conflictCount)
		: normalizeBadgeCount(prev.conflictCount);
	const unsyncedCount = patch.unsyncedCount !== undefined
		? normalizeBadgeCount(patch.unsyncedCount)
		: normalizeBadgeCount(prev.unsyncedCount);
	const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled !== false;
	const includeUnsynced = patch.includeUnsynced !== undefined
		? Boolean(patch.includeUnsynced)
		: Boolean(prev.includeUnsynced);

	const badgeCount = enabled ? (conflictCount + unreadPushCount + (includeUnsynced ? unsyncedCount : 0)) : 0;

	return { unreadPushCount, conflictCount, unsyncedCount, enabled, includeUnsynced, badgeCount };
}

async function updateSwBadgeState(patch: BadgePatch): Promise<BadgeState> {
	let next = computeNextSwBadgeState(swBadgeState, patch);
	try {
		const db = await openPushDb();
		try {
			await new Promise<void>((resolve, reject) => {
				const txn = db.transaction('state', 'readwrite');
				const store = txn.objectStore('state');
				const getReq = store.get(BADGE_STATE_KEY);
				getReq.onsuccess = () => {
					const stored = getReq.result && typeof getReq.result === 'object'
						? { ...swBadgeState, ...(getReq.result as Partial<BadgeState>) }
						: swBadgeState;
					next = computeNextSwBadgeState(stored, patch);
					store.put(next, BADGE_STATE_KEY);
				};
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			db.close();
		}
	} catch (_e) {
		// Fall back to in-memory state when IndexedDB is unavailable
	}
	swBadgeState = next;
	if (!patch.skipApply) {
		await applySwAppBadge(next.badgeCount, next.enabled);
	}
	return next;
}

async function appendPushQueueItem(
	key: 'pendingClicks' | 'pendingSnoozes',
	item: Record<string, unknown>,
): Promise<void> {
	const db = await openPushDb();
	try {
		await new Promise<void>((resolve, reject) => {
			const txn = db.transaction('state', 'readwrite');
			const store = txn.objectStore('state');
			const getReq = store.get(key);
			getReq.onsuccess = () => {
				const existing = Array.isArray(getReq.result) ? (getReq.result as unknown[]) : [];
				existing.push(item);
				if (existing.length > 50) existing.splice(0, existing.length - 50);
				store.put(existing, key);
			};
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} finally {
		db.close();
	}
}

async function readOptionalPushKey(): Promise<CryptoKey | null> {
	try {
		const record = (await readPushState('pushKey')) as { key?: CryptoKey } | CryptoKey | null;
		const key = record && typeof record === 'object' && 'key' in record ? record.key : record;
		return key && typeof key === 'object' ? (key as CryptoKey) : null;
	} catch (_e) {
		return null;
	}
}

async function decryptPushEnvelope(ivB64: string, ctB64: string): Promise<Record<string, unknown> | null> {
	const pushKey = await readOptionalPushKey();
	if (!pushKey) return null;
	const iv = b64dec(ivB64);
	const ct = b64dec(ctB64);
	const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, pushKey, ct);
	return JSON.parse(new TextDecoder().decode(plainBuf)) as Record<string, unknown>;
}

const DEFAULT_PROTOCOL_UPGRADE_REBROADCAST_DELAY_MS = 1500;
const MAX_PROTOCOL_UPGRADE_REBROADCAST_DELAY_MS = 5000;

function getProtocolUpgradeRebroadcastDelayMs(): number {
	const override = self.__tiddlypwaProtocolUpgradeRebroadcastDelayMs;
	if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
		return Math.min(override, MAX_PROTOCOL_UPGRADE_REBROADCAST_DELAY_MS);
	}
	return DEFAULT_PROTOCOL_UPGRADE_REBROADCAST_DELAY_MS;
}

function scheduleDelayedRefreshBroadcast(
	reason: string,
	delayMs: number,
	excludeClientIds?: ReadonlySet<string>,
): Promise<void> {
	return new Promise<void>((resolve) => {
		const timerId = setTimeout(() => {
			clearTimeout(timerId);
			broadcastToClients({ op: 'refresh', reason }, excludeClientIds)
				.catch(() => {})
				.finally(() => resolve());
		}, delayMs);
	});
}

async function backfillActiveAppEtag(etag: string | null): Promise<void> {
	if (!etag) return;
	const meta = await loadSwMeta();
	if (meta.activeAppEtag === etag) return;
	await persistSwMeta((prev) => (
		prev.activeAppEtag === etag ? prev : {
			...prev,
			activeAppEtag: etag,
			updatedAt: Date.now(),
		}
	));
}

async function broadcastToClients(
	msg: Record<string, unknown>,
	excludeClientIds?: ReadonlySet<string>,
): Promise<void> {
	const payload = { protocolVersion: SW_PROTOCOL_VERSION, ...msg };
	for (const client of await self.clients.matchAll({ includeUncontrolled: true })) {
		if (excludeClientIds && client.id && excludeClientIds.has(client.id)) continue;
		client.postMessage(payload);
	}
}

async function fromNetCaching(
	req: Request,
	cacheResp?: Response | null,
	{ returnResponse = true } = {},
): Promise<Response> {
	const keyReq = cacheKeyFor(req);
	const startGen = await getCacheWriteGen(keyReq.url);
	try {
		const etagOld = cacheResp ? stripWeakEtag(cacheResp.headers.get('etag')) : null;
		let response: Response;
		if (etagOld) {
			response = await fetch(keyReq.url, {
				headers: { 'if-none-match': etagOld },
				cache: 'no-store',
				credentials: 'same-origin',
			});
			if (response.status === 304 && cacheResp) {
				await backfillActiveAppEtag(etagOld);
				return cacheResp;
			}
		} else {
			response = await fetch(keyReq, { cache: 'no-cache', credentials: 'same-origin' });
		}
		if (response.redirected) {
			if (req.mode === 'navigate' && response.url) {
				return Response.redirect(response.url, 302);
			}
			return response;
		}
		if (response.ok) {
			const ctype = response.headers.get('content-type') || '';
			if (
				(req.mode === 'navigate' || req.destination === 'document' || keyReq.url.endsWith('.html')) &&
				!ctype.includes('text/html')
			) {
				return cacheResp || response;
			}
			if ((await getCacheWriteGen(keyReq.url)) !== startGen) {
				return response;
			}
			const etagNew = stripWeakEtag(response.headers.get('etag'));
			const changed = Boolean(cacheResp && etagNew && etagOld && etagNew !== etagOld);
			if (!cacheResp || changed || !etagNew) {
				const cache = await caches.open(CACHE);
				await cache.put(keyReq, returnResponse ? response.clone() : response);
				if (etagNew) {
					await persistSwMeta((prev) => ({
						...prev,
						activeAppEtag: etagNew,
						updatedAt: Date.now(),
					}));
				}
			} else {
				if (etagNew) {
					await backfillActiveAppEtag(etagNew);
				}
				if (!returnResponse) {
					response.body?.cancel?.().catch(() => {});
				}
			}
			if (changed) {
				await broadcastToClients({ op: 'refresh' });
			}
		}
		return response;
	} catch (e) {
		if (cacheResp) return cacheResp;
		throw e;
	}
}

async function fromNetFirst(evt: FetchEvent): Promise<Response> {
	const keyReq = cacheKeyFor(evt.request);
	const myGen = await bumpCacheWriteGen(keyReq.url);
	try {
		const response = await fetch(evt.request.url, { cache: 'no-store', credentials: 'same-origin' });
		if (response.redirected) {
			if (evt.request.mode === 'navigate' && response.url) {
				return Response.redirect(response.url, 302);
			}
			return response;
		}
		if (response.ok) {
			const ctype = response.headers.get('content-type') || '';
			const isHtmlReq = evt.request.mode === 'navigate' ||
				evt.request.destination === 'document' ||
				keyReq.url.endsWith('.html');
			if ((!isHtmlReq || ctype.includes('text/html')) && (await getCacheWriteGen(keyReq.url)) === myGen) {
				const cache = await caches.open(CACHE);
				await cache.put(keyReq, response.clone());
				const etagNew = stripWeakEtag(response.headers.get('etag'));
				if (etagNew) {
					await persistSwMeta((prev) => ({
						...prev,
						activeAppEtag: etagNew,
						updatedAt: Date.now(),
					}));
				}
			}
		}
		return response;
	} catch (e) {
		const cache = await caches.open(CACHE);
		const cached = await cache.match(keyReq);
		if (cached) return cached;
		if (!isDocumentRequest(evt.request)) {
			return new Response(null, { status: 404 });
		}
		throw e;
	}
}

async function fromCache(evt: FetchEvent): Promise<Response> {
	const cache = await caches.open(CACHE);
	const keyReq = cacheKeyFor(evt.request);
	const response = await cache.match(keyReq);
	if (response) {
		const headersOnly = new Response(null, { status: response.status, headers: response.headers });
		evt.waitUntil(fromNetCaching(keyReq, headersOnly, { returnResponse: false }).catch(() => {}));
		return response;
	}
	try {
		return await fromNetCaching(evt.request);
	} catch (e) {
		if (!isDocumentRequest(evt.request)) {
			return new Response(null, { status: 404 });
		}
		throw e;
	}
}

async function handleShareTargetPost(evt: FetchEvent): Promise<Response> {
	const scopeHref = self.registration ? self.registration.scope : new URL('.', self.location.href).href;
	try {
		const formData = await evt.request.formData();
		const title = formData.get('title');
		const text = formData.get('text');
		const sharedUrl = formData.get('url');

		const rawMedia = formData.getAll('media');
		const rawFiles = rawMedia.length > 0 ? rawMedia : formData.getAll('files');
		const files: StagedCaptureFile[] = [];
		for (const entry of rawFiles) {
			if (!entry || typeof entry === 'string' || typeof entry.arrayBuffer !== 'function') continue;
			const size = typeof entry.size === 'number' ? entry.size : 0;
			if (size > MAX_CAPTURE_FILE_BYTES) {
				const err = new Error(`Shared file "${entry.name || 'attachment'}" exceeds 40 MiB limit`) as Error & {
					code?: string;
				};
				err.code = 'ECAPTURE_FILE_TOO_LARGE';
				throw err;
			}
			const buf = await entry.arrayBuffer();
			const bytes = new Uint8Array(buf);
			const mime = typeof entry.type === 'string' && entry.type ? entry.type : 'application/octet-stream';
			files.push({
				name: typeof entry.name === 'string' && entry.name ? entry.name : 'attachment',
				type: mime,
				size: bytes.byteLength,
				blob: typeof Blob !== 'undefined' ? new Blob([bytes], { type: mime }) : undefined,
				data: bytes,
			});
		}

		const pushKey = await readOptionalPushKey();
		const stageFn = self.TiddlyPWACaptureStore?.stageCaptureItem ?? stageCaptureItem;
		const staged = await stageFn(
			{
				source: 'share-target',
				title: typeof title === 'string' ? title : '',
				text: typeof text === 'string' ? text : '',
				url: typeof sharedUrl === 'string' ? sharedUrl : '',
				files,
			},
			{
				scopePathname: SCOPE_PATH,
				indexedDB: typeof indexedDB !== 'undefined' ? indexedDB : undefined,
				crypto: typeof crypto !== 'undefined' ? crypto : undefined,
				pushKey,
				maxItems: MAX_CAPTURE_ITEMS,
				maxTotalBytes: MAX_CAPTURE_TOTAL_BYTES,
				maxFileBytes: MAX_CAPTURE_FILE_BYTES,
			},
		);

		try {
			const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
			for (const client of windowClients) {
				if (evt.clientId && client.id === evt.clientId) continue;
				if (client.url && client.url.startsWith(scopeHref)) {
					client.postMessage({
						protocolVersion: SW_PROTOCOL_VERSION,
						op: 'capture-staged',
						captureId: staged.id,
						source: 'share-target',
					});
				}
			}
		} catch (_e) {
			// Best-effort live notification
		}

		const redirectUrl = new URL(
			`app.html?share-target=2&captureId=${encodeURIComponent(String(staged.id))}`,
			scopeHref,
		).href;
		return Response.redirect(redirectUrl, 303);
	} catch (err) {
		const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
			? err.code
			: 'ECAPTURE_STAGE_FAILED';
		const errorUrl = new URL(
			`app.html?share-target=2&captureError=${encodeURIComponent(code)}`,
			scopeHref,
		).href;
		return Response.redirect(errorUrl, 303);
	}
}

async function handleManifestFetch(evt: FetchEvent): Promise<Response> {
	const keyReq = cacheKeyFor(evt.request);
	const cache = await caches.open(CACHE);
	const cached = (await cache.match(keyReq, { ignoreSearch: true, ignoreVary: true })) ??
		(await cache.match(keyReq.url));
	if (cached) return cached;
	try {
		const resp = await fetch(keyReq, { cache: 'no-cache', credentials: 'same-origin' });
		if (resp.ok) {
			await cache.put(keyReq, resp.clone());
		}
		return resp;
	} catch (_e) {
		const retryCached = (await cache.match(keyReq, { ignoreSearch: true, ignoreVary: true })) ??
			(await cache.match(keyReq.url));
		if (retryCached) return retryCached;
		return new Response(null, { status: 404 });
	}
}

async function updateCachedManifest(manifestPayload: unknown): Promise<void> {
	const jsonStr = typeof manifestPayload === 'string'
		? manifestPayload
		: (manifestPayload && typeof manifestPayload === 'object' ? JSON.stringify(manifestPayload) : '');
	if (!jsonStr) return;
	const scopeHref = self.registration ? self.registration.scope : new URL('.', self.location.href).href;
	const manifestUrl = new URL('manifest.webmanifest', scopeHref).href;
	const keyReq = cacheKeyFor(manifestUrl);
	const cache = await caches.open(CACHE);
	const response = new Response(jsonStr, {
		status: 200,
		headers: {
			'content-type': 'application/manifest+json; charset=utf-8',
			'cache-control': 'no-cache',
			'x-tiddlypwa-manifest': 'local',
		},
	});
	await cache.put(keyReq, response);
}

self.addEventListener('message', (evt) =>
	evt.waitUntil((async () => {
		const data = evt.data as Record<string, unknown> | null;
		if (!data || typeof data !== 'object') return;
		const sourceClientId = evt.source && typeof (evt.source as Client).id === 'string'
			? (evt.source as Client).id
			: null;
		if (data.op === 'skip-waiting') {
			markClientOnCurrentProtocol(sourceClientId);
			if (typeof self.skipWaiting === 'function') {
				await self.skipWaiting();
			}
			if (evt.ports && evt.ports[0]) {
				evt.ports[0].postMessage({ ok: true, protocolVersion: SW_PROTOCOL_VERSION });
			}
			return;
		}
		if (
			typeof data.protocolVersion === 'number' &&
			data.protocolVersion !== SW_PROTOCOL_VERSION
		) {
			if (evt.ports && evt.ports[0]) {
				evt.ports[0].postMessage({
					ok: false,
					error: 'EPROTOCOL_MISMATCH',
					protocolVersion: SW_PROTOCOL_VERSION,
					reloadRequired: true,
				});
			}
			await broadcastToClients({ op: 'refresh', reason: 'protocol-mismatch' });
			return;
		}
		if (data.protocolVersion === SW_PROTOCOL_VERSION) {
			markClientOnCurrentProtocol(sourceClientId);
		}
		if (data.op === 'update') {
			const cache = await caches.open(CACHE);
			for (const req of await cache.keys()) {
				if (req.url === data.url) {
					await fromNetCaching(req, await cache.match(req), { returnResponse: false });
				}
			}
		} else if (data.op === 'sync-badge') {
			await updateSwBadgeState({
				conflictCount: data.conflictCount as number | undefined,
				unsyncedCount: data.unsyncedCount as number | undefined,
				enabled: data.enabled as boolean | undefined,
				includeUnsynced: data.includeUnsynced as boolean | undefined,
				clearUnreadPush: Boolean(data.clearUnreadPush),
				skipApply: Boolean(data.appliedByClient),
			});
		} else if (data.op === 'update-manifest') {
			await updateCachedManifest(data.manifestJson !== undefined ? data.manifestJson : data.manifest);
		} else if (data.op === 'debug-state') {
			const meta = await loadSwMeta();
			const entries: Array<{ url: string; etag: string | null; etagCore: string | null }> = [];
			try {
				const cache = await caches.open(CACHE);
				for (const req of await cache.keys()) {
					const resp = await cache.match(req);
					const etag = resp?.headers?.get?.('etag') || null;
					entries.push({ url: req.url, etag, etagCore: etagCoreHash(etag) });
				}
			} catch (_e) {
				// ignore
			}
			if (evt.ports && evt.ports[0]) {
				evt.ports[0].postMessage({
					protocolVersion: SW_PROTOCOL_VERSION,
					cacheName: CACHE,
					activeAppEtag: meta.activeAppEtag,
					entries,
				});
			}
		}
	})()));

self.addEventListener('fetch', (evt) => {
	const url = new URL(evt.request.url);
	const accept = evt.request.headers?.get?.('accept') || '';
	if (
		evt.request.method === 'POST' &&
		url.origin === self.location.origin &&
		url.pathname === SCOPE_PATH + 'share-target'
	) {
		evt.respondWith(handleShareTargetPost(evt));
		return;
	}
	if (
		evt.request.method === 'GET' &&
		url.origin === self.location.origin &&
		url.pathname === SCOPE_PATH + 'manifest.webmanifest'
	) {
		evt.respondWith(handleManifestFetch(evt));
		return;
	}
	if (
		evt.request.method === 'GET' &&
		url.origin === self.location.origin &&
		url.pathname === SCOPE_PATH
	) {
		evt.respondWith(Promise.resolve(Response.redirect(new URL('app.html' + url.search, SCOPE_HREF).href, 302)));
		return;
	}
	if (
		evt.request.method === 'GET' &&
		url.origin === self.location.origin &&
		!url.pathname.endsWith('/tid.dly') &&
		!url.pathname.endsWith('/bootstrap.json') &&
		!url.pathname.endsWith('/api/events') &&
		!url.pathname.endsWith('/healthz') &&
		!url.pathname.startsWith('/admin/') &&
		!url.pathname.includes('/admin/') &&
		!url.pathname.startsWith('/api/admin/') &&
		!url.pathname.includes('/api/admin/') &&
		!url.pathname.startsWith('/s/') &&
		!url.pathname.includes('/s/') &&
		!url.pathname.startsWith('/api/shares/') &&
		!url.pathname.includes('/api/shares/') &&
		!accept.includes('text/event-stream')
	) {
		if (evt.resultingClientId && isDocumentRequest(evt.request)) {
			markClientOnCurrentProtocol(evt.resultingClientId);
		}
		if (url.searchParams.get('safe') === '1') {
			evt.respondWith(
				fetch(evt.request.url, { cache: 'no-store', credentials: 'same-origin' }).catch(async () => {
					const cache = await caches.open(CACHE);
					const cached = await cache.match(cacheKeyFor(evt.request));
					if (cached) return cached;
					if (!isDocumentRequest(evt.request)) {
						return new Response(null, { status: 404 });
					}
					return Response.error();
				}),
			);
		} else if (evt.request.cache === 'reload' || evt.request.cache === 'no-store') {
			evt.respondWith(fromNetFirst(evt));
		} else {
			evt.respondWith(fromCache(evt));
		}
	}
});

self.addEventListener('push', (evt) => {
	evt.waitUntil((async () => {
		let envelope: Record<string, unknown> | null = null;
		if (evt.data) {
			try {
				envelope = evt.data.json() as Record<string, unknown>;
			} catch (_e) {
				envelope = {
					mode: 'plain',
					notification: {
						title: 'TiddlyPWA',
						body: evt.data.text(),
					},
				};
			}
		}
		if (!envelope) return;

		let notif: Record<string, unknown> | null = null;
		if (envelope.mode === 'encrypted' && typeof envelope.iv === 'string' && typeof envelope.ct === 'string') {
			try {
				notif = await decryptPushEnvelope(envelope.iv, envelope.ct);
			} catch (e) {
				console.warn('Failed to decrypt TiddlyPWA push payload in Service Worker:', e);
			}
			if (!notif) {
				notif = {
					title: 'TiddlyPWA Reminder',
					body: 'Open your wiki to view this notification.',
					tag: 'tiddlypwa-encrypted-fallback',
					data: { fallback: true },
				};
			}
		} else if (envelope.notification && typeof envelope.notification === 'object') {
			notif = envelope.notification as Record<string, unknown>;
		} else if (envelope.title) {
			notif = envelope;
		}

		if (!notif || !notif.title) return;

		const notifOptions = buildNotificationOptions(notif);
		await self.registration.showNotification(
			String(notif.title),
			notifOptions as NotificationOptions,
		);
		await updateSwBadgeState({ incrementUnreadPush: 1 });
	})());
});

self.addEventListener('notificationclick', (evt) => {
	evt.notification.close();
	evt.waitUntil((async () => {
		const action = evt.action || 'default';
		const data = evt.notification.data && typeof evt.notification.data === 'object'
			? (evt.notification.data as Record<string, unknown>)
			: {};
		if (!data.snoozed) {
			await updateSwBadgeState({ decrementUnreadPush: 1 });
		}
		const resolved = resolveNotificationClick({ action, data });
		if (resolved.intent === 'dismiss') return;

		const scopeHref = self.registration ? self.registration.scope : self.location.origin + '/';
		const eventId = typeof crypto.randomUUID === 'function'
			? crypto.randomUUID()
			: `${Date.now()}-${Math.random().toString(36).slice(2)}`;

		if (resolved.intent === 'snooze') {
			const snoozeMinutes = resolved.snoozeMinutes || DEFAULT_SNOOZE_MINUTES;
			const snoozedAt = Date.now();
			const triggerAt = snoozedAt + snoozeMinutes * 60 * 1000;
			const snoozeEvent = {
				id: eventId,
				snoozedAt,
				snoozeMinutes,
				triggerAt,
				title: evt.notification.title || 'TiddlyPWA Reminder',
				body: evt.notification.body || '',
				tag: evt.notification.tag || '',
				tiddlerTitle: resolved.tiddlerTitle,
				navigateTo: resolved.navigateTo || (data.navigateTo as string | undefined) || resolved.tiddlerTitle,
				data,
			};

			try {
				await appendPushQueueItem('pendingSnoozes', snoozeEvent);
			} catch (e) {
				console.warn('Failed to persist pending notification snooze:', e);
			}

			const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
			for (const client of windowClients) {
				if (client.url && client.url.startsWith(scopeHref)) {
					client.postMessage({
						protocolVersion: SW_PROTOCOL_VERSION,
						op: 'push-snooze',
						intent: 'snooze',
						message: 'tm-pwa-schedule-notification',
						snoozeMinutes,
						triggerAt,
						tiddlerTitle: resolved.tiddlerTitle,
						navigateTo: snoozeEvent.navigateTo,
						snoozeEvent,
					});
					return;
				}
			}

			try {
				await self.registration.showNotification(`Snoozed for ${snoozeMinutes} min`, {
					body: snoozeEvent.title ? `"${snoozeEvent.title}" will remind you later.` : 'Reminder snoozed.',
					icon: DEFAULT_NOTIFICATION_ICON,
					tag: 'tiddlypwa-snooze-confirm',
					renotify: true,
					actions: [],
					data: { clickAction: 'dismiss', snoozed: true, snoozeEvent },
				} as NotificationOptions);
			} catch (e) {
				console.warn('Failed to show snooze confirmation notification:', e);
			}
			return;
		}

		const clickEvent = {
			id: eventId,
			clickedAt: Date.now(),
			action,
			intent: resolved.intent,
			tiddlerTitle: resolved.tiddlerTitle,
			tag: evt.notification.tag || '',
			data,
		};

		try {
			await appendPushQueueItem('pendingClicks', clickEvent);
		} catch (e) {
			console.warn('Failed to persist pending notification click:', e);
		}

		if (resolved.openUrl) {
			await self.clients.openWindow(resolved.openUrl);
			return;
		}

		const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
		for (const client of windowClients) {
			if (client.url && client.url.startsWith(scopeHref)) {
				if (typeof client.focus === 'function') {
					await client.focus().catch(() => {});
				}
				client.postMessage({
					protocolVersion: SW_PROTOCOL_VERSION,
					op: 'push-click',
					intent: 'open-tiddler',
					tiddlerTitle: resolved.tiddlerTitle,
					navigateTo: resolved.navigateTo || (data.navigateTo as string | undefined) || resolved.tiddlerTitle,
					clickEvent,
				});
				return;
			}
		}

		let targetAppUrl = new URL('app.html', scopeHref).href;
		try {
			const cache = await caches.open(CACHE);
			for (const req of await cache.keys()) {
				if (req.url.startsWith(scopeHref) && (req.url.endsWith('.html') || req.url === scopeHref)) {
					targetAppUrl = req.url;
					break;
				}
			}
		} catch (_e) {
			// Fallback to scopeHref
		}
		await self.clients.openWindow(targetAppUrl);
	})());
});

self.addEventListener('activate', (evt) => {
	evt.waitUntil((async () => {
		const names = await caches.keys();
		await Promise.all(
			names
				.filter((name) =>
					name === 'tiddlypwa' ||
					(name.startsWith('tiddlypwa:') && name.endsWith(`:${SCOPE_PATH}`) && name !== CACHE)
				)
				.map((name) => caches.delete(name)),
		);
		let cachedAppEtag: string | null = null;
		try {
			const defaultAppUrl = new URL('app.html', self.registration ? self.registration.scope : self.location.href).href;
			const cache = await caches.open(CACHE);
			const cachedApp = await cache.match(cacheKeyFor(defaultAppUrl));
			cachedAppEtag = cachedApp ? stripWeakEtag(cachedApp.headers.get('etag')) : null;
		} catch (_e) {
			// Ignore cache read errors during activation
		}
		let upgradedProtocol = false;
		await persistSwMeta((prev) => {
			if (prev.protocolVersion !== SW_PROTOCOL_VERSION) {
				upgradedProtocol = true;
			}
			return {
				...prev,
				protocolVersion: SW_PROTOCOL_VERSION,
				activeAppEtag: prev.activeAppEtag ?? cachedAppEtag,
				updatedAt: Date.now(),
			};
		});
		await self.clients.claim();
		if (upgradedProtocol) {
			await broadcastToClients({ op: 'refresh', reason: 'protocol-upgrade' }, clientsOnCurrentProtocol);
			await scheduleDelayedRefreshBroadcast(
				'protocol-upgrade',
				getProtocolUpgradeRebroadcastDelayMs(),
				clientsOnCurrentProtocol,
			);
		}
	})());
});

self.addEventListener('install', (evt) => {
	evt.waitUntil((async () => {
		const defaultAppUrl = new URL('app.html', self.registration ? self.registration.scope : self.location.href).href;
		const cleanReq = cacheKeyFor(defaultAppUrl);
		let cached: Response | undefined;
		try {
			const cache = await caches.open(CACHE);
			cached = await cache.match(cleanReq);
		} catch (_e) {
			// Ignore cache read errors during install
		}
		let shouldSkipWaiting = true;
		try {
			const prevRaw = await readPushState(SW_META_KEY);
			if (prevRaw && typeof prevRaw === 'object') {
				const prevVer = (prevRaw as Partial<SwPersistentMeta>).protocolVersion;
				if (typeof prevVer === 'number' && prevVer !== SW_PROTOCOL_VERSION) {
					const openClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
					if (openClients.length > 0) {
						shouldSkipWaiting = false;
						await broadcastToClients({ op: 'refresh', reason: 'protocol-upgrade' });
					}
				}
			} else if (cached) {
				// Pre-swMeta (e.g. v0.8.0) upgrade: mark protocolVersion=0 so activate detects the upgrade
				// even after fromNetCaching backfills activeAppEtag on 304 or across a SW restart.
				await persistSwMeta((prev) => ({
					...prev,
					protocolVersion: 0,
					updatedAt: Date.now(),
				}));
			}
		} catch (_e) {
			// Default to skipping wait on fresh install or inaccessible IDB
		}
		if (shouldSkipWaiting && typeof self.skipWaiting === 'function') {
			await self.skipWaiting();
		}
		try {
			await fromNetCaching(cleanReq, cached, { returnResponse: false });
		} catch (_err) {
			// Network failure during install must not transition worker to redundant state
		}
	})());
});
