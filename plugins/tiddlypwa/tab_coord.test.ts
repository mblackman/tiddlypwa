import { assert, assertEquals, assertMatch, assertRejects } from '@std/assert';

const tabCoordSource = Deno.readTextFileSync('./plugins/tiddlypwa/tab_coord.js');

type BroadcastEventType = 'tiddlers-updated' | 'sync-status' | 'vault-locked' | 'conflicts-updated';

interface BroadcastEvent {
	type: BroadcastEventType;
	titles?: string[];
	deletedTitles?: string[];
	status?: string;
	state?: string;
	origin?: string;
	[key: string]: unknown;
}

interface LockManagerLike {
	request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
}

interface BroadcastChannelLike {
	onmessage: ((event: { data: unknown }) => void) | null;
	postMessage(message: unknown): void;
	close(): void;
}

type BroadcastChannelCtor = new (name: string) => BroadcastChannelLike;

interface TabCoordinatorOptions {
	wikiId: string;
	clientId?: string;
	locks?: LockManagerLike | null;
	BroadcastChannelImpl?: BroadcastChannelCtor | null;
	onLog?: (msg: string, ...args: unknown[]) => void;
}

interface TabCoordinatorInstance {
	wikiId: string;
	clientId: string;
	isLeader: boolean;
	startLeaderLoop(onBecomeLeader?: () => void, onLoseLeader?: () => void): void;
	stopLeaderLoop(): void;
	withSyncLock<T>(fn: () => Promise<T> | T): Promise<T>;
	broadcast(event: BroadcastEvent): void;
	subscribe(handler: (msg: BroadcastEvent) => void): () => void;
	close(): void;
}

interface SseFrame {
	event: string;
	data: string;
}

interface ParseSseResult {
	events: SseFrame[];
	remainder: string;
}

type SseConnectionState = 'connecting' | 'connected' | 'disconnected' | 'paused';

interface SseEventPayload {
	event: string;
	data: Record<string, unknown> | null;
	rawData: string;
	rev?: number;
	origin?: string;
}

interface EventTargetLike {
	addEventListener(type: string, listener: () => void): void;
	removeEventListener(type: string, listener: () => void): void;
}

interface DocumentTargetLike extends EventTargetLike {
	visibilityState: string;
}

interface SseClientOptions {
	url: string | (() => string | Promise<string>);
	getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
	clientId: string;
	onEvent: (evt: SseEventPayload) => void;
	onStateChange?: (state: SseConnectionState) => void;
	fetchFn?: typeof fetch;
	isOnlineFn?: () => boolean;
	eventTarget?: EventTargetLike | null;
	docTarget?: DocumentTargetLike | null;
	baseDelayMs?: number;
	maxDelayMs?: number;
	randomFn?: () => number;
}

interface SseClientInstance {
	connect(): void;
	disconnect(): void;
}

interface TabCoordExports {
	TabCoordinator: new (options: TabCoordinatorOptions) => TabCoordinatorInstance;
	SseClient: new (options: SseClientOptions) => SseClientInstance;
	parseSseEvents: (buffer: string) => ParseSseResult;
}

function loadTabCoord(): TabCoordExports {
	const exportsObj: Partial<TabCoordExports> = {};
	new Function('exports', tabCoordSource)(exportsObj);
	return exportsObj as TabCoordExports;
}

const { TabCoordinator, SseClient, parseSseEvents } = loadTabCoord();

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error('Timed out waiting for condition');
		}
		await delay(5);
	}
}

class MockLockManager implements LockManagerLike {
	private queues = new Map<string, Promise<void>>();
	public requestedNames: string[] = [];

	request<T>(name: string, callback: () => Promise<T> | T): Promise<T> {
		this.requestedNames.push(name);
		const prev = this.queues.get(name) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.queues.set(name, next);

		return prev
			.then(() => Promise.resolve().then(callback))
			.finally(() => {
				release();
			});
	}
}

