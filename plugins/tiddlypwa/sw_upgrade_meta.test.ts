import { assert, assertEquals } from '@std/assert';
import * as esbuild from 'esbuild';

async function compileSwSource(): Promise<string> {
	const result = await esbuild.build({
		entryPoints: ['src/client/entries/sw.ts'],
		bundle: true,
		format: 'iife',
		target: ['es2022'],
		platform: 'browser',
		legalComments: 'none',
		write: false,
	});
	await esbuild.stop();
	const out = result.outputFiles?.[0]?.text;
	if (!out) throw new Error('Failed to compile src/client/entries/sw.ts');
	return out;
}

const swSource = await compileSwSource();

interface SwTestHarnessOptions {
	scope?: string;
	swIdbState?: Map<string, unknown>;
	cacheEntries?: Map<string, Response>;
	fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
	clientsImpl?: () => Array<{ url?: string; postMessage: (msg: unknown) => void }>;
	rebroadcastDelayMs?: number;
}

function createSwHarness(opts: SwTestHarnessOptions = {}) {
	const scope = opts.scope ?? 'https://tw.lab.hole/wiki/';
	const swIdbState = opts.swIdbState ?? new Map<string, unknown>();
	const cacheEntries = opts.cacheEntries ?? new Map<string, Response>();
	const listeners = new Map<string, Array<(evt: Record<string, unknown>) => void>>();
	const cacheName = `tiddlypwa:v2:${new URL('.', scope).pathname}`;

	const mockIdb = {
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
									if (typeof r.onsuccess === 'function') {
										(r.onsuccess as (e: unknown) => void)({ target: r });
									}
								});
								return r;
							},
							put: (v: unknown, k: string) => {
								swIdbState.set(k, v);
								const r: Record<string, unknown> = {};
								queueMicrotask(() => {
									if (typeof r.onsuccess === 'function') {
										(r.onsuccess as (e: unknown) => void)({ target: r });
									}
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
				if (typeof req.onsuccess === 'function') {
					(req.onsuccess as (e: unknown) => void)({ target: req });
				}
			});
			return req;
		},
	};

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
		keys: () => Promise.resolve([cacheName]),
		delete: () => Promise.resolve(true),
	};

	const mockClients = {
		matchAll: () => Promise.resolve(opts.clientsImpl ? opts.clientsImpl() : []),
		claim: () => Promise.resolve(),
		openWindow: () => Promise.resolve(),
	};

	const mockSelf: Record<string, unknown> = {
		registration: { scope, showNotification: () => Promise.resolve() },
		location: new URL('sw.js', scope),
		clients: mockClients,
		addEventListener: (type: string, fn: (evt: Record<string, unknown>) => void) => {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type)!.push(fn);
		},
		skipWaiting: () => Promise.resolve(),
	};
	if (opts.rebroadcastDelayMs !== undefined) {
		mockSelf.__tiddlypwaProtocolUpgradeRebroadcastDelayMs = opts.rebroadcastDelayMs;
	}

	const mockFetch = opts.fetchImpl ??
		(() =>
			Promise.resolve(
				new Response('<html>app</html>', {
					status: 200,
					headers: { 'content-type': 'text/html; charset=utf-8', etag: '"default-etag"' },
				}),
			));

	new Function('self', 'location', 'caches', 'fetch', 'indexedDB', 'clients', swSource)(
		mockSelf,
		mockSelf.location,
		mockCaches,
		mockFetch,
		mockIdb,
		mockClients,
	);

	async function dispatchLifecycle(type: 'install' | 'activate') {
		const waits: Promise<unknown>[] = [];
		for (const fn of listeners.get(type) ?? []) {
			fn({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
		}
		await Promise.all(waits);
	}

	async function queryDebugState(): Promise<Record<string, unknown>> {
		const replies: Array<Record<string, unknown>> = [];
		const waits: Promise<unknown>[] = [];
		for (const fn of listeners.get('message') ?? []) {
			fn({
				data: { protocolVersion: 3, op: 'debug-state' },
				ports: [{ postMessage: (m: Record<string, unknown>) => replies.push(m) }],
				waitUntil: (p: Promise<unknown>) => waits.push(p),
			});
		}
		await Promise.all(waits);
		assertEquals(replies.length, 1);
		return replies[0];
	}

	return { listeners, swIdbState, cacheEntries, dispatchLifecycle, queryDebugState };
}

Deno.test('Bug #13: 304 Not Modified during install backfills swMeta.activeAppEtag when previously null or mismatched', async () => {
	const appUrl = 'https://tw.lab.hole/wiki/app.html';
	const cachedEtag = '"v091-etag-b"';
	const cacheEntries = new Map<string, Response>([
		[
			appUrl,
			new Response('<html>v0.9.1</html>', {
				status: 200,
				headers: { 'content-type': 'text/html; charset=utf-8', etag: cachedEtag },
			}),
		],
	]);
	const swIdbState = new Map<string, unknown>([
		['swMeta', { protocolVersion: 3, activeAppEtag: null, cacheWriteGen: {}, updatedAt: 100 }],
	]);
	let seenIfNoneMatch: string | null = null;

	const sw = createSwHarness({
		swIdbState,
		cacheEntries,
		fetchImpl: (_input, init) => {
			const headers = new Headers(init?.headers);
			seenIfNoneMatch = headers.get('if-none-match');
			return Promise.resolve(new Response(null, { status: 304 }));
		},
	});

	await sw.dispatchLifecycle('install');
	assertEquals(seenIfNoneMatch, cachedEtag);

	const debugState = await sw.queryDebugState();
	assertEquals(debugState.activeAppEtag, cachedEtag);
});

Deno.test('Bug #13: activate backfills swMeta.activeAppEtag from cached app.html even when offline during install', async () => {
	const appUrl = 'https://tw.lab.hole/wiki/app.html';
	const cachedEtag = '"offline-v091-etag"';
	const cacheEntries = new Map<string, Response>([
		[
			appUrl,
			new Response('<html>v0.9.1</html>', {
				status: 200,
				headers: { 'content-type': 'text/html; charset=utf-8', etag: cachedEtag },
			}),
		],
	]);
	const swIdbState = new Map<string, unknown>([
		['swMeta', { protocolVersion: 3, activeAppEtag: null, cacheWriteGen: {}, updatedAt: 100 }],
	]);

	const sw = createSwHarness({
		swIdbState,
		cacheEntries,
		fetchImpl: () => Promise.reject(new Error('offline')),
	});

	await sw.dispatchLifecycle('install');
	await sw.dispatchLifecycle('activate');

	const debugState = await sw.queryDebugState();
	assertEquals(debugState.activeAppEtag, cachedEtag);
});

Deno.test('Bug #10: activate on protocolVersion upgrade broadcasts refresh immediately and re-broadcasts for late-booting clients', async () => {
	const swIdbState = new Map<string, unknown>([
		['swMeta', { protocolVersion: 2, activeAppEtag: '"v090-etag"', cacheWriteGen: {}, updatedAt: 100 }],
	]);
	const earlyMessages: Array<Record<string, unknown>> = [];
	const lateMessages: Array<Record<string, unknown>> = [];
	let lateClientAttached = false;

	const sw = createSwHarness({
		swIdbState,
		rebroadcastDelayMs: 25,
		clientsImpl: () => {
			const list = [
				{
					url: 'https://tw.lab.hole/wiki/app.html',
					postMessage: (m: unknown) => {
						earlyMessages.push(m as Record<string, unknown>);
						// Simulate a booting cached page attaching its SW message listener after the first broadcast
						lateClientAttached = true;
					},
				},
			];
			if (lateClientAttached) {
				list.push({
					url: 'https://tw.lab.hole/wiki/app.html',
					postMessage: (m: unknown) => {
						lateMessages.push(m as Record<string, unknown>);
					},
				});
			}
			return list;
		},
	});

	await sw.dispatchLifecycle('activate');

	const isProtocolUpgradeRefresh = (m: Record<string, unknown>) =>
		m.op === 'refresh' && m.reason === 'protocol-upgrade' && m.protocolVersion === 3;

	assertEquals(
		earlyMessages.filter(isProtocolUpgradeRefresh).length,
		2,
		'Expected immediate + delayed protocol-upgrade refresh broadcasts',
	);
	assertEquals(
		lateMessages.filter(isProtocolUpgradeRefresh).length,
		1,
		'Late-booting client must receive delayed protocol-upgrade refresh broadcast',
	);

	const debugState = await sw.queryDebugState();
	assertEquals(debugState.protocolVersion, 3);
});

Deno.test('Bug #13 + #10: v0.8.0 -> v0.9.1 upgrade (no swMeta, pre-cached app.html, 304) backfills activeAppEtag and broadcasts protocol-upgrade refresh', async () => {
	const appUrl = 'https://tw.lab.hole/wiki/app.html';
	const cachedEtag = '"v091-precached-etag"';
	const cacheEntries = new Map<string, Response>([
		[
			appUrl,
			new Response('<html>v0.9.1</html>', {
				status: 200,
				headers: { 'content-type': 'text/html; charset=utf-8', etag: cachedEtag },
			}),
		],
	]);
	const swIdbState = new Map<string, unknown>();
	const messages: Array<Record<string, unknown>> = [];

	const sw = createSwHarness({
		swIdbState,
		cacheEntries,
		rebroadcastDelayMs: 20,
		fetchImpl: () => Promise.resolve(new Response(null, { status: 304 })),
		clientsImpl: () => [
			{
				url: appUrl,
				postMessage: (m: unknown) => messages.push(m as Record<string, unknown>),
			},
		],
	});

	await sw.dispatchLifecycle('install');
	await sw.dispatchLifecycle('activate');

	const debugState = await sw.queryDebugState();
	assertEquals(debugState.protocolVersion, 3);
	assertEquals(debugState.activeAppEtag, cachedEtag);

	const upgradeBroadcasts = messages.filter((m) =>
		m.op === 'refresh' && m.reason === 'protocol-upgrade' && m.protocolVersion === 3
	);
	assert(
		upgradeBroadcasts.length >= 2,
		`Expected immediate + delayed protocol-upgrade refresh broadcasts, got ${upgradeBroadcasts.length}`,
	);
});

Deno.test('Fresh install does not emit spurious protocol-upgrade refresh broadcast', async () => {
	const appUrl = 'https://tw.lab.hole/wiki/app.html';
	const messages: Array<Record<string, unknown>> = [];

	const sw = createSwHarness({
		rebroadcastDelayMs: 20,
		fetchImpl: () =>
			Promise.resolve(
				new Response('<html>fresh</html>', {
					status: 200,
					headers: { 'content-type': 'text/html; charset=utf-8', etag: '"fresh-etag"' },
				}),
			),
		clientsImpl: () => [
			{
				url: appUrl,
				postMessage: (m: unknown) => messages.push(m as Record<string, unknown>),
			},
		],
	});

	await sw.dispatchLifecycle('install');
	await sw.dispatchLifecycle('activate');

	const debugState = await sw.queryDebugState();
	assertEquals(debugState.activeAppEtag, '"fresh-etag"');
	const upgradeBroadcasts = messages.filter((m) => m.op === 'refresh' && m.reason === 'protocol-upgrade');
	assertEquals(upgradeBroadcasts.length, 0);
});
