/// <reference lib="dom" />
import { assert, assertEquals } from '@std/assert';
import * as encodingMod from '../../src/client/shared/encoding.ts';
import {
	SseClient,
	TabCoordinator,
	type TabCoordinatorOptions as RealTabCoordinatorOptions,
} from '../../src/client/sync/tab-coord.ts';

const mainSource = Deno.readTextFileSync('./output/plugins/tiddlypwa/main.js');

interface EncodingExports {
	b64enc(buf: ArrayBuffer | ArrayBufferView): Promise<string>;
	[key: string]: unknown;
}

interface TabCoordEvent {
	type: 'tiddlers-updated' | 'sync-status' | 'vault-locked' | 'conflicts-updated';
	titles?: string[];
	deletedTitles?: string[];
	status?: string;
	state?: string;
	origin?: string;
}

interface SseEventPayload {
	event: string;
	data?: unknown;
	rev?: number;
	origin?: string;
}

interface SseClientOptions {
	url: string;
	getHeaders: () => Record<string, string> | Promise<Record<string, string>>;
	clientId: string;
	onEvent: (evt: SseEventPayload) => void;
	onStateChange: (state: 'connecting' | 'connected' | 'disconnected' | 'paused') => void;
}

interface SseClientInstance {
	connect: () => void;
	disconnect: () => void;
}

interface TabCoordinatorOptions {
	wikiId: string;
	clientId: string;
}

interface TabCoordinatorInstance {
	startLeaderLoop: (onBecomeLeader: () => void, onLoseLeader: () => void) => void;
	stopLeaderLoop: () => void;
	withSyncLock: <T>(fn: () => Promise<T>) => Promise<T>;
	broadcast: (event: TabCoordEvent) => void;
	subscribe: (handler: (event: TabCoordEvent) => void) => () => void;
	close: () => void;
}

interface TabCoordModule {
	TabCoordinator: new (opts: TabCoordinatorOptions) => TabCoordinatorInstance;
	SseClient: new (opts: SseClientOptions) => SseClientInstance;
	parseSseEvents?: (chunk: string) => SseEventPayload[];
}

interface IdbRequest<T = unknown> {
	result?: T;
	onsuccess?: (evt: { target: IdbRequest<T> }) => void;
}

interface IdbCursor {
	key: string | number;
	value: unknown;
	continue: () => void;
	update: (nv: unknown) => void;
}

interface IdbObjectStore {
	get: (k: unknown) => IdbRequest<unknown>;
	getAll: () => IdbRequest<unknown[]>;
	put: (v: unknown, k?: unknown) => IdbRequest<string | number>;
	delete: (k: unknown) => IdbRequest<undefined>;
	openCursor: () => IdbRequest<IdbCursor | null>;
}

interface IdbTransaction {
	oncomplete?: (evt: { target: IdbTransaction }) => void;
	objectStore: () => IdbObjectStore;
}

interface MockIdbDatabase {
	transaction: (names: string | string[]) => IdbTransaction;
	close: () => void;
}

interface TiddlerRecord {
	thash: ArrayBuffer | Uint8Array;
	mtime: Date;
	[key: string]: unknown;
}

interface MockClassListElement {
	classList?: {
		add?: (cls: string) => void;
		remove?: (cls: string) => void;
	};
}

interface SyncServerConfig {
	url: string;
	token: string;
	lastSeq?: number;
	lastSync: Date;
}

interface SyncStatusOptions {
	syncing: boolean;
	serverCount: number;
	unsyncedCount: number;
	error?: string;
}

interface WatcherPatchEntry {
	patchId: string;
	patch: {
		createTiddler?: { title: string; text: string };
	};
}

interface MockAdaptor {
	db: MockIdbDatabase;
	browserToken: string;
	salt: Uint8Array;
	ready?: boolean;
	storyListHash?: ArrayBuffer | Uint8Array;
	tiddlersInFile?: Set<string>;
	ackedPatchIds: Set<string>;
	modifiedQueue: Set<string>;
	deletedQueue: Set<string>;
	tabCoord?: TabCoordinatorInstance | null;
	sseClient?: SseClientInstance | null;
	isRealtimeLeader?: boolean;
	isReady: () => boolean;
	deriveKeysFromBasebits: (buf: ArrayBuffer) => Promise<void>;
	titlehash: (title: string) => Promise<ArrayBuffer | Uint8Array>;
	_saveTiddler: (tiddler: unknown) => Promise<unknown>;
	_deleteTiddler: (title: string) => Promise<unknown>;
	_syncOneUnlocked: (server: SyncServerConfig, full: boolean) => Promise<{ lastSeq: number; lastSync: Date }>;
	sync: (all?: boolean) => Promise<void> | undefined;
	backgroundSync: () => void;
	startRealtimeMonitor: () => void;
	stopRealtimeMonitor: (reasonState?: string) => void;
	ensureTabCoordinator: () => TabCoordinatorInstance | null;
	broadcastTabEvent: (evt: TabCoordEvent) => boolean;
	buildSseUrl: (server: SyncServerConfig) => string;
	initialRead: () => Promise<boolean>;
	applyPendingWatcherPatches: (patches: WatcherPatchEntry[]) => Promise<void>;
	updateSyncUiStatus: (opts: SyncStatusOptions) => void;
}