function createMockBroadcastChannelBus(): {
	BroadcastChannelImpl: BroadcastChannelCtor;
	openChannels: Set<{ name: string; closed: boolean }>;
} {
	const channelsByName = new Map<string, Set<MockBroadcastChannel>>();
	const openChannels = new Set<{ name: string; closed: boolean }>();

	class MockBroadcastChannel implements BroadcastChannelLike {
		public onmessage: ((event: { data: unknown }) => void) | null = null;
		public closed = false;
		public readonly name: string;

		constructor(name: string) {
			this.name = name;
			let peers = channelsByName.get(name);
			if (!peers) {
				peers = new Set();
				channelsByName.set(name, peers);
			}
			peers.add(this);
			openChannels.add(this);
		}

		postMessage(message: unknown): void {
			if (this.closed) return;
			const peers = channelsByName.get(this.name);
			if (!peers) return;
			const cloned = structuredClone(message);
			for (const peer of Array.from(peers)) {
				if (peer === this || peer.closed) continue;
				if (peer.onmessage) {
					peer.onmessage({ data: structuredClone(cloned) });
				}
			}
		}

		close(): void {
			this.closed = true;
			const peers = channelsByName.get(this.name);
			if (peers) {
				peers.delete(this);
			}
			openChannels.delete(this);
		}
	}

	return { BroadcastChannelImpl: MockBroadcastChannel, openChannels };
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
}

class MockDocumentTarget extends MockEventTarget implements DocumentTargetLike {
	public visibilityState = 'visible';
}

function createChunkedSseResponse(chunks: string[], keepOpen = false): {
	response: Response;
	push: (text: string) => void;
	close: () => void;
} {
	const encoder = new TextEncoder();
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	let closed = false;

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			ctrl = controller;
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			if (!keepOpen) {
				closed = true;
				controller.close();
			}
		},
		cancel() {
			closed = true;
		},
	});

	return {
		response: new Response(stream, {
			status: 200,
			headers: { 'Content-Type': 'text/event-stream' },
		}),
		push(text: string) {
			if (!closed) {
				ctrl.enqueue(encoder.encode(text));
			}
		},
		close() {
			if (!closed) {
				closed = true;
				ctrl.close();
			}
		},
	};
}

Deno.test('tab_coord exports via both exports and module.exports', () => {
	const mod: { exports: Partial<TabCoordExports> } = { exports: {} };
	new Function('module', 'exports', tabCoordSource)(mod, mod.exports);
	assertEquals(typeof mod.exports.TabCoordinator, 'function');
	assertEquals(typeof mod.exports.SseClient, 'function');
	assertEquals(typeof mod.exports.parseSseEvents, 'function');
});

Deno.test('parseSseEvents: handles split chunks, CRLF, multi-line data, and comments', () => {
	const r1 = parseSseEvents(': keepalive\r\n\r\nevent: sync\r\ndata: {"rev":1,');
	assertEquals(r1.events, []);
	assertEquals(r1.remainder, 'event: sync\ndata: {"rev":1,');

	const r2 = parseSseEvents(
		r1.remainder + '\r\ndata: "origin":"tab-a"}\r\n\r\n: another comment\ndata: hello  world\n\npartial',
	);
	assertEquals(r2.events, [
		{ event: 'sync', data: '{"rev":1,\n"origin":"tab-a"}' },
		{ event: 'message', data: 'hello  world' },
	]);
	assertEquals(r2.remainder, 'partial');
});

Deno.test('parseSseEvents: preserves trailing CR across chunk boundary and strips only one leading space', () => {
	const c1 = parseSseEvents('event: custom\r\ndata:  indented\r');
	assertEquals(c1.events, []);
	assertEquals(c1.remainder, 'event: custom\ndata:  indented\r');

	const c2 = parseSseEvents(c1.remainder + '\n\r\ndata:\n\n');
	assertEquals(c2.events, [
		{ event: 'custom', data: ' indented' },
		{ event: 'message', data: '' },
	]);
	assertEquals(c2.remainder, '');
});

