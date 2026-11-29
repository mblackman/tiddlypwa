/*\
title: $:/plugins/mblackman/tiddlypwa/sw.js
type: application/javascript

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
/// <reference no-default-lib="true" />
/// <reference types="npm:@types/serviceworker" />
const SCOPE_PATH = new URL('.', self.registration ? self.registration.scope : self.location.href).pathname;
const CACHE = `tiddlypwa:v2:${SCOPE_PATH}`;
const DEFAULT_SNOOZE_MINUTES = 60;
const MIN_SNOOZE_MINUTES = 1;
const MAX_SNOOZE_MINUTES = 10080;
const MAX_NOTIFICATION_ACTIONS = 4;
const DEFAULT_NOTIFICATION_ICON = 'data:image/svg+xml;charset=utf-8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2a5a9e"/><path d="M18 34l10 10 18-22" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
	);
const DEFAULT_ACTION_SPECS = Object.freeze({
	open: Object.freeze({ action: 'open', title: 'Open Tiddler' }),
	snooze: Object.freeze({ action: 'snooze', title: 'Snooze' }),
	dismiss: Object.freeze({ action: 'dismiss', title: 'Dismiss' }),
});

/**
 * @typedef {object} PendingPushClick
 * @property {string} id - Unique identifier for the click event.
 * @property {number} clickedAt - Epoch timestamp in milliseconds.
 * @property {string} action - Notification action identifier or 'default'.
 * @property {string} [intent] - Resolved semantic click intent.
 * @property {string} [tiddlerTitle] - Target tiddler title if present.
 * @property {string} tag - Notification tag string.
 * @property {Record<string, unknown>} data - Notification payload data.
 */

/**
 * @typedef {object} PendingPushSnooze
 * @property {string} id - Unique identifier for the snooze event.
 * @property {number} snoozedAt - Epoch timestamp in milliseconds when snoozed.
 * @property {number} snoozeMinutes - Requested snooze duration in minutes.
 * @property {number} triggerAt - Epoch timestamp in milliseconds when the snoozed reminder should fire.
 * @property {string} title - Notification title to reschedule.
 * @property {string} body - Notification body to reschedule.
 * @property {string} tag - Notification tag string.
 * @property {string} [tiddlerTitle] - Target tiddler title if present.
 * @property {string} [navigateTo] - Navigation target if present.
 * @property {Record<string, unknown>} data - Original notification data payload.
 */

/**
 * Extracts a trimmed non-empty string or returns undefined.
 * @param {unknown} value - Candidate value.
 * @returns {string | undefined}
 */
function swToNonEmptyString(value) {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Normalizes a snooze duration in minutes to a bounded integer.
 * @param {unknown} value - Raw snooze minutes.
 * @param {number} [fallback=60] - Fallback minutes.
 * @returns {number}
 */
function swNormalizeSnoozeMinutes(value, fallback = DEFAULT_SNOOZE_MINUTES) {
	if (value === undefined || value === null || value === '') return fallback;
	const num = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(num) || num <= 0) return fallback;
	const rounded = Math.round(num);
	if (rounded < MIN_SNOOZE_MINUTES) return MIN_SNOOZE_MINUTES;
	if (rounded > MAX_SNOOZE_MINUTES) return MAX_SNOOZE_MINUTES;
	return rounded;
}

/**
 * Normalizes notification action buttons with fallback support for shorthand names.
 * @param {unknown} rawActions - Raw actions from push payload.
 * @param {boolean} [actionable=false] - Whether to emit default open/snooze/dismiss actions.
 * @returns {Array<{ action: string, title: string, icon?: string }>}
 */
function swNormalizeNotificationActions(rawActions, actionable = false) {
	if (rawActions === true || rawActions === 'default') {
		return [
			{ action: DEFAULT_ACTION_SPECS.open.action, title: DEFAULT_ACTION_SPECS.open.title },
			{ action: DEFAULT_ACTION_SPECS.snooze.action, title: DEFAULT_ACTION_SPECS.snooze.title },
			{ action: DEFAULT_ACTION_SPECS.dismiss.action, title: DEFAULT_ACTION_SPECS.dismiss.title },
		];
	}
	if (!Array.isArray(rawActions)) {
		return actionable ? swNormalizeNotificationActions(true) : [];
	}
	const out = [];
	const seen = new Set();
	for (const item of rawActions) {
		if (out.length >= MAX_NOTIFICATION_ACTIONS) break;
		if (typeof item === 'string') {
			const preset = DEFAULT_ACTION_SPECS[item.trim().toLowerCase()];
			if (preset && !seen.has(preset.action)) {
				seen.add(preset.action);
				out.push({ action: preset.action, title: preset.title });
			}
			continue;
		}
		if (item && typeof item === 'object') {
			const actionId = swToNonEmptyString(item.action);
			if (!actionId || seen.has(actionId)) continue;
			const preset = DEFAULT_ACTION_SPECS[actionId];
			const title = swToNonEmptyString(item.title) || (preset ? preset.title : undefined);
			if (!title) continue;
			seen.add(actionId);
			const normalized = { action: actionId, title };
			const icon = swToNonEmptyString(item.icon);
			if (icon) normalized.icon = icon;
			out.push(normalized);
		}
	}
	return out;
}

