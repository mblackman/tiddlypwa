import { assertEquals } from '@std/assert';

const vaultLockSource = Deno.readTextFileSync('./plugins/tiddlypwa/vault_lock.js');

type VaultLockReason = 'idle' | 'background' | 'manual';

interface ClassListLike {
	add(token: string): void;
	remove(token: string): void;
	contains(token: string): boolean;
}

interface ElementLike {
	id: string;
	className: string;
	textContent: string;
	attributes: Record<string, string>;
	children: ElementLike[];
	removed: boolean;
	setAttribute(name: string, value: string): void;
	appendChild(child: ElementLike): void;
	remove(): void;
}

interface EventTargetLike {
	addEventListener(type: string, listener: () => void, options?: unknown): void;
	removeEventListener(type: string, listener: () => void, options?: unknown): void;
}

interface DocumentLike extends EventTargetLike {
	visibilityState: string;
	documentElement: { classList: ClassListLike };
	body: { appendChild(el: ElementLike): void };
	getElementById(id: string): ElementLike | null;
	createElement(tag: string): ElementLike;
	createElementNS(ns: string, tag: string): ElementLike;
}

interface VaultLockOptions {
	idleTimeoutMs?: number;
	backgroundGraceMs?: number | null;
	backgroundLockMs?: number | null;
	privacyVeilEnabled?: boolean;
	veilOnBlur?: boolean;
	activityThrottleMs?: number;
	busyRetryMs?: number;
	onLock?: (reason: VaultLockReason) => void | Promise<void>;
	onActivity?: (timestamp: number) => void;
	onVeilChange?: (veiled: boolean) => void;
	isBusy?: () => boolean;
	docTarget?: DocumentLike | null;
	winTarget?: EventTargetLike | null;
	nowFn?: () => number;
	setTimeoutFn?: (fn: () => void, delay: number) => unknown;
	clearTimeoutFn?: (id: unknown) => void;
}

interface VaultLockControllerInstance {
	isLocked: boolean;
	isVeiled: boolean;
	lastActivityAt: number;
	hiddenAt: number | null;
	start(): void;
	stop(): void;
	configure(partial: Partial<VaultLockOptions>): void;
	recordActivity(opts?: { remote?: boolean; at?: number }): void;
	lockNow(reason?: VaultLockReason): boolean;
	showVeil(): void;
	hideVeil(force?: boolean): void;
}

interface RawAutoLockConfig {
	idleMinutes?: string | number | null;
	backgroundSeconds?: string | number | null;
	privacyVeilEnabled?: string | boolean | null;
	privacyVeilOnBlur?: string | boolean | null;
}

interface ParsedAutoLockConfig {
	idleTimeoutMs: number;
	backgroundGraceMs: number | null;
	privacyVeilEnabled: boolean;
	veilOnBlur: boolean;
}

interface VaultLockExports {
	VaultLockController: new (options?: VaultLockOptions) => VaultLockControllerInstance;
	parseAutoLockConfig: (raw?: RawAutoLockConfig) => ParsedAutoLockConfig;
	PRIVACY_VEIL_ID: string;
	VEIL_ACTIVE_CLASS: string;
	DEFAULT_ACTIVITY_THROTTLE_MS: number;
	ACTIVITY_EVENTS: string[];
}

function loadVaultLock(): VaultLockExports {
	const exportsObj: Partial<VaultLockExports> = {};
	new Function('exports', vaultLockSource)(exportsObj);
	return exportsObj as VaultLockExports;
}

const {
	VaultLockController,
	parseAutoLockConfig,
	PRIVACY_VEIL_ID,
	VEIL_ACTIVE_CLASS,
	ACTIVITY_EVENTS,
} = loadVaultLock();

class FakeClock {
	public nowMs: number;
	private nextId = 1;
	private timers = new Map<number, { fn: () => void; fireAt: number }>();

	constructor(startMs = 1_700_000_000_000) {
		this.nowMs = startMs;
	}

	now = (): number => this.nowMs;

	setTimeout = (fn: () => void, delay: number): number => {
		const id = this.nextId++;
		this.timers.set(id, { fn, fireAt: this.nowMs + Math.max(0, delay) });
		return id;
	};

