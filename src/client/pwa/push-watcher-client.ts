/**
 * Service Worker Registration, Encrypted Web Push, Scheduled Notification Rules,
 * Server Watchers & Pending Patches, Staged Captures, Multi-Tab Coordination,
 * and Realtime SSE Client (`src/client/pwa/push-watcher-client.ts`).
 */

import { b64dec, b64enc, b64urlEnc, encodeBinaryBytes } from '../shared/encoding.ts';
import { arrayEq, getTw, isDraftTiddler, type PwaStorageHost, utfenc } from '../shared/runtime.ts';
import type { PrimarySyncServerRecord } from '../storage/idb-store.ts';
import { type BroadcastEvent, SseClient, TabCoordinator } from '../sync/tab-coord.ts';
import type { Tw5Tiddler } from '../tw5/tw5-bridge.ts';
import { handleDeviceUnregistered } from './devices-sharing.ts';

const monitorGenMap = new WeakMap<PwaStorageHost, number>();
const sseHasConnectedOnceMap = new WeakMap<PwaStorageHost, boolean>();
const lastSseRevMap = new WeakMap<PwaStorageHost, number>();

function bumpMonitorGen(host: PwaStorageHost): number {
	const next = (monitorGenMap.get(host) ?? 0) + 1;
	monitorGenMap.set(host, next);
	return next;
}

function isMonitorGenActive(host: PwaStorageHost, gen: number): boolean {
	return monitorGenMap.get(host) === gen && !host.deviceRevoked && isRealtimeSyncEnabled(host);
}

export async function initServiceWorker(host: PwaStorageHost): Promise<void> {
	const $tw = getTw();
	host.reflectPushStatus();
	try {
		const reg = await navigator.serviceWorker.register('sw.js');
		host.swRegistration = reg;
		if (reg.active) {
			await host.reflectPushStatus();
		} else {
			navigator.serviceWorker.ready.then(() => host.reflectPushStatus()).catch(() => {});
		}
		try {
			await reg.update();
		} catch (_updateErr) {
			// Update check failure is non-fatal; existing active worker continues to serve offline content.
		}
	} catch (e) {
		const err = e as { message?: string } | null;
		console.error(e);
		if (!navigator.onLine) return;
		if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
		$tw.wiki.addTiddler({ title: '$:/status/TiddlyPWAWorkerError', text: err?.message || String(e) });
		$tw.notifier.display('$:/plugins/mblackman/tiddlypwa/notif-sw-error');
	}
}

export function openPushDb(host: PwaStorageHost): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(host.getPushDbName(), 1);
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

export async function persistPushKeyForServiceWorker(host: PwaStorageHost): Promise<void> {
	if (!host.pushKey || typeof indexedDB !== 'object') return;
	try {
		const db = await openPushDb(host);
		try {
			await new Promise<void>((resolve, reject) => {
				const txn = db.transaction('state', 'readwrite');
				txn.objectStore('state').put({ key: host.pushKey }, 'pushKey');
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			db.close();
		}
	} catch (e) {
		console.warn('Could not persist pushKey for Service Worker:', e);
	}
}

export async function reflectPushStatus(host: PwaStorageHost): Promise<void> {
	const supported = typeof globalThis !== 'undefined' &&
		'serviceWorker' in navigator &&
		'PushManager' in globalThis &&
		'Notification' in globalThis &&
		globalThis.isSecureContext;
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWAPushSupported',
		text: supported ? 'yes' : 'no',
	});
	if (!supported) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushPermission', text: 'unsupported' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushSubscribed', text: 'no' });
		return;
	}
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWAPushPermission',
		text: Notification.permission,
	});
	try {
		const reg = host.swRegistration || (await navigator.serviceWorker.getRegistration());
		const sub = (Notification.permission === 'granted' && reg?.active && reg.pushManager)
			? await reg.pushManager.getSubscription()
			: null;
		host.pushEndpoint = sub?.endpoint || null;
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushSubscribed',
			text: sub ? 'yes' : 'no',
		});
		if (sub && !host.syncedPushSubOnce && host.db && host.mackey) {
			host.syncedPushSubOnce = true;
			void persistPushKeyForServiceWorker(host);
			const servers = await host.getSyncServers();
			const subJson = sub.toJSON();
			for (const server of servers) {
				host.rpcToServer(server, {
					op: 'push_subscribe',
					subscription: subJson,
					uaHint: navigator.userAgent,
				}).catch(() => {});
			}
		}
	} catch (e) {
		console.warn('Failed to query push subscription state:', e);
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushSubscribed', text: 'no' });
	}
}

export async function encryptPushNotification(
	host: PwaStorageHost,
	notifObj: Record<string, unknown>,
): Promise<{ mode: 'encrypted'; iv: string; ct: string } | null> {
	if (!host.pushKey) return null;
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plainBytes = utfenc.encode(JSON.stringify(notifObj));
	const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, host.pushKey, plainBytes);
	return {
		mode: 'encrypted',
		iv: await b64enc(iv),
		ct: await b64enc(ct),
	};
}

export async function enablePushNotifications(host: PwaStorageHost): Promise<void> {
	if (!host.db) return;
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushResult', text: 'Enabling push notifications…' });
	try {
		const servers = await host.getSyncServers();
		if (servers.length === 0) {
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWAPushResult',
				text: 'Please add a sync server first.',
			});
			return;
		}
		const perm = await Notification.requestPermission();
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushPermission', text: perm });
		if (perm !== 'granted') {
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWAPushResult',
				text: 'Notification permission was not granted.',
			});
			return;
		}

		const primaryServer = servers[0];
		const infoRes = await host.rpcToServer(primaryServer, { op: 'push_info' });
		const vapidPublicKey = typeof infoRes.vapidPublicKey === 'string' ? infoRes.vapidPublicKey : '';
		if (!vapidPublicKey) {
			throw new Error('Server did not return a VAPID public key');
		}

		const vapidKeyBytes = b64dec(vapidPublicKey);
		const reg = host.swRegistration || (await navigator.serviceWorker.ready);
		let existingSub = await reg.pushManager.getSubscription();
		if (existingSub && existingSub.options?.applicationServerKey) {
			const existingKey = new Uint8Array(existingSub.options.applicationServerKey);
			if (!arrayEq(existingKey, vapidKeyBytes)) {
				await existingSub.unsubscribe().catch(() => {});
				existingSub = null;
			}
		}
		const sub = existingSub || (await reg.pushManager.subscribe({
			userVisibleOnly: true,
			applicationServerKey: vapidKeyBytes,
		}));
		const subJson = sub.toJSON();
		host.pushEndpoint = sub.endpoint;

		await persistPushKeyForServiceWorker(host);

		for (const server of servers) {
			await host.rpcToServer(server, {
				op: 'push_subscribe',
				subscription: subJson,
				uaHint: navigator.userAgent,
			});
		}

		await reflectPushStatus(host);
		host.scheduleNotificationRuleSync();
		host.scheduleWatcherSync();
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushResult',
			text: 'Push notifications enabled on this device.',
		});
	} catch (e) {
		const err = e as { message?: string } | null;
		console.error('Failed to enable push notifications:', e);
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushResult',
			text: 'Error enabling push notifications: ' + (err?.message || String(e)),
		});
	}
}

export async function disablePushNotifications(host: PwaStorageHost): Promise<void> {
	if (!host.db) return;
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushResult', text: 'Disabling push notifications…' });
	try {
		const reg = host.swRegistration || (await navigator.serviceWorker.getRegistration());
		const sub = (Notification.permission === 'granted' && reg?.active && reg.pushManager)
			? await reg.pushManager.getSubscription()
			: null;
		const endpoint = sub?.endpoint || host.pushEndpoint;

		const servers = await host.getSyncServers();
		for (const server of servers) {
			if (!endpoint) continue;
			await host.rpcToServer(server, {
				op: 'push_unsubscribe',
				endpoint,
			}).catch((e) => console.warn('Unsubscribe server error:', e));
		}

		if (sub) {
			await sub.unsubscribe();
		}
		host.pushEndpoint = null;
		await reflectPushStatus(host);
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushResult',
			text: 'Push notifications disabled on this device.',
		});
	} catch (e) {
		const err = e as { message?: string } | null;
		console.error('Failed to disable push notifications:', e);
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushResult',
			text: 'Error disabling push notifications: ' + (err?.message || String(e)),
		});
	}
}

