import { assertEquals, assertRejects } from '@std/assert';

const wakeLockSource = Deno.readTextFileSync('./plugins/tiddlypwa/wake_lock.js');

type WakeLockStatus = 'active' | 'inactive' | 'unsupported';

interface WakeLockStatusDetails {
	activeReasons: string[];
	refCount: number;
	supported: boolean;
}

interface WakeLockSentinelLike {
	released: boolean;
	release(): Promise<void>;
	addEventListener(type: string, listener: () => void): void;
	removeEventListener(type: string, listener: () => void): void;
}

interface NavigatorWakeLockLike {
	wakeLock?: {
		request(type: 'screen'): Promise<WakeLockSentinelLike>;
	};
}

interface DocumentLike {
	visibilityState: string;
	addEventListener(type: string, listener: () => void, options?: unknown): void;
	removeEventListener(type: string, listener: () => void, options?: unknown): void;
}

interface WikiLike {
	addTiddler(fields: { title: string; text: string }): void;
}

interface WakeLockControllerOptions {
	navTarget?: NavigatorWakeLockLike | null;
	docTarget?: DocumentLike | null;
	wiki?: WikiLike | null;
	onStatusChange?: (status: WakeLockStatus, details: WakeLockStatusDetails) => void;
}

interface WakeLockControllerInstance {
	isSupported(): boolean;
	getStatus(): WakeLockStatus;
	getRefCount(): number;
	getReasonCount(reason: string): number;
	getActiveReasons(): string[];
	acquireWakeLock(reason?: string): Promise<boolean>;
	releaseWakeLock(reason?: string): Promise<void>;
	setReasonActive(reason: string, active: boolean): Promise<boolean>;
	withWakeLock<T>(reason: string, fn: () => Promise<T> | T): Promise<T>;
	releaseAll(): Promise<void>;
	destroy(): Promise<void>;
}

interface WakeLockExports {
	STATUS_TIDDLER: string;
	PINNED_STATE_TIDDLER: string;
	DEFAULT_REASON: string;
	WAKE_LOCK_REASONS: Record<string, string>;
	isWakeLockSupported(navTarget?: NavigatorWakeLockLike | null): boolean;
	WakeLockController: new (options?: WakeLockControllerOptions) => WakeLockControllerInstance;
	createWakeLockController(options?: WakeLockControllerOptions): WakeLockControllerInstance;
}

function loadWakeLock(): WakeLockExports {
	const exportsObj: Partial<WakeLockExports> = {};
	new Function('exports', wakeLockSource)(exportsObj);
	return exportsObj as WakeLockExports;
}

const {
	STATUS_TIDDLER,
	PINNED_STATE_TIDDLER,
	WAKE_LOCK_REASONS,
	isWakeLockSupported,
	WakeLockController,
	createWakeLockController,
} = loadWakeLock();

class FakeSentinel implements WakeLockSentinelLike {
	public released = false;
	public releaseCalls = 0;
	private listeners = new Map<string, Set<() => void>>();

	addEventListener(type: string, listener: () => void): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(listener);
	}

	removeEventListener(type: string, listener: () => void): void {
		this.listeners.get(type)?.delete(listener);
	}

	release(): Promise<void> {
		this.releaseCalls++;
		if (!this.released) {
			this.released = true;
			this.dispatch('release');
		}
		return Promise.resolve();
	}

	simulateOsRelease(): void {
		if (!this.released) {
			this.released = true;
			this.dispatch('release');
		}
	}

	private dispatch(type: string): void {
		for (const fn of [...(this.listeners.get(type) ?? [])]) {
			fn();
		}
	}
}

class FakeDocument implements DocumentLike {
	public visibilityState = 'visible';
	private listeners = new Map<string, Set<() => void>>();

	addEventListener(type: string, listener: () => void): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(listener);
	}

	removeEventListener(type: string, listener: () => void): void {
		this.listeners.get(type)?.delete(listener);
	}

	listenerCount(type: string): number {
		return this.listeners.get(type)?.size ?? 0;
	}

	setVisibility(state: 'visible' | 'hidden'): void {
		this.visibilityState = state;
		for (const fn of [...(this.listeners.get('visibilitychange') ?? [])]) {
			fn();
		}
	}
}

function createFakeWiki(): { wiki: WikiLike; tiddlers: Map<string, string> } {
	const tiddlers = new Map<string, string>();
	return {
		tiddlers,
		wiki: {
			addTiddler(fields: { title: string; text: string }) {
				tiddlers.set(fields.title, fields.text);
			},
		},
	};
}

Deno.test('isWakeLockSupported feature-detects navigator.wakeLock.request', () => {
	assertEquals(isWakeLockSupported(null), false);
	assertEquals(isWakeLockSupported({}), false);
	assertEquals(isWakeLockSupported({ wakeLock: undefined }), false);
	assertEquals(
		isWakeLockSupported({
			wakeLock: { request: () => Promise.resolve(new FakeSentinel()) },
		}),
		true,
	);
});

