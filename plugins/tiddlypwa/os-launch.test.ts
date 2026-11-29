import { assert, assertEquals } from '@std/assert';
import { getGenericFallbackManifest, TiddlyPWASyncApp } from '../../server/app.ts';
import type { Datastore } from '../../server/data.d.ts';

const osLaunchSource = Deno.readTextFileSync('./plugins/tiddlypwa/os-launch.js');
const webAppManifestSource = Deno.readTextFileSync('./plugins/web-app-manifest/main.js');
const linkTagSource = Deno.readTextFileSync('./plugins/web-app-manifest/link-tag.tid');

interface MockTiddler {
	title: string;
	text?: string;
	type?: string;
	tags?: string[];
	fields?: Record<string, unknown>;
	isDraft?: () => boolean;
	[key: string]: unknown;
}

interface DispatchedEvent {
	type: string;
	param?: string;
	tiddlerTitle?: string;
}

interface LaunchParamsLike {
	targetURL?: string;
	files?: Array<{ getFile: () => Promise<File> }>;
}

interface OsLaunchApi {
	name: string;
	after: string[];
	parseActionFromUrl: (urlOrSearch: string | null | undefined) => string | null;
	scrubActionQueryParam: (win: unknown) => boolean;
	resolveFileMimeType: (fileName: string, declaredType?: string) => string | null;
	handleLaunchedFiles: (
		files: Array<{ getFile?: () => Promise<File> } | File>,
		tw: unknown,
	) => Promise<{
		processedFiles: number;
		skippedFiles: number;
		queuedTiddlers: number;
		viaMessage: boolean;
		importTitle: string;
	}>;
	dispatchAction: (
		action: string,
		tw: unknown,
		options?: { now?: Date },
	) => {
		action: string;
		handled: boolean;
		handledByPlugin?: boolean;
		title?: string;
		draftTitle?: string;
		created?: boolean;
	};
	captureActionFromLocation: (win: unknown) => string | null;
	installLaunchQueueConsumer: (win: unknown, tw: unknown) => boolean;
	flushPending: (
		tw: unknown,
		options?: { now?: Date },
	) => Promise<{
		actions: Array<{ action: string; handled: boolean; handledByPlugin?: boolean; title?: string }>;
		filesResult: {
			processedFiles: number;
			skippedFiles: number;
			queuedTiddlers: number;
			viaMessage: boolean;
			importTitle: string;
		} | null;
	}>;
	getPendingState: () => { actions: string[]; fileCount: number };
	resetPendingState: () => void;
	startup: () => void;
}

function loadOsLaunchModule(tw: unknown, win: unknown, doc: unknown = { title: 'Wiki' }): OsLaunchApi {
	const exportsObj: Record<string, unknown> = {};
	const moduleObj = { exports: exportsObj };
	const fn = new Function('$tw', 'window', 'document', 'exports', 'module', osLaunchSource);
	fn(tw, win, doc, exportsObj, moduleObj);
	return moduleObj.exports as unknown as OsLaunchApi;
}

function createMockTw(options?: {
	ready?: boolean;
	handleEvents?: Record<string, boolean>;
	tiddlers?: Record<string, MockTiddler>;
	deserializeTiddlers?: (type: string, text: string, fields: Record<string, unknown>) => Array<Record<string, unknown>>;
}) {
	const store = new Map<string, MockTiddler>(Object.entries(options?.tiddlers || {}));
	const navigated: string[] = [];
	const dispatched: DispatchedEvent[] = [];
	const handleEvents = options?.handleEvents || {};
	let isReadyFlag = options?.ready ?? true;

	const tw = {
		browser: true,
		syncadaptor: {
			isReady: () => isReadyFlag,
			setReady: (val: boolean) => {
				isReadyFlag = val;
			},
		},
		wiki: {
			addTiddler: (t: MockTiddler) => {
				store.set(t.title, t);
			},
			getTiddler: (title: string) => store.get(title),
			tiddlerExists: (title: string) => store.has(title),
			getTiddlerText: (title: string) => store.get(title)?.text,
			generateNewTitle: (baseTitle: string) => {
				if (!store.has(baseTitle)) return baseTitle;
				let i = 1;
				while (store.has(`${baseTitle} ${i}`)) i++;
				return `${baseTitle} ${i}`;
			},
			deserializeTiddlers: options?.deserializeTiddlers,
		},
		Tiddler: class {
			title = '';
			constructor(fields: MockTiddler) {
				Object.assign(this, fields);
			}
		},
		Story: class {
			constructor() {}
			navigateTiddler(title: string) {
				navigated.push(title);
			}
		},
		rootWidget: {
			dispatchEvent: (evt: DispatchedEvent) => {
				dispatched.push(evt);
				// In TW5, returning false means the event was handled (stopped propagation).
				return handleEvents[evt.type] ? false : true;
			},
		},
		utils: {
			formatDateString: (_d: Date, fmt: string) => {
				if (fmt === 'YYYY-0MM-0DD') return '2026-11-28';
				if (fmt === 'DDth MMM YYYY') return '28th Nov 2026';
				return '2026-11-28 10:00:00';
			},
			parseStringArray: (raw: string) => raw.trim().split(/\s+/).filter(Boolean),
		},
	};

	return { tw, store, navigated, dispatched };
}