interface MainExports {
	adaptorClass: new (opts: { wiki: unknown }) => MockAdaptor;
}

interface SyncChangePayload {
	thash: string;
	baseMtime?: string | null;
}

interface SyncRequestBody {
	clientChanges: SyncChangePayload[];
}

interface HarnessOptions {
	browserToken?: string;
	tabCoordMod?: TabCoordModule;
	sharedLocks?: Map<string, Promise<void>>;
	sharedChannels?: Map<string, Set<(msg: unknown) => void>>;
}

function createSharedLockRequester(locksMap: Map<string, Promise<void>>) {
	return async <T>(name: string, fn: (lock: Record<string, never>) => Promise<T>): Promise<T> => {
		const prev = locksMap.get(name) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chained = prev.then(() => next);
		locksMap.set(name, chained);
		await prev;
		try {
			return await fn({});
		} finally {
			release();
			if (locksMap.get(name) === chained) {
				locksMap.delete(name);
			}
		}
	};
}

function createMockTabCoordMod(
	locksMap: Map<string, Promise<void>>,
	channelsMap: Map<string, Set<(msg: unknown) => void>>,
	capturedSseClients?: Array<{ opts: SseClientOptions; connected: boolean }>,
): TabCoordModule {
	const requestLock = createSharedLockRequester(locksMap);

	class MockTabCoordinator implements TabCoordinatorInstance {
		wikiId: string;
		clientId: string;
		private handlers = new Set<(event: TabCoordEvent) => void>();
		private channelName: string;
		private channelListener: (msg: unknown) => void;
		private leaderActive = false;

		constructor(opts: TabCoordinatorOptions) {
			this.wikiId = opts.wikiId;
			this.clientId = opts.clientId;
			this.channelName = `tiddlypwa:${opts.wikiId}`;
			let listeners = channelsMap.get(this.channelName);
			if (!listeners) {
				listeners = new Set();
				channelsMap.set(this.channelName, listeners);
			}
			this.channelListener = (msg: unknown) => {
				const evt = msg as TabCoordEvent;
				if (evt.origin && this.clientId && evt.origin === this.clientId) return;
				for (const h of this.handlers) {
					h(evt);
				}
			};
			listeners.add(this.channelListener);
		}

		startLeaderLoop(onBecomeLeader: () => void, _onLoseLeader: () => void): void {
			if (this.leaderActive) return;
			this.leaderActive = true;
			queueMicrotask(() => {
				if (this.leaderActive) onBecomeLeader();
			});
		}

		stopLeaderLoop(): void {
			this.leaderActive = false;
		}

		withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
			return requestLock(`tiddlypwa-sync:${this.wikiId}`, () => fn());
		}

		broadcast(event: TabCoordEvent): void {
			const listeners = channelsMap.get(this.channelName);
			if (!listeners) return;
			const payload: TabCoordEvent = { ...event, origin: event.origin ?? this.clientId };
			for (const listener of listeners) {
				if (listener !== this.channelListener) {
					listener(payload);
				}
			}
		}

		subscribe(handler: (event: TabCoordEvent) => void): () => void {
			this.handlers.add(handler);
			return () => {
				this.handlers.delete(handler);
			};
		}

		close(): void {
			this.leaderActive = false;
			this.handlers.clear();
			channelsMap.get(this.channelName)?.delete(this.channelListener);
		}
	}

	class MockSseClient implements SseClientInstance {
		private record: { opts: SseClientOptions; connected: boolean };

		constructor(opts: SseClientOptions) {
			this.record = { opts, connected: false };
			capturedSseClients?.push(this.record);
		}

		connect(): void {
			this.record.connected = true;
			this.record.opts.onStateChange('connected');
		}

		disconnect(): void {
			this.record.connected = false;
		}
	}

	return {
		TabCoordinator: MockTabCoordinator,
		SseClient: MockSseClient,
	};
}

