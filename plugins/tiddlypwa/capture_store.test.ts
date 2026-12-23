import { assert, assertEquals, assertRejects } from '@std/assert';

const captureStoreSource = Deno.readTextFileSync('./output/plugins/tiddlypwa/capture_store.js');
const shareTargetSource = Deno.readTextFileSync('./plugins/tiddlypwa/share-target.js');
const swSource = Deno.readTextFileSync('./output/plugins/tiddlypwa/sw.js');

interface CaptureRecord {
	id: string;
	source: string;
	createdAt: number;
	status?: string;
	routeHint?: string;
	title?: string;
	text?: string;
	url?: string;
	tags?: string[];
	fields?: Record<string, string>;
	files?: Array<{
		name: string;
		type: string;
		size: number;
		blob?: Blob;
		data?: Uint8Array;
	}>;
	byteSize?: number;
	encrypted?: boolean;
	iv?: Uint8Array;
	ct?: Uint8Array;
	encFiles?: Array<{ iv: Uint8Array; ct: Uint8Array; size: number }>;
}

interface CaptureStoreApi {
	CAPTURE_DB_PREFIX: string;
	STORE_NAME: string;
	DB_VERSION: number;
	MAX_ITEMS: number;
	MAX_TOTAL_BYTES: number;
	MAX_FILE_BYTES: number;
	resolveScopePathname: (scope?: string) => string;
	getCaptureDbName: (scope?: string) => string;
	estimateItemBytes: (item: Partial<CaptureRecord>) => number;
	stageCaptureItem: (item: Partial<CaptureRecord>, options?: Record<string, unknown>) => Promise<CaptureRecord>;
	getCaptureItem: (id: string, options?: Record<string, unknown>) => Promise<CaptureRecord | null>;
	listCaptureItems: (options?: Record<string, unknown>) => Promise<CaptureRecord[]>;
	deleteCaptureItem: (id: string, options?: Record<string, unknown>) => Promise<void>;
	clearCaptureItems: (options?: Record<string, unknown>) => Promise<void>;
	getCaptureStats: (options?: Record<string, unknown>) => Promise<{
		count: number;
		totalBytes: number;
		maxItems: number;
		maxTotalBytes: number;
		remainingItems: number;
		remainingBytes: number;
	}>;
}

/**
 * In-memory multi-database IndexedDB mock supporting keyPath stores (`items`) and out-of-line key stores (`state`).
 */
function createFakeIndexedDB() {
	const dbs = new Map<string, Map<string, Map<string, unknown>>>();

	function getOrCreateDbStores(dbName: string) {
		let stores = dbs.get(dbName);
		if (!stores) {
			stores = new Map();
			dbs.set(dbName, stores);
		}
		return stores;
	}

	const indexedDB = {
		open: (dbName: string, _version?: number) => {
			const req: {
				result?: unknown;
				onupgradeneeded?: (evt: { target: { result: unknown } }) => void;
				onsuccess?: (evt: { target: { result: unknown } }) => void;
				onerror?: (evt: { target: { error: unknown } }) => void;
			} = {};

			queueMicrotask(() => {
				const isNew = !dbs.has(dbName);
				const stores = getOrCreateDbStores(dbName);

				const db = {
					objectStoreNames: {
						contains: (name: string) => stores.has(name),
					},
					createObjectStore: (name: string) => {
						if (!stores.has(name)) stores.set(name, new Map());
					},
					close: () => {},
					transaction: (storeName: string, mode = 'readonly') => {
						const storeMap = stores.get(storeName) ?? new Map<string, unknown>();
						if (!stores.has(storeName)) stores.set(storeName, storeMap);

						let completed = false;
						const scheduleComplete = () => {
							if (completed) return;
							completed = true;
							queueMicrotask(() => txn.oncomplete?.());
						};

						const txn: {
							oncomplete?: () => void;
							onerror?: () => void;
							error?: unknown;
							objectStore: (_name: string) => Record<string, unknown>;
						} = {
							objectStore: () => ({
								get: (key: string) => {
									const getReq: {
										result?: unknown;
										onsuccess?: (e: { target: { result: unknown } }) => void;
										onerror?: (e: { target: { error: unknown } }) => void;
									} = {};
									queueMicrotask(() => {
										getReq.result = storeMap.get(key);
										getReq.onsuccess?.({ target: { result: getReq.result } });
									});
									return getReq;
								},
								getAll: () => {
									const getAllReq: {
										result?: unknown[];
										onsuccess?: (e: { target: { result: unknown[] } }) => void;
										onerror?: (e: { target: { error: unknown } }) => void;
									} = {};
									queueMicrotask(() => {
										getAllReq.result = [...storeMap.values()];
										getAllReq.onsuccess?.({ target: { result: getAllReq.result } });
									});
									return getAllReq;
								},
								put: (val: unknown, explicitKey?: string) => {
									const key = explicitKey !== undefined ? explicitKey : String((val as { id?: string })?.id ?? '');
									storeMap.set(key, val);
									if (mode === 'readwrite') scheduleComplete();
								},
								delete: (key: string) => {
									storeMap.delete(key);
									if (mode === 'readwrite') scheduleComplete();
								},
								clear: () => {
									storeMap.clear();
									if (mode === 'readwrite') scheduleComplete();
								},
							}),
						};
						return txn;
					},
				};

				req.result = db;
				if (isNew && req.onupgradeneeded) {
					req.onupgradeneeded({ target: { result: db } });
				}
				req.onsuccess?.({ target: { result: db } });
			});

			return req;
		},
	};

	return { indexedDB, dbs };
}

