import { assert, assertEquals } from '@std/assert';

const manifestSource = Deno.readTextFileSync('./plugins/web-app-manifest/main.js');
const swSource = Deno.readTextFileSync('./output/plugins/tiddlypwa/sw.js');
const mainSource = Deno.readTextFileSync('./output/plugins/tiddlypwa/main.js');

Deno.test('P1-9: web-app-manifest emits absolute id, start_url, scope, short_name, and share_target.action', () => {
	const link = { rel: '', href: '' };
	const _document = {
		head: { appendChild: () => {} },
		body: { appendChild: () => {}, removeChild: () => {} },
		querySelector: () => link,
		createElement: () => ({}),
	};
	const _location = {
		origin: 'https://wiki.example.com',
		pathname: '/half123/app.html',
		href: 'https://wiki.example.com/half123/app.html#token=secret',
	};
	const _tw: {
		browser: boolean;
		__tiddlypwa_manifest__?: string;
		wiki: {
			renderTiddler: (_type: string, title: string) => string;
			getTiddlersWithTag: () => string[];
			getTiddler: () => null;
			addEventListener: () => void;
		};
		rootWidget: { addEventListener: () => void };
	} = {
		browser: true,
		wiki: {
			renderTiddler: (_type: string, title: string) => title.endsWith('/name') ? 'My Wiki' : '#ffffff',
			getTiddlersWithTag: () => [],
			getTiddler: () => null,
			addEventListener: () => {},
		},
		rootWidget: { addEventListener: () => {} },
	};
	// Preserve URL constructor while mocking createObjectURL/revokeObjectURL
	const MockURL = Object.assign(
		function (input: string, base?: string) {
			return new URL(input, base);
		},
		{
			createObjectURL: () => 'blob:manifest',
			revokeObjectURL: () => {},
		},
	);

	const exports: { startup?: () => void } = {};
	new Function('$tw', 'document', 'location', 'URL', 'Blob', 'exports', manifestSource)(
		_tw,
		_document,
		_location,
		MockURL,
		Blob,
		exports,
	);
	exports.startup!();

	const manifest = JSON.parse(_tw.__tiddlypwa_manifest__ ?? '{}');
	assertEquals(manifest.name, 'My Wiki');
	assertEquals(manifest.short_name, 'My Wiki');
	assertEquals(manifest.id, 'https://wiki.example.com/half123/app.html');
	assertEquals(manifest.start_url, 'https://wiki.example.com/half123/app.html');
	assertEquals(manifest.scope, 'https://wiki.example.com/half123/');
	assertEquals(manifest.share_target.action, './share-target');
	assertEquals(manifest.share_target.method, 'POST');
	assertEquals(manifest.share_target.enctype, 'multipart/form-data');
	assert(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 3);
	assert(Array.isArray(manifest.file_handlers) && manifest.file_handlers.length >= 1);
	assert(manifest.launch_handler && Array.isArray(manifest.launch_handler.client_mode));
});

Deno.test('web-app-manifest handles file:// opaque origin ("null") without throwing URL TypeError', () => {
	const link = { rel: '', href: '' };
	const _document = {
		head: { appendChild: () => {} },
		body: { appendChild: () => {}, removeChild: () => {} },
		querySelector: () => link,
		createElement: () => ({}),
	};
	const _location = {
		protocol: 'file:',
		origin: 'null',
		pathname: '/Users/alice/Downloads/my%20wiki.html',
		href: 'file:///Users/alice/Downloads/my%20wiki.html?foo=1#Tiddler',
	};
	const _tw: {
		browser: boolean;
		__tiddlypwa_manifest__?: string;
		wiki: {
			renderTiddler: (_type: string, title: string) => string;
			getTiddlersWithTag: () => string[];
			getTiddler: () => null;
			addEventListener: () => void;
		};
		rootWidget: { addEventListener: () => void };
	} = {
		browser: true,
		wiki: {
			renderTiddler: (_type: string, title: string) => title.endsWith('/name') ? 'Offline Wiki' : '#ffffff',
			getTiddlersWithTag: () => [],
			getTiddler: () => null,
			addEventListener: () => {},
		},
		rootWidget: { addEventListener: () => {} },
	};
	const MockURL = Object.assign(
		function (input: string, base?: string) {
			return new URL(input, base);
		},
		{
			createObjectURL: () => 'blob:manifest',
			revokeObjectURL: () => {},
		},
	);

	const exports: { startup?: () => void } = {};
	new Function('$tw', 'document', 'location', 'URL', 'Blob', 'exports', manifestSource)(
		_tw,
		_document,
		_location,
		MockURL,
		Blob,
		exports,
	);
	exports.startup!();

	const manifest = JSON.parse(_tw.__tiddlypwa_manifest__ ?? '{}');
	assertEquals(manifest.name, 'Offline Wiki');
	assertEquals(manifest.id, 'file:///Users/alice/Downloads/my%20wiki.html');
	assertEquals(manifest.start_url, 'file:///Users/alice/Downloads/my%20wiki.html');
	assertEquals(manifest.scope, 'file:///Users/alice/Downloads/');
	assert(link.href.startsWith('data:application/manifest+json;charset=utf-8,'));
});

