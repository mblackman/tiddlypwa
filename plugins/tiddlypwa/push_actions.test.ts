import { assert, assertEquals } from '@std/assert';
import * as pushActionsMod from '../../src/client/shared/push_actions.ts';

const swSource = Deno.readTextFileSync('./output/plugins/tiddlypwa/sw.js');

interface NotificationActionItem {
	action: string;
	title: string;
	icon?: string;
}

interface NotificationOptionsResult {
	body: string;
	icon: string;
	badge?: string;
	tag?: string;
	renotify: boolean;
	requireInteraction: boolean;
	actions: NotificationActionItem[];
	data: Record<string, unknown>;
}

interface ResolvedNotificationClick {
	intent: 'open-tiddler' | 'snooze' | 'dismiss';
	tiddlerTitle?: string;
	navigateTo?: string;
	snoozeMinutes?: number;
	openUrl?: string;
	clickAction?: string;
}

interface PushActionsExports {
	DEFAULT_SNOOZE_MINUTES: number;
	DEFAULT_NOTIFICATION_ICON: string;
	buildNotificationOptions(payload?: Record<string, unknown> | null): NotificationOptionsResult;
	resolveNotificationClick(params: {
		action?: string;
		data?: Record<string, unknown> | null;
	}): ResolvedNotificationClick;
}

function loadPushActions(): PushActionsExports {
	return pushActionsMod as unknown as PushActionsExports;
}

interface MockWindowClient {
	url: string;
	focused: boolean;
	messages: Array<Record<string, unknown>>;
	focus(): Promise<void>;
	postMessage(msg: Record<string, unknown>): void;
}

interface SwTestHarness {
	listeners: Map<string, (evt: Record<string, unknown>) => void>;
	shownNotifications: Array<{ title: string; options: NotificationOptionsResult }>;
	openedWindows: string[];
	idbState: Map<string, unknown>;
	setWindowClients(list: MockWindowClient[]): void;
	seedCacheUrl(url: string): void;
}

function createSwHarness(attachSharedModule = false): SwTestHarness {
	const listeners = new Map<string, (evt: Record<string, unknown>) => void>();
	const shownNotifications: Array<{ title: string; options: NotificationOptionsResult }> = [];
	const openedWindows: string[] = [];
	const idbState = new Map<string, unknown>();
	const cacheEntries = new Map<string, Response>();
	let windowClients: MockWindowClient[] = [];

	const indexedDBMock = {
		open: () => {
			const req: Record<string, unknown> = {};
			queueMicrotask(() => {
				const db = {
					objectStoreNames: { contains: () => true },
					createObjectStore: () => {},
					close: () => {},
					transaction: (_storeName: string, _mode: string) => {
						const txn: Record<string, unknown> = {};
						const store = {
							get: (key: string) => {
								const getReq: Record<string, unknown> = { result: idbState.get(key) };
								queueMicrotask(() => {
									if (typeof getReq.onsuccess === 'function') {
										(getReq.onsuccess as (e: { target: { result: unknown } }) => void)({
											target: { result: getReq.result },
										});
									}
									if (_mode === 'readwrite') {
										queueMicrotask(() => {
											if (typeof txn.oncomplete === 'function') {
												(txn.oncomplete as () => void)();
											}
										});
									}
								});
								return getReq;
							},
							put: (val: unknown, key: string) => {
								idbState.set(key, val);
							},
						};
						txn.objectStore = () => store;
						return txn;
					},
				};
				if (typeof req.onsuccess === 'function') {
					(req.onsuccess as (e: { target: { result: unknown } }) => void)({ target: { result: db } });
				}
			});
			return req;
		},
	};

	const cachesMock = {
		open: () =>
			Promise.resolve({
				keys: () => Promise.resolve([...cacheEntries.keys()].map((u) => new Request(u))),
				match: (req: Request | string) => {
					const u = typeof req === 'string' ? req : req.url;
					return Promise.resolve(cacheEntries.get(u));
				},
				put: (req: Request | string, resp: Response) => {
					const u = typeof req === 'string' ? req : req.url;
					cacheEntries.set(u, resp);
					return Promise.resolve();
				},
			}),
		keys: () => Promise.resolve([]),
		delete: () => Promise.resolve(true),
	};

	const clientsMock = {
		claim: () => Promise.resolve(),
		openWindow: (url: string) => {
			openedWindows.push(url);
			return Promise.resolve(null);
		},
		matchAll: () => Promise.resolve(windowClients),
	};

	const selfMock: Record<string, unknown> = {
		registration: {
			scope: 'https://wiki.example.com/tenantA/',
			showNotification: (title: string, options: NotificationOptionsResult) => {
				shownNotifications.push({ title, options });
				return Promise.resolve();
			},
		},
		location: new URL('https://wiki.example.com/tenantA/sw.js'),
		clients: clientsMock,
		addEventListener: (type: string, fn: (evt: Record<string, unknown>) => void) => listeners.set(type, fn),
	};

	void attachSharedModule;

	new Function('self', 'location', 'caches', 'fetch', 'indexedDB', 'clients', swSource)(
		selfMock,
		selfMock.location,
		cachesMock,
		() => Promise.resolve(new Response('ok')),
		indexedDBMock,
		clientsMock,
	);

	return {
		listeners,
		shownNotifications,
		openedWindows,
		idbState,
		setWindowClients(list: MockWindowClient[]) {
			windowClients = list;
		},
		seedCacheUrl(url: string) {
			cacheEntries.set(url, new Response('<html>app</html>'));
		},
	};
}