Deno.test('SseClient: uses header-only auth with zero query params and streams chunked frames', async () => {
	const received: SseEventPayload[] = [];
	const states: SseConnectionState[] = [];
	const capturedRequests: Array<{ url: string; headers: Record<string, string>; cache?: string }> = [];

	const encoder = new TextEncoder();
	const fullFrame =
		'event: connected\ndata: {"rev":10}\n\nevent: sync\ndata: {"rev":11,"origin":"remote-tab","emoji":"😀"}\n\n';
	const rawBytes = encoder.encode(fullFrame);
	// Split deliberately mid-UTF-8 emoji sequence and mid-frame.
	const splitPoint = rawBytes.length - 7;
	const part1 = rawBytes.slice(0, splitPoint);
	const part2 = rawBytes.slice(splitPoint);

	let streamClosed = false;
	const fetchFn: typeof fetch = (input, init) => {
		const url = String(input);
		const headers = (init?.headers ?? {}) as Record<string, string>;
		capturedRequests.push({ url, headers, cache: init?.cache });

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(part1);
				setTimeout(() => {
					if (!streamClosed) {
						controller.enqueue(part2);
					}
				}, 10);
			},
			cancel() {
				streamClosed = true;
			},
		});

		return Promise.resolve(new Response(stream, { status: 200 }));
	};

	const client = new SseClient({
		url: () => Promise.resolve('https://wiki.example.com/api/events'),
		getHeaders: () =>
			Promise.resolve({
				'X-TiddlyPWA-Token': 'secret-token',
				'X-TiddlyPWA-Authcode': 'auth-123',
				'X-Client-Id': 'tab-1',
			}),
		clientId: 'tab-1',
		onEvent: (evt) => received.push(evt),
		onStateChange: (s) => states.push(s),
		fetchFn,
		eventTarget: null,
		docTarget: null,
		baseDelayMs: 20,
		maxDelayMs: 100,
	});

	client.connect();
	await waitFor(() => received.length === 2);
	client.disconnect();

	assertEquals(capturedRequests.length, 1);
	assertEquals(capturedRequests[0].url, 'https://wiki.example.com/api/events');
	assertEquals(new URL(capturedRequests[0].url).search, '');
	assertEquals(capturedRequests[0].cache, 'no-store');
	assertEquals(capturedRequests[0].headers['Accept'], 'text/event-stream');
	assertEquals(capturedRequests[0].headers['X-TiddlyPWA-Token'], 'secret-token');
	assertEquals(capturedRequests[0].headers['X-TiddlyPWA-Authcode'], 'auth-123');
	assertEquals(capturedRequests[0].headers['X-Client-Id'], 'tab-1');

	assertEquals(received[0], {
		event: 'connected',
		data: { rev: 10 },
		rawData: '{"rev":10}',
		rev: 10,
	});
	assertEquals(received[1], {
		event: 'sync',
		data: { rev: 11, origin: 'remote-tab', emoji: '😀' },
		rawData: '{"rev":11,"origin":"remote-tab","emoji":"😀"}',
		rev: 11,
		origin: 'remote-tab',
	});
	assertEquals(states, ['connecting', 'connected', 'disconnected']);
});

Deno.test('SseClient: filters self-origin sync echoes while delivering remote sync and connected events', async () => {
	const received: SseEventPayload[] = [];
	const sse = createChunkedSseResponse(
		[
			': keepalive\n\n',
			'event: connected\ndata: {"rev":5,"origin":"my-tab"}\n\n',
			'event: sync\ndata: {"rev":6,"origin":"my-tab"}\n\n',
			'event: sync\ndata: {"rev":7,"origin":"other-tab"}\n\n',
		],
		true,
	);

	const client = new SseClient({
		url: 'https://wiki.example.com/events',
		clientId: 'my-tab',
		onEvent: (evt) => received.push(evt),
		fetchFn: () => Promise.resolve(sse.response),
		eventTarget: null,
		docTarget: null,
	});

	client.connect();
	await waitFor(() => received.length === 2);
	client.disconnect();
	sse.close();

	assertEquals(received.map((e) => ({ event: e.event, rev: e.rev, origin: e.origin })), [
		{ event: 'connected', rev: 5, origin: 'my-tab' },
		{ event: 'sync', rev: 7, origin: 'other-tab' },
	]);
});