function loadCaptureStore(globalOverrides: Record<string, unknown> = {}): CaptureStoreApi {
	const mod: { exports: Record<string, unknown> } = { exports: {} };
	const rootObj = { crypto, ...globalOverrides };
	new Function('module', 'exports', 'globalThis', 'self', captureStoreSource)(
		mod,
		mod.exports,
		rootObj,
		rootObj,
	);
	return mod.exports as unknown as CaptureStoreApi;
}

Deno.test('capture_store: enforces scope isolation and works in Worker context without DOM', async () => {
	const store = loadCaptureStore({
		registration: { scope: 'https://wiki.example.com/worker-wiki/' },
	});
	const { indexedDB } = createFakeIndexedDB();

	assertEquals(store.getCaptureDbName(), 'tiddlypwa-capture:/worker-wiki/');
	assertEquals(store.getCaptureDbName('/tenantA/app.html'), 'tiddlypwa-capture:/tenantA/');
	assertEquals(store.getCaptureDbName('/tenantB/'), 'tiddlypwa-capture:/tenantB/');

	const itemA = await store.stageCaptureItem(
		{ source: 'share-target', title: 'Alpha', text: 'Secret A' },
		{ scopePathname: '/tenantA/', indexedDB },
	);
	const itemB = await store.stageCaptureItem(
		{ source: 'scratchpad', title: 'Beta', text: 'Secret B' },
		{ scopePathname: '/tenantB/', indexedDB },
	);

	const listA = await store.listCaptureItems({ scopePathname: '/tenantA/', indexedDB });
	const listB = await store.listCaptureItems({ scopePathname: '/tenantB/', indexedDB });

	assertEquals(listA.length, 1);
	assertEquals(listA[0].id, itemA.id);
	assertEquals(listA[0].title, 'Alpha');

	assertEquals(listB.length, 1);
	assertEquals(listB[0].id, itemB.id);
	assertEquals(listB[0].title, 'Beta');

	// Deleting in tenantA must not affect tenantB
	await store.deleteCaptureItem(itemA.id, { scopePathname: '/tenantA/', indexedDB });
	assertEquals((await store.listCaptureItems({ scopePathname: '/tenantA/', indexedDB })).length, 0);
	assertEquals((await store.listCaptureItems({ scopePathname: '/tenantB/', indexedDB })).length, 1);

	await store.clearCaptureItems({ scopePathname: '/tenantB/', indexedDB });
	assertEquals((await store.listCaptureItems({ scopePathname: '/tenantB/', indexedDB })).length, 0);
});

