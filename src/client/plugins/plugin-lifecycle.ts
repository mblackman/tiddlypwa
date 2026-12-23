/**
 * Stage B Encrypted Boot Plugin Lifecycle, Snapshots, Rollback, Crash Watchdog Coordination,
 * and Service Worker App Activation (`src/client/plugins/plugin-lifecycle.ts`).
 */

import { b64encSync, decodeData, encodeData } from '../shared/encoding.ts';
import {
	classifyPluginTiddler,
	computeRollbackDiff,
	hasRawMarkupWikified,
	type PluginSnapshot,
	pushPluginSnapshot,
} from '../shared/plugin_manager.ts';
import {
	adb,
	arrayEq,
	getTw,
	PROTECTED_APP_PLUGIN_TITLES,
	type PwaStorageHost,
	toBufferSource,
} from '../shared/runtime.ts';
import type { Tw5Tiddler } from '../tw5/tw5-bridge.ts';

const PLUGIN_SNAPSHOT_DEBOUNCE_MS = 500;

export interface BootRecordPayload {
	thash: ArrayBuffer | ArrayBufferView;
	iv: ArrayBuffer | ArrayBufferView;
	ct: ArrayBuffer | ArrayBufferView;
	sbiv?: ArrayBuffer | ArrayBufferView;
	sbct?: ArrayBuffer | ArrayBufferView;
}

export interface LiveBootRecordEntry {
	title: string;
	b64thash: string;
	record: BootRecordPayload;
}

interface PluginSnapshotQueueState {
	timer: ReturnType<typeof setTimeout> | null;
	reasons: string[];
	titles: Set<string>;
	pendingBroadcast: boolean;
	deferCount: number;
	inFlight: Promise<void> | null;
	writeChain: Promise<unknown>;
}

interface BootRecordQueueState {
	chain: Promise<unknown>;
	mutationSeq: number;
	hashMutationSeq: Map<string, number>;
}

const snapshotQueueByHost = new WeakMap<PwaStorageHost, PluginSnapshotQueueState>();
const bootRecordQueueByHost = new WeakMap<PwaStorageHost, BootRecordQueueState>();

function getSnapshotQueueState(host: PwaStorageHost): PluginSnapshotQueueState {
	let state = snapshotQueueByHost.get(host);
	if (!state) {
		state = {
			timer: null,
			reasons: [],
			titles: new Set<string>(),
			pendingBroadcast: false,
			deferCount: 0,
			inFlight: null,
			writeChain: Promise.resolve(),
		};
		snapshotQueueByHost.set(host, state);
	}
	return state;
}

function getBootRecordQueueState(host: PwaStorageHost): BootRecordQueueState {
	let state = bootRecordQueueByHost.get(host);
	if (!state) {
		state = {
			chain: Promise.resolve(),
			mutationSeq: 0,
			hashMutationSeq: new Map<string, number>(),
		};
		bootRecordQueueByHost.set(host, state);
	}
	return state;
}

function markBootRecordMutated(host: PwaStorageHost, thash: ArrayBuffer | ArrayBufferView): void {
	const hash = b64encSync(thash);
	if (!hash) return;
	const state = getBootRecordQueueState(host);
	state.mutationSeq += 1;
	state.hashMutationSeq.set(hash, state.mutationSeq);
}

function enqueueBootRecordOp<T>(host: PwaStorageHost, fn: () => Promise<T>): Promise<T> {
	const state = getBootRecordQueueState(host);
	const result = state.chain.then(fn, fn);
	state.chain = result.catch(() => {});
	return result;
}

function isWikiSaveBusy(host: PwaStorageHost): boolean {
	const tw = getTw();
	const syncer = tw?.syncer;
	if (syncer && ((syncer.numTasksInProgress || 0) > 0 || Boolean(syncer.isDirty?.()))) {
		return true;
	}
	return Boolean(host._pendingIdbWrites && host._pendingIdbWrites.size > 0);
}

function summarizeSnapshotReason(reasons: string[], titles: Set<string>): string {
	if (reasons.length === 0) return 'Plugin change';
	if (reasons.length === 1) return reasons[0];
	const count = titles.size > 0 ? titles.size : reasons.length;
	if (reasons.every((r) => r.startsWith('Saved '))) return `Saved ${count} plugins`;
	if (reasons.every((r) => r.startsWith('Deleted '))) return `Deleted ${count} plugins`;
	if (reasons.every((r) => r.startsWith('Removed '))) return `Removed ${count} plugins`;
	return `Updated ${count} plugins`;
}

