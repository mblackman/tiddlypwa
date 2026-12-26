/**
 * Sync v2 Orchestration (`sync_push` + paged `sync_pull` + race-free `resetRequired`),
 * Sync UI Status, Splash Cache, App Badge, Wake Lock Pin, and Diagnostics
 * (`src/client/sync/sync-orchestrator.ts`).
 */

import { SKINNY_IMAGE_PLACEHOLDER_URI } from '../blobs/blob-manager.ts';
import type { ExtendedConflictMeta } from '../conflicts/conflict-manager.ts';
import { handleDevicePairingRequired } from '../pwa/devices-sharing.ts';
import { processInChunks } from '../shared/blob_cache.ts';
import * as cryptoEnvelope from '../shared/crypto_envelope.ts';
import type { KeyEnvelopeV2 } from '../shared/crypto_envelope.ts';
import { b64dec, b64enc } from '../shared/encoding.ts';
import { classifyPluginTiddler } from '../shared/plugin_manager.ts';
import {
	adb,
	adbiter,
	arrayEq,
	FetchError,
	getTw,
	isCurrentUrl,
	isDraftTiddler,
	isSkinnyFields,
	KEEPALIVE_MAX_BYTES,
	KNOWN_ERRORS,
	PRESERVE_DRAFTS_SESSION_KEY,
	type PwaStorageHost,
	SW_PROTOCOL_VERSION,
	toBufferSource,
	utfenc,
	WAKE_LOCK_BULK_SYNC_THRESHOLD,
} from '../shared/runtime.ts';
import type { PrimarySyncServerRecord, TiddlerIdbRecord } from '../storage/idb-store.ts';
import type { Tw5Tiddler } from '../tw5/tw5-bridge.ts';
import {
	type PushChangePayload,
	runChunkedSyncPush,
	runPagedSyncPull,
	type RunPushResult,
	type SyncRpcCaller,
	type WireTiddlerRow,
} from './sync-engine.ts';

export interface WakeLockModLike {
	PINNED_STATE_TIDDLER: string;
	WAKE_LOCK_REASONS: { READING_PIN: string; SYNC: string; EXPORT: string };
}

export interface BadgeModLike {
	readBadgeConfigFromWiki: (wiki: unknown) => Record<string, unknown>;
	updateAppBadge: (counts: Record<string, number>, config: Record<string, unknown>) => Promise<unknown>;
	buildSyncBadgeMessage: (
		counts: Record<string, number>,
		config: Record<string, unknown>,
		opts?: { clearUnreadPush?: boolean },
	) => Record<string, unknown>;
}

export function getServerSyncKey(server: PrimarySyncServerRecord | null | undefined): string {
	return `${server?.url || ''}|${server?.token || ''}`;
}

function isLegacyRecordDirty(tid: Record<string, unknown>): boolean {
	const mtimeMs = tid?.mtime instanceof Date ? tid.mtime.getTime() : 0;
	return tid?.baseMtime === null ||
		(tid?.baseMtime instanceof Date && mtimeMs !== tid.baseMtime.getTime());
}

export function updateSyncUiStatus(
	host: PwaStorageHost,
	opts: { syncing?: boolean; error?: string; serverCount?: number; unsyncedCount?: number } = {},
): string {
	const $tw = getTw();
	if (opts.serverCount !== undefined) host.lastServerCount = Number(opts.serverCount) || 0;
	if (opts.unsyncedCount !== undefined) host.lastUnsyncedCount = Number(opts.unsyncedCount) || 0;
	if (opts.error !== undefined) host.lastSyncError = opts.error ? String(opts.error) : '';

	const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
	const isSyncingNow = opts.syncing !== undefined ? Boolean(opts.syncing) : Boolean(host.isSyncing);
	let state = 'synced';
	if (isSyncingNow) {
		state = 'syncing';
	} else if (host.lastServerCount <= 0) {
		state = 'local-only';
	} else if (!isOnline) {
		state = 'offline';
	} else if (host.lastSyncError) {
		state = 'error';
	} else if (host.lastUnsyncedCount > 0) {
		state = 'dirty';
	}

	if (host.wiki.getTiddlerText('$:/status/TiddlyPWASyncState', '') !== state) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncState', text: state });
	}
	if (host.wiki.getTiddlerText('$:/status/TiddlyPWALastSyncError', '') !== host.lastSyncError) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWALastSyncError', text: host.lastSyncError });
	}
	const unsyncedText = String(host.lastUnsyncedCount);
	if (host.wiki.getTiddlerText('$:/status/TiddlyPWAUnsyncedCount', '') !== unsyncedText) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAUnsyncedCount', text: unsyncedText });
	}

	if (typeof document !== 'undefined' && document.body) {
		for (const cls of ['local-only', 'offline', 'syncing', 'dirty', 'error', 'synced']) {
			$tw.utils.removeClass(document.body, `tiddlypwa-sync-state-${cls}`);
		}
		$tw.utils.addClass(document.body, `tiddlypwa-sync-state-${state}`);
	}
	host.syncAppBadge();
	return state;
}

export function syncWakeLockPin(host: PwaStorageHost, wakeLockMod: WakeLockModLike | null): void {
	if (!host.wakeLock || !wakeLockMod?.WAKE_LOCK_REASONS || !wakeLockMod.PINNED_STATE_TIDDLER) return;
	const raw = host.wiki.getTiddlerText(wakeLockMod.PINNED_STATE_TIDDLER, 'no');
	const pinned = typeof raw === 'string' && raw.trim().toLowerCase() === 'yes';
	host.wakeLock.setReasonActive?.(wakeLockMod.WAKE_LOCK_REASONS.READING_PIN, pinned).catch(() => {});
}

export function syncAppBadge(
	host: PwaStorageHost,
	badgeMod: BadgeModLike | null,
	{ clearUnreadPush = false } = {},
): void {
	if (!badgeMod || typeof badgeMod.readBadgeConfigFromWiki !== 'function') return;
	if (clearUnreadPush) {
		host.unreadPushCount = 0;
	}
	const conflictCount = host.wiki.filterTiddlers('[tag[$:/tags/TiddlyPWA/Conflict]]').length;
	const unsyncedCount = Number(host.lastUnsyncedCount) || 0;
	const config = badgeMod.readBadgeConfigFromWiki(host.wiki);
	const counts = {
		conflictCount,
		unreadPushCount: host.unreadPushCount || 0,
		unsyncedCount,
	};
	badgeMod.updateAppBadge(counts, config).catch(() => {});
	try {
		const ctrl = navigator.serviceWorker?.controller;
		if (ctrl && typeof ctrl.postMessage === 'function') {
			ctrl.postMessage({
				protocolVersion: SW_PROTOCOL_VERSION,
				...badgeMod.buildSyncBadgeMessage(counts, config, { clearUnreadPush }),
				appliedByClient: true,
			});
		}
	} catch (_e) {
		// Ignore SW messaging errors
	}
}

export function markPreserveDraftsIfOpen(host: PwaStorageHost): void {
	if (!host.isReady() || !host.wiki) return;
	try {
		let hasOpenDraft = false;
		for (const title of host.wiki.allTitles()) {
			const tid = host.wiki.getTiddler(title);
			if (tid && isDraftTiddler(tid.fields)) {
				hasOpenDraft = true;
				break;
			}
		}
		if (hasOpenDraft) {
			globalThis.sessionStorage?.setItem(PRESERVE_DRAFTS_SESSION_KEY, '1');
		} else {
			globalThis.sessionStorage?.removeItem(PRESERVE_DRAFTS_SESSION_KEY);
		}
	} catch (_e) {
		// Ignore sessionStorage errors
	}
}

async function readDirtyRecords(host: PwaStorageHost): Promise<Array<Record<string, unknown>>> {
	if (!host.db) return [];
	if (host.store && host.store.db === host.db) {
		try {
			return (await host.store.getDirtyTiddlers()) as unknown as Array<Record<string, unknown>>;
		} catch (_e) {
			// Fall through to IDB transaction fallback
		}
	}
	try {
		const store = host.db.transaction('tiddlers').objectStore('tiddlers');
		if (typeof store.index === 'function') {
			try {
				return (await adb(store.index('by_dirty').getAll(1))) as Array<Record<string, unknown>>;
			} catch (_e) {
				// Fall through to getAll() scan for mock IDB stores
			}
		}
		const all = (await adb(store.getAll()).catch(() => [])) as Array<Record<string, unknown>>;
		return all.filter((tid) => tid && (tid.dirty === 1 || (tid.dirty === undefined && isLegacyRecordDirty(tid))));
	} catch (_e) {
		return [];
	}
}

export async function refreshOversizedStatus(
	host: PwaStorageHost,
	dirtyRecords?: Array<Record<string, unknown>>,
): Promise<{ count: number; titles: string[] }> {
	const $tw = getTw();
	const records = dirtyRecords ?? (await readDirtyRecords(host));
	const oversized = records.filter((rec) => rec && rec.oversizedError === true && rec.thash);
	const titles: string[] = [];
	for (const rec of oversized) {
		const thash = rec.thash as ArrayBuffer | Uint8Array;
		const b64hash = await b64enc(thash);
		let title = host.hashB64ToTitle.get(b64hash) || '';
		if (!title && rec.iv && rec.ct && host.enckeys) {
			try {
				const parsed = await host.parseEncryptedTiddler({
					thash,
					iv: rec.iv as Uint8Array | ArrayBuffer,
					ct: rec.ct as ArrayBuffer | Uint8Array,
				});
				if (typeof parsed?.title === 'string' && parsed.title) {
					title = parsed.title;
					host.registerTitleHash(title, toBufferSource(thash).buffer, b64hash);
				}
			} catch (_e) {
				// Fallback to hash
			}
		}
		titles.push(title || b64hash);
	}
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWAOversizedCount', text: String(titles.length) });
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWAOversizedTitles',
		text: $tw?.utils?.stringifyList ? $tw.utils.stringifyList(titles) : titles.join(' '),
	});
	return { count: titles.length, titles };
}

export function setSyncProgress(host: PwaStorageHost, text: string): void {
	if (!host.wiki) return;
	const next = text ? String(text) : '';
	if (host.wiki.getTiddlerText('$:/status/TiddlyPWASyncProgress', '') !== next) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncProgress', text: next });
	}
}