Deno.test('SseClient: applies exponential backoff with jitter and resets after 200 OK', async () => {
	const attemptTimes: number[] = [];
	let callCount = 0;

	const fetchFn: typeof fetch = () => {
		callCount++;
		attemptTimes.push(Date.now());
		if (callCount <= 3) {
			return Promise.resolve(new Response(null, { status: 503 }));
		}
		if (callCount === 4) {
			// Succeed and close stream immediately to verify backoff resets to attempt 0.
			const sse = createChunkedSseResponse(['event: connected\ndata: {"rev":1}\n\n'], false);
			return Promise.resolve(sse.response);
		}
		const sse = createChunkedSseResponse([], true);
		return Promise.resolve(sse.response);
	};

	const client = new SseClient({
		url: 'https://wiki.example.com/events',
		clientId: 'tab-backoff',
		onEvent: () => {},
		fetchFn,
		eventTarget: null,
		docTarget: null,
		baseDelayMs: 25,
		maxDelayMs: 80,
		// Deterministic jitter multiplier = 0.5 + 0.5 * 1.0 = 1.0
		// Expected delays: attempt 0 -> 25ms, attempt 1 -> 50ms, attempt 2 -> 80ms (capped),
		// then 200 OK resets attempt to 0 -> 25ms.
		randomFn: () => 1.0,
	});

	client.connect();
	await waitFor(() => callCount === 5, 2000);
	client.disconnect();

	const gap1 = attemptTimes[1] - attemptTimes[0];
	const gap2 = attemptTimes[2] - attemptTimes[1];
	const gap3 = attemptTimes[3] - attemptTimes[2];
	const gapAfterReset = attemptTimes[4] - attemptTimes[3];

	assert(gap1 >= 15, `expected gap1 >= 15ms, got ${gap1}ms`);
	assert(gap2 >= 35, `expected gap2 >= 35ms, got ${gap2}ms`);
	assert(gap3 >= 60, `expected gap3 >= 60ms, got ${gap3}ms`);
	assert(gapAfterReset < gap3, `expected post-200 gap (${gapAfterReset}ms) < capped gap (${gap3}ms)`);
});

Deno.test('SseClient: pauses on offline, resumes on online, and reconnects on visibilitychange', async () => {
	const states: SseConnectionState[] = [];
	const eventTarget = new MockEventTarget();
	const docTarget = new MockDocumentTarget();
	let online = true;
	let abortedCount = 0;
	let fetchCount = 0;

	const fetchFn: typeof fetch = (_input, init) => {
		fetchCount++;
		if (init?.signal) {
			init.signal.addEventListener('abort', () => {
				abortedCount++;
			});
		}
		if (fetchCount === 1) {
			const sse = createChunkedSseResponse(['event: connected\ndata: {"rev":1}\n\n'], true);
			return Promise.resolve(sse.response);
		}
		if (fetchCount === 2) {
			// Fail so client enters a long backoff timer.
			return Promise.resolve(new Response(null, { status: 503 }));
		}
		const sse = createChunkedSseResponse(['event: connected\ndata: {"rev":2}\n\n'], true);
		return Promise.resolve(sse.response);
	};

	const client = new SseClient({
		url: 'https://wiki.example.com/events',
		clientId: 'tab-net',
		onEvent: () => {},
		onStateChange: (s) => states.push(s),
		fetchFn,
		isOnlineFn: () => online,
		eventTarget,
		docTarget,
		baseDelayMs: 60000,
		maxDelayMs: 60000,
	});

	client.connect();
	await waitFor(() => states.includes('connected'));

	// Go offline -> aborts in-flight fetch and pauses.
	online = false;
	eventTarget.dispatch('offline');
	assertEquals(states[states.length - 1], 'paused');
	assertEquals(abortedCount, 1);

	// Come back online -> triggers attempt 2 (which returns 503 and enters 60s backoff).
	online = true;
	eventTarget.dispatch('online');
	await waitFor(() => fetchCount === 2 && states[states.length - 1] === 'disconnected');

	// Tab becomes visible while waiting on 60s backoff -> immediately triggers attempt 3.
	docTarget.visibilityState = 'visible';
	docTarget.dispatch('visibilitychange');
	await waitFor(() => fetchCount === 3 && states[states.length - 1] === 'connected');

	client.disconnect();
	assertEquals(eventTarget.listenerCount('offline'), 0);
	assertEquals(eventTarget.listenerCount('online'), 0);
	assertEquals(docTarget.listenerCount('visibilitychange'), 0);
	assertEquals(states[states.length - 1], 'disconnected');
});

