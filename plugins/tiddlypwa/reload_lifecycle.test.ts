// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from '@std/assert';

let importCounter = 0;

interface HarnessOptions {
	preRegisterCoreRefresh?: boolean | 'function';
}

async function createMainHarness(options: HarnessOptions = {}) {
	const tiddlers = new Map<string, any>();
	const wikiListeners = new Map<string, Array<(chg: any) => any>>();
	const registeredGlobalEvents: Array<{ type: string; listener: EventListenerOrEventListenerObject }> = [];
	let coreReloadCount = 0;
	let locationReloadCount = 0;

	const coreRefreshListener = () => {
		coreReloadCount++;
	};

	const eventListeners: Record<string, any> = {};
	if (options.preRegisterCoreRefresh === 'function') {
		eventListeners['tm-browser-refresh'] = coreRefreshListener;
	} else if (options.preRegisterCoreRefresh) {
		eventListeners['tm-browser-refresh'] = [coreRefreshListener];
	}

	// Matches TW5 5.4.1 Widget.prototype.addEventListener and Widget.prototype.dispatchEvent:
	// dispatchEvent runs EVERY listener in this.eventListeners[event.type] even if an earlier
	// listener returns false (returning false only prevents bubbling to parentWidget).
	const rootWidget: any = {
		eventListeners,
		addEventListener(type: string, handler: (evt: any) => any) {
			this.eventListeners[type] = this.eventListeners[type] || [];
			if (this.eventListeners[type].indexOf(handler) === -1) {
				this.eventListeners[type].push(handler);
			}
		},
		dispatchEvent(event: Record<string, any>) {
			event.widget = event.widget || this;
			const listeners = this.eventListeners[event.type];
			if (listeners) {
				let shouldPropagate = true;
				const list = Array.isArray(listeners) ? listeners : [listeners];
				for (const handler of list) {
					const propagate = typeof handler === 'string' ? this[handler].call(this, event) : handler.call(this, event);
					if (propagate === false) {
						shouldPropagate = false;
					}
				}
				if (!shouldPropagate) {
					return false;
				}
			}
			return true;
		},
	};

	const $tw: any = {
		browser: true,
		unloadTasks: [],
		Tiddler: class {
			fields: Record<string, any>;
			constructor(fields: Record<string, any>) {
				this.fields = { ...fields };
			}
		},
		config: { contentTypeInfo: {} },
		utils: {
			Logger: class {
				log() {}
				alert() {}
			},
			addClass() {},
			removeClass() {},
			htmlEncode(s: string) {
				return s;
			},
			parseStringArray(val: any) {
				if (Array.isArray(val)) return [...val];
				if (typeof val !== 'string' || !val.trim()) return [];
				return val.trim().split(/\s+/);
			},
			stringifyList(list: string[]) {
				return list.join(' ');
			},
		},
		rootWidget,
		notifier: { display() {} },
		modal: { display() {} },
		hooks: { invokeHook: (_name: string, val: unknown) => val },
		syncer: {
			isDirty: () => false,
			numTasksInProgress: 0,
			processTaskQueue() {},
		},
		wiki: {
			getTiddlers() {
				return [...tiddlers.keys()];
			},
			getTiddler(title: string) {
				return tiddlers.get(title);
			},
			getTiddlerText(title: string, def = '') {
				const t = tiddlers.get(title);
				return t?.fields?.text !== undefined ? String(t.fields.text) : def;
			},
			addTiddler(t: any) {
				const tid = t?.fields ? t : { fields: { ...t } };
				tiddlers.set(tid.fields.title, tid);
				for (const fn of [...(wikiListeners.get('change') || [])]) {
					fn({ [tid.fields.title]: { modified: true } });
				}
			},
			deleteTiddler(title: string) {
				tiddlers.delete(title);
			},
			filterTiddlers() {
				return [];
			},
			getTiddlersWithTag() {
				return [];
			},
			isBinaryTiddler() {
				return false;
			},
			addEventListener(type: string, fn: (chg: any) => any) {
				if (!wikiListeners.has(type)) wikiListeners.set(type, []);
				wikiListeners.get(type)!.push(fn);
			},
		},
	};

	const mockLocation = {
		origin: 'https://example.test',
		pathname: '/',
		href: 'https://example.test/',
		search: '',
		reload() {
			locationReloadCount++;
		},
	};

	const mockDocument = {
		visibilityState: 'visible',
		location: mockLocation,
		addEventListener() {},
		removeEventListener() {},
	};

	const mockExports: { adaptorClass?: new (opts: { wiki: any }) => any } = {};
	const mockRequire = (id: string) => {
		if (id.endsWith('/bootstrap.js')) {
			return {
				BootstrapModal: class {
					setProgress() {}
				},
			};
		}
		return {};
	};

	const g = globalThis as Record<string, any>;
	const saved = {
		hadTw: '$tw' in g,
		tw: g.$tw,
		hadRequire: 'require' in g,
		require: g.require,
		hadExports: 'exports' in g,
		exports: g.exports,
		hadDocument: 'document' in g,
		document: g.document,
		locationDesc: Object.getOwnPropertyDescriptor(g, 'location'),
		navigatorDesc: Object.getOwnPropertyDescriptor(g, 'navigator'),
		addEventListener: globalThis.addEventListener,
	};

	g.$tw = $tw;
	g.require = mockRequire;
	g.exports = mockExports;
	g.document = mockDocument;
	Object.defineProperty(g, 'location', { value: mockLocation, configurable: true, writable: true });
	Object.defineProperty(g, 'navigator', {
		value: { onLine: true, storage: { persist: () => Promise.resolve(true) } },
		configurable: true,
		writable: true,
	});
	globalThis.addEventListener = ((
		type: string,
		listener: EventListenerOrEventListenerObject,
		_options?: boolean | AddEventListenerOptions,
	) => {
		registeredGlobalEvents.push({ type, listener });
	}) as typeof globalThis.addEventListener;

	const cleanup = () => {
		if (saved.hadTw) g.$tw = saved.tw;
		else delete g.$tw;
		if (saved.hadRequire) g.require = saved.require;
		else delete g.require;
		if (saved.hadExports) g.exports = saved.exports;
		else delete g.exports;
		if (saved.hadDocument) g.document = saved.document;
		else delete g.document;
		if (saved.locationDesc) Object.defineProperty(g, 'location', saved.locationDesc);
		else delete g.location;
		if (saved.navigatorDesc) Object.defineProperty(g, 'navigator', saved.navigatorDesc);
		else delete g.navigator;
		globalThis.addEventListener = saved.addEventListener;
	};

	try {
		const modUrl = new URL('../../src/client/entries/main.ts', import.meta.url);
		modUrl.searchParams.set('reload_test_case', String(++importCounter));
		await import(modUrl.href);

		assert(typeof mockExports.adaptorClass === 'function', 'main.ts must export adaptorClass');
		const adaptor = new mockExports.adaptorClass({ wiki: $tw.wiki });

		return {
			$tw,
			adaptor,
			rootWidget,
			coreRefreshListener,
			registeredGlobalEvents,
			getCoreReloadCount: () => coreReloadCount,
			getLocationReloadCount: () => locationReloadCount,
			cleanup,
		};
	} catch (err) {
		cleanup();
		throw err;
	}
}

