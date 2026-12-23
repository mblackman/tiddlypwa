/// <reference lib="dom" />
import { assert, assertEquals } from '@std/assert';
import * as pluginLifecycle from '../../src/client/plugins/plugin-lifecycle.ts';
import { deriveTiddlerEncKeysFromBasebits } from '../../src/client/shared/crypto_envelope.ts';
import { b64encSync, decodeData } from '../../src/client/shared/encoding.ts';
import { type PwaStorageHost, setTw, type Tw5Runtime } from '../../src/client/shared/runtime.ts';
import * as tiddlerStore from '../../src/client/storage/tiddler-store.ts';
import * as syncOrchestrator from '../../src/client/sync/sync-orchestrator.ts';

const mainSource = Deno.readTextFileSync('./output/plugins/tiddlypwa/main.js');

function keyToString(k: unknown): string {
	if (k instanceof ArrayBuffer) return b64encSync(k);
	if (ArrayBuffer.isView(k)) return b64encSync(k);
	return String(k);
}

interface MockStoreStats {
	puts: Array<{ store: string; key: string }>;
	deletes: Array<{ store: string; key: string }>;
	txCount: number;
}

function createMockIndexedDB() {
	const dbs = new Map<string, Map<string, Map<string, unknown>>>();
	const statsByDb = new Map<string, MockStoreStats>();
	const failNextPut = new Set<string>();
	const failPutCounts = new Map<string, number>();

	const getStats = (dbName: string): MockStoreStats => {
		let s = statsByDb.get(dbName);
		if (!s) {
			s = { puts: [], deletes: [], txCount: 0 };
			statsByDb.set(dbName, s);
		}
		return s;
	};

	const makeDbWrapper = (dbName: string, stores: Map<string, Map<string, unknown>>) => {
		const stats = getStats(dbName);
		const dbObj = {
			objectStoreNames: {
				contains: (name: string) => stores.has(name),
			},
			createObjectStore: (name: string) => {
				if (!stores.has(name)) stores.set(name, new Map());
				return {};
			},
			close: () => {},
			onversionchange: null as (() => void) | null,
			transaction: (_storeNames: string | string[], mode = 'readonly') => {
				if (mode === 'readwrite') stats.txCount++;
				let txErr: unknown = null;
				const tx = {
					error: null as unknown,
					oncomplete: null as (() => void) | null,
					onerror: null as (() => void) | null,
					objectStore: (storeName: string) => {
						const map = stores.get(storeName) ?? new Map<string, unknown>();
						stores.set(storeName, map);
						const makeReq = <T>(fn: () => T) => {
							const req = {
								result: undefined as unknown as T,
								error: null as unknown,
								onsuccess: null as ((evt: { target: unknown }) => void) | null,
								onerror: null as ((evt: { target: unknown; preventDefault?: () => void }) => void) | null,
							};
							queueMicrotask(() => {
								try {
									req.result = fn();
									req.onsuccess?.({ target: req });
								} catch (err) {
									req.error = err;
									txErr = err;
									tx.error = err;
									req.onerror?.({ target: req, preventDefault() {} });
								}
							});
							return req;
						};
						return {
							get: (k: unknown) => makeReq(() => map.get(keyToString(k))),
							getAll: () => makeReq(() => Array.from(map.values())),
							openCursor: () => {
								const values = Array.from(map.values());
								let idx = 0;
								const req = {
									result: null as unknown,
									error: null as unknown,
									onsuccess: null as ((evt: { target: unknown }) => void) | null,
									onerror: null as ((evt: { target: unknown }) => void) | null,
								};
								const step = () => {
									queueMicrotask(() => {
										if (idx < values.length) {
											const val = values[idx++];
											req.result = { value: val, continue: step };
										} else {
											req.result = null;
										}
										req.onsuccess?.({ target: req });
									});
								};
								step();
								return req;
							},
							put: (val: Record<string, unknown>, explicitKey?: unknown) =>
								makeReq(() => {
									const rawKey = explicitKey !== undefined
										? explicitKey
										: (val.thash !== undefined ? val.thash : val.key);
									const ks = keyToString(rawKey);
									const failKey = `${dbName}:${storeName}:${ks}`;
									if (failNextPut.has(failKey)) {
										throw new DOMException('QuotaExceededError', 'QuotaExceededError');
									}
									const remFails = failPutCounts.get(failKey) || 0;
									if (remFails > 0) {
										failPutCounts.set(failKey, remFails - 1);
										throw new DOMException('QuotaExceededError', 'QuotaExceededError');
									}
									map.set(ks, val);
									stats.puts.push({ store: storeName, key: ks });
									return rawKey;
								}),
							delete: (k: unknown) =>
								makeReq(() => {
									const ks = keyToString(k);
									map.delete(ks);
									stats.deletes.push({ store: storeName, key: ks });
									return undefined;
								}),
						};
					},
				};
				queueMicrotask(() => {
					queueMicrotask(() => {
						if (txErr) tx.onerror?.();
						else tx.oncomplete?.();
					});
				});
				return tx;
			},
		};
		return dbObj;
	};

	const mockIdb = {
		open: (dbName: string, _version?: number) => {
			const req = {
				result: null as unknown,
				error: null as unknown,
				onupgradeneeded: null as ((evt: { target: unknown; oldVersion: number }) => void) | null,
				onsuccess: null as ((evt: { target: unknown }) => void) | null,
				onerror: null as ((evt: { target: unknown }) => void) | null,
				onblocked: null as (() => void) | null,
			};
			queueMicrotask(() => {
				let stores = dbs.get(dbName);
				const isNew = !stores;
				if (!stores) {
					stores = new Map();
					dbs.set(dbName, stores);
				}
				const wrapper = makeDbWrapper(dbName, stores);
				req.result = wrapper;
				if (isNew && req.onupgradeneeded) {
					req.onupgradeneeded({ target: req, oldVersion: 0 });
				}
				req.onsuccess?.({ target: req });
			});
			return req;
		},
		deleteDatabase: (dbName: string) => {
			const req = {
				onsuccess: null as (() => void) | null,
				onerror: null as (() => void) | null,
				onblocked: null as (() => void) | null,
			};
			queueMicrotask(() => {
				dbs.delete(dbName);
				req.onsuccess?.();
			});
			return req;
		},
	};

	return {
		mockIdb,
		dbs,
		getStats,
		failNextPut,
		failPutCounts,
		makeWikiDb: (name = 'tiddlypwa:/wiki/') => {
			const stores = new Map<string, Map<string, unknown>>([
				['tiddlers', new Map()],
				['blobs', new Map()],
				['metadata', new Map()],
				['session', new Map()],
				['syncserver', new Map()],
			]);
			dbs.set(name, stores);
			return { db: makeDbWrapper(name, stores) as unknown as IDBDatabase, stores };
		},
	};
}

function makeTier2PluginFields(title: string, extraText = ''): Record<string, string> {
	return {
		title,
		type: 'application/json',
		'plugin-type': 'plugin',
		version: '1.0.0',
		text: JSON.stringify({
			tiddlers: {
				[`${title}/startup.js`]: {
					type: 'application/javascript',
					'module-type': 'startup',
					text: `exports.startup = () => { /* ${extraText} */ };`,
				},
			},
		}),
	};
}

async function createCryptoKeys() {
	const basebits = crypto.getRandomValues(new Uint8Array(32));
	const enckeys = await deriveTiddlerEncKeysFromBasebits(basebits);
	const basekey = await crypto.subtle.importKey('raw', basebits, 'HKDF', false, ['deriveKey']);
	const mackey = await crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('tiddly.pwa.titles'), info: new Uint8Array() },
		basekey,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	return { basebits, enckeys, mackey };
}