/**
 * Builds ServiceWorkerRegistration.showNotification options, delegating to
 * `self.TiddlyPWAPushActions.buildNotificationOptions` when loaded.
 * @param {Record<string, unknown>} payload - Push notification payload.
 * @returns {NotificationOptions}
 */
function buildSwNotificationOptions(payload) {
	const shared = self.TiddlyPWAPushActions;
	if (shared && typeof shared.buildNotificationOptions === 'function') {
		return shared.buildNotificationOptions(payload);
	}
	const notif = payload && typeof payload === 'object' ? payload : {};
	const rawData = notif.data && typeof notif.data === 'object' ? notif.data : {};
	const navigateTo = swToNonEmptyString(notif.navigateTo) || swToNonEmptyString(rawData.navigateTo);
	const tiddlerTitle = swToNonEmptyString(notif.tiddlerTitle) || swToNonEmptyString(rawData.tiddlerTitle) || navigateTo;
	const openUrl = swToNonEmptyString(notif.openUrl) || swToNonEmptyString(rawData.openUrl);
	const clickAction = swToNonEmptyString(notif.clickAction) || swToNonEmptyString(rawData.clickAction);
	const actionPatches = (notif.actionPatches && typeof notif.actionPatches === 'object')
		? notif.actionPatches
		: (rawData.actionPatches && typeof rawData.actionPatches === 'object' ? rawData.actionPatches : undefined);
	const rawSnooze = notif.snoozeMinutes !== undefined ? notif.snoozeMinutes : rawData.snoozeMinutes;
	const snoozeMinutes = rawSnooze !== undefined && rawSnooze !== null && rawSnooze !== ''
		? swNormalizeSnoozeMinutes(rawSnooze, DEFAULT_SNOOZE_MINUTES)
		: undefined;
	return {
		body: notif.body !== undefined && notif.body !== null ? String(notif.body) : '',
		icon: swToNonEmptyString(notif.icon) || DEFAULT_NOTIFICATION_ICON,
		badge: swToNonEmptyString(notif.badge),
		tag: swToNonEmptyString(notif.tag),
		renotify: Boolean(notif.renotify),
		requireInteraction: Boolean(notif.requireInteraction),
		actions: swNormalizeNotificationActions(notif.actions, Boolean(notif.actionable)),
		data: {
			...rawData,
			actionPatches,
			navigateTo,
			openUrl,
			clickAction,
			tiddlerTitle,
			snoozeMinutes,
		},
	};
}

/**
 * Resolves a notification click action and data into an intent, delegating to
 * `self.TiddlyPWAPushActions.resolveNotificationClick` when loaded.
 * @param {{ action?: string, data?: Record<string, unknown> | null }} params - Click action and data.
 * @returns {{ intent: 'open-tiddler' | 'snooze' | 'dismiss', tiddlerTitle?: string, navigateTo?: string, snoozeMinutes?: number, openUrl?: string, clickAction?: string }}
 */
function resolveSwNotificationClick(params) {
	const shared = self.TiddlyPWAPushActions;
	if (shared && typeof shared.resolveNotificationClick === 'function') {
		return shared.resolveNotificationClick(params);
	}
	const action = swToNonEmptyString(params?.action) || 'default';
	const data = params?.data && typeof params.data === 'object' ? params.data : {};
	const actionSpec = data.actionPatches && typeof data.actionPatches === 'object'
		? data.actionPatches[action]
		: undefined;
	const specNavigateTo = swToNonEmptyString(actionSpec?.navigateTo);
	const dataNavigateTo = swToNonEmptyString(data.navigateTo);
	const dataTiddlerTitle = swToNonEmptyString(data.tiddlerTitle);
	const tiddlerTitle = specNavigateTo || dataTiddlerTitle || dataNavigateTo;
	const navigateTo = specNavigateTo || dataNavigateTo || dataTiddlerTitle;
	const clickAction = swToNonEmptyString(actionSpec?.clickAction) ||
		(action === 'default' ? swToNonEmptyString(data.clickAction) : undefined);

	if (action === 'dismiss' || clickAction === 'dismiss') {
		const res = { intent: 'dismiss' };
		if (tiddlerTitle) res.tiddlerTitle = tiddlerTitle;
		return res;
	}
	if (action === 'snooze' || clickAction === 'snooze') {
		const rawSnooze = actionSpec?.snoozeMinutes !== undefined ? actionSpec.snoozeMinutes : data.snoozeMinutes;
		const res = { intent: 'snooze', snoozeMinutes: swNormalizeSnoozeMinutes(rawSnooze, DEFAULT_SNOOZE_MINUTES) };
		if (tiddlerTitle) res.tiddlerTitle = tiddlerTitle;
		if (navigateTo) res.navigateTo = navigateTo;
		return res;
	}
	const externalUrl = swToNonEmptyString(actionSpec?.openUrl) ||
		(action === 'open-url' ? (swToNonEmptyString(data.openUrl) || swToNonEmptyString(data.url)) : undefined) ||
		(action === 'default' && clickAction !== 'navigate' && clickAction !== 'none' &&
				swToNonEmptyString(data.openUrl) && (clickAction === 'open-url' || !dataNavigateTo)
			? swToNonEmptyString(data.openUrl)
			: undefined);
	const res = { intent: 'open-tiddler' };
	if (tiddlerTitle) res.tiddlerTitle = tiddlerTitle;
	if (navigateTo) res.navigateTo = navigateTo;
	if (externalUrl && action !== 'open') res.openUrl = externalUrl;
	if (clickAction) res.clickAction = clickAction;
	return res;
}