Deno.test('P0-6 & P1-1 & P1-2: sw.js scopes cache per tenant, bypasses bootstrap.json, strips ?token=, and drops OPTIONS', async () => {
	interface SwEvent {
		waitUntil?: (p: Promise<unknown>) => void;
		request?: Request;
		respondWith?: (p: Promise<Response>) => void;
	}
	const listeners = new Map<string, (evt: SwEvent) => void>();
	const store = new Map<string, Map<string, Response>>();
	const deletedCaches: string[] = [];
	const fetchedCalls: Array<{ url: string; method: string }> = [];

	// Seed legacy unscoped cache + older versioned cache + sibling tenant cache
	store.set('tiddlypwa', new Map());
	store.set('tiddlypwa:v1:/tenantA/', new Map());
	store.set('tiddlypwa:v2:/tenantB/', new Map());

	const cachesMock = {
		open: (name: string) => {
			if (!store.has(name)) store.set(name, new Map());
			const m = store.get(name)!;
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
		keys: () => Promise.resolve([...store.keys()]),
		delete: (name: string) => {
			deletedCaches.push(name);
			return Promise.resolve(store.delete(name));
		},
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
			matchAll: () => Promise.resolve([]),
		},
		addEventListener: (type: string, fn: (evt: SwEvent) => void) => listeners.set(type, fn),
	};

	const fetchMock = (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		const method = init?.method || (input instanceof Request ? input.method : 'GET');
		fetchedCalls.push({ url, method });
		return Promise.resolve(
			new Response('<html>app</html>', {
				status: 200,
				headers: { 'content-type': 'text/html; charset=utf-8', etag: '"abc"' },
			}),
		);
	};

	const swIdbState = new Map<string, unknown>();
	const mockSwIndexedDb = {
		open: () => {
			const req: Record<string, unknown> = {};
			queueMicrotask(() => {
				const db = {
					objectStoreNames: { contains: () => true },
					createObjectStore: () => ({}),
					close: () => {},
					transaction: () => ({
						objectStore: () => ({
							get: (k: string) => {
								const r: Record<string, unknown> = { result: swIdbState.get(k) };
								queueMicrotask(() => {
									if (typeof r.onsuccess === 'function') (r.onsuccess as (e: unknown) => void)({ target: r });
								});
								return r;
							},
							put: (v: unknown, k: string) => {
								swIdbState.set(k, v);
								const r: Record<string, unknown> = {};
								queueMicrotask(() => {
									if (typeof r.onsuccess === 'function') (r.onsuccess as (e: unknown) => void)({ target: r });
								});
								return r;
							},
						}),
						set oncomplete(fn: () => void) {
							queueMicrotask(() => fn());
						},
					}),
				};
				req.result = db;
				if (typeof req.onsuccess === 'function') (req.onsuccess as (e: unknown) => void)({ target: req });
			});
			return req;
		},
	};

	new Function('self', 'location', 'caches', 'fetch', 'indexedDB', 'clients', swSource)(
		selfMock,
		selfMock.location,
		cachesMock,
		fetchMock,
		mockSwIndexedDb,
		selfMock.clients,
	);

	// 1. Activate prunes legacy 'tiddlypwa' and stale v1 cache for tenantA, but preserves tenantB
	let activatePromise: Promise<unknown> = Promise.resolve();
	listeners.get('activate')?.({ waitUntil: (p: Promise<unknown>) => (activatePromise = p) });
	await activatePromise;
	assert(deletedCaches.includes('tiddlypwa'));
	assert(deletedCaches.includes('tiddlypwa:v1:/tenantA/'));
	assertEquals(deletedCaches.includes('tiddlypwa:v2:/tenantB/'), false);

	// 2. Fetch bypasses bootstrap.json and tid.dly completely
	let respondedBootstrap = false;
	listeners.get('fetch')?.({
		request: new Request('https://wiki.example.com/tenantA/bootstrap.json'),
		respondWith: () => (respondedBootstrap = true),
	});
	assertEquals(respondedBootstrap, false);

	// 3. Fetch for app.html?token=SECRET caches under clean URL without query string and issues NO OPTIONS request
	let fetchResponsePromise: Promise<Response> | null = null;
	listeners.get('fetch')?.({
		request: new Request('https://wiki.example.com/tenantA/app.html?token=SECRET123'),
		respondWith: (p: Promise<Response>) => (fetchResponsePromise = p),
	});
	assert(fetchResponsePromise !== null);
	await fetchResponsePromise;
	assertEquals(fetchedCalls.some((c) => c.method === 'OPTIONS'), false);
	const tenantACache = store.get('tiddlypwa:v2:/tenantA/');
	assert(tenantACache !== undefined);
	assert(tenantACache.has('https://wiki.example.com/tenantA/app.html'));
	assertEquals([...tenantACache.keys()].some((k) => k.includes('SECRET123')), false);

	// 4. Default notification icon avoids missing favicon.ico
	assertEquals(swSource.includes("'favicon.ico'"), false);
	assert(mainSource.includes('getScopedCacheName'));
	assert(mainSource.includes('history.replaceState'));
});