class MockTiddler {
	fields: Record<string, unknown>;
	constructor(fields: Record<string, unknown>) {
		this.fields = { ...fields };
	}
	getFieldString(name: string): string {
		const v = this.fields[name];
		return v === undefined || v === null ? '' : String(v);
	}
}

async function createDirectHost(wikiDb: IDBDatabase) {
	const { basebits, enckeys, mackey } = await createCryptoKeys();
	const wikiMap = new Map<string, MockTiddler>();
	const broadcasts: unknown[] = [];
	const changeListeners = new Set<(c: Record<string, unknown>) => void>();

	const wiki = {
		getTiddler: (t: string) => wikiMap.get(t),
		addTiddler: (tid: Record<string, unknown> | MockTiddler) => {
			const inst = tid instanceof MockTiddler ? tid : new MockTiddler(tid);
			const title = String(inst.fields.title || '');
			wikiMap.set(title, inst);
			for (const l of changeListeners) l({ [title]: { modified: true } });
		},
		deleteTiddler: (t: string) => {
			wikiMap.delete(t);
		},
		tiddlerExists: (t: string) => wikiMap.has(t),
		allTitles: () => Array.from(wikiMap.keys()),
		getTiddlers: () => Array.from(wikiMap.keys()),
		getTiddlersWithTag: () => [],
		filterTiddlers: () => [],
		isBinaryTiddler: () => false,
		getTiddlerText: (t: string, d = '') => {
			const found = wikiMap.get(t);
			return found && found.fields.text !== undefined ? String(found.fields.text) : d;
		},
		addEventListener: (_type: string, fn: (c: Record<string, unknown>) => void) => {
			changeListeners.add(fn);
		},
		removeEventListener: (_type: string, fn: (c: Record<string, unknown>) => void) => {
			changeListeners.delete(fn);
		},
		readPluginInfo: () => {},
		registerPluginTiddlers: () => {},
		unpackPluginTiddlers: () => {},
	};

	const tw = {
		Tiddler: MockTiddler,
		wiki,
		syncer: {
			storeTiddler: (fields: Record<string, unknown>) => {
				wiki.addTiddler(fields);
			},
			isDirty: () => false,
			numTasksInProgress: 0,
			tiddlerInfo: {} as Record<string, unknown>,
		},
		utils: {
			parseStringArray: (s: unknown) => (typeof s === 'string' && s ? s.split(' ') : []),
			htmlEncode: (s: string) => s,
		},
	} as unknown as Tw5Runtime;
	setTw(tw);

	const pending = new Set<Promise<unknown>>();
	const host = {
		wiki,
		db: wikiDb,
		store: null,
		ready: true,
		bootReleased: true,
		basebits,
		enckeys,
		mackey,
		tiddlersInFile: new Set<string>(),
		initialBundledPluginTitles: new Set<string>(),
		_pendingIdbWrites: pending,
		blobRegistry: new Map(),
		titleBlobUrls: new Map(),
		savedBlobSha: new Map(),
		blobCache: { delete: () => {}, get: () => undefined, set: () => {} },
		binaryByteSizes: new Map(),
		titleToHashB64: new Map(),
		hashB64ToTitle: new Map(),
		titleToHashBuf: new Map(),
		logger: { log: () => {}, alert: () => {} },
		getScopePath: () => '/wiki/',
		isReady: () => true,
		releaseBoot: () => {},
		firstChange: () => Promise.resolve(),
		openStartupStory: () => {},
		titlehash: (title: string) => crypto.subtle.sign('HMAC', mackey, new TextEncoder().encode(title)),
		enckey: (thash: ArrayBuffer | ArrayBufferView) => {
			const u8 = thash instanceof Uint8Array
				? thash
				: ArrayBuffer.isView(thash)
				? new Uint8Array(thash.buffer, thash.byteOffset, thash.byteLength)
				: new Uint8Array(thash);
			return enckeys[u8[0] % enckeys.length];
		},
		registerTitleHash: (title: string, thash: ArrayBuffer, b64: string) => {
			host.titleToHashBuf.set(title, thash);
			host.titleToHashB64.set(title, b64);
			host.hashB64ToTitle.set(b64, title);
		},
		trackIdbWrite: <T>(p: Promise<T>) => {
			const tracked = Promise.resolve(p).catch(() => undefined as unknown as T);
			pending.add(tracked);
			tracked.finally(() => pending.delete(tracked));
			return tracked;
		},
		drainPendingWrites: async () => {
			for (let i = 0; i < 64; i++) {
				if (pending.size === 0) break;
				await Promise.allSettled(Array.from(pending));
			}
			await new Promise((r) => setTimeout(r, 0));
		},
		isBinaryContentType: () => false,
		shouldLazyLoadRecord: () => false,
		estimateRecordBodyBytes: () => 0,
		releaseBlobForTitle: () => {},
		captureBaseEnc: () => undefined,
		reflectStorageInfo: () => {},
		refreshUnsyncedCount: () => Promise.resolve('0'),
		broadcastTabEvent: (evt: unknown) => {
			broadcasts.push(evt);
			return true;
		},
		backgroundSync: () => {},
		persistPushKeyForServiceWorker: () => Promise.resolve(),
		drainPendingPushClicks: () => Promise.resolve(),
		drainPendingPushSnoozes: () => Promise.resolve(0),
		scheduleNotificationRuleSync: () => {},
		scheduleWatcherSync: () => {},
		isBundledRuntimeTiddler: () => false,
		deleteDatabaseSafe: () => Promise.resolve(),
		_saveTiddler: (tiddler: MockTiddler) => {
			const p = tiddlerStore.saveTiddlerImpl(host as unknown as PwaStorageHost, tiddler);
			host.trackIdbWrite(p);
			return p;
		},
		mirrorBootPluginRecord: (rec: Record<string, unknown>, title?: string, opts?: { skipSnapshot?: boolean }) =>
			pluginLifecycle.mirrorBootPluginRecord(host as unknown as PwaStorageHost, rec, title, opts),
		reconcileBootPluginRecords: (live: pluginLifecycle.LiveBootRecordEntry[]) =>
			pluginLifecycle.reconcileBootPluginRecords(host as unknown as PwaStorageHost, live),
		removeBootPluginRecordByThash: (thash: ArrayBuffer | ArrayBufferView) =>
			pluginLifecycle.removeBootPluginRecordByThash(host as unknown as PwaStorageHost, thash),
		getRemovedBundledPluginTitles: () =>
			pluginLifecycle.getRemovedBundledPluginTitles(host as unknown as PwaStorageHost),
		syncRemovedBaseToPluginsDb: (list?: string[]) =>
			pluginLifecycle.syncRemovedBaseToPluginsDb(host as unknown as PwaStorageHost, list),
		capturePluginSnapshot: (reason: string) =>
			pluginLifecycle.capturePluginSnapshot(host as unknown as PwaStorageHost, reason),
		schedulePluginSnapshot: (reason: string, title?: string, opts?: { delayMs?: number; broadcast?: boolean }) =>
			pluginLifecycle.schedulePluginSnapshot(host as unknown as PwaStorageHost, reason, title, opts),
		flushPendingPluginSnapshot: () => pluginLifecycle.flushPendingPluginSnapshot(host as unknown as PwaStorageHost),
		cancelPendingPluginSnapshot: () => pluginLifecycle.cancelPendingPluginSnapshot(host as unknown as PwaStorageHost),
		reflectPluginStatus: (preloaded?: unknown[]) =>
			pluginLifecycle.reflectPluginStatus(
				host as unknown as PwaStorageHost,
				preloaded as Parameters<typeof pluginLifecycle.reflectPluginStatus>[1],
			),
		applyPendingPrebootRecovery: () => Promise.resolve(),
		flushLocalWrites: (timeoutMs?: number) =>
			syncOrchestrator.flushLocalWrites(host as unknown as PwaStorageHost, timeoutMs),
	};

	return { host: host as unknown as PwaStorageHost, wiki, wikiMap, broadcasts, tw };
}