function createMockClient(url: string): MockWindowClient {
	const client: MockWindowClient = {
		url,
		focused: false,
		messages: [],
		focus() {
			client.focused = true;
			return Promise.resolve();
		},
		postMessage(msg: Record<string, unknown>) {
			client.messages.push(msg);
		},
	};
	return client;
}

Deno.test('push_actions: buildNotificationOptions normalizes actions, fallbacks, and preserves data fields', () => {
	const mod = loadPushActions();

	const opts = mod.buildNotificationOptions({
		title: 'Daily Review',
		body: 'Time to review tasks',
		tag: 'daily-review',
		actions: ['open', 'snooze', 'dismiss', 'open'],
		tiddlerTitle: 'Inbox/Tasks',
		navigateTo: 'Inbox/Tasks',
		openUrl: 'https://example.com/docs',
		clickAction: 'navigate',
		snoozeMinutes: 30,
		actionPatches: {
			complete: { patchTarget: { title: 'Inbox/Tasks', fields: { status: 'done' } } },
		},
		data: { customFlag: true },
	});

	assertEquals(opts.body, 'Time to review tasks');
	assertEquals(opts.icon, mod.DEFAULT_NOTIFICATION_ICON);
	assertEquals(opts.tag, 'daily-review');
	assertEquals(opts.actions, [
		{ action: 'open', title: 'Open Tiddler' },
		{ action: 'snooze', title: 'Snooze' },
		{ action: 'dismiss', title: 'Dismiss' },
	]);
	assertEquals(opts.data.tiddlerTitle, 'Inbox/Tasks');
	assertEquals(opts.data.navigateTo, 'Inbox/Tasks');
	assertEquals(opts.data.openUrl, 'https://example.com/docs');
	assertEquals(opts.data.clickAction, 'navigate');
	assertEquals(opts.data.snoozeMinutes, 30);
	assertEquals(opts.data.customFlag, true);
	assert(opts.data.actionPatches !== undefined);

	// Fallback behavior on null/empty payload
	const fallback = mod.buildNotificationOptions(null);
	assertEquals(fallback.body, '');
	assertEquals(fallback.icon, mod.DEFAULT_NOTIFICATION_ICON);
	assertEquals(fallback.actions, []);
	assertEquals(fallback.renotify, false);
	assertEquals(fallback.requireInteraction, false);

	// Boolean actions: true emits default actionable set
	const defaultActionable = mod.buildNotificationOptions({ title: 'Ping', actions: true });
	assertEquals(defaultActionable.actions.map((a) => a.action), ['open', 'snooze', 'dismiss']);
});

