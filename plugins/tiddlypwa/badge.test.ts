import { assertEquals, assertStringIncludes } from '@std/assert';

const badgeSource = Deno.readTextFileSync('./plugins/tiddlypwa/badge.js');
const configPushSource = Deno.readTextFileSync('./plugins/tiddlypwa/config-push.tid');

interface BadgeCounts {
	conflictCount?: number | string | null;
	unreadPushCount?: number | string | null;
	unsyncedCount?: number | string | null;
}

interface RawBadgeConfig {
	enabled?: string | boolean | number | null;
	includeUnsynced?: string | boolean | number | null;
	includeConflicts?: string | boolean | number | null;
	includeUnreadPush?: string | boolean | number | null;
	sources?: string | string[] | null;
}

interface BadgeConfig {
	enabled: boolean;
	includeConflicts: boolean;
	includeUnreadPush: boolean;
	includeUnsynced: boolean;
}

interface NavigatorBadgeLike {
	setAppBadge?: (contents?: number) => Promise<void>;
	clearAppBadge?: () => Promise<void>;
}

interface ApplyBadgeOptions {
	navTarget?: NavigatorBadgeLike | null;
	enabled?: boolean;
}

interface ApplyBadgeResult {
	supported: boolean;
	applied: boolean;
	action: 'set' | 'clear' | 'unsupported' | 'error';
	count: number;
	error?: unknown;
}

interface SwBadgeState {
	unreadPushCount: number;
	conflictCount: number;
	unsyncedCount: number;
	enabled: boolean;
	includeConflicts: boolean;
	includeUnreadPush: boolean;
	includeUnsynced: boolean;
	badgeCount: number;
}

interface BadgeExports {
	BADGE_ENABLED_TIDDLER: string;
	BADGE_INCLUDE_UNSYNCED_TIDDLER: string;
	BADGE_SOURCES_TIDDLER: string;
	BADGE_SUPPORTED_STATUS_TIDDLER: string;
	SYNC_BADGE_OP: string;
	normalizeCount(value: unknown): number;
	parseBadgeConfig(raw?: RawBadgeConfig | null): BadgeConfig;
	readBadgeConfigFromWiki(wiki?: { getTiddlerText?: (title: string) => string | undefined } | null): BadgeConfig;
	computeBadgeCount(counts?: BadgeCounts | null, config?: RawBadgeConfig | null): number;
	isAppBadgeSupported(navTarget?: NavigatorBadgeLike | null): boolean;
	applyAppBadge(count: number, options?: ApplyBadgeOptions): Promise<ApplyBadgeResult>;
	updateAppBadge(
		counts?: BadgeCounts | null,
		config?: RawBadgeConfig | null,
		options?: ApplyBadgeOptions,
	): Promise<ApplyBadgeResult>;
	buildSyncBadgeMessage(
		counts?: BadgeCounts | null,
		config?: RawBadgeConfig | null,
		extra?: { clearUnreadPush?: boolean },
	): {
		op: 'sync-badge';
		conflictCount: number;
		unsyncedCount: number;
		enabled: boolean;
		includeUnsynced: boolean;
		clearUnreadPush: boolean;
	};
	mergeSwBadgeState(
		prevState?: Partial<SwBadgeState> | null,
		patch?: Record<string, unknown> | null,
	): SwBadgeState;
}

function loadBadge(): BadgeExports {
	const exportsObj: Partial<BadgeExports> = {};
	new Function('exports', badgeSource)(exportsObj);
	return exportsObj as BadgeExports;
}

const {
	BADGE_ENABLED_TIDDLER,
	BADGE_INCLUDE_UNSYNCED_TIDDLER,
	SYNC_BADGE_OP,
	normalizeCount,
	parseBadgeConfig,
	readBadgeConfigFromWiki,
	computeBadgeCount,
	isAppBadgeSupported,
	applyAppBadge,
	updateAppBadge,
	buildSyncBadgeMessage,
	mergeSwBadgeState,
} = loadBadge();

Deno.test('normalizeCount coerces valid numbers and clamps invalid/negative inputs to 0', () => {
	assertEquals(normalizeCount(undefined), 0);
	assertEquals(normalizeCount(null), 0);
	assertEquals(normalizeCount(''), 0);
	assertEquals(normalizeCount(-5), 0);
	assertEquals(normalizeCount(NaN), 0);
	assertEquals(normalizeCount(Infinity), 0);
	assertEquals(normalizeCount('abc'), 0);
	assertEquals(normalizeCount(3.9), 3);
	assertEquals(normalizeCount('7'), 7);
});