Deno.test('Bulk plugin save coalesces snapshots into one write and preserves pre-import rollback history', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const { mockIdb, dbs, getStats, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host, wiki, broadcasts } = await createDirectHost(wikiDb);

		// Seed one pre-import snapshot so we verify bulk import does not wipe out prior history
		await pluginLifecycle.capturePluginSnapshot(host, 'Pre-import baseline');
		const pluginsStats = getStats('tiddlypwa-plugins:/wiki/');
		const snapshotPutsBefore = pluginsStats.puts.filter((p) => p.store === 'meta' && p.key === 'snapshots').length;
		assertEquals(snapshotPutsBefore, 1);

		// Add 20 Tier-2 plugins to the wiki (as TW5's importer does) and save all 20 sequentially
		const titles: string[] = [];
		for (let i = 0; i < 20; i++) {
			const title = `$:/plugins/bulk/p${i}`;
			titles.push(title);
			const fields = makeTier2PluginFields(title, `payload-${i}-` + '日本語🚀'.repeat(80));
			wiki.addTiddler(fields);
		}

		for (const title of titles) {
			const tid = wiki.getTiddler(title)!;
			await new Promise<void>((resolve, reject) => {
				tiddlerStore.saveTiddler(host, tid, (err) => {
					if (err) reject(err);
					else resolve();
				});
			});
		}

		// All 20 boot records must be mirrored immediately in tiddlypwa-plugins:boot_records
		const bootRecords = dbs.get('tiddlypwa-plugins:/wiki/')?.get('boot_records');
		assertEquals(bootRecords?.size, 20);

		// Zero additional snapshot writes should have occurred during the 20-plugin burst
		const snapshotPutsDuringBurst = pluginsStats.puts.filter(
			(p) => p.store === 'meta' && p.key === 'snapshots',
		).length;
		assertEquals(snapshotPutsDuringBurst, 1);

		// Flushing writes exactly ONE coalesced snapshot covering all 20 plugins
		await pluginLifecycle.flushPendingPluginSnapshot(host);
		const snapshotPutsAfterFlush = pluginsStats.puts.filter(
			(p) => p.store === 'meta' && p.key === 'snapshots',
		).length;
		assertEquals(snapshotPutsAfterFlush, 2);

		const history = await pluginLifecycle.readPluginSnapshots(host);
		assertEquals(history.length, 2);
		assertEquals(history[0].reason, 'Pre-import baseline');
		assertEquals(history[1].reason, 'Saved 20 plugins');
		assertEquals(history[1].tiddlers.length, 20);

		// plugins-updated broadcast was coalesced into a single event with all 20 titles
		const pluginBroadcasts = broadcasts.filter(
			(e) => (e as { type?: string }).type === 'plugins-updated',
		) as Array<{ type: string; titles: string[] }>;
		assertEquals(pluginBroadcasts.length, 1);
		assertEquals(pluginBroadcasts[0].titles.length, 20);
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('Plugin snapshot write failure (QuotaExceededError) is non-fatal and does not fail plugin save', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const { mockIdb, dbs, failNextPut, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host, wiki } = await createDirectHost(wikiDb);
		failNextPut.add('tiddlypwa-plugins:/wiki/:meta:snapshots');

		const fields = makeTier2PluginFields('$:/plugins/quota/p1', 'body');
		wiki.addTiddler(fields);
		await new Promise<void>((resolve, reject) => {
			tiddlerStore.saveTiddler(host, wiki.getTiddler('$:/plugins/quota/p1')!, (err) => {
				if (err) reject(err);
				else resolve();
			});
		});
		// Flushing must resolve cleanly even though snapshot write throws QuotaExceededError
		await pluginLifecycle.flushPendingPluginSnapshot(host);
		assertEquals(dbs.get('tiddlypwa-plugins:/wiki/')?.get('boot_records')?.size, 1);
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('initialRead self-heals missing, stale, and orphaned boot_records and removed_base, then clears reload flag on next boot', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const g = globalThis as Record<string, unknown>;
	const origLoaded = g.__TIDDLYPWA_PREBOOT_LOADED_TITLES__;
	const origRemoved = g.__TIDDLYPWA_PREBOOT_REMOVED_BASE__;
	const origSafe = g.__TIDDLYPWA_SAFE_MODE__;
	const { mockIdb, dbs, getStats, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host, wiki } = await createDirectHost(wikiDb);

		// Save 4 live Tier-2 plugins + RemovedBundledPlugins directly to tiddlypwa: IDB (without mirroring 3 & 4)
		const titles = ['$:/plugins/heal/p1', '$:/plugins/heal/p2', '$:/plugins/heal/p3', '$:/plugins/heal/p4'];
		const savedByTitle = new Map<string, Record<string, unknown>>();
		for (let i = 0; i < titles.length; i++) {
			const fields = makeTier2PluginFields(titles[i], '日本語プラグインデータ🚀'.repeat(40));
			const tid = new MockTiddler(fields);
			const saved = (await tiddlerStore.saveTiddlerImpl(host, tid))!;
			savedByTitle.set(titles[i], saved);
		}
		await tiddlerStore.saveTiddlerImpl(
			host,
			new MockTiddler({
				title: '$:/config/TiddlyPWA/RemovedBundledPlugins',
				text: '$:/themes/tiddlywiki/snowwhite',
			}),
		);

		// Mirror p1 (up-to-date), p2 (stale IV), and an orphaned plugin (p99); omit p3 & p4 completely
		const p1Rec = savedByTitle.get(titles[0])!;
		const p2Rec = savedByTitle.get(titles[1])!;
		const staleP2 = {
			...p2Rec,
			iv: crypto.getRandomValues(new Uint8Array(12)),
		};
		const orphanThash = await host.titlehash('$:/plugins/heal/orphan99');
		const orphanRec = {
			thash: orphanThash,
			iv: crypto.getRandomValues(new Uint8Array(12)),
			ct: new Uint8Array(32).buffer,
		};
		await pluginLifecycle.mirrorBootPluginRecord(host, p1Rec, titles[0], { skipSnapshot: true });
		await pluginLifecycle.mirrorBootPluginRecord(host, staleP2, titles[1], { skipSnapshot: true });
		await pluginLifecycle.mirrorBootPluginRecord(host, orphanRec, '$:/plugins/heal/orphan99', { skipSnapshot: true });

		// Reset stats before initialRead
		const pluginsStats = getStats('tiddlypwa-plugins:/wiki/');
		pluginsStats.puts.length = 0;
		pluginsStats.deletes.length = 0;
		pluginsStats.txCount = 0;

		// Simulate preboot having loaded only p1, p2 (stale), and orphan99, with empty removed_base
		g.__TIDDLYPWA_PREBOOT_LOADED_TITLES__ = [titles[0], titles[1], '$:/plugins/heal/orphan99'];
		g.__TIDDLYPWA_PREBOOT_REMOVED_BASE__ = [];
		g.__TIDDLYPWA_SAFE_MODE__ = false;

		const ok1 = await tiddlerStore.initialRead(host);
		assertEquals(ok1, true);
		await host.drainPendingWrites();

		// boot_records must now contain exactly the 4 live plugins (p2 updated, p3 & p4 added, orphan99 deleted)
		const bootStore = dbs.get('tiddlypwa-plugins:/wiki/')?.get('boot_records')!;
		assertEquals(bootStore.size, 4);
		assertEquals(bootStore.has(b64encSync(orphanThash)), false);
		for (const t of titles) {
			const live = savedByTitle.get(t)!;
			const mirrored = bootStore.get(b64encSync(live.thash as ArrayBuffer)) as Record<string, unknown> | undefined;
			assert(mirrored, `Expected ${t} to be healed into boot_records`);
			assertEquals(new Uint8Array(mirrored.iv as ArrayBuffer), new Uint8Array(live.iv as ArrayBuffer));
			assert(mirrored.sbiv && mirrored.sbct, `Expected ${t} separate body to be present in boot_records`);
		}
		// Only 3 puts (p2 stale + p3/p4 missing; p1 untouched!) and 1 delete (orphan99)
		const bootPuts = pluginsStats.puts.filter((p) => p.store === 'boot_records');
		const bootDeletes = pluginsStats.deletes.filter((d) => d.store === 'boot_records');
		assertEquals(bootPuts.length, 3);
		assertEquals(bootDeletes.length, 1);

		// removed_base was healed in meta
		const removedMeta = dbs.get('tiddlypwa-plugins:/wiki/')?.get('meta')?.get('removed_base') as
			| { iv: Uint8Array<ArrayBuffer>; ct: ArrayBuffer }
			| undefined;
		assert(removedMeta, 'Expected removed_base meta to be healed');
		const decRem = await decodeData(
			await crypto.subtle.decrypt({ name: 'AES-GCM', iv: removedMeta.iv }, host.enckeys![0], removedMeta.ct),
		);
		assertEquals(JSON.parse(decRem!), ['$:/themes/tiddlywiki/snowwhite']);

		// Reload banner must be active because self-healing repaired unloaded/stale plugins
		assertEquals(wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'yes');

		// Simulate the subsequent healthy reload: preboot loaded all 4 titles + removed_base
		pluginsStats.puts.length = 0;
		pluginsStats.deletes.length = 0;
		pluginsStats.txCount = 0;
		g.__TIDDLYPWA_PREBOOT_LOADED_TITLES__ = [...titles];
		g.__TIDDLYPWA_PREBOOT_REMOVED_BASE__ = ['$:/themes/tiddlywiki/snowwhite'];

		const ok2 = await tiddlerStore.initialRead(host);
		assertEquals(ok2, true);
		await host.drainPendingWrites();

		assertEquals(pluginsStats.puts.length, 0);
		assertEquals(pluginsStats.deletes.length, 0);
		assertEquals(pluginsStats.txCount, 0);
		assertEquals(wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'no');
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		g.__TIDDLYPWA_PREBOOT_LOADED_TITLES__ = origLoaded;
		g.__TIDDLYPWA_PREBOOT_REMOVED_BASE__ = origRemoved;
		g.__TIDDLYPWA_SAFE_MODE__ = origSafe;
		setTw(null);
	}
});

