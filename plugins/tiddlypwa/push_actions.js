/*\
title: $:/plugins/mblackman/tiddlypwa/push_actions.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function (root) {
	'use strict';

	const DEFAULT_SNOOZE_MINUTES = 60;
	const MIN_SNOOZE_MINUTES = 1;
	const MAX_SNOOZE_MINUTES = 10080;
	const MAX_NOTIFICATION_ACTIONS = 4;

	const DEFAULT_NOTIFICATION_ICON = 'data:image/svg+xml;charset=utf-8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2a5a9e"/><path d="M18 34l10 10 18-22" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
		);

	/**
	 * @typedef {object} NotificationActionItem
	 * @property {string} action - Action identifier ('open', 'snooze', 'dismiss', or custom).
	 * @property {string} title - Display label for the action button.
	 * @property {string} [icon] - Optional icon URL.
	 */

	/**
	 * @typedef {object} NotificationOptionsResult
	 * @property {string} body - Notification body text.
	 * @property {string} icon - Notification icon URL or data URI.
	 * @property {string | undefined} badge - Optional badge icon URL.
	 * @property {string | undefined} tag - Optional notification tag.
	 * @property {boolean} renotify - Whether to renotify when replacing a tagged notification.
	 * @property {boolean} requireInteraction - Whether notification stays visible until user interacts.
	 * @property {NotificationActionItem[]} actions - Normalized action buttons.
	 * @property {Record<string, unknown>} data - Normalized notification data payload.
	 */

	/**
	 * @typedef {object} ResolvedNotificationClick
	 * @property {'open-tiddler' | 'snooze' | 'dismiss'} intent - Semantic intent for the click.
	 * @property {string} [tiddlerTitle] - Target tiddler title if available.
	 * @property {string} [navigateTo] - Explicit navigation target if available.
	 * @property {number} [snoozeMinutes] - Snooze duration in minutes when intent is 'snooze'.
	 * @property {string} [openUrl] - External URL to open when applicable.
	 * @property {string} [clickAction] - Custom clickAction override when specified.
	 */

	/** @type {Record<string, NotificationActionItem>} */
	const DEFAULT_ACTION_SPECS = Object.freeze({
		open: Object.freeze({ action: 'open', title: 'Open Tiddler' }),
		snooze: Object.freeze({ action: 'snooze', title: 'Snooze' }),
		dismiss: Object.freeze({ action: 'dismiss', title: 'Dismiss' }),
	});

	/**
	 * Extracts a non-empty trimmed string, or returns undefined.
	 * @param {unknown} value - Candidate value.
	 * @returns {string | undefined}
	 */
	function toNonEmptyString(value) {
		if (typeof value !== 'string') return undefined;
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}

	/**
	 * Normalizes a snooze duration in minutes to a safe bounded integer.
	 * @param {unknown} value - Raw snooze minutes input.
	 * @param {number} [fallback=60] - Fallback minutes when input is missing or invalid.
	 * @returns {number}
	 */
	function normalizeSnoozeMinutes(value, fallback = DEFAULT_SNOOZE_MINUTES) {
		if (value === undefined || value === null || value === '') return fallback;
		const num = typeof value === 'number' ? value : Number(value);
		if (!Number.isFinite(num) || num <= 0) return fallback;
		const rounded = Math.round(num);
		if (rounded < MIN_SNOOZE_MINUTES) return MIN_SNOOZE_MINUTES;
		if (rounded > MAX_SNOOZE_MINUTES) return MAX_SNOOZE_MINUTES;
		return rounded;
	}

	/**
	 * Normalizes Web Push notification actions into valid NotificationAction items.
	 * Supports string shorthands ('open', 'snooze', 'dismiss'), boolean `true` for the
	 * default actionable set, or explicit `{ action, title, icon? }` objects.
	 * @param {unknown} rawActions - Raw actions input from payload.
	 * @param {boolean} [actionable=false] - Whether to include default actions when rawActions is omitted.
	 * @returns {NotificationActionItem[]}
	 */
	function normalizeNotificationActions(rawActions, actionable = false) {
		if (rawActions === true || rawActions === 'default') {
			return [
				{ action: DEFAULT_ACTION_SPECS.open.action, title: DEFAULT_ACTION_SPECS.open.title },
				{ action: DEFAULT_ACTION_SPECS.snooze.action, title: DEFAULT_ACTION_SPECS.snooze.title },
				{ action: DEFAULT_ACTION_SPECS.dismiss.action, title: DEFAULT_ACTION_SPECS.dismiss.title },
			];
		}
		if (!Array.isArray(rawActions)) {
			if (actionable) {
				return normalizeNotificationActions(true);
			}
			return [];
		}

		/** @type {NotificationActionItem[]} */
		const out = [];
		const seen = new Set();
		for (const item of rawActions) {
			if (out.length >= MAX_NOTIFICATION_ACTIONS) break;
			if (typeof item === 'string') {
				const key = item.trim().toLowerCase();
				const preset = DEFAULT_ACTION_SPECS[key];
				if (preset && !seen.has(preset.action)) {
					seen.add(preset.action);
					out.push({ action: preset.action, title: preset.title });
				}
				continue;
			}
			if (item && typeof item === 'object') {
				const rec = /** @type {Record<string, unknown>} */ (item);
				const actionId = toNonEmptyString(rec.action);
				if (!actionId || seen.has(actionId)) continue;
				const preset = DEFAULT_ACTION_SPECS[actionId];
				const title = toNonEmptyString(rec.title) || (preset ? preset.title : undefined);
				if (!title) continue;
				seen.add(actionId);
				/** @type {NotificationActionItem} */
				const normalized = { action: actionId, title };
				const icon = toNonEmptyString(rec.icon);
				if (icon) normalized.icon = icon;
				out.push(normalized);
			}
		}
		return out;
	}

	/**
	 * Normalizes a Web Push notification payload into `ServiceWorkerRegistration.showNotification` options,
	 * with optional `actions` (`open`, `snooze`, `dismiss`) and safe fallbacks while preserving
	 * `navigateTo`, `openUrl`, `clickAction`, `actionPatches`, `tiddlerTitle`, and `snoozeMinutes`.
	 * @param {Record<string, unknown> | null | undefined} payload - Raw notification payload object.
	 * @returns {NotificationOptionsResult}
	 */
	function buildNotificationOptions(payload) {
		const notif = payload && typeof payload === 'object' ? payload : {};
		const rawData = notif.data && typeof notif.data === 'object'
			? /** @type {Record<string, unknown>} */ (notif.data)
			: {};

		const navigateTo = toNonEmptyString(notif.navigateTo) || toNonEmptyString(rawData.navigateTo);
		const tiddlerTitle = toNonEmptyString(notif.tiddlerTitle) || toNonEmptyString(rawData.tiddlerTitle) || navigateTo;
		const openUrl = toNonEmptyString(notif.openUrl) || toNonEmptyString(rawData.openUrl);
		const clickAction = toNonEmptyString(notif.clickAction) || toNonEmptyString(rawData.clickAction);
		const actionPatches = (notif.actionPatches && typeof notif.actionPatches === 'object')
			? notif.actionPatches
			: (rawData.actionPatches && typeof rawData.actionPatches === 'object' ? rawData.actionPatches : undefined);

		const rawSnooze = notif.snoozeMinutes !== undefined ? notif.snoozeMinutes : rawData.snoozeMinutes;
		const snoozeMinutes = rawSnooze !== undefined && rawSnooze !== null && rawSnooze !== ''
			? normalizeSnoozeMinutes(rawSnooze, DEFAULT_SNOOZE_MINUTES)
			: undefined;

		const actions = normalizeNotificationActions(notif.actions, Boolean(notif.actionable));

		/** @type {Record<string, unknown>} */
		const data = {
			...rawData,
			actionPatches,
			navigateTo,
			openUrl,
			clickAction,
			tiddlerTitle,
			snoozeMinutes,
		};

		return {
			body: notif.body !== undefined && notif.body !== null ? String(notif.body) : '',
			icon: toNonEmptyString(notif.icon) || DEFAULT_NOTIFICATION_ICON,
			badge: toNonEmptyString(notif.badge),
			tag: toNonEmptyString(notif.tag),
			renotify: Boolean(notif.renotify),
			requireInteraction: Boolean(notif.requireInteraction),
			actions,
			data,
		};
	}

	/**
	 * Resolves a Service Worker `notificationclick` event into a structured semantic intent
	 * (`open-tiddler`, `snooze`, or `dismiss`) while preserving external URL and `actionPatches` compatibility.
	 * @param {{ action?: string, data?: Record<string, unknown> | null }} params - Click action and notification data.
	 * @returns {ResolvedNotificationClick}
	 */
	function resolveNotificationClick(params) {
		const input = params && typeof params === 'object' ? params : {};
		const rawAction = toNonEmptyString(input.action);
		const action = rawAction || 'default';
		const data = input.data && typeof input.data === 'object' ? input.data : {};
		const actionPatches = data.actionPatches && typeof data.actionPatches === 'object'
			? /** @type {Record<string, Record<string, unknown>>} */ (data.actionPatches)
			: undefined;
		const actionSpec = actionPatches && actionPatches[action] && typeof actionPatches[action] === 'object'
			? actionPatches[action]
			: undefined;

		const specNavigateTo = toNonEmptyString(actionSpec?.navigateTo);
		const dataNavigateTo = toNonEmptyString(data.navigateTo);
		const dataTiddlerTitle = toNonEmptyString(data.tiddlerTitle);
		const tiddlerTitle = specNavigateTo || dataTiddlerTitle || dataNavigateTo;
		const navigateTo = specNavigateTo || dataNavigateTo || dataTiddlerTitle;

		const clickAction = toNonEmptyString(actionSpec?.clickAction) ||
			(action === 'default' ? toNonEmptyString(data.clickAction) : undefined);

		if (action === 'dismiss' || clickAction === 'dismiss') {
			/** @type {ResolvedNotificationClick} */
			const dismissResult = { intent: 'dismiss' };
			if (tiddlerTitle) dismissResult.tiddlerTitle = tiddlerTitle;
			return dismissResult;
		}

		if (action === 'snooze' || clickAction === 'snooze') {
			const rawSnooze = actionSpec?.snoozeMinutes !== undefined ? actionSpec.snoozeMinutes : data.snoozeMinutes;
			const snoozeMinutes = normalizeSnoozeMinutes(rawSnooze, DEFAULT_SNOOZE_MINUTES);
			/** @type {ResolvedNotificationClick} */
			const snoozeResult = { intent: 'snooze', snoozeMinutes };
			if (tiddlerTitle) snoozeResult.tiddlerTitle = tiddlerTitle;
			if (navigateTo) snoozeResult.navigateTo = navigateTo;
			return snoozeResult;
		}

		const externalUrl = toNonEmptyString(actionSpec?.openUrl) ||
			(action === 'open-url' ? (toNonEmptyString(data.openUrl) || toNonEmptyString(data.url)) : undefined) ||
			(action === 'default' && clickAction !== 'navigate' && clickAction !== 'none' &&
					toNonEmptyString(data.openUrl) && (clickAction === 'open-url' || !dataNavigateTo)
				? toNonEmptyString(data.openUrl)
				: undefined);

		/** @type {ResolvedNotificationClick} */
		const openResult = { intent: 'open-tiddler' };
		if (tiddlerTitle) openResult.tiddlerTitle = tiddlerTitle;
		if (navigateTo) openResult.navigateTo = navigateTo;
		if (externalUrl && action !== 'open') openResult.openUrl = externalUrl;
		if (clickAction) openResult.clickAction = clickAction;
		return openResult;
	}

	const api = {
		DEFAULT_SNOOZE_MINUTES,
		DEFAULT_NOTIFICATION_ICON,
		DEFAULT_ACTION_SPECS,
		normalizeSnoozeMinutes,
		normalizeNotificationActions,
		buildNotificationOptions,
		resolveNotificationClick,
	};

	if (typeof module !== 'undefined' && module && module.exports) {
		module.exports = api;
	}
	if (root && typeof root === 'object') {
		/** @type {Record<string, unknown>} */ (root).TiddlyPWAPushActions = api;
	}
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
