import { expect, Page } from '@playwright/test';
import type { ProvisionedWiki } from './server.ts';

declare global {
	interface Window {
		$tw?: any;
	}
}

export interface WaitOptions {
	timeout?: number;
}

export interface UnlockOptions extends WaitOptions {
	/** Explicit sync token to type into #tiddlypwa-sync-token if not prefilled via URL. */
	token?: string;
	/** Optional salt to enter into the salt disclosure input when joining a pre-existing wiki. */
	salt?: string;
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
}

export interface IndexedDbStats {
	dbName: string;
	tiddlerCount: number;
	syncServerCount: number;
	hasSession: boolean;
	hasSalt: boolean;
}

/**
 * Waits until the page is actively controlled by its real Service Worker.
 * Returns the active Service Worker script URL.
 */
export async function waitForServiceWorkerControlled(
	page: Page,
	options: WaitOptions = {},
): Promise<string> {
	const timeout = options.timeout ?? 20_000;
	const handle = await page.waitForFunction(
		() => {
			if (!('serviceWorker' in navigator)) return '';
			const ctrl = navigator.serviceWorker.controller;
			return ctrl && ctrl.state === 'activated' ? ctrl.scriptURL : '';
		},
		undefined,
		{ timeout },
	);
	return String(await handle.jsonValue());
}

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
				window.$tw?.wiki &&
					window.$tw?.syncadaptor?.isReady?.() &&
					!document.querySelector('.tiddlypwa-modal-wrapper') &&
					document.querySelector('.tc-page-container'),
			),
		undefined,
		{ timeout },
	);
}

/**
 * Submits the currently displayed TiddlyPWA unlock/login modal form with the given passphrase
 * (and optional token/salt) and waits for the wiki to finish unlocking.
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
	const url = typeof wikiOrUrl === 'string' ? wikiOrUrl : wikiOrUrl.urlWithToken;
	const token = options.token ?? (typeof wikiOrUrl === 'string' ? undefined : wikiOrUrl.token);
	await page.goto(url, { waitUntil: 'domcontentloaded' });
	await unlockPrompt(page, passphrase, { ...options, token });
}

/**
 * Waits until TiddlyPWA has no in-flight sync, no pending debounce timer,
 * no queued TiddlyWiki syncer tasks, and `$:/status/TiddlyPWASyncState` is settled.
 */
export async function waitForSyncIdle(
	page: Page,
	options: SyncIdleOptions = {},
): Promise<string> {
	const timeout = options.timeout ?? 25_000;
	const allowOffline = Boolean(options.allowOffline);
	const handle = await page.waitForFunction(
		(allowOff: boolean) => {
			const tw = window.$tw;
			const adaptor = tw?.syncadaptor;
			if (!tw?.wiki || !adaptor?.isReady?.()) return null;
			if (adaptor.isSyncing) return null;
			if (adaptor.syncTimer) return null;
			if (tw.wiki.getTiddlerText('$:/status/TiddlyPWASyncing') === 'yes') return null;
			const queue = tw.syncer?.taskQueue;
			if (queue && Object.keys(queue).length > 0) return null;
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
 * Triggers a sync cycle through TiddlyWiki's rootWidget event bus and optionally waits for idle.
 */
export async function triggerSync(
	page: Page,
	options: TriggerSyncOptions = {},
): Promise<void> {
	const eventType = options.full ? 'tiddlypwa-sync-all' : 'tiddlypwa-sync';
	await page.evaluate((type: string) => {
		window.$tw.rootWidget.dispatchEvent({ type });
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
		const tid = window.$tw?.wiki?.getTiddler(t);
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
	await page.evaluate((f: Record<string, unknown>) => {
		const tw = window.$tw;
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
		window.$tw.wiki.deleteTiddler(t);
	}, title);
}

/**
 * Reads the current TiddlyPWA sync status tiddlers from `$tw.wiki`.
 */
export async function getSyncStatus(page: Page): Promise<SyncStatusSnapshot> {
	return await page.evaluate(() => {
		const wiki = window.$tw?.wiki;
		return {
			state: wiki?.getTiddlerText('$:/status/TiddlyPWASyncState') || '',
			syncing: wiki?.getTiddlerText('$:/status/TiddlyPWASyncing') === 'yes',
			unsyncedCount: Number(wiki?.getTiddlerText('$:/status/TiddlyPWAUnsyncedCount') || '0'),
			lastError: wiki?.getTiddlerText('$:/status/TiddlyPWALastSyncError') || '',
			online: wiki?.getTiddlerText('$:/status/TiddlyPWAOnline') !== 'no',
			realtime: wiki?.getTiddlerText('$:/status/TiddlyPWARealtime') || '',
		};
	});
}

/**
 * Inspects the real IndexedDB database (`tiddlypwa:${location.pathname}`) in read-only mode.
 */
export async function getIndexedDbStats(page: Page): Promise<IndexedDbStats> {
	return await page.evaluate(async () => {
		const dbName = `tiddlypwa:${location.pathname}`;
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const req = indexedDB.open(dbName, 1);
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
		try {
			const countStore = (name: string) =>
				new Promise<number>((resolve, reject) => {
					const req = db.transaction(name, 'readonly').objectStore(name).count();
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => reject(req.error);
				});
			const [tiddlerCount, syncServerCount, sessionCount, metaCount] = await Promise.all([
				countStore('tiddlers'),
				countStore('syncservers'),
				countStore('session'),
				countStore('metadata'),
			]);
			return {
				dbName,
				tiddlerCount,
				syncServerCount,
				hasSession: sessionCount > 0,
				hasSalt: metaCount > 0,
			};
		} finally {
			db.close();
		}
	});
}