Deno.test('parseBadgeConfig and readBadgeConfigFromWiki apply expected defaults and overrides', () => {
	assertEquals(parseBadgeConfig(), {
		enabled: true,
		includeConflicts: true,
		includeUnreadPush: true,
		includeUnsynced: false,
	});

	assertEquals(parseBadgeConfig({ enabled: 'no', includeUnsynced: 'yes' }), {
		enabled: false,
		includeConflicts: true,
		includeUnreadPush: true,
		includeUnsynced: true,
	});

	assertEquals(parseBadgeConfig({ sources: 'conflicts, unsynced' }), {
		enabled: true,
		includeConflicts: true,
		includeUnreadPush: false,
		includeUnsynced: true,
	});

	const tiddlers = new Map<string, string>([
		[BADGE_ENABLED_TIDDLER, 'yes'],
		[BADGE_INCLUDE_UNSYNCED_TIDDLER, 'yes'],
	]);
	assertEquals(
		readBadgeConfigFromWiki({ getTiddlerText: (title) => tiddlers.get(title) }),
		{
			enabled: true,
			includeConflicts: true,
			includeUnreadPush: true,
			includeUnsynced: true,
		},
	);
});

Deno.test('computeBadgeCount sums conflicts + unreadPush + optional unsynced and respects enabled toggle', () => {
	const counts = { conflictCount: 2, unreadPushCount: 3, unsyncedCount: 11 };

	// Default excludes unsynced.
	assertEquals(computeBadgeCount(counts), 5);

	// Opt-in unsynced adds unsyncedCount.
	assertEquals(computeBadgeCount(counts, { includeUnsynced: true }), 16);

	// Disabled always yields 0.
	assertEquals(computeBadgeCount(counts, { enabled: false, includeUnsynced: true }), 0);
	assertEquals(computeBadgeCount(counts, { enabled: 'no' }), 0);

	// Missing or negative counts clamp safely.
	assertEquals(computeBadgeCount({ conflictCount: -2, unreadPushCount: '4', unsyncedCount: 'bad' }), 4);
});

Deno.test('isAppBadgeSupported and applyAppBadge handle set, clear, fallback, unsupported, and errors', async () => {
	assertEquals(isAppBadgeSupported(null), false);
	assertEquals(isAppBadgeSupported({}), false);

	const unsupported = await applyAppBadge(3, { navTarget: {} });
	assertEquals(unsupported, {
		supported: false,
		applied: false,
		action: 'unsupported',
		count: 3,
	});

	const calls: Array<{ fn: string; arg?: number }> = [];
	const nav: NavigatorBadgeLike = {
		setAppBadge(count?: number) {
			calls.push({ fn: 'setAppBadge', arg: count });
			return Promise.resolve();
		},
		clearAppBadge() {
			calls.push({ fn: 'clearAppBadge' });
			return Promise.resolve();
		},
	};
	assertEquals(isAppBadgeSupported(nav), true);

	const setRes = await applyAppBadge(4, { navTarget: nav });
	assertEquals(setRes, { supported: true, applied: true, action: 'set', count: 4 });

	const clearRes = await applyAppBadge(0, { navTarget: nav });
	assertEquals(clearRes, { supported: true, applied: true, action: 'clear', count: 0 });

	// Enabled=false forces clear even if count > 0.
	const disabledRes = await applyAppBadge(9, { navTarget: nav, enabled: false });
	assertEquals(disabledRes, { supported: true, applied: true, action: 'clear', count: 0 });

	assertEquals(calls, [
		{ fn: 'setAppBadge', arg: 4 },
		{ fn: 'clearAppBadge' },
		{ fn: 'clearAppBadge' },
	]);

	// Fallback to setAppBadge(0) when clearAppBadge is absent.
	const fallbackCalls: Array<number | undefined> = [];
	const fallbackNav: NavigatorBadgeLike = {
		setAppBadge(count?: number) {
			fallbackCalls.push(count);
			return Promise.resolve();
		},
	};
	const fallbackRes = await applyAppBadge(0, { navTarget: fallbackNav });
	assertEquals(fallbackRes.action, 'clear');
	assertEquals(fallbackCalls, [0]);

	// Platform rejections (e.g. iOS without Notification permission) are caught cleanly.
	const errNav: NavigatorBadgeLike = {
		setAppBadge() {
			return Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
		},
		clearAppBadge() {
			return Promise.reject(new Error('clear failed'));
		},
	};
	const errSet = await applyAppBadge(2, { navTarget: errNav });
	assertEquals(errSet.supported, true);
	assertEquals(errSet.applied, false);
	assertEquals(errSet.action, 'error');

	const errClear = await applyAppBadge(0, { navTarget: errNav });
	assertEquals(errClear.supported, true);
	assertEquals(errClear.applied, false);
	assertEquals(errClear.action, 'error');
});