/**
 * Normalizes a Request or URL string into a query-less GET Request for Cache API lookups.
 * @param {Request | string} req - Request or URL string.
 * @returns {Request} Normalized GET Request key.
 */
function cacheKeyFor(req) {
	const u = new URL(typeof req === 'string' ? req : req.url);
	return new Request(u.origin + u.pathname, { method: 'GET' });
}

/**
 * Strips the weak validator prefix (`W/`) from an ETag header value.
 * @param {string | null} x - Raw ETag header value.
 * @returns {string | null} Normalized ETag string or null.
 */
function stripWeakEtag(x) {
	return x && (x.startsWith('W/') ? x.slice(2) : x);
}

/**
 * Computes the scope-isolated IndexedDB database name for push state.
 * @returns {string} IndexedDB database name.
 */
function getPushDbName() {
	const scopeUrl = new URL('.', self.registration ? self.registration.scope : self.location.href);
	return `tiddlypwa-push:${scopeUrl.pathname}`;
}

/**
 * Opens the Service Worker push state IndexedDB database.
 * @returns {Promise<IDBDatabase>} Open IndexedDB connection.
 */
function openPushDb() {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(getPushDbName(), 1);
		req.onupgradeneeded = (evt) => {
			const db = evt.target.result;
			if (!db.objectStoreNames.contains('state')) {
				db.createObjectStore('state');
			}
		};
		req.onsuccess = (evt) => resolve(evt.target.result);
		req.onerror = (evt) => reject(evt.target.error);
	});
}

/**
 * Reads a value from the push state IndexedDB object store.
 * @param {string} key - Store key to retrieve.
 * @returns {Promise<unknown>} Stored value, if present.
 */
async function readPushState(key) {
	const db = await openPushDb();
	try {
		return await new Promise((resolve, reject) => {
			const txn = db.transaction('state', 'readonly');
			const req = txn.objectStore('state').get(key);
			req.onsuccess = (evt) => resolve(evt.target.result);
			req.onerror = (evt) => reject(evt.target.error);
		});
	} finally {
		db.close();
	}
}

const BADGE_STATE_KEY = 'badgeState';
let swBadgeState = {
	unreadPushCount: 0,
	conflictCount: 0,
	unsyncedCount: 0,
	enabled: true,
	includeUnsynced: false,
	badgeCount: 0,
};

/**
 * Coerces a candidate badge counter into a non-negative integer.
 * @param {unknown} value
 * @returns {number}
 */
function normalizeBadgeCount(value) {
	if (value === undefined || value === null || value === '') return 0;
	const num = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(num) || num <= 0) return 0;
	return Math.floor(num);
}

/**
 * Applies a badge count via `self.navigator.setAppBadge` / `clearAppBadge` when supported.
 * Never throws if the platform does not support or rejects badging.
 * @param {number} count
 * @param {boolean} enabled
 * @returns {Promise<void>}
 */
async function applySwAppBadge(count, enabled) {
	const nav = self.navigator;
	if (!nav || typeof nav.setAppBadge !== 'function') return;
	// Chromium's headless shell exposes WorkerNavigator.setAppBadge without registering
	// blink.mojom.BadgeService for service worker scopes, which terminates the renderer process.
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
		// Ignore platform badging rejections (e.g. iOS without standalone / permission)
	}
}

/**
 * Computes the next Service Worker badge state from a previous state and patch.
 * @param {typeof swBadgeState} prev
 * @param {{
 *   incrementUnreadPush?: number,
 *   decrementUnreadPush?: number,
 *   clearUnreadPush?: boolean,
 *   conflictCount?: number,
 *   unsyncedCount?: number,
 *   enabled?: boolean,
 *   includeUnsynced?: boolean,
 * }} patch
 * @returns {typeof swBadgeState}
 */
function computeNextSwBadgeState(prev, patch) {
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

	return {
		unreadPushCount,
		conflictCount,
		unsyncedCount,
		enabled,
		includeUnsynced,
		badgeCount,
	};
}

