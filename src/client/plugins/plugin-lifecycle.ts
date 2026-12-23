/**
 * Stage B Encrypted Boot Plugin Lifecycle, Snapshots, Rollback, Crash Watchdog Coordination,
 * and Service Worker App Activation (`src/client/plugins/plugin-lifecycle.ts`).
 */

import { decodeData, encodeData } from '../shared/encoding.ts';
import {
	classifyPluginTiddler,
	computeRollbackDiff,
	hasRawMarkupWikified,
	type PluginSnapshot,
	pushPluginSnapshot,
} from '../shared/plugin_manager.ts';
import { adb, PROTECTED_APP_PLUGIN_TITLES, type PwaStorageHost, toBufferSource } from '../shared/runtime.ts';
import type { Tw5Tiddler } from '../tw5/tw5-bridge.ts';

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
	if (title) recordBootLastChanged(host, title);
	if (!options.skipSnapshot) {
		await capturePluginSnapshot(host, `Saved ${title || 'plugin'}`);
	}
}

export async function removeBootPluginRecordByThash(
	host: PwaStorageHost,
	thash: ArrayBuffer | ArrayBufferView,
): Promise<void> {
	if (!thash) return;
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

export async function capturePluginSnapshot(host: PwaStorageHost, reason: string): Promise<void> {
	if (!host.enckeys) return;
	const history = await readPluginSnapshots(host);
	const next = pushPluginSnapshot(history, {
		reason,
		tiddlers: collectBootTiddlersForSnapshot(host),
		removedBaseTitles: getRemovedBundledPluginTitles(host),
	});
	await writePluginSnapshots(host, next);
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

export async function rollbackToPluginSnapshot(host: PwaStorageHost, snapId: string): Promise<void> {
	const history = await readPluginSnapshots(host);
	const target = snapId === '__latest__' ? history[history.length - 1] : history.find((s) => s.id === snapId);
	if (!target) return;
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
	await host.drainPendingWrites();
	host.backgroundSync();
	host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
	await reflectPluginStatus(host);
}

export async function applyPendingPrebootRecovery(host: PwaStorageHost): Promise<void> {
	const g = globalThis as unknown as PrebootGlobals;
	const pending = typeof globalThis !== 'undefined' ? g.__TIDDLYPWA_PENDING_RECOVERY__ : null;
	if (!pending) return;
	delete g.__TIDDLYPWA_PENDING_RECOVERY__;
	if (pending.action === 'rollback') {
		const history = await readPluginSnapshots(host);
		const target = history.length >= 2 ? history[history.length - 2] : history[0];
		if (target) {
			await rollbackToPluginSnapshot(host, target.id);
			host.logger.alert('Rolled back to previous plugin snapshot. Reload to resume normal mode.');
		}
	} else if (pending.action === 'disable-recent' && Array.isArray(pending.titles)) {
		for (const title of pending.titles) {
			if (title && !PROTECTED_APP_PLUGIN_TITLES.has(title)) {
				host.wiki.addTiddler({ title: `$:/config/Plugins/Disabled/${title}`, text: 'yes' });
			}
		}
		await host.drainPendingWrites();
		host.logger.alert('Disabled recently changed plugins. Reload to apply.');
	}
}

export async function reflectPluginStatus(host: PwaStorageHost): Promise<void> {
	const g = globalThis as unknown as PrebootGlobals;
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWASafeMode',
		text: g.__TIDDLYPWA_SAFE_MODE__ ? 'yes' : 'no',
	});
	const removed = getRemovedBundledPluginTitles(host);
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWARemovedBundledPlugins',
		text: removed.join('\n'),
	});
	const wikifiedWarnings: string[] = [];
	for (const title of host.wiki.allTitles()) {
		if (PROTECTED_APP_PLUGIN_TITLES.has(title)) continue;
		const tid = host.wiki.getTiddler(title);
		if (tid?.fields && hasRawMarkupWikified(tid.fields)) {
			wikifiedWarnings.push(title);
		}
	}
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWARawMarkupWikifiedPlugins',
		text: wikifiedWarnings.join('\n'),
	});
	const snapshots = await readPluginSnapshots(host);
	const summary = snapshots.map((s) => ({
		id: s.id,
		createdAt: s.createdAt,
		reason: s.reason,
		count: Array.isArray(s.tiddlers) ? s.tiddlers.length : 0,
	})).reverse();
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWAPluginSnapshots',
		type: 'application/json',
		text: JSON.stringify(summary),
	});
}
