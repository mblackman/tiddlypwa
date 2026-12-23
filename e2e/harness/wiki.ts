import { expect, type Page } from '@playwright/test';
import { inspectIndexedDb } from './idb.ts';
import type { ProvisionedWiki } from './server.ts';
import { waitForServiceWorkerControlled } from './sw.ts';

export interface E2eTwTiddler {
	fields: Record<string, unknown>;
	getFieldString?: (name: string) => string;
}

export interface E2eTwWiki {
	getTiddler(title: string): E2eTwTiddler | undefined;
	getTiddlerText(title: string, defaultText?: string): string;
	getTiddlerList(title: string): string[];
	getTiddlersWithTag(tag: string): string[];
	filterTiddlers(filter: string): string[];
	tiddlerExists(title: string): boolean;
	addTiddler(tiddler: E2eTwTiddler | Record<string, unknown>): void;
	deleteTiddler(title: string): void;
	getCreationFields(): Record<string, unknown>;
	getModificationFields(): Record<string, unknown>;
	renderText(outputType: string, textType: string, text: string): string;
	getPluginInfo(title: string): Record<string, unknown> | undefined;
}

export interface E2eTwStory {
	navigateTiddler(title: string): void;
	getStoryList(): string[];
	saveStoryList(list: string[]): void;
}

export interface E2eTwStorageStats {
	categories: {
		text: { count: number; bytes: number };
		binary: { count: number; bytes: number };
		[key: string]: { count: number; bytes: number };
	};
	blobCache: {
		entries: number;
		totalBytes: number;
	};
	[key: string]: unknown;
}

export interface E2eTwSyncAdaptor {
	isReady?: () => boolean;
	isSyncing?: boolean;
	syncTimer?: unknown;
	unsyncedRefreshTimer?: unknown;
	_pendingIdbWrites?: Set<unknown>;
	keyEnvelopeVersion?: number;
	flushLocalWrites?: () => Promise<void>;
	getDiagnostics?: () => unknown;
	titlehash: (title: string) => Promise<Uint8Array>;
	ensureLocalDeviceIdentity: () => Promise<{ deviceId: string; [key: string]: unknown }>;
	loadTiddler: (title: string, callback: (err: unknown, fields?: Record<string, string>) => void) => void;
	dropDb: () => void | Promise<void>;
	handleServiceWorkerPushClick: (event: Record<string, unknown>) => void;
	buildSignedDeviceHeaders: (opts: {
		method: string;
		url: string;
		op?: string;
		bodyStr?: string;
	}) => Promise<Record<string, string>>;
	listTrashItems: () => Promise<unknown[]>;
	vaultLock: {
		showVeil: () => void;
		hideVeil: (force?: boolean) => void;
	};
	getStorageStats: () => Promise<E2eTwStorageStats>;
}

export interface E2eTwGlobal {
	wiki: E2eTwWiki;
	Tiddler: new (...fields: Array<E2eTwTiddler | Record<string, unknown> | undefined>) => E2eTwTiddler;
	Story: new (options: { wiki: E2eTwWiki }) => E2eTwStory;
	rootWidget: {
		dispatchEvent(event: { type: string; paramObject?: Record<string, unknown>; [key: string]: unknown }): unknown;
		addEventListener(
			type: string,
			listener: (event: { paramObject?: unknown; [key: string]: unknown }) => unknown,
		): void;
	};
	hooks: {
		addHook(name: string, hook: (event: unknown) => unknown): void;
	};
	utils: {
		formatDateString(date: Date, template: string): string;
	};
	syncer?: {
		numTasksInProgress?: number;
		isDirty?: () => boolean;
	};
	syncadaptor: E2eTwSyncAdaptor;
}

export interface E2eJsProbe {
	version: string;
	bootCount: number;
}

declare global {
	var $tw: E2eTwGlobal | undefined;
	var __e2ePageInstanceId: string | undefined;
	var __e2eSwLog: unknown[] | undefined;
	var __e2eJsProbe: E2eJsProbe | undefined;
	var __e2eLibLoaded: boolean | undefined;
	var __e2eBulkBooted: string[] | undefined;
	var __TIDDLYPWA_PREBOOT_LOADED_TITLES__: string[] | undefined;
	var __TIDDLYPWA_PREBOOT_REMOVED_BASE__: string[] | undefined;
	var __TIDDLYPWA_SAFE_MODE__: boolean | undefined;
}