Deno.test('SseClient: disconnect aborts in-flight fetch and cancels backoff timers cleanly', async () => {
	let signalAborted = false;
	const states: SseConnectionState[] = [];

	const fetchFn: typeof fetch = (_input, init) => {
		return new Promise((_resolve, reject) => {
			init?.signal?.addEventListener('abort', () => {
				signalAborted = true;
				reject(new DOMException('Aborted', 'AbortError'));
			});
		});
	};

	const client = new SseClient({
		url: 'https://wiki.example.com/events',
		clientId: 'tab-abort',
		onEvent: () => {},
		onStateChange: (s) => states.push(s),
		fetchFn,
		eventTarget: null,
		docTarget: null,
	});

	client.connect();
	await delay(10);
	client.disconnect();

	assertEquals(signalAborted, true);
	assertEquals(states, ['connecting', 'disconnected']);
});

Deno.test('TabCoordinator: generates URL-safe clientId and performs leader election with failover', async () => {
	const locks = new MockLockManager();
	const tab1 = new TabCoordinator({ wikiId: 'wiki-1', locks, BroadcastChannelImpl: null });
	const tab2 = new TabCoordinator({ wikiId: 'wiki-1', locks, BroadcastChannelImpl: null });

	assertMatch(tab1.clientId, /^[A-Za-z0-9_-]{12,}$/);
	assert(tab1.clientId !== tab2.clientId);
	assertEquals(tab1.isLeader, false);
	assertEquals(tab2.isLeader, false);

	const events: string[] = [];
	tab1.startLeaderLoop(
		() => events.push('tab1:become'),
		() => events.push('tab1:lose'),
	);
	// Idempotent second call must not re-request lock or double-invoke callback.
	tab1.startLeaderLoop(
		() => events.push('tab1:become-dup'),
		() => events.push('tab1:lose-dup'),
	);

	await waitFor(() => tab1.isLeader);
	assertEquals(events, ['tab1:become']);
	assertEquals(locks.requestedNames, ['tiddlypwa-leader:wiki-1']);

	tab2.startLeaderLoop(
		() => events.push('tab2:become'),
		() => events.push('tab2:lose'),
	);
	await delay(15);
	assertEquals(tab2.isLeader, false);

	// Stopping tab1 releases the lock and triggers failover to tab2.
	tab1.stopLeaderLoop();
	assertEquals(tab1.isLeader, false);
	await waitFor(() => tab2.isLeader);
	assertEquals(events, ['tab1:become', 'tab1:lose', 'tab2:become']);

	tab2.close();
	assertEquals(tab2.isLeader, false);
	assertEquals(events, ['tab1:become', 'tab1:lose', 'tab2:become', 'tab2:lose']);
	tab1.close();
});

Deno.test('TabCoordinator: withSyncLock serializes across tabs via Web Locks and in-process fallback', async () => {
	const locks = new MockLockManager();
	const tab1 = new TabCoordinator({ wikiId: 'wiki-sync', locks, BroadcastChannelImpl: null });
	const tab2 = new TabCoordinator({ wikiId: 'wiki-sync', locks, BroadcastChannelImpl: null });

	const order: string[] = [];
	const p1 = tab1.withSyncLock(async () => {
		order.push('t1:start');
		await delay(25);
		order.push('t1:end');
		return 'r1';
	});
	const p2 = tab2.withSyncLock(async () => {
		order.push('t2:start');
		await delay(5);
		order.push('t2:end');
		return 'r2';
	});

	assertEquals(await Promise.all([p1, p2]), ['r1', 'r2']);
	assertEquals(order, ['t1:start', 't1:end', 't2:start', 't2:end']);
	assertEquals(locks.requestedNames, ['tiddlypwa-sync:wiki-sync', 'tiddlypwa-sync:wiki-sync']);

	// Fallback serialization when navigator.locks is absent (and recovers after an error).
	const fallbackTab = new TabCoordinator({ wikiId: 'wiki-fallback', locks: null, BroadcastChannelImpl: null });
	const fbOrder: string[] = [];
	const f1 = fallbackTab.withSyncLock(async () => {
		fbOrder.push('f1:start');
		await delay(20);
		fbOrder.push('f1:throw');
		throw new Error('boom');
	});
	const f2 = fallbackTab.withSyncLock(async () => {
		fbOrder.push('f2:start');
		await delay(5);
		fbOrder.push('f2:end');
		return 42;
	});

	await assertRejects(() => f1, Error, 'boom');
	assertEquals(await f2, 42);
	assertEquals(fbOrder, ['f1:start', 'f1:throw', 'f2:start', 'f2:end']);

	tab1.close();
	tab2.close();
	fallbackTab.close();
});