Deno.test('Wave 2: sw.js tracks unreadPush badge count across push, notificationclick, and sync-badge messages', async () => {
	interface SwTestEvent {
		waitUntil?: (p: Promise<unknown>) => void;
		data?: unknown;
		action?: string;
		notification?: {
			close: () => void;
			title?: string;
			body?: string;
			tag?: string;
			data?: Record<string, unknown>;
		};
	}
	const listeners = new Map<string, (evt: SwTestEvent) => void>();
	const badgeCalls: Array<{ op: 'set' | 'clear'; value?: number }> = [];
	const idbState = new Map<string, unknown>();

	const fakeIndexedDB = {
		open: () => {
			const req: {
				result?: unknown;
				onupgradeneeded?: (evt: { target: { result: unknown } }) => void;
				onsuccess?: (evt: { target: { result: unknown } }) => void;
				onerror?: (evt: { target: { error: unknown } }) => void;
			} = {};
			queueMicrotask(() => {
				const db = {
					objectStoreNames: { contains: () => true },
					createObjectStore: () => {},
					close: () => {},
					transaction: (_name: string, _mode?: string) => {
						const txn: {
							oncomplete?: () => void;
							onerror?: () => void;
							objectStore: () => {
								get: (k: string) => Record<string, unknown>;
								put: (v: unknown, k: string) => void;
							};
						} = {
							objectStore: () => ({
								get: (k: string) => {
									const getReq: { result?: unknown; onsuccess?: (e: { target: { result: unknown } }) => void } = {};
									queueMicrotask(() => {
										getReq.result = idbState.get(k);
										getReq.onsuccess?.({ target: { result: getReq.result } });
									});
									return getReq;
								},
								put: (v: unknown, k: string) => {
									idbState.set(k, v);
									queueMicrotask(() => txn.oncomplete?.());
								},
							}),
						};
						return txn;
					},
				};
				req.result = db;
				req.onsuccess?.({ target: { result: db } });
			});
			return req;
		},
	};

	const selfMock = {
		registration: {
			scope: 'https://wiki.example.com/badge-wiki/',
			showNotification: () => Promise.resolve(),
		},
		location: new URL('https://wiki.example.com/badge-wiki/sw.js'),
		navigator: {
			setAppBadge: (count?: number) => {
				badgeCalls.push({ op: 'set', value: count });
				return Promise.resolve();
			},
			clearAppBadge: () => {
				badgeCalls.push({ op: 'clear' });
				return Promise.resolve();
			},
		},
		clients: {
			claim: () => Promise.resolve(),
			openWindow: () => Promise.resolve(),
			matchAll: () => Promise.resolve([]),
		},
		addEventListener: (type: string, fn: (evt: SwTestEvent) => void) => listeners.set(type, fn),
	};

	new Function('self', 'location', 'caches', 'fetch', 'indexedDB', 'clients', swSource)(
		selfMock,
		selfMock.location,
		{ open: () => Promise.resolve({}), keys: () => Promise.resolve([]), delete: () => Promise.resolve(true) },
		() => Promise.resolve(new Response('ok')),
		fakeIndexedDB,
		selfMock.clients,
	);

	// 1. Incoming push increments unreadPush -> badge = 1
	let p: Promise<unknown> = Promise.resolve();
	listeners.get('push')?.({
		data: { json: () => ({ mode: 'plain', notification: { title: 'Reminder 1', body: 'Check task' } }) },
		waitUntil: (promise) => (p = promise),
	});
	await p;
	assertEquals(badgeCalls.at(-1), { op: 'set', value: 1 });

	// 2. Second push increments unreadPush -> badge = 2
	listeners.get('push')?.({
		data: { json: () => ({ mode: 'plain', notification: { title: 'Reminder 2', body: 'Check task 2' } }) },
		waitUntil: (promise) => (p = promise),
	});
	await p;
	assertEquals(badgeCalls.at(-1), { op: 'set', value: 2 });

	// 3. Notification click (dismiss) decrements unreadPush -> badge = 1
	listeners.get('notificationclick')?.({
		action: 'dismiss',
		notification: { close: () => {}, data: { clickAction: 'dismiss' } },
		waitUntil: (promise) => (p = promise),
	});
	await p;
	assertEquals(badgeCalls.at(-1), { op: 'set', value: 1 });

	// 4. sync-badge message adds 2 conflicts and clears unreadPush -> badge = 2
	listeners.get('message')?.({
		data: {
			op: 'sync-badge',
			conflictCount: 2,
			unsyncedCount: 5,
			enabled: true,
			includeUnsynced: false,
			clearUnreadPush: true,
		},
		waitUntil: (promise) => (p = promise),
	});
	await p;
	assertEquals(badgeCalls.at(-1), { op: 'set', value: 2 });

	// 5. sync-badge with 0 conflicts clears badge
	listeners.get('message')?.({
		data: {
			op: 'sync-badge',
			conflictCount: 0,
			unsyncedCount: 0,
			enabled: true,
			includeUnsynced: false,
			clearUnreadPush: true,
		},
		waitUntil: (promise) => (p = promise),
	});
	await p;
	assertEquals(badgeCalls.at(-1), { op: 'clear' });
});