function createMockWindow(search = '', pathname = '/abc123def456ghi789jkl/app.html', hash = '') {
	let consumer: ((params: LaunchParamsLike) => Promise<void> | void) | null = null;
	const replacedUrls: string[] = [];

	const win = {
		location: {
			href: `https://wiki.example${pathname}${search}${hash}`,
			origin: 'https://wiki.example',
			protocol: 'https:',
			pathname,
			search,
			hash,
		},
		history: {
			replaceState: (_state: unknown, _title: string, url: string) => {
				replacedUrls.push(url);
				const qIdx = url.indexOf('?');
				const hIdx = url.indexOf('#');
				if (qIdx >= 0) {
					win.location.search = hIdx >= 0 ? url.slice(qIdx, hIdx) : url.slice(qIdx);
				} else {
					win.location.search = '';
				}
			},
		},
		launchQueue: {
			setConsumer: (fn: (params: LaunchParamsLike) => Promise<void> | void) => {
				consumer = fn;
			},
		},
		triggerLaunch: async (params: LaunchParamsLike) => {
			if (!consumer) throw new Error('launchQueue consumer not registered');
			await consumer(params);
		},
		replacedUrls,
	};
	return win;
}

Deno.test('os-launch: ?action=quick-capture dispatches tm-pwa-quick-capture when plugin handles it and scrubs URL', () => {
	const { tw, dispatched, store } = createMockTw({
		handleEvents: { 'tm-pwa-quick-capture': true },
	});
	const win = createMockWindow('?action=quick-capture&keep=1', '/abc/app.html', '#section');
	const api = loadOsLaunchModule(tw, win);

	assert(api.after.includes('story'));
	api.startup();

	assertEquals(dispatched.length, 1);
	assertEquals(dispatched[0].type, 'tm-pwa-quick-capture');
	assertEquals(store.size, 0);
	assertEquals(win.replacedUrls, ['/abc/app.html?keep=1#section']);
});

Deno.test('os-launch: ?action=quick-capture falls back to creating an Inbox draft when unhandled', () => {
	const { tw, dispatched, store, navigated } = createMockTw({
		handleEvents: { 'tm-pwa-quick-capture': false },
		tiddlers: {
			'$:/config/TiddlyPWA/Capture/DefaultTags': {
				title: '$:/config/TiddlyPWA/Capture/DefaultTags',
				text: 'Inbox Quick',
			},
		},
	});
	const win = createMockWindow('?action=quick-capture');
	const api = loadOsLaunchModule(tw, win);

	api.startup();

	assertEquals(dispatched.length, 1);
	assertEquals(dispatched[0].type, 'tm-pwa-quick-capture');
	assertEquals(navigated.length, 1);
	const draftTitle = navigated[0];
	assert(draftTitle.startsWith("Draft of 'Quick Note "));
	const draft = store.get(draftTitle);
	assert(draft);
	assertEquals(draft.tags, ['Inbox', 'Quick']);
	assertEquals(win.replacedUrls, ['/abc123def456ghi789jkl/app.html']);
});

Deno.test('os-launch: ?action=voice-memo dispatches tm-pwa-voice-memo and cleans query param', () => {
	const { tw, dispatched } = createMockTw({
		handleEvents: { 'tm-pwa-voice-memo': true },
	});
	const win = createMockWindow('?action=voice-memo');
	const api = loadOsLaunchModule(tw, win);

	api.startup();

	assertEquals(dispatched.length, 1);
	assertEquals(dispatched[0].type, 'tm-pwa-voice-memo');
	assertEquals(win.replacedUrls, ['/abc123def456ghi789jkl/app.html']);
});