Deno.test('updateAppBadge computes count from config and applies badge', async () => {
	const setCalls: Array<number | undefined> = [];
	let clearCalls = 0;
	const nav: NavigatorBadgeLike = {
		setAppBadge(n?: number) {
			setCalls.push(n);
			return Promise.resolve();
		},
		clearAppBadge() {
			clearCalls++;
			return Promise.resolve();
		},
	};

	const res1 = await updateAppBadge(
		{ conflictCount: 1, unreadPushCount: 2, unsyncedCount: 5 },
		{ enabled: 'yes', includeUnsynced: 'no' },
		{ navTarget: nav },
	);
	assertEquals(res1, { supported: true, applied: true, action: 'set', count: 3 });

	const res2 = await updateAppBadge(
		{ conflictCount: 1, unreadPushCount: 2, unsyncedCount: 5 },
		{ enabled: 'yes', includeUnsynced: 'yes' },
		{ navTarget: nav },
	);
	assertEquals(res2, { supported: true, applied: true, action: 'set', count: 8 });

	const res3 = await updateAppBadge(
		{ conflictCount: 1, unreadPushCount: 2, unsyncedCount: 5 },
		{ enabled: 'no', includeUnsynced: 'yes' },
		{ navTarget: nav },
	);
	assertEquals(res3, { supported: true, applied: true, action: 'clear', count: 0 });
	assertEquals(setCalls, [3, 8]);
	assertEquals(clearCalls, 1);
});

Deno.test('buildSyncBadgeMessage and mergeSwBadgeState coordinate SW push and client counts', () => {
	const msg = buildSyncBadgeMessage(
		{ conflictCount: 2, unsyncedCount: 6 },
		{ enabled: 'yes', includeUnsynced: 'no' },
		{ clearUnreadPush: true },
	);
	assertEquals(msg, {
		op: SYNC_BADGE_OP,
		conflictCount: 2,
		unsyncedCount: 6,
		enabled: true,
		includeUnsynced: false,
		clearUnreadPush: true,
	});

	// Incoming push increments unreadPushCount.
	const s1 = mergeSwBadgeState(null, { incrementUnreadPush: true });
	assertEquals(s1.unreadPushCount, 1);
	assertEquals(s1.badgeCount, 1);

	// Second push + client syncs 2 conflicts and 4 unsynced (unsynced opt-out).
	const s2 = mergeSwBadgeState(s1, { incrementUnreadPush: true });
	const s3 = mergeSwBadgeState(s2, { conflictCount: 2, unsyncedCount: 4, includeUnsynced: false });
	assertEquals(s3.unreadPushCount, 2);
	assertEquals(s3.badgeCount, 4);

	// Notification click decrements unreadPushCount (floors at 0).
	const s4 = mergeSwBadgeState(s3, { decrementUnreadPush: true });
	assertEquals(s4.unreadPushCount, 1);
	assertEquals(s4.badgeCount, 3);

	// Opening the app clears unreadPushCount while keeping conflicts.
	const s5 = mergeSwBadgeState(s4, { clearUnreadPush: true });
	assertEquals(s5.unreadPushCount, 0);
	assertEquals(s5.conflictCount, 2);
	assertEquals(s5.badgeCount, 2);

	// Extra decrement never goes below 0.
	const s6 = mergeSwBadgeState(s5, { decrementUnreadPush: true });
	assertEquals(s6.unreadPushCount, 0);
	assertEquals(s6.badgeCount, 2);
});

Deno.test('config-push.tid exposes App Icon Badge and Screen Wake Lock controls', () => {
	assertStringIncludes(configPushSource, '$:/config/TiddlyPWA/BadgeEnabled');
	assertStringIncludes(configPushSource, '$:/config/TiddlyPWA/BadgeIncludeUnsynced');
	assertStringIncludes(configPushSource, '$:/state/TiddlyPWA/WakeLockPinned');
	assertStringIncludes(configPushSource, '$:/status/TiddlyPWAWakeLock');
});