Deno.test('Wave 2: ArgonWorker lifecycle (prewarm, hashOnce immediate terminate, disposePrewarmed) and main.js keepalive/draft guards', async () => {
	const argonSource = Deno.readTextFileSync('./plugins/tiddlypwa/argon2ian.js');
	const workers: Array<{ terminated: boolean; postMessage: (msg: unknown[]) => void }> = [];

	class MockWorker {
		terminated = false;
		onmessage: ((evt: { data: unknown }) => void) | null = null;
		private readyListeners: Array<(evt: { data: unknown }) => void> = [];
		constructor(_url: string, _opts?: unknown) {
			workers.push(this);
			queueMicrotask(() => {
				for (const fn of this.readyListeners) fn({ data: 'r' });
			});
		}
		addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
			if (type === 'message') this.readyListeners.push(fn);
		}
		postMessage(msg: unknown[]) {
			const [id] = msg;
			queueMicrotask(() => {
				if (!this.terminated) {
					this.onmessage?.({ data: [id, true, new Uint8Array([1, 2, 3, 4])] });
				}
			});
		}
		terminate() {
			this.terminated = true;
		}
	}

	const mockUrl = {
		createObjectURL: () => 'blob:mock-argon',
		revokeObjectURL: () => {},
	};
	const mod: { exports: { ArgonWorker?: Record<string, unknown> } } = { exports: {} };
	new Function('$tw', 'Worker', 'URL', 'Blob', 'module', argonSource)(
		{ browser: true },
		MockWorker,
		mockUrl,
		Blob,
		mod,
	);
	const ArgonWorker = mod.exports.ArgonWorker as {
		prewarm: () => { terminated: boolean };
		hasPrewarmed: () => boolean;
		disposePrewarmed: () => void;
		hashOnce: (pw: Uint8Array, salt: Uint8Array, opts?: Record<string, unknown>) => Promise<Uint8Array>;
	};

	const pre = ArgonWorker.prewarm();
	assertEquals(ArgonWorker.hasPrewarmed(), true);
	assertEquals(workers.length, 1);

	const out = await ArgonWorker.hashOnce(new Uint8Array([1]), new Uint8Array([2]), { m: 1024, t: 1 });
	assertEquals(Array.from(out), [1, 2, 3, 4]);
	// Reused the prewarmed worker and immediately terminated it in finally
	assertEquals(workers.length, 1);
	assertEquals(pre.terminated, true);
	assertEquals(workers[0].terminated, true);
	assertEquals(ArgonWorker.hasPrewarmed(), false);

	// disposePrewarmed terminates an unused prewarmed worker
	const pre2 = ArgonWorker.prewarm();
	assertEquals(ArgonWorker.hasPrewarmed(), true);
	ArgonWorker.disposePrewarmed();
	assertEquals(pre2.terminated, true);
	assertEquals(ArgonWorker.hasPrewarmed(), false);

	// Verify main.js wires ArgonWorker.hashOnce, keepalive < 60 KiB guard, mobile draft preservation, wake lock, and badging
	assert(mainSource.includes('AW.hashOnce('));
	assert(mainSource.includes('KEEPALIVE_MAX_BYTES = 60 * 1024'));
	assert(mainSource.includes('keepalive: true'));
	assert(mainSource.includes('markPreserveDraftsIfOpen'));
	assert(mainSource.includes('syncWakeLockPin'));
	assert(mainSource.includes('syncAppBadge'));
});

