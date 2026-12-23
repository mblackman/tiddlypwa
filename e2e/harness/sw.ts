import type { Page } from '@playwright/test';

export interface SwWaitOptions {
	timeout?: number;
}

export interface CachedAppEntry {
	cacheName: string;
	url: string;
	etag: string;
	etagCore: string;
}

export interface SwDebugState {
	cacheName: string;
	activeAppEtag?: string | null;
	entries: Array<{ url: string; etag: string | null; etagCore: string | null }>;
}

/**
 * Strips W/ prefix, quotes, and -b/-x encoding suffix so Brotli (Chromium)
 * and uncompressed (Firefox/WebKit over HTTP) ETags compare identically.
 */
export function normalizeEtagCore(etag: string | null | undefined): string {
	if (!etag) return '';
	return etag
		.trim()
		.replace(/^W\//i, '')
		.replace(/^"|"$/g, '')
		.replace(/-(?:b|x)$/, '');
}

/**
 * Waits until the page is actively controlled by its real Service Worker
 * and `navigator.serviceWorker.ready` has resolved.
 * Returns the active Service Worker script URL.
 */
export async function waitForServiceWorkerControlled(
	page: Page,
	options: SwWaitOptions = {},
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
	await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
	return String(await handle.jsonValue());
}

/**
 * Polls the scoped TiddlyPWA CacheStorage (`tiddlypwa:v2:<scope>`) until `appUrl`
 * is cached with a valid response.
 */
export async function waitForAppCached(
	page: Page,
	appUrl?: string,
	options: SwWaitOptions = {},
): Promise<CachedAppEntry> {
	const timeout = options.timeout ?? 20_000;
	const handle = await page.waitForFunction(
		async (targetUrl: string | undefined) => {
			if (typeof caches === 'undefined') return null;
			const canonical = targetUrl
				? new URL(targetUrl, location.href).origin + new URL(targetUrl, location.href).pathname
				: location.origin + location.pathname;
			const scopePath = new URL('.', canonical).pathname;
			const cacheName = `tiddlypwa:v2:${scopePath}`;
			const cache = await caches.open(cacheName);
			const resp = await cache.match(canonical);
			if (!resp) return null;
			const etag = resp.headers.get('etag') || '';
			const etagCore = etag
				.trim()
				.replace(/^W\//i, '')
				.replace(/^"|"$/g, '')
				.replace(/-(?:b|x)$/, '');
			return { cacheName, url: canonical, etag, etagCore };
		},
		appUrl,
		{ timeout },
	);
	return (await handle.jsonValue()) as CachedAppEntry;
}

/**
 * Triggers `registration.update()` and waits for a Service Worker update/activation
 * (or confirms the active worker is settled).
 */
export async function waitForServiceWorkerUpdate(
	page: Page,
	options: SwWaitOptions = {},
): Promise<{ updated: boolean; scriptURL: string }> {
	const timeout = options.timeout ?? 20_000;
	return await page.evaluate(async (timeoutMs: number) => {
		const reg = await navigator.serviceWorker.getRegistration();
		if (!reg) throw new Error('No Service Worker registration found for update');
		const prevWorker = reg.active;
		let updated = false;
		const activated = new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, timeoutMs);
			const done = () => {
				clearTimeout(timer);
				resolve();
			};
			const watchWorker = (w: ServiceWorker | null) => {
				if (!w) return;
				if (w.state === 'activated' && w !== prevWorker) {
					updated = true;
					done();
					return;
				}
				w.addEventListener('statechange', () => {
					if (w.state === 'activated') {
						updated = true;
						done();
					}
				});
			};
			reg.addEventListener('updatefound', () => {
				watchWorker(reg.installing);
			});
			if (reg.waiting) watchWorker(reg.waiting);
			else if (reg.installing) watchWorker(reg.installing);
		});
		await reg.update();
		// If no installing/waiting worker appeared after update() resolved, do not hang for timeoutMs
		if (!reg.installing && !reg.waiting && reg.active === prevWorker) {
			return { updated: false, scriptURL: reg.active?.scriptURL || '' };
		}
		await activated;
		return { updated, scriptURL: reg.active?.scriptURL || '' };
	}, timeout);
}

/**
 * Queries the active Service Worker's `{ op: 'debug-state' }` MessageChannel RPC.
 */
export async function querySwDebugState(
	page: Page,
	timeoutMs = 5_000,
): Promise<SwDebugState | null> {
	return await page.evaluate(async (ms: number) => {
		const ctrl = navigator.serviceWorker?.controller;
		if (!ctrl || typeof MessageChannel === 'undefined') return null;
		return await new Promise<SwDebugState | null>((resolve) => {
			const channel = new MessageChannel();
			const timer = setTimeout(() => resolve(null), ms);
			channel.port1.onmessage = (evt) => {
				clearTimeout(timer);
				resolve(evt.data as SwDebugState);
			};
			try {
				ctrl.postMessage({ op: 'debug-state' }, [channel.port2]);
			} catch {
				clearTimeout(timer);
				resolve(null);
			}
		});
	}, timeoutMs);
}