export async function sendTestPushNotification(host: PwaStorageHost): Promise<void> {
	if (!host.db) return;
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPushResult', text: 'Sending test push notification…' });
	try {
		const servers = await host.getSyncServers();
		if (servers.length === 0) {
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWAPushResult',
				text: 'No sync server configured.',
			});
			return;
		}
		await persistPushKeyForServiceWorker(host);
		const payload = await encryptPushNotification(host, {
			title: 'TiddlyPWA Push Active',
			body: 'End-to-end encrypted push notification verified on this device!',
			tag: 'tiddlypwa-test',
		});
		const primaryServer = servers[0];
		const res = await host.rpcToServer(primaryServer, {
			op: 'push_test',
			endpoint: host.pushEndpoint || undefined,
			payload: payload || undefined,
		});
		const sent = typeof res.sent === 'number' ? res.sent : 0;
		const failed = typeof res.failed === 'number' ? res.failed : 0;
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushResult',
			text: sent > 0
				? `Test notification sent (${sent} delivered).`
				: `Push test completed with 0 active deliveries (failed: ${failed}).`,
		});
	} catch (e) {
		const err = e as { message?: string } | null;
		console.error('Failed to send test push notification:', e);
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushResult',
			text: 'Error sending test push: ' + (err?.message || String(e)),
		});
	}
}

export function parseRuleTriggerAt(
	rawVal: unknown,
	defaultTimeStr = '09:00',
	offsetMinutes = 0,
): number | null {
	if (rawVal === undefined || rawVal === null) return null;
	const $tw = getTw();
	const str = String(rawVal).trim();
	if (!str) return null;

	let hours = 9;
	let minutes = 0;
	const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(String(defaultTimeStr || '09:00').trim());
	if (timeMatch) {
		const h = Number(timeMatch[1]);
		const m = Number(timeMatch[2]);
		if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
			hours = h;
			minutes = m;
		}
	}

	let baseMs = NaN;
	const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
	const twDateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(str);
	if (isoDateOnly || twDateOnly) {
		const m = (isoDateOnly || twDateOnly)!;
		const year = Number(m[1]);
		const month = Number(m[2]);
		const day = Number(m[3]);
		const localDate = new Date(year, month - 1, day, hours, minutes, 0, 0);
		baseMs = localDate.getTime();
	} else if (/^\d{14,17}$/.test(str)) {
		const parsed = $tw.utils.parseDate(str);
		if (parsed instanceof Date && !Number.isNaN(parsed.getTime())) {
			const isEndOfDaySentinel = parsed.getHours() === 23 &&
				parsed.getMinutes() === 59 &&
				parsed.getSeconds() === 59 &&
				parsed.getMilliseconds() === 999;
			if (!isEndOfDaySentinel) {
				return Math.floor(parsed.getTime());
			}
			if (Number(offsetMinutes) === 0 && defaultTimeStr && String(defaultTimeStr).trim() !== '23:59') {
				const localDate = new Date(
					parsed.getFullYear(),
					parsed.getMonth(),
					parsed.getDate(),
					hours,
					minutes,
					0,
					0,
				);
				return Math.floor(localDate.getTime());
			}
			baseMs = parsed.getTime();
		}
	} else if (/^\d{10,13}$/.test(str)) {
		const num = Number(str);
		baseMs = str.length === 10 ? num * 1000 : num;
	} else {
		const parsed = new Date(str);
		baseMs = parsed.getTime();
	}

	if (!Number.isFinite(baseMs) || baseMs <= 0) return null;
	const offsetMs = (Number(offsetMinutes) || 0) * 60 * 1000;
	return Math.floor(baseMs + offsetMs);
}

export async function loadPersistedRuleSchedules(host: PwaStorageHost): Promise<void> {
	if (host.ruleSchedulesLoaded || typeof indexedDB !== 'object') return;
	host.ruleSchedulesLoaded = true;
	try {
		const db = await openPushDb(host);
		try {
			const stored = await new Promise<unknown>((resolve, reject) => {
				const txn = db.transaction('state', 'readonly');
				const req = txn.objectStore('state').get('ruleSchedules');
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => reject(req.error);
			});
			if (stored && typeof stored === 'object') {
				for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
					if (typeof k === 'string' && typeof v === 'string') {
						host.syncedRuleSchedules.set(k, v);
					}
				}
			}
		} finally {
			db.close();
		}
	} catch (e) {
		console.warn('Could not load persisted rule schedules:', e);
	}
}