export interface WaitOptions {
	timeout?: number;
}

export interface UnlockOptions extends WaitOptions {
	/** Explicit sync token to type into #tiddlypwa-sync-token if not prefilled via URL. */
	token?: string;
	/** Optional salt to enter into the salt disclosure input when joining a pre-existing wiki. */
	salt?: string;
	/** Explicitly check or uncheck `#tiddlypwa-remember` when visible in the unlock modal. */
	remember?: boolean;
	/** Optional single-use pairing ticket for enrolling an additional device on a wiki with active devices. */
	pairingTicket?: string;
}

export interface SyncIdleOptions extends WaitOptions {
	/** Allow settled 'offline' state in addition to 'synced' and 'local-only'. */
	allowOffline?: boolean;
}

export interface TriggerSyncOptions extends SyncIdleOptions {
	/** Dispatch tiddlypwa-sync-all instead of incremental tiddlypwa-sync. */
	full?: boolean;
	/** Wait for sync to settle after dispatching (default: true). */
	waitForIdle?: boolean;
}

export interface SyncStatusSnapshot {
	state: string;
	syncing: boolean;
	unsyncedCount: number;
	lastError: string;
	online: boolean;
	realtime: string;
	realtimeState: string;
}

export interface IndexedDbStats {
	dbName: string;
	tiddlerCount: number;
	syncServerCount: number;
	hasSession: boolean;
	hasSalt: boolean;
}

export interface ReloadAndWaitOptions extends WaitOptions {
	/** If provided, unlocks the prompt if the reloaded page asks for a passphrase. */
	passphrase?: string;
	unlockOptions?: UnlockOptions;
}

export { waitForServiceWorkerControlled };

/**
 * Waits until TiddlyWiki has booted, the unlock modal is closed, and
 * `$tw.syncadaptor.isReady()` is true.
 */
export async function waitForWikiReady(
	page: Page,
	options: WaitOptions = {},
): Promise<void> {
	const timeout = options.timeout ?? 30_000;
	await page.waitForFunction(
		() =>
			Boolean(
				globalThis.$tw?.wiki &&
					globalThis.$tw?.syncadaptor?.isReady?.() &&
					!document.querySelector('.tiddlypwa-modal-wrapper') &&
					document.querySelector('.tc-page-container'),
			),
		undefined,
		{ timeout },
	);
}

/**
 * Submits the currently displayed TiddlyPWA unlock/login modal (or Stage B pre-boot unlock modal)
 * with the given passphrase and waits for the wiki to finish unlocking.
 */
export async function unlockPrompt(
	page: Page,
	passphrase: string,
	options: UnlockOptions = {},
): Promise<void> {
	const timeout = options.timeout ?? 30_000;
	const passInput = page.locator('#tiddlypwa-password');
	await expect(passInput).toBeVisible({ timeout });
	await expect(passInput).toBeEnabled({ timeout });

	const tokenInput = page.locator('#tiddlypwa-sync-token');
	if (options.token && (await tokenInput.isVisible())) {
		const isReadOnly = await tokenInput.evaluate((el) => (el as HTMLInputElement).readOnly);
		if (!isReadOnly) {
			await tokenInput.fill(options.token);
		}
	}

	if (options.salt) {
		const saltInput = page.locator('#tiddlypwa-salt');
		if (!(await saltInput.isVisible())) {
			const saltSummary = page.locator('.tiddlypwa-form details summary');
			if (await saltSummary.isVisible()) {
				await saltSummary.click();
			}
		}
		await expect(saltInput).toBeVisible({ timeout });
		await saltInput.fill(options.salt);
	}

	const shouldRemember = options.remember ?? false;
	const rememberBox = page.locator('#tiddlypwa-remember');
	if (await rememberBox.isVisible()) {
		if (shouldRemember) {
			await rememberBox.check();
		} else {
			await rememberBox.uncheck();
		}
	}

	await passInput.fill(passphrase);

	const confirmInput = page.locator('#tiddlypwa-password-confirm');
	if (await confirmInput.isVisible()) {
		await confirmInput.fill(passphrase);
	}

	const submitBtn = page.locator('.tiddlypwa-form button[type="submit"]');
	await expect(submitBtn).toBeEnabled({ timeout });
	await submitBtn.click();

	await waitForWikiReady(page, { timeout });
}

/**
 * Navigates to a freshly provisioned wiki, completes the real Argon2id + AES-GCM
 * create/encrypt modal, and waits for the wiki to be ready.
 */