export async function refreshUnsyncedCount(
	host: PwaStorageHost,
	overrides: Record<string, unknown> = {},
): Promise<string> {
	if (host.unsyncedRefreshTimer) {
		clearTimeout(host.unsyncedRefreshTimer);
		host.unsyncedRefreshTimer = null;
	}
	if (!host.db) {
		if (host.wiki.getTiddlerText('$:/status/TiddlyPWAOversizedCount', '0') !== '0') {
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWAOversizedCount', text: '0' });
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWAOversizedTitles', text: '' });
		}
		return updateSyncUiStatus(host, { ...overrides, serverCount: 0, unsyncedCount: 0 });
	}
	const server = await host.getPrimarySyncServer();
	const serverCount = server ? 1 : 0;
	let unsyncedCount = 0;
	let dirtyRecords: Array<Record<string, unknown>> | undefined;
	if (serverCount > 0) {
		const hasStore = Boolean(host.store && host.store.db === host.db);
		let rawDirtyCount = 0;
		if (hasStore) {
			try {
				rawDirtyCount = await host.store!.countDirtyFromIndex();
			} catch (_e) {
				rawDirtyCount = host.store!.dirtyCount;
			}
		} else {
			dirtyRecords = await readDirtyRecords(host);
			rawDirtyCount = dirtyRecords.filter(
				(tid) =>
					!(host.storyListHash && tid.thash && arrayEq(tid.thash as ArrayBuffer | Uint8Array, host.storyListHash)),
			).length;
		}
		const hadOversizedUi = host.wiki.getTiddlerText('$:/status/TiddlyPWAOversizedCount', '0') !== '0';
		if (hasStore && host.store!.countersHydrated && host.store!.oversizedCount === 0 && !hadOversizedUi) {
			unsyncedCount = Math.max(0, rawDirtyCount);
		} else if (rawDirtyCount > 0) {
			if (!dirtyRecords) {
				dirtyRecords = await readDirtyRecords(host);
			}
			const oversizedRes = await refreshOversizedStatus(host, dirtyRecords);
			if (hasStore) {
				host.store!.oversizedCount = oversizedRes.count;
			}
			unsyncedCount = Math.max(
				0,
				dirtyRecords.filter(
					(tid) =>
						tid.oversizedError !== true &&
						!(host.storyListHash && tid.thash && arrayEq(tid.thash as ArrayBuffer | Uint8Array, host.storyListHash)),
				).length,
			);
			if (oversizedRes.count === 0 && rawDirtyCount > 0 && unsyncedCount === 0) {
				unsyncedCount = rawDirtyCount;
			}
		} else {
			if (hasStore) {
				host.store!.oversizedCount = 0;
			}
			if (hadOversizedUi) {
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWAOversizedCount', text: '0' });
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWAOversizedTitles', text: '' });
			}
			unsyncedCount = 0;
		}
	}
	return updateSyncUiStatus(host, {
		...overrides,
		serverCount,
		unsyncedCount,
	});
}

export function scheduleRefreshUnsyncedCount(host: PwaStorageHost, delayMs = 150): void {
	if (host.unsyncedRefreshTimer) return;
	host.unsyncedRefreshTimer = setTimeout(() => {
		host.unsyncedRefreshTimer = null;
		const $tw = getTw();
		const syncerBusy = Boolean(
			$tw?.syncer && (($tw.syncer.numTasksInProgress || 0) > 0 || $tw.syncer.isDirty?.()),
		);
		if (!host.isSyncing) {
			setSyncProgress(host, syncerBusy ? 'Saving locally...' : '');
		}
		refreshUnsyncedCount(host).catch(() => {});
	}, delayMs);
}

export async function reflectSyncServers(host: PwaStorageHost): Promise<void> {
	host.ensureLocalDeviceIdentity().catch(() => {});
	host.startRealtimeMonitor();
	for (const tidname of host.wiki.getTiddlersWithTag('$:/temp/TiddlyPWAServer')) {
		host.wiki.deleteTiddler(tidname);
	}
	let cnt = 0;
	const server = await host.getPrimarySyncServer();
	if (server) {
		let { url, token } = server;
		const { lastSync, lastSeq } = server;
		if (typeof url === 'string' && typeof token === 'string' && token.length >= 2) {
			const halftoken = token.slice(0, Math.floor(token.length / 2));
			try {
				const parsedUrl = new URL(url, document.location.href);
				const dupSuffix = `/${halftoken}/tid.dly`;
				if (halftoken && parsedUrl.pathname.endsWith(dupSuffix)) {
					parsedUrl.pathname = parsedUrl.pathname.slice(0, -dupSuffix.length) + '/tid.dly';
					url = parsedUrl.href;
					await host.putPrimarySyncServer({ ...server, url });
				}
			} catch (_e) {
				// Leave invalid URLs as-is
			}
		}
		const lastSyncDate = lastSync instanceof Date ? lastSync : (lastSync ? new Date(lastSync) : new Date(0));
		host.wiki.addTiddler({
			title: '$:/temp/TiddlyPWAServers/primary',
			tags: ['$:/temp/TiddlyPWAServer'],
			key: 'primary',
			url,
			token,
			lastSeq: String(lastSeq || 0),
			lastSync: !Number.isFinite(lastSyncDate.getTime()) || lastSyncDate.getTime() === 0
				? 'never'
				: lastSyncDate.toLocaleString(),
		});
		cnt = 1;
	}
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWAServerCount', text: cnt.toString() });
	await refreshUnsyncedCount(host, { serverCount: cnt });
	await host.updatePairUrl();
}

const COLOUR_MACRO_RE = /^<<\s*colour\s+(?:["']([^"']+)["']|([^\s>]+))\s*>>$/i;

function cleanSplashColor(val: unknown): string {
	if (!val || typeof val !== 'string') return '';
	const v = val.trim();
	if (!v || v.includes('<<') || v.includes('{{') || v.includes('var(') || v.includes('\n') || v.includes(';')) {
		return '';
	}
	return v;
}

function cleanColorScheme(val: unknown): '' | 'light' | 'dark' {
	if (!val || typeof val !== 'string') return '';
	const v = val.trim().toLowerCase();
	return v === 'dark' || v === 'light' ? v : '';
}

function inferColorSchemeFromColor(color: string): '' | 'light' | 'dark' {
	const v = color.trim().toLowerCase();
	let r = -1;
	let g = -1;
	let b = -1;
	const hex6 = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(v);
	if (hex6) {
		r = parseInt(hex6[1].slice(0, 2), 16);
		g = parseInt(hex6[1].slice(2, 4), 16);
		b = parseInt(hex6[1].slice(4, 6), 16);
	} else {
		const hex3 = /^#([0-9a-f]{3})$/.exec(v);
		if (hex3) {
			r = parseInt(hex3[1][0] + hex3[1][0], 16);
			g = parseInt(hex3[1][1] + hex3[1][1], 16);
			b = parseInt(hex3[1][2] + hex3[1][2], 16);
		} else {
			const rgb = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/.exec(v);
			if (rgb) {
				r = Number(rgb[1]);
				g = Number(rgb[2]);
				b = Number(rgb[3]);
			}
		}
	}
	if (r < 0 || g < 0 || b < 0) return '';
	const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
	return luminance < 0.5 ? 'dark' : 'light';
}

function resolvePaletteColor(
	host: PwaStorageHost,
	paletteData: Record<string, unknown>,
	key: string,
	fallbackKey?: string,
): string {
	const visited = new Set<string>();
	let currentKey = key;
	for (let depth = 0; depth < 8 && currentKey && !visited.has(currentKey); depth++) {
		visited.add(currentKey);
		const raw = paletteData[currentKey];
		if (typeof raw !== 'string') break;
		const trimmed = raw.trim();
		const match = COLOUR_MACRO_RE.exec(trimmed);
		if (match) {
			currentKey = (match[1] || match[2] || '').trim();
			continue;
		}
		const cleaned = cleanSplashColor(trimmed);
		if (cleaned) return cleaned;
		break;
	}
	if (host.wiki.renderText) {
		try {
			const rendered = host.wiki.renderText(
				'text/plain',
				'text/vnd.tiddlywiki',
				`\\import [[$:/core/macros/colour]]\n<<colour ${key}>>`,
			);
			const cleaned = cleanSplashColor(rendered);
			if (cleaned) return cleaned;
		} catch (_e) {
			// Fall back to direct lookup
		}
	}
	if (fallbackKey && fallbackKey !== key) {
		return resolvePaletteColor(host, paletteData, fallbackKey);
	}
	return '';
}

function readComputedSplashTheme(): {
	bg: string;
	surface: string;
	cardBg: string;
	subtleBg: string;
	fg: string;
	muted: string;
	accent: string;
	border: string;
	borderStrong: string;
	colorScheme: '' | 'light' | 'dark';
} | null {
	if (typeof document === 'undefined' || typeof globalThis.getComputedStyle !== 'function') return null;
	const pageContainer = document.querySelector?.('.tc-page-container');
	if (!pageContainer) return null;
	const cs = globalThis.getComputedStyle(pageContainer);
	const pick = (...props: string[]): string => {
		for (const prop of props) {
			const val = cleanSplashColor(cs.getPropertyValue(prop));
			if (val) return val;
		}
		return '';
	};
	return {
		bg: pick('--suite-bg-canvas', '--mn-bg-app', '--tpwa-bg'),
		surface: pick('--suite-surface-primary', '--mn-bg-surface', '--tpwa-surface'),
		cardBg: pick('--suite-surface-card', '--tpwa-card-bg'),
		subtleBg: pick('--suite-surface-subtle', '--tpwa-subtle-bg'),
		fg: pick('--suite-fg-primary', '--mn-fg-primary', '--tpwa-fg'),
		muted: pick('--suite-fg-muted', '--mn-fg-muted', '--tpwa-muted'),
		accent: pick('--suite-accent', '--mn-accent', '--tpwa-accent'),
		border: pick('--suite-border-subtle', '--tpwa-border'),
		borderStrong: pick('--suite-border-strong', '--tpwa-border-strong'),
		colorScheme: cleanColorScheme(cs.colorScheme),
	};
}