Deno.test('push_actions: resolveNotificationClick maps open, snooze, dismiss, and external URL intents', () => {
	const mod = loadPushActions();

	// Open button
	assertEquals(
		mod.resolveNotificationClick({
			action: 'open',
			data: { tiddlerTitle: 'Project Alpha', openUrl: 'https://example.com' },
		}),
		{ intent: 'open-tiddler', tiddlerTitle: 'Project Alpha', navigateTo: 'Project Alpha' },
	);

	// Default body click navigates when navigateTo is set
	assertEquals(
		mod.resolveNotificationClick({
			action: '',
			data: { navigateTo: 'Reading List' },
		}),
		{ intent: 'open-tiddler', tiddlerTitle: 'Reading List', navigateTo: 'Reading List' },
	);

	// Snooze with custom duration
	assertEquals(
		mod.resolveNotificationClick({
			action: 'snooze',
			data: { tiddlerTitle: 'Standup', snoozeMinutes: 15 },
		}),
		{ intent: 'snooze', snoozeMinutes: 15, tiddlerTitle: 'Standup', navigateTo: 'Standup' },
	);

	// Snooze with default 60 min fallback
	assertEquals(
		mod.resolveNotificationClick({
			action: 'snooze',
			data: {},
		}),
		{ intent: 'snooze', snoozeMinutes: 60 },
	);

	// Dismiss
	assertEquals(
		mod.resolveNotificationClick({
			action: 'dismiss',
			data: { tiddlerTitle: 'Standup' },
		}),
		{ intent: 'dismiss', tiddlerTitle: 'Standup' },
	);

	// External URL fallback on default click when no navigateTo
	assertEquals(
		mod.resolveNotificationClick({
			action: 'default',
			data: { openUrl: 'https://example.com/release' },
		}),
		{ intent: 'open-tiddler', openUrl: 'https://example.com/release' },
	);

	// actionPatches custom openUrl
	assertEquals(
		mod.resolveNotificationClick({
			action: 'view-ext',
			data: {
				tiddlerTitle: 'Release Note',
				actionPatches: {
					'view-ext': { openUrl: 'https://example.com/v2' },
				},
			},
		}),
		{
			intent: 'open-tiddler',
			tiddlerTitle: 'Release Note',
			navigateTo: 'Release Note',
			openUrl: 'https://example.com/v2',
		},
	);
});

Deno.test('sw.js: push renders actionable notification and decrypts encrypted envelopes', async () => {
	const harness = createSwHarness(true);

	// 1. Plain actionable push
	let pushPromise: Promise<unknown> = Promise.resolve();
	harness.listeners.get('push')?.({
		data: {
			json: () => ({
				mode: 'plain',
				notification: {
					title: 'Task Due',
					body: 'Finish report',
					actions: ['open', 'snooze', 'dismiss'],
					tiddlerTitle: 'Q4 Report',
					snoozeMinutes: 45,
				},
			}),
		},
		waitUntil: (p: Promise<unknown>) => (pushPromise = p),
	});
	await pushPromise;

	assertEquals(harness.shownNotifications.length, 1);
	assertEquals(harness.shownNotifications[0].title, 'Task Due');
	assertEquals(
		harness.shownNotifications[0].options.actions.map((a) => a.action),
		['open', 'snooze', 'dismiss'],
	);
	assertEquals(harness.shownNotifications[0].options.data.tiddlerTitle, 'Q4 Report');
	assertEquals(harness.shownNotifications[0].options.data.snoozeMinutes, 45);

	// 2. Encrypted envelope decryption
	const pushKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
	harness.idbState.set('pushKey', { key: pushKey });
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plain = new TextEncoder().encode(JSON.stringify({
		title: 'Secret Reminder',
		body: 'Encrypted body',
		actions: ['open', 'snooze', 'dismiss'],
		data: { tiddlerTitle: 'Private/Journal', snoozeMinutes: 20 },
	}));
	const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, pushKey, plain));
	const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

	let encPromise: Promise<unknown> = Promise.resolve();
	harness.listeners.get('push')?.({
		data: {
			json: () => ({ mode: 'encrypted', iv: toB64(iv), ct: toB64(ct) }),
		},
		waitUntil: (p: Promise<unknown>) => (encPromise = p),
	});
	await encPromise;

	assertEquals(harness.shownNotifications.length, 2);
	assertEquals(harness.shownNotifications[1].title, 'Secret Reminder');
	assertEquals(harness.shownNotifications[1].options.data.tiddlerTitle, 'Private/Journal');
	assertEquals(harness.shownNotifications[1].options.actions.length, 3);
});