Deno.test('WakeLockController handles unsupported browsers gracefully', async () => {
	const { wiki, tiddlers } = createFakeWiki();
	const events: WakeLockStatus[] = [];
	const ctrl = new WakeLockController({
		navTarget: {},
		docTarget: new FakeDocument(),
		wiki,
		onStatusChange: (status) => events.push(status),
	});

	assertEquals(ctrl.isSupported(), false);
	assertEquals(ctrl.getStatus(), 'unsupported');
	assertEquals(tiddlers.get(STATUS_TIDDLER), 'unsupported');
	assertEquals(events, ['unsupported']);

	const acquired = await ctrl.acquireWakeLock(WAKE_LOCK_REASONS.SYNC);
	assertEquals(acquired, false);
	assertEquals(ctrl.getStatus(), 'unsupported');
	assertEquals(ctrl.getRefCount(), 1);

	await ctrl.releaseWakeLock(WAKE_LOCK_REASONS.SYNC);
	assertEquals(ctrl.getRefCount(), 0);
	assertEquals(ctrl.getStatus(), 'unsupported');
});

Deno.test('WakeLockController ref-counts across multiple reasons and nested calls', async () => {
	const { wiki, tiddlers } = createFakeWiki();
	const doc = new FakeDocument();
	const sentinels: FakeSentinel[] = [];
	let requestCalls = 0;
	const nav: NavigatorWakeLockLike = {
		wakeLock: {
			request(type: 'screen') {
				assertEquals(type, 'screen');
				requestCalls++;
				const s = new FakeSentinel();
				sentinels.push(s);
				return Promise.resolve(s);
			},
		},
	};

	const statuses: WakeLockStatus[] = [];
	const ctrl = createWakeLockController({
		navTarget: nav,
		docTarget: doc,
		wiki,
		onStatusChange: (s) => statuses.push(s),
	});

	assertEquals(ctrl.getStatus(), 'inactive');
	assertEquals(tiddlers.get(STATUS_TIDDLER), 'inactive');

	assertEquals(await ctrl.acquireWakeLock('sync'), true);
	assertEquals(requestCalls, 1);
	assertEquals(ctrl.getStatus(), 'active');
	assertEquals(tiddlers.get(STATUS_TIDDLER), 'active');
	assertEquals(doc.listenerCount('visibilitychange'), 1);

	// Nested same reason and second distinct reason should reuse the same sentinel.
	assertEquals(await ctrl.acquireWakeLock('sync'), true);
	assertEquals(await ctrl.acquireWakeLock('export'), true);
	assertEquals(requestCalls, 1);
	assertEquals(ctrl.getRefCount(), 3);
	assertEquals(ctrl.getReasonCount('sync'), 2);
	assertEquals(ctrl.getReasonCount('export'), 1);
	assertEquals(ctrl.getActiveReasons().sort(), ['export', 'sync']);

	// Releasing one 'sync' and 'export' leaves one 'sync' ref active.
	await ctrl.releaseWakeLock('sync');
	await ctrl.releaseWakeLock('export');
	assertEquals(ctrl.getRefCount(), 1);
	assertEquals(sentinels[0].released, false);
	assertEquals(ctrl.getStatus(), 'active');

	// Releasing unknown reason is a safe no-op.
	await ctrl.releaseWakeLock('nonexistent');
	assertEquals(ctrl.getRefCount(), 1);
	assertEquals(sentinels[0].released, false);

	// Releasing last ref releases sentinel and detaches visibility listener.
	await ctrl.releaseWakeLock('sync');
	assertEquals(ctrl.getRefCount(), 0);
	assertEquals(sentinels[0].released, true);
	assertEquals(ctrl.getStatus(), 'inactive');
	assertEquals(tiddlers.get(STATUS_TIDDLER), 'inactive');
	assertEquals(doc.listenerCount('visibilitychange'), 0);
	assertEquals(statuses, ['inactive', 'active', 'inactive']);
});

Deno.test('WakeLockController automatically re-acquires on visibilitychange while refs > 0', async () => {
	const doc = new FakeDocument();
	const sentinels: FakeSentinel[] = [];
	const nav: NavigatorWakeLockLike = {
		wakeLock: {
			request() {
				const s = new FakeSentinel();
				sentinels.push(s);
				return Promise.resolve(s);
			},
		},
	};

	const ctrl = new WakeLockController({ navTarget: nav, docTarget: doc });
	assertEquals(await ctrl.acquireWakeLock('reading-pin'), true);
	assertEquals(sentinels.length, 1);
	assertEquals(ctrl.getStatus(), 'active');

	// OS releases sentinel when tab is backgrounded.
	doc.setVisibility('hidden');
	sentinels[0].simulateOsRelease();
	assertEquals(ctrl.getStatus(), 'inactive');
	assertEquals(ctrl.getRefCount(), 1);

	// Returning to visible triggers automatic re-acquire.
	doc.setVisibility('visible');
	await Promise.resolve();
	await Promise.resolve();
	assertEquals(sentinels.length, 2);
	assertEquals(ctrl.getStatus(), 'active');

	// After release, visibilitychange must not re-acquire.
	await ctrl.releaseWakeLock('reading-pin');
	assertEquals(ctrl.getStatus(), 'inactive');
	doc.setVisibility('hidden');
	doc.setVisibility('visible');
	await Promise.resolve();
	assertEquals(sentinels.length, 2);
});