Deno.test('os-launch: ?action=journal creates today journal if absent and navigates without overwriting existing', () => {
	const { tw, store, navigated } = createMockTw({
		tiddlers: {
			'$:/config/NewJournal/Title': { title: '$:/config/NewJournal/Title', text: 'DDth MMM YYYY' },
			'$:/config/NewJournal/Tags': { title: '$:/config/NewJournal/Tags', text: 'Journal Daily' },
			'$:/config/NewJournal/Text': { title: '$:/config/NewJournal/Text', text: 'Initial journal body' },
		},
	});
	const win = createMockWindow('?action=journal');
	const api = loadOsLaunchModule(tw, win);

	api.startup();

	assertEquals(navigated, ['28th Nov 2026']);
	const created = store.get('28th Nov 2026');
	assert(created);
	assertEquals(created.text, 'Initial journal body');
	assertEquals(created.tags, ['Journal', 'Daily']);
	assertEquals(win.replacedUrls, ['/abc123def456ghi789jkl/app.html']);

	// Modify journal and re-dispatch: must NOT overwrite existing content.
	created.text = 'User edited journal';
	const res = api.dispatchAction('journal', tw);
	assertEquals(res.created, false);
	assertEquals(store.get('28th Nov 2026')?.text, 'User edited journal');
	assertEquals(navigated, ['28th Nov 2026', '28th Nov 2026']);
});

Deno.test('os-launch: launchQueue routes .tid, .md, .json, .txt files to $:/Import preview and skips unsupported files', async () => {
	const { tw, store, navigated } = createMockTw({
		handleEvents: { 'tm-import-tiddlers': false },
	});
	const win = createMockWindow('');
	const api = loadOsLaunchModule(tw, win);
	api.startup();

	const tidFile = new File(['title: Imported Tid\ntags: Alpha\n\nHello from tid'], 'note.tid', {
		type: 'application/x-tiddler',
	});
	const mdFile = new File(['# Heading\nMarkdown body'], 'readme.md', { type: 'text/markdown' });
	const jsonFile = new File(
		[JSON.stringify([{ title: 'From JSON', text: 'JSON payload' }])],
		'bundle.json',
		{ type: 'application/json' },
	);
	const txtFile = new File(['Plain text note'], 'scratch.txt', { type: 'text/plain' });
	const badFile = new File(['binary'], 'malware.exe', { type: 'application/octet-stream' });

	await win.triggerLaunch({
		targetURL: 'https://wiki.example/abc/app.html?action=open-file',
		files: [
			{ getFile: () => Promise.resolve(tidFile) },
			{ getFile: () => Promise.resolve(mdFile) },
			{ getFile: () => Promise.resolve(jsonFile) },
			{ getFile: () => Promise.resolve(txtFile) },
			{ getFile: () => Promise.resolve(badFile) },
		],
	});

	// Must route through $:/Import preview (never auto-write individual tiddlers directly to store).
	assertEquals(store.has('Imported Tid'), false);
	assertEquals(store.has('From JSON'), false);
	assertEquals(navigated, ['$:/Import']);

	const importTid = store.get('$:/Import');
	assert(importTid);
	assertEquals(importTid['plugin-type'], 'import');
	assertEquals(importTid.status, 'pending');
	assertEquals(importTid.type, 'application/json');
	const parsed = JSON.parse(String(importTid.text)) as { tiddlers: Record<string, Record<string, unknown>> };
	assertEquals(Object.keys(parsed.tiddlers).sort(), ['From JSON', 'Imported Tid', 'readme', 'scratch']);
	assertEquals(parsed.tiddlers['Imported Tid'].text, 'Hello from tid');
	assertEquals(parsed.tiddlers['readme'].type, 'text/markdown');
	assertEquals(parsed.tiddlers['scratch'].type, 'text/plain');
});

Deno.test('os-launch: launchQueue uses tm-import-tiddlers when navigator widget handles it', async () => {
	const { tw, dispatched, store } = createMockTw({
		handleEvents: { 'tm-import-tiddlers': true },
	});
	const win = createMockWindow('');
	const api = loadOsLaunchModule(tw, win);
	api.startup();

	const mdFile = new File(['Hello MD'], 'clip.md', { type: 'text/markdown' });
	await win.triggerLaunch({
		files: [{ getFile: () => Promise.resolve(mdFile) }],
	});

	assertEquals(dispatched.length, 1);
	assertEquals(dispatched[0].type, 'tm-import-tiddlers');
	const payload = JSON.parse(dispatched[0].param || '[]') as Array<{ title: string; text: string }>;
	assertEquals(payload.length, 1);
	assertEquals(payload[0].title, 'clip');
	assertEquals(payload[0].text, 'Hello MD');
	assertEquals(store.size, 0);
});