Deno.test('Bug #2: tm-browser-refresh replaces pre-existing TW5 core listener so _reloadAfterFlush finishes before reload', async () => {
	const h = await createMainHarness({ preRegisterCoreRefresh: true });
	let resolveFlush: (() => void) | undefined;
	try {
		let flushTimeoutArg: number | undefined;
		h.adaptor.flushLocalWrites = (timeoutMs?: number) => {
			flushTimeoutArg = timeoutMs;
			return new Promise<void>((resolve) => {
				resolveFlush = resolve;
			});
		};

		const propagated = h.rootWidget.dispatchEvent({ type: 'tm-browser-refresh' });
		assertEquals(propagated, false, 'tm-browser-refresh should return false to stop propagation');
		assertEquals(
			h.getCoreReloadCount(),
			0,
			'TW5 core synchronous tm-browser-refresh listener must NOT be called',
		);
		assertEquals(flushTimeoutArg, 60_000, '_reloadAfterFlush should flush local writes with 60_000ms timeout');
		assertEquals(
			h.getLocationReloadCount(),
			0,
			'location.reload() must wait until flushLocalWrites resolves',
		);

		resolveFlush?.();
		await new Promise((r) => setTimeout(r, 20));
		assertEquals(
			h.getLocationReloadCount(),
			1,
			'location.reload() should fire once after flushLocalWrites finishes',
		);
	} finally {
		resolveFlush?.();
		await new Promise((r) => setTimeout(r, 20));
		h.cleanup();
	}
});