export async function savePersistedRuleSchedules(host: PwaStorageHost): Promise<void> {
	if (typeof indexedDB !== 'object') return;
	try {
		const obj = Object.fromEntries(host.syncedRuleSchedules.entries());
		const db = await openPushDb(host);
		try {
			await new Promise<void>((resolve, reject) => {
				const txn = db.transaction('state', 'readwrite');
				txn.objectStore('state').put(obj, 'ruleSchedules');
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			db.close();
		}
	} catch (e) {
		console.warn('Could not save persisted rule schedules:', e);
	}
}

export function scheduleNotificationRuleSync(host: PwaStorageHost, delayMs = 250): void {
	if (!host.isReady() || !navigator.onLine) return;
	clearTimeout(host.ruleSyncTimer);
	host.ruleSyncTimer = setTimeout(() => {
		syncNotificationRules(host).catch((e) => console.warn('Failed to sync notification rules:', e));
	}, delayMs);
}

export async function syncNotificationRules(host: PwaStorageHost): Promise<void> {
	if (!host.isReady() || !host.db || !host.pushKey || !host.mackey) return;
	const servers = await host.getSyncServers();
	if (servers.length === 0) return;

	await loadPersistedRuleSchedules(host);

	const ruleTitles = host.wiki.filterTiddlers(
		'[all[tiddlers+shadows]tag[$:/tags/NotificationRule]!has[draft.of]]',
	);
	const nextMap = new Map<string, string>();
	const upserts: Array<Record<string, unknown>> = [];
	const nowMs = Date.now();

	const renderText = (template: string, currentTiddler: string): string => {
		if (typeof host.wiki.renderText === 'function') {
			return host.wiki.renderText('text/plain', 'text/vnd.tiddlywiki', template, {
				variables: { currentTiddler },
			});
		}
		return template;
	};

	for (const ruleTitle of ruleTitles) {
		const ruleTiddler = host.wiki.getTiddler(ruleTitle);
		if (!ruleTiddler) continue;
		if (ruleTiddler.fields.disabled === 'yes' || ruleTiddler.fields.enabled === 'no') continue;

		const filter = ruleTiddler.fields.filter;
		if (typeof filter !== 'string' || !filter.trim()) continue;
		const ruleId = String(ruleTiddler.fields['rule-id'] || ruleTitle);
		const dateField = String(ruleTiddler.fields['date-field'] || 'due');
		const defaultTime = String(ruleTiddler.fields['default-time'] || '09:00');
		const offsetMinutes = Number(ruleTiddler.fields['offset-minutes'] || 0);
		const titleTemplate = String(
			ruleTiddler.fields['notify-title'] || ruleTiddler.fields['title-template'] || '{{!!title}}',
		);
		const bodyTemplate = String(ruleTiddler.fields['notify-body'] || ruleTiddler.fields['body-template'] || '');
		const tagTemplate = String(ruleTiddler.fields['notify-tag'] || ruleTiddler.fields['tag-template'] || '');
		const navTemplate = ruleTiddler.fields['navigate-to'];
		const openUrlTemplate = ruleTiddler.fields['open-url'];
		const urlField = typeof ruleTiddler.fields['url-field'] === 'string' ? ruleTiddler.fields['url-field'] : '';
		const clickAction = typeof ruleTiddler.fields['click-action'] === 'string'
			? ruleTiddler.fields['click-action']
			: undefined;
		let ruleActions: unknown[] | undefined;
		const rawRuleActions = ruleTiddler.fields['actions-json'] ?? ruleTiddler.fields.actions;
		if (typeof rawRuleActions === 'string' && rawRuleActions.trim()) {
			try {
				const parsed = JSON.parse(rawRuleActions) as unknown;
				if (Array.isArray(parsed)) ruleActions = parsed;
			} catch (_e) {
				// Ignore invalid JSON actions
			}
		}
		const actionsSig = ruleActions ? JSON.stringify(ruleActions) : '';

		let matchedTitles: string[] = [];
		try {
			matchedTitles = host.wiki.filterTiddlers(filter);
		} catch (e) {
			console.warn(`Invalid filter in NotificationRule ${ruleTitle}:`, e);
			continue;
		}

		for (const targetTitle of matchedTitles) {
			const targetTiddler = host.wiki.getTiddler(targetTitle);
			if (!targetTiddler || isDraftTiddler(targetTiddler)) continue;
			const rawDate = targetTiddler.getFieldString?.(dateField) ?? String(targetTiddler.fields[dateField] ?? '');
			const triggerAt = parseRuleTriggerAt(rawDate, defaultTime, offsetMinutes);
			if (!triggerAt || triggerAt <= nowMs - 60000) continue;

			const renderedTitle = renderText(titleTemplate, targetTitle).trim() || targetTitle;
			const renderedBody = bodyTemplate ? renderText(bodyTemplate, targetTitle).trim() : '';
			const renderedTag = tagTemplate ? renderText(tagTemplate, targetTitle).trim() : '';
			const renderedOpenUrl = typeof openUrlTemplate === 'string' && openUrlTemplate
				? renderText(openUrlTemplate, targetTitle).trim()
				: (urlField ? (targetTiddler.getFieldString?.(urlField) || '').trim() : '');
			const renderedNav = navTemplate !== undefined
				? renderText(String(navTemplate), targetTitle).trim()
				: (renderedOpenUrl ? '' : targetTitle);

			const scheduleId = await b64urlEnc(
				await host.titlehash(`rule:${ruleId}\0${targetTitle}\0${triggerAt}`),
			);
			const contentSig =
				`${triggerAt}\0${renderedTitle}\0${renderedBody}\0${renderedTag}\0${renderedNav}\0${renderedOpenUrl}\0${
					clickAction || ''
				}\0${actionsSig}`;
			nextMap.set(scheduleId, contentSig);

			if (host.syncedRuleSchedules.get(scheduleId) !== contentSig) {
				const payload = await encryptPushNotification(host, {
					title: renderedTitle,
					body: renderedBody,
					tag: renderedTag || `rule-${scheduleId.slice(0, 12)}`,
					actions: ruleActions,
					data: {
						navigateTo: renderedNav || undefined,
						tiddlerTitle: targetTitle,
						openUrl: renderedOpenUrl || undefined,
						clickAction: clickAction || undefined,
						ruleTitle,
						ruleId,
					},
				});
				if (payload) {
					upserts.push({
						scheduleId,
						triggerAt,
						payload,
						targetEndpoint: null,
					});
				}
			}
		}
	}

	const removals: string[] = [];
	for (const oldId of host.syncedRuleSchedules.keys()) {
		if (!nextMap.has(oldId)) {
			removals.push(oldId);
		}
	}

	if (upserts.length === 0 && removals.length === 0) return;

	let allSucceeded = true;
	for (const server of servers) {
		try {
			await host.rpcToServer(server, {
				op: 'sync_schedules',
				upserts: upserts.length > 0 ? upserts : undefined,
				removals: removals.length > 0 ? removals : undefined,
			});
		} catch (e) {
			allSucceeded = false;
			console.warn('Error syncing notification rules with server:', e);
		}
	}

	if (allSucceeded) {
		host.syncedRuleSchedules = nextMap;
		await savePersistedRuleSchedules(host);
	}
}

export async function computeAdhocScheduleId(host: PwaStorageHost, rawId?: unknown): Promise<string> {
	const idStr = typeof rawId === 'string' && rawId.trim().length > 0
		? rawId.trim()
		: await b64urlEnc(crypto.getRandomValues(new Uint8Array(12)));
	if (host.mackey) {
		return await b64urlEnc(await host.titlehash('adhoc:' + idStr));
	}
	return idStr;
}

export async function scheduleAdhocNotification(
	host: PwaStorageHost,
	paramObject: Record<string, unknown> = {},
): Promise<void> {
	if (!host.db || !host.pushKey || !host.mackey) return;
	const $tw = getTw();
	try {
		const servers = await host.getSyncServers();
		if (servers.length === 0) return;

		let triggerAt = NaN;
		const rawTriggerAt = paramObject.triggerAt ?? paramObject['trigger-at'] ?? paramObject.fireAt ??
			paramObject['fire-at'];
		const rawDelaySeconds = paramObject.delaySeconds ?? paramObject['delay-seconds'];
		const rawDelayMinutes = paramObject.delayMinutes ?? paramObject['delay-minutes'];
		if (rawTriggerAt !== undefined) {
			const raw = rawTriggerAt;
			if (/^\d{10,13}$/.test(String(raw).trim())) {
				const n = Number(String(raw).trim());
				triggerAt = String(raw).trim().length === 10 ? n * 1000 : n;
			} else if (/^\d{14,17}$/.test(String(raw).trim())) {
				const d = $tw.utils.parseDate(String(raw).trim());
				triggerAt = d instanceof Date ? d.getTime() : NaN;
			} else {
				triggerAt = new Date(raw as string | number | Date).getTime();
			}
		} else if (rawDelaySeconds !== undefined) {
			triggerAt = Date.now() + Number(rawDelaySeconds) * 1000;
		} else if (rawDelayMinutes !== undefined) {
			triggerAt = Date.now() + Number(rawDelayMinutes) * 60 * 1000;
		}
		if (!Number.isFinite(triggerAt) || triggerAt <= 0) {
			console.warn('tm-pwa-schedule-notification: missing or invalid triggerAt / delaySeconds');
			return;
		}

		const rawId = paramObject.id ?? paramObject.scheduleId ?? paramObject['schedule-id'];
		const scheduleId = await computeAdhocScheduleId(host, rawId);
		const title = String(paramObject.title || 'TiddlyWiki Reminder');
		const body = String(paramObject.body || '');
		const tag = String(paramObject.tag || `adhoc-${scheduleId.slice(0, 12)}`);
		const scope = paramObject.scope === 'all' ? 'all' : 'device';
		const targetEndpoint = scope === 'all' ? null : (host.pushEndpoint || null);
		const navTarget = paramObject.navigateTo ?? paramObject['navigate-to'] ?? paramObject.tiddlerTitle ??
			paramObject['tiddler-title'];
		const openUrl = paramObject.openUrl ?? paramObject['open-url'];
		const clickAction = paramObject.clickAction ?? paramObject['click-action'];
		let actions: unknown[] | undefined;
		const rawActions = paramObject.actions ?? paramObject['actions-json'];
		if (Array.isArray(rawActions)) {
			actions = rawActions;
		} else if (typeof rawActions === 'string' && rawActions.trim()) {
			try {
				const parsed = JSON.parse(rawActions) as unknown;
				if (Array.isArray(parsed)) actions = parsed;
			} catch (_e) {
				// Ignore invalid JSON actions
			}
		}

		let hookData: unknown;
		const rawHookData = paramObject.hookData ?? paramObject['hook-data'];
		if (rawHookData && typeof rawHookData === 'object') {
			hookData = rawHookData;
		} else if (typeof rawHookData === 'string' && rawHookData.trim()) {
			try {
				hookData = JSON.parse(rawHookData);
			} catch (_e) {
				hookData = rawHookData;
			}
		}

		const payload = await encryptPushNotification(host, {
			title,
			body,
			tag,
			actions,
			data: {
				navigateTo: navTarget || undefined,
				tiddlerTitle: (paramObject.tiddlerTitle ?? paramObject['tiddler-title'] ?? navTarget) || undefined,
				openUrl: openUrl || undefined,
				clickAction: clickAction || undefined,
				hookData: hookData !== undefined ? hookData : undefined,
				scheduleId: rawId || scheduleId,
			},
		});
		if (!payload) return;

		for (const server of servers) {
			await host.rpcToServer(server, {
				op: 'sync_schedules',
				upserts: [{
					scheduleId,
					triggerAt: Math.floor(triggerAt),
					payload,
					targetEndpoint,
				}],
			});
		}
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushResult',
			text: host.pushEndpoint
				? `Scheduled "${title}" for ${new Date(triggerAt).toLocaleTimeString()}.`
				: `Scheduled "${title}", but Push Notifications are not enabled on this device yet! Click "Enable Push Notifications on This Device" first.`,
		});
	} catch (e) {
		console.error('Failed to schedule ad-hoc notification:', e);
	}
}