Deno.test('TabCoordinator: BroadcastChannel pub/sub filters self-echo and strips sensitive keys', () => {
	const { BroadcastChannelImpl, openChannels } = createMockBroadcastChannelBus();
	const logs: string[] = [];

	const tabA = new TabCoordinator({
		wikiId: 'wiki-bc',
		clientId: 'tab-a',
		locks: null,
		BroadcastChannelImpl,
		onLog: (msg) => logs.push(msg),
	});
	const tabB = new TabCoordinator({
		wikiId: 'wiki-bc',
		clientId: 'tab-b',
		locks: null,
		BroadcastChannelImpl,
	});

	const seenByA: BroadcastEvent[] = [];
	const seenByB: BroadcastEvent[] = [];
	const unsubA = tabA.subscribe((m) => seenByA.push(m));
	const unsubB = tabB.subscribe((m) => seenByB.push(m));

	tabA.broadcast({
		type: 'tiddlers-updated',
		titles: ['Note 1'],
		deletedTitles: ['Old Note'],
		passphrase: 'secret',
		password: 'secret',
		basebits: 'secret',
		enckeys: 'secret',
		mackey: 'secret',
		recoveryKey: 'secret',
		key: 'secret',
		nested: { safe: true, passphrase: 'nested-secret', recoveryKey: 'nested-rk' },
	});

	assertEquals(seenByA.length, 0);
	assertEquals(seenByB.length, 1);
	assertEquals(seenByB[0], {
		type: 'tiddlers-updated',
		titles: ['Note 1'],
		deletedTitles: ['Old Note'],
		origin: 'tab-a',
		nested: { safe: true },
	});
	assert(logs.some((l) => l.includes('Stripped sensitive keys')));

	// Self-origin message arriving on channel is also suppressed by origin check.
	tabB.broadcast({ type: 'vault-locked', origin: 'tab-a' });
	assertEquals(seenByA.length, 0);

	// Normal message from tabB reaches tabA until unsubscribed.
	tabB.broadcast({ type: 'sync-status', status: 'idle', state: 'connected' });
	assertEquals(seenByA.length, 1);
	assertEquals(seenByA[0], {
		type: 'sync-status',
		status: 'idle',
		state: 'connected',
		origin: 'tab-b',
	});

	unsubA();
	tabB.broadcast({ type: 'conflicts-updated', titles: ['Conflict 1'] });
	assertEquals(seenByA.length, 1);

	unsubB();
	tabA.close();
	tabB.close();
	assertEquals(openChannels.size, 0);
});

Deno.test('TabCoordinator: graceful fallback when BroadcastChannel and navigator.locks are absent', () => {
	const tab = new TabCoordinator({
		wikiId: 'wiki-bare',
		clientId: 'solo-tab',
		locks: null,
		BroadcastChannelImpl: null,
	});

	const lifecycle: string[] = [];
	tab.startLeaderLoop(
		() => lifecycle.push('became-leader'),
		() => lifecycle.push('lost-leader'),
	);
	assertEquals(tab.isLeader, true);
	assertEquals(lifecycle, ['became-leader']);

	// Safe no-ops when BroadcastChannel is absent.
	const unsub = tab.subscribe(() => {
		throw new Error('should not be called');
	});
	tab.broadcast({ type: 'vault-locked' });
	unsub();

	tab.close();
	assertEquals(tab.isLeader, false);
	assertEquals(lifecycle, ['became-leader', 'lost-leader']);
});