Deno.test('capture_store: enforces 50-item cap, 100 MiB total cap, 40 MiB per-file cap, and optional pruning', async () => {
	const store = loadCaptureStore();
	const { indexedDB } = createFakeIndexedDB();
	const opts = { scopePathname: '/cap-test/', indexedDB };

	assertEquals(store.MAX_ITEMS, 50);
	assertEquals(store.MAX_TOTAL_BYTES, 100 * 1024 * 1024);
	assertEquals(store.MAX_FILE_BYTES, 40 * 1024 * 1024);

	// 1. Fill to 50 items
	for (let i = 0; i < 50; i++) {
		await store.stageCaptureItem(
			{ id: `item-${i}`, source: 'quick-capture', text: `Note ${i}`, createdAt: 1000 + i },
			opts,
		);
	}
	const statsFull = await store.getCaptureStats(opts);
	assertEquals(statsFull.count, 50);
	assertEquals(statsFull.remainingItems, 0);

	// 2. 51st item rejected with ECAPTURE_MAX_ITEMS by default
	const errMaxItems = await assertRejects(
		() => store.stageCaptureItem({ id: 'item-50', source: 'quick-capture', text: 'Overflow' }, opts),
		Error,
		'max 50 items',
	);
	assertEquals((errMaxItems as Error & { code?: string }).code, 'ECAPTURE_MAX_ITEMS');

	// 3. With pruneOnLimit: true, oldest item (item-0) is evicted
	await store.stageCaptureItem(
		{ id: 'item-50', source: 'quick-capture', text: 'Pruned in', createdAt: 2000 },
		{ ...opts, pruneOnLimit: true },
	);
	const afterPrune = await store.listCaptureItems(opts);
	assertEquals(afterPrune.length, 50);
	assertEquals(afterPrune.some((r) => r.id === 'item-0'), false);
	assertEquals(afterPrune.some((r) => r.id === 'item-50'), true);

	// 4. Per-file 40 MiB cap rejects oversized file
	const errFileTooLarge = await assertRejects(
		() =>
			store.stageCaptureItem(
				{
					source: 'share-target',
					files: [{ name: 'huge.bin', type: 'application/octet-stream', size: 40 * 1024 * 1024 + 1 }],
				},
				{ scopePathname: '/file-cap/', indexedDB },
			),
		Error,
		'per-file limit',
	);
	assertEquals((errFileTooLarge as Error & { code?: string }).code, 'ECAPTURE_FILE_TOO_LARGE');

	// 5. Total byte cap (100 MiB) rejects when exceeded
	const byteScope = { scopePathname: '/byte-cap/', indexedDB };
	await store.stageCaptureItem(
		{
			id: 'big-1',
			source: 'share-target',
			files: [{ name: 'a.bin', type: 'application/octet-stream', size: 38 * 1024 * 1024 }],
		},
		byteScope,
	);
	await store.stageCaptureItem(
		{
			id: 'big-2',
			source: 'share-target',
			files: [{ name: 'b.bin', type: 'application/octet-stream', size: 38 * 1024 * 1024 }],
		},
		byteScope,
	);
	const errMaxBytes = await assertRejects(
		() =>
			store.stageCaptureItem(
				{
					id: 'big-3',
					source: 'share-target',
					files: [{ name: 'c.bin', type: 'application/octet-stream', size: 30 * 1024 * 1024 }],
				},
				byteScope,
			),
		Error,
		'byte limit exceeded',
	);
	assertEquals((errMaxBytes as Error & { code?: string }).code, 'ECAPTURE_MAX_BYTES');
});

Deno.test('capture_store: encrypts staged metadata and binary files at rest with pushKey', async () => {
	const store = loadCaptureStore();
	const { indexedDB, dbs } = createFakeIndexedDB();
	const pushKey = await crypto.subtle.generateKey(
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	);

	const fileBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 42, 99]);
	const staged = await store.stageCaptureItem(
		{
			source: 'share-target',
			title: 'Confidential Receipt',
			text: 'Private note body',
			url: 'https://private.example.com/invoice/42',
			tags: ['Finance', 'Secret'],
			files: [{ name: 'receipt.png', type: 'image/png', size: fileBytes.byteLength, data: fileBytes }],
		},
		{ scopePathname: '/enc-wiki/', indexedDB, pushKey },
	);

	// Verify raw IndexedDB record contains zero plaintext
	const rawStore = dbs.get('tiddlypwa-capture:/enc-wiki/')?.get('items');
	const rawRecord = rawStore?.get(staged.id) as CaptureRecord | undefined;
	assert(rawRecord !== undefined);
	assertEquals(rawRecord.encrypted, true);
	assert(rawRecord.iv instanceof Uint8Array && rawRecord.iv.byteLength === 12);
	assert(rawRecord.ct instanceof Uint8Array && rawRecord.ct.byteLength > 0);
	assertEquals(rawRecord.title, undefined);
	assertEquals(rawRecord.text, undefined);
	assertEquals(rawRecord.url, undefined);
	assertEquals(rawRecord.tags, undefined);
	assertEquals(rawRecord.files, undefined);
	assertEquals(rawRecord.encFiles?.length, 1);

	// Reading without pushKey does not expose plaintext
	const lockedList = await store.listCaptureItems({ scopePathname: '/enc-wiki/', indexedDB });
	assertEquals(lockedList.length, 1);
	assertEquals(lockedList[0].encrypted, true);
	assertEquals(lockedList[0].title, undefined);

	// Reading with pushKey decrypts metadata and file bytes accurately
	const decrypted = await store.getCaptureItem(staged.id, { scopePathname: '/enc-wiki/', indexedDB, pushKey });
	assert(decrypted !== null);
	assertEquals(decrypted.title, 'Confidential Receipt');
	assertEquals(decrypted.text, 'Private note body');
	assertEquals(decrypted.url, 'https://private.example.com/invoice/42');
	assertEquals(decrypted.tags, ['Finance', 'Secret']);
	assertEquals(decrypted.files?.length, 1);
	assertEquals(decrypted.files?.[0].name, 'receipt.png');
	assertEquals(decrypted.files?.[0].type, 'image/png');
	assertEquals(Array.from(decrypted.files?.[0].data ?? []), Array.from(fileBytes));
});