function createHarness(options: HarnessOptions = {}) {
	const encMod: { exports: Partial<EncodingExports> } = { exports: encodingMod as unknown as Partial<EncodingExports> };
	const locksMap = options.sharedLocks ?? new Map<string, Promise<void>>();
	const channelsMap = options.sharedChannels ?? new Map<string, Set<(msg: unknown) => void>>();
	const syncFromServerCalls: number[] = [];
	const wikiChangeListeners: Array<(changes: Record<string, { modified?: boolean; deleted?: boolean }>) => void> = [];

	const tiddlersStore = new Map<string, TiddlerRecord>();
	const syncServersStore = new Map<number, Record<string, unknown>>();
	const metadataStore = new Map<string, unknown>();
	const toIdbKey = (k: unknown): string => {
		if (k instanceof ArrayBuffer) return new Uint8Array(k).join(',');
		if (ArrayBuffer.isView(k)) return new Uint8Array(k.buffer, k.byteOffset, k.byteLength).join(',');
		return String(k);
	};
	const storeFor = (name: string): Map<string | number, unknown> => {
		if (name === 'tiddlers') return tiddlersStore as unknown as Map<string | number, unknown>;
		if (name === 'syncserver' || name === 'syncservers') {
			return syncServersStore as unknown as Map<string | number, unknown>;
		}
		return metadataStore as unknown as Map<string | number, unknown>;
	};
	const makeReq = <T>(val: T): IdbRequest<T> => {
		const req: IdbRequest<T> = { result: val };
		queueMicrotask(() => req.onsuccess?.({ target: req }));
		return req;
	};
	const mockDb: MockIdbDatabase = {
		transaction: (names: string | string[]) => {
			const storeName = Array.isArray(names) ? names[0] : names;
			const map = storeFor(storeName);
			const isServerStore = storeName === 'syncserver' || storeName === 'syncservers';
			const txn: IdbTransaction = {
				objectStore: () => ({
					get: (k: unknown) => {
						const sk = k as string | number;
						return makeReq(map.get(isServerStore ? (map.has(sk) ? sk : 1) : toIdbKey(k)));
					},
					getAll: () => makeReq([...map.values()]),
					put: (v: unknown, k?: unknown) => {
						const record = (v && typeof v === 'object') ? v as Record<string, unknown> : null;
						const key = isServerStore
							? (k !== undefined ? (k as string | number) : 'primary')
							: toIdbKey(k ?? record?.thash);
						map.set(key, v);
						return makeReq(key);
					},
					delete: (k: unknown) => {
						map.delete(isServerStore ? (k as string | number) : toIdbKey(k));
						return makeReq(undefined);
					},
					openCursor: () => {
						const req: IdbRequest<IdbCursor | null> = {};
						const entries = [...map.entries()];
						let idx = 0;
						const step = () => {
							if (idx >= entries.length) {
								req.result = null;
								req.onsuccess?.({ target: req });
								return;
							}
							const [k, v] = entries[idx++];
							req.result = {
								key: k,
								value: v,
								continue: () => queueMicrotask(step),
								update: (nv: unknown) => map.set(k, nv),
							};
							req.onsuccess?.({ target: req });
						};
						queueMicrotask(step);
						return req;
					},
				}),
			};
			queueMicrotask(() => txn.oncomplete?.({ target: txn }));
			return txn;
		},
		close() {},
	};

	class MockTiddler {
		fields: Record<string, unknown>;
		constructor(fields: Record<string, unknown>) {
			this.fields = { ...fields };
		}
		getFieldString(name: string) {
			const v = this.fields[name];
			if (v === undefined || v === null) return '';
			if (Array.isArray(v)) return v.join(' ');
			return String(v);
		}
		isDraft() {
			return Boolean(this.fields['draft.of']);
		}
	}

	const wikiMap = new Map<string, { fields: Record<string, unknown> }>();
	const statusHistory: Array<{ title: string; text: string }> = [];
	const deletedTiddlers: string[] = [];

	const $tw = {
		browser: true,
		__update_tiddlypwa_manifest__: () => {},
		Tiddler: MockTiddler,
		config: { contentTypeInfo: { 'text/vnd.tiddlywiki': { encoding: 'utf8' } } },
		utils: {
			Logger: class {
				log() {}
				alert() {}
			},
			domMaker: () => ({
				children: [],
				style: {},
				setAttribute() {},
				appendChild() {},
				insertBefore() {},
				removeChild() {},
				querySelector: () => null,
				querySelectorAll: () => [],
			}),
			addClass: (el: MockClassListElement | null | undefined, cls: string) => el?.classList?.add?.(cls),
			removeClass: (el: MockClassListElement | null | undefined, cls: string) => el?.classList?.remove?.(cls),
			toggleClass() {},
			htmlEncode: (s: string) => String(s),
			parseStringArray: (v: unknown) => Array.isArray(v) ? v : typeof v === 'string' && v ? v.split(' ') : [],
			getPassword: () => '',
		},
		hooks: { invokeHook: () => {} },
		syncer: {
			tiddlerInfo: {} as Record<string, Record<string, unknown>>,
			storeTiddler: (f: Record<string, unknown>) => wikiMap.set(String(f.title), new MockTiddler(f)),
			syncFromServer: () => {
				syncFromServerCalls.push(Date.now());
			},
			updateDirtyStatus: () => {},
			processTaskQueue: () => {},
		},
		wiki: {
			addEventListener(type: string, fn: (changes: Record<string, { modified?: boolean; deleted?: boolean }>) => void) {
				if (type === 'change') wikiChangeListeners.push(fn);
			},
			getTiddler: (t: string) => wikiMap.get(t),
			isBinaryTiddler: () => false,
			tiddlerExists: (t: string) => wikiMap.has(t),
			isShadowTiddler: () => false,
			addTiddler: (t: MockTiddler | Record<string, unknown>) => {
				const fields = t instanceof MockTiddler ? t.fields : t;
				const title = String(fields.title);
				wikiMap.set(title, new MockTiddler(fields));
				if (title.startsWith('$:/status/TiddlyPWA')) {
					statusHistory.push({ title, text: String(fields.text ?? '') });
				}
				for (const listener of wikiChangeListeners) {
					listener({ [title]: { modified: true } });
				}
			},
			deleteTiddler: (t: string) => {
				deletedTiddlers.push(t);
				wikiMap.delete(t);
			},
			getTiddlers: () => [...wikiMap.keys()],
			getTiddlersWithTag: (tag: string) =>
				[...wikiMap.values()].filter((t) => Array.isArray(t.fields.tags) && t.fields.tags.includes(tag)).map((t) =>
					String(t.fields.title)
				),
			filterTiddlers: () => [],
			allTitles: () => [...wikiMap.keys()],
			getTiddlerText: (t: string, d = '') => {
				const found = wikiMap.get(t);
				return found && found.fields.text !== undefined ? String(found.fields.text) : d;
			},
			getTiddlerData: () => ({}),
		},
		rootWidget: { addEventListener() {} },
		modules: { titles: {} },
	};

	const bodyClasses = new Set<string>();
	const _document = {
		body: {
			classList: {
				add: (c: string) => bodyClasses.add(c),
				remove: (c: string) => bodyClasses.delete(c),
			},
		},
		addEventListener() {},
		querySelector: () => null,
	};
	const _window = { addEventListener() {} };
	const _navigator = {
		onLine: true,
		locks: {
			request: createSharedLockRequester(locksMap),
		},
	};
	const _location = new URL('https://example.com/half/app.html');
	class MockBroadcastChannel {
		name: string;
		onmessage: ((evt: { data: unknown }) => void) | null = null;
		private listener: (msg: unknown) => void;

		constructor(name: string) {
			this.name = name;
			let set = channelsMap.get(name);
			if (!set) {
				set = new Set();
				channelsMap.set(name, set);
			}
			this.listener = (msg: unknown) => {
				this.onmessage?.({ data: msg });
			};
			set.add(this.listener);
		}

		postMessage(msg: unknown) {
			const set = channelsMap.get(this.name);
			if (!set) return;
			for (const listener of set) {
				if (listener !== this.listener) {
					listener(msg);
				}
			}
		}

		close() {
			channelsMap.get(this.name)?.delete(this.listener);
		}
	}

	let resolvedTabCoordMod: TabCoordModule;
	if (options.tabCoordMod) {
		resolvedTabCoordMod = options.tabCoordMod;
	} else {
		class BoundTabCoordinator extends TabCoordinator {
			constructor(opts: RealTabCoordinatorOptions) {
				super({
					...opts,
					locks: opts.locks !== undefined
						? opts.locks
						: (_navigator.locks as unknown as RealTabCoordinatorOptions['locks']),
					BroadcastChannelImpl: opts.BroadcastChannelImpl !== undefined
						? opts.BroadcastChannelImpl
						: (MockBroadcastChannel as unknown as RealTabCoordinatorOptions['BroadcastChannelImpl']),
				});
			}
		}
		resolvedTabCoordMod = {
			TabCoordinator: BoundTabCoordinator,
			SseClient,
		} as unknown as TabCoordModule;
	}

	const mainMod: { exports: Partial<MainExports> } = { exports: {} };
	new Function(
		'$tw',
		'require',
		'document',
		'window',
		'navigator',
		'location',
		'BroadcastChannel',
		'indexedDB',
		'exports',
		mainSource,
	)(
		$tw,
		(id: string) => {
			if (id.endsWith('/argon2ian.js')) return { ArgonWorker: class {} };
			if (id.endsWith('/bootstrap.js')) return { BootstrapModal: class {} };
			if (id.endsWith('/tab_coord.js')) return resolvedTabCoordMod;
			return {};
		},
		{ ..._document, location: _location },
		_window,
		_navigator,
		_location,
		MockBroadcastChannel,
		{ open: () => ({}) },
		mainMod.exports,
	);

	const adaptor = new mainMod.exports.adaptorClass!({ wiki: $tw.wiki });
	adaptor.db = mockDb;
	adaptor.browserToken = options.browserToken ?? 'browser-1';
	adaptor.salt = new Uint8Array(16).fill(7);
	return {
		adaptor,
		enc: encMod.exports as EncodingExports,
		$tw,
		wikiMap,
		tiddlersStore,
		syncServersStore,
		bodyClasses,
		statusHistory,
		deletedTiddlers,
		syncFromServerCalls,
		_navigator,
	};
}