Deno.test('WakeLockController defers request when acquired while hidden until visible', async () => {
	const doc = new FakeDocument();
	doc.visibilityState = 'hidden';
	let requestCalls = 0;
	const nav: NavigatorWakeLockLike = {
		wakeLock: {
			request() {
				requestCalls++;
				return Promise.resolve(new FakeSentinel());
			},
		},
	};

	const ctrl = new WakeLockController({ navTarget: nav, docTarget: doc });
	assertEquals(await ctrl.acquireWakeLock('sync'), false);
	assertEquals(requestCalls, 0);
	assertEquals(ctrl.getStatus(), 'inactive');
	assertEquals(ctrl.getRefCount(), 1);

	doc.setVisibility('visible');
	await Promise.resolve();
	await Promise.resolve();
	assertEquals(requestCalls, 1);
	assertEquals(ctrl.getStatus(), 'active');

	await ctrl.destroy();
});

Deno.test('WakeLockController deduplicates in-flight requests and cancels if released mid-flight', async () => {
	const doc = new FakeDocument();
	let resolveRequest!: (s: FakeSentinel) => void;
	let requestCalls = 0;
	const nav: NavigatorWakeLockLike = {
		wakeLock: {
			request() {
				requestCalls++;
				return new Promise<WakeLockSentinelLike>((resolve) => {
					resolveRequest = resolve;
				});
			},
		},
	};

	const ctrl = new WakeLockController({ navTarget: nav, docTarget: doc });
	const p1 = ctrl.acquireWakeLock('sync');
	const p2 = ctrl.acquireWakeLock('export');
	assertEquals(requestCalls, 1);

	// Release both before the request resolves.
	await ctrl.releaseWakeLock('sync');
	await ctrl.releaseWakeLock('export');
	assertEquals(ctrl.getRefCount(), 0);

	const sentinel = new FakeSentinel();
	resolveRequest(sentinel);
	const [r1, r2] = await Promise.all([p1, p2]);
	assertEquals(r1, false);
	assertEquals(r2, false);
	assertEquals(sentinel.released, true);
	assertEquals(ctrl.getStatus(), 'inactive');
});

Deno.test('WakeLockController catches NotAllowedError without throwing and retries on visible', async () => {
	const doc = new FakeDocument();
	let attempt = 0;
	const nav: NavigatorWakeLockLike = {
		wakeLock: {
			request() {
				attempt++;
				if (attempt === 1) {
					return Promise.reject(new DOMException('Wake lock denied', 'NotAllowedError'));
				}
				return Promise.resolve(new FakeSentinel());
			},
		},
	};

	const ctrl = new WakeLockController({ navTarget: nav, docTarget: doc });
	assertEquals(await ctrl.acquireWakeLock('export'), false);
	assertEquals(ctrl.getStatus(), 'inactive');
	assertEquals(ctrl.getRefCount(), 1);

	doc.setVisibility('visible');
	await Promise.resolve();
	await Promise.resolve();
	assertEquals(attempt, 2);
	assertEquals(ctrl.getStatus(), 'active');

	await ctrl.destroy();
});

Deno.test('WakeLockController setReasonActive, withWakeLock, and destroy work reliably', async () => {
	const doc = new FakeDocument();
	const sentinels: FakeSentinel[] = [];
	const nav: NavigatorWakeLockLike = {
		wakeLock: {
			request() {
				const s = new FakeSentinel();
				sentinels.push(s);
				return Promise.resolve(s);
			},
		},
	};

	const ctrl = new WakeLockController({ navTarget: nav, docTarget: doc });

	// Idempotent boolean toggle (e.g. $:/state/TiddlyPWA/WakeLockPinned).
	assertEquals(PINNED_STATE_TIDDLER, '$:/state/TiddlyPWA/WakeLockPinned');
	assertEquals(await ctrl.setReasonActive('reading-pin', true), true);
	assertEquals(await ctrl.setReasonActive('reading-pin', true), true);
	assertEquals(ctrl.getReasonCount('reading-pin'), 1);
	assertEquals(await ctrl.setReasonActive('reading-pin', false), false);
	assertEquals(ctrl.getRefCount(), 0);
	assertEquals(sentinels[0].released, true);

	// withWakeLock releases even when fn throws.
	await assertRejects(
		() =>
			ctrl.withWakeLock('export', () => {
				assertEquals(ctrl.getStatus(), 'active');
				return Promise.reject(new Error('export failed'));
			}),
		Error,
		'export failed',
	);
	assertEquals(ctrl.getRefCount(), 0);
	assertEquals(ctrl.getStatus(), 'inactive');

	// destroy tears down permanently.
	await ctrl.acquireWakeLock('pair-qr');
	assertEquals(ctrl.getStatus(), 'active');
	await ctrl.destroy();
	assertEquals(ctrl.getStatus(), 'inactive');
	assertEquals(ctrl.getRefCount(), 0);
	assertEquals(await ctrl.acquireWakeLock('sync'), false);
});