export async function cancelAdhocNotification(
	host: PwaStorageHost,
	paramObject: Record<string, unknown> = {},
): Promise<void> {
	const rawId = paramObject.id ?? paramObject.scheduleId ?? paramObject['schedule-id'];
	if (!host.db || !host.mackey || !rawId) return;
	try {
		const servers = await host.getSyncServers();
		if (servers.length === 0) return;
		const scheduleId = await computeAdhocScheduleId(host, rawId);
		for (const server of servers) {
			await host.rpcToServer(server, {
				op: 'sync_schedules',
				removals: [scheduleId],
			});
		}
	} catch (e) {
		console.error('Failed to cancel ad-hoc notification:', e);
	}
}

export async function loadPersistedWatchers(host: PwaStorageHost): Promise<void> {
	if (host.watchersLoaded || typeof indexedDB !== 'object') return;
	host.watchersLoaded = true;
	try {
		const db = await openPushDb(host);
		try {
			const stored = await new Promise<unknown>((resolve, reject) => {
				const txn = db.transaction('state', 'readonly');
				const req = txn.objectStore('state').get('syncedWatchers');
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => reject(req.error);
			});
			if (stored && typeof stored === 'object') {
				for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
					if (typeof k === 'string' && typeof v === 'string') {
						host.syncedWatchers.set(k, v);
					}
				}
			}
		} finally {
			db.close();
		}
	} catch (e) {
		console.warn('Could not load persisted watchers:', e);
	}
}

export async function savePersistedWatchers(host: PwaStorageHost): Promise<void> {
	if (typeof indexedDB !== 'object') return;
	try {
		const obj = Object.fromEntries(host.syncedWatchers.entries());
		const db = await openPushDb(host);
		try {
			await new Promise<void>((resolve, reject) => {
				const txn = db.transaction('state', 'readwrite');
				txn.objectStore('state').put(obj, 'syncedWatchers');
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			db.close();
		}
	} catch (e) {
		console.warn('Could not save persisted watchers:', e);
	}
}

export function scheduleWatcherSync(host: PwaStorageHost): void {
	if (!host.isReady() || !navigator.onLine) return;
	clearTimeout(host.watcherSyncTimer);
	host.watcherSyncTimer = setTimeout(() => {
		syncWatchers(host).catch((e) => console.warn('Failed to sync pwa-watchers:', e));
	}, 1500);
}

export async function syncWatchers(host: PwaStorageHost): Promise<void> {
	if (!host.isReady() || !host.db || !host.mackey || !host.watcherSignKey || !host.watcherPubKeyB64) {
		return;
	}
	const $tw = getTw();
	const servers = await host.getSyncServers();
	if (servers.length === 0) return;

	await loadPersistedWatchers(host);

	const watcherTitles = host.wiki.filterTiddlers(
		'[all[tiddlers+shadows]module-type[pwa-watcher]!has[draft.of]]',
	);
	const nextMap = new Map<string, string>();
	const watchersToUpload: Array<Record<string, unknown>> = [];
	const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

	for (const wTitle of watcherTitles) {
		const wTiddler = host.wiki.getTiddler(wTitle);
		if (!wTiddler) continue;
		if (wTiddler.fields.disabled === 'yes' || wTiddler.fields.enabled === 'no') continue;

		const codeSource = typeof wTiddler.fields.text === 'string' ? wTiddler.fields.text : '';
		if (!codeSource.trim()) continue;

		const watcherId = String(wTiddler.fields['watcher-id'] || wTitle).trim();
		const allowedHosts = String(wTiddler.fields['allowed-hosts'] || '').trim();
		const scheduleCron = String(wTiddler.fields['schedule-cron'] || '0 * * * *').trim();
		const timezone = String(wTiddler.fields.timezone || browserTimezone).trim() || 'UTC';
		const targetFilter = String(wTiddler.fields['target-filter'] || wTiddler.fields['config-filter'] || '').trim();
		const rawWatchedFields = $tw.utils.parseStringArray(wTiddler.fields['watched-fields'] || 'title') || ['title'];
		const sortedFieldNames = [...new Set(rawWatchedFields.length > 0 ? rawWatchedFields : ['title'])].sort();

		const watchedItems: Array<{ title: string; fields: Record<string, string> }> = [];
		if (targetFilter) {
			let matchedTitles: string[] = [];
			try {
				matchedTitles = host.wiki.filterTiddlers(targetFilter);
			} catch (e) {
				console.warn(`Invalid target-filter in pwa-watcher ${wTitle}:`, e);
				continue;
			}
			for (const itemTitle of matchedTitles) {
				const itemTid = host.wiki.getTiddler(itemTitle);
				if (!itemTid || isDraftTiddler(itemTid)) continue;
				const fields: Record<string, string> = {};
				for (const fName of sortedFieldNames) {
					fields[fName] = String(itemTid.getFieldString?.(fName) ?? itemTid.fields[fName] ?? '');
				}
				watchedItems.push({
					title: String(itemTitle),
					fields,
				});
			}
		}

		const codeHash = await b64urlEnc(await crypto.subtle.digest('SHA-256', utfenc.encode(codeSource)));
		const canonicalPayload = JSON.stringify({
			watcherId,
			codeHash,
			allowedHosts,
			scheduleCron,
			timezone,
			watchedItems,
		});
		const sigBuf = await crypto.subtle.sign(
			{ name: 'Ed25519' },
			host.watcherSignKey,
			utfenc.encode(canonicalPayload),
		);
		const signature = await b64urlEnc(sigBuf);

		nextMap.set(watcherId, signature);
		if (host.syncedWatchers.get(watcherId) !== signature) {
			watchersToUpload.push({
				watcherId,
				codeHash,
				codeSource,
				allowedHosts,
				scheduleCron,
				timezone,
				watchedItems,
				signature,
			});
		}
	}

	const removedWatcherIds: string[] = [];
	for (const oldId of host.syncedWatchers.keys()) {
		if (!nextMap.has(oldId)) {
			removedWatcherIds.push(oldId);
		}
	}

	if (watchersToUpload.length === 0 && removedWatcherIds.length === 0) return;

	let allSucceeded = true;
	for (const server of servers) {
		try {
			await host.rpcToServer(server, {
				op: 'sync_watchers',
				watcherPubKey: host.watcherPubKeyB64,
				watchers: watchersToUpload.length > 0 ? watchersToUpload : undefined,
				removedWatcherIds: removedWatcherIds.length > 0 ? removedWatcherIds : undefined,
			});
		} catch (e) {
			allSucceeded = false;
			console.warn('Error syncing pwa-watchers with server:', e);
		}
	}

	if (allSucceeded) {
		host.syncedWatchers = nextMap;
		await savePersistedWatchers(host);
	}
	await refreshServerWatchers(host);
}

export async function refreshServerWatchers(host: PwaStorageHost): Promise<void> {
	if (!host.db || !host.mackey) return;
	try {
		for (const tidname of host.wiki.getTiddlersWithTag('$:/temp/TiddlyPWAWatcher')) {
			host.wiki.deleteTiddler(tidname);
		}
		const servers = await host.getSyncServers();
		if (servers.length === 0) {
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWAWatcherCount', text: '0' });
			return;
		}
		const primaryServer = servers[0];
		const res = await host.rpcToServer(primaryServer, { op: 'list_watchers' });
		const list = Array.isArray(res.watchers) ? (res.watchers as Array<Record<string, unknown>>) : [];
		for (const w of list) {
			const watcherId = String(w.watcherId || '');
			host.wiki.addTiddler({
				title: '$:/temp/TiddlyPWAWatchers/' + watcherId,
				tags: ['$:/temp/TiddlyPWAWatcher'],
				'watcher-id': watcherId,
				'schedule-cron': String(w.scheduleCron || ''),
				timezone: String(w.timezone || 'UTC'),
				'allowed-hosts': String(w.allowedHosts || ''),
				'last-run': typeof w.lastRunAt === 'number' && w.lastRunAt > 0
					? new Date(w.lastRunAt).toLocaleString()
					: 'never',
				'last-error': String(w.lastError || ''),
			});
		}
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAWatcherCount', text: String(list.length) });
	} catch (e) {
		console.warn('Could not refresh server watcher list:', e);
	}
}

export async function runWatcherNow(host: PwaStorageHost, watcherId: string): Promise<void> {
	if (!host.db || !host.mackey || !watcherId) return;
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWAPushResult',
		text: `Running watcher "${watcherId}" on server…`,
	});
	try {
		await syncWatchers(host);
		const servers = await host.getSyncServers();
		if (servers.length === 0) return;
		const primaryServer = servers[0];
		const res = await host.rpcToServer(primaryServer, {
			op: 'run_watcher',
			watcherId: String(watcherId),
		});
		if (!res.ok) {
			throw new Error(String(res.error || 'Watcher execution failed'));
		}
		await refreshServerWatchers(host);
		const patchesStaged = typeof res.patchesStaged === 'number' ? res.patchesStaged : 0;
		const notificationsSent = typeof res.notificationsSent === 'number' ? res.notificationsSent : 0;
		if (patchesStaged > 0) {
			host.backgroundSync();
		}
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushResult',
			text:
				`Watcher "${watcherId}" finished: ${notificationsSent} notification(s) sent, ${patchesStaged} patch(es) staged.`,
		});
	} catch (e) {
		const err = e as { message?: string } | null;
		console.error('Failed to run watcher on server:', e);
		await refreshServerWatchers(host);
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPushResult',
			text: `Watcher "${watcherId}" error: ` + (err?.message || String(e)),
		});
	}
}