async function initCrypto(adaptor: MockAdaptor) {
	const raw = new Uint8Array(32).fill(5);
	await adaptor.deriveKeysFromBasebits(raw.buffer);
}

Deno.test('Sync v2: tracks dirty bit, sends explicit baseSeq: null on new tiddler, and advances syncedSeq cleanly', async () => {
	const { adaptor, $tw, tiddlersStore, enc } = createHarness();
	await initCrypto(adaptor);
	adaptor.storyListHash = await adaptor.titlehash('$:/StoryList');

	const server = { url: 'https://s1.example.com/tid.dly', token: 'token-s1', lastSeq: 0, lastSync: new Date(0) };

	await adaptor._saveTiddler(
		new $tw.Tiddler({
			title: 'SyncV2Note',
			text: 'hello',
			tags: [],
		}),
	);
	const rawRec = [...tiddlersStore.values()][0] as unknown as Record<string, unknown>;
	const localMtimeMs = (rawRec.mtime as Date).getTime();
	const thashB64 = await enc.b64enc(rawRec.thash as ArrayBuffer);

	const sentOps: Array<Record<string, unknown>> = [];
	const origFetch = globalThis.fetch;
	let seq = 0;
	globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
		const rawBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
		if (rawBody.op === 'device_register') {
			return Promise.resolve(
				new Response(JSON.stringify({ ok: true, deviceId: rawBody.deviceId, requireDeviceAuth: true }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
			);
		}
		sentOps.push(rawBody);
		if (rawBody.op === 'sync_push') {
			const changesList = (rawBody.changes as Array<{ thash: string }>) || [];
			const committed = changesList.map((c) => ({
				thash: c.thash,
				mtime: new Date(localMtimeMs - 5000).toISOString(),
				serverSeq: ++seq,
			}));
			return Promise.resolve(
				new Response(JSON.stringify({ committed, conflicts: [], headSeq: seq }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
			);
		}
		return Promise.resolve(
			new Response(
				JSON.stringify({
					appEtag: null,
					headSeq: seq,
					nextSeq: seq,
					hasMore: false,
					resetRequired: false,
					changes: [],
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			),
		);
	}) as typeof fetch;

	try {
		const res1 = await adaptor._syncOneUnlocked(server, false);
		const push1 = sentOps.find((o) => o.op === 'sync_push') as
			| { changes: Array<{ baseSeq: number | null }> }
			| undefined;
		assert(push1, 'first sync must issue sync_push');
		assertEquals(push1.changes[0].baseSeq, null);
		const afterSync1 = [...tiddlersStore.values()][0] as unknown as Record<string, unknown>;
		assert((afterSync1.mtime as Date).getTime() >= localMtimeMs, 'Slower server clock must not lower local mtime');
		assertEquals(afterSync1.dirty, 0);
		assertEquals(afterSync1.syncedSeq, 1);
		assertEquals(res1.lastSeq, 1);

		// Re-syncing sees NO dirty changes and skips sync_push
		sentOps.length = 0;
		await adaptor._syncOneUnlocked({ ...server, lastSeq: 1 }, false);
		assertEquals(sentOps.filter((o) => o.op === 'sync_push').length, 0);
		assertEquals(sentOps.filter((o) => o.op === 'sync_pull').length, 1);
	} finally {
		globalThis.fetch = origFetch;
	}
	assertEquals(thashB64.length > 0, true);
});

Deno.test('P2-6 & P1-4: Tombstone keeps bundled app tiddler deleted across initialRead without deleting bundled plugins or triggering syncer delete', async () => {
	const { adaptor, wikiMap, deletedTiddlers, $tw } = createHarness();
	await initCrypto(adaptor);
	wikiMap.set('BundledDoc', { fields: { title: 'BundledDoc', text: 'bundled' } });
	wikiMap.set('$:/plugins/mblackman/media-importer', {
		fields: {
			title: '$:/plugins/mblackman/media-importer',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: '{"tiddlers":{}}',
		},
	});
	wikiMap.set('$:/themes/tiddlywiki/vanilla', {
		fields: {
			title: '$:/themes/tiddlywiki/vanilla',
			type: 'application/json',
			'plugin-type': 'theme',
			text: '{"tiddlers":{}}',
		},
	});
	wikiMap.set('$:/custom/macro.js', {
		fields: {
			title: '$:/custom/macro.js',
			type: 'application/javascript',
			'module-type': 'macro',
			text: 'exports.name = "x";',
		},
	});
	wikiMap.set('$:/core', {
		fields: { title: '$:/core', type: 'application/json', 'plugin-type': 'plugin', text: '{}' },
	});
	adaptor.tiddlersInFile = new Set([
		'BundledDoc',
		'$:/plugins/mblackman/media-importer',
		'$:/themes/tiddlywiki/vanilla',
		'$:/custom/macro.js',
		'$:/core',
	]);
	$tw.syncer.tiddlerInfo['BundledDoc'] = { changeCount: 0 };

	// Store stale tombstones in IDB for both a bundled doc and bundled plugins/modules
	await adaptor._deleteTiddler('BundledDoc');
	await adaptor._deleteTiddler('$:/plugins/mblackman/media-importer');
	await adaptor._deleteTiddler('$:/themes/tiddlywiki/vanilla');
	await adaptor._deleteTiddler('$:/custom/macro.js');
	await adaptor._deleteTiddler('$:/core');

	const ok = await adaptor.initialRead();
	assertEquals(ok, true);
	// Non-plugin bundled doc is removed silently (tiddlerInfo cleared so syncer does not re-delete/alert)
	assert(deletedTiddlers.includes('BundledDoc'));
	assertEquals(wikiMap.has('BundledDoc'), false);
	assertEquals('BundledDoc' in $tw.syncer.tiddlerInfo, false);
	// Bundled plugins, themes, JS modules, and $:/core must NOT be deleted by stale tombstones
	assertEquals(wikiMap.has('$:/plugins/mblackman/media-importer'), true);
	assertEquals(wikiMap.has('$:/themes/tiddlywiki/vanilla'), true);
	assertEquals(wikiMap.has('$:/custom/macro.js'), true);
	assertEquals(wikiMap.has('$:/core'), true);

	// Watcher patch durability: if _saveTiddler fails, patchId must NOT enter ackedPatchIds
	adaptor._saveTiddler = () => Promise.reject(new Error('IDB QuotaExceededError'));
	await adaptor.applyPendingWatcherPatches([
		{
			patchId: 'patch-fail-1',
			patch: { createTiddler: { title: 'WatcherCreated', text: 'x' } },
		},
	]);
	assertEquals(adaptor.ackedPatchIds.has('patch-fail-1'), false);
});

Deno.test('P1-9: updateSyncUiStatus surfaces local-only, offline, dirty, error, syncing, and synced states', () => {
	const { adaptor, wikiMap, bodyClasses, _navigator } = createHarness();
	adaptor.updateSyncUiStatus({ syncing: false, serverCount: 0, unsyncedCount: 0 });
	assertEquals(wikiMap.get('$:/status/TiddlyPWASyncState')?.fields.text, 'local-only');
	assert(bodyClasses.has('tiddlypwa-sync-state-local-only'));

	_navigator.onLine = false;
	adaptor.updateSyncUiStatus({ syncing: false, serverCount: 1, unsyncedCount: 2 });
	assertEquals(wikiMap.get('$:/status/TiddlyPWASyncState')?.fields.text, 'offline');
	assertEquals(wikiMap.get('$:/status/TiddlyPWAUnsyncedCount')?.fields.text, '2');

	_navigator.onLine = true;
	adaptor.updateSyncUiStatus({ syncing: false, serverCount: 1, unsyncedCount: 1, error: 'HTTP 503' });
	assertEquals(wikiMap.get('$:/status/TiddlyPWASyncState')?.fields.text, 'error');
	assertEquals(wikiMap.get('$:/status/TiddlyPWALastSyncError')?.fields.text, 'HTTP 503');

	// Local save while previous error remains set preserves error indicator
	adaptor.updateSyncUiStatus({ syncing: false, serverCount: 1, unsyncedCount: 2 });
	assertEquals(wikiMap.get('$:/status/TiddlyPWASyncState')?.fields.text, 'error');

	// Successful sync retry clears error even if offline edits remain pending
	adaptor.updateSyncUiStatus({ syncing: false, serverCount: 1, unsyncedCount: 3, error: '' });
	assertEquals(wikiMap.get('$:/status/TiddlyPWASyncState')?.fields.text, 'dirty');

	adaptor.updateSyncUiStatus({ syncing: false, serverCount: 1, unsyncedCount: 0, error: '' });
	assertEquals(wikiMap.get('$:/status/TiddlyPWASyncState')?.fields.text, 'synced');
	assertEquals(wikiMap.get('$:/status/TiddlyPWALastSyncError')?.fields.text, '');
});

Deno.test('Multi-tab sync: withSyncLock serializes overlapping sync() calls across tabs', async () => {
	const sharedLocks = new Map<string, Promise<void>>();
	const sharedChannels = new Map<string, Set<(msg: unknown) => void>>();
	const tab1 = createHarness({ browserToken: 'tab-1', sharedLocks, sharedChannels });
	const tab2 = createHarness({ browserToken: 'tab-2', sharedLocks, sharedChannels });
	await initCrypto(tab1.adaptor);
	await initCrypto(tab2.adaptor);
	tab1.adaptor.storyListHash = await tab1.adaptor.titlehash('$:/StoryList');
	tab2.adaptor.storyListHash = await tab2.adaptor.titlehash('$:/StoryList');
	tab1.syncServersStore.set(1, { url: 'https://s1.example.com/tid.dly', token: 'tok-1234', lastSync: new Date(0) });
	tab2.syncServersStore.set(1, { url: 'https://s1.example.com/tid.dly', token: 'tok-1234', lastSync: new Date(0) });
	tab1.$tw.wiki.addTiddler({ title: '$:/config/TiddlyPWA/RealtimeSync', text: 'no' });
	tab2.$tw.wiki.addTiddler({ title: '$:/config/TiddlyPWA/RealtimeSync', text: 'no' });

	const timeline: string[] = [];
	let releaseTab1Fetch!: () => void;
	const tab1FetchGate = new Promise<void>((resolve) => {
		releaseTab1Fetch = resolve;
	});
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = (init?.method ?? 'GET').toUpperCase();
		if (method !== 'POST' || !url.endsWith('/tid.dly')) {
			return new Response(null, { status: 204 });
		}
		const rawBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
		if (rawBody.op === 'device_register') {
			return new Response(JSON.stringify({ ok: true, deviceId: rawBody.deviceId, requireDeviceAuth: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			});
		}
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const clientId = headers['X-Client-Id'];
		timeline.push(`${clientId}-start`);
		if (clientId === 'tab-1') {
			await tab1FetchGate;
		}
		timeline.push(`${clientId}-end`);
		return new Response(
			JSON.stringify({ appEtag: null, headSeq: 0, nextSeq: 0, hasMore: false, resetRequired: false, changes: [] }),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		);
	}) as typeof fetch;

	try {
		const p1 = tab1.adaptor.sync(false);
		const p2 = tab2.adaptor.sync(false);
		await new Promise((r) => setTimeout(r, 20));
		assertEquals(timeline, ['tab-1-start']);
		releaseTab1Fetch();
		await Promise.all([p1, p2]);
		assertEquals(timeline, ['tab-1-start', 'tab-1-end', 'tab-2-start', 'tab-2-end']);
	} finally {
		globalThis.fetch = origFetch;
		tab1.adaptor.stopRealtimeMonitor();
		tab2.adaptor.stopRealtimeMonitor();
		tab1.adaptor.tabCoord?.close();
		tab2.adaptor.tabCoord?.close();
	}
});

Deno.test('Realtime SSE: rapid remote sync events coalesce into a single pull and self-origin events are ignored', async () => {
	const locksMap = new Map<string, Promise<void>>();
	const channelsMap = new Map<string, Set<(msg: unknown) => void>>();
	const capturedSse: Array<{ opts: SseClientOptions; connected: boolean }> = [];
	const mockMod = createMockTabCoordMod(locksMap, channelsMap, capturedSse);
	const { adaptor, syncServersStore, wikiMap, $tw } = createHarness({
		browserToken: 'client-self',
		tabCoordMod: mockMod,
	});
	await initCrypto(adaptor);
	adaptor.ready = true;
	syncServersStore.set(1, {
		url: 'https://sync.example.com/wiki/tid.dly',
		token: 'abcd1234efgh5678',
		lastSync: new Date(0),
	});

	let pullCount = 0;
	adaptor.backgroundSync = () => {
		pullCount++;
	};

	adaptor.startRealtimeMonitor();
	for (let i = 0; i < 40 && capturedSse.length === 0; i++) {
		await new Promise((r) => setTimeout(r, 10));
	}
	assertEquals(capturedSse.length, 1);
	const sseOpts = capturedSse[0].opts;

	// Self-origin sync events must not trigger a pull
	sseOpts.onEvent({ event: 'sync', rev: 1, origin: 'client-self' });
	sseOpts.onEvent({ event: 'sync', rev: 2, origin: 'client-self' });
	await new Promise((r) => setTimeout(r, 300));
	assertEquals(pullCount, 0);

	// Multiple rapid remote sync events coalesce into a single pull
	sseOpts.onEvent({ event: 'sync', rev: 3, origin: 'client-remote' });
	sseOpts.onEvent({ event: 'sync', rev: 4, origin: 'client-remote' });
	sseOpts.onEvent({ event: 'sync', rev: 5, origin: 'client-remote' });
	await new Promise((r) => setTimeout(r, 320));
	assertEquals(pullCount, 1);

	// Disabling $:/config/TiddlyPWA/RealtimeSync disconnects SSE and updates state
	$tw.wiki.addTiddler({ title: '$:/config/TiddlyPWA/RealtimeSync', text: 'no' });
	assertEquals(capturedSse[0].connected, false);
	assertEquals(wikiMap.get('$:/status/TiddlyPWARealtimeState')?.fields.text, 'disabled');
	adaptor.tabCoord?.close();
});

Deno.test('Follower tab: tiddlers-updated broadcast reloads from IndexedDB without firing network fetch', async () => {
	const sharedLocks = new Map<string, Promise<void>>();
	const sharedChannels = new Map<string, Set<(msg: unknown) => void>>();
	const tab1 = createHarness({ browserToken: 'leader-tab', sharedLocks, sharedChannels });
	const tab2 = createHarness({ browserToken: 'follower-tab', sharedLocks, sharedChannels });
	await initCrypto(tab1.adaptor);
	await initCrypto(tab2.adaptor);

	tab1.adaptor.ensureTabCoordinator();
	tab2.adaptor.ensureTabCoordinator();

	let fetchCalls = 0;
	let followerBgSyncCalls = 0;
	tab2.adaptor.backgroundSync = () => {
		followerBgSyncCalls++;
	};
	const origFetch = globalThis.fetch;
	globalThis.fetch = (() => {
		fetchCalls++;
		return Promise.reject(new Error('Follower tab must not trigger network fetch'));
	}) as typeof fetch;

	try {
		tab1.adaptor.broadcastTabEvent({
			type: 'tiddlers-updated',
			titles: ['SharedNote'],
			deletedTitles: ['RemovedNote'],
		});
		await new Promise((r) => setTimeout(r, 20));
		assertEquals(tab2.adaptor.modifiedQueue.has('SharedNote'), true);
		assertEquals(tab2.adaptor.deletedQueue.has('RemovedNote'), true);
		assertEquals(tab2.syncFromServerCalls.length, 1);
		assertEquals(followerBgSyncCalls, 0);
		assertEquals(fetchCalls, 0);
	} finally {
		globalThis.fetch = origFetch;
		tab1.adaptor.tabCoord?.close();
		tab2.adaptor.tabCoord?.close();
	}
});

Deno.test('Security headers: X-Client-Id sent on POST /tid.dly and zero credentials in SSE URLs', async () => {
	const locksMap = new Map<string, Promise<void>>();
	const channelsMap = new Map<string, Set<(msg: unknown) => void>>();
	const capturedSse: Array<{ opts: SseClientOptions; connected: boolean }> = [];
	const mockMod = createMockTabCoordMod(locksMap, channelsMap, capturedSse);
	const { adaptor, syncServersStore } = createHarness({
		browserToken: 'client-sec-99',
		tabCoordMod: mockMod,
	});
	await initCrypto(adaptor);
	adaptor.storyListHash = await adaptor.titlehash('$:/StoryList');

	const secretToken = 'supersecretToken123456';
	const halftoken = secretToken.slice(0, Math.floor(secretToken.length / 2));
	const server = {
		url: `https://sync.example.com/subpath/${halftoken}/tid.dly`,
		token: secretToken,
		lastSync: new Date(0),
	};
	syncServersStore.set(1, server);

	// 1. Check POST /tid.dly includes X-Client-Id header
	const sentHeaders: Array<Record<string, string>> = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
		sentHeaders.push((init?.headers ?? {}) as Record<string, string>);
		return Promise.resolve(
			new Response(
				JSON.stringify({ appEtag: null, headSeq: 0, nextSeq: 0, hasMore: false, resetRequired: false, changes: [] }),
				{
					status: 200,
					headers: { 'content-type': 'application/json' },
				},
			),
		);
	}) as typeof fetch;

	try {
		await adaptor._syncOneUnlocked(server, false);
		assertEquals(sentHeaders.length, 2);
		assert(sentHeaders.every((h) => h['X-Client-Id'] === 'client-sec-99'));
	} finally {
		globalThis.fetch = origFetch;
	}

	// 2. Check SSE URL has /api/events with zero credentials and headers carry auth + X-Client-Id
	adaptor.startRealtimeMonitor();
	for (let i = 0; i < 40 && capturedSse.length === 0; i++) {
		await new Promise((r) => setTimeout(r, 10));
	}
	assertEquals(capturedSse.length, 1);
	const sseOpts = capturedSse[0].opts;
	const parsedSseUrl = new URL(sseOpts.url);
	assertEquals(parsedSseUrl.pathname, '/subpath/api/events');
	assertEquals(parsedSseUrl.search, '');
	assertEquals(sseOpts.url.includes(secretToken), false);
	assertEquals(sseOpts.url.includes(halftoken), false);
	assertEquals(sseOpts.url.includes('authcode'), false);
	assertEquals(sseOpts.url.includes('token'), false);

	const initialHeaders = await sseOpts.getHeaders();
	assertEquals(initialHeaders['X-Client-Id'], 'client-sec-99');
	assertEquals(initialHeaders['X-TiddlyPWA-Token'], secretToken);
	assert(Boolean(initialHeaders['X-TiddlyPWA-Authcode']));

	// After initial sync completes (lastSync > 0), getHeaders upgrades to halftoken + authcode
	server.lastSync = new Date(1700000000000);
	const upgradedHeaders = await sseOpts.getHeaders();
	assertEquals(upgradedHeaders['X-Client-Id'], 'client-sec-99');
	assertEquals(upgradedHeaders['X-TiddlyPWA-Halftoken'], halftoken);
	assert(Boolean(upgradedHeaders['X-TiddlyPWA-Authcode']));
	assertEquals('X-TiddlyPWA-Token' in upgradedHeaders, false);

	adaptor.stopRealtimeMonitor();
	adaptor.tabCoord?.close();
});