export async function unlockFreshWiki(
	page: Page,
	wikiOrUrl: ProvisionedWiki | string,
	passphrase: string,
	options: UnlockOptions = {},
): Promise<void> {
	const url = typeof wikiOrUrl === 'string' ? wikiOrUrl : wikiOrUrl.urlWithToken;
	const token = options.token ?? (typeof wikiOrUrl === 'string' ? undefined : wikiOrUrl.token);
	await page.goto(url, { waitUntil: 'domcontentloaded' });
	await unlockPrompt(page, passphrase, { ...options, token });
}

/**
 * Navigates to an existing wiki on a new/cleared browser context, unlocks it with
 * the master passphrase, and waits for the wiki to be ready.
 */
export async function unlockExistingWiki(
	page: Page,
	wikiOrUrl: ProvisionedWiki | string,
	passphrase: string,
	options: UnlockOptions = {},
): Promise<void> {
	let url = typeof wikiOrUrl === 'string' ? wikiOrUrl : wikiOrUrl.urlWithToken;
	const token = options.token ?? (typeof wikiOrUrl === 'string' ? undefined : wikiOrUrl.token);
	if (typeof wikiOrUrl !== 'string') {
		const ticket = options.pairingTicket ?? (await wikiOrUrl.mintPairingTicket());
		url = `${wikiOrUrl.url}#token=${encodeURIComponent(wikiOrUrl.token)}&ticket=${encodeURIComponent(ticket)}`;
	}
	await page.goto(url, { waitUntil: 'domcontentloaded' });
	await unlockPrompt(page, passphrase, { ...options, token });
}

/**
 * Waits until all dirty/throttled TiddlyWiki syncer tasks and in-flight IndexedDB writes
 * have committed locally (works offline without requiring server sync).
 */
export async function waitForLocalWriteCommitted(
	page: Page,
	options: WaitOptions & { flush?: boolean } = {},
): Promise<void> {
	const timeout = options.timeout ?? 15_000;
	if (options.flush) {
		await page.evaluate(async () => {
			const adaptor = globalThis.$tw?.syncadaptor;
			if (adaptor && typeof adaptor.flushLocalWrites === 'function') {
				await adaptor.flushLocalWrites();
			}
		});
	}
	await page.waitForFunction(
		() => {
			const tw = globalThis.$tw;
			const adaptor = tw?.syncadaptor;
			if (!tw?.wiki || !adaptor?.isReady?.()) return false;
			const syncer = tw.syncer;
			if (syncer) {
				if ((syncer.numTasksInProgress || 0) > 0) return false;
				if (syncer.isDirty?.()) return false;
			}
			const pending = adaptor._pendingIdbWrites ? adaptor._pendingIdbWrites.size : 0;
			return pending === 0;
		},
		undefined,
		{ timeout },
	);
}

/**
 * Waits until TiddlyPWA has no in-flight sync, no pending debounce timer,
 * no dirty/in-flight TiddlyWiki syncer tasks, no pending IDB writes,
 * and `$:/status/TiddlyPWASyncState` is settled.
 */
export async function waitForSyncIdle(
	page: Page,
	options: SyncIdleOptions = {},
): Promise<string> {
	const timeout = options.timeout ?? 25_000;
	const allowOffline = Boolean(options.allowOffline);
	const handle = await page.waitForFunction(
		(allowOff: boolean) => {
			const tw = globalThis.$tw;
			const adaptor = tw?.syncadaptor;
			if (!tw?.wiki || !adaptor?.isReady?.()) return null;
			if (adaptor.isSyncing) return null;
			if (adaptor.syncTimer) return null;
			if (adaptor.unsyncedRefreshTimer) return null;
			if (tw.wiki.getTiddlerText('$:/status/TiddlyPWASyncing') === 'yes') return null;
			const syncer = tw.syncer;
			if (syncer) {
				if ((syncer.numTasksInProgress || 0) > 0) return null;
				if (syncer.isDirty?.()) return null;
			}
			if (adaptor._pendingIdbWrites && adaptor._pendingIdbWrites.size > 0) return null;
			const state = tw.wiki.getTiddlerText('$:/status/TiddlyPWASyncState') || '';
			if (state === 'synced' || state === 'local-only') return state;
			if (allowOff && state === 'offline') return state;
			return null;
		},
		allowOffline,
		{ timeout },
	);
	return String(await handle.jsonValue());
}