export function applySingleWatcherPatchSpec(host: PwaStorageHost, spec: Record<string, unknown>): Tw5Tiddler[] {
	const $tw = getTw();
	const savedTiddlers: Tw5Tiddler[] = [];
	if (!spec || typeof spec !== 'object') return savedTiddlers;
	const patchTarget = spec.patchTarget as { title?: string; fields?: Record<string, unknown> } | undefined;
	if (patchTarget && typeof patchTarget === 'object') {
		const targetTitle = patchTarget.title;
		if (typeof targetTitle === 'string' && targetTitle.length > 0) {
			const existing = host.wiki.getTiddler(targetTitle);
			const baseFields = existing ? existing.fields : { title: targetTitle, created: new Date() };
			const nextFields: Record<string, unknown> = {
				...baseFields,
				...(patchTarget.fields && typeof patchTarget.fields === 'object' ? patchTarget.fields : {}),
				title: targetTitle,
				modified: new Date(),
			};
			const tid = new $tw.Tiddler(nextFields);
			host.wiki.addTiddler(tid);
			savedTiddlers.push(tid);
		}
	}
	const createTiddler = spec.createTiddler as {
		title?: string;
		fields?: Record<string, unknown>;
		[key: string]: unknown;
	} | undefined;
	if (createTiddler && typeof createTiddler === 'object') {
		const newTitle = createTiddler.title;
		if (typeof newTitle === 'string' && newTitle.length > 0) {
			const existing = host.wiki.getTiddler(newTitle);
			const extraFields = createTiddler.fields && typeof createTiddler.fields === 'object'
				? createTiddler.fields
				: createTiddler;
			const nextFields: Record<string, unknown> = {
				...(existing ? existing.fields : { created: new Date() }),
				...extraFields,
				title: newTitle,
				modified: new Date(),
			};
			delete nextFields.fields;
			const tid = new $tw.Tiddler(nextFields);
			host.wiki.addTiddler(tid);
			savedTiddlers.push(tid);
		}
	}
	return savedTiddlers;
}

export function recordAppliedPatchId(host: PwaStorageHost, patchId: string): void {
	if (host.appliedPatchIds.has(patchId)) return;
	host.appliedPatchIds.add(patchId);
	if (host.appliedPatchIds.size > 1000) {
		const oldest = host.appliedPatchIds.values().next().value;
		if (oldest !== undefined) host.appliedPatchIds.delete(oldest);
	}
}

export async function applyPendingWatcherPatches(
	host: PwaStorageHost,
	pendingPatches: Array<Record<string, unknown>>,
): Promise<void> {
	if (!Array.isArray(pendingPatches) || pendingPatches.length === 0) return;
	const $tw = getTw();
	for (const entry of pendingPatches) {
		if (!entry || typeof entry.patchId !== 'string') continue;
		if (host.appliedPatchIds.has(entry.patchId)) {
			host.ackedPatchIds.add(entry.patchId);
			continue;
		}
		try {
			if (entry.patch && typeof entry.patch === 'object') {
				const savedTiddlers = applySingleWatcherPatchSpec(host, entry.patch as Record<string, unknown>);
				for (const tid of savedTiddlers) {
					await host._saveTiddler(tid);
				}
			}
			recordAppliedPatchId(host, entry.patchId);
			host.ackedPatchIds.add(entry.patchId);
			if (entry.patch && typeof entry.patch === 'object') {
				try {
					$tw.hooks.invokeHook('th-pwa-watcher-action', entry);
				} catch (e) {
					console.error('Error in th-pwa-watcher-action hook:', e);
				}
			}
		} catch (e) {
			console.error('Failed to persist pending watcher patch:', entry.patchId, e);
		}
	}
}

export async function drainPendingPushSnoozes(
	host: PwaStorageHost,
	directEvent: Record<string, unknown> | null = null,
): Promise<number> {
	if (!host.isReady()) return 0;
	let snoozes: Array<Record<string, unknown>> = [];
	if (typeof indexedDB === 'object') {
		try {
			const db = await openPushDb(host);
			try {
				snoozes = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
					const txn = db.transaction('state', 'readwrite');
					const store = txn.objectStore('state');
					const getReq = store.get('pendingSnoozes');
					let result: Array<Record<string, unknown>> = [];
					getReq.onsuccess = () => {
						result = Array.isArray(getReq.result) ? (getReq.result as Array<Record<string, unknown>>) : [];
						if (result.length > 0) {
							store.delete('pendingSnoozes');
						}
					};
					txn.oncomplete = () => resolve(result);
					txn.onerror = () => reject(txn.error);
				});
			} finally {
				db.close();
			}
		} catch (e) {
			console.warn('Failed to drain pending push snoozes:', e);
		}
	}
	if (snoozes.length === 0 && directEvent) {
		snoozes = [directEvent];
	}
	let scheduled = 0;
	for (const ev of snoozes) {
		if (!ev || typeof ev !== 'object') continue;
		const triggerAt = Number(ev.triggerAt);
		const snoozeMinutes = Number(ev.snoozeMinutes) || 60;
		const targetTriggerAt = Number.isFinite(triggerAt) && triggerAt > Date.now()
			? triggerAt
			: Date.now() + snoozeMinutes * 60_000;
		const data = (ev.data && typeof ev.data === 'object' ? ev.data : {}) as Record<string, unknown>;
		await scheduleAdhocNotification(host, {
			title: ev.title || ev.tiddlerTitle || 'TiddlyWiki Reminder',
			body: ev.body || `Snoozed for ${snoozeMinutes} min`,
			tag: ev.tag || undefined,
			triggerAt: targetTriggerAt,
			tiddlerTitle: ev.tiddlerTitle || data.tiddlerTitle || undefined,
			navigateTo: ev.navigateTo || data.navigateTo || ev.tiddlerTitle || undefined,
			openUrl: data.openUrl || undefined,
			clickAction: data.clickAction || undefined,
			hookData: data.hookData,
			id: data.scheduleId ? `${String(data.scheduleId)}-snooze` : undefined,
		});
		scheduled++;
	}
	return scheduled;
}