export function reflectSplashCache(host: PwaStorageHost): void {
	try {
		const rawTitle = host.wiki.getTiddlerText('$:/SiteTitle', '').trim();
		const rawSub = host.wiki.getTiddlerText('$:/SiteSubtitle', '').trim();
		const title = rawTitle && host.wiki.renderText
			? host.wiki.renderText('text/plain', 'text/vnd.tiddlywiki', rawTitle).trim()
			: rawTitle;
		const subtitle = rawSub && host.wiki.renderText
			? host.wiki.renderText('text/plain', 'text/vnd.tiddlywiki', rawSub).trim()
			: rawSub;
		const paletteName = host.wiki.getTiddlerText('$:/palette', '').trim();
		const paletteTid = paletteName ? host.wiki.getTiddler(paletteName) : null;
		const paletteData =
			(paletteName && host.wiki.getTiddlerData ? host.wiki.getTiddlerData(paletteName, {}) : {}) as Record<
				string,
				unknown
			>;
		const computed = readComputedSplashTheme();
		const bg = computed?.bg || resolvePaletteColor(host, paletteData, 'page-background', 'background');
		const surface = computed?.surface || resolvePaletteColor(host, paletteData, 'tiddler-background', 'background');
		const fg = computed?.fg || resolvePaletteColor(host, paletteData, 'foreground');
		const muted = computed?.muted || resolvePaletteColor(host, paletteData, 'muted-foreground');
		const accent = computed?.accent || resolvePaletteColor(host, paletteData, 'primary');
		const colorScheme = computed?.colorScheme ||
			cleanColorScheme(paletteTid?.fields?.['color-scheme']) ||
			inferColorSchemeFromColor(bg || surface);
		const rawAllowLocked = host.wiki.getTiddlerText('$:/config/TiddlyPWA/Capture/AllowLockedCapture', 'yes')
			.trim()
			.toLowerCase();
		const allowLockedCapture = rawAllowLocked !== 'no' && rawAllowLocked !== 'false' && rawAllowLocked !== '0';
		const cache = {
			title: (title && title !== 'My TiddlyWiki') ? title : 'TiddlyPWA',
			subtitle: (subtitle && subtitle !== 'a reusable non-linear personal web notebook')
				? subtitle
				: 'Encrypted offline-first personal wiki',
			bg,
			surface,
			cardBg: computed?.cardBg || '',
			subtleBg: computed?.subtleBg || '',
			fg,
			muted,
			accent,
			border: computed?.border || '',
			borderStrong: computed?.borderStrong || '',
			colorScheme,
			layout: (typeof globalThis.innerWidth === 'number' && globalThis.innerWidth <= 720) ? 'mobile' : 'desktop',
			hasBiometric: Boolean(
				host.biometricSession || host.wiki.getTiddlerText('$:/status/TiddlyPWABiometricConfigured', 'no') === 'yes',
			),
			allowLockedCapture,
		};
		localStorage.setItem(`tiddlypwa-splash:${location.pathname}`, JSON.stringify(cache));
		localStorage.setItem(
			`tiddlypwa-allow-locked-capture:${location.pathname}`,
			allowLockedCapture ? 'yes' : 'no',
		);
	} catch (_e) {
		// Ignore localStorage quota or private browsing errors
	}
}

const syncerThrottleState = new WeakMap<object, { depth: number; origThrottle: number }>();

