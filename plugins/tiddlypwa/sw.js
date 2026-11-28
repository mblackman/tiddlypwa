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

self.addEventListener('message', (evt) =>
	evt.waitUntil(async function () {
		if (evt.data.op === 'update') {
			const cache = await caches.open(CACHE);
			for (const req of await cache.keys()) {
				if (req.url === evt.data.url) {
					await fromNetCaching(req, await cache.match(req));
				}
			}
		}
	}()));

self.addEventListener('fetch', (evt) => {
	const url = new URL(evt.request.url);
	const accept = evt.request.headers?.get?.('accept') || '';
	if (
		evt.request.method === 'GET' &&
		url.origin === location.origin &&
		!url.pathname.endsWith('/tid.dly') &&
		!url.pathname.endsWith('/bootstrap.json') &&
		!url.pathname.endsWith('/api/events') &&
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
	}());
});

self.addEventListener('notificationclick', (evt) => {
	evt.notification.close();
	evt.waitUntil(async function () {
		const action = evt.action || 'default';
		const data = evt.notification.data && typeof evt.notification.data === 'object' ? evt.notification.data : {};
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
