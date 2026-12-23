export const PROTECTED_PLUGIN_TITLES = new Set([
	'$:/core',
	'$:/plugins/mblackman/tiddlypwa',
	'$:/plugins/mblackman/web-app-manifest',
	'$:/library/sjcl.js',
]);

export const DEFAULT_BUNDLED_PLUGIN_TITLES = new Set([
	'$:/plugins/nico/notebook-mobile',
	'$:/themes/nico/notebook',
	'$:/themes/tiddlywiki/snowwhite',
	'$:/themes/tiddlywiki/vanilla',
]);

export const MAX_PLUGIN_SNAPSHOTS = 5;

export interface PluginSnapshot {
	id: string;
	createdAt: number;
	reason: string;
	tiddlers: Array<Record<string, string>>;
	removedBaseTitles: string[];
}

export function parseTagList(rawTags: unknown): string[] {
	if (Array.isArray(rawTags)) {
		return rawTags.map((t) => String(t)).filter(Boolean);
	}
	if (typeof rawTags !== 'string' || !rawTags.trim()) return [];
	const tags: string[] = [];
	const re = /\[\[([^\]]+)\]\]|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(rawTags)) !== null) {
		tags.push(m[1] || m[2]);
	}
	return tags;
}

export function innerTiddlerRequiresBoot(title: string, fields: Record<string, unknown>): boolean {
	if (!fields || typeof fields !== 'object') return false;
	const t = typeof title === 'string' && title ? title : String(fields.title || '');
	if (t.startsWith('$:/config/WikiParserRules/')) return true;
	if (t.startsWith('$:/config/Plugins/Disabled/') && t.length > '$:/config/Plugins/Disabled/'.length) {
		return true;
	}
	if (fields.type === 'application/javascript') {
		const modType = typeof fields['module-type'] === 'string' ? fields['module-type'].trim() : '';
		if (modType && modType !== 'pwa-watcher') return true;
		if (fields.library === 'yes') return true;
	}
	const tags = parseTagList(fields.tags);
	for (const tag of tags) {
		if (
			tag === '$:/tags/RawMarkup' ||
			tag.startsWith('$:/tags/RawMarkup/') ||
			tag === '$:/tags/RawMarkupWikified' ||
			tag.startsWith('$:/tags/RawMarkupWikified/') ||
			tag === '$:/tags/StartupAction' ||
			tag.startsWith('$:/tags/StartupAction/')
		) {
			return true;
		}
	}
	return false;
}

export function hasRawMarkupWikified(fields: Record<string, unknown>): boolean {
	if (!fields || typeof fields !== 'object') return false;
	const checkTags = (raw: unknown) =>
		parseTagList(raw).some((tag) =>
			tag === '$:/tags/RawMarkupWikified' || tag.startsWith('$:/tags/RawMarkupWikified/')
		);
	if (checkTags(fields.tags)) return true;
	if (fields.type === 'application/json' && fields['plugin-type'] && typeof fields.text === 'string') {
		if (!fields.text.includes('RawMarkupWikified')) return false;
		try {
			const parsed = JSON.parse(fields.text) as { tiddlers?: Record<string, Record<string, unknown>> };
			if (parsed && typeof parsed.tiddlers === 'object' && parsed.tiddlers) {
				for (const sub of Object.values(parsed.tiddlers)) {
					if (sub && typeof sub === 'object' && checkTags(sub.tags)) return true;
				}
			}
		} catch (_e) {
			return false;
		}
	}
	return false;
}

export function classifyPluginTiddler(fields: Record<string, unknown>): 'tier1-live' | 'tier2-boot' | 'none' {
	if (!fields || typeof fields !== 'object') return 'none';
	const title = typeof fields.title === 'string' ? fields.title : '';
	if (!title || title.startsWith('$:/temp/') || fields['draft.of']) return 'none';
	if (PROTECTED_PLUGIN_TITLES.has(title)) return 'none';

	const isJsonPlugin = fields.type === 'application/json' &&
		typeof fields['plugin-type'] === 'string' &&
		fields['plugin-type'] !== 'import' &&
		fields['plugin-type'] !== 'info';

	if (isJsonPlugin) {
		if (typeof fields.text !== 'string') return 'tier2-boot';
		try {
			const parsed = JSON.parse(fields.text) as { tiddlers?: Record<string, Record<string, unknown>> };
			const tiddlers = parsed && typeof parsed === 'object' && parsed.tiddlers && typeof parsed.tiddlers === 'object'
				? parsed.tiddlers
				: null;
			if (!tiddlers) return 'tier2-boot';
			for (const [subTitle, subFields] of Object.entries(tiddlers)) {
				if (innerTiddlerRequiresBoot(subTitle, subFields)) {
					return 'tier2-boot';
				}
			}
			return 'tier1-live';
		} catch (_e) {
			return 'tier2-boot';
		}
	}

	if (title.startsWith('$:/') && innerTiddlerRequiresBoot(title, fields)) {
		return 'tier2-boot';
	}

	return 'none';
}