Deno.test('tiddlypwa-reload-plugins flushes all queued and throttled syncer plugin saves, mirrors, and snapshot before reloading', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const { mockIdb, dbs, getStats, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;

	try {
		const { db: wikiDb, stores: wikiStores } = makeWikiDb();
		const wikiMap = new Map<string, MockTiddler>();
		const changeCounts = new Map<string, number>();
		const rootHandlers = new Map<string, Array<(evt: Record<string, unknown>) => unknown>>();
		let reloadCalls = 0;
		let reloadSnapshotState: {
			wikiTiddlerCount: number;
			bootRecordCount: number;
			snapshotWriteCount: number;
			syncerDirtyAtReload: boolean;
			throttleRestored: number;
		} | null = null;

		const wiki = {
			getTiddler: (t: string) => wikiMap.get(t),
			addTiddler: (tid: Record<string, unknown> | MockTiddler) => {
				const inst = tid instanceof MockTiddler ? tid : new MockTiddler(tid);
				const title = String(inst.fields.title || '');
				wikiMap.set(title, inst);
				changeCounts.set(title, (changeCounts.get(title) || 0) + 1);
			},
			deleteTiddler: (t: string) => {
				wikiMap.delete(t);
			},
			tiddlerExists: (t: string) => wikiMap.has(t),
			allTitles: () => Array.from(wikiMap.keys()),
			getTiddlers: () => Array.from(wikiMap.keys()),
			getTiddlersWithTag: () => [],
			filterTiddlers: () => [],
			isBinaryTiddler: () => false,
			getChangeCount: (t: string) => changeCounts.get(t) || 0,
			getTiddlerText: (t: string, d = '') => {
				const found = wikiMap.get(t);
				return found && found.fields.text !== undefined ? String(found.fields.text) : d;
			},
			addEventListener: () => {},
			removeEventListener: () => {},
		};

		// Faithful minimal model of TW5 syncer.js sequential queue + throttleInterval behavior
		let adaptorRef: {
			isReady: () => boolean;
			getScopePath: () => string;
			saveTiddler: (tid: MockTiddler, cb: (err: unknown, info?: string, rev?: number) => void) => void;
		} | null = null;
		const syncer = {
			throttleInterval: 1000,
			numTasksInProgress: 0,
			tiddlerInfo: {} as Record<string, { changeCount: number; timestampLastSaved?: number }>,
			isDirty() {
				for (const title of wikiMap.keys()) {
					if (title.startsWith('$:/status/')) continue;
					const info = this.tiddlerInfo[title];
					if (!info || wiki.getChangeCount(title) > info.changeCount) return true;
				}
				return false;
			},
			processTaskQueue() {
				if (!adaptorRef || !adaptorRef.isReady() || this.numTasksInProgress > 0) return;
				const threshold = Date.now() - this.throttleInterval;
				for (const title of wikiMap.keys()) {
					if (title.startsWith('$:/status/')) continue;
					const info = this.tiddlerInfo[title];
					const changed = !info || wiki.getChangeCount(title) > info.changeCount;
					const ready = !info || !info.timestampLastSaved || info.timestampLastSaved < threshold;
					if (changed && ready) {
						const tid = wikiMap.get(title)!;
						const startChangeCount = wiki.getChangeCount(title);
						this.numTasksInProgress += 1;
						adaptorRef.saveTiddler(tid, (err) => {
							this.numTasksInProgress -= 1;
							if (!err) {
								this.tiddlerInfo[title] = {
									changeCount: startChangeCount,
									timestampLastSaved: Date.now(),
								};
								this.processTaskQueue();
							}
						});
						return;
					}
				}
			},
		};

		const $tw = {
			browser: true,
			Tiddler: MockTiddler,
			wiki,
			syncer,
			rootWidget: {
				addEventListener: (type: string, fn: (evt: Record<string, unknown>) => unknown) => {
					const list = rootHandlers.get(type) ?? [];
					list.push(fn);
					rootHandlers.set(type, list);
				},
			},
			modules: { titles: {} },
			utils: {
				Logger: class {
					log() {}
					alert() {}
				},
				extractVersionInfo: () => '5.4.1',
				checkVersions: () => true,
				compareVersions: () => 0,
				parseStringArray: () => [],
				htmlEncode: (s: string) => s,
				addClass: () => {},
				removeClass: () => {},
			},
		};

		const loc = {
			origin: 'https://example.com',
			pathname: '/wiki/app.html',
			href: 'https://example.com/wiki/app.html',
			search: '',
			reload: () => {
				reloadCalls++;
				const scopeDbName = `tiddlypwa-plugins:${adaptorRef!.getScopePath()}`;
				const pluginsStats = getStats(scopeDbName);
				reloadSnapshotState = {
					wikiTiddlerCount: wikiStores.get('tiddlers')!.size,
					bootRecordCount: dbs.get(scopeDbName)?.get('boot_records')?.size ?? 0,
					snapshotWriteCount: pluginsStats.puts.filter((p) => p.store === 'meta' && p.key === 'snapshots').length,
					syncerDirtyAtReload: syncer.isDirty(),
					throttleRestored: syncer.throttleInterval,
				};
			},
		};

		const mainMod: { exports: { adaptorClass?: new (opts: { wiki: unknown }) => Record<string, unknown> } } = {
			exports: {},
		};
		new Function(
			'$tw',
			'require',
			'document',
			'window',
			'navigator',
			'location',
			'indexedDB',
			'exports',
			mainSource,
		)(
			$tw,
			(id: string) => {
				if (id.endsWith('/argon2ian.js')) return { ArgonWorker: class {} };
				if (id.endsWith('/bootstrap.js')) return { BootstrapModal: class {} };
				return {};
			},
			{ body: {}, addEventListener() {}, querySelector: () => null, location: loc },
			{ addEventListener() {} },
			{ onLine: true, locks: { request: (_n: string, fn: () => unknown) => fn() } },
			loc,
			mockIdb,
			mainMod.exports,
		);

		const adaptor = new mainMod.exports.adaptorClass!({ wiki }) as unknown as {
			db: IDBDatabase;
			ready: boolean;
			deriveKeysFromBasebits: (b: Uint8Array) => Promise<void>;
			isReady: () => boolean;
			getScopePath: () => string;
			saveTiddler: (tid: MockTiddler, cb: (err: unknown, info?: string, rev?: number) => void) => void;
		};
		adaptorRef = adaptor;
		adaptor.db = wikiDb;
		await adaptor.deriveKeysFromBasebits(crypto.getRandomValues(new Uint8Array(32)));
		adaptor.ready = true;

		// Queue 10 Tier-2 plugins in the wiki, including 2 re-imported plugins with fresh timestampLastSaved
		for (let i = 0; i < 10; i++) {
			const title = `$:/plugins/reloadtest/p${i}`;
			if (i < 2) {
				syncer.tiddlerInfo[title] = { changeCount: 0, timestampLastSaved: Date.now() };
			}
			wiki.addTiddler(makeTier2PluginFields(title, `reload-test-${i}`));
		}

		// User clicks "Reload now to activate" IMMEDIATELY (twice to verify re-entrancy guard)
		// while NONE of the 10 plugins have even entered saveTiddler yet!
		const reloadHandlers = rootHandlers.get('tiddlypwa-reload-plugins') ?? [];
		assertEquals(reloadHandlers.length, 1);
		const p1 = reloadHandlers[0]({});
		const p2 = reloadHandlers[0]({});
		await Promise.all([p1, p2]);

		assertEquals(reloadCalls, 1);
		const snap = reloadSnapshotState as {
			wikiTiddlerCount: number;
			bootRecordCount: number;
			snapshotWriteCount: number;
			syncerDirtyAtReload: boolean;
			throttleRestored: number;
		} | null;
		assert(snap !== null);
		assertEquals(snap.wikiTiddlerCount, 10);
		assertEquals(snap.bootRecordCount, 10);
		assertEquals(snap.snapshotWriteCount, 1);
		assertEquals(snap.syncerDirtyAtReload, false);
		assertEquals(snap.throttleRestored, 1000);
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('initialRead concurrently decrypts large multi-byte UTF-8 gzipped plugins without corruption', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const origStream = Blob.prototype.stream;
	const { mockIdb, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host, wikiMap } = await createDirectHost(wikiDb);

		const alphabet = Array.from('日日本語のプラグインαβγ🚀✨🔧📦🧩🎨⚡🔥💡🎉ÄÖÜéèêë');
		const expectedByTitle = new Map<string, string>();
		for (let i = 0; i < 10; i++) {
			let s = (i + 1) >>> 0;
			let body = 'a'.repeat(i % 4);
			for (let k = 0; k < 12000; k++) {
				s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
				body += alphabet[s % alphabet.length];
			}
			const title = `$:/plugins/utf8/p${i}`;
			const fields = makeTier2PluginFields(title, body);
			expectedByTitle.set(title, fields.text);
			await tiddlerStore.saveTiddlerImpl(host, new MockTiddler(fields));
		}

		// Chunk Blob.stream() like real browsers during initialRead's concurrency=8 decryption
		Blob.prototype.stream = function () {
			const bufPromise = this.arrayBuffer();
			return new ReadableStream<Uint8Array<ArrayBuffer>>({
				async start(controller) {
					const buf = new Uint8Array(await bufPromise);
					const step = 4096;
					for (let off = 0; off < buf.byteLength; off += step) {
						controller.enqueue(buf.slice(off, Math.min(off + step, buf.byteLength)));
						await new Promise((r) => setTimeout(r, 0));
					}
					controller.close();
				},
			});
		};

		const ok = await tiddlerStore.initialRead(host);
		assertEquals(ok, true);
		await host.drainPendingWrites();

		for (const [title, expectedText] of expectedByTitle.entries()) {
			const loaded = wikiMap.get(title);
			assert(loaded, `Expected ${title} to load during initialRead`);
			assertEquals(loaded.fields.text, expectedText, `Corrupted plugin text for ${title}`);
			// Ensure plugin JSON parses cleanly
			const parsed = JSON.parse(String(loaded.fields.text)) as { tiddlers?: Record<string, unknown> };
			assert(parsed.tiddlers && `${title}/startup.js` in parsed.tiddlers);
		}
	} finally {
		Blob.prototype.stream = origStream;
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('reconcileBootPluginRecords does not prune or clobber concurrent boot_records writes (e.g. post-ready save or recovery)', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const { mockIdb, dbs, makeWikiDb } = createMockIndexedDB();
	// Delay open() on tiddlypwa-plugins so a concurrent mirrorBootPluginRecord lands while reconcile is in flight
	const origOpen = mockIdb.open;
	let openCalls = 0;
	mockIdb.open = (dbName: string, version?: number) => {
		const req = origOpen(dbName, version);
		openCalls++;
		if (dbName.startsWith('tiddlypwa-plugins:') && openCalls === 1) {
			const origOnSuccessSetter = Object.getOwnPropertyDescriptor(req, 'onsuccess');
			// Delay first open callback by 15ms so concurrent save lands first
			const delayedReq = {
				...req,
				onupgradeneeded: null as ((evt: { target: unknown; oldVersion: number }) => void) | null,
				onsuccess: null as ((evt: { target: unknown }) => void) | null,
				onerror: null as ((evt: { target: unknown }) => void) | null,
				onblocked: null as (() => void) | null,
			};
			req.onupgradeneeded = (evt) => delayedReq.onupgradeneeded?.(evt);
			req.onerror = (evt) => delayedReq.onerror?.(evt);
			req.onblocked = () => delayedReq.onblocked?.();
			req.onsuccess = (evt) => {
				delayedReq.result = req.result;
				setTimeout(() => delayedReq.onsuccess?.(evt), 15);
			};
			void origOnSuccessSetter;
			return delayedReq;
		}
		return req;
	};
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host } = await createDirectHost(wikiDb);

		const p1Rec = (await tiddlerStore.saveTiddlerImpl(
			host,
			new MockTiddler(makeTier2PluginFields('$:/plugins/race/p1', 'v1')),
		))!;
		const p2Rec = (await tiddlerStore.saveTiddlerImpl(
			host,
			new MockTiddler(makeTier2PluginFields('$:/plugins/race/p2', 'v2-new')),
		))!;

		// Start reconcile with ONLY p1 (the pre-ready snapshot), then immediately mirror p2 concurrently
		const reconcileP = pluginLifecycle.reconcileBootPluginRecords(host, [
			{
				title: '$:/plugins/race/p1',
				b64thash: b64encSync(p1Rec.thash as ArrayBuffer),
				record: {
					thash: p1Rec.thash as ArrayBuffer,
					iv: p1Rec.iv as Uint8Array,
					ct: p1Rec.ct as ArrayBuffer,
					sbiv: p1Rec.sbiv as Uint8Array,
					sbct: p1Rec.sbct as ArrayBuffer,
				},
			},
		]);
		const mirrorP2 = pluginLifecycle.mirrorBootPluginRecord(host, p2Rec, '$:/plugins/race/p2', {
			skipSnapshot: true,
		});
		await Promise.all([reconcileP, mirrorP2]);

		const bootStore = dbs.get('tiddlypwa-plugins:/wiki/')?.get('boot_records')!;
		assertEquals(
			bootStore.has(b64encSync(p1Rec.thash as ArrayBuffer)),
			true,
			'Expected reconciled p1 to exist in boot_records',
		);
		assertEquals(
			bootStore.has(b64encSync(p2Rec.thash as ArrayBuffer)),
			true,
			'Expected concurrently mirrored p2 NOT to be pruned by stale reconcileBootPluginRecords',
		);
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('schedulePluginSnapshot defers snapshot while syncer is still busy saving large plugins', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const { mockIdb, getStats, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host, wiki, tw } = await createDirectHost(wikiDb);

		wiki.addTiddler(makeTier2PluginFields('$:/plugins/slow/p1', 'body-1'));
		// Simulate syncer actively saving the next huge plugin (> delayMs)
		(tw.syncer as unknown as { numTasksInProgress: number }).numTasksInProgress = 1;

		pluginLifecycle.schedulePluginSnapshot(host, 'Saved $:/plugins/slow/p1', '$:/plugins/slow/p1', {
			delayMs: 20,
		});

		// Wait past the initial 20ms debounce while syncer is still busy
		await new Promise((r) => setTimeout(r, 80));
		const pluginsStats = getStats('tiddlypwa-plugins:/wiki/');
		const prematurePuts = pluginsStats.puts.filter((p) => p.store === 'meta' && p.key === 'snapshots').length;
		assertEquals(prematurePuts, 0, 'Snapshot must not fire prematurely while syncer is actively saving');

		// Mark syncer idle and allow the deferred timer to fire
		(tw.syncer as unknown as { numTasksInProgress: number }).numTasksInProgress = 0;
		await new Promise((r) => setTimeout(r, 120));
		const finalPuts = pluginsStats.puts.filter((p) => p.store === 'meta' && p.key === 'snapshots').length;
		assertEquals(finalPuts, 1, 'Coalesced snapshot should fire once syncer becomes idle');
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('concurrent flushLocalWrites calls restore syncer.throttleInterval to original non-zero value', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const { mockIdb, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host, tw } = await createDirectHost(wikiDb);
		const syncer = tw.syncer as unknown as {
			throttleInterval: number;
			numTasksInProgress: number;
			isDirty: () => boolean;
			processTaskQueue: () => void;
		};
		syncer.throttleInterval = 1000;
		let dirty = true;
		syncer.isDirty = () => dirty;
		syncer.processTaskQueue = () => {};

		// Start f1 (timeout 10ms) and f2 (timeout 80ms) while dirty=true so f1 exits first and f2 exits second
		const f1 = syncOrchestrator.flushLocalWrites(host, 10);
		const f2 = syncOrchestrator.flushLocalWrites(host, 80);
		await f1;
		assertEquals(
			syncer.throttleInterval,
			0,
			'throttleInterval must stay 0 while second flushLocalWrites is still active',
		);
		dirty = false;
		await f2;

		assertEquals(
			syncer.throttleInterval,
			1000,
			'Overlapping flushLocalWrites calls must restore syncer.throttleInterval to 1000',
		);
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('capturePluginSnapshot trims oldest snapshots on QuotaExceededError so newest rollback still persists', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const { mockIdb, failPutCounts, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host, wiki } = await createDirectHost(wikiDb);

		wiki.addTiddler(makeTier2PluginFields('$:/plugins/trim/p1', 'v1'));
		await pluginLifecycle.capturePluginSnapshot(host, 'Snap 1');
		wiki.addTiddler(makeTier2PluginFields('$:/plugins/trim/p2', 'v2'));
		await pluginLifecycle.capturePluginSnapshot(host, 'Snap 2');
		assertEquals((await pluginLifecycle.readPluginSnapshots(host)).length, 2);

		// Fail the first meta:snapshots put with QuotaExceededError (simulating 3-snapshot blob over quota,
		// while a trimmed 2-snapshot blob succeeds on retry).
		failPutCounts.set('tiddlypwa-plugins:/wiki/:meta:snapshots', 1);

		wiki.addTiddler(makeTier2PluginFields('$:/plugins/trim/p3', 'v3'));
		await pluginLifecycle.capturePluginSnapshot(host, 'Snap 3');

		assertEquals(failPutCounts.get('tiddlypwa-plugins:/wiki/:meta:snapshots'), 0);
		const after = await pluginLifecycle.readPluginSnapshots(host);
		assertEquals(after.length, 2, 'Expected oldest snapshot to be trimmed on QuotaExceededError');
		assertEquals(after[0].reason, 'Snap 2');
		assertEquals(after[1].reason, 'Snap 3');
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('reconcileBootPluginRecords detects and repairs corrupted ciphertext bytes of identical length', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const { mockIdb, dbs, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host } = await createDirectHost(wikiDb);

		const title = '$:/plugins/corrupt/p1';
		const saved = (await tiddlerStore.saveTiddlerImpl(
			host,
			new MockTiddler(makeTier2PluginFields(title, 'integrity-payload-'.repeat(40))),
		))!;

		// Flip 1 byte in sbct while keeping iv, sbiv, and byteLengths identical
		const corruptedSbct = new Uint8Array(saved.sbct as ArrayBuffer).slice();
		corruptedSbct[0] ^= 0xff;
		await pluginLifecycle.mirrorBootPluginRecord(
			host,
			{ ...saved, sbct: corruptedSbct.buffer },
			title,
			{ skipSnapshot: true },
		);

		const res = await pluginLifecycle.reconcileBootPluginRecords(host, [
			{
				title,
				b64thash: b64encSync(saved.thash as ArrayBuffer),
				record: {
					thash: saved.thash as ArrayBuffer,
					iv: saved.iv as Uint8Array,
					ct: saved.ct as ArrayBuffer,
					sbiv: saved.sbiv as Uint8Array,
					sbct: saved.sbct as ArrayBuffer,
				},
			},
		]);
		assertEquals(res.repairedTitles, [title]);
		const bootRec = dbs
			.get('tiddlypwa-plugins:/wiki/')
			?.get('boot_records')
			?.get(b64encSync(saved.thash as ArrayBuffer)) as { sbct: ArrayBuffer } | undefined;
		assert(bootRec);
		assertEquals(new Uint8Array(bootRec.sbct), new Uint8Array(saved.sbct as ArrayBuffer));
	} finally {
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('26-plugin 8.4 MB bundle (including 3.66 MB plugin) saves, mirrors, coalesces snapshot, and decrypts cleanly', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const origStream = Blob.prototype.stream;
	const { mockIdb, dbs, getStats, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host, wiki, wikiMap } = await createDirectHost(wikiDb);

		// Build 26 plugins totaling ~8.4 MB, with plugin 0 at ~3.66 MB and dense multi-byte UTF-8 across all
		const unitUtf8 = '日本語プラグインデータαβγ🚀✨🔧📦🧩🎨⚡🔥💡🎉ÄÖÜéèêë_0123456789_';
		const makeSizedText = (seed: number, targetChars: number): string => {
			const chunk = `${seed}:${unitUtf8.repeat(4)}\n`;
			const reps = Math.max(1, Math.ceil(targetChars / chunk.length));
			return chunk.repeat(reps).slice(0, targetChars);
		};

		const expectedByTitle = new Map<string, string>();
		let totalChars = 0;
		for (let i = 0; i < 26; i++) {
			const title = `$:/plugins/scrolls/p${i}`;
			// Plugin 0: ~3.66M chars; plugins 1..25: ~190k chars each -> ~8.4M chars total
			const size = i === 0 ? 3_660_000 : 190_000;
			const fields = makeTier2PluginFields(title, makeSizedText(i, size));
			totalChars += fields.text.length;
			expectedByTitle.set(title, fields.text);
			wiki.addTiddler(fields);
		}
		assert(totalChars > 8_300_000, `Expected >8.3M chars total, got ${totalChars}`);

		for (const title of expectedByTitle.keys()) {
			await new Promise<void>((resolve, reject) => {
				tiddlerStore.saveTiddler(host, wiki.getTiddler(title)!, (err) => {
					if (err) reject(err);
					else resolve();
				});
			});
		}
		await pluginLifecycle.flushPendingPluginSnapshot(host);

		const pluginsStats = getStats('tiddlypwa-plugins:/wiki/');
		assertEquals(dbs.get('tiddlypwa-plugins:/wiki/')?.get('boot_records')?.size, 26);
		assertEquals(pluginsStats.puts.filter((p) => p.store === 'meta' && p.key === 'snapshots').length, 1);

		// Simulate chunked browser DecompressionStream during concurrent initialRead
		Blob.prototype.stream = function () {
			const bufPromise = this.arrayBuffer();
			return new ReadableStream<Uint8Array<ArrayBuffer>>({
				async start(controller) {
					const buf = new Uint8Array(await bufPromise);
					const step = 16384;
					for (let off = 0; off < buf.byteLength; off += step) {
						controller.enqueue(buf.slice(off, Math.min(off + step, buf.byteLength)));
						await new Promise((r) => setTimeout(r, 0));
					}
					controller.close();
				},
			});
		};

		wikiMap.clear();
		const ok = await tiddlerStore.initialRead(host);
		assertEquals(ok, true);
		await host.drainPendingWrites();

		for (const [title, expectedText] of expectedByTitle.entries()) {
			const loaded = wikiMap.get(title);
			assert(loaded, `Expected ${title} to load`);
			assertEquals(loaded.fields.text, expectedText, `Text corrupted for ${title}`);
		}
	} finally {
		Blob.prototype.stream = origStream;
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('syncOneUnlocked prunes boot_records and prompts reload on remote Tier-2 plugin deletion', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const origFetch = globalThis.fetch;
	const { mockIdb, dbs, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		const { db: wikiDb } = makeWikiDb();
		const { host, wiki } = await createDirectHost(wikiDb);
		const title = '$:/plugins/remote/deleted-p1';
		const fields = makeTier2PluginFields(title, 'remote-delete-test');
		wiki.addTiddler(fields);
		const saved = (await tiddlerStore.saveTiddlerImpl(host, new MockTiddler(fields)))!;
		await pluginLifecycle.mirrorBootPluginRecord(host, saved, title, { skipSnapshot: true });
		const b64thash = b64encSync(saved.thash as ArrayBuffer);
		assertEquals(dbs.get('tiddlypwa-plugins:/wiki/')?.get('boot_records')?.has(b64thash), true);

		// Mark local record clean so sync_push has nothing to send and sync_pull delivers the remote tombstone
		const tidStore = dbs.get('tiddlypwa:/wiki/')?.get('tiddlers')!;
		const localRec = tidStore.get(b64thash) as Record<string, unknown>;
		localRec.dirty = 0;
		localRec.syncedSeq = 1;

		const extHost = host as unknown as Record<string, unknown>;
		extHost.salt = crypto.getRandomValues(new Uint8Array(32));
		extHost.ackedPatchIds = new Set<string>();
		extHost.deletedQueue = new Set<string>();
		extHost.ensureDeviceRegistered = () => Promise.resolve();
		extHost.ensureInitialKeyEnvelopeUploaded = () => Promise.resolve();
		extHost.buildSignedDeviceHeaders = () => Promise.resolve({});
		extHost.getBlobRecord = () => Promise.resolve(null);
		extHost.putPrimarySyncServer = () => Promise.resolve();
		extHost.isBundledRuntimeTiddler = (_t: string, tid?: MockTiddler) => Boolean(tid?.fields?.['plugin-type']);

		globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body || '{}')) as { op?: string };
			if (body.op === 'sync_pull') {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							appEtag: null,
							headSeq: 2,
							nextSeq: 2,
							hasMore: false,
							resetRequired: false,
							changes: [
								{
									thash: b64thash,
									iv: null,
									ct: null,
									sbiv: null,
									sbct: null,
									hasBlob: false,
									blobSize: 0,
									mtime: new Date(Date.now() + 5000).toISOString(),
									deleted: true,
									serverSeq: 2,
								},
							],
						}),
						{ status: 200, headers: { 'Content-Type': 'application/json' } },
					),
				);
			}
			return Promise.resolve(
				new Response(JSON.stringify({ committed: [], conflicts: [], headSeq: 2 }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				}),
			);
		}) as typeof fetch;

		await syncOrchestrator.syncOneUnlocked(
			host,
			null,
			{ url: 'https://sync.example/tid.dly', token: 'tok', lastSeq: 1, lastSync: new Date() },
			false,
		);

		assertEquals(
			dbs.get('tiddlypwa-plugins:/wiki/')?.get('boot_records')?.has(b64thash),
			false,
			'Remotely deleted Tier-2 plugin must be removed from boot_records immediately',
		);
		assertEquals(wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'yes');
		assertEquals(wiki.getTiddlerText('$:/status/TiddlyPWAPluginUpdatePending'), 'yes');
	} finally {
		globalThis.fetch = origFetch;
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});

Deno.test('syncOneUnlocked inbound bulk pull of mixed large UTF-8 plugins mirrors only Tier-2 without corruption', async () => {
	const origIdb = (globalThis as Record<string, unknown>).indexedDB;
	const origFetch = globalThis.fetch;
	const origStream = Blob.prototype.stream;
	const { mockIdb, dbs, makeWikiDb } = createMockIndexedDB();
	(globalThis as Record<string, unknown>).indexedDB = mockIdb;
	try {
		// Encrypt 8 large multi-byte UTF-8 Tier-2 plugins, 1 Tier-1 theme, and 1 $:/temp/info-plugin using Device A
		const { db: dbA } = makeWikiDb('tiddlypwa:/wiki-a/');
		const { host: hostA } = await createDirectHost(dbA);

		const alphabet = Array.from('日日本語のプラグインαβγ🚀✨🔧📦🧩🎨⚡🔥💡🎉ÄÖÜéèêë');
		const makeUtf8 = (seed: number, len: number): string => {
			let s = seed >>> 0;
			let out = 'z'.repeat(seed % 4);
			for (let i = 0; i < len; i++) {
				s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
				out += alphabet[s % alphabet.length];
			}
			return out;
		};

		const wireChanges: Array<Record<string, unknown>> = [];
		const expectedTier2ByHash = new Map<string, { title: string; text: string }>();
		let seq = 1;

		for (let i = 0; i < 8; i++) {
			const title = `$:/plugins/remote/utf8-p${i}`;
			const payload = makeUtf8(i + 401, 18000);
			const fields = makeTier2PluginFields(title, payload);
			const rec = (await tiddlerStore.saveTiddlerImpl(hostA, new MockTiddler(fields)))!;
			const b64thash = b64encSync(rec.thash as ArrayBuffer);
			expectedTier2ByHash.set(b64thash, { title, text: fields.text });
			wireChanges.push({
				thash: b64thash,
				iv: b64encSync(rec.iv as ArrayBuffer),
				ct: b64encSync(rec.ct as ArrayBuffer),
				sbiv: b64encSync(rec.sbiv as ArrayBuffer),
				sbct: b64encSync(rec.sbct as ArrayBuffer),
				hasBlob: true,
				blobSize: (rec.sbct as ArrayBuffer).byteLength,
				mtime: new Date(Date.now() + seq * 10).toISOString(),
				deleted: false,
				serverSeq: seq++,
			});
		}

		// Add a Tier-1 live theme and $:/temp/info-plugin (neither should enter boot_records)
		const themeFields: Record<string, string> = {
			title: '$:/themes/remote/live-theme',
			type: 'application/json',
			'plugin-type': 'theme',
			version: '1.0.0',
			text: JSON.stringify({
				tiddlers: {
					'$:/themes/remote/live-theme/styles.css': {
						type: 'text/css',
						text: '.theme-accent { color: #38bdf8; } /* ' + makeUtf8(501, 2000) + ' */',
					},
				},
			}),
		};
		const infoFields: Record<string, string> = {
			title: '$:/temp/info-plugin',
			type: 'application/json',
			'plugin-type': 'info',
			text: JSON.stringify({ tiddlers: { '$:/info/url/full': { text: 'https://example.test/' } } }),
		};
		for (const extra of [themeFields, infoFields]) {
			const rec = (await tiddlerStore.saveTiddlerImpl(hostA, new MockTiddler(extra)))!;
			wireChanges.push({
				thash: b64encSync(rec.thash as ArrayBuffer),
				iv: b64encSync(rec.iv as ArrayBuffer),
				ct: b64encSync(rec.ct as ArrayBuffer),
				sbiv: rec.sbiv ? b64encSync(rec.sbiv as ArrayBuffer) : null,
				sbct: rec.sbct ? b64encSync(rec.sbct as ArrayBuffer) : null,
				hasBlob: Boolean(rec.sbct),
				blobSize: rec.sbct ? (rec.sbct as ArrayBuffer).byteLength : 0,
				mtime: new Date(Date.now() + seq * 10).toISOString(),
				deleted: false,
				serverSeq: seq++,
			});
		}

		// Set up Device B sharing the same encryption keys (same wiki) pulling all 10 records concurrently
		const { db: dbB } = makeWikiDb('tiddlypwa:/wiki/');
		const { host: hostB, wiki: wikiB } = await createDirectHost(dbB);
		hostB.enckeys = hostA.enckeys;
		hostB.mackey = hostA.mackey;
		hostB.basebits = hostA.basebits;
		hostB.enckey = hostA.enckey;
		hostB.titlehash = hostA.titlehash;

		const extB = hostB as unknown as Record<string, unknown>;
		extB.salt = crypto.getRandomValues(new Uint8Array(32));
		extB.ackedPatchIds = new Set<string>();
		extB.deletedQueue = new Set<string>();
		extB.ensureDeviceRegistered = () => Promise.resolve();
		extB.ensureInitialKeyEnvelopeUploaded = () => Promise.resolve();
		extB.buildSignedDeviceHeaders = () => Promise.resolve({});
		extB.getBlobRecord = () => Promise.resolve(null);
		extB.putPrimarySyncServer = () => Promise.resolve();
		extB.isBundledRuntimeTiddler = () => false;
		extB.parseEncryptedTiddler = (
			rec: { thash: ArrayBuffer | ArrayBufferView; iv: Uint8Array | ArrayBuffer; ct: ArrayBuffer | Uint8Array },
		) => tiddlerStore.parseEncryptedTiddler(hostB, rec);
		extB.decryptRawTiddler = (
			rec: Record<string, unknown> | null | undefined,
			opts?: { registerForTitle?: boolean },
		) => tiddlerStore.decryptRawTiddler(hostB, rec, opts);
		extB.shouldLazyLoadRecord = () => false;
		extB.releaseBlobForTitle = () => {};
		extB.bindBlobTitle = () => {};
		extB.checkDraftCollision = () => {};

		// Force multi-chunk async streaming during inbound applyWireChanges (concurrency: 8)
		Blob.prototype.stream = function () {
			const bufPromise = this.arrayBuffer();
			return new ReadableStream<Uint8Array<ArrayBuffer>>({
				async start(controller) {
					const buf = new Uint8Array(await bufPromise);
					for (let off = 0; off < buf.byteLength; off += 4096) {
						controller.enqueue(buf.slice(off, Math.min(off + 4096, buf.byteLength)));
						await new Promise((r) => setTimeout(r, 0));
					}
					controller.close();
				},
			});
		};

		globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body || '{}')) as { op?: string };
			if (body.op === 'sync_pull') {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							appEtag: null,
							headSeq: seq - 1,
							nextSeq: seq - 1,
							hasMore: false,
							resetRequired: false,
							changes: wireChanges,
						}),
						{ status: 200, headers: { 'Content-Type': 'application/json' } },
					),
				);
			}
			return Promise.resolve(
				new Response(JSON.stringify({ committed: [], conflicts: [], headSeq: seq - 1 }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				}),
			);
		}) as typeof fetch;

		await syncOrchestrator.syncOneUnlocked(
			hostB,
			null,
			{ url: 'https://sync.example/tid.dly', token: 'tok', lastSeq: 0, lastSync: new Date(0) },
			false,
		);

		const bootStore = dbs.get('tiddlypwa-plugins:/wiki/')?.get('boot_records')!;
		assertEquals(
			bootStore.size,
			8,
			'Only the 8 Tier-2 JS plugins must be mirrored to boot_records (not Tier-1 themes or $:/temp/info-plugin)',
		);
		assertEquals(wikiB.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'yes');
		assertEquals(wikiB.getTiddlerText('$:/status/TiddlyPWAPluginUpdatePending'), 'yes');
		assertEquals(wikiB.getTiddler('$:/themes/remote/live-theme')?.fields.text, themeFields.text);

		// Verify every mirrored boot record decrypts bit-for-bit identically when decoded concurrently
		const bootEntries = Array.from(bootStore.entries());
		const decryptedBoot = await Promise.all(
			bootEntries.map(async ([b64thash, raw]) => {
				const rec = raw as {
					thash: Uint8Array<ArrayBuffer>;
					iv: Uint8Array<ArrayBuffer>;
					ct: Uint8Array<ArrayBuffer>;
					sbiv: Uint8Array<ArrayBuffer>;
					sbct: Uint8Array<ArrayBuffer>;
				};
				const key = hostB.enckey(rec.thash);
				const metaBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, key, rec.ct);
				const meta = JSON.parse((await decodeData(metaBuf)) || '{}') as Record<string, string>;
				const bodyBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.sbiv }, key, rec.sbct);
				const bodyText = (await decodeData(bodyBuf)) || '';
				return { b64thash, title: meta.title, text: bodyText };
			}),
		);
		for (const item of decryptedBoot) {
			const expected = expectedTier2ByHash.get(item.b64thash)!;
			assert(expected, `Unexpected boot record ${item.title}`);
			assertEquals(item.title, expected.title);
			assertEquals(item.text, expected.text, `Inbound mirrored plugin ${item.title} corrupted`);
		}
	} finally {
		Blob.prototype.stream = origStream;
		globalThis.fetch = origFetch;
		(globalThis as Record<string, unknown>).indexedDB = origIdb;
		setTw(null);
	}
});