Deno.test('sw.js: intercepts POST share-target locally (303 + IDB staging) and serves cached manifest.webmanifest', async () => {
	interface SwTestEvent {
		waitUntil?: (p: Promise<unknown>) => void;
		request?: Request;
		respondWith?: (p: Promise<Response>) => void;
		data?: unknown;
	}
	const listeners = new Map<string, (evt: SwTestEvent) => void>();
	const cacheStore = new Map<string, Map<string, Response>>();
	const fetchedUrls: string[] = [];
	const postedToClients: unknown[] = [];
	const { indexedDB, dbs } = createFakeIndexedDB();

	const cachesMock = {
		open: (name: string) => {
			if (!cacheStore.has(name)) cacheStore.set(name, new Map());
			const m = cacheStore.get(name)!;
			return Promise.resolve({
				match: (req: Request | string) => {
					const u = typeof req === 'string' ? req : req.url;
					return Promise.resolve(m.get(u));
				},
				put: (req: Request | string, resp: Response) => {
					const u = typeof req === 'string' ? req : req.url;
					m.set(u, resp);
					return Promise.resolve();
				},
				keys: () => Promise.resolve([...m.keys()].map((u) => new Request(u))),
			});
		},
		keys: () => Promise.resolve([...cacheStore.keys()]),
		delete: (name: string) => Promise.resolve(cacheStore.delete(name)),
	};

	const selfMock = {
		registration: {
			scope: 'https://wiki.example.com/tenantA/',
			showNotification: () => Promise.resolve(),
		},
		location: new URL('https://wiki.example.com/tenantA/sw.js'),
		clients: {
			claim: () => Promise.resolve(),
			openWindow: () => Promise.resolve(),
			matchAll: () =>
				Promise.resolve([
					{
						url: 'https://wiki.example.com/tenantA/app.html',
						postMessage: (msg: unknown) => postedToClients.push(msg),
					},
				]),
		},
		addEventListener: (type: string, fn: (evt: SwTestEvent) => void) => listeners.set(type, fn),
	};

	const fetchMock = (input: RequestInfo | URL) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		fetchedUrls.push(url);
		if (url.endsWith('/manifest.webmanifest')) {
			return Promise.resolve(
				new Response(JSON.stringify({ name: 'TiddlyPWA', start_url: './app.html' }), {
					status: 200,
					headers: { 'content-type': 'application/manifest+json; charset=utf-8' },
				}),
			);
		}
		return Promise.resolve(new Response('ok', { status: 200 }));
	};

	new Function('self', 'location', 'caches', 'fetch', 'indexedDB', 'clients', swSource)(
		selfMock,
		selfMock.location,
		cachesMock,
		fetchMock,
		indexedDB,
		selfMock.clients,
	);

	const dispatchFetch = async (request: Request): Promise<Response> => {
		let respPromise: Promise<Response> | undefined;
		listeners.get('fetch')?.({
			request,
			respondWith: (p: Promise<Response>) => {
				respPromise = p;
			},
		});
		assert(respPromise !== undefined, `Expected SW to intercept ${request.method} ${request.url}`);
		return await respPromise;
	};

	// 1. POST /tenantA/share-target stages multipart payload locally without hitting network
	const form = new FormData();
	form.set('title', 'Shared Photo');
	form.set('text', 'Check this out');
	form.set('url', 'https://example.com/pic');
	const imgBytes = new Uint8Array([1, 2, 3, 4, 5]);
	form.append('media', new File([imgBytes], 'photo.png', { type: 'image/png' }));

	const postReq = new Request('https://wiki.example.com/tenantA/share-target', {
		method: 'POST',
		body: form,
	});
	const postResp = await dispatchFetch(postReq);
	assertEquals(postResp.status, 303);
	const locationHeader = postResp.headers.get('location') ?? '';
	assert(locationHeader.startsWith('https://wiki.example.com/tenantA/app.html?share-target=2&captureId='));
	assertEquals(fetchedUrls.length, 0);

	// Verify staged item in tiddlypwa-capture:/tenantA/
	const captureId = new URL(locationHeader).searchParams.get('captureId') ?? '';
	const stagedMap = dbs.get('tiddlypwa-capture:/tenantA/')?.get('items');
	const stagedRec = stagedMap?.get(captureId) as CaptureRecord | undefined;
	assert(stagedRec !== undefined);
	assertEquals(stagedRec.source, 'share-target');
	assertEquals(stagedRec.title, 'Shared Photo');
	assertEquals(stagedRec.text, 'Check this out');
	assertEquals(stagedRec.url, 'https://example.com/pic');
	assertEquals(stagedRec.files?.length, 1);
	assertEquals(stagedRec.files?.[0].name, 'photo.png');
	assertEquals(Array.from(stagedRec.files?.[0].data ?? []), [1, 2, 3, 4, 5]);
	assertEquals(postedToClients.length, 1);
	assertEquals((postedToClients[0] as { op: string; captureId: string }).op, 'capture-staged');
	assertEquals((postedToClients[0] as { op: string; captureId: string }).captureId, captureId);

	// 2. POST /tenantA/share-target rejects >40 MiB file with 303 captureError redirect (never hits network)
	const oversizedReq = {
		method: 'POST',
		url: 'https://wiki.example.com/tenantA/share-target',
		headers: new Headers(),
		formData: () =>
			Promise.resolve({
				get: () => '',
				getAll: (name: string) =>
					name === 'media'
						? [{
							name: 'huge.mp4',
							type: 'video/mp4',
							size: 41 * 1024 * 1024,
							arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
						}]
						: [],
			}),
	} as unknown as Request;
	const oversizedResp = await dispatchFetch(oversizedReq);
	assertEquals(oversizedResp.status, 303);
	assertEquals(
		oversizedResp.headers.get('location'),
		'https://wiki.example.com/tenantA/app.html?share-target=2&captureError=ECAPTURE_FILE_TOO_LARGE',
	);
	assertEquals(fetchedUrls.length, 0);

	// 3. GET /tenantA/manifest.webmanifest falls back to network when not yet cached
	const fallbackResp = await dispatchFetch(new Request('https://wiki.example.com/tenantA/manifest.webmanifest'));
	const fallbackManifest = await fallbackResp.json();
	assertEquals(fallbackManifest.name, 'TiddlyPWA');
	assertEquals(fetchedUrls.length, 1);

	// 4. update-manifest message caches personalized local manifest
	let msgPromise: Promise<unknown> = Promise.resolve();
	listeners.get('message')?.({
		data: {
			op: 'update-manifest',
			manifestJson: JSON.stringify({ name: 'My Personal Wiki', start_url: './app.html' }),
		},
		waitUntil: (p: Promise<unknown>) => (msgPromise = p),
	});
	await msgPromise;

	// 5. Subsequent GET /tenantA/manifest.webmanifest serves personalized cached manifest without network fetch
	const localResp = await dispatchFetch(new Request('https://wiki.example.com/tenantA/manifest.webmanifest'));
	assertEquals(localResp.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
	const localManifest = await localResp.json();
	assertEquals(localManifest.name, 'My Personal Wiki');
	assertEquals(fetchedUrls.length, 1);
});