Deno.test('Bug #2: tm-browser-refresh ignores TW5 story.js listener registered after syncadaptor startup', async () => {
	const h = await createMainHarness({ preRegisterCoreRefresh: false });
	try {
		// In TW5 5.4.1, $:/core/modules/startup/story.js runs after startup.js (which constructs
		// the syncadaptor) and registers its own synchronous window.location.reload(true) listener.
		h.rootWidget.addEventListener('tm-browser-refresh', h.coreRefreshListener);

		let flushCalled = false;
		h.adaptor.flushLocalWrites = () => {
			flushCalled = true;
			return Promise.resolve();
		};

		const propagated = h.rootWidget.dispatchEvent({ type: 'tm-browser-refresh' });
		assertEquals(propagated, false);
		assertEquals(
			h.getCoreReloadCount(),
			0,
			'TW5 core tm-browser-refresh listener registered later must NOT fire',
		);
		assert(flushCalled, 'TiddlyPWA flushLocalWrites should be invoked');
		await new Promise((r) => setTimeout(r, 20));
		assertEquals(h.getLocationReloadCount(), 1);
	} finally {
		await new Promise((r) => setTimeout(r, 20));
		h.cleanup();
	}
});

Deno.test('Bug #2: handles non-array eventListeners entry safely and keeps tiddlypwa-browser-refresh intact', async () => {
	const h = await createMainHarness({ preRegisterCoreRefresh: 'function' });
	try {
		let flushCalls = 0;
		h.adaptor.flushLocalWrites = () => {
			flushCalls++;
			return Promise.resolve();
		};

		h.rootWidget.dispatchEvent({ type: 'tm-browser-refresh' });
		assertEquals(h.getCoreReloadCount(), 0, 'Pre-existing function listener must be replaced');
		assertEquals(flushCalls, 1);

		// Reset _isReloading via a second harness to verify tiddlypwa-browser-refresh independently.
		await new Promise((r) => setTimeout(r, 20));
		assertEquals(h.getLocationReloadCount(), 1);
	} finally {
		await new Promise((r) => setTimeout(r, 20));
		h.cleanup();
	}

	const h2 = await createMainHarness({ preRegisterCoreRefresh: true });
	try {
		let flushCalls = 0;
		h2.adaptor.flushLocalWrites = () => {
			flushCalls++;
			return Promise.resolve();
		};
		h2.rootWidget.dispatchEvent({ type: 'tiddlypwa-browser-refresh' });
		assertEquals(flushCalls, 1, 'tiddlypwa-browser-refresh must still trigger _reloadAfterFlush');
		await new Promise((r) => setTimeout(r, 20));
		assertEquals(h2.getLocationReloadCount(), 1);
	} finally {
		h2.cleanup();
	}
});

Deno.test('Bug #11: registers pagehide lifecycle listener and does NOT register deprecated unload listener', async () => {
	const h = await createMainHarness();
	try {
		const eventTypes = h.registeredGlobalEvents.map((e) => e.type);
		assert(eventTypes.includes('pagehide'), 'pagehide listener must be registered');
		assert(
			!eventTypes.includes('unload'),
			`unload listener must NOT be registered (found: ${eventTypes.join(', ')})`,
		);
	} finally {
		h.cleanup();
	}
});

Deno.test('_reloadAfterFlush aborts reload and alerts when flushLocalWrites times out (returns false)', async () => {
	const h = await createMainHarness({ preRegisterCoreRefresh: true });
	try {
		const alerts: string[] = [];
		h.adaptor.logger = { log() {}, alert: (msg: string) => alerts.push(String(msg)) };
		let allowDrain = false;
		h.adaptor.flushLocalWrites = () => Promise.resolve(allowDrain);

		h.rootWidget.dispatchEvent({ type: 'tiddlypwa-reload-plugins' });
		await new Promise((r) => setTimeout(r, 20));
		assertEquals(h.getLocationReloadCount(), 0, 'Must NOT reload when flushLocalWrites returns false');
		assertEquals(alerts.length, 1, 'Must alert user that local saves are still finishing');

		// Once saves finish, retrying reload succeeds
		allowDrain = true;
		h.rootWidget.dispatchEvent({ type: 'tiddlypwa-reload-plugins' });
		await new Promise((r) => setTimeout(r, 20));
		assertEquals(h.getLocationReloadCount(), 1, 'Reload must succeed once flushLocalWrites returns true');
	} finally {
		h.cleanup();
	}
});