	clearTimeout = (id: unknown): void => {
		if (typeof id === 'number') {
			this.timers.delete(id);
		}
	};

	/** Advances time and fires due timers in chronological order. */
	tick(ms: number): void {
		const target = this.nowMs + ms;
		while (true) {
			let earliestId: number | null = null;
			let earliestTime = Infinity;
			for (const [id, entry] of this.timers.entries()) {
				if (entry.fireAt <= target && entry.fireAt < earliestTime) {
					earliestTime = entry.fireAt;
					earliestId = id;
				}
			}
			if (earliestId === null) {
				break;
			}
			const entry = this.timers.get(earliestId)!;
			this.timers.delete(earliestId);
			this.nowMs = entry.fireAt;
			entry.fn();
		}
		this.nowMs = target;
	}

	/** Advances wall clock WITHOUT firing timers (simulates iOS Safari frozen setTimeout). */
	jumpFrozen(ms: number): void {
		this.nowMs += ms;
	}

	pendingCount(): number {
		return this.timers.size;
	}
}

class MockEventTarget implements EventTargetLike {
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
		const set = this.listeners.get(type);
		if (set) {
			set.delete(listener);
		}
	}

	dispatch(type: string): void {
		const set = this.listeners.get(type);
		if (!set) return;
		for (const listener of Array.from(set)) {
			listener();
		}
	}

	listenerCount(type: string): number {
		return this.listeners.get(type)?.size ?? 0;
	}

	totalListeners(): number {
		let total = 0;
		for (const set of this.listeners.values()) {
			total += set.size;
		}
		return total;
	}
}

function createMockElement(tag: string): ElementLike {
	const el: ElementLike = {
		id: '',
		className: '',
		textContent: '',
		attributes: { _tag: tag },
		children: [],
		removed: false,
		setAttribute(name: string, value: string) {
			this.attributes[name] = value;
		},
		appendChild(child: ElementLike) {
			this.children.push(child);
		},
		remove() {
			this.removed = true;
		},
	};
	return el;
}

class MockDocument extends MockEventTarget implements DocumentLike {
	public visibilityState = 'visible';
	private classes = new Set<string>();
	public bodyChildren: ElementLike[] = [];

	public documentElement = {
		classList: {
			add: (token: string) => {
				this.classes.add(token);
			},
			remove: (token: string) => {
				this.classes.delete(token);
			},
			contains: (token: string) => this.classes.has(token),
		},
	};

	public body = {
		appendChild: (el: ElementLike) => {
			this.bodyChildren.push(el);
		},
	};

	getElementById(id: string): ElementLike | null {
		for (const child of this.bodyChildren) {
			if (!child.removed && child.id === id) {
				return child;
			}
		}
		return null;
	}

	createElement(tag: string): ElementLike {
		return createMockElement(tag);
	}

	createElementNS(_ns: string, tag: string): ElementLike {
		return createMockElement(tag);
	}
}

Deno.test('vault_lock exports via both exports and module.exports', () => {
	const mod: { exports: Partial<VaultLockExports> } = { exports: {} };
	new Function('module', 'exports', vaultLockSource)(mod, mod.exports);
	assertEquals(typeof mod.exports.VaultLockController, 'function');
	assertEquals(typeof mod.exports.parseAutoLockConfig, 'function');
	assertEquals(mod.exports.PRIVACY_VEIL_ID, 'tiddlypwa-privacy-veil');
	assertEquals(mod.exports.VEIL_ACTIVE_CLASS, 'tiddlypwa-veiled');
});