Deno.test('share-target.js: drains staged items with registerBinaryBlob and supports Inbox/Journal routing', async () => {
	const store = loadCaptureStore();
	const { indexedDB } = createFakeIndexedDB();
	const storeOpts = { scopePathname: '/drain-wiki/', indexedDB };

	const tiddlers = new Map<string, Record<string, unknown>>();
	const registeredBlobs: Array<{ title: string; bytes: Uint8Array; mime: string }> = [];
	const navigated: string[] = [];

	const configTiddlers = new Map<string, string>([
		['$:/config/TiddlyPWA/Capture/Mode', 'inbox-tiddler'],
		['$:/config/TiddlyPWA/Capture/DefaultTags', 'Inbox Shared'],
		['$:/config/TiddlyPWA/Capture/TitleTemplate', 'Shared/YYYY-0MM-0DD'],
		['$:/config/NewJournal/Title', 'YYYY-0MM-0DD'],
	]);

	const mockTw = {
		wiki: {
			getTiddlerText: (title: string) => configTiddlers.get(title),
			getTiddler: (title: string) => {
				const f = tiddlers.get(title);
				return f ? { fields: f } : null;
			},
			addTiddler: (t: Record<string, unknown>) => {
				tiddlers.set(String(t.title), t);
			},
			generateNewTitle: (base: string) => {
				if (!tiddlers.has(base)) return base;
				let i = 1;
				while (tiddlers.has(`${base} ${i}`)) i++;
				return `${base} ${i}`;
			},
		},
		Tiddler: class {
			constructor(fields: Record<string, unknown>) {
				Object.assign(this, fields);
			}
		},
		Story: class {
			navigateTiddler(t: string) {
				navigated.push(t);
			}
		},
		utils: {
			formatDateString: (_d: Date, fmt: string) => fmt === 'YYYY-0MM-0DD' ? '2026-11-28' : 'Shared/2026-11-28',
		},
	};

	const shareExports: {
		drainStagedCaptures?: (opts: Record<string, unknown>) => Promise<{
			drainedCount: number;
			createdTitles: string[];
			failedIds: string[];
		}>;
	} = {};

	new Function(
		'$tw',
		'window',
		'document',
		'exports',
		shareTargetSource.replace('(function () {', '').replace('})();', ''),
	)(mockTw, { location: { search: '' } }, {}, shareExports);

	// 1. Stage a media + text share and drain in inbox-tiddler mode
	const pngBytes = new Uint8Array(70 * 1024); // >= 64 KiB lazy blob candidate
	pngBytes.fill(7);
	await store.stageCaptureItem(
		{
			source: 'share-target',
			title: 'Architecture Diagram',
			text: 'Updated flow',
			url: 'https://www.example.com/arch',
			files: [{ name: 'diagram.png', type: 'image/png', size: pngBytes.byteLength, data: pngBytes }],
		},
		storeOpts,
	);

	const res1 = await shareExports.drainStagedCaptures!({
		captureStore: store,
		storeOptions: storeOpts,
		registerBinaryBlob: (title: string, bytes: Uint8Array, mime: string) => {
			registeredBlobs.push({ title, bytes, mime });
			return Promise.resolve(`blob:mock/${encodeURIComponent(title)}`);
		},
	});

	assertEquals(res1.drainedCount, 1);
	assertEquals(res1.failedIds.length, 0);
	assertEquals(registeredBlobs.length, 1);
	assertEquals(registeredBlobs[0].title, 'Shared/Attachments/diagram.png');
	assertEquals(registeredBlobs[0].bytes.byteLength, 70 * 1024);

	const attachTid = tiddlers.get('Shared/Attachments/diagram.png');
	assert(attachTid !== undefined);
	assertEquals(attachTid._canonical_uri, 'blob:mock/Shared%2FAttachments%2Fdiagram.png');
	assertEquals(attachTid.text, undefined); // Zero base64 inflation!

	const noteTid = tiddlers.get('Architecture Diagram');
	assert(noteTid !== undefined);
	assert(String(noteTid.text).includes('Updated flow'));
	assert(String(noteTid.text).includes('https://www.example.com/arch'));
	assert(String(noteTid.text).includes('[img[Shared/Attachments/diagram.png]]'));
	assertEquals(noteTid['source-domain'], 'example.com');
	assertEquals((await store.listCaptureItems(storeOpts)).length, 0);

	// 2. Switch to append-journal mode and drain two captures into the same day's journal
	configTiddlers.set('$:/config/TiddlyPWA/Capture/Mode', 'append-journal');
	await store.stageCaptureItem({ source: 'scratchpad', title: 'Morning Thought', text: 'First entry' }, storeOpts);
	await store.stageCaptureItem({ source: 'scratchpad', text: 'Second entry' }, storeOpts);

	const res2 = await shareExports.drainStagedCaptures!({
		captureStore: store,
		storeOptions: storeOpts,
	});
	assertEquals(res2.drainedCount, 2);
	const journalTid = tiddlers.get('2026-11-28');
	assert(journalTid !== undefined);
	assert(String(journalTid.text).includes('!! Morning Thought'));
	assert(String(journalTid.text).includes('First entry'));
	assert(String(journalTid.text).includes('---'));
	assert(String(journalTid.text).includes('Second entry'));
	assertEquals((await store.listCaptureItems(storeOpts)).length, 0);
});
