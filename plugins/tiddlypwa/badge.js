/*\
title: $:/plugins/mblackman/tiddlypwa/badge.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function (root) {
	'use strict';

	const BADGE_ENABLED_TIDDLER = '$:/config/TiddlyPWA/BadgeEnabled';
	const BADGE_INCLUDE_UNSYNCED_TIDDLER = '$:/config/TiddlyPWA/BadgeIncludeUnsynced';
	const BADGE_SOURCES_TIDDLER = '$:/config/TiddlyPWA/BadgeSources';
	const BADGE_SUPPORTED_STATUS_TIDDLER = '$:/status/TiddlyPWABadgeSupported';
	const SYNC_BADGE_OP = 'sync-badge';

	/**
	 * @typedef {Object} BadgeCounts
	 * @property {number | string | null} [conflictCount] - Number of unresolved sync conflicts.
	 * @property {number | string | null} [unreadPushCount] - Number of unread Web Push notifications.
	 * @property {number | string | null} [unsyncedCount] - Number of locally modified unsynced tiddlers.
	 */

	/**
	 * @typedef {Object} RawBadgeConfig
	 * @property {string | boolean | number | null} [enabled] - Value of `$:/config/TiddlyPWA/BadgeEnabled` (default yes).
	 * @property {string | boolean | number | null} [includeConflicts] - Whether to include unresolved conflicts (default yes).
	 * @property {string | boolean | number | null} [includeUnreadPush] - Whether to include unread Web Push notifications (default yes).
	 * @property {string | boolean | number | null} [includeUnsynced] - Value of `$:/config/TiddlyPWA/BadgeIncludeUnsynced` (default no).
	 * @property {string | string[] | null} [sources] - Optional `$:/config/TiddlyPWA/BadgeSources` list (`conflicts`, `unreadPush`, `unsynced`).
	 */

	/**
	 * @typedef {Object} BadgeConfig
	 * @property {boolean} enabled
	 * @property {boolean} includeConflicts
	 * @property {boolean} includeUnreadPush
	 * @property {boolean} includeUnsynced
	 */

	/**
	 * @typedef {Object} NavigatorBadgeLike
	 * @property {(contents?: number) => Promise<void>} [setAppBadge]
	 * @property {() => Promise<void>} [clearAppBadge]
	 */

	/**
	 * @typedef {Object} ApplyBadgeOptions
	 * @property {NavigatorBadgeLike | null} [navTarget] - Optional navigator override for testing.
	 * @property {boolean} [enabled] - When explicitly false, clears the badge (treats count as 0).
	 */

	/**
	 * @typedef {Object} ApplyBadgeResult
	 * @property {boolean} supported
	 * @property {boolean} applied
	 * @property {'set' | 'clear' | 'unsupported' | 'error'} action
	 * @property {number} count
	 * @property {unknown} [error]
	 */

	/**
	 * @typedef {Object} SwBadgeState
	 * @property {number} unreadPushCount
	 * @property {number} conflictCount
	 * @property {number} unsyncedCount
	 * @property {boolean} enabled
	 * @property {boolean} includeConflicts
	 * @property {boolean} includeUnreadPush
	 * @property {boolean} includeUnsynced
	 * @property {number} badgeCount
	 */

	/**
	 * @typedef {Object} WikiReaderLike
	 * @property {(title: string, defaultText?: string) => string | undefined} [getTiddlerText]
	 */

	/**
	 * Coerces an arbitrary value into a non-negative integer count.
	 * @param {unknown} value - Candidate count value.
	 * @returns {number} Non-negative integer.
	 */
	function normalizeCount(value) {
		if (value === undefined || value === null || value === '') return 0;
		const num = typeof value === 'number' ? value : Number(value);
		if (!Number.isFinite(num) || num <= 0) return 0;
		return Math.floor(num);
	}

	/**
	 * Parses a TiddlyWiki config boolean value (`yes`/`no`, `true`/`false`, `1`/`0`, or boolean).
	 * @param {unknown} value - Raw config value.
	 * @param {boolean} fallback - Default when value is empty or unrecognized.
	 * @returns {boolean}
	 */
	function parseBooleanConfig(value, fallback) {
		if (typeof value === 'boolean') return value;
		if (typeof value === 'number') {
			if (value === 1) return true;
			if (value === 0) return false;
			return fallback;
		}
		if (typeof value === 'string') {
			const normalized = value.trim().toLowerCase();
			if (normalized === 'yes' || normalized === 'true' || normalized === '1' || normalized === 'on') {
				return true;
			}
			if (normalized === 'no' || normalized === 'false' || normalized === '0' || normalized === 'off') {
				return false;
			}
		}
		return fallback;
	}

	/**
	 * Normalizes raw badge config values into a deterministic BadgeConfig object.
	 * Defaults to `{ enabled: true, includeConflicts: true, includeUnreadPush: true, includeUnsynced: false }`.
	 * @param {RawBadgeConfig | Partial<BadgeConfig> | null} [raw]
	 * @returns {BadgeConfig}
	 */
	function parseBadgeConfig(raw) {
		const cfg = raw || {};
		const enabled = parseBooleanConfig(cfg.enabled, true);
		let includeConflicts = parseBooleanConfig(
			/** @type {Partial<BadgeConfig>} */ (cfg).includeConflicts,
			true,
		);
		let includeUnreadPush = parseBooleanConfig(
			/** @type {Partial<BadgeConfig>} */ (cfg).includeUnreadPush,
			true,
		);
		let includeUnsynced = parseBooleanConfig(cfg.includeUnsynced, false);

		const rawSources = /** @type {RawBadgeConfig} */ (cfg).sources;
		if (rawSources !== undefined && rawSources !== null) {
			const tokens = Array.isArray(rawSources)
				? rawSources.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
				: String(rawSources).trim().toLowerCase().split(/[\s,]+/).filter(Boolean);
			if (tokens.length > 0) {
				const set = new Set(tokens);
				includeConflicts = set.has('conflicts') || set.has('conflict');
				includeUnreadPush = set.has('unreadpush') || set.has('unread-push') || set.has('push');
				if (cfg.includeUnsynced === undefined || cfg.includeUnsynced === null || cfg.includeUnsynced === '') {
					includeUnsynced = set.has('unsynced');
				}
			}
		}

		return {
			enabled,
			includeConflicts,
			includeUnreadPush,
			includeUnsynced,
		};
	}

	/**
	 * Reads badge configuration tiddlers from a TiddlyWiki instance.
	 * @param {WikiReaderLike | null | undefined} wiki - TiddlyWiki `$tw.wiki` instance.
	 * @returns {BadgeConfig}
	 */
	function readBadgeConfigFromWiki(wiki) {
		if (!wiki || typeof wiki.getTiddlerText !== 'function') {
			return parseBadgeConfig();
		}
		return parseBadgeConfig({
			enabled: wiki.getTiddlerText(BADGE_ENABLED_TIDDLER),
			includeUnsynced: wiki.getTiddlerText(BADGE_INCLUDE_UNSYNCED_TIDDLER),
			sources: wiki.getTiddlerText(BADGE_SOURCES_TIDDLER),
		});
	}

	/**
	 * Computes the deterministic integer app badge count from conflict, unread push, and optional unsynced counts.
	 * @param {BadgeCounts | null} [counts]
	 * @param {RawBadgeConfig | Partial<BadgeConfig> | null} [config]
	 * @returns {number}
	 */
	function computeBadgeCount(counts, config) {
		const cfg = parseBadgeConfig(config);
		if (!cfg.enabled) return 0;

		const c = counts || {};
		const conflicts = cfg.includeConflicts ? normalizeCount(c.conflictCount) : 0;
		const unreadPush = cfg.includeUnreadPush ? normalizeCount(c.unreadPushCount) : 0;
		const unsynced = cfg.includeUnsynced ? normalizeCount(c.unsyncedCount) : 0;
		return conflicts + unreadPush + unsynced;
	}

	/**
	 * Feature-detects the PWA Badging API on a navigator-like object (Window or WorkerNavigator).
	 * @param {NavigatorBadgeLike | null | undefined} [navTarget]
	 * @returns {boolean}
	 */
	function isAppBadgeSupported(navTarget) {
		const nav = navTarget !== undefined ? navTarget : (typeof navigator !== 'undefined' ? navigator : null);
		return Boolean(nav && typeof nav.setAppBadge === 'function');
	}

	/**
	 * Applies a badge count using `navigator.setAppBadge(count)` (when > 0) or `navigator.clearAppBadge()` (when 0).
	 * Never throws; catches platform rejections (such as iOS without notification permission).
	 * @param {number} count - Desired badge count.
	 * @param {ApplyBadgeOptions} [options]
	 * @returns {Promise<ApplyBadgeResult>}
	 */
	async function applyAppBadge(count, options) {
		const opts = options || {};
		const nav = opts.navTarget !== undefined
			? opts.navTarget
			: (typeof navigator !== 'undefined' ? /** @type {NavigatorBadgeLike} */ (navigator) : null);
		const effectiveCount = opts.enabled === false ? 0 : normalizeCount(count);

		if (!isAppBadgeSupported(nav) || !nav || typeof nav.setAppBadge !== 'function') {
			return {
				supported: false,
				applied: false,
				action: 'unsupported',
				count: effectiveCount,
			};
		}

		if (effectiveCount > 0) {
			try {
				await nav.setAppBadge(effectiveCount);
				return {
					supported: true,
					applied: true,
					action: 'set',
					count: effectiveCount,
				};
			} catch (error) {
				return {
					supported: true,
					applied: false,
					action: 'error',
					count: effectiveCount,
					error,
				};
			}
		}

		try {
			if (typeof nav.clearAppBadge === 'function') {
				await nav.clearAppBadge();
			} else if (typeof nav.setAppBadge === 'function') {
				await nav.setAppBadge(0);
			}
			return {
				supported: true,
				applied: true,
				action: 'clear',
				count: 0,
			};
		} catch (error) {
			return {
				supported: true,
				applied: false,
				action: 'error',
				count: 0,
				error,
			};
		}
	}

	/**
	 * Computes the badge count from `counts` + `config` and applies it to the OS app icon.
	 * @param {BadgeCounts | null} [counts]
	 * @param {RawBadgeConfig | Partial<BadgeConfig> | null} [config]
	 * @param {ApplyBadgeOptions} [options]
	 * @returns {Promise<ApplyBadgeResult>}
	 */
	async function updateAppBadge(counts, config, options) {
		const cfg = parseBadgeConfig(config);
		const count = computeBadgeCount(counts, cfg);
		return await applyAppBadge(count, {
			...(options || {}),
			enabled: cfg.enabled,
		});
	}

	/**
	 * Builds the `{ op: 'sync-badge', ... }` message payload sent from `main.js` to `sw.js`.
	 * @param {BadgeCounts | null} [counts]
	 * @param {RawBadgeConfig | Partial<BadgeConfig> | null} [config]
	 * @param {{ clearUnreadPush?: boolean }} [extra]
	 * @returns {{ op: 'sync-badge', conflictCount: number, unsyncedCount: number, enabled: boolean, includeUnsynced: boolean, clearUnreadPush: boolean }}
	 */
	function buildSyncBadgeMessage(counts, config, extra) {
		const c = counts || {};
		const cfg = parseBadgeConfig(config);
		return {
			op: SYNC_BADGE_OP,
			conflictCount: normalizeCount(c.conflictCount),
			unsyncedCount: normalizeCount(c.unsyncedCount),
			enabled: cfg.enabled,
			includeUnsynced: cfg.includeUnsynced,
			clearUnreadPush: Boolean(extra && extra.clearUnreadPush),
		};
	}

	/**
	 * Pure state reducer for Service Worker badge state stored in `tiddlypwa-push:<scopePathname>`.
	 * @param {Partial<SwBadgeState> | null | undefined} prevState - Previous persisted badge state.
	 * @param {{
	 *   incrementUnreadPush?: number | boolean,
	 *   decrementUnreadPush?: number | boolean,
	 *   clearUnreadPush?: boolean,
	 *   unreadPushCount?: number,
	 *   conflictCount?: number,
	 *   unsyncedCount?: number,
	 *   enabled?: boolean | string,
	 *   includeConflicts?: boolean | string,
	 *   includeUnreadPush?: boolean | string,
	 *   includeUnsynced?: boolean | string,
	 * } | null} [patch]
	 * @returns {SwBadgeState}
	 */
	function mergeSwBadgeState(prevState, patch) {
		const prev = prevState || {};
		const p = patch || {};

		let unreadPushCount = p.unreadPushCount !== undefined
			? normalizeCount(p.unreadPushCount)
			: normalizeCount(prev.unreadPushCount);

		if (p.clearUnreadPush) {
			unreadPushCount = 0;
		} else {
			if (p.incrementUnreadPush) {
				const delta = typeof p.incrementUnreadPush === 'number' ? normalizeCount(p.incrementUnreadPush) : 1;
				unreadPushCount += delta;
			}
			if (p.decrementUnreadPush) {
				const delta = typeof p.decrementUnreadPush === 'number' ? normalizeCount(p.decrementUnreadPush) : 1;
				unreadPushCount = Math.max(0, unreadPushCount - delta);
			}
		}

		const conflictCount = p.conflictCount !== undefined
			? normalizeCount(p.conflictCount)
			: normalizeCount(prev.conflictCount);
		const unsyncedCount = p.unsyncedCount !== undefined
			? normalizeCount(p.unsyncedCount)
			: normalizeCount(prev.unsyncedCount);

		const cfg = parseBadgeConfig({
			enabled: p.enabled !== undefined ? p.enabled : prev.enabled,
			includeConflicts: p.includeConflicts !== undefined ? p.includeConflicts : prev.includeConflicts,
			includeUnreadPush: p.includeUnreadPush !== undefined ? p.includeUnreadPush : prev.includeUnreadPush,
			includeUnsynced: p.includeUnsynced !== undefined ? p.includeUnsynced : prev.includeUnsynced,
		});

		const badgeCount = computeBadgeCount({ conflictCount, unreadPushCount, unsyncedCount }, cfg);

		return {
			unreadPushCount,
			conflictCount,
			unsyncedCount,
			enabled: cfg.enabled,
			includeConflicts: cfg.includeConflicts,
			includeUnreadPush: cfg.includeUnreadPush,
			includeUnsynced: cfg.includeUnsynced,
			badgeCount,
		};
	}

	const api = {
		BADGE_ENABLED_TIDDLER,
		BADGE_INCLUDE_UNSYNCED_TIDDLER,
		BADGE_SOURCES_TIDDLER,
		BADGE_SUPPORTED_STATUS_TIDDLER,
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
	};

	if (typeof exports !== 'undefined') {
		Object.assign(exports, api);
	}
	if (typeof module !== 'undefined' && module && module.exports) {
		module.exports = api;
	}
	if (root && typeof root === 'object') {
		/** @type {Record<string, unknown>} */ (root).TiddlyPWABadge = api;
	}
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