Deno.test('Service Worker: network-first cache:reload fences stale SWR and ?safe=1 bypasses CacheStorage', async () => {
	const swSource = await Deno.readTextFile(new URL('../../output/plugins/tiddlypwa/sw.js', import.meta.url));
	const listeners = new Map<string, Array<(evt: Record<string, unknown>) => void>>();
	const cacheEntries = new Map<string, Response>();
	const cacheName = 'tiddlypwa:v2:/wiki/';
	const mockCache = {
		match: (req: Request | string) => {
			const url = typeof req === 'string' ? req : req.url;
			const resp = cacheEntries.get(url);
			return Promise.resolve(resp ? resp.clone() : undefined);
		},
		put: (req: Request | string, resp: Response) => {
			const url = typeof req === 'string' ? req : req.url;
			cacheEntries.set(url, resp.clone());
			return Promise.resolve();
		},
		keys: () => Promise.resolve([...cacheEntries.keys()].map((u) => new Request(u))),
	};
	const mockCaches = {
		open: (name: string) => {
			assertEquals(name, cacheName);
			return Promise.resolve(mockCache);
		},
		keys: () => Promise.resolve([cacheName]),
		delete: () => Promise.resolve(true),
	};
	const appUrl = 'https://tw.lab.hole/wiki/app.html';
	cacheEntries.set(
		appUrl,
		new Response('<html>v1</html>', {
			status: 200,
			headers: { 'content-type': 'text/html; charset=utf-8', etag: '"etag-v1-b"' },
		}),
	);

	let releaseSlowStale!: () => void;
	const slowStaleGate = new Promise<void>((r) => {
		releaseSlowStale = r;
	});
	const fetchedUrls: Array<{ url: string; cache?: RequestCache }> = [];
	const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		fetchedUrls.push({ url, cache: init?.cache });
		if (url.includes('safe=1')) {
			return new Response('<html>safe</html>', {
				status: 200,
				headers: { 'content-type': 'text/html; charset=utf-8', etag: '"etag-safe-b"' },
			});
		}
		if (url.includes('rev=2')) {
			return new Response('<html>v2</html>', {
				status: 200,
				headers: { 'content-type': 'text/html; charset=utf-8', etag: '"etag-v2-b"' },
			});
		}
		if (init?.headers && (init.headers as Record<string, string>)['if-none-match'] === '"etag-v1-b"') {
			// Simulate a slow in-flight background revalidation returning stale v1.5 AFTER fetch-and-activate commits v2
			await slowStaleGate;
			return new Response('<html>stale-v1.5</html>', {
				status: 200,
				headers: { 'content-type': 'text/html; charset=utf-8', etag: '"etag-v1.5-b"' },
			});
		}
		return new Response('<html>v2-reload</html>', {
			status: 200,
			headers: { 'content-type': 'text/html; charset=utf-8', etag: '"etag-v2-reload-b"' },
		});
	};

	const mockSelf: Record<string, unknown> = {
		registration: { scope: 'https://tw.lab.hole/wiki/' },
		location: new URL('https://tw.lab.hole/wiki/sw.js'),
		addEventListener: (type: string, fn: (evt: Record<string, unknown>) => void) => {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type)!.push(fn);
		},
		skipWaiting: () => Promise.resolve(),
	};
	new Function('self', 'location', 'caches', 'fetch', 'clients', swSource)(
		mockSelf,
		mockSelf.location,
		mockCaches,
		mockFetch,
		{ matchAll: () => Promise.resolve([]), claim: () => Promise.resolve() },
	);

	// 1. Trigger a normal SWR navigation fetch so a slow background fromNetCaching is in-flight
	const bgPromises: Promise<unknown>[] = [];
	const fetchHandlers = listeners.get('fetch') ?? [];
	assert(fetchHandlers.length === 1);
	let navRespPromise!: Promise<Response>;
	fetchHandlers[0]({
		request: new Request(appUrl),
		respondWith: (p: Promise<Response>) => {
			navRespPromise = p;
		},
		waitUntil: (p: Promise<unknown>) => bgPromises.push(p),
	});
	const navResp = await navRespPromise;
	assertEquals(await navResp.text(), '<html>v1</html>');

	// 2. While slow background revalidation is in-flight, run a cache:'reload' navigation (network-first)
	let reloadRespPromise!: Promise<Response>;
	const reloadReq = new Request(appUrl);
	Object.defineProperty(reloadReq, 'cache', { value: 'reload' });
	fetchHandlers[0]({
		request: reloadReq,
		respondWith: (p: Promise<Response>) => {
			reloadRespPromise = p;
		},
		waitUntil: () => {},
	});
	const reloadResp = await reloadRespPromise;
	assertEquals(await reloadResp.text(), '<html>v2-reload</html>');
	assertEquals(await (await mockCache.match(appUrl))?.text(), '<html>v2-reload</html>');

	// 3. Release the older slow background revalidation -> it MUST NOT overwrite v2-reload with stale-v1.5!
	releaseSlowStale();
	await Promise.all(bgPromises);
	assertEquals(await (await mockCache.match(appUrl))?.text(), '<html>v2-reload</html>');

	// 4. Request for ?safe=1 must bypass CacheStorage and NOT overwrite canonical cached app.html
	let safeRespPromise!: Promise<Response>;
	fetchHandlers[0]({
		request: new Request(`${appUrl}?safe=1`),
		respondWith: (p: Promise<Response>) => {
			safeRespPromise = p;
		},
		waitUntil: () => {},
	});
	const safeResp = await safeRespPromise;
	assertEquals(await safeResp.text(), '<html>safe</html>');
	assertEquals(await (await mockCache.match(appUrl))?.text(), '<html>v2-reload</html>');
});