Deno.test('parseAutoLockConfig normalizes TiddlyWiki config values cleanly', () => {
	assertEquals(parseAutoLockConfig(), {
		idleTimeoutMs: 0,
		backgroundGraceMs: null,
		privacyVeilEnabled: false,
		veilOnBlur: false,
	});

	assertEquals(
		parseAutoLockConfig({
			idleMinutes: '15',
			backgroundSeconds: '30',
			privacyVeilEnabled: 'yes',
			privacyVeilOnBlur: 'yes',
		}),
		{
			idleTimeoutMs: 15 * 60 * 1000,
			backgroundGraceMs: 30 * 1000,
			privacyVeilEnabled: true,
			veilOnBlur: true,
		},
	);

	assertEquals(
		parseAutoLockConfig({
			idleMinutes: '0',
			backgroundSeconds: '0',
			privacyVeilEnabled: 'no',
			privacyVeilOnBlur: 'no',
		}),
		{
			idleTimeoutMs: 0,
			backgroundGraceMs: 0,
			privacyVeilEnabled: false,
			veilOnBlur: false,
		},
	);

	assertEquals(
		parseAutoLockConfig({
			idleMinutes: 'off',
			backgroundSeconds: 'off',
		}),
		{
			idleTimeoutMs: 0,
			backgroundGraceMs: null,
			privacyVeilEnabled: false,
			veilOnBlur: false,
		},
	);

	assertEquals(
		parseAutoLockConfig({
			backgroundSeconds: 'immediate',
		}).backgroundGraceMs,
		0,
	);
});

Deno.test('VaultLockController: locks after idle timeout and respects isBusy guard', () => {
	const clock = new FakeClock();
	const doc = new MockDocument();
	const win = new MockEventTarget();
	const lockReasons: VaultLockReason[] = [];
	let busy = true;

	const ctrl = new VaultLockController({
		idleTimeoutMs: 10_000,
		privacyVeilEnabled: true,
		busyRetryMs: 2_000,
		isBusy: () => busy,
		onLock: (reason) => {
			lockReasons.push(reason);
		},
		docTarget: doc,
		winTarget: win,
		nowFn: clock.now,
		setTimeoutFn: clock.setTimeout,
		clearTimeoutFn: clock.clearTimeout,
	});

	ctrl.start();
	assertEquals(ctrl.isLocked, false);
	assertEquals(doc.getElementById(PRIVACY_VEIL_ID) !== null, true);

	// Advance past idleTimeoutMs while busy -> lock must be deferred.
	clock.tick(10_000);
	assertEquals(ctrl.isLocked, false);
	assertEquals(lockReasons, []);

	// Still busy at first retry.
	clock.tick(2_000);
	assertEquals(ctrl.isLocked, false);
	assertEquals(lockReasons, []);

	// Clear busy flag -> next retry locks immediately and raises veil.
	busy = false;
	clock.tick(2_000);
	assertEquals(ctrl.isLocked, true);
	assertEquals(ctrl.isVeiled, true);
	assertEquals(doc.documentElement.classList.contains(VEIL_ACTIVE_CLASS), true);
	assertEquals(lockReasons, ['idle']);

	// Subsequent lockNow() is a no-op once locked.
	assertEquals(ctrl.lockNow(), false);
	assertEquals(lockReasons, ['idle']);

	ctrl.stop();
});

Deno.test('VaultLockController: activity resets idle timer, throttles DOM events, and suppresses remote echo', () => {
	const clock = new FakeClock();
	const doc = new MockDocument();
	const win = new MockEventTarget();
	const lockReasons: VaultLockReason[] = [];
	const activityTimestamps: number[] = [];

	const ctrl = new VaultLockController({
		idleTimeoutMs: 10_000,
		activityThrottleMs: 5_000,
		onLock: (r) => {
			lockReasons.push(r);
		},
		onActivity: (ts) => {
			activityTimestamps.push(ts);
		},
		docTarget: doc,
		winTarget: win,
		nowFn: clock.now,
		setTimeoutFn: clock.setTimeout,
		clearTimeoutFn: clock.clearTimeout,
	});

	ctrl.start();

	// Advance 6s, then trigger DOM pointerdown -> resets idle timer and emits onActivity.
	clock.tick(6_000);
	doc.dispatch('pointerdown');
	assertEquals(activityTimestamps.length, 1);

	// 1s later, another DOM event is throttled (within 5s throttle window).
	clock.tick(1_000);
	doc.dispatch('keydown');
	assertEquals(activityTimestamps.length, 1);

	// Advance 8s more (9s since pointerdown) -> still unlocked.
	clock.tick(8_000);
	assertEquals(ctrl.isLocked, false);

	// Remote heartbeat from another tab resets timer WITHOUT emitting onActivity.
	ctrl.recordActivity({ remote: true });
	assertEquals(activityTimestamps.length, 1);

	// Advance 9s -> still unlocked because remote heartbeat reset the 10s window.
	clock.tick(9_000);
	assertEquals(ctrl.isLocked, false);

	// Advance 1s more -> now hits 10s idle and locks.
	clock.tick(1_000);
	assertEquals(ctrl.isLocked, true);
	assertEquals(lockReasons, ['idle']);

	ctrl.stop();
});