export async function drainPendingPushClicks(
	host: PwaStorageHost,
	runAfterSync = false,
): Promise<void> {
	if (!host.isReady() || typeof indexedDB !== 'object') return;
	const $tw = getTw();
	let clicks: Array<Record<string, unknown>> = [];
	try {
		const db = await openPushDb(host);
		try {
			clicks = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
				const txn = db.transaction('state', 'readwrite');
				const store = txn.objectStore('state');
				const getReq = store.get('pendingClicks');
				let result: Array<Record<string, unknown>> = [];
				getReq.onsuccess = () => {
					result = Array.isArray(getReq.result) ? (getReq.result as Array<Record<string, unknown>>) : [];
					if (result.length > 0) {
						store.delete('pendingClicks');
					}
				};
				txn.oncomplete = () => resolve(result);
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			db.close();
		}
	} catch (e) {
		console.warn('Failed to drain pending push clicks:', e);
		return;
	}

	if (Array.isArray(host.deferredPushClicks) && host.deferredPushClicks.length > 0 && runAfterSync) {
		clicks = [...host.deferredPushClicks, ...clicks];
		host.deferredPushClicks = [];
	}

	for (const click of clicks) {
		const action = typeof click.action === 'string' && click.action ? click.action : 'default';
		const data = (click.data && typeof click.data === 'object' ? click.data : {}) as Record<string, unknown>;
		const actionPatches = data.actionPatches as Record<string, Record<string, unknown>> | undefined;
		const actionSpec = actionPatches && typeof actionPatches === 'object' ? actionPatches[action] : null;
		const navTitle = actionSpec?.navigateTo || data.navigateTo || data.tiddlerTitle;

		if (
			!runAfterSync &&
			navigator.onLine &&
			typeof navTitle === 'string' &&
			navTitle.length > 0 &&
			!host.wiki.tiddlerExists(navTitle) &&
			!host.wiki.isShadowTiddler?.(navTitle)
		) {
			if (!host.deferredPushClicks) host.deferredPushClicks = [];
			host.deferredPushClicks.push(click);
			continue;
		}

		if (actionSpec) {
			applySingleWatcherPatchSpec(host, actionSpec);
		}
		if (typeof navTitle === 'string' && navTitle.length > 0 && $tw.Story) {
			try {
				const story = new $tw.Story({ wiki: host.wiki });
				story.navigateTiddler(navTitle);
			} catch (e) {
				console.warn('Could not navigate to notification target tiddler:', e);
			}
		}
		try {
			$tw.hooks.invokeHook('th-pwa-notification-action', {
				...click,
				navigateTo: navTitle || null,
				openUrl: actionSpec?.openUrl || data.openUrl || null,
				clickAction: actionSpec?.clickAction || data.clickAction || null,
				hookData: actionSpec?.hookData ?? data.hookData ?? null,
			});
		} catch (e) {
			console.error('Error in th-pwa-notification-action hook:', e);
		}
	}
}

export async function drainStagedCaptures(
	host: PwaStorageHost,
): Promise<{ drainedCount: number; createdTitles: string[]; failedIds: string[] }> {
	if (!host.isReady()) return { drainedCount: 0, createdTitles: [], failedIds: [] };
	if (host._drainingCaptures) return host._drainingCaptures;
	const $tw = getTw();
	const run = (async () => {
		try {
			const shareTarget = host.getShareTarget();
			if (!shareTarget || typeof shareTarget.drainStagedCaptures !== 'function') {
				return { drainedCount: 0, createdTitles: [], failedIds: [] };
			}
			const res = await shareTarget.drainStagedCaptures({
				storeOptions: { pushKey: host.pushKey || undefined },
				registerBinaryBlob: async (title: string, rawBytes: Uint8Array, mimeType: string) => {
					const encoded = await encodeBinaryBytes(rawBytes);
					return await host.registerBinaryBlob(title, encoded, mimeType);
				},
				onWebClip: (item: unknown) => {
					if ($tw.rootWidget && typeof $tw.rootWidget.dispatchEvent === 'function') {
						const unhandled = $tw.rootWidget.dispatchEvent({
							type: 'tm-pwa-clip-staged',
							param: JSON.stringify(item),
							paramObject: item,
						});
						return unhandled === false;
					}
					return false;
				},
			});
			if (res && res.drainedCount > 0) {
				host.backgroundSync();
			}
			return res;
		} catch (e) {
			console.warn('Failed to drain staged captures:', e);
			return { drainedCount: 0, createdTitles: [], failedIds: [] };
		} finally {
			host._drainingCaptures = null;
		}
	})();
	host._drainingCaptures = run;
	return await run;
}

export async function stageWebClipFromHashParam(
	host: PwaStorageHost,
	rawValue: string,
	compressed: boolean,
): Promise<boolean> {
	const base64UrlToBytes = (str: string) => {
		let b64 = String(str).trim().replace(/-/g, '+').replace(/_/g, '/');
		while (b64.length % 4 !== 0) b64 += '=';
		const bin = atob(b64);
		const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		return bytes;
	};
	let jsonText: string;
	const rawBytes = base64UrlToBytes(rawValue);
	if (compressed) {
		if (typeof DecompressionStream !== 'function') {
			throw new Error('DecompressionStream is not available for #clipz= fragment');
		}
		const ds = new DecompressionStream('deflate-raw');
		const writer = ds.writable.getWriter();
		const writePromise = writer.write(rawBytes).then(() => writer.close());
		const decompressedBuf = await new Response(ds.readable).arrayBuffer();
		await writePromise;
		jsonText = new TextDecoder().decode(decompressedBuf);
	} else {
		jsonText = new TextDecoder().decode(rawBytes);
	}
	const clipPayload = JSON.parse(jsonText) as Record<string, unknown>;
	if (!clipPayload || typeof clipPayload !== 'object') return false;
	const captureStore = host.getCaptureStore();
	if (!captureStore || typeof captureStore.stageCaptureItem !== 'function') return false;
	const textParts: string[] = [];
	if (typeof clipPayload.selection === 'string' && clipPayload.selection.trim()) {
		textParts.push(clipPayload.selection.trim());
	}
	if (typeof clipPayload.text === 'string' && clipPayload.text.trim()) {
		textParts.push(clipPayload.text.trim());
	}
	const extraFields: Record<string, unknown> = {
		...(clipPayload.fields && typeof clipPayload.fields === 'object'
			? (clipPayload.fields as Record<string, unknown>)
			: {}),
	};
	if (typeof clipPayload.author === 'string' && clipPayload.author.trim()) {
		extraFields.author = clipPayload.author.trim();
	}
	if (typeof clipPayload.published === 'string' && clipPayload.published.trim()) {
		extraFields.published = clipPayload.published.trim();
	}
	if (typeof clipPayload.site === 'string' && clipPayload.site.trim()) {
		extraFields.site = clipPayload.site.trim();
	}
	await captureStore.stageCaptureItem(
		{
			source: 'web-clipper',
			title: typeof clipPayload.title === 'string' ? clipPayload.title : '',
			text: textParts.join('\n\n'),
			url: typeof clipPayload.url === 'string' ? clipPayload.url : '',
			tags: Array.isArray(clipPayload.tags) ? clipPayload.tags : ['Clipped', 'Inbox'],
			fields: extraFields,
		},
		{ pushKey: host.pushKey || undefined },
	);
	return true;
}

export function ensureTabCoordinator(host: PwaStorageHost): TabCoordinator | null {
	const clientId = host.browserToken || '';
	if (host.tabCoord && (!clientId || host.tabCoordClientId === clientId)) {
		return host.tabCoord;
	}
	if (host.tabCoord && !host.startedMonitor) {
		try {
			host.tabCoordUnsub?.();
		} catch (_e) {
			// ignore
		}
		try {
			host.tabCoord.close();
		} catch (_e) {
			// ignore
		}
		host.tabCoord = null;
		host.tabCoordUnsub = null;
	}
	if (!host.tabCoord) {
		const injected = host.getTabCoordModule?.();
		const CoordCtor = typeof injected?.TabCoordinator === 'function' ? injected.TabCoordinator : TabCoordinator;
		host.tabCoordClientId = clientId;
		host.tabCoord = new CoordCtor({
			wikiId: host.getScopePath(),
			clientId,
		});
		host.tabCoordUnsub = host.tabCoord.subscribe((evt) => {
			void handleTabCoordEvent(host, evt).catch(() => {});
		});
	}
	return host.tabCoord;
}