Deno.test('sw.js: notificationclick open focuses open client or opens clean URL without leaking titles in hash', async () => {
	const harness = createSwHarness(false);
	const client = createMockClient('https://wiki.example.com/tenantA/app.html');
	harness.setWindowClients([client]);

	let closed = false;
	let clickPromise: Promise<unknown> = Promise.resolve();
	harness.listeners.get('notificationclick')?.({
		action: 'open',
		notification: {
			title: 'Secret Task',
			body: 'Review',
			tag: 'task-1',
			data: { tiddlerTitle: 'TopSecret/Title', navigateTo: 'TopSecret/Title' },
			close: () => {
				closed = true;
			},
		},
		waitUntil: (p: Promise<unknown>) => (clickPromise = p),
	});
	await clickPromise;

	assertEquals(closed, true);
	assertEquals(client.focused, true);
	assertEquals(client.messages.length, 1);
	assertEquals(client.messages[0].op, 'push-click');
	assertEquals(client.messages[0].intent, 'open-tiddler');
	assertEquals(client.messages[0].tiddlerTitle, 'TopSecret/Title');
	assertEquals(client.messages[0].navigateTo, 'TopSecret/Title');
	assertEquals(harness.openedWindows.length, 0);

	// No open client -> opens clean cached app URL with NO hash or secret title
	harness.setWindowClients([]);
	harness.seedCacheUrl('https://wiki.example.com/tenantA/app.html');
	let openPromise: Promise<unknown> = Promise.resolve();
	harness.listeners.get('notificationclick')?.({
		action: '',
		notification: {
			title: 'Secret Task',
			body: 'Review',
			tag: 'task-2',
			data: { tiddlerTitle: 'TopSecret/Title' },
			close: () => {},
		},
		waitUntil: (p: Promise<unknown>) => (openPromise = p),
	});
	await openPromise;

	assertEquals(harness.openedWindows, ['https://wiki.example.com/tenantA/app.html']);
	assertEquals(harness.openedWindows[0].includes('#'), false);
	assertEquals(harness.openedWindows[0].includes('TopSecret'), false);
	const pendingClicks = harness.idbState.get('pendingClicks') as Array<Record<string, unknown>>;
	assertEquals(pendingClicks.length, 2);
	assertEquals(pendingClicks[1].tiddlerTitle, 'TopSecret/Title');
});