Deno.test('VaultLockController: hiddenAt background check locks on resume even when setTimeout is frozen', () => {
	const clock = new FakeClock();
	const doc = new MockDocument();
	const win = new MockEventTarget();
	const lockReasons: VaultLockReason[] = [];
	const veilEvents: boolean[] = [];

	const ctrl = new VaultLockController({
		idleTimeoutMs: 60_000,
		backgroundGraceMs: 30_000,
		privacyVeilEnabled: true,
		onLock: (r) => {
			lockReasons.push(r);
		},
		onVeilChange: (v) => {
			veilEvents.push(v);
		},
		docTarget: doc,
		winTarget: win,
		nowFn: clock.now,
		setTimeoutFn: clock.setTimeout,
		clearTimeoutFn: clock.clearTimeout,
	});

	ctrl.start();

	// Hide tab -> hiddenAt recorded and privacy veil raised synchronously.
	doc.visibilityState = 'hidden';
	doc.dispatch('visibilitychange');
	assertEquals(ctrl.hiddenAt, clock.nowMs);
	assertEquals(ctrl.isVeiled, true);
	assertEquals(doc.documentElement.classList.contains(VEIL_ACTIVE_CLASS), true);
	assertEquals(veilEvents, [true]);

	// Return before grace period (10s elapsed) -> veil hides, no lock.
	clock.jumpFrozen(10_000);
	doc.visibilityState = 'visible';
	doc.dispatch('visibilitychange');
	assertEquals(ctrl.isLocked, false);
	assertEquals(ctrl.isVeiled, false);
	assertEquals(doc.documentElement.classList.contains(VEIL_ACTIVE_CLASS), false);
	assertEquals(veilEvents, [true, false]);

	// Hide again via pagehide, then simulate iOS Safari freezing setTimeout for 35s.
	doc.visibilityState = 'hidden';
	win.dispatch('pagehide');
	assertEquals(ctrl.isVeiled, true);
	clock.jumpFrozen(35_000);

	// Resume via pageshow -> immediately locks with 'background' and KEEPS veil up!
	doc.visibilityState = 'visible';
	win.dispatch('pageshow');
	assertEquals(ctrl.isLocked, true);
	assertEquals(lockReasons, ['background']);
	assertEquals(ctrl.isVeiled, true);
	assertEquals(doc.documentElement.classList.contains(VEIL_ACTIVE_CLASS), true);

	// hideVeil() without force must refuse to reveal plaintext while locked.
	ctrl.hideVeil();
	assertEquals(ctrl.isVeiled, true);
	assertEquals(doc.documentElement.classList.contains(VEIL_ACTIVE_CLASS), true);

	ctrl.stop();
});

Deno.test('VaultLockController: frozen timer exceeding idleTimeoutMs locks on focus/visible resume', () => {
	const clock = new FakeClock();
	const doc = new MockDocument();
	const win = new MockEventTarget();
	const lockReasons: VaultLockReason[] = [];

	const ctrl = new VaultLockController({
		idleTimeoutMs: 20_000,
		backgroundGraceMs: null,
		privacyVeilEnabled: true,
		onLock: (r) => {
			lockReasons.push(r);
		},
		docTarget: doc,
		winTarget: win,
		nowFn: clock.now,
		setTimeoutFn: clock.setTimeout,
		clearTimeoutFn: clock.clearTimeout,
	});

	ctrl.start();

	// Simulate OS sleep / frozen timer for 25s without firing timers.
	doc.visibilityState = 'hidden';
	doc.dispatch('visibilitychange');
	clock.jumpFrozen(25_000);

	doc.visibilityState = 'visible';
	win.dispatch('focus');

	assertEquals(ctrl.isLocked, true);
	assertEquals(lockReasons, ['idle']);
	assertEquals(ctrl.isVeiled, true);

	ctrl.stop();
});