function bootRecordMatches(existing: Record<string, unknown> | undefined, live: BootRecordPayload): boolean {
	if (!existing || !existing.iv || !existing.ct) return false;
	if (!arrayEq(existing.iv as ArrayBuffer | ArrayBufferView, live.iv)) return false;
	if (!arrayEq(existing.ct as ArrayBuffer | ArrayBufferView, live.ct)) return false;
	const existingHasBody = Boolean(existing.sbiv && existing.sbct);
	const liveHasBody = Boolean(live.sbiv && live.sbct);
	if (existingHasBody !== liveHasBody) return false;
	if (liveHasBody) {
		if (!arrayEq(existing.sbiv as ArrayBuffer | ArrayBufferView, live.sbiv!)) return false;
		if (!arrayEq(existing.sbct as ArrayBuffer | ArrayBufferView, live.sbct!)) return false;
	}
	return true;
}

interface PrebootGlobals {
	__TIDDLYPWA_PREBOOT_REMOVED_BASE__?: string[];
	__TIDDLYPWA_PENDING_RECOVERY__?: { action: 'rollback' | 'disable-recent'; titles?: string[] };
	__TIDDLYPWA_SAFE_MODE__?: boolean;
}

export function isBundledRuntimeTiddler(
	_host: PwaStorageHost,
	title: string,
	tiddler?: Tw5Tiddler | null,
): boolean {
	return title === '$:/core' ||
		Boolean(tiddler?.fields?.['plugin-type']) ||
		Boolean(tiddler?.fields?.['module-type']) ||
		(typeof title === 'string' && title.startsWith('$:/') && tiddler?.fields?.type === 'application/javascript');
}

export async function openPluginsDb(host: PwaStorageHost): Promise<IDBDatabase | null> {
	if (typeof indexedDB === 'undefined') return null;
	const dbName = `tiddlypwa-plugins:${host.getScopePath()}`;
	const openOnce = () =>
		new Promise<IDBDatabase | null>((resolve) => {
			try {
				const req = indexedDB.open(dbName, 1);
				req.onupgradeneeded = (evt) => {
					const db = (evt.target as IDBOpenDBRequest).result;
					if (!db.objectStoreNames.contains('boot_records')) {
						db.createObjectStore('boot_records', { keyPath: 'thash' });
					}
					if (!db.objectStoreNames.contains('meta')) {
						db.createObjectStore('meta', { keyPath: 'key' });
					}
				};
				req.onsuccess = () => {
					const db = req.result;
					db.onversionchange = () => {
						try {
							db.close();
						} catch (_e) {
							// ignore
						}
					};
					resolve(db);
				};
				req.onerror = () => resolve(null);
				req.onblocked = () => resolve(null);
			} catch (_e) {
				resolve(null);
			}
		});
	let db = await openOnce();
	if (db && (!db.objectStoreNames.contains('boot_records') || !db.objectStoreNames.contains('meta'))) {
		db.close();
		await host.deleteDatabaseSafe(dbName);
		db = await openOnce();
	}
	return db;
}

export function recordBootLastChanged(host: PwaStorageHost, title: string): void {
	try {
		const key = `tiddlypwa:bootState:${host.getScopePath()}`;
		const raw = globalThis.localStorage?.getItem(key);
		const prev = raw
			? (JSON.parse(raw) as { status?: string; crashCount?: number; lastChangedTitles?: string[]; lastError?: string })
			: { status: 'healthy', crashCount: 0, lastChangedTitles: [], lastError: '' };
		const nextTitles = Array.from(new Set([...(prev.lastChangedTitles || []), title])).slice(-10);
		globalThis.localStorage?.setItem(
			key,
			JSON.stringify({
				status: prev.status || 'healthy',
				crashCount: prev.crashCount || 0,
				lastChangedTitles: nextTitles,
				lastError: prev.lastError || '',
			}),
		);
	} catch (_e) {
		// ignore
	}
}