/**
 * Cross-browser replacement for deprecated `page.waitForNavigation()` on same-URL reloads.
 * Stamps a unique sentinel on `window` before running `triggerFn()`, waits for the sentinel
 * to vanish (document reload), and then waits for either `#tiddlypwa-password` (unlocking if
 * `passphrase` is provided) or `waitForWikiReady()`.
 */
export async function reloadAndWait(
	page: Page,
	triggerFn: () => Promise<unknown>,
	options: ReloadAndWaitOptions = {},
): Promise<void> {
	const timeout = options.timeout ?? 30_000;
	const sentinel = `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	await page.evaluate((id: string) => {
		globalThis.__e2ePageInstanceId = id;
	}, sentinel);

	await triggerFn();

	await page.waitForFunction(
		(prevId: string) => globalThis.__e2ePageInstanceId !== prevId,
		sentinel,
		{ timeout },
	);

	await page.waitForFunction(
		() =>
			Boolean(
				document.querySelector('#tiddlypwa-password') ||
					document.querySelector('.tiddlypwa-preboot-recovery') ||
					(globalThis.$tw?.wiki &&
						globalThis.$tw?.syncadaptor?.isReady?.() &&
						!document.querySelector('.tiddlypwa-modal-wrapper') &&
						document.querySelector('.tc-page-container')),
			),
		undefined,
		{ timeout },
	);

	if (await page.locator('.tiddlypwa-preboot-recovery').isVisible()) {
		return;
	}

	const passInput = page.locator('#tiddlypwa-password');
	if (await passInput.isVisible()) {
		if (!options.passphrase) {
			throw new Error('Reloaded wiki prompted for passphrase, but reloadAndWait() was called without passphrase');
		}
		await unlockPrompt(page, options.passphrase, { ...options.unlockOptions, timeout });
	} else {
		await waitForWikiReady(page, { timeout });
	}
}

/**
 * Triggers a sync cycle through TiddlyWiki's rootWidget event bus and optionally waits for idle.
 */
export async function triggerSync(
	page: Page,
	options: TriggerSyncOptions = {},
): Promise<void> {
	const eventType = options.full ? 'tiddlypwa-sync-all' : 'tiddlypwa-sync';
	await page.evaluate((type: string) => {
		globalThis.$tw!.rootWidget.dispatchEvent({ type });
	}, eventType);
	if (options.waitForIdle !== false) {
		await waitForSyncIdle(page, options);
	}
}

/**
 * Reads a tiddler's fields directly from `$tw.wiki`, or returns null if absent.
 */
export async function getTiddler(
	page: Page,
	title: string,
): Promise<Record<string, unknown> | null> {
	return await page.evaluate((t: string) => {
		const tid = globalThis.$tw?.wiki?.getTiddler(t);
		if (!tid) return null;
		return JSON.parse(JSON.stringify(tid.fields));
	}, title);
}

/**
 * Creates or updates a tiddler in `$tw.wiki` (triggering real IndexedDB encryption and sync).
 */
export async function putTiddler(
	page: Page,
	fields: { title: string; text?: string; [key: string]: unknown },
): Promise<void> {
	await page.evaluate((f: { title: string; [key: string]: unknown }) => {
		const tw = globalThis.$tw!;
		const existing = tw.wiki.getTiddler(f.title);
		const creationFields = existing ? {} : tw.wiki.getCreationFields();
		const modFields = tw.wiki.getModificationFields();
		tw.wiki.addTiddler(new tw.Tiddler(existing, creationFields, f, modFields));
	}, fields);
}

/**
 * Deletes a tiddler from `$tw.wiki` (triggering real tombstone creation in IndexedDB and sync).
 */
export async function deleteTiddler(page: Page, title: string): Promise<void> {
	await page.evaluate((t: string) => {
		globalThis.$tw!.wiki.deleteTiddler(t);
	}, title);
}

/**
 * Reads the current TiddlyPWA sync status tiddlers from `$tw.wiki`.
 */
export async function getSyncStatus(page: Page): Promise<SyncStatusSnapshot> {
	return await page.evaluate(() => {
		const wiki = globalThis.$tw?.wiki;
		return {
			state: wiki?.getTiddlerText('$:/status/TiddlyPWASyncState') || '',
			syncing: wiki?.getTiddlerText('$:/status/TiddlyPWASyncing') === 'yes',
			unsyncedCount: Number(wiki?.getTiddlerText('$:/status/TiddlyPWAUnsyncedCount') || '0'),
			lastError: wiki?.getTiddlerText('$:/status/TiddlyPWALastSyncError') || '',
			online: wiki?.getTiddlerText('$:/status/TiddlyPWAOnline') !== 'no',
			realtime: wiki?.getTiddlerText('$:/status/TiddlyPWARealtime') || '',
			realtimeState: wiki?.getTiddlerText('$:/status/TiddlyPWARealtimeState') || '',
		};
	});
}

/**
 * Ghost-DB-safe read-only inspection of `tiddlypwa:${location.pathname}`.
 */
export async function getIndexedDbStats(page: Page): Promise<IndexedDbStats> {
	const info = await inspectIndexedDb(page);
	return {
		dbName: info.dbName,
		tiddlerCount: info.tiddlerCount,
		syncServerCount: info.syncServerCount,
		hasSession: info.hasSession,
		hasSalt: info.hasSalt,
	};
}

/**
 * Imports one or more tiddler JSON objects through the real TiddlyWiki UI import pipeline
 * (real file input if mounted, otherwise a real `File` drop onto `.tc-dropzone` -> `$:/Import`
 * upgrader pipeline -> click the real `Import` button).
 */
export async function importTiddlersViaUi(
	page: Page,
	tiddlers: Array<Record<string, unknown>>,
	filename = 'e2e-import.json',
): Promise<void> {
	// Clear any previous $:/Import tiddler so status transitions cleanly to 'pending' -> 'complete'
	await page.evaluate(() => {
		if (globalThis.$tw?.wiki?.tiddlerExists('$:/Import')) {
			globalThis.$tw.wiki.deleteTiddler('$:/Import');
		}
	});
	const jsonPayload = JSON.stringify(tiddlers);
	const fileInput = page.locator('.tc-file-input-wrapper input[type="file"]').first();
	if ((await fileInput.count()) > 0) {
		await fileInput.setInputFiles({
			name: filename,
			mimeType: 'application/json',
			buffer: Buffer.from(jsonPayload, 'utf8'),
		});
	} else {
		// Notebook theme hides the sidebar Tools tab by default; .tc-dropzone is always mounted
		// and executes the exact same TW5 FileReader -> deserializer -> upgrader -> $:/Import flow.
		await page.evaluate(
			({ payload, name }: { payload: string; name: string }) => {
				const dropzone = document.querySelector('.tc-dropzone') || document.body;
				const dt = new DataTransfer();
				dt.items.add(new File([payload], name, { type: 'application/json' }));
				const dropEvt = new DragEvent('drop', {
					bubbles: true,
					cancelable: true,
					dataTransfer: dt,
				});
				dropzone.dispatchEvent(dropEvt);
			},
			{ payload: jsonPayload, name: filename },
		);
	}

	// Wait for $:/Import to finish parsing and enter 'pending' state before clicking Import
	await page.waitForFunction(
		() => globalThis.$tw?.wiki?.getTiddler('$:/Import')?.fields?.status === 'pending',
		undefined,
		{ timeout: 15_000 },
	);

	const importBtn = page
		.locator('.tc-tiddler-frame[data-tiddler-title="$:/Import"] button', {
			hasText: /^Import$/,
		})
		.first();
	await expect(importBtn).toBeVisible({ timeout: 15_000 });
	await importBtn.scrollIntoViewIfNeeded();
	await importBtn.click();

	// Wait for import confirmation ("The following tiddlers were imported")
	await page.waitForFunction(
		() => {
			const status = globalThis.$tw?.wiki?.getTiddler('$:/Import')?.fields?.status;
			return status === 'complete';
		},
		undefined,
		{ timeout: 15_000 },
	);
}

/**
 * Clicks the real `.tc-plugin-reload-warning[role="alert"]` action button
 * ("Reload now to activate" / "Reload now to apply") and awaits the single reload.
 */
export async function clickPluginReloadBannerAndWait(
	page: Page,
	passphrase?: string,
): Promise<void> {
	const banner = page.locator('.tc-plugin-reload-warning[role="alert"]');
	await expect(banner).toBeVisible({ timeout: 15_000 });
	const reloadBtn = banner.locator('button', { hasText: /Reload now/i }).first();
	await expect(reloadBtn).toBeVisible({ timeout: 15_000 });
	await reloadAndWait(page, () => reloadBtn.click(), { passphrase });
}