Deno.test('os-launch: locked vault defers ?action and launchQueue files until flushPending()', async () => {
	const { tw, dispatched, store, navigated } = createMockTw({
		ready: false,
		handleEvents: { 'tm-pwa-voice-memo': true, 'tm-import-tiddlers': false },
	});
	const win = createMockWindow('?action=voice-memo');
	const api = loadOsLaunchModule(tw, win);

	api.startup();
	// Action should be scrubbed from URL and queued, not dispatched yet.
	assertEquals(win.replacedUrls, ['/abc123def456ghi789jkl/app.html']);
	assertEquals(dispatched.length, 0);
	assertEquals(api.getPendingState(), { actions: ['voice-memo'], fileCount: 0 });

	const txtFile = new File(['Deferred note'], 'later.txt', { type: 'text/plain' });
	await win.triggerLaunch({
		files: [{ getFile: () => Promise.resolve(txtFile) }],
	});
	assertEquals(api.getPendingState(), { actions: ['voice-memo'], fileCount: 1 });
	assertEquals(store.size, 0);

	// Unlock completes -> PWAStorage.afterUnlock() calls flushPending($tw).
	tw.syncadaptor.setReady(true);
	const result = await api.flushPending(tw);
	assertEquals(result.actions.length, 1);
	assertEquals(result.actions[0].action, 'voice-memo');
	assertEquals(dispatched[0].type, 'tm-pwa-voice-memo');
	assertEquals(result.filesResult?.processedFiles, 1);
	assertEquals(result.filesResult?.queuedTiddlers, 1);
	assertEquals(navigated, ['$:/Import']);
	assertEquals(api.getPendingState(), { actions: [], fileCount: 0 });
});