export function broadcastTabEvent(host: PwaStorageHost, event: BroadcastEvent): boolean {
	const coord = ensureTabCoordinator(host);
	if (coord && typeof coord.broadcast === 'function') {
		coord.broadcast(event);
		return true;
	}
	return false;
}

export async function handleTabCoordEvent(host: PwaStorageHost, evt: BroadcastEvent): Promise<void> {
	if (!evt || typeof evt !== 'object') return;
	const $tw = getTw();
	if (evt.origin && host.browserToken && evt.origin === host.browserToken) {
		return;
	}
	if (evt.type === 'tiddlers-updated') {
		const titles = Array.isArray(evt.titles) ? evt.titles : [];
		const deletedTitles = Array.isArray(evt.deletedTitles) ? evt.deletedTitles : [];
		for (const title of deletedTitles) {
			if (typeof title === 'string' && title) {
				host.deletedQueue.add(title);
			}
		}
		for (const title of titles) {
			if (typeof title !== 'string' || !title) continue;
			const draftTitle = host.wiki.findDraft?.(title) || `Draft of '${title}'`;
			if (host.wiki.tiddlerExists(draftTitle) && host.db && host.mackey && host.enckeys) {
				try {
					const remoteTid = await host._loadTiddler(title);
					if (remoteTid) {
						host.checkDraftCollision(title, remoteTid, new Date());
					}
				} catch (e) {
					console.warn('Could not check cross-tab draft collision:', e);
				}
			}
			host.modifiedQueue.add(title);
		}
		if (titles.length > 0 || deletedTitles.length > 0) {
			$tw.syncer?.syncFromServer?.();
			clearTimeout(host.tabChangesReflTimer);
			host.tabChangesReflTimer = setTimeout(() => {
				host.reflectSyncServers().catch(() => {});
				host.reflectStorageInfo();
				host.refreshUnsyncedCount().catch(() => {});
				if (deletedTitles.length > 0) {
					host.updateTrashCount(true).catch(() => {});
				}
			}, 2000);
		}
	} else if (evt.type === 'sync-status') {
		if (!host.isRealtimeLeader && isRealtimeSyncEnabled(host)) {
			if (evt.state === 'disabled') {
				setRealtimeStatus(host, 'disabled', evt.status || 'disabled');
			} else {
				const summary = evt.state === 'connected'
					? 'connected (via leader tab)'
					: `${evt.state || 'connected'} (via leader tab)`;
				setRealtimeStatus(host, 'follower', summary);
			}
		}
	} else if (evt.type === 'servers-updated') {
		host.reflectSyncServers().catch(() => {});
	} else if (evt.type === 'session-updated') {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWARemembered',
			text: evt.remembered ? 'yes' : 'no',
		});
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWABiometricConfigured',
			text: evt.biometric ? 'yes' : 'no',
		});
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWALocalBiometric',
			text: evt.biometric ? 'yes' : 'no',
		});
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWATrustedDevice',
			text: evt.remembered && !evt.biometric ? 'yes' : 'no',
		});
		if (!evt.biometric) {
			host.biometricSession = null;
		}
		host.syncVaultLockConfig?.();
	} else if (evt.type === 'plugins-updated') {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPluginUpdatePending', text: 'yes' });
		host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
	} else if (evt.type === 'conflicts-updated') {
		host.updateConflictCount(false);
	} else if (evt.type === 'vault-activity') {
		if (host.vaultLock && typeof evt.at === 'number') {
			host.vaultLock.recordActivity({ remote: true, at: evt.at });
		}
	} else if (evt.type === 'close-db') {
		if (host.syncTimer) {
			clearTimeout(host.syncTimer);
			host.syncTimer = null;
		}
		stopRealtimeMonitor(host, 'disabled');
		host.enckeys = undefined;
		host.mackey = undefined;
		if (host.db) {
			try {
				host.db.close();
			} catch (_e) {
				// ignore
			}
			host.db = undefined;
		}
	} else if (evt.type === 'vault-locked') {
		if (evt.reason) {
			await host.lockVault({ reason: evt.reason, fromBroadcast: true });
			return;
		}
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'no' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrustedDevice', text: 'no' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'no' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: 'no' });
		host.biometricSession = null;
		host.syncVaultLockConfig?.();
	}
}

export function isRealtimeSyncEnabled(host: PwaStorageHost): boolean {
	const val = host.wiki.getTiddlerText('$:/config/TiddlyPWA/RealtimeSync', 'yes');
	return String(val).trim().toLowerCase() !== 'no';
}

export function setRealtimeStatus(
	host: PwaStorageHost,
	state: string,
	statusText: string,
	{ broadcast = false } = {},
): void {
	host.realtimeState = state;
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWARealtimeState', text: state });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWARealtime', text: statusText });
	if (broadcast) {
		broadcastTabEvent(host, { type: 'sync-status', state, status: statusText });
	}
}

export function buildSseUrl(server: PrimarySyncServerRecord): string {
	const baseHref = typeof document !== 'undefined' && document.location
		? document.location.href
		: (typeof location !== 'undefined' && location.href ? location.href : 'https://localhost/');
	const parsed = new URL(server.url, baseHref);
	parsed.search = '';
	parsed.hash = '';
	const token = typeof server.token === 'string' ? server.token : '';
	const halftoken = token.length >= 2 ? token.slice(0, Math.floor(token.length / 2)) : '';
	const dupSuffix = halftoken ? `/${halftoken}/tid.dly` : '';
	if (dupSuffix && parsed.pathname.endsWith(dupSuffix)) {
		parsed.pathname = parsed.pathname.slice(0, -dupSuffix.length) + '/api/events';
	} else if (parsed.pathname.endsWith('/tid.dly')) {
		parsed.pathname = parsed.pathname.slice(0, -'/tid.dly'.length) + '/api/events';
	} else {
		const base = parsed.pathname.endsWith('/') ? parsed.pathname.slice(0, -1) : parsed.pathname;
		parsed.pathname = `${base}/api/events`;
	}
	return parsed.href;
}

export function scheduleRealtimePull(host: PwaStorageHost, delayMs = 250): void {
	if ((typeof navigator !== 'undefined' && navigator.onLine === false) || !host.isReady()) return;
	if (host.realtimePullTimer) clearTimeout(host.realtimePullTimer);
	host.realtimePullTimer = setTimeout(() => {
		host.realtimePullTimer = null;
		host.backgroundSync();
	}, delayMs);
}

function disconnectSseClient(host: PwaStorageHost): void {
	if (host.sseClient) {
		host.sseClient.disconnect();
		host.sseClient = null;
	}
}