Deno.test('Phase 3 SW hardening: swMeta persists activeAppEtag across SW restart and guards protocolVersion mismatch', async () => {
	const swIdbState = new Map<string, unknown>();
	const makeMockIdb = () => ({
		open: () => {
			const req: Record<string, unknown> = {};
			queueMicrotask(() => {
				const db = {
					objectStoreNames: { contains: () => true },
					createObjectStore: () => ({}),
					close: () => {},
					transaction: () => ({
						objectStore: () => ({
							get: (k: string) => {
								const r: Record<string, unknown> = { result: swIdbState.get(k) };
								queueMicrotask(() => {
									if (typeof r.onsuccess === 'function') (r.onsuccess as (e: unknown) => void)({ target: r });
								});
								return r;
							},
							put: (v: unknown, k: string) => {
								swIdbState.set(k, v);
								const r: Record<string, unknown> = {};
								queueMicrotask(() => {
									if (typeof r.onsuccess === 'function') (r.onsuccess as (e: unknown) => void)({ target: r });
								});
								return r;
							},
						}),
						set oncomplete(fn: () => void) {
							queueMicrotask(() => fn());
						},
					}),
				};
				req.result = db;
				if (typeof req.onsuccess === 'function') (req.onsuccess as (e: unknown) => void)({ target: req });
			});
			return req;
		},
	});

	const cacheEntries = new Map<string, Response>();
	const mockCaches = {
		open: () =>
			Promise.resolve({
				match: (req: string | Request) => Promise.resolve(cacheEntries.get(typeof req === 'string' ? req : req.url)),
				put: (req: string | Request, resp: Response) => {
					cacheEntries.set(typeof req === 'string' ? req : req.url, resp);
					return Promise.resolve();
				},
				keys: () => Promise.resolve([...cacheEntries.keys()].map((u) => new Request(u))),
			}),
		keys: () => Promise.resolve(['tiddlypwa:v2:/wiki/']),
		delete: () => Promise.resolve(true),
	};

	const bootSwInstance = (broadcasts: unknown[]) => {
		const listeners = new Map<string, Array<(evt: Record<string, unknown>) => void>>();
		const mockClients = {
			matchAll: () =>
				Promise.resolve([
					{
						postMessage: (m: unknown) => broadcasts.push(m),
					},
				]),
			claim: () => Promise.resolve(),
		};
		const mockSelf: Record<string, unknown> = {
			registration: { scope: 'https://tw.lab.hole/wiki/' },
			location: new URL('https://tw.lab.hole/wiki/sw.js'),
			clients: mockClients,
			addEventListener: (type: string, fn: (evt: Record<string, unknown>) => void) => {
				if (!listeners.has(type)) listeners.set(type, []);
				listeners.get(type)!.push(fn);
			},
			skipWaiting: () => Promise.resolve(),
		};
		const mockFetch = () =>
			Promise.resolve(
				new Response('<html>v7</html>', {
					status: 200,
					headers: { 'content-type': 'text/html; charset=utf-8', etag: '"etag-v7-b"' },
				}),
			);
		new Function('self', 'location', 'caches', 'fetch', 'indexedDB', 'clients', swSource)(
			mockSelf,
			mockSelf.location,
			mockCaches,
			mockFetch,
			makeMockIdb(),
			mockClients,
		);
		return listeners;
	};

	// Instance 1: reload navigation caches v7 and persists activeAppEtag into IDB swMeta
	const broadcasts1: unknown[] = [];
	const listeners1 = bootSwInstance(broadcasts1);
	const appUrl = 'https://tw.lab.hole/wiki/app.html';
	let reloadRespPromise!: Promise<Response>;
	const reloadReq = new Request(appUrl);
	Object.defineProperty(reloadReq, 'cache', { value: 'reload' });
	listeners1.get('fetch')![0]({
		request: reloadReq,
		respondWith: (p: Promise<Response>) => {
			reloadRespPromise = p;
		},
		waitUntil: () => {},
	});
	const reloadResp = await reloadRespPromise;
	assertEquals(await reloadResp.text(), '<html>v7</html>');

	// Instance 2 (simulated SW process restart): must hydrate activeAppEtag from IDB
	const broadcasts2: unknown[] = [];
	const listeners2 = bootSwInstance(broadcasts2);
	const debugReplies: Array<Record<string, unknown>> = [];
	const waits2: Promise<unknown>[] = [];
	listeners2.get('message')![0]({
		data: { protocolVersion: 3, op: 'debug-state' },
		ports: [{ postMessage: (m: Record<string, unknown>) => debugReplies.push(m) }],
		waitUntil: (p: Promise<unknown>) => waits2.push(p),
	});
	await Promise.all(waits2);
	assertEquals(debugReplies.length, 1);
	assertEquals(debugReplies[0].protocolVersion, 3);
	assertEquals(debugReplies[0].activeAppEtag, '"etag-v7-b"');

	// Protocol mismatch guard: stale client sending protocolVersion=1 gets EPROTOCOL_MISMATCH + refresh broadcast
	const mismatchReplies: Array<Record<string, unknown>> = [];
	const waits3: Promise<unknown>[] = [];
	listeners2.get('message')![0]({
		data: { protocolVersion: 1, op: 'debug-state' },
		ports: [{ postMessage: (m: Record<string, unknown>) => mismatchReplies.push(m) }],
		waitUntil: (p: Promise<unknown>) => waits3.push(p),
	});
	await Promise.all(waits3);
	assertEquals(mismatchReplies.length, 1);
	assertEquals(mismatchReplies[0].ok, false);
	assertEquals(mismatchReplies[0].error, 'EPROTOCOL_MISMATCH');
	assertEquals(mismatchReplies[0].protocolVersion, 3);
	assertEquals(mismatchReplies[0].reloadRequired, true);
	assert(
		broadcasts2.some((b) =>
			typeof b === 'object' && b !== null &&
			(b as Record<string, unknown>).op === 'refresh' &&
			(b as Record<string, unknown>).reason === 'protocol-mismatch'
		),
		'SW must broadcast refresh on protocol mismatch',
	);
});