/**
 * Atomically updates persisted Service Worker badge state in a single readwrite IDB transaction
 * and refreshes the OS app icon badge.
 * @param {{
 *   incrementUnreadPush?: number,
 *   decrementUnreadPush?: number,
 *   clearUnreadPush?: boolean,
 *   conflictCount?: number,
 *   unsyncedCount?: number,
 *   enabled?: boolean,
 *   includeUnsynced?: boolean,
 *   skipApply?: boolean,
 * }} patch
 * @returns {Promise<typeof swBadgeState>}
 */
async function updateSwBadgeState(patch) {
	let next = computeNextSwBadgeState(swBadgeState, patch);
	try {
		const db = await openPushDb();
		try {
			await new Promise((resolve, reject) => {
				const txn = db.transaction('state', 'readwrite');
				const store = txn.objectStore('state');
				const getReq = store.get(BADGE_STATE_KEY);
				getReq.onsuccess = () => {
					const stored = getReq.result && typeof getReq.result === 'object'
						? { ...swBadgeState, ...getReq.result }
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

/**
 * Appends a notification click event to the bounded IndexedDB pendingClicks queue.
 * @param {PendingPushClick} clickEvent - Click event metadata to persist.
 * @returns {Promise<void>}
 */
async function appendPendingClick(clickEvent) {
	const db = await openPushDb();
	try {
		await new Promise((resolve, reject) => {
			const txn = db.transaction('state', 'readwrite');
			const store = txn.objectStore('state');
			const getReq = store.get('pendingClicks');
			getReq.onsuccess = () => {
				const existing = Array.isArray(getReq.result) ? getReq.result : [];
				existing.push(clickEvent);
				// Cap queue at 50 entries to prevent unbounded growth
				if (existing.length > 50) existing.splice(0, existing.length - 50);
				store.put(existing, 'pendingClicks');
			};
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} finally {
		db.close();
	}
}

/**
 * Appends a notification snooze event to the bounded IndexedDB pendingSnoozes queue
 * when no wiki client tab is currently open to handle the snooze reschedule.
 * @param {PendingPushSnooze} snoozeEvent - Snooze event metadata to persist.
 * @returns {Promise<void>}
 */
async function appendPendingSnooze(snoozeEvent) {
	const db = await openPushDb();
	try {
		await new Promise((resolve, reject) => {
			const txn = db.transaction('state', 'readwrite');
			const store = txn.objectStore('state');
			const getReq = store.get('pendingSnoozes');
			getReq.onsuccess = () => {
				const existing = Array.isArray(getReq.result) ? getReq.result : [];
				existing.push(snoozeEvent);
				// Cap queue at 50 entries to prevent unbounded growth
				if (existing.length > 50) existing.splice(0, existing.length - 50);
				store.put(existing, 'pendingSnoozes');
			};
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} finally {
		db.close();
	}
}

/**
 * Decodes a base64 or base64url string into a Uint8Array.
 * @param {string} b64 - Encoded base64/base64url string.
 * @returns {Uint8Array} Decoded byte array.
 */
function b64ToBytes(b64) {
	const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
	const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
	const bin = atob(padded);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/**
 * Decrypts an AES-GCM encrypted push notification envelope using the stored push key.
 * @param {string} ivB64 - Base64/base64url encoded initialization vector.
 * @param {string} ctB64 - Base64/base64url encoded ciphertext.
 * @returns {Promise<Record<string, unknown> | null>} Decrypted notification object, or null if no key is stored.
 */
async function decryptPushEnvelope(ivB64, ctB64) {
	const record = await readPushState('pushKey');
	const pushKey = record?.key || record;
	if (!pushKey) return null;
	const iv = b64ToBytes(ivB64);
	const ct = b64ToBytes(ctB64);
	const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, pushKey, ct);
	return JSON.parse(new TextDecoder().decode(plainBuf));
}

/**
 * Fetches a request from the network (using conditional ETag revalidation when cached),
 * updates the Cache API entry on change, and notifies open clients to refresh.
 * @param {Request} req - Request to fetch.
 * @param {Response} [cacheResp] - Existing cached response (or headers-only clone) for ETag comparison.
 * @returns {Promise<Response>} Network or fallback cached response.
 */
async function fromNetCaching(req, cacheResp) {
	const keyReq = cacheKeyFor(req);
	try {
		const etagOld = cacheResp ? stripWeakEtag(cacheResp.headers.get('etag')) : null;
		let response;
		if (etagOld) {
			// Background revalidation of a cached copy: a conditional request lets the server answer 304
			// instead of re-sending (and us re-writing) the whole multi-megabyte app file on every launch.
			// Setting If-None-Match bypasses the HTTP cache, so a 304 reaches us as-is.
			response = await fetch(keyReq.url, {
				headers: { 'if-none-match': etagOld },
				cache: 'no-store',
				credentials: 'same-origin',
			});
			if (response.status === 304) return cacheResp;
		} else {
			response = await fetch(keyReq, { cache: 'no-cache', credentials: 'same-origin' });
		}
		if (response.ok) {
			const ctype = response.headers.get('content-type') || '';
			if (
				(req.mode === 'navigate' || req.destination === 'document' || keyReq.url.endsWith('.html')) &&
				!ctype.includes('text/html')
			) {
				return cacheResp || response;
			}
			const etagNew = stripWeakEtag(response.headers.get('etag'));
			const changed = cacheResp && etagNew && etagOld && etagNew !== etagOld;
			if (!cacheResp || changed || !etagNew) {
				const cache = await caches.open(CACHE);
				await cache.put(keyReq, response.clone());
			}
			if (changed) {
				for (const client of await clients.matchAll()) {
					client.postMessage({ op: 'refresh' });
				}
			}
		}
		return response;
	} catch (e) {
		if (cacheResp) return cacheResp;
		throw e;
	}
}

/**
 * Serves a fetch event stale-while-revalidate from the scope cache, falling back to network.
 * @param {FetchEvent} evt - Service Worker fetch event.
 * @returns {Promise<Response>} Cached or fetched response.
 */
async function fromCache(evt) {
	const cache = await caches.open(CACHE);
	const keyReq = cacheKeyFor(evt.request);
	const response = await cache.match(keyReq);
	if (response) {
		// Only the headers (ETag) are needed for revalidation, so pass a body-less copy: an unread
		// clone() of a multi-megabyte response would make the browser buffer the whole body twice.
		const headersOnly = new Response(null, { status: response.status, headers: response.headers });
		evt.waitUntil(fromNetCaching(keyReq, headersOnly).catch(() => {}));
		return response;
	} else {
		return await fromNetCaching(evt.request);
	}
}

const CAPTURE_STORE_NAME = 'items';
const CAPTURE_DB_VERSION = 1;
const MAX_CAPTURE_ITEMS = 50;
const MAX_CAPTURE_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_CAPTURE_FILE_BYTES = 40 * 1024 * 1024;

/**
 * Computes the scope-isolated IndexedDB database name for capture staging.
 * @returns {string}
 */
function getCaptureDbName() {
	return `tiddlypwa-capture:${SCOPE_PATH}`;
}

/**
 * Opens the scope-isolated `tiddlypwa-capture:<scopePathname>` IndexedDB database.
 * @returns {Promise<IDBDatabase>}
 */
function openCaptureDb() {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(getCaptureDbName(), CAPTURE_DB_VERSION);
		req.onupgradeneeded = (evt) => {
			const db = evt.target.result;
			if (!db.objectStoreNames.contains(CAPTURE_STORE_NAME)) {
				db.createObjectStore(CAPTURE_STORE_NAME, { keyPath: 'id' });
			}
		};
		req.onsuccess = (evt) => resolve(evt.target.result);
		req.onerror = (evt) => reject(evt.target.error);
	});
}

/**
 * Estimates total byte size of a staged capture record.
 * @param {Record<string, unknown>} record
 * @returns {number}
 */
function estimateSwCaptureBytes(record) {
	if (!record || typeof record !== 'object') return 0;
	if (record.encrypted && record.ct) {
		let total = record.ct.byteLength + (record.iv ? record.iv.byteLength : 0);
		if (Array.isArray(record.encFiles)) {
			for (const ef of record.encFiles) {
				total += (ef.ct ? ef.ct.byteLength : 0) + (ef.iv ? ef.iv.byteLength : 0);
			}
		}
		return total;
	}
	let total = new TextEncoder().encode(
		JSON.stringify({
			id: record.id || '',
			source: record.source || '',
			title: record.title || '',
			text: record.text || '',
			url: record.url || '',
			tags: record.tags || [],
			fields: record.fields || {},
		}),
	).byteLength;
	if (Array.isArray(record.files)) {
		for (const f of record.files) {
			if (f && typeof f.size === 'number') total += f.size;
			else if (f && f.blob && typeof f.blob.size === 'number') total += f.blob.size;
		}
	}
	return total;
}

/**
 * Reads the stored non-extractable pushKey from `tiddlypwa-push:<scopePathname>`, if available.
 * @returns {Promise<CryptoKey | null>}
 */
async function readOptionalPushKey() {
	try {
		const record = await readPushState('pushKey');
		const key = record?.key || record;
		return key && typeof key === 'object' ? key : null;
	} catch (_e) {
		return null;
	}
}

/**
 * Stages a capture item in `tiddlypwa-capture:<scopePathname>`, delegating to
 * `self.TiddlyPWACaptureStore` when loaded or using the inline IDB implementation.
 * Optionally encrypts at rest when `pushKey` is available.
 * @param {Record<string, unknown>} item
 * @returns {Promise<Record<string, unknown>>}
 */
async function stageSwCaptureItem(item) {
	const pushKey = await readOptionalPushKey();
	const shared = self.TiddlyPWACaptureStore;
	if (shared && typeof shared.stageCaptureItem === 'function') {
		return await shared.stageCaptureItem(item, {
			scopePathname: SCOPE_PATH,
			pushKey,
			maxItems: MAX_CAPTURE_ITEMS,
			maxTotalBytes: MAX_CAPTURE_TOTAL_BYTES,
			maxFileBytes: MAX_CAPTURE_FILE_BYTES,
		});
	}

	const files = Array.isArray(item.files) ? item.files : [];
	for (const f of files) {
		const size = typeof f.size === 'number' ? f.size : (f.blob ? f.blob.size : 0);
		if (size > MAX_CAPTURE_FILE_BYTES) {
			const err = new Error(`File "${f.name || 'attachment'}" exceeds 40 MiB limit`);
			err.code = 'ECAPTURE_FILE_TOO_LARGE';
			throw err;
		}
	}

	const id = item.id ||
		((typeof crypto.randomUUID === 'function')
			? crypto.randomUUID()
			: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
	const createdAt = typeof item.createdAt === 'number' ? item.createdAt : Date.now();

	let toStore = {
		id,
		source: item.source || 'share-target',
		createdAt,
		status: 'pending',
		...(item.title !== undefined ? { title: item.title } : {}),
		...(item.text !== undefined ? { text: item.text } : {}),
		...(item.url !== undefined ? { url: item.url } : {}),
		...(Array.isArray(item.tags) ? { tags: item.tags } : {}),
		...(files.length > 0 ? { files } : {}),
	};

	if (pushKey && typeof crypto !== 'undefined' && crypto.subtle) {
		const fileMeta = [];
		const encFiles = [];
		for (const f of files) {
			const rawBytes = f.data instanceof Uint8Array
				? f.data
				: (f.blob && typeof f.blob.arrayBuffer === 'function'
					? new Uint8Array(await f.blob.arrayBuffer())
					: new Uint8Array(0));
			const fileIv = crypto.getRandomValues(new Uint8Array(12));
			const fileCt = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: fileIv }, pushKey, rawBytes));
			fileMeta.push({ name: f.name, type: f.type, size: rawBytes.byteLength });
			encFiles.push({ iv: fileIv, ct: fileCt, size: rawBytes.byteLength });
		}
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const plainBytes = new TextEncoder().encode(
			JSON.stringify({
				title: toStore.title,
				text: toStore.text,
				url: toStore.url,
				tags: toStore.tags,
				fileMeta: fileMeta.length > 0 ? fileMeta : undefined,
			}),
		);
		const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, pushKey, plainBytes));
		toStore = {
			id,
			source: toStore.source,
			createdAt,
			status: 'pending',
			encrypted: true,
			iv,
			ct,
			...(encFiles.length > 0 ? { encFiles } : {}),
		};
	}

	const itemBytes = estimateSwCaptureBytes(toStore);
	toStore.byteSize = itemBytes;
	if (itemBytes > MAX_CAPTURE_TOTAL_BYTES) {
		const err = new Error('Capture item exceeds 100 MiB queue capacity');
		err.code = 'ECAPTURE_MAX_BYTES';
		throw err;
	}

	const db = await openCaptureDb();
	try {
		const existing = await new Promise((resolve, reject) => {
			const txn = db.transaction(CAPTURE_STORE_NAME, 'readonly');
			const req = txn.objectStore(CAPTURE_STORE_NAME).getAll();
			req.onsuccess = (evt) => resolve(Array.isArray(evt.target.result) ? evt.target.result : []);
			req.onerror = (evt) => reject(evt.target.error);
		});
		const others = existing.filter((r) => r && r.id !== id);
		if (others.length + 1 > MAX_CAPTURE_ITEMS) {
			const err = new Error(`Capture queue full (max ${MAX_CAPTURE_ITEMS} items)`);
			err.code = 'ECAPTURE_MAX_ITEMS';
			throw err;
		}
		const existingBytes = others.reduce(
			(sum, r) => sum + (typeof r.byteSize === 'number' ? r.byteSize : estimateSwCaptureBytes(r)),
			0,
		);
		if (existingBytes + itemBytes > MAX_CAPTURE_TOTAL_BYTES) {
			const err = new Error('Capture queue exceeds 100 MiB total cap');
			err.code = 'ECAPTURE_MAX_BYTES';
			throw err;
		}
		await new Promise((resolve, reject) => {
			const txn = db.transaction(CAPTURE_STORE_NAME, 'readwrite');
			txn.objectStore(CAPTURE_STORE_NAME).put(toStore);
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} finally {
		db.close();
	}
	return toStore;
}

/**
 * Handles `POST <SCOPE_PATH>share-target` locally by staging multipart form data
 * into `tiddlypwa-capture:<scopePathname>` and returning a `303 See Other` redirect.
 * Never forwards shared payloads to the sync server.
 * @param {FetchEvent} evt
 * @returns {Promise<Response>}
 */
async function handleShareTargetPost(evt) {
	const scopeHref = self.registration ? self.registration.scope : new URL('.', self.location.href).href;
	try {
		const formData = await evt.request.formData();
		const title = formData.get('title');
		const text = formData.get('text');
		const sharedUrl = formData.get('url');

		const rawMedia = formData.getAll('media');
		const rawFiles = rawMedia.length > 0 ? rawMedia : formData.getAll('files');
		const files = [];
		for (const entry of rawFiles) {
			if (!entry || typeof entry === 'string' || typeof entry.arrayBuffer !== 'function') continue;
			const size = typeof entry.size === 'number' ? entry.size : 0;
			if (size > MAX_CAPTURE_FILE_BYTES) {
				const err = new Error(`Shared file "${entry.name || 'attachment'}" exceeds 40 MiB limit`);
				err.code = 'ECAPTURE_FILE_TOO_LARGE';
				throw err;
			}
			const buf = await entry.arrayBuffer();
			const bytes = new Uint8Array(buf);
			const mime = (typeof entry.type === 'string' && entry.type) ? entry.type : 'application/octet-stream';
			files.push({
				name: (typeof entry.name === 'string' && entry.name) ? entry.name : 'attachment',
				type: mime,
				size: bytes.byteLength,
				blob: typeof Blob !== 'undefined' ? new Blob([bytes], { type: mime }) : undefined,
				data: bytes,
			});
		}

		const staged = await stageSwCaptureItem({
			source: 'share-target',
			title: typeof title === 'string' ? title : '',
			text: typeof text === 'string' ? text : '',
			url: typeof sharedUrl === 'string' ? sharedUrl : '',
			files,
		});

		try {
			const windowClients = await clients.matchAll({ type: 'window', includeUncontrolled: true });
			for (const client of windowClients) {
				if (client.url && client.url.startsWith(scopeHref)) {
					client.postMessage({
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
		const code = (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string')
			? err.code
			: 'ECAPTURE_STAGE_FAILED';
		const errorUrl = new URL(
			`app.html?share-target=2&captureError=${encodeURIComponent(code)}`,
			scopeHref,
		).href;
		return Response.redirect(errorUrl, 303);
	}
}

/**
 * Serves `GET <SCOPE_PATH>manifest.webmanifest` from CacheStorage (populated via `update-manifest`
 * message), falling back to the generic zero-knowledge network manifest.
 * @param {FetchEvent} evt
 * @returns {Promise<Response>}
 */
async function handleManifestFetch(evt) {
	const keyReq = cacheKeyFor(evt.request);
	const cache = await caches.open(CACHE);
	const cached = await cache.match(keyReq);
	if (cached) {
		return cached;
	}
	const resp = await fetch(keyReq, { cache: 'no-cache', credentials: 'same-origin' });
	if (resp.ok) {
		await cache.put(keyReq, resp.clone());
	}
	return resp;
}

/**
 * Stores a locally generated personalized Web App Manifest JSON in CacheStorage
 * for `GET <SCOPE_PATH>manifest.webmanifest`.
 * @param {string | Record<string, unknown>} manifestPayload
 * @returns {Promise<void>}
 */
async function updateCachedManifest(manifestPayload) {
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
	evt.waitUntil(async function () {
		if (!evt.data || typeof evt.data !== 'object') return;
		if (evt.data.op === 'update') {
			const cache = await caches.open(CACHE);
			for (const req of await cache.keys()) {
				if (req.url === evt.data.url) {
					await fromNetCaching(req, await cache.match(req));
				}
			}
		} else if (evt.data.op === 'sync-badge') {
			await updateSwBadgeState({
				conflictCount: evt.data.conflictCount,
				unsyncedCount: evt.data.unsyncedCount,
				enabled: evt.data.enabled,
				includeUnsynced: evt.data.includeUnsynced,
				clearUnreadPush: Boolean(evt.data.clearUnreadPush),
				skipApply: Boolean(evt.data.appliedByClient),
			});
		} else if (evt.data.op === 'update-manifest') {
			await updateCachedManifest(evt.data.manifestJson !== undefined ? evt.data.manifestJson : evt.data.manifest);
		}
	}()));

self.addEventListener('fetch', (evt) => {
	const url = new URL(evt.request.url);
	const accept = evt.request.headers?.get?.('accept') || '';
	if (
		evt.request.method === 'POST' &&
		url.origin === location.origin &&
		url.pathname === SCOPE_PATH + 'share-target'
	) {
		evt.respondWith(handleShareTargetPost(evt));
		return;
	}
	if (
		evt.request.method === 'GET' &&
		url.origin === location.origin &&
		url.pathname === SCOPE_PATH + 'manifest.webmanifest'
	) {
		evt.respondWith(handleManifestFetch(evt));
		return;
	}
	if (
		evt.request.method === 'GET' &&
		url.origin === location.origin &&
		!url.pathname.endsWith('/tid.dly') &&
		!url.pathname.endsWith('/bootstrap.json') &&
		!url.pathname.endsWith('/api/events') &&
		!url.pathname.startsWith('/s/') &&
		!url.pathname.includes('/s/') &&
		!url.pathname.startsWith('/api/shares/') &&
		!url.pathname.includes('/api/shares/') &&
		!accept.includes('text/event-stream')
	) {
		evt.respondWith(fromCache(evt));
	}
});

self.addEventListener('push', (evt) => {
	evt.waitUntil(async function () {
		let envelope = null;
		if (evt.data) {
			try {
				envelope = evt.data.json();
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

		let notif = null;
		if (envelope.mode === 'encrypted' && envelope.iv && envelope.ct) {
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
			notif = envelope.notification;
		} else if (envelope.title) {
			notif = envelope;
		}

		if (!notif || !notif.title) return;

		const notifOptions = buildSwNotificationOptions(notif);
		await self.registration.showNotification(String(notif.title), notifOptions);
		await updateSwBadgeState({ incrementUnreadPush: 1 });
	}());
});

self.addEventListener('notificationclick', (evt) => {
	evt.notification.close();
	evt.waitUntil(async function () {
		const action = evt.action || 'default';
		const data = evt.notification.data && typeof evt.notification.data === 'object' ? evt.notification.data : {};
		if (!data.snoozed) {
			await updateSwBadgeState({ decrementUnreadPush: 1 });
		}
		const resolved = resolveSwNotificationClick({ action, data });

		// Dismiss closes cleanly without opening or focusing any client window
		if (resolved.intent === 'dismiss') {
			return;
		}

		const scopeHref = self.registration ? self.registration.scope : self.location.origin + '/';
		const eventId = (typeof crypto.randomUUID === 'function')
			? crypto.randomUUID()
			: `${Date.now()}-${Math.random().toString(36).slice(2)}`;

		// Snooze schedules a follow-up reminder via an open client bridge, or persists in IndexedDB with confirmation
		if (resolved.intent === 'snooze') {
			const snoozeMinutes = resolved.snoozeMinutes || DEFAULT_SNOOZE_MINUTES;
			const snoozedAt = Date.now();
			const triggerAt = snoozedAt + snoozeMinutes * 60 * 1000;
			/** @type {PendingPushSnooze} */
			const snoozeEvent = {
				id: eventId,
				snoozedAt,
				snoozeMinutes,
				triggerAt,
				title: evt.notification.title || 'TiddlyPWA Reminder',
				body: evt.notification.body || '',
				tag: evt.notification.tag || '',
				tiddlerTitle: resolved.tiddlerTitle,
				navigateTo: resolved.navigateTo || data.navigateTo || resolved.tiddlerTitle,
				data,
			};

			const windowClients = await clients.matchAll({ type: 'window', includeUncontrolled: true });
			for (const client of windowClients) {
				if (client.url && client.url.startsWith(scopeHref)) {
					client.postMessage({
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
				await appendPendingSnooze(snoozeEvent);
			} catch (e) {
				console.warn('Failed to persist pending notification snooze:', e);
			}

			try {
				await self.registration.showNotification(`Snoozed for ${snoozeMinutes} min`, {
					body: snoozeEvent.title ? `"${snoozeEvent.title}" will remind you later.` : 'Reminder snoozed.',
					icon: DEFAULT_NOTIFICATION_ICON,
					tag: 'tiddlypwa-snooze-confirm',
					renotify: true,
					actions: [],
					data: { clickAction: 'dismiss', snoozed: true, snoozeEvent },
				});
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
			await appendPendingClick(clickEvent);
		} catch (e) {
			console.warn('Failed to persist pending notification click:', e);
		}

		// If the clicked action specifies an external URL to open directly, open it
		if (resolved.openUrl) {
			await clients.openWindow(resolved.openUrl);
			return;
		}

		const windowClients = await clients.matchAll({ type: 'window', includeUncontrolled: true });
		for (const client of windowClients) {
			if (client.url && client.url.startsWith(scopeHref)) {
				if (typeof client.focus === 'function') {
					await client.focus().catch(() => {});
				}
				client.postMessage({
					op: 'push-click',
					intent: 'open-tiddler',
					tiddlerTitle: resolved.tiddlerTitle,
					navigateTo: resolved.navigateTo || data.navigateTo || resolved.tiddlerTitle,
					clickEvent,
				});
				return;
			}
		}

		// Find cached app URL if present, otherwise open scope root (never leak secrets or titles in URL hash)
		let targetAppUrl = scopeHref;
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
		await clients.openWindow(targetAppUrl);
	}());
});

self.addEventListener('activate', (evt) => {
	evt.waitUntil(
		caches.keys().then((names) =>
			Promise.all(
				names
					.filter((name) =>
						name === 'tiddlypwa' ||
						(name.startsWith('tiddlypwa:') && name.endsWith(`:${SCOPE_PATH}`) && name !== CACHE)
					)
					.map((name) => caches.delete(name)),
			)
		).then(() => clients.claim()),
	);
});

self.addEventListener('install', (evt) => {
	skipWaiting();
	evt.waitUntil(async function () {
		const clientList = await clients.matchAll({ includeUncontrolled: true });
		if (clientList.length > 0 && clientList[0].url) {
			const cleanReq = cacheKeyFor(clientList[0].url);
			try {
				const cache = await caches.open(CACHE);
				const cached = await cache.match(cleanReq);
				await fromNetCaching(cleanReq, cached);
			} catch (_err) {
				// Network or DNS failure during install must not transition worker to redundant state
			}
		}
	}());
});