export async function startRealtimeMonitorInner(host: PwaStorageHost): Promise<void> {
	const gen = bumpMonitorGen(host);
	if (!isRealtimeSyncEnabled(host)) {
		setRealtimeStatus(host, 'disabled', 'disabled', { broadcast: true });
		return;
	}
	if (!host.db) return;
	const servers = await host.getSyncServers();
	if (!isMonitorGenActive(host, gen)) return;
	if (servers.length === 0) {
		setRealtimeStatus(host, 'disabled', 'no sync servers', { broadcast: true });
		return;
	}
	disconnectSseClient(host);
	const server = servers[~~(Math.random() * servers.length)];
	if (host.deviceRevoked) {
		setRealtimeStatus(host, 'disabled', 'revoked (EDEVICEREVOKED)', { broadcast: true });
		return;
	}
	const sseUrl = buildSseUrl(server);
	const authcode = host.mackey ? await b64enc(await host.titlehash(server.token)).catch(() => null) : null;
	if (!isMonitorGenActive(host, gen)) return;
	const getHeaders = async () => {
		const signed = await host.buildSignedDeviceHeaders({
			method: 'GET',
			url: sseUrl,
			op: 'sse',
		});
		const headers: Record<string, string> = {
			'X-Client-Id': host.browserToken || '',
			...signed,
		};
		const hasSyncedBefore = server.lastSync && new Date(server.lastSync).getTime() > 0;
		if (hasSyncedBefore && authcode) {
			headers['X-TiddlyPWA-Halftoken'] = server.token.slice(0, Math.floor(server.token.length / 2));
			headers['X-TiddlyPWA-Authcode'] = authcode;
			host.monitorUsingHalftoken = true;
		} else {
			headers['X-TiddlyPWA-Token'] = server.token;
			if (authcode) {
				headers['X-TiddlyPWA-Authcode'] = authcode;
			}
			host.monitorUsingHalftoken = false;
		}
		return headers;
	};

	setRealtimeStatus(host, 'connecting', `connecting to ${sseUrl}`, { broadcast: true });
	const serverKey = host.getServerSyncKey(server);
	const injected = host.getTabCoordModule?.();
	const SseCtor = typeof injected?.SseClient === 'function' ? injected.SseClient : SseClient;
	if (!isMonitorGenActive(host, gen)) return;
	disconnectSseClient(host);
	const client = new SseCtor({
		url: sseUrl,
		getHeaders,
		clientId: host.browserToken || '',
		fetchFn: async (input, init) => {
			if (!isMonitorGenActive(host, gen)) {
				return new Response(null, { status: 499 });
			}
			if (!host._registeredDeviceServers?.has(serverKey) && !host.deviceRevoked) {
				try {
					await host.ensureDeviceRegistered(server);
				} catch (_e) {
					// If revoked or unregistered, handle below or let backoff retry
				}
			}
			if (host.deviceRevoked) {
				return new Response(JSON.stringify({ error: 'EDEVICEREVOKED' }), {
					status: 403,
					headers: { 'content-type': 'application/json' },
				});
			}
			let resp = await fetch(input, init);
			const serverTimeRaw = resp.headers?.get?.('x-server-time');
			if (serverTimeRaw) {
				const serverMs = Number(serverTimeRaw);
				if (Number.isFinite(serverMs) && serverMs > 1_000_000_000_000) {
					host._serverClockOffsetMs = serverMs - Date.now();
				}
			}
			if (resp.status === 426) {
				host.handleUpgradeRequired?.();
				return resp;
			}
			if (resp.status === 401) {
				const errJson = await resp
					.clone()
					.json()
					.then((d: Record<string, unknown>) => d)
					.catch(() => ({} as Record<string, unknown>));
				if (errJson?.error === 'ETIMESYNC' || errJson?.error === 'EREPLAY') {
					const freshHeaders = await getHeaders();
					resp = await fetch(input, { ...init, headers: freshHeaders });
				}
			}
			if (resp.status === 403) {
				const errJson = await resp
					.clone()
					.json()
					.then((d: Record<string, unknown>) => d)
					.catch(() => ({} as Record<string, unknown>));
				const errCode = typeof errJson?.error === 'string' ? errJson.error : null;
				if (errCode === 'EDEVICEUNREGISTERED') {
					handleDeviceUnregistered(host, server);
				} else if (errCode === 'EDEVICEREVOKED') {
					await host.handleDeviceRevoked({ wipeRequested: Boolean(errJson?.wipeRequested) });
				}
			}
			return resp;
		},
		onEvent: (evt) => {
			if (!evt || !isMonitorGenActive(host, gen)) return;
			if (evt.event === 'sync') {
				if (typeof evt.rev === 'number') {
					lastSseRevMap.set(host, evt.rev);
				}
				if (evt.origin && host.browserToken && evt.origin === host.browserToken) {
					return;
				}
				scheduleRealtimePull(host);
			} else if (evt.event === 'connected') {
				const wasConnectedBefore = sseHasConnectedOnceMap.get(host) === true;
				const prevRev = lastSseRevMap.get(host);
				sseHasConnectedOnceMap.set(host, true);
				if (typeof evt.rev === 'number') {
					lastSseRevMap.set(host, evt.rev);
				}
				if (wasConnectedBefore || (typeof evt.rev === 'number' && prevRev !== undefined && evt.rev !== prevRev)) {
					scheduleRealtimePull(host);
				} else if (typeof evt.rev === 'number') {
					host.getPrimarySyncServer().then((srv) => {
						if (!isMonitorGenActive(host, gen)) return;
						const localSeq = typeof srv?.lastSeq === 'number' ? srv.lastSeq : (server.lastSeq || 0);
						if (evt.rev! > localSeq) {
							scheduleRealtimePull(host);
						}
					}).catch(() => {
						if (isMonitorGenActive(host, gen)) {
							scheduleRealtimePull(host);
						}
					});
				}
			} else if (evt.event === 'pairing_request') {
				const pairingEvt = evt as unknown as { sessionId?: string; deviceHint?: string | null };
				if (typeof pairingEvt.sessionId === 'string') {
					(host as unknown as { onPairingRequestEvent?: (sessionId: string, hint?: string | null) => void })
						.onPairingRequestEvent?.(pairingEvt.sessionId, pairingEvt.deviceHint ?? null);
				}
			}
		},
		onStateChange: (state) => {
			if (!host.isRealtimeLeader || !isMonitorGenActive(host, gen)) return;
			const statusMap: Record<string, string> = {
				connecting: `connecting to ${sseUrl}`,
				connected: `connected to ${sseUrl}`,
				disconnected: `disconnected from ${sseUrl}`,
				paused: 'paused (offline)',
			};
			const statusText = statusMap[state] || String(state);
			setRealtimeStatus(host, state, statusText, { broadcast: true });
		},
	});
	host.sseClient = client;
	client.connect();
}

export function startRealtimeMonitor(host: PwaStorageHost): void {
	if (!isRealtimeSyncEnabled(host)) {
		stopRealtimeMonitor(host, 'disabled');
		return;
	}
	if (host.startedMonitor) return;
	const coord = ensureTabCoordinator(host);
	if (!coord) {
		setRealtimeStatus(host, 'disabled', 'realtime coordination unavailable');
		return;
	}
	host.startedMonitor = true;
	host.isRealtimeLeader = false;
	setRealtimeStatus(host, 'follower', 'connected (via leader tab)');
	let promotedFromFollower = false;
	const leaderLoopStartedAt = Date.now();
	coord.startLeaderLoop(
		() => {
			host.isRealtimeLeader = true;
			void startRealtimeMonitorInner(host).catch(() => {});
			// Catch-up sync on leadership failover or if orphaned dirty IDB records exist
			// from a crashed prior leader.
			const acquiredAfterWait = promotedFromFollower || (Date.now() - leaderLoopStartedAt >= 20);
			if (acquiredAfterWait) {
				scheduleRealtimePull(host);
			} else if (typeof host.refreshUnsyncedCount === 'function') {
				host.refreshUnsyncedCount().then((countStr) => {
					const dirtyCount = Number(countStr) || host.lastUnsyncedCount || 0;
					if (dirtyCount > 0 && host.startedMonitor && host.isRealtimeLeader) {
						scheduleRealtimePull(host);
					}
				}).catch(() => {});
			}
		},
		() => {
			promotedFromFollower = true;
			bumpMonitorGen(host);
			sseHasConnectedOnceMap.delete(host);
			lastSseRevMap.delete(host);
			host.isRealtimeLeader = false;
			if (host.sseClient) {
				host.sseClient.disconnect();
				host.sseClient = null;
			}
			if (host.startedMonitor && isRealtimeSyncEnabled(host)) {
				setRealtimeStatus(host, 'follower', 'connected (via leader tab)');
			}
		},
	);
}

export function stopRealtimeMonitor(host: PwaStorageHost, reasonState = 'disabled'): void {
	bumpMonitorGen(host);
	sseHasConnectedOnceMap.delete(host);
	lastSseRevMap.delete(host);
	if (host.realtimePullTimer) {
		clearTimeout(host.realtimePullTimer);
		host.realtimePullTimer = null;
	}
	host.startedMonitor = false;
	host.isRealtimeLeader = false;
	if (host.sseClient) {
		host.sseClient.disconnect();
		host.sseClient = null;
	}
	if (host.tabCoord) {
		host.tabCoord.stopLeaderLoop();
	}
	if (reasonState === 'disabled') {
		setRealtimeStatus(host, 'disabled', 'disabled', { broadcast: false });
	}
}