export async function mirrorBootPluginRecord(
	host: PwaStorageHost,
	record: Record<string, unknown>,
	title?: string,
	options: { skipSnapshot?: boolean } = {},
): Promise<void> {
	if (!record || !record.thash || !record.iv || !record.ct) return;
	markBootRecordMutated(host, record.thash as ArrayBuffer | ArrayBufferView);
	await enqueueBootRecordOp(host, async () => {
		const pluginsDb = await openPluginsDb(host);
		if (!pluginsDb) return;
		try {
			await new Promise<void>((resolve, reject) => {
				const txn = pluginsDb.transaction('boot_records', 'readwrite');
				txn.objectStore('boot_records').put({
					thash: record.thash,
					iv: record.iv,
					ct: record.ct,
					...(record.sbiv && record.sbct ? { sbiv: record.sbiv, sbct: record.sbct } : {}),
				});
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			pluginsDb.close();
		}
	});
	if (title) recordBootLastChanged(host, title);
	if (!options.skipSnapshot) {
		await capturePluginSnapshotInternal(host, `Saved ${title || 'plugin'}`, {
			seedBaselineIfEmpty: true,
			excludedBaselineTitles: title ? new Set([title]) : undefined,
		});
	}
}

export function reconcileBootPluginRecords(
	host: PwaStorageHost,
	liveBootRecords: LiveBootRecordEntry[],
): Promise<{ repairedTitles: string[]; prunedCount: number }> {
	const queueState = getBootRecordQueueState(host);
	const snapshotSeq = queueState.mutationSeq;
	return enqueueBootRecordOp(host, async () => {
		const pluginsDb = await openPluginsDb(host);
		if (!pluginsDb) return { repairedTitles: [], prunedCount: 0 };
		try {
			const existingRaw = (await adb(
				pluginsDb.transaction('boot_records', 'readonly').objectStore('boot_records').getAll(),
			)) as Array<Record<string, unknown>>;
			const existingByHash = new Map<string, Record<string, unknown>>();
			if (Array.isArray(existingRaw)) {
				for (const rec of existingRaw) {
					if (!rec || !rec.thash) continue;
					const hash = b64encSync(rec.thash as ArrayBuffer | ArrayBufferView);
					if (hash) existingByHash.set(hash, rec);
				}
			}

			const liveHashSet = new Set<string>();
			const toPut: Array<{ title: string; record: BootRecordPayload }> = [];
			for (const item of liveBootRecords) {
				if (!item || !item.b64thash || !item.record?.thash || !item.record?.iv || !item.record?.ct) continue;
				liveHashSet.add(item.b64thash);
				if ((queueState.hashMutationSeq.get(item.b64thash) ?? 0) > snapshotSeq) {
					continue;
				}
				const existing = existingByHash.get(item.b64thash);
				if (!bootRecordMatches(existing, item.record)) {
					toPut.push({ title: item.title, record: item.record });
				}
			}

			const toDelete: Array<ArrayBuffer | ArrayBufferView> = [];
			for (const [hash, existing] of existingByHash.entries()) {
				if ((queueState.hashMutationSeq.get(hash) ?? 0) > snapshotSeq) {
					continue;
				}
				if (!liveHashSet.has(hash) && existing.thash) {
					toDelete.push(existing.thash as ArrayBuffer | ArrayBufferView);
				}
			}

			if (toPut.length > 0 || toDelete.length > 0) {
				await new Promise<void>((resolve, reject) => {
					const txn = pluginsDb.transaction('boot_records', 'readwrite');
					const store = txn.objectStore('boot_records');
					for (const { record } of toPut) {
						store.put({
							thash: record.thash,
							iv: record.iv,
							ct: record.ct,
							...(record.sbiv && record.sbct ? { sbiv: record.sbiv, sbct: record.sbct } : {}),
						});
					}
					for (const thash of toDelete) {
						store.delete(toBufferSource(thash));
					}
					txn.oncomplete = () => resolve();
					txn.onerror = () => reject(txn.error);
				});
				for (const { title } of toPut) {
					if (title) recordBootLastChanged(host, title);
				}
			}

			return {
				repairedTitles: toPut.map((item) => item.title),
				prunedCount: toDelete.length,
			};
		} finally {
			pluginsDb.close();
		}
	});
}

export function removeBootPluginRecordByThash(
	host: PwaStorageHost,
	thash: ArrayBuffer | ArrayBufferView,
): Promise<void> {
	if (!thash) return Promise.resolve();
	markBootRecordMutated(host, thash);
	return enqueueBootRecordOp(host, async () => {
		const pluginsDb = await openPluginsDb(host);
		if (!pluginsDb) return;
		try {
			await new Promise<void>((resolve, reject) => {
				const txn = pluginsDb.transaction('boot_records', 'readwrite');
				txn.objectStore('boot_records').delete(toBufferSource(thash));
				txn.oncomplete = () => resolve();
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			pluginsDb.close();
		}
	});
}

export function getRemovedBundledPluginTitles(host: PwaStorageHost): string[] {
	const raw = host.wiki.getTiddlerText('$:/config/TiddlyPWA/RemovedBundledPlugins', '').trim();
	const fromTiddler = raw ? raw.split('\n').map((s) => s.trim()).filter(Boolean) : [];
	const g = globalThis as unknown as PrebootGlobals;
	const fromPreboot = Array.isArray(g.__TIDDLYPWA_PREBOOT_REMOVED_BASE__) ? g.__TIDDLYPWA_PREBOOT_REMOVED_BASE__ : [];
	return Array.from(new Set([...fromTiddler, ...fromPreboot])).filter((t) => !PROTECTED_APP_PLUGIN_TITLES.has(t));
}

export async function syncRemovedBaseToPluginsDb(
	host: PwaStorageHost,
	explicitList?: string[],
): Promise<void> {
	if (!host.enckeys || !host.enckeys[0]) return;
	const list = Array.isArray(explicitList) ? explicitList : getRemovedBundledPluginTitles(host);
	const pluginsDb = await openPluginsDb(host);
	if (!pluginsDb) return;
	try {
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const ct = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv },
			host.enckeys[0],
			await encodeData(JSON.stringify(list), false, 256),
		);
		await new Promise<void>((resolve, reject) => {
			const txn = pluginsDb.transaction('meta', 'readwrite');
			txn.objectStore('meta').put({ key: 'removed_base', iv, ct });
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} finally {
		pluginsDb.close();
	}
}

export async function readPluginSnapshots(host: PwaStorageHost): Promise<PluginSnapshot[]> {
	if (!host.enckeys || !host.enckeys[0]) return [];
	const pluginsDb = await openPluginsDb(host);
	if (!pluginsDb) return [];
	try {
		const rec = (await adb(pluginsDb.transaction('meta', 'readonly').objectStore('meta').get('snapshots'))) as
			| { iv?: Uint8Array<ArrayBuffer>; ct?: ArrayBuffer }
			| undefined;
		if (!rec || !rec.iv || !rec.ct) return [];
		const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, host.enckeys[0], rec.ct);
		const jsonStr = await decodeData(plainBuf);
		const parsed = jsonStr ? (JSON.parse(jsonStr) as unknown) : [];
		return Array.isArray(parsed) ? (parsed as PluginSnapshot[]) : [];
	} catch (_e) {
		return [];
	} finally {
		pluginsDb.close();
	}
}

export async function writePluginSnapshots(host: PwaStorageHost, history: PluginSnapshot[]): Promise<void> {
	if (!host.enckeys || !host.enckeys[0]) return;
	const pluginsDb = await openPluginsDb(host);
	if (!pluginsDb) return;
	try {
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const ct = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv },
			host.enckeys[0],
			await encodeData(JSON.stringify(history), false, 256),
		);
		await new Promise<void>((resolve, reject) => {
			const txn = pluginsDb.transaction('meta', 'readwrite');
			txn.objectStore('meta').put({ key: 'snapshots', iv, ct });
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} finally {
		pluginsDb.close();
	}
}

export function collectBootTiddlersForSnapshot(host: PwaStorageHost): Array<Record<string, string>> {
	const out: Array<Record<string, string>> = [];
	const titles = typeof host.wiki.allTitles === 'function' ? host.wiki.allTitles() : [];
	for (const title of titles) {
		if (PROTECTED_APP_PLUGIN_TITLES.has(title)) continue;
		const tid = host.wiki.getTiddler(title);
		if (!tid || !tid.fields) continue;
		if (classifyPluginTiddler(tid.fields) === 'tier2-boot') {
			const serialized: Record<string, string> = {};
			for (const k of Object.keys(tid.fields)) {
				if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
				serialized[k] = typeof tid.getFieldString === 'function' ? tid.getFieldString(k) : String(tid.fields[k]);
			}
			out.push(serialized);
		}
	}
	return out;
}

async function capturePluginSnapshotInternal(
	host: PwaStorageHost,
	reason: string,
	options: { seedBaselineIfEmpty?: boolean; excludedBaselineTitles?: ReadonlySet<string> } = {},
): Promise<PluginSnapshot[] | null> {
	if (!host.enckeys) return null;
	const state = getSnapshotQueueState(host);
	let result: PluginSnapshot[] | null = null;
	const run = async () => {
		if (!host.enckeys) return;
		try {
			const history = await readPluginSnapshots(host);
			const currentTiddlers = collectBootTiddlersForSnapshot(host);
			const currentRemoved = getRemovedBundledPluginTitles(host);
			let workingHistory = history;
			if (options.seedBaselineIfEmpty && workingHistory.length === 0 && currentTiddlers.length > 0) {
				const excluded = options.excludedBaselineTitles;
				const baselineTiddlers = excluded && excluded.size > 0
					? currentTiddlers.filter((t) => !excluded.has(t.title))
					: [];
				workingHistory = pushPluginSnapshot([], {
					reason: 'Pre-install baseline',
					tiddlers: baselineTiddlers,
					removedBaseTitles: currentRemoved,
					now: Date.now() - 1,
				});
			}
			let candidate = pushPluginSnapshot(workingHistory, {
				reason,
				tiddlers: currentTiddlers,
				removedBaseTitles: currentRemoved,
			});
			while (candidate.length > 0) {
				try {
					await writePluginSnapshots(host, candidate);
					result = candidate;
					return;
				} catch (err) {
					const errName = (err as { name?: string } | null)?.name;
					if (errName === 'QuotaExceededError' && candidate.length > 1) {
						candidate = candidate.slice(1);
						continue;
					}
					throw err;
				}
			}
		} catch (e) {
			console.warn('Failed to capture plugin snapshot:', e);
		}
	};
	const chained = state.writeChain.then(run, run);
	state.writeChain = chained.catch(() => {});
	await chained;
	return result;
}

export async function capturePluginSnapshot(host: PwaStorageHost, reason: string): Promise<void> {
	await capturePluginSnapshotInternal(host, reason);
}

export function schedulePluginSnapshot(
	host: PwaStorageHost,
	reason: string,
	title?: string,
	options: { delayMs?: number; broadcast?: boolean } = {},
): void {
	const state = getSnapshotQueueState(host);
	if (reason) state.reasons.push(reason);
	if (title) state.titles.add(title);
	if (options.broadcast !== false) state.pendingBroadcast = true;
	state.deferCount = 0;
	if (state.timer !== null) {
		clearTimeout(state.timer);
		state.timer = null;
	}
	const delayMs = typeof options.delayMs === 'number' && options.delayMs >= 0
		? options.delayMs
		: PLUGIN_SNAPSHOT_DEBOUNCE_MS;
	const armTimer = (waitMs: number) => {
		state.timer = setTimeout(() => {
			state.timer = null;
			if (isWikiSaveBusy(host) && state.deferCount < 120) {
				state.deferCount += 1;
				armTimer(Math.max(delayMs, 50));
				return;
			}
			void flushPendingPluginSnapshot(host);
		}, waitMs);
	};
	armTimer(delayMs);
}

export function cancelPendingPluginSnapshot(host: PwaStorageHost): void {
	const state = snapshotQueueByHost.get(host);
	if (!state) return;
	if (state.timer !== null) {
		clearTimeout(state.timer);
		state.timer = null;
	}
	state.reasons = [];
	state.titles.clear();
	state.pendingBroadcast = false;
	state.deferCount = 0;
}

export async function flushPendingPluginSnapshot(host: PwaStorageHost): Promise<void> {
	const state = snapshotQueueByHost.get(host);
	if (!state) return;
	if (state.timer !== null) {
		clearTimeout(state.timer);
		state.timer = null;
	}
	state.deferCount = 0;
	if (state.inFlight) {
		await state.inFlight;
		if (state.reasons.length === 0 && !state.pendingBroadcast) return;
	}
	if (state.reasons.length === 0 && !state.pendingBroadcast) return;

	const run = (async () => {
		while (state.reasons.length > 0 || state.pendingBroadcast) {
			const batchReasons = state.reasons.slice();
			const batchTitles = Array.from(state.titles);
			const shouldBroadcast = state.pendingBroadcast;
			state.reasons = [];
			state.titles.clear();
			state.pendingBroadcast = false;

			let snapshots: PluginSnapshot[] | null = null;
			if (batchReasons.length > 0) {
				const summaryReason = summarizeSnapshotReason(batchReasons, new Set(batchTitles));
				const isInstallBatch = batchReasons.some((r) => r.startsWith('Saved ') || r.startsWith('Migrated '));
				snapshots = await capturePluginSnapshotInternal(host, summaryReason, {
					seedBaselineIfEmpty: isInstallBatch,
					excludedBaselineTitles: new Set(batchTitles),
				});
			}
			await reflectPluginStatus(host, snapshots ?? undefined);
			if (shouldBroadcast) {
				host.broadcastTabEvent({ type: 'plugins-updated', titles: batchTitles });
			}
		}
	})();

	state.inFlight = run;
	if (typeof host.trackIdbWrite === 'function') {
		host.trackIdbWrite(run);
	}
	try {
		await run;
	} finally {
		if (state.inFlight === run) {
			state.inFlight = null;
		}
	}
}

export async function restoreRemovedBundledPlugin(host: PwaStorageHost, title: string): Promise<void> {
	const current = getRemovedBundledPluginTitles(host);
	const next = current.filter((t) => t !== title);
	const g = globalThis as unknown as PrebootGlobals;
	if (Array.isArray(g.__TIDDLYPWA_PREBOOT_REMOVED_BASE__)) {
		g.__TIDDLYPWA_PREBOOT_REMOVED_BASE__ = g.__TIDDLYPWA_PREBOOT_REMOVED_BASE__.filter((t) => t !== title);
	}
	if (next.length === 0) {
		host.wiki.deleteTiddler('$:/config/TiddlyPWA/RemovedBundledPlugins');
	} else {
		host.wiki.addTiddler({ title: '$:/config/TiddlyPWA/RemovedBundledPlugins', text: next.join('\n') });
	}
	await syncRemovedBaseToPluginsDb(host, next);
	host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
	await reflectPluginStatus(host);
}

async function applyPluginSnapshotTarget(
	host: PwaStorageHost,
	target: { tiddlers: Array<Record<string, string>>; removedBaseTitles?: string[] },
): Promise<void> {
	const current = collectBootTiddlersForSnapshot(host);
	const diff = computeRollbackDiff(current, target);
	for (const tidFields of diff.toWrite) {
		host.wiki.addTiddler(tidFields);
	}
	for (const title of diff.toDelete) {
		host.wiki.deleteTiddler(title);
	}
	const nextRemoved = diff.removedBaseTitles || [];
	if (nextRemoved.length === 0) {
		host.wiki.deleteTiddler('$:/config/TiddlyPWA/RemovedBundledPlugins');
	} else {
		host.wiki.addTiddler({ title: '$:/config/TiddlyPWA/RemovedBundledPlugins', text: nextRemoved.join('\n') });
	}
	await syncRemovedBaseToPluginsDb(host, nextRemoved);
	if (typeof host.flushLocalWrites === 'function') {
		await host.flushLocalWrites();
	} else {
		await host.drainPendingWrites();
	}
	host.backgroundSync();
	host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
	await reflectPluginStatus(host);
}

export async function rollbackToPluginSnapshot(host: PwaStorageHost, snapId: string): Promise<void> {
	if (snapId === '__empty__') {
		await applyPluginSnapshotTarget(host, { tiddlers: [], removedBaseTitles: [] });
		return;
	}
	const history = await readPluginSnapshots(host);
	const target = snapId === '__latest__' ? history[history.length - 1] : history.find((s) => s.id === snapId);
	if (!target) return;
	await applyPluginSnapshotTarget(host, target);
}

export async function applyPendingPrebootRecovery(host: PwaStorageHost): Promise<void> {
	const g = globalThis as unknown as PrebootGlobals;
	const pending = typeof globalThis !== 'undefined' ? g.__TIDDLYPWA_PENDING_RECOVERY__ : null;
	if (!pending) return;
	delete g.__TIDDLYPWA_PENDING_RECOVERY__;
	if (pending.action === 'rollback') {
		const history = await readPluginSnapshots(host);
		if (history.length >= 2) {
			const target = history[history.length - 2];
			await rollbackToPluginSnapshot(host, target.id);
			host.logger.alert('Rolled back to previous plugin snapshot. Reload to resume normal mode.');
		} else {
			await applyPluginSnapshotTarget(host, { tiddlers: [], removedBaseTitles: [] });
			host.logger.alert('Rolled back to empty plugin baseline. Reload to resume normal mode.');
		}
	} else if (pending.action === 'disable-recent' && Array.isArray(pending.titles)) {
		for (const title of pending.titles) {
			if (title && !PROTECTED_APP_PLUGIN_TITLES.has(title)) {
				host.wiki.addTiddler({ title: `$:/config/Plugins/Disabled/${title}`, text: 'yes' });
			}
		}
		if (typeof host.flushLocalWrites === 'function') {
			await host.flushLocalWrites();
		} else {
			await host.drainPendingWrites();
		}
		host.logger.alert('Disabled recently changed plugins. Reload to apply.');
	}
}

export async function reflectPluginStatus(
	host: PwaStorageHost,
	preloadedSnapshots?: PluginSnapshot[],
): Promise<void> {
	const g = globalThis as unknown as PrebootGlobals;
	const safeModeText = g.__TIDDLYPWA_SAFE_MODE__ ? 'yes' : 'no';
	if (host.wiki.getTiddlerText('$:/status/TiddlyPWASafeMode', '') !== safeModeText) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWASafeMode', text: safeModeText });
	}
	const removed = getRemovedBundledPluginTitles(host);
	const removedText = removed.join('\n');
	if (host.wiki.getTiddlerText('$:/status/TiddlyPWARemovedBundledPlugins', '') !== removedText) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWARemovedBundledPlugins', text: removedText });
	}
	const wikifiedWarnings: string[] = [];
	for (const title of host.wiki.allTitles()) {
		if (PROTECTED_APP_PLUGIN_TITLES.has(title)) continue;
		const tid = host.wiki.getTiddler(title);
		if (tid?.fields && hasRawMarkupWikified(tid.fields)) {
			wikifiedWarnings.push(title);
		}
	}
	const wikifiedText = wikifiedWarnings.join('\n');
	if (host.wiki.getTiddlerText('$:/status/TiddlyPWARawMarkupWikifiedPlugins', '') !== wikifiedText) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWARawMarkupWikifiedPlugins', text: wikifiedText });
	}
	const snapshots = Array.isArray(preloadedSnapshots) ? preloadedSnapshots : await readPluginSnapshots(host);
	const summary = snapshots.map((s) => ({
		id: s.id,
		createdAt: s.createdAt,
		reason: s.reason,
		count: Array.isArray(s.tiddlers) ? s.tiddlers.length : 0,
	})).reverse();
	const summaryText = JSON.stringify(summary);
	if (host.wiki.getTiddlerText('$:/status/TiddlyPWAPluginSnapshots', '') !== summaryText) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAPluginSnapshots',
			type: 'application/json',
			text: summaryText,
		});
	}
}

