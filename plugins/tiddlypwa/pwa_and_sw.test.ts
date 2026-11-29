import { assert, assertEquals } from '@std/assert';

const manifestSource = Deno.readTextFileSync('./plugins/web-app-manifest/main.js');
const swSource = Deno.readTextFileSync('./plugins/tiddlypwa/sw.js');
const mainSource = Deno.readTextFileSync('./plugins/tiddlypwa/main.js');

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

	new Function('self', 'location', 'caches', 'fetch', 'indexedDB', 'clients', swSource)(
		selfMock,
		selfMock.location,
		cachesMock,
		fetchMock,
		{ open: () => ({}) },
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

Deno.test('uploadAppWiki uses op:uploadplugins, handles EFORBIDDEN/ETOOLARGE cleanly, and falls back to uploadapp on EPROTO', async () => {
	const encodingSource = Deno.readTextFileSync('./plugins/tiddlypwa/encoding.js');
	const encMod: { exports: Record<string, unknown> } = { exports: {} };
	new Function('$tw', 'module', encodingSource)({ browser: true }, encMod);

	const tiddlers = new Map<
		string,
		{ title: string; fields: Record<string, unknown>; getFieldString?: (k: string) => string }
	>();
	const makeTid = (fields: Record<string, unknown>) => ({
		title: String(fields.title),
		fields,
		getFieldString: (k: string) => String(fields[k] ?? ''),
	});
	tiddlers.set(
		'$:/core',
		makeTid({ title: '$:/core', type: 'application/json', 'plugin-type': 'plugin', text: '{"tiddlers":{}}' }),
	);
	tiddlers.set(
		'$:/plugins/mblackman/tiddlypwa',
		makeTid({
			title: '$:/plugins/mblackman/tiddlypwa',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: '{"tiddlers":{}}',
		}),
	);
	tiddlers.set(
		'$:/plugins/tiddlywiki/highlight',
		makeTid({
			title: '$:/plugins/tiddlywiki/highlight',
			type: 'application/json',
			'plugin-type': 'plugin',
			version: '5.4.1',
			text: '{"tiddlers":{"$:/plugins/tiddlywiki/highlight/readme":{"text":"hi"}}}',
		}),
	);
	tiddlers.set(
		'$:/plugins/tiddlywiki/markdown/draft',
		makeTid({
			title: '$:/plugins/tiddlywiki/markdown/draft',
			type: 'application/json',
			'plugin-type': 'plugin',
			'draft.of': '$:/plugins/tiddlywiki/markdown',
			text: '{"tiddlers":{}}',
		}),
	);
	tiddlers.set(
		'$:/temp/info-plugin',
		makeTid({
			title: '$:/temp/info-plugin',
			type: 'application/json',
			'plugin-type': 'info',
			text: '{"tiddlers":{}}',
		}),
	);
	tiddlers.set('MyNote', makeTid({ title: 'MyNote', text: 'Normal tiddler' }));

	const alerts: string[] = [];
	const wiki = {
		getTiddler: (title: string) => tiddlers.get(title) ?? null,
		getTiddlerText: (_title: string, def = '') => def,
		addTiddler: (t: { title: string; text?: string }) => {
			tiddlers.set(t.title, makeTid(t as unknown as Record<string, unknown>));
		},
		renderTiddler: (_type: string, title: string) => (title.endsWith('sw.js') ? '// sw' : '<html>app</html>'),
		unregisterPluginTiddlers: () => [],
		readPluginInfo: () => {},
		registerPluginTiddlers: () => {},
		unpackPluginTiddlers: () => {},
		allTitles: () => [...tiddlers.keys()],
		getTiddlers: () => [...tiddlers.keys()],
		addEventListener: () => {},
	};
	const $tw = {
		browser: true,
		wiki,
		utils: {
			Logger: class {
				log() {}
				alert(msg: string) {
					alerts.push(msg);
				}
			},
			domMaker: () => ({}),
		},
		hooks: { invokeHook: () => {} },
		rootWidget: { addEventListener: () => {} },
		syncer: { updateDirtyStatus: () => {} },
	};
	const _location = {
		origin: 'https://tw.lab.hole',
		pathname: '/half/app.html',
		href: 'https://tw.lab.hole/half/app.html',
		toString: () => 'https://tw.lab.hole/half/app.html',
	};
	const _document = {
		location: _location,
		addEventListener: () => {},
	};
	const _window = {
		addEventListener: () => {},
		setTimeout,
		clearTimeout,
	};

	const mainMod: { exports: { adaptorClass?: new (opts: { wiki: unknown }) => Record<string, unknown> } } = {
		exports: {},
	};
	const recordedRequests: Array<{ url: string; body: Record<string, unknown> | null }> = [];
	let fetchHandler: (url: string, init?: RequestInit) => Response = () =>
		new Response(JSON.stringify({ urlprefix: 'other/' }), { status: 200 });

	const mockFetch = (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		let parsedBody: Record<string, unknown> | null = null;
		if (typeof init?.body === 'string') {
			parsedBody = JSON.parse(init.body) as Record<string, unknown>;
		}
		recordedRequests.push({ url, body: parsedBody });
		return Promise.resolve(fetchHandler(url, init));
	};

	new Function(
		'$tw',
		'require',
		'document',
		'window',
		'navigator',
		'location',
		'fetch',
		'indexedDB',
		'exports',
		mainSource,
	)(
		$tw,
		(id: string) => {
			if (id.endsWith('/encoding.js')) return encMod.exports;
			if (id.endsWith('/argon2ian.js')) return { ArgonWorker: class {} };
			if (id.endsWith('/bootstrap.js')) return { BootstrapModal: class {} };
			return {};
		},
		_document,
		_window,
		{},
		_location,
		mockFetch,
		{ open: () => ({}) },
		mainMod.exports,
	);

	const adaptor = new mainMod.exports.adaptorClass!({ wiki }) as {
		collectUserPluginTiddlers: () => Array<Record<string, string>>;
		uploadAppWiki: (vars?: Record<string, string>) => Promise<void>;
	};

	// collectUserPluginTiddlers excludes protected core/tiddlypwa, drafts, temp, and normal tiddlers
	const collected = adaptor.collectUserPluginTiddlers();
	assertEquals(collected.map((p) => p.title), ['$:/plugins/tiddlywiki/highlight']);

	// 1. 403 EFORBIDDEN surfaces "Upload failed:" + alert + actionable hint
	alerts.length = 0;
	recordedRequests.length = 0;
	fetchHandler = () => new Response(JSON.stringify({ error: 'EFORBIDDEN' }), { status: 403 });
	await adaptor.uploadAppWiki({ uploadUrl: 'https://tw.lab.hole/tid.dly', uploadToken: 'abcd1234' });
	assertEquals(recordedRequests.length, 1);
	assertEquals(recordedRequests[0].body?.op, 'uploadplugins');
	const forbiddenText = String(tiddlers.get('$:/status/TiddlyPWAUploadResult')?.fields.text ?? '');
	assert(forbiddenText.startsWith('Upload failed:'), `Expected Upload failed heading, got: ${forbiddenText}`);
	assert(forbiddenText.includes('ALLOW_PLUGIN_UPLOAD'), `Expected ALLOW_PLUGIN_UPLOAD hint, got: ${forbiddenText}`);
	assertEquals(alerts.length, 1);
	assertEquals(tiddlers.get('$:/status/TiddlyPWAUploading')?.fields.text, 'no');

	// 2. 413 ETOOLARGE surfaces "Upload failed:" + size limit hint
	alerts.length = 0;
	fetchHandler = () => new Response(JSON.stringify({ error: 'ETOOLARGE' }), { status: 413 });
	await adaptor.uploadAppWiki({ uploadUrl: 'https://tw.lab.hole/tid.dly', uploadToken: 'abcd1234' });
	const tooLargeText = String(tiddlers.get('$:/status/TiddlyPWAUploadResult')?.fields.text ?? '');
	assert(tooLargeText.startsWith('Upload failed:'));
	assert(tooLargeText.includes('size limit'));
	assertEquals(alerts.length, 1);

	// 3. 200 OK from uploadplugins reports Uploaded: and does not call uploadapp
	alerts.length = 0;
	recordedRequests.length = 0;
	fetchHandler = () => new Response(JSON.stringify({ urlprefix: 'other/', pluginCount: 1 }), { status: 200 });
	await adaptor.uploadAppWiki({ uploadUrl: 'https://tw.lab.hole/tid.dly', uploadToken: 'abcd1234' });
	assertEquals(recordedRequests.length, 1);
	assertEquals(recordedRequests[0].body?.op, 'uploadplugins');
	const okText = String(tiddlers.get('$:/status/TiddlyPWAUploadResult')?.fields.text ?? '');
	assert(okText.startsWith('Uploaded:'));
	assert(okText.includes('https://tw.lab.hole/other/app.html'));
	assertEquals(alerts.length, 0);

	// 4. 400 EPROTO from legacy server falls back to op:uploadapp
	recordedRequests.length = 0;
	fetchHandler = (_url, init) => {
		const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
		if (body.op === 'uploadplugins') {
			return new Response(JSON.stringify({ error: 'EPROTO' }), { status: 400 });
		}
		return new Response(JSON.stringify({ urlprefix: 'other/' }), { status: 200 });
	};
	await adaptor.uploadAppWiki({ uploadUrl: 'https://tw.lab.hole/tid.dly', uploadToken: 'abcd1234' });
	assertEquals(recordedRequests.map((r) => r.body?.op), ['uploadplugins', 'uploadapp']);
	const fallbackText = String(tiddlers.get('$:/status/TiddlyPWAUploadResult')?.fields.text ?? '');
	assert(fallbackText.startsWith('Uploaded:'));
});