Deno.test('Service Worker root-scope custom domain: GET / returns synthetic 302 to /app.html, /admin/* and /healthz bypass SW, redirected responses never cached', async () => {
	const swSource = await Deno.readTextFile('output/app/sw.js');
	const listeners = new Map<string, Array<(evt: Record<string, unknown>) => void>>();
	const cacheStore = new Map<string, Response>();
	const fetchedUrls: string[] = [];

	const fakeCaches = {
		open: (_name: string) =>
			Promise.resolve({
				match: (req: Request | string) => {
					const key = typeof req === 'string' ? req : req.url;
					return Promise.resolve(cacheStore.get(key));
				},
				put: (req: Request | string, resp: Response) => {
					const key = typeof req === 'string' ? req : req.url;
					cacheStore.set(key, resp);
					return Promise.resolve();
				},
				keys: () => Promise.resolve([...cacheStore.keys()].map((u) => new Request(u))),
			}),
		keys: () => Promise.resolve([]),
		delete: () => Promise.resolve(true),
	};

	const fakeSelf: Record<string, unknown> = {
		location: { origin: 'https://notes.example.com', href: 'https://notes.example.com/sw.js' },
		registration: { scope: 'https://notes.example.com/' },
		caches: fakeCaches,
		clients: {
			matchAll: () => Promise.resolve([]),
			claim: () => Promise.resolve(),
			openWindow: () => Promise.resolve(null),
		},
		skipWaiting: () => Promise.resolve(),
		addEventListener: (type: string, fn: (evt: Record<string, unknown>) => void) => {
			const list = listeners.get(type) || [];
			list.push(fn);
			listeners.set(type, list);
		},
		fetch: (input: Request | string) => {
			const url = typeof input === 'string' ? input : input.url;
			fetchedUrls.push(url);
			const resp = new Response('<html>redirected</html>', {
				status: 200,
				headers: { 'content-type': 'text/html' },
			});
			Object.defineProperty(resp, 'redirected', { value: true });
			Object.defineProperty(resp, 'url', { value: 'https://notes.example.com/app.html' });
			return Promise.resolve(resp);
		},
	};

	const fn = new Function('self', 'caches', 'fetch', swSource);
	fn(fakeSelf, fakeCaches, fakeSelf.fetch);
	const fetchHandler = listeners.get('fetch')![0];

	// 1. GET / at root scope returns synthetic 302 to /app.html preserving query string without hitting network
	const rootCaptured: Array<Promise<Response>> = [];
	fetchHandler({
		request: new Request('https://notes.example.com/?safe=1', { method: 'GET' }),
		respondWith: (p: Promise<Response>) => {
			rootCaptured.push(p);
		},
	});
	assertEquals(rootCaptured.length, 1);
	const rootResp = await rootCaptured[0];
	assertEquals(rootResp.status, 302);
	assertEquals(rootResp.headers.get('location'), 'https://notes.example.com/app.html?safe=1');
	assertEquals(fetchedUrls.length, 0);

	// 2. /healthz, /admin/*, /api/admin/* bypass SW interception completely
	for (
		const bypassUrl of [
			'https://notes.example.com/healthz',
			'https://notes.example.com/admin/app.js',
			'https://notes.example.com/api/admin/backup',
		]
	) {
		let intercepted = false;
		fetchHandler({
			request: new Request(bypassUrl, { method: 'GET' }),
			respondWith: () => {
				intercepted = true;
			},
		});
		assertEquals(intercepted, false, `Expected SW to bypass ${bypassUrl}`);
	}

	// 3. Redirected network responses must NOT be cached
	const navCaptured: Array<Promise<Response>> = [];
	const navReq = new Request('https://notes.example.com/other.html', { method: 'GET', cache: 'no-store' });
	Object.defineProperty(navReq, 'mode', { value: 'navigate' });
	fetchHandler({
		request: navReq,
		respondWith: (p: Promise<Response>) => {
			navCaptured.push(p);
		},
	});
	assertEquals(navCaptured.length, 1);
	const navResp = await navCaptured[0];
	assertEquals(navResp.status, 302);
	assertEquals(navResp.headers.get('location'), 'https://notes.example.com/app.html');
	assertEquals(cacheStore.size, 0);
});