export interface LegacyPluginMigrationResult {
	migrated: number;
	requiresReload: boolean;
	cleared: boolean;
}

const LEGACY_SERVER_PLUGINS_META_KEY = 'legacy_server_plugins_migrated';
const legacyMigrationInFlightByHost = new WeakMap<PwaStorageHost, Promise<LegacyPluginMigrationResult>>();

async function hasMigratedLegacyServerPlugins(host: PwaStorageHost, serverUrl: string): Promise<boolean> {
	const pluginsDb = await openPluginsDb(host);
	if (!pluginsDb) return false;
	try {
		const rec = (await adb(
			pluginsDb.transaction('meta', 'readonly').objectStore('meta').get(LEGACY_SERVER_PLUGINS_META_KEY),
		)) as { serverUrl?: string } | undefined;
		return Boolean(rec && rec.serverUrl === serverUrl);
	} catch (_e) {
		return false;
	} finally {
		pluginsDb.close();
	}
}

async function markMigratedLegacyServerPlugins(
	host: PwaStorageHost,
	serverUrl: string,
	migratedCount: number,
): Promise<void> {
	const pluginsDb = await openPluginsDb(host);
	if (!pluginsDb) return;
	try {
		await new Promise<void>((resolve, reject) => {
			const txn = pluginsDb.transaction('meta', 'readwrite');
			txn.objectStore('meta').put({
				key: LEGACY_SERVER_PLUGINS_META_KEY,
				serverUrl,
				migratedCount,
				checkedAt: Date.now(),
			});
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} catch (_e) {
		// Best-effort marker only
	} finally {
		pluginsDb.close();
	}
}

async function migrateLegacyServerPluginsInternal(host: PwaStorageHost): Promise<LegacyPluginMigrationResult> {
	const empty: LegacyPluginMigrationResult = { migrated: 0, requiresReload: false, cleared: false };
	if (!host.db || !host.enckeys || host.deviceRevoked) return empty;
	if (typeof navigator !== 'undefined' && navigator.onLine === false) return empty;

	const server = await host.getPrimarySyncServer();
	if (!server || !server.url) return empty;

	if (await hasMigratedLegacyServerPlugins(host, server.url)) {
		return empty;
	}

	let res: Record<string, unknown>;
	try {
		res = await host.rpcToServer(server, { op: 'get_legacy_plugins' });
	} catch (e) {
		const rpcErr = e as { status?: number; code?: string; data?: { error?: string } } | null;
		const errCode = rpcErr?.code || rpcErr?.data?.error;
		if (rpcErr?.status === 400 && (!errCode || errCode === 'EPROTO')) {
			// Older sync server without get_legacy_plugins support
			return empty;
		}
		console.warn('Failed to query legacy server plugins:', e);
		return empty;
	}

	const rawPlugins = Array.isArray(res?.plugins) ? (res.plugins as unknown[]) : [];
	if (rawPlugins.length === 0) {
		await markMigratedLegacyServerPlugins(host, server.url, 0);
		return empty;
	}

	const $tw = getTw();
	const importedTitles: string[] = [];
	let requiresReload = false;

	try {
		for (const item of rawPlugins) {
			if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
			const rawFields = item as Record<string, unknown>;
			const title = typeof rawFields.title === 'string' ? rawFields.title.trim() : '';
			if (!title || PROTECTED_APP_PLUGIN_TITLES.has(title)) continue;

			const sanitized: Record<string, unknown> = Object.create(null);
			for (const key of Object.keys(rawFields)) {
				if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
				const val = rawFields[key];
				if (val === undefined || val === null) continue;
				sanitized[key] = val;
			}
			sanitized.title = title;

			const tiddler = typeof $tw?.Tiddler === 'function' ? new $tw.Tiddler(sanitized) : ({
				fields: sanitized,
				getFieldString: (
					k: string,
				) => (sanitized[k] === undefined || sanitized[k] === null ? '' : String(sanitized[k])),
			} as unknown as Tw5Tiddler);

			host.wiki.addTiddler(tiddler);
			const savedRecord = await host._saveTiddler(tiddler);
			if (!savedRecord || typeof savedRecord !== 'object') {
				throw new Error(`Failed to persist migrated legacy plugin: ${title}`);
			}

			const tier = classifyPluginTiddler(sanitized);
			if (tier === 'tier2-boot') {
				requiresReload = true;
				await host.mirrorBootPluginRecord(savedRecord as Record<string, unknown>, title, { skipSnapshot: true });
			} else if (tier === 'tier1-live' && typeof sanitized['plugin-type'] === 'string') {
				host.wiki.readPluginInfo?.([title]);
				host.wiki.registerPluginTiddlers?.(String(sanitized['plugin-type']), [title]);
				host.wiki.unpackPluginTiddlers?.();
			}

			importedTitles.push(title);
		}

		if (requiresReload) {
			if (host.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange', '') !== 'yes') {
				host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
			}
			if (host.wiki.getTiddlerText('$:/status/TiddlyPWALocalPluginReloadPending', '') !== 'yes') {
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
			}
			await capturePluginSnapshotInternal(
				host,
				`Migrated ${importedTitles.length} legacy plugin${importedTitles.length === 1 ? '' : 's'}`,
				{
					seedBaselineIfEmpty: true,
					excludedBaselineTitles: new Set(importedTitles),
				},
			);
			await reflectPluginStatus(host);
			host.broadcastTabEvent({ type: 'plugins-updated', titles: importedTitles });
		}

		if (typeof host.flushLocalWrites === 'function') {
			await host.flushLocalWrites();
		} else {
			await host.drainPendingWrites();
		}
	} catch (e) {
		console.warn('Failed to persist migrated legacy server plugins locally; retaining server copy:', e);
		return empty;
	}

	let cleared = false;
	try {
		const clearRes = await host.rpcToServer(server, { op: 'clear_legacy_plugins' });
		cleared = Boolean(clearRes?.ok ?? true);
	} catch (e) {
		console.warn('Migrated legacy server plugins locally, but failed to clear server copy:', e);
	}

	if (cleared) {
		await markMigratedLegacyServerPlugins(host, server.url, importedTitles.length);
	}
	if (importedTitles.length > 0) {
		host.backgroundSync();
	}

	return {
		migrated: importedTitles.length,
		requiresReload,
		cleared,
	};
}

export function migrateLegacyServerPlugins(host: PwaStorageHost): Promise<LegacyPluginMigrationResult> {
	const existing = legacyMigrationInFlightByHost.get(host);
	if (existing) return existing;
	const run = migrateLegacyServerPluginsInternal(host).finally(() => {
		if (legacyMigrationInFlightByHost.get(host) === run) {
			legacyMigrationInFlightByHost.delete(host);
		}
	});
	legacyMigrationInFlightByHost.set(host, run);
	return run;
}