Deno.test('web-app-manifest: client manifest schema, stable ./manifest.webmanifest link, and SW update-manifest message', async () => {
	// link-tag.tid must reference stable ./manifest.webmanifest (not data: or blob:)
	assert(linkTagSource.includes('href="./manifest.webmanifest"'));
	assertEquals(linkTagSource.includes('data:application/manifest+json'), false);

	const swMessages: Array<Record<string, unknown>> = [];
	const cachePuts: Array<{ cacheName: string; key: string; body: string; contentType: string | null }> = [];
	let linkHref = './manifest.webmanifest';

	const mockLink = {
		rel: 'manifest',
		getAttribute: (name: string) => (name === 'href' ? linkHref : null),
		setAttribute: (name: string, val: string) => {
			if (name === 'href') linkHref = val;
		},
	};
	const mockDocument = {
		querySelector: () => mockLink,
		createElement: () => mockLink,
		head: { appendChild: () => {} },
		body: { appendChild: () => {}, removeChild: () => {} },
	};
	const mockLocation = {
		href: 'https://wiki.example/abc123def456ghi789jkl/app.html',
		origin: 'https://wiki.example',
		pathname: '/abc123def456ghi789jkl/app.html',
		protocol: 'https:',
	};
	const mockNavigator = {
		serviceWorker: {
			controller: {
				postMessage: (msg: Record<string, unknown>) => swMessages.push(msg),
			},
		},
	};
	const mockCaches = {
		open: (cacheName: string) =>
			Promise.resolve({
				put: async (key: string, resp: Response) => {
					cachePuts.push({
						cacheName,
						key,
						body: await resp.text(),
						contentType: resp.headers.get('content-type'),
					});
				},
			}),
	};

	const mockTw: Record<string, unknown> = {
		browser: true,
		wiki: {
			renderTiddler: (_type: string, title: string) => {
				if (title.endsWith('/name')) return 'My Personal Wiki';
				if (title.endsWith('/theme-color')) return '#123456';
				if (title.endsWith('/background-color')) return '#fafafa';
				return '';
			},
			getTiddlersWithTag: () => [],
			getTiddler: () => null,
			addEventListener: () => {},
		},
		rootWidget: {
			addEventListener: () => {},
		},
	};

	const exportsObj: Record<string, unknown> = {};
	const fn = new Function(
		'$tw',
		'document',
		'location',
		'navigator',
		'caches',
		'exports',
		webAppManifestSource,
	);
	fn(mockTw, mockDocument, mockLocation, mockNavigator, mockCaches, exportsObj);

	(exportsObj.startup as () => void)();
	// Allow microtask for CacheStorage write to settle
	await new Promise((r) => setTimeout(r, 10));

	assertEquals(linkHref, './manifest.webmanifest');
	assertEquals(linkHref.startsWith('blob:'), false);
	assertEquals(swMessages.length, 1);
	assertEquals(swMessages[0].op, 'update-manifest');
	assertEquals(swMessages[0].url, 'https://wiki.example/abc123def456ghi789jkl/manifest.webmanifest');

	const manifest = JSON.parse(String(swMessages[0].manifestJson)) as Record<string, unknown>;
	assertEquals(manifest.name, 'My Personal Wiki');
	assertEquals(manifest.display, 'standalone');
	assertEquals(manifest.launch_handler, { client_mode: ['focus-existing', 'auto'] });

	const shortcuts = manifest.shortcuts as Array<{ url: string; name: string }>;
	assertEquals(shortcuts.map((s) => s.url), [
		'./app.html?action=quick-capture',
		'./app.html?action=journal',
		'./app.html?action=voice-memo',
	]);

	const shareTarget = manifest.share_target as {
		action: string;
		method: string;
		enctype: string;
		params: { title: string; text: string; url: string; files: Array<{ name: string; accept: string[] }> };
	};
	assertEquals(shareTarget.action, './share-target');
	assertEquals(shareTarget.method, 'POST');
	assertEquals(shareTarget.enctype, 'multipart/form-data');
	assertEquals(shareTarget.params.files[0].name, 'media');
	assert(shareTarget.params.files[0].accept.includes('.tid'));

	const fileHandlers = manifest.file_handlers as Array<{ action: string; accept: Record<string, string[]> }>;
	assertEquals(fileHandlers.length, 1);
	assertEquals(fileHandlers[0].action, './app.html?action=open-file');
	assertEquals(fileHandlers[0].accept['application/x-tiddler'], ['.tid']);
	assertEquals(fileHandlers[0].accept['text/markdown'], ['.md', '.markdown']);
	assertEquals(fileHandlers[0].accept['application/json'], ['.json']);
	assertEquals(fileHandlers[0].accept['text/plain'], ['.txt']);

	// CacheStorage mirror
	assertEquals(cachePuts.length, 1);
	assertEquals(cachePuts[0].cacheName, 'tiddlypwa:v2:/abc123def456ghi789jkl/');
	assertEquals(cachePuts[0].key, 'https://wiki.example/abc123def456ghi789jkl/manifest.webmanifest');
	assertEquals(cachePuts[0].contentType, 'application/manifest+json; charset=utf-8');
});

Deno.test('server generic fallback manifest.webmanifest satisfies ZK invariant and RFC-02 schema', async () => {
	const fallback = getGenericFallbackManifest();
	assertEquals(fallback.name, 'TiddlyPWA');
	assertEquals(fallback.short_name, 'TiddlyPWA');
	assertEquals(fallback.start_url, './app.html');
	assertEquals(fallback.scope, './');
	assertEquals(fallback.display, 'standalone');
	assertEquals(fallback.launch_handler, { client_mode: ['focus-existing', 'auto'] });

	const halftoken = 'abcdefghijk123456789012';
	const mockDb = {
		getWikiByPrefix: (prefix: string) =>
			prefix === halftoken
				? { token: halftoken + halftoken, salt: null, authcode: null, key_envelope: null, key_envelope_version: 0 }
				: null,
	} as unknown as Datastore;

	const app = new TiddlyPWASyncApp(mockDb, 'AAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
	try {
		const getResp = await app.handle(new Request(`https://wiki.example/${halftoken}/manifest.webmanifest`));
		assertEquals(getResp.status, 200);
		assertEquals(getResp.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
		const served = await getResp.json();
		assertEquals(served, fallback);

		const headResp = await app.handle(
			new Request(`https://wiki.example/${halftoken}/manifest.webmanifest`, { method: 'HEAD' }),
		);
		assertEquals(headResp.status, 200);
		assertEquals(headResp.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
		assertEquals(await headResp.text(), '');
	} finally {
		app.shutdown();
	}
});