Deno.test('VaultLockController: backgroundGraceMs=0 locks immediately on return from background', () => {
	const clock = new FakeClock();
	const doc = new MockDocument();
	const win = new MockEventTarget();
	const lockReasons: VaultLockReason[] = [];

	const ctrl = new VaultLockController({
		backgroundGraceMs: 0,
		privacyVeilEnabled: true,
		onLock: (r) => {
			lockReasons.push(r);
		},
		docTarget: doc,
		winTarget: win,
		nowFn: clock.now,
		setTimeoutFn: clock.setTimeout,
		clearTimeoutFn: clock.clearTimeout,
	});

	ctrl.start();
	doc.visibilityState = 'hidden';
	doc.dispatch('visibilitychange');
	clock.jumpFrozen(50);
	doc.visibilityState = 'visible';
	doc.dispatch('visibilitychange');

	assertEquals(ctrl.isLocked, true);
	assertEquals(lockReasons, ['background']);
	assertEquals(ctrl.isVeiled, true);

	ctrl.stop();
});

Deno.test('VaultLockController: veilOnBlur toggles veil synchronously on blur/focus only when enabled', () => {
	const clock = new FakeClock();
	const doc = new MockDocument();
	const win = new MockEventTarget();

	const ctrl = new VaultLockController({
		privacyVeilEnabled: true,
		veilOnBlur: false,
		docTarget: doc,
		winTarget: win,
		nowFn: clock.now,
		setTimeoutFn: clock.setTimeout,
		clearTimeoutFn: clock.clearTimeout,
	});

	ctrl.start();

	// veilOnBlur is false -> blur does not show veil.
	win.dispatch('blur');
	assertEquals(ctrl.isVeiled, false);
	assertEquals(doc.documentElement.classList.contains(VEIL_ACTIVE_CLASS), false);

	// Dynamically enable veilOnBlur -> blur synchronously shows veil, focus hides it.
	ctrl.configure({ veilOnBlur: true });
	win.dispatch('blur');
	assertEquals(ctrl.isVeiled, true);
	assertEquals(doc.documentElement.classList.contains(VEIL_ACTIVE_CLASS), true);

	win.dispatch('focus');
	assertEquals(ctrl.isVeiled, false);
	assertEquals(doc.documentElement.classList.contains(VEIL_ACTIVE_CLASS), false);

	ctrl.stop();
});

Deno.test('VaultLockController: lockNow triggers manual lock and stop cleans up listeners, timers, and veil', () => {
	const clock = new FakeClock();
	const doc = new MockDocument();
	const win = new MockEventTarget();
	const lockReasons: VaultLockReason[] = [];

	const ctrl = new VaultLockController({
		idleTimeoutMs: 30_000,
		privacyVeilEnabled: true,
		veilOnBlur: true,
		onLock: (r) => {
			lockReasons.push(r);
		},
		docTarget: doc,
		winTarget: win,
		nowFn: clock.now,
		setTimeoutFn: clock.setTimeout,
		clearTimeoutFn: clock.clearTimeout,
	});

	ctrl.start();
	assertEquals(clock.pendingCount(), 1);
	assertEquals(doc.listenerCount('visibilitychange'), 1);
	for (const ev of ACTIVITY_EVENTS) {
		assertEquals(doc.listenerCount(ev), 1);
	}
	assertEquals(win.listenerCount('pagehide'), 1);
	assertEquals(win.listenerCount('pageshow'), 1);
	assertEquals(win.listenerCount('blur'), 1);
	assertEquals(win.listenerCount('focus'), 1);

	assertEquals(ctrl.lockNow(), true);
	assertEquals(ctrl.isLocked, true);
	assertEquals(ctrl.isVeiled, true);
	assertEquals(lockReasons, ['manual']);
	assertEquals(clock.pendingCount(), 0);

	// stop() detaches all listeners, clears timers, removes veil class and created DOM element.
	ctrl.stop();
	assertEquals(clock.pendingCount(), 0);
	assertEquals(doc.totalListeners(), 0);
	assertEquals(win.totalListeners(), 0);
	assertEquals(ctrl.isVeiled, false);
	assertEquals(doc.documentElement.classList.contains(VEIL_ACTIVE_CLASS), false);
	assertEquals(doc.getElementById(PRIVACY_VEIL_ID), null);
});