export async function flushLocalWrites(host: PwaStorageHost, timeoutMs = 10000): Promise<boolean> {
	const $tw = getTw();
	const deadline = Date.now() + timeoutMs;
	const syncer = $tw?.syncer as
		| ({
			isDirty?: () => boolean;
			numTasksInProgress?: number;
			processTaskQueue?: () => void;
			throttleInterval?: number;
			tiddlerInfo?: Record<string, { timestampLastSaved?: number }>;
		})
		| undefined;
	const isSyncerDirty = () => {
		if (!syncer) return false;
		return Boolean(syncer.isDirty?.());
	};
	const flushPendingUi = async () => {
		host.flushTabBroadcasts?.();
		if (host.unsyncedRefreshTimer) {
			await refreshUnsyncedCount(host).catch(() => {});
		}
	};
	if (!host.isReady()) {
		await host.drainPendingWrites();
		await host.flushPendingPluginSnapshot?.();
		await flushPendingUi();
		return true;
	}
	let acquiredThrottleOverride = false;
	if (syncer && typeof syncer.throttleInterval === 'number') {
		let state = syncerThrottleState.get(syncer);
		if (!state) {
			state = { depth: 0, origThrottle: syncer.throttleInterval };
			syncerThrottleState.set(syncer, state);
		}
		if (state.depth === 0) {
			state.origThrottle = syncer.throttleInterval;
			syncer.throttleInterval = 0;
		}
		state.depth += 1;
		acquiredThrottleOverride = true;
	}
	try {
		while (Date.now() < deadline) {
			if (syncer && typeof syncer.processTaskQueue === 'function') {
				if (syncer.tiddlerInfo && typeof syncer.tiddlerInfo === 'object') {
					for (const info of Object.values(syncer.tiddlerInfo)) {
						if (info && typeof info === 'object' && 'timestampLastSaved' in info) {
							info.timestampLastSaved = 0;
						}
					}
				}
				syncer.processTaskQueue();
			}
			await host.drainPendingWrites();
			const inFlight = syncer ? (syncer.numTasksInProgress || 0) : 0;
			const pending = host._pendingIdbWrites ? host._pendingIdbWrites.size : 0;
			if (inFlight === 0 && pending === 0 && !isSyncerDirty()) {
				await host.flushPendingPluginSnapshot?.();
				const postInFlight = syncer ? (syncer.numTasksInProgress || 0) : 0;
				const postPending = host._pendingIdbWrites ? host._pendingIdbWrites.size : 0;
				if (postInFlight === 0 && postPending === 0 && !isSyncerDirty()) {
					await flushPendingUi();
					return true;
				}
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		await host.drainPendingWrites();
		await host.flushPendingPluginSnapshot?.();
		await flushPendingUi();
		const finalInFlight = syncer ? (syncer.numTasksInProgress || 0) : 0;
		const finalPending = host._pendingIdbWrites ? host._pendingIdbWrites.size : 0;
		return finalInFlight === 0 && finalPending === 0 && !isSyncerDirty();
	} finally {
		if (acquiredThrottleOverride && syncer) {
			const state = syncerThrottleState.get(syncer);
			if (state) {
				state.depth = Math.max(0, state.depth - 1);
				if (state.depth === 0) {
					syncer.throttleInterval = state.origThrottle;
				}
			}
		}
	}
}

export function getDiagnostics(host: PwaStorageHost): Record<string, unknown> {
	const $tw = getTw();
	const syncer = $tw?.syncer;
	const syncerDirty = Boolean(syncer && syncer.isDirty?.());
	return {
		ready: host.isReady(),
		syncState: host.wiki?.getTiddlerText('$:/status/TiddlyPWASyncState') || '',
		isSyncing: Boolean(host.isSyncing),
		hasSyncTimer: Boolean(host.syncTimer),
		unsyncedCount: Number(host.wiki?.getTiddlerText('$:/status/TiddlyPWAUnsyncedCount') || '0'),
		numTasksInProgress: syncer ? (syncer.numTasksInProgress || 0) : 0,
		syncerDirty,
		pendingIdbWrites: host._pendingIdbWrites ? host._pendingIdbWrites.size : 0,
		realtimeState: host.wiki?.getTiddlerText('$:/status/TiddlyPWARealtimeState') || '',
		isRealtimeLeader: Boolean(host.isRealtimeLeader),
		lastError: host.wiki?.getTiddlerText('$:/status/TiddlyPWALastSyncError') || '',
	};
}

interface RemoteIdbWriteRecord {
	thash: Uint8Array<ArrayBuffer>;
	_b64hash: string;
	iv?: ArrayBuffer | Uint8Array;
	ct?: ArrayBuffer | Uint8Array;
	sbiv?: ArrayBuffer | Uint8Array;
	sbct?: ArrayBuffer | Uint8Array;
	hasBlob: boolean;
	blobSize: number;
	mtime: Date;
	baseMtime: Date;
	deleted: boolean;
	syncedSeq: number;
	_isAutoMerged?: boolean;
	_baseEnc?: {
		iv: ArrayBuffer | Uint8Array;
		ct: ArrayBuffer | Uint8Array;
		sbiv?: ArrayBuffer | Uint8Array;
		sbct?: ArrayBuffer | Uint8Array;
	};
}

export async function syncOneUnlocked(
	host: PwaStorageHost,
	wakeLockMod: WakeLockModLike | null,
	server: PrimarySyncServerRecord,
	all = false,
	options: { keepalive?: boolean; _deviceRetry?: boolean } = {},
): Promise<{ lastSeq: number; lastSync: Date }> {
	if (!host.db || !host.salt) throw new Error('Database or salt not initialized');
	if (host.deviceRevoked) throw new Error(KNOWN_ERRORS.EDEVICEREVOKED);
	if (!host.mackey || !host.enckeys) throw new Error('Vault is locked');
	const $tw = getTw();
	const { url, token } = server;
	const initialLastSeq = typeof server.lastSeq === 'number' && Number.isInteger(server.lastSeq) && server.lastSeq >= 0
		? server.lastSeq
		: 0;
	host.logger.log('sync v2 started', url, 'sinceSeq:', initialLastSeq, 'all:', all);
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncingWith', text: url });
	await host.ensureDeviceRegistered(server);
	await host.ensureInitialKeyEnvelopeUploaded(server);

	// 1. Collect dirty (or all) local changes using `by_dirty` index
	let changes: Array<Record<string, unknown>> = [];
	if (all) {
		const it = adbiter<Record<string, unknown>>(host.db.transaction('tiddlers').objectStore('tiddlers').openCursor());
		for await (const tid of it) {
			changes.push(tid);
		}
	} else if (host.store && host.store.db === host.db) {
		changes = (await host.store.getDirtyTiddlers()) as unknown as Array<Record<string, unknown>>;
	} else {
		const store = host.db.transaction('tiddlers').objectStore('tiddlers');
		if (typeof store.index === 'function') {
			try {
				changes = (await adb(store.index('by_dirty').getAll(1))) as Array<Record<string, unknown>>;
			} catch (_e) {
				const it = adbiter<Record<string, unknown>>(
					host.db.transaction('tiddlers').objectStore('tiddlers').openCursor(),
				);
				for await (const tid of it) {
					if (tid.dirty === 1 || (tid.dirty === undefined && isLegacyRecordDirty(tid))) {
						changes.push(tid);
					}
				}
			}
		} else {
			const it = adbiter<Record<string, unknown>>(host.db.transaction('tiddlers').objectStore('tiddlers').openCursor());
			for await (const tid of it) {
				if (tid.dirty === 1 || (tid.dirty === undefined && isLegacyRecordDirty(tid))) {
					changes.push(tid);
				}
			}
		}
	}

	const pushPayloads: PushChangePayload[] = [];
	const localChangesByHash = new Map<string, Record<string, unknown>>();
	let hasAnyBlobChanges = false;
	for (const tid of changes) {
		const thash = tid.thash as ArrayBuffer | Uint8Array | undefined;
		if (!thash || (host.storyListHash && arrayEq(thash, host.storyListHash))) continue;
		if (tid.oversizedError === true) continue;
		const iv = tid.iv as ArrayBuffer | Uint8Array | undefined;
		const ct = tid.ct as ArrayBuffer | Uint8Array | undefined;
		const mtime = tid.mtime;
		const deleted = tid.deleted;
		const b64hash = await b64enc(thash);
		const inlineSbiv = tid.sbiv as ArrayBuffer | Uint8Array | undefined;
		const inlineSbct = tid.sbct as ArrayBuffer | Uint8Array | undefined;
		const estBlobBytes = inlineSbct
			? (inlineSbiv?.byteLength || 0) + inlineSbct.byteLength
			: (tid.hasBlob ? (typeof tid.blobSize === 'number' && tid.blobSize > 0 ? tid.blobSize + 12 : 0) : 0);
		if (tid.hasBlob || Boolean(inlineSbct)) {
			hasAnyBlobChanges = true;
		}
		const isDeleted = Boolean(deleted);
		const hasSyncedSeq = typeof tid.syncedSeq === 'number' && tid.syncedSeq > 0;
		const baseMtimeVal = tid.baseMtime instanceof Date
			? tid.baseMtime.toISOString()
			: (tid.baseMtime ? new Date(tid.baseMtime as string | number).toISOString() : null);
		const decodedBytes = (thash.byteLength || 0) +
			(iv?.byteLength || 0) +
			(ct?.byteLength || 0) +
			estBlobBytes;
		// Lightweight descriptor: iv/ct/sbiv/sbct are base64-encoded lazily per batch in materializeBatch.
		const tidjson: PushChangePayload = {
			thash: b64hash,
			mtime: mtime instanceof Date ? mtime.toISOString() : new Date((mtime as string | number) || 0).toISOString(),
			deleted: isDeleted,
			...(isDeleted && iv && ct ? { retainPayload: true } : {}),
			...(hasSyncedSeq
				? { baseSeq: tid.syncedSeq as number }
				: (baseMtimeVal ? { baseMtime: baseMtimeVal } : { baseSeq: null })),
			_decodedBytes: decodedBytes,
		};
		pushPayloads.push(tidjson);
		localChangesByHash.set(b64hash, tid);
	}

	if (host.deviceRevoked) throw new Error(KNOWN_ERRORS.EDEVICEREVOKED);
	if (!host.mackey || !host.enckeys) throw new Error('Vault is locked');

	const isBulkSync = Boolean(
		all ||
			pushPayloads.length >= WAKE_LOCK_BULK_SYNC_THRESHOLD ||
			hasAnyBlobChanges,
	);
	const acquiredSyncWakeLock = isBulkSync && Boolean(host.wakeLock && wakeLockMod);
	if (acquiredSyncWakeLock && wakeLockMod) {
		host.wakeLock?.acquireWakeLock?.(wakeLockMod.WAKE_LOCK_REASONS.SYNC).catch(() => {});
	}

	const authcode = await b64enc(await host.titlehash(token));
	const saltB64 = await b64enc(host.salt);
	const ackPatchesPayload = host.ackedPatchIds.size > 0 ? [...host.ackedPatchIds] : undefined;
	const wantKeepalive = Boolean(
		options?.keepalive || (typeof document !== 'undefined' && document.visibilityState === 'hidden'),
	);

	const rpc: SyncRpcCaller = {
		postJson: async <T>(body: Record<string, unknown>, rpcOpts: { keepalive?: boolean } = {}): Promise<T> => {
			host.syncAbort = new AbortController();
			const bodyStr = JSON.stringify(body);
			const bodyBytes = utfenc.encode(bodyStr).byteLength;
			const useKeepalive = Boolean((rpcOpts.keepalive ?? wantKeepalive) && bodyBytes < KEEPALIVE_MAX_BYTES);
			const timeoutMs = Math.min(180_000, Math.max(30_000, 30_000 + Math.ceil(bodyBytes / (100 * 1024)) * 1000));
			const doPost = async (retriedTimeSync = false, retriedReplay = false): Promise<T> => {
				const signedHeaders = await host.buildSignedDeviceHeaders({
					method: 'POST',
					url,
					op: String(body.op || ''),
					bodyStr,
				});
				const timeoutSignal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : null;
				const fallbackCtrl = !AbortSignal.any || !timeoutSignal ? new AbortController() : null;
				let timedOut = false;
				let syncTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
				if (fallbackCtrl) {
					syncTimeoutTimer = setTimeout(() => {
						timedOut = true;
						fallbackCtrl.abort();
					}, timeoutMs);
				}
				const syncSignal = (typeof AbortSignal.any === 'function' && timeoutSignal)
					? AbortSignal.any([host.syncAbort!.signal, timeoutSignal])
					: (fallbackCtrl
						? (typeof AbortSignal.any === 'function'
							? AbortSignal.any([host.syncAbort!.signal, fallbackCtrl.signal])
							: fallbackCtrl.signal)
						: host.syncAbort!.signal);
				try {
					const resp = await fetch(url, {
						signal: syncSignal,
						method: 'POST',
						...(useKeepalive ? { keepalive: true } : {}),
						headers: {
							'Content-Type': 'application/json',
							...(host.browserToken ? { 'X-Client-Id': host.browserToken } : {}),
							...signedHeaders,
						},
						body: bodyStr,
					});
					const serverTimeRaw = resp.headers?.get?.('x-server-time');
					if (serverTimeRaw) {
						const serverMs = Number(serverTimeRaw);
						if (Number.isFinite(serverMs) && serverMs > 1_000_000_000_000) {
							host._serverClockOffsetMs = serverMs - Date.now();
						}
					}
					if (!resp.ok) {
						const errJson = await resp
							.json()
							.then((d: Record<string, unknown>) => d)
							.catch(() => ({} as Record<string, unknown>));
						const errCode = typeof errJson?.error === 'string'
							? errJson.error
							: (resp.status === 413 ? 'ETOOLARGE' : null);
						if (resp.status === 426 || errCode === 'EUPGRADEREQUIRED') {
							host.handleUpgradeRequired?.();
							throw new Error(KNOWN_ERRORS.EUPGRADEREQUIRED);
						}
						if (errCode === 'ETIMESYNC' && !retriedTimeSync) {
							return await doPost(true, retriedReplay);
						}
						if (resp.status === 401 && errCode === 'EREPLAY' && !retriedReplay) {
							return await doPost(retriedTimeSync, true);
						}
						if (errCode === 'EPAIRINGREQUIRED') {
							handleDevicePairingRequired(host, server, 'EPAIRINGREQUIRED');
						} else if (errCode === 'EDEVICEUNREGISTERED') {
							handleDevicePairingRequired(host, server, 'EDEVICEUNREGISTERED');
						} else if (errCode === 'EDEVICEREVOKED') {
							await host.handleDeviceRevoked({ wipeRequested: Boolean(errJson?.wipeRequested) });
						}
						const err = new Error(
							(errCode && (KNOWN_ERRORS[errCode] || errCode)) || 'Server returned error ' + resp.status,
						) as Error & { status?: number; code?: string };
						err.status = resp.status;
						if (errCode) err.code = errCode;
						throw err;
					}
					const json = (await resp.json()) as T;
					if (Array.isArray(body.ackPatches) && body.ackPatches.length > 0) {
						for (const pId of body.ackPatches as string[]) {
							host.ackedPatchIds.delete(pId);
						}
					}
					return json;
				} catch (fetchErr) {
					const isTimeoutAbort = timedOut ||
						Boolean(timeoutSignal?.aborted && !host.syncAbort?.signal.aborted) ||
						(fetchErr as { name?: string } | null)?.name === 'TimeoutError';
					if (isTimeoutAbort) {
						const timeoutErr = new Error('Sync request timed out') as Error & { code?: string; isTimeout?: boolean };
						timeoutErr.name = 'TimeoutError';
						timeoutErr.code = 'ETIMEOUT';
						timeoutErr.isTimeout = true;
						throw timeoutErr;
					}
					throw fetchErr;
				} finally {
					if (syncTimeoutTimer) clearTimeout(syncTimeoutTimer);
				}
			};
			try {
				return await doPost(false, false);
			} catch (e) {
				const errObj = e as
					| { status?: number; code?: string; name?: string; message?: string; isTimeout?: boolean }
					| null;
				if (errObj?.name === 'AbortError' || errObj?.name === 'TimeoutError' || errObj?.isTimeout) throw e;
				if (errObj?.status === 413 || errObj?.code === 'ETOOLARGE') throw e;
				if (errObj?.message && Object.values(KNOWN_ERRORS).includes(errObj.message)) throw e;
				throw new FetchError(e);
			}
		},
	};

	const conflictTiddlersToAdd: Tw5Tiddler[] = [];
	const conflictedTitlesInPass = new Set<string>();
	const autoMergedHashes = new Set<string>();
	const titleHashesToDelete = new Set<string>();
	const syncedModifiedTitles: string[] = [];
	const syncedDeletedTitles: string[] = [];
	const handledConflictHashes = new Set<string>();
	let syncedConflictTiddlersChanged = false;
	let syncedConflictTiddlersAdded = false;
	let autoMergedInPass = false;
	let remoteTier2Changed = false;
	const remoteTier1Titles: string[] = [];
	const hasBlobsStore = Boolean(host.db.objectStoreNames?.contains?.('blobs'));

	const commitRemoteBatchToIdb = async (
		idbWrites: RemoteIdbWriteRecord[],
		skippedByNewerLocalEdit: Set<RemoteIdbWriteRecord>,
	) => {
		if (idbWrites.length === 0) return;
		const txStores = hasBlobsStore ? ['tiddlers', 'blobs'] : ['tiddlers'];
		const chunkSize = 50;
		for (let i = 0; i < idbWrites.length; i += chunkSize) {
			const slice = idbWrites.slice(i, i + chunkSize);
			const deltas: Array<{ prev: Record<string, unknown> | null; next: Record<string, unknown> }> = [];
			await new Promise<void>((resolve, reject) => {
				const txn = host.db!.transaction(txStores, 'readwrite');
				const store = txn.objectStore('tiddlers');
				const blobStore = hasBlobsStore ? txn.objectStore('blobs') : null;
				for (const tid of slice) {
					const isAutoMerged = Boolean(tid._isAutoMerged);
					const serverCanonicalMtime = isAutoMerged ? tid.baseMtime : tid.mtime;
					const getReq = store.get(tid.thash);
					getReq.onsuccess = () => {
						const current = getReq.result as Record<string, unknown> | undefined;
						const prevClone = current ? { ...current } : null;
						const snapshotEntry = localChangesByHash.get(tid._b64hash);
						if (current && current.mtime instanceof Date && snapshotEntry) {
							const snapMs = snapshotEntry.mtime instanceof Date
								? snapshotEntry.mtime.getTime()
								: new Date((snapshotEntry.mtime as string | number) || 0).getTime();
							if (current.mtime.getTime() > snapMs) {
								current.syncedSeq = tid.syncedSeq || (current.syncedSeq as number) || 0;
								current.baseMtime = serverCanonicalMtime;
								current.dirty = 1;
								if (tid._baseEnc) {
									current.baseEnc = tid._baseEnc;
								} else if (!isAutoMerged && !tid.deleted && tid.iv && tid.ct) {
									current.baseEnc = {
										iv: tid.iv,
										ct: tid.ct,
										...(tid.sbiv && tid.sbct ? { sbiv: tid.sbiv, sbct: tid.sbct } : {}),
									};
								} else {
									delete current.baseEnc;
								}
								if (current.mtime.getTime() <= serverCanonicalMtime.getTime()) {
									current.mtime = new Date(serverCanonicalMtime.getTime() + 1);
								}
								store.put(current);
								deltas.push({ prev: prevClone, next: { ...current } });
								skippedByNewerLocalEdit.add(tid);
								return;
							}
						}
						const hasBlob = Boolean(tid.hasBlob || (tid.sbiv && tid.sbct));
						const blobSize = tid.sbct ? tid.sbct.byteLength : (tid.blobSize || 0);
						const recordToStore: Record<string, unknown> = {
							thash: tid.thash,
							...(tid.iv ? { iv: tid.iv } : {}),
							...(tid.ct ? { ct: tid.ct } : {}),
							...(hasBlob ? { hasBlob: true, blobSize } : { hasBlob: false, blobSize: 0 }),
							mtime: tid.mtime,
							deleted: tid.deleted ? 1 : 0,
							dirty: isAutoMerged ? 1 : 0,
							syncedSeq: tid.syncedSeq || 0,
							baseMtime: serverCanonicalMtime,
							...(isAutoMerged && tid._baseEnc ? { baseEnc: tid._baseEnc } : {}),
							...(!hasBlobsStore && tid.sbiv && tid.sbct ? { sbiv: tid.sbiv, sbct: tid.sbct } : {}),
						};
						store.put(recordToStore);
						if (blobStore) {
							if (tid.sbiv && tid.sbct) {
								blobStore.put({ thash: tid.thash, sbiv: tid.sbiv, sbct: tid.sbct, size: tid.sbct.byteLength });
							} else if (!hasBlob) {
								blobStore.delete(tid.thash);
							}
						}
						deltas.push({ prev: prevClone, next: recordToStore });
					};
				}
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
			if (host.store && host.store.countersHydrated) {
				for (const { prev, next } of deltas) {
					const pDirty = prev?.dirty === 1 ? 1 : 0;
					const nDirty = next?.dirty === 1 ? 1 : 0;
					host.store.dirtyCount = Math.max(0, host.store.dirtyCount + (nDirty - pDirty));
					const pOversized = prev?.dirty === 1 && prev?.oversizedError === true ? 1 : 0;
					const nOversized = next?.dirty === 1 && next?.oversizedError === true ? 1 : 0;
					host.store.oversizedCount = Math.max(0, host.store.oversizedCount + (nOversized - pOversized));
					const pTrash = Boolean(prev && prev.deleted === 1 && prev.iv && prev.ct);
					const nTrash = Boolean(next && next.deleted === 1 && next.iv && next.ct);
					const pB = pTrash
						? (((prev!.ct as { byteLength?: number }).byteLength || 0) +
							(prev!.hasBlob ? (typeof prev!.blobSize === 'number' ? prev!.blobSize : 0) : 0))
						: 0;
					const nB = nTrash
						? (((next.ct as { byteLength?: number }).byteLength || 0) +
							(next.hasBlob ? (typeof next.blobSize === 'number' ? next.blobSize : 0) : 0))
						: 0;
					host.store.trashCount = Math.max(0, host.store.trashCount + ((nTrash ? 1 : 0) - (pTrash ? 1 : 0)));
					host.store.trashBytes = Math.max(0, host.store.trashBytes + (nB - pB));
				}
			}
			if (i + chunkSize < idbWrites.length) {
				await new Promise((r) => setTimeout(r, 0));
			}
		}
	};

	const applyWireChanges = async (wireRows: WireTiddlerRow[], conflictSet: Set<string>) => {
		if (!wireRows || wireRows.length === 0) return;
		const toDecrypt: RemoteIdbWriteRecord[] = [];
		const idbWrites: RemoteIdbWriteRecord[] = [];

		for (const row of wireRows) {
			const { thash, iv, ct, sbiv, sbct, hasBlob, blobSize, mtime, deleted, serverSeq } = row;
			const dhash = b64dec(thash);
			if (!dhash || (host.storyListHash && arrayEq(dhash, host.storyListHash))) continue;
			const serverMtime = new Date(mtime);
			const remotetid: RemoteIdbWriteRecord = {
				thash: dhash,
				_b64hash: thash,
				ct: ct ? b64dec(ct).buffer : undefined,
				iv: iv ? b64dec(iv).buffer : undefined,
				sbct: sbct ? b64dec(sbct).buffer : undefined,
				sbiv: sbiv ? b64dec(sbiv).buffer : undefined,
				hasBlob: Boolean(hasBlob || (sbiv && sbct)),
				blobSize: typeof blobSize === 'number' ? blobSize : (sbct ? b64dec(sbct).byteLength : 0),
				mtime: serverMtime,
				baseMtime: serverMtime,
				deleted: Boolean(deleted),
				syncedSeq: typeof serverSeq === 'number' ? serverSeq : 0,
			};

			const ourtid = localChangesByHash.get(thash);
			const isServerConflict = conflictSet.has(thash);
			if (isServerConflict) handledConflictHashes.add(thash);

			if (ourtid || isServerConflict) {
				const ourMtime = ourtid
					? (ourtid.mtime instanceof Date ? ourtid.mtime : new Date(ourtid.mtime as string | number))
					: new Date(0);
				if (ourtid && ourtid.deleted && remotetid.deleted) {
					idbWrites.push(remotetid);
					titleHashesToDelete.add(thash);
				} else if (ourtid) {
					const baseDecrypted = await host.decryptBaseAncestor(ourtid);
					const localDecrypted = ourtid.deleted ? null : await host.decryptRawTiddler(ourtid);
					const remoteDecrypted = remotetid.deleted
						? null
						: await host.decryptRawTiddler(remotetid as unknown as Record<string, unknown>);

					if (localDecrypted && remoteDecrypted && host.tiddlersAreEqual(localDecrypted, remoteDecrypted)) {
						host.revokeTempBlob(baseDecrypted);
						host.revokeTempBlob(localDecrypted);
						host.revokeTempBlob(remoteDecrypted);
						idbWrites.push(remotetid);
						toDecrypt.push(remotetid);
					} else {
						const engine = host.getMergeEngine();
						const mergeResult = engine
							? (engine.mergeTiddler(baseDecrypted, localDecrypted, remoteDecrypted) as {
								status?: string;
								mergedFields?: Record<string, unknown> | null;
								kind?: string;
								deleteSide?: string | null;
								conflictingFields?: string[];
								autoMergedFields?: string[];
							})
							: null;

						if (mergeResult && mergeResult.status === 'clean') {
							if (mergeResult.mergedFields === null) {
								host.revokeTempBlob(baseDecrypted);
								host.revokeTempBlob(localDecrypted);
								host.revokeTempBlob(remoteDecrypted);
								idbWrites.push(remotetid);
								titleHashesToDelete.add(thash);
							} else if (mergeResult.mergedFields) {
								const mergedTitle = String(
									mergeResult.mergedFields.title || localDecrypted?.title || remoteDecrypted?.title || 'Untitled',
								);
								const encMerged = await host.encryptTiddlerFields(mergeResult.mergedFields, dhash.buffer);
								const mergedMtime = new Date(
									Math.max(Date.now(), serverMtime.getTime() + 1, ourMtime.getTime() + 1),
								);
								const mergedRecord: RemoteIdbWriteRecord = {
									thash: dhash,
									_b64hash: thash,
									iv: encMerged.iv,
									ct: encMerged.ct,
									sbiv: encMerged.sbiv,
									sbct: encMerged.sbct,
									hasBlob: Boolean(encMerged.sbiv && encMerged.sbct),
									blobSize: encMerged.sbct ? encMerged.sbct.byteLength : 0,
									mtime: mergedMtime,
									baseMtime: serverMtime,
									syncedSeq: remotetid.syncedSeq,
									deleted: false,
									_isAutoMerged: true,
									_baseEnc: (!remotetid.deleted && remotetid.iv && remotetid.ct)
										? {
											iv: remotetid.iv,
											ct: remotetid.ct,
											...(remotetid.sbiv && remotetid.sbct ? { sbiv: remotetid.sbiv, sbct: remotetid.sbct } : {}),
										}
										: undefined,
								};
								host.revokeTempBlob(baseDecrypted);
								host.revokeTempBlob(localDecrypted);
								host.revokeTempBlob(remoteDecrypted);
								idbWrites.push(mergedRecord);
								toDecrypt.push(mergedRecord);
								host.recordAutoMerge(mergedTitle);
								autoMergedHashes.add(thash);
								autoMergedInPass = true;
							}
						} else {
							const isDeleteConflict = mergeResult?.kind === 'delete-conflict' ||
								(localDecrypted === null) !== (remoteDecrypted === null);
							const deleteSide = mergeResult?.deleteSide ||
								(isDeleteConflict ? (localDecrypted === null ? 'local' : 'remote') : null);
							const conflictKind = mergeResult?.kind && mergeResult.kind !== 'merged'
								? mergeResult.kind
								: (isDeleteConflict ? 'delete-conflict' : 'field-conflict');
							const conflictMeta: ExtendedConflictMeta = {
								kind: conflictKind,
								deleteSide,
								conflictingFields: mergeResult?.conflictingFields || (isDeleteConflict ? ['*'] : []),
								autoMergedFields: mergeResult?.autoMergedFields || [],
								canonicalSeq: remotetid.syncedSeq || null,
								base: baseDecrypted || null,
								local: localDecrypted || null,
								remote: remoteDecrypted || null,
							};
							const originalTitle = String(
								localDecrypted?.title || remoteDecrypted?.title || baseDecrypted?.title || 'Untitled',
							);

							if (isDeleteConflict) {
								if (localDecrypted && !remoteDecrypted) {
									const conflictTid = host.createConflictTiddler(
										localDecrypted,
										originalTitle,
										'local',
										ourMtime,
										conflictMeta,
									);
									if (
										typeof conflictTid.fields._canonical_uri === 'string' &&
										conflictTid.fields._canonical_uri.startsWith('blob:')
									) {
										host.bindBlobTitle(String(conflictTid.fields.title), conflictTid.fields._canonical_uri);
									}
									conflictTiddlersToAdd.push(conflictTid);
									conflictedTitlesInPass.add(originalTitle);
									host.revokeTempBlob(baseDecrypted);
									if (isServerConflict || remotetid.mtime.getTime() > ourMtime.getTime()) {
										idbWrites.push(remotetid);
										titleHashesToDelete.add(thash);
									}
								} else if (!localDecrypted && remoteDecrypted) {
									const conflictTid = host.createConflictTiddler(
										remoteDecrypted,
										originalTitle,
										'remote',
										remotetid.mtime,
										conflictMeta,
									);
									if (
										typeof conflictTid.fields._canonical_uri === 'string' &&
										conflictTid.fields._canonical_uri.startsWith('blob:')
									) {
										host.bindBlobTitle(String(conflictTid.fields.title), conflictTid.fields._canonical_uri);
									}
									conflictTiddlersToAdd.push(conflictTid);
									conflictedTitlesInPass.add(originalTitle);
									host.revokeTempBlob(baseDecrypted);
									if (isServerConflict || remotetid.mtime.getTime() > ourMtime.getTime()) {
										idbWrites.push(remotetid);
										toDecrypt.push(remotetid);
									}
								} else {
									host.revokeTempBlob(baseDecrypted);
									idbWrites.push(remotetid);
									if (remotetid.deleted) titleHashesToDelete.add(thash);
									else toDecrypt.push(remotetid);
								}
							} else if (isServerConflict || remotetid.mtime.getTime() >= ourMtime.getTime()) {
								if (localDecrypted) {
									const conflictTid = host.createConflictTiddler(
										localDecrypted,
										originalTitle,
										'local',
										ourMtime,
										conflictMeta,
									);
									if (
										typeof conflictTid.fields._canonical_uri === 'string' &&
										conflictTid.fields._canonical_uri.startsWith('blob:')
									) {
										host.bindBlobTitle(String(conflictTid.fields.title), conflictTid.fields._canonical_uri);
									}
									conflictTiddlersToAdd.push(conflictTid);
									conflictedTitlesInPass.add(originalTitle);
								}
								host.revokeTempBlob(baseDecrypted);
								host.revokeTempBlob(remoteDecrypted);
								idbWrites.push(remotetid);
								toDecrypt.push(remotetid);
							} else {
								if (remoteDecrypted) {
									const conflictTid = host.createConflictTiddler(
										remoteDecrypted,
										originalTitle,
										'remote',
										remotetid.mtime,
										conflictMeta,
									);
									if (
										typeof conflictTid.fields._canonical_uri === 'string' &&
										conflictTid.fields._canonical_uri.startsWith('blob:')
									) {
										host.bindBlobTitle(String(conflictTid.fields.title), conflictTid.fields._canonical_uri);
									}
									conflictTiddlersToAdd.push(conflictTid);
									conflictedTitlesInPass.add(originalTitle);
								}
								host.revokeTempBlob(baseDecrypted);
								host.revokeTempBlob(localDecrypted);
							}
						}
					}
				} else {
					idbWrites.push(remotetid);
					if (remotetid.deleted) titleHashesToDelete.add(thash);
					else toDecrypt.push(remotetid);
				}
			} else {
				idbWrites.push(remotetid);
				if (remotetid.deleted) titleHashesToDelete.add(thash);
				else toDecrypt.push(remotetid);
			}
		}

		const skippedByNewerLocalEdit = new Set<RemoteIdbWriteRecord>();
		await commitRemoteBatchToIdb(idbWrites, skippedByNewerLocalEdit);

		const eligibleToDecrypt = toDecrypt.filter((x) => !skippedByNewerLocalEdit.has(x));
		const decryptedResults = await processInChunks(
			eligibleToDecrypt,
			async (x) => {
				if (!x.iv || !x.ct) return null;
				const tid = await host.parseEncryptedTiddler({ thash: x.thash, iv: x.iv, ct: x.ct });
				const title = typeof tid?.title === 'string' ? tid.title : '';
				if (!title || isDraftTiddler(tid)) return null;
				const b64thash = x._b64hash || (await b64enc(x.thash));
				host.registerTitleHash(title, x.thash.buffer, b64thash);
				if (title === '$:/StoryList') return null;
				let resolvedTid: Record<string, unknown> = tid;
				if (x.hasBlob || (x.sbiv && x.sbct)) {
					host.blobCache.delete(b64thash);
					const lazyProbe = x.sbct ? x : { ...x, sbct: { byteLength: x.blobSize || 0 } };
					if (!x.sbiv || !x.sbct || host.shouldLazyLoadRecord(tid, lazyProbe as unknown as Partial<TiddlerIdbRecord>)) {
						const estBytes = x.blobSize ||
							host.estimateRecordBodyBytes(tid, lazyProbe as unknown as Partial<TiddlerIdbRecord>);
						host.binaryByteSizes.set(title, estBytes);
						const isSkinnyImage = typeof tid.type === 'string' && tid.type.toLowerCase().startsWith('image/');
						resolvedTid = {
							...tid,
							_is_skinny: '',
							_blob_size: String(estBytes),
							...(isSkinnyImage && !tid._canonical_uri ? { _canonical_uri: SKINNY_IMAGE_PLACEHOLDER_URI } : {}),
						};
					} else {
						resolvedTid =
							(await host.decryptRawTiddler(x as unknown as Record<string, unknown>, { registerForTitle: true })) ||
							tid;
					}
				}
				return { x, title, resolvedTid };
			},
			{ chunkSize: 32, concurrency: 8, yieldToEventLoop: true },
		);

		for (const entry of decryptedResults) {
			if (!entry) continue;
			const { x, title, resolvedTid } = entry;
			const remoteTier = classifyPluginTiddler(resolvedTid);
			if (remoteTier === 'tier2-boot') {
				if (!x.hasBlob || (x.sbiv && x.sbct)) {
					await host.mirrorBootPluginRecord(x as unknown as Record<string, unknown>, title, { skipSnapshot: true });
				}
				remoteTier2Changed = true;
				continue;
			}
			if (title === '$:/config/TiddlyPWA/RemovedBundledPlugins') {
				const prevWikiTid = host.wiki.getTiddler(title);
				const wasConflictTid = Boolean(
					prevWikiTid &&
						$tw.utils.parseStringArray(prevWikiTid.fields.tags || '').includes('$:/tags/TiddlyPWA/Conflict'),
				);
				const isConflictTid = $tw.utils.parseStringArray(resolvedTid.tags || '').includes('$:/tags/TiddlyPWA/Conflict');
				if (wasConflictTid || isConflictTid) {
					syncedConflictTiddlersChanged = true;
					if (isConflictTid && !wasConflictTid) {
						syncedConflictTiddlersAdded = true;
					}
				}
				$tw.syncer?.storeTiddler?.(resolvedTid);
				await host.syncRemovedBaseToPluginsDb();
				remoteTier2Changed = true;
				continue;
			}
			const draftTitle = host.wiki.findDraft?.(title) || `Draft of '${title}'`;
			if (host.wiki.tiddlerExists(draftTitle) && !conflictedTitlesInPass.has(title)) {
				host.checkDraftCollision(title, resolvedTid, x.mtime);
			}
			if (
				!isSkinnyFields(resolvedTid) && typeof resolvedTid._canonical_uri === 'string' &&
				resolvedTid._canonical_uri.startsWith('blob:')
			) {
				host.bindBlobTitle(title, resolvedTid._canonical_uri);
			} else if (!isSkinnyFields(resolvedTid)) {
				host.releaseBlobForTitle(title);
			} else {
				host.releaseBlobForTitle(title);
				if ($tw.syncer?.titlesHaveBeenLazyLoaded) {
					delete $tw.syncer.titlesHaveBeenLazyLoaded[title];
				}
			}
			const prevWikiTid = host.wiki.getTiddler(title);
			const wasConflictTid = Boolean(
				prevWikiTid && $tw.utils.parseStringArray(prevWikiTid.fields.tags || '').includes('$:/tags/TiddlyPWA/Conflict'),
			);
			const isConflictTid = $tw.utils.parseStringArray(resolvedTid.tags || '').includes('$:/tags/TiddlyPWA/Conflict');
			if (wasConflictTid || isConflictTid) {
				syncedConflictTiddlersChanged = true;
				if (isConflictTid && !wasConflictTid) {
					syncedConflictTiddlersAdded = true;
				}
			}
			$tw.syncer?.storeTiddler?.(resolvedTid);
			if (remoteTier === 'tier1-live') {
				remoteTier1Titles.push(title);
			}
			syncedModifiedTitles.push(title);
		}
	};

	let pushResult: RunPushResult = {
		committedByHash: new Map(),
		conflictsByHash: new Map(),
		quarantinedHashes: [],
		headSeq: initialLastSeq,
		batchCount: 0,
	};
	let pullResult: Awaited<ReturnType<typeof runPagedSyncPull>>;

	try {
		if (pushPayloads.length > 0) {
			const serverSyncKey = getServerSyncKey(server);
			const learnedMaxBytes = host._learnedPushMaxDecodedBytes?.get(serverSyncKey);
			if (pushPayloads.length > 1) {
				setSyncProgress(host, `Uploading 0 / ${pushPayloads.length.toLocaleString()}...`);
			}
			pushResult = await runChunkedSyncPush({
				rpc,
				token,
				authcode,
				saltB64,
				browserToken: host.browserToken,
				changes: pushPayloads,
				ackPatches: ackPatchesPayload,
				keepalive: wantKeepalive,
				...(typeof learnedMaxBytes === 'number' && learnedMaxBytes > 0
					? { maxDecodedBytesPerBatch: learnedMaxBytes }
					: {}),
				materializeBatch: async (batch) => {
					const materialized: PushChangePayload[] = [];
					for (const item of batch) {
						const tid = localChangesByHash.get(item.thash);
						if (!tid) {
							materialized.push(item);
							continue;
						}
						const thash = tid.thash as ArrayBuffer | Uint8Array;
						const iv = tid.iv as ArrayBuffer | Uint8Array | undefined;
						const ct = tid.ct as ArrayBuffer | Uint8Array | undefined;
						let sbiv = tid.sbiv as ArrayBuffer | Uint8Array | undefined;
						let sbct = tid.sbct as ArrayBuffer | Uint8Array | undefined;
						if ((!sbiv || !sbct) && tid.hasBlob) {
							const blobRec = await host.getBlobRecord(thash);
							if (blobRec) {
								sbiv = blobRec.sbiv;
								sbct = blobRec.sbct;
							}
						}
						const decodedBytes = (thash.byteLength || 0) +
							(iv?.byteLength || 0) +
							(ct?.byteLength || 0) +
							(sbiv?.byteLength || 0) +
							(sbct?.byteLength || 0);
						materialized.push({
							...item,
							iv: iv ? await b64enc(iv) : null,
							ct: ct ? await b64enc(ct) : null,
							sbiv: sbiv ? await b64enc(sbiv) : null,
							sbct: sbct ? await b64enc(sbct) : null,
							_decodedBytes: decodedBytes,
						});
					}
					return materialized;
				},
				onProgress: ({ uploaded, total }) => {
					if (total > 1) {
						setSyncProgress(host, `Uploading ${uploaded.toLocaleString()} / ${total.toLocaleString()}...`);
					}
				},
				onMaxDecodedBytesAdjusted: (nextMaxBytes) => {
					if (!host._learnedPushMaxDecodedBytes) {
						host._learnedPushMaxDecodedBytes = new Map();
					}
					host._learnedPushMaxDecodedBytes.set(serverSyncKey, nextMaxBytes);
				},
				onItemOversized: async (item) => {
					const snap = localChangesByHash.get(item.thash);
					const rawThash = snap?.thash ? toBufferSource(snap.thash as ArrayBuffer | Uint8Array) : b64dec(item.thash);
					if (!rawThash || !host.db) return;
					const snapMs = snap?.mtime instanceof Date
						? snap.mtime.getTime()
						: (snap?.mtime ? new Date(snap.mtime as string | number).getTime() : 0);
					let newlyQuarantined = false;
					await new Promise<void>((resolve, reject) => {
						const txn = host.db!.transaction('tiddlers', 'readwrite');
						const store = txn.objectStore('tiddlers');
						const getReq = store.get(rawThash);
						getReq.onsuccess = () => {
							const current = getReq.result as Record<string, unknown> | undefined;
							if (!current) return;
							const curMs = current.mtime instanceof Date
								? current.mtime.getTime()
								: new Date((current.mtime as string | number) || 0).getTime();
							// Only quarantine if not concurrently edited during fetch.
							if (!snapMs || curMs === snapMs) {
								if (current.dirty === 1 && current.oversizedError !== true) {
									newlyQuarantined = true;
								}
								current.oversizedError = true;
								store.put(current);
							}
						};
						txn.oncomplete = () => resolve();
						txn.onerror = () => reject(txn.error);
					});
					if (newlyQuarantined && host.store && host.store.countersHydrated) {
						host.store.oversizedCount += 1;
					}
					const knownTitle = host.hashB64ToTitle.get(item.thash) || item.thash;
					host.logger.alert(
						`Skipped oversized tiddler "${knownTitle}" (413 ETOOLARGE). Edit to reduce size or delete to resume syncing it.`,
					);
				},
				onBatchCommitted: async (res) => {
					const committedItems = (res.committed || [])
						.map((c) => {
							const snap = localChangesByHash.get(c.thash);
							return snap
								? {
									thash: toBufferSource(snap.thash as ArrayBuffer | Uint8Array),
									b64hash: c.thash,
									mtime: new Date(c.mtime),
									serverSeq: c.serverSeq,
								}
								: null;
						})
						.filter((x): x is NonNullable<typeof x> => x !== null);
					if (committedItems.length === 0) return;
					if (host.store && host.store.db === host.db) {
						await host.store.reconcileCommittedBatch(
							committedItems,
							localChangesByHash as unknown as Map<string, TiddlerIdbRecord>,
						);
					} else {
						await host.writeIdbInChunks(committedItems, (store, item) => {
							const getReq = store.get(item.thash);
							getReq.onsuccess = () => {
								const current = getReq.result as Record<string, unknown> | undefined;
								const snap = localChangesByHash.get(item.b64hash);
								if (!current || !snap) return;
								const oldMs = snap.mtime instanceof Date
									? snap.mtime.getTime()
									: new Date((snap.mtime as string | number) || 0).getTime();
								const curMs = current.mtime instanceof Date ? current.mtime.getTime() : 0;
								const unchangedDuringFetch = curMs === oldMs;
								current.syncedSeq = item.serverSeq;
								current.baseMtime = item.mtime;
								if (unchangedDuringFetch) {
									current.dirty = 0;
									delete current.baseEnc;
								} else if (!snap.deleted && snap.iv && snap.ct) {
									current.dirty = 1;
									current.baseEnc = { iv: snap.iv, ct: snap.ct };
								}
								store.put(current);
							};
						});
					}
				},
			});
		}

		if (pushResult.quarantinedHashes.length > 0) {
			await refreshOversizedStatus(host);
		}

		const conflictSet = new Set(pushResult.conflictsByHash.keys());
		const lazyBlobDownloadsRaw = host.wiki.getTiddlerText('$:/config/TiddlyPWA/LazyBlobDownloads', 'no');
		const lazyBlobDownloads = typeof lazyBlobDownloadsRaw === 'string' &&
			lazyBlobDownloadsRaw.trim().toLowerCase() === 'yes';

		pullResult = await runPagedSyncPull({
			rpc,
			token,
			authcode,
			saltB64,
			sinceSeq: initialLastSeq,
			includeBlobs: !lazyBlobDownloads,
			ackPatches: pushPayloads.length === 0 ? ackPatchesPayload : undefined,
			onPage: async (page) => {
				const incomingRows = (page.changes || []).filter((row) => {
					const c = pushResult.committedByHash.get(row.thash);
					if (c && row.serverSeq === c.serverSeq) return false;
					return true;
				});
				await applyWireChanges(incomingRows, conflictSet);
				const pageSeq = typeof page.nextSeq === 'number' ? page.nextSeq : initialLastSeq;
				if (pageSeq > (server.lastSeq || 0)) {
					server.lastSeq = pageSeq;
					await host.putPrimarySyncServer({ ...server, lastSeq: pageSeq });
				}
			},
			onResetSnapshotDrained: async (liveThashes, snapshotSeq) => {
				const resetTombstones: Array<{ localTid: Record<string, unknown>; b64hash: string }> = [];
				const it = adbiter<Record<string, unknown>>(
					host.db!.transaction('tiddlers').objectStore('tiddlers').openCursor(),
				);
				for await (const localTid of it) {
					if (
						localTid.deleted ||
						localTid.dirty === 1 ||
						(host.storyListHash && arrayEq(localTid.thash as ArrayBuffer | Uint8Array, host.storyListHash))
					) {
						continue;
					}
					if (((localTid.syncedSeq as number) || 0) > snapshotSeq) continue;
					const b64hash = await b64enc(localTid.thash as ArrayBuffer | Uint8Array);
					if (liveThashes.has(b64hash) || localChangesByHash.has(b64hash)) continue;
					resetTombstones.push({ localTid, b64hash });
				}
				if (resetTombstones.length > 0) {
					await host.writeIdbInChunks(resetTombstones, (store, { localTid, b64hash }) => {
						const nowDate = new Date(
							Math.max(Date.now(), (localTid.mtime instanceof Date ? localTid.mtime.getTime() : 0) + 1),
						);
						store.put({
							thash: localTid.thash,
							iv: undefined,
							ct: undefined,
							hasBlob: false,
							blobSize: 0,
							mtime: nowDate,
							deleted: 1,
							dirty: 0,
							syncedSeq: snapshotSeq,
							baseMtime: nowDate,
						});
						titleHashesToDelete.add(b64hash);
					});
					if (hasBlobsStore) {
						const tx = host.db!.transaction('blobs', 'readwrite');
						const bStore = tx.objectStore('blobs');
						for (const { localTid } of resetTombstones) {
							bStore.delete(toBufferSource(localTid.thash as ArrayBuffer | Uint8Array));
						}
						await new Promise<void>((resolve, reject) => {
							tx.oncomplete = () => resolve();
							tx.onerror = () => reject(tx.error);
						});
					}
				}
			},
		});

		const unhandledConflicts: WireTiddlerRow[] = [];
		for (const [thash, serverRow] of pushResult.conflictsByHash) {
			if (!handledConflictHashes.has(thash) && serverRow) {
				unhandledConflicts.push(serverRow);
			}
		}
		if (unhandledConflicts.length > 0) {
			await applyWireChanges(unhandledConflicts, conflictSet);
		}
	} finally {
		if (acquiredSyncWakeLock && wakeLockMod) {
			host.wakeLock?.releaseWakeLock?.(wakeLockMod.WAKE_LOCK_REASONS.SYNC).catch(() => {});
		}
	}

	if (
		pullResult.keyEnvelope &&
		cryptoEnvelope.validateEnvelopeStructure(pullResult.keyEnvelope).valid &&
		(!host.keyEnvelope ||
			(typeof pullResult.keyEnvelopeVersion === 'number' &&
				pullResult.keyEnvelopeVersion > (host.keyEnvelopeVersion || 0)))
	) {
		const env = pullResult.keyEnvelope as KeyEnvelopeV2;
		host.keyEnvelope = env;
		host.keyEnvelopeVersion = typeof pullResult.keyEnvelopeVersion === 'number' ? pullResult.keyEnvelopeVersion : 0;
		host.salt = b64dec(env.passphraseSlot.salt);
		await host.saveMetadata();
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWASalt', text: await b64enc(host.salt) });
		host.reflectCryptoStatus();
		await host.reflectPrfSlots();
	} else if (
		!pullResult.keyEnvelope &&
		(typeof pullResult.keyEnvelopeVersion !== 'number' || pullResult.keyEnvelopeVersion === 0) &&
		host.keyEnvelope &&
		host.basebits &&
		host.mackey
	) {
		// Server key envelope was cleared (e.g. after admin op=reauth + ticket re-enrollment):
		// re-upload the local v2 envelope with expectedVersion=0 so fresh devices can unlock as v2.
		host.keyEnvelopeVersion = 0;
		try {
			await host.ensureInitialKeyEnvelopeUploaded(server);
		} catch (_e) {
			// Best-effort; next sync retries if transient.
		}
	}

	if (autoMergedInPass) {
		if (host.isSyncing) {
			host.wantResync = true;
		} else {
			host.backgroundSync();
		}
	}

	for (const conflictTid of conflictTiddlersToAdd) {
		host.wiki.addTiddler(conflictTid);
	}
	if (conflictTiddlersToAdd.length > 0) {
		host.logger.log(`Sync conflict detected: ${conflictTiddlersToAdd.length} conflict copies preserved.`);
	}

	if (titleHashesToDelete.size > 0) {
		const unresolved = new Set<string>();
		const handleDeletedTitle = async (title: string, b64Hash: string) => {
			const existingTid = host.wiki.getTiddler(title);
			if (
				existingTid &&
				$tw.utils.parseStringArray(existingTid.fields.tags || '').includes('$:/tags/TiddlyPWA/Conflict')
			) {
				syncedConflictTiddlersChanged = true;
			}
			if (existingTid && classifyPluginTiddler(existingTid.fields) === 'tier2-boot') {
				const rawHash = b64dec(b64Hash);
				if (rawHash) {
					await host.removeBootPluginRecordByThash(rawHash);
				}
				remoteTier2Changed = true;
				return;
			}
			if (host.isBundledRuntimeTiddler(title, existingTid)) return;
			host.deletedQueue.add(title);
			syncedDeletedTitles.push(title);
		};
		for (const h of titleHashesToDelete) {
			const cachedTitle = host.hashB64ToTitle.get(h);
			if (cachedTitle) {
				await handleDeletedTitle(cachedTitle, h);
			} else {
				unresolved.add(h);
			}
		}
		if (unresolved.size > 0) {
			for (const title of $tw.wiki.allTitles()) {
				const thashBuf = await host.titlehash(title);
				const h = await b64enc(thashBuf);
				if (unresolved.has(h)) {
					host.registerTitleHash(title, thashBuf, h);
					await handleDeletedTitle(title, h);
				}
			}
		}
	}

	if (conflictTiddlersToAdd.length > 0 || syncedConflictTiddlersChanged) {
		host.updateConflictCount(true);
		if (conflictTiddlersToAdd.length > 0 || syncedConflictTiddlersAdded) {
			host.wiki.deleteTiddler('$:/temp/HideConflictBanner');
		}
	}

	if (remoteTier1Titles.length > 0) {
		try {
			host.wiki.readPluginInfo?.(remoteTier1Titles);
			host.wiki.registerPluginTiddlers?.('plugin', remoteTier1Titles);
			host.wiki.unpackPluginTiddlers?.();
		} catch (e) {
			console.warn('Failed to hot-apply synced Tier 1 plugins:', e);
		}
	}
	if (remoteTier2Changed) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPluginUpdatePending', text: 'yes' });
		host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
		host.broadcastTabEvent({ type: 'plugins-updated' });
		await host.reflectPluginStatus();
	}
	if (syncedModifiedTitles.length > 0 || syncedDeletedTitles.length > 0) {
		host.broadcastTabEvent({
			type: 'tiddlers-updated',
			titles: syncedModifiedTitles,
			deletedTitles: syncedDeletedTitles,
		});
	}
	if (pullResult.appEtag && navigator.serviceWorker?.controller) {
		const stripWeak = (x: string | null | undefined) => x && (x.startsWith('W/') ? x.slice(2) : x);
		const cache = await caches.open(host.getScopedCacheName());
		for (const req of await cache.keys()) {
			if (!isCurrentUrl(req.url)) continue;
			const resp = await cache.match(req);
			const cachedEtag = stripWeak(resp?.headers?.get('etag'));
			if (!cachedEtag || cachedEtag === stripWeak(pullResult.appEtag)) continue;
			navigator.serviceWorker.controller.postMessage({
				protocolVersion: SW_PROTOCOL_VERSION,
				op: 'update',
				url: req.url,
			});
		}
	}
	if (pullResult.pendingPatches && pullResult.pendingPatches.length > 0) {
		await host.applyPendingWatcherPatches(pullResult.pendingPatches as unknown as Record<string, unknown>[]);
	}

	const finalSeq = Math.max(initialLastSeq, pullResult.finalSeq || 0, pushResult.headSeq || 0);
	const syncedAt = new Date();
	host.logger.log('sync v2 done', url, 'seq:', finalSeq);
	return { lastSeq: finalSeq, lastSync: syncedAt };
}

export async function syncManyUnlocked(
	host: PwaStorageHost,
	wakeLockMod: WakeLockModLike | null,
	all: boolean,
	options: { keepalive?: boolean } = {},
): Promise<void> {
	const $tw = getTw();
	let hadSuccess = false;
	let lastError = '';
	try {
		const server = await host.getPrimarySyncServer();
		if (server) {
			try {
				const wasFirstSync = !server.lastSync || new Date(server.lastSync).getTime() === 0;
				const nextCursor = await syncOneUnlocked(host, wakeLockMod, server, all, options);
				server.lastSeq = nextCursor.lastSeq;
				server.lastSync = nextCursor.lastSync;
				await host.putPrimarySyncServer(server);
				if (wasFirstSync && host.sseClient && !host.monitorUsingHalftoken && host.isRealtimeLeader) {
					host.sseClient.disconnect();
					host.sseClient = null;
					void host._startRealtimeMonitor().catch(() => {});
				}
				hadSuccess = true;
			} catch (e) {
				const err = e as { name?: string; message?: string; code?: string } | null;
				if (err?.name === 'AbortError') {
					lastError = 'Sync cancelled or timed out';
				} else if (err?.name === 'TimeoutError' || err?.code === 'ETIMEOUT') {
					lastError = 'Sync timed out waiting for the server';
					host.logger.alert(`Sync with server "${server.url}" timed out. Retry to continue uploading remaining items.`);
				} else if (err?.name === 'FetchError') {
					lastError = `Could not reach sync server "${server.url}"`;
					if (!host.hadFetchError) {
						host.logger.alert(
							`Could not sync with server "${server.url}"! You might be offline (or the server is).`,
						);
						console.error(`FetchError: ${err.message || 'fetch failed'}`, e);
						host.hadFetchError = true;
					}
				} else if (
					err?.code === 'EPAIRINGREQUIRED' ||
					err?.code === 'EDEVICEUNREGISTERED' ||
					err?.code === 'EDEVICEREVOKED' ||
					err?.code === 'EUPGRADEREQUIRED'
				) {
					lastError = err?.message || String(e);
				} else {
					lastError = err?.message || String(e);
					host.logger.alert(`Could not sync with server "${server.url}"!`, e);
					console.error(e);
				}
			}
		}
		if (!lastError && hadSuccess) {
			host.hadFetchError = false;
		}
		const prevConflictCountText = host.wiki.getTiddlerText('$:/status/TiddlyPWAConflictsCount', '0');
		$tw.syncer?.syncFromServer?.();
		const nextConflictCount = host.wiki.filterTiddlers('[tag[$:/tags/TiddlyPWA/Conflict]]').length;
		if (String(nextConflictCount) !== prevConflictCountText) {
			host.updateConflictCount(true);
		}
		await reflectSyncServers(host).catch(() => {});
		await host.updateTrashCount(true).catch(() => {});
		host.reflectStorageInfo();
		if (host.afterSyncOnceHook && hadSuccess) {
			host.afterSyncOnceHook();
			delete host.afterSyncOnceHook;
		}
		if (Array.isArray(host.deferredPushClicks) && host.deferredPushClicks.length > 0) {
			await host.firstChange().catch(() => {});
		}
		await host.drainPendingPushClicks(true).catch(() => {});
		host.scheduleNotificationRuleSync();
		host.scheduleWatcherSync();
	} finally {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWASyncing', text: 'no' });
		setSyncProgress(host, '');
		if (typeof document !== 'undefined' && document.body) {
			$tw.utils.removeClass(document.body, 'tiddlypwa-syncing');
		}
		host.isSyncing = false;
		await refreshUnsyncedCount(host, { syncing: false, error: lastError }).catch(() => {});
		if (host.wantResync) {
			host.wantResync = false;
			host.backgroundSync();
		}
	}
}