export function extractBootArtifacts(bootTiddlers: Array<Record<string, string>>): {
	preloadTiddlers: Array<Record<string, string>>;
	libraryModules: Array<{ title: string; text: string }>;
	rawMarkupItems: Array<{ title: string; tag: string; text: string }>;
} {
	const preloadTiddlers: Array<Record<string, string>> = [];
	const libraryModules: Array<{ title: string; text: string }> = [];
	const rawMarkupItems: Array<{ title: string; tag: string; text: string }> = [];
	const disabledSet = new Set<string>();

	for (const tid of bootTiddlers) {
		if (!tid || typeof tid !== 'object' || typeof tid.title !== 'string') continue;
		if (
			tid.title.startsWith('$:/config/Plugins/Disabled/') &&
			String(tid.text ?? '').trim() === 'yes'
		) {
			disabledSet.add(tid.title.slice('$:/config/Plugins/Disabled/'.length));
		}
	}

	for (const tid of bootTiddlers) {
		if (!tid || typeof tid !== 'object' || typeof tid.title !== 'string') continue;
		if (PROTECTED_PLUGIN_TITLES.has(tid.title)) continue;
		preloadTiddlers.push(tid);

		if (
			!disabledSet.has(tid.title) &&
			tid.type === 'application/javascript' &&
			tid.library === 'yes' &&
			typeof tid.text === 'string'
		) {
			libraryModules.push({ title: tid.title, text: tid.text });
		}

		if (!disabledSet.has(tid.title)) {
			const directTags = parseTagList(tid.tags);
			for (const tag of directTags) {
				if (tag === '$:/tags/RawMarkup' || tag.startsWith('$:/tags/RawMarkup/')) {
					if (typeof tid.text === 'string' && tid.text.trim()) {
						rawMarkupItems.push({ title: tid.title, tag, text: tid.text });
					}
				}
			}
		}

		if (
			tid.type === 'application/json' &&
			tid['plugin-type'] &&
			!disabledSet.has(tid.title) &&
			typeof tid.text === 'string'
		) {
			try {
				const parsed = JSON.parse(tid.text) as { tiddlers?: Record<string, Record<string, string>> };
				if (parsed && parsed.tiddlers && typeof parsed.tiddlers === 'object') {
					for (const [subTitle, sub] of Object.entries(parsed.tiddlers)) {
						if (!sub || typeof sub !== 'object') continue;
						if (sub.type === 'application/javascript' && sub.library === 'yes' && typeof sub.text === 'string') {
							libraryModules.push({ title: subTitle, text: sub.text });
						}
						const subTags = parseTagList(sub.tags);
						for (const tag of subTags) {
							if (tag === '$:/tags/RawMarkup' || tag.startsWith('$:/tags/RawMarkup/')) {
								if (typeof sub.text === 'string' && sub.text.trim()) {
									rawMarkupItems.push({ title: subTitle, tag, text: sub.text });
								}
							}
						}
					}
				}
			} catch (_e) {
				// ignore malformed plugin JSON
			}
		}
	}

	return { preloadTiddlers, libraryModules, rawMarkupItems };
}

export function pushPluginSnapshot(
	existingHistory: PluginSnapshot[],
	nextState: {
		reason: string;
		tiddlers: Array<Record<string, string>>;
		removedBaseTitles?: string[];
		now?: number;
	},
): PluginSnapshot[] {
	const history = Array.isArray(existingHistory) ? existingHistory.slice() : [];
	const now = typeof nextState.now === 'number' ? nextState.now : Date.now();
	const normalizedTiddlers = (Array.isArray(nextState.tiddlers) ? nextState.tiddlers : [])
		.filter((t) => t && typeof t.title === 'string' && !PROTECTED_PLUGIN_TITLES.has(t.title))
		.map((t) => ({ ...t }))
		.sort((a, b) => a.title.localeCompare(b.title));
	const normalizedRemoved = Array.from(
		new Set(
			(Array.isArray(nextState.removedBaseTitles) ? nextState.removedBaseTitles : [])
				.filter((t) => typeof t === 'string' && t.length > 0 && !PROTECTED_PLUGIN_TITLES.has(t)),
		),
	).sort((a, b) => a.localeCompare(b));

	const snap: PluginSnapshot = {
		id: `snap-${now}-${Math.random().toString(36).slice(2, 8)}`,
		createdAt: now,
		reason: String(nextState.reason || 'Plugin change'),
		tiddlers: normalizedTiddlers,
		removedBaseTitles: normalizedRemoved,
	};
	history.push(snap);
	while (history.length > MAX_PLUGIN_SNAPSHOTS) {
		history.shift();
	}
	return history;
}

export function computeRollbackDiff(
	currentBootTiddlers: Array<Record<string, string>>,
	targetSnapshot: { tiddlers?: Array<Record<string, string>>; removedBaseTitles?: string[] } | null | undefined,
): { toWrite: Array<Record<string, string>>; toDelete: string[]; removedBaseTitles: string[] } {
	const currentMap = new Map<string, Record<string, string>>();
	for (const t of currentBootTiddlers || []) {
		if (t && typeof t.title === 'string' && !PROTECTED_PLUGIN_TITLES.has(t.title)) {
			currentMap.set(t.title, t);
		}
	}
	const targetMap = new Map<string, Record<string, string>>();
	for (const t of targetSnapshot?.tiddlers || []) {
		if (t && typeof t.title === 'string' && !PROTECTED_PLUGIN_TITLES.has(t.title)) {
			targetMap.set(t.title, t);
		}
	}
	const toWrite: Array<Record<string, string>> = [];
	const toDelete: string[] = [];
	for (const [title, targetTid] of targetMap.entries()) {
		const cur = currentMap.get(title);
		if (!cur || JSON.stringify(cur) !== JSON.stringify(targetTid)) {
			toWrite.push(targetTid);
		}
	}
	for (const title of currentMap.keys()) {
		if (!targetMap.has(title)) {
			toDelete.push(title);
		}
	}
	return {
		toWrite,
		toDelete,
		removedBaseTitles: Array.isArray(targetSnapshot?.removedBaseTitles) ? targetSnapshot.removedBaseTitles.slice() : [],
	};
}