Deno.test('sw.js: notificationclick snooze bridges to open client or persists pendingSnoozes with confirmation', async () => {
	const harness = createSwHarness(false);
	const client = createMockClient('https://wiki.example.com/tenantA/app.html');
	harness.setWindowClients([client]);

	// 1. With open client: posts push-snooze without focusing or opening window
	let snoozeOpenPromise: Promise<unknown> = Promise.resolve();
	harness.listeners.get('notificationclick')?.({
		action: 'snooze',
		notification: {
			title: 'Water Plants',
			body: 'Living room',
			tag: 'plants-1',
			data: { tiddlerTitle: 'Water Plants', snoozeMinutes: 30 },
			close: () => {},
		},
		waitUntil: (p: Promise<unknown>) => (snoozeOpenPromise = p),
	});
	await snoozeOpenPromise;

	assertEquals(client.focused, false);
	assertEquals(harness.openedWindows.length, 0);
	assertEquals(client.messages.length, 1);
	assertEquals(client.messages[0].op, 'push-snooze');
	assertEquals(client.messages[0].intent, 'snooze');
	assertEquals(client.messages[0].snoozeMinutes, 30);
	assertEquals(client.messages[0].tiddlerTitle, 'Water Plants');
	assertEquals(client.messages[0].message, 'tm-pwa-schedule-notification');
	// Durable persistence even when an open client exists (so reload/lock cannot lose the snooze)
	const persistedOpen = harness.idbState.get('pendingSnoozes') as Array<Record<string, unknown>>;
	assertEquals(persistedOpen.length, 1);
	assertEquals(persistedOpen[0].tiddlerTitle, 'Water Plants');
	harness.idbState.delete('pendingSnoozes');

	// 2. Without open client: persists pendingSnoozes in IDB and shows confirmation notification
	harness.setWindowClients([]);
	let snoozeOfflinePromise: Promise<unknown> = Promise.resolve();
	harness.listeners.get('notificationclick')?.({
		action: 'snooze',
		notification: {
			title: 'Standup',
			body: 'Daily sync',
			tag: 'standup-1',
			data: { tiddlerTitle: 'Daily Standup' },
			close: () => {},
		},
		waitUntil: (p: Promise<unknown>) => (snoozeOfflinePromise = p),
	});
	await snoozeOfflinePromise;

	assertEquals(harness.openedWindows.length, 0);
	const pendingSnoozes = harness.idbState.get('pendingSnoozes') as Array<Record<string, unknown>>;
	assertEquals(pendingSnoozes.length, 1);
	assertEquals(pendingSnoozes[0].snoozeMinutes, 60);
	assertEquals(pendingSnoozes[0].tiddlerTitle, 'Daily Standup');
	assertEquals(harness.shownNotifications.length, 1);
	assertEquals(harness.shownNotifications[0].title, 'Snoozed for 60 min');
});

Deno.test('sw.js: notificationclick dismiss closes cleanly without opening or focusing any window', async () => {
	const harness = createSwHarness(false);
	const client = createMockClient('https://wiki.example.com/tenantA/app.html');
	harness.setWindowClients([client]);

	let closed = false;
	let dismissPromise: Promise<unknown> = Promise.resolve();
	harness.listeners.get('notificationclick')?.({
		action: 'dismiss',
		notification: {
			title: 'FYI',
			body: 'No action needed',
			tag: 'fyi-1',
			data: { tiddlerTitle: 'FYI Note' },
			close: () => {
				closed = true;
			},
		},
		waitUntil: (p: Promise<unknown>) => (dismissPromise = p),
	});
	await dismissPromise;

	assertEquals(closed, true);
	assertEquals(client.focused, false);
	assertEquals(client.messages.length, 0);
	assertEquals(harness.openedWindows.length, 0);
	assertEquals(harness.idbState.has('pendingClicks'), false);
	assertEquals(harness.idbState.has('pendingSnoozes'), false);
});

Deno.test('sw.js: notificationclick preserves openUrl and actionPatches external URL handling', async () => {
	const harness = createSwHarness(false);
	let extPromise: Promise<unknown> = Promise.resolve();
	harness.listeners.get('notificationclick')?.({
		action: 'default',
		notification: {
			title: 'New Release',
			body: 'Open release page',
			tag: 'rel-1',
			data: { openUrl: 'https://releases.example.com/v2' },
			close: () => {},
		},
		waitUntil: (p: Promise<unknown>) => (extPromise = p),
	});
	await extPromise;

	assertEquals(harness.openedWindows, ['https://releases.example.com/v2']);
});

Deno.test('main.js: handles push-snooze SW message and drains pendingSnoozes', () => {
	const mainSource = Deno.readTextFileSync(new URL('../../output/plugins/tiddlypwa/main.js', import.meta.url));
	assert(
		/data\??\.op === ['"]push-snooze['"]/.test(mainSource),
		'main.js must listen for push-snooze Service Worker messages',
	);
	assert(
		mainSource.includes('handleServiceWorkerPushSnooze') && mainSource.includes('drainPendingPushSnoozes'),
		'main.js must implement handleServiceWorkerPushSnooze and drainPendingPushSnoozes',
	);
});
