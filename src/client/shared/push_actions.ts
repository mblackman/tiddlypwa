export const DEFAULT_SNOOZE_MINUTES = 60;
const MIN_SNOOZE_MINUTES = 1;
const MAX_SNOOZE_MINUTES = 10080;
const MAX_NOTIFICATION_ACTIONS = 4;

export const DEFAULT_NOTIFICATION_ICON = 'data:image/svg+xml;charset=utf-8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2a5a9e"/><path d="M18 34l10 10 18-22" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
	);

export interface NotificationActionItem {
	action: string;
	title: string;
	icon?: string;
}

export interface NotificationOptionsResult {
	body: string;
	icon: string;
	badge: string | undefined;
	tag: string | undefined;
	renotify: boolean;
	requireInteraction: boolean;
	actions: NotificationActionItem[];
	data: Record<string, unknown>;
}

export interface ResolvedNotificationClick {
	intent: 'open-tiddler' | 'snooze' | 'dismiss';
	tiddlerTitle?: string;
	navigateTo?: string;
	snoozeMinutes?: number;
	openUrl?: string;
	clickAction?: string;
}

export const DEFAULT_ACTION_SPECS: Readonly<Record<string, Readonly<NotificationActionItem>>> = Object.freeze({
	open: Object.freeze({ action: 'open', title: 'Open Tiddler' }),
	snooze: Object.freeze({ action: 'snooze', title: 'Snooze' }),
	dismiss: Object.freeze({ action: 'dismiss', title: 'Dismiss' }),
});

function toNonEmptyString(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeSnoozeMinutes(value: unknown, fallback = DEFAULT_SNOOZE_MINUTES): number {
	if (value === undefined || value === null || value === '') return fallback;
	const num = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(num) || num <= 0) return fallback;
	const rounded = Math.round(num);
	if (rounded < MIN_SNOOZE_MINUTES) return MIN_SNOOZE_MINUTES;
	if (rounded > MAX_SNOOZE_MINUTES) return MAX_SNOOZE_MINUTES;
	return rounded;
}

export function normalizeNotificationActions(rawActions: unknown, actionable = false): NotificationActionItem[] {
	if (rawActions === true || rawActions === 'default') {
		return [
			{ action: DEFAULT_ACTION_SPECS.open.action, title: DEFAULT_ACTION_SPECS.open.title },
			{ action: DEFAULT_ACTION_SPECS.snooze.action, title: DEFAULT_ACTION_SPECS.snooze.title },
			{ action: DEFAULT_ACTION_SPECS.dismiss.action, title: DEFAULT_ACTION_SPECS.dismiss.title },
		];
	}
	if (!Array.isArray(rawActions)) {
		if (actionable) return normalizeNotificationActions(true);
		return [];
	}
	const out: NotificationActionItem[] = [];
	const seen = new Set<string>();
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
			const rec = item as Record<string, unknown>;
			const actionId = toNonEmptyString(rec.action);
			if (!actionId || seen.has(actionId)) continue;
			const preset = DEFAULT_ACTION_SPECS[actionId];
			const title = toNonEmptyString(rec.title) || (preset ? preset.title : undefined);
			if (!title) continue;
			seen.add(actionId);
			const normalized: NotificationActionItem = { action: actionId, title };
			const icon = toNonEmptyString(rec.icon);
			if (icon) normalized.icon = icon;
			out.push(normalized);
		}
	}
	return out;
}

export function buildNotificationOptions(
	payload: Record<string, unknown> | null | undefined,
): NotificationOptionsResult {
	const notif = payload && typeof payload === 'object' ? payload : {};
	const rawData = notif.data && typeof notif.data === 'object' ? (notif.data as Record<string, unknown>) : {};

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

	const data: Record<string, unknown> = {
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

export function resolveNotificationClick(
	params: { action?: string; data?: Record<string, unknown> | null } | null | undefined,
): ResolvedNotificationClick {
	const input = params && typeof params === 'object' ? params : {};
	const rawAction = toNonEmptyString(input.action);
	const action = rawAction || 'default';
	const data = input.data && typeof input.data === 'object' ? input.data : {};
	const actionPatches = data.actionPatches && typeof data.actionPatches === 'object'
		? (data.actionPatches as Record<string, Record<string, unknown>>)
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
		const dismissResult: ResolvedNotificationClick = { intent: 'dismiss' };
		if (tiddlerTitle) dismissResult.tiddlerTitle = tiddlerTitle;
		return dismissResult;
	}

	if (action === 'snooze' || clickAction === 'snooze') {
		const rawSnooze = actionSpec?.snoozeMinutes !== undefined ? actionSpec.snoozeMinutes : data.snoozeMinutes;
		const snoozeMinutes = normalizeSnoozeMinutes(rawSnooze, DEFAULT_SNOOZE_MINUTES);
		const snoozeResult: ResolvedNotificationClick = { intent: 'snooze', snoozeMinutes };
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

	const openResult: ResolvedNotificationClick = { intent: 'open-tiddler' };
	if (tiddlerTitle) openResult.tiddlerTitle = tiddlerTitle;
	if (navigateTo) openResult.navigateTo = navigateTo;
	if (externalUrl && action !== 'open') openResult.openUrl = externalUrl;
	if (clickAction) openResult.clickAction = clickAction;
	return openResult;
}
