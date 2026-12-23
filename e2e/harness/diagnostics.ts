import type { BrowserContext, Page, TestInfo } from '@playwright/test';
import { inspectAllOriginIndexedDbs } from './idb.ts';
import type { TestServer } from './server.ts';

export interface ConsoleRecord {
	timestamp: string;
	pageUrl: string;
	type: string;
	text: string;
}

export interface PageErrorRecord {
	timestamp: string;
	pageUrl: string;
	message: string;
	stack?: string;
}

const SW_INIT_SCRIPT = () => {
	const w = window as unknown as Record<string, unknown>;
	if (w.__e2eSwLogInstalled) return;
	w.__e2eSwLogInstalled = true;
	const log: Array<{ ts: number; event: string; detail?: string }> = [];
	w.__e2eSwLog = log;
	const push = (event: string, detail?: string) => {
		log.push({ ts: Date.now(), event, detail });
		if (log.length > 200) log.shift();
	};
	if ('serviceWorker' in navigator) {
		navigator.serviceWorker.addEventListener('controllerchange', () => {
			push('controllerchange', navigator.serviceWorker.controller?.scriptURL || 'none');
		});
		navigator.serviceWorker.addEventListener('message', (evt) => {
			try {
				push('message', JSON.stringify(evt.data).slice(0, 300));
			} catch {
				push('message', '[unserializable]');
			}
		});
		navigator.serviceWorker.getRegistrations().then((regs) => {
			for (const reg of regs) {
				const watch = (label: string, sw: ServiceWorker | null) => {
					if (!sw) return;
					push(`reg:${label}:${sw.state}`, sw.scriptURL);
					sw.addEventListener('statechange', () => {
						push(`statechange:${sw.state}`, sw.scriptURL);
					});
				};
				watch('installing', reg.installing);
				watch('waiting', reg.waiting);
				watch('active', reg.active);
				reg.addEventListener('updatefound', () => watch('updatefound', reg.installing));
			}
		}).catch(() => {});
	}
};

export class DiagnosticsCollector {
	private readonly contexts = new Set<BrowserContext>();
	private readonly pages = new Set<Page>();
	private readonly consoleRecords: ConsoleRecord[] = [];
	private readonly pageErrors: PageErrorRecord[] = [];
	private readonly allowedErrorPatterns: Array<RegExp | string> = [];

	/**
	 * Permits expected uncaught `pageerror` messages (e.g. crash-watchdog tests).
	 */
	allowPageError(pattern: RegExp | string): void {
		this.allowedErrorPatterns.push(pattern);
	}

	attachContext(context: BrowserContext): void {
		if (this.contexts.has(context)) return;
		this.contexts.add(context);
		void context.addInitScript(SW_INIT_SCRIPT).catch(() => {});
		for (const page of context.pages()) {
			this.attachPage(page);
		}
		context.on('page', (page) => this.attachPage(page));
		context.on('close', () => {
			this.contexts.delete(context);
		});
	}

	attachPage(page: Page): void {
		if (this.pages.has(page)) return;
		this.pages.add(page);
		page.on('console', (msg) => {
			this.consoleRecords.push({
				timestamp: new Date().toISOString(),
				pageUrl: page.url(),
				type: msg.type(),
				text: msg.text(),
			});
			if (this.consoleRecords.length > 500) this.consoleRecords.shift();
		});
		page.on('pageerror', (err) => {
			this.pageErrors.push({
				timestamp: new Date().toISOString(),
				pageUrl: page.url(),
				message: err.message || String(err),
				stack: err.stack,
			});
		});
		page.on('close', () => {
			this.pages.delete(page);
		});
	}

	getUnexpectedPageErrors(): PageErrorRecord[] {
		return this.pageErrors.filter((rec) => {
			return !this.allowedErrorPatterns.some((pat) =>
				typeof pat === 'string' ? rec.message.includes(pat) : pat.test(rec.message)
			);
		});
	}

	/**
	 * Attaches diagnostic dumps on failure and throws if unexpected `pageerror`s occurred.
	 */
	async finalize(testInfo: TestInfo, server?: TestServer): Promise<void> {
		const unexpectedErrors = this.getUnexpectedPageErrors();
		const testFailed = testInfo.status !== testInfo.expectedStatus;
		const shouldAttach = testFailed || unexpectedErrors.length > 0;

		if (shouldAttach) {
			await this.attachAll(testInfo, server);
		}

		if (!testFailed && unexpectedErrors.length > 0) {
			const summary = unexpectedErrors.map((e) => `[${e.pageUrl}] ${e.message}`).join('\n');
			throw new Error(`Unexpected uncaught pageerror(s) during test:\n${summary}`);
		}
	}

	private async attachAll(testInfo: TestInfo, server?: TestServer): Promise<void> {
		await testInfo.attach('console-and-page-errors.json', {
			contentType: 'application/json',
			body: Buffer.from(
				JSON.stringify(
					{
						pageErrors: this.pageErrors,
						unexpectedPageErrors: this.getUnexpectedPageErrors(),
						console: this.consoleRecords,
					},
					null,
					2,
				),
			),
		});

		if (server) {
			await testInfo.attach('server-logs.txt', {
				contentType: 'text/plain',
				body: Buffer.from(server.getLogs() || '(no server logs)'),
			});
		}

		const livePages = Array.from(this.pages).filter((p) => !p.isClosed() && p.url().startsWith('http'));
		if (livePages.length === 0) return;

		const swSnapshots: unknown[] = [];
		const idbSnapshots: unknown[] = [];
		const wikiSnapshots: unknown[] = [];

		for (const page of livePages) {
			const url = page.url();
			try {
				const swInfo = await page.evaluate(async () => {
					const regs = 'serviceWorker' in navigator
						? await navigator.serviceWorker.getRegistrations().catch(() => [])
						: [];
					const cacheEntries: Record<string, Array<{ url: string; etag: string | null }>> = {};
					if (typeof caches !== 'undefined') {
						for (const name of await caches.keys().catch(() => [])) {
							const cache = await caches.open(name);
							const keys = await cache.keys();
							cacheEntries[name] = [];
							for (const req of keys) {
								const resp = await cache.match(req);
								cacheEntries[name].push({ url: req.url, etag: resp?.headers?.get('etag') || null });
							}
						}
					}
					return {
						controller: navigator.serviceWorker?.controller
							? {
								scriptURL: navigator.serviceWorker.controller.scriptURL,
								state: navigator.serviceWorker.controller.state,
							}
							: null,
						registrations: regs.map((r) => ({
							scope: r.scope,
							installing: r.installing?.state || null,
							waiting: r.waiting?.state || null,
							active: r.active?.state || null,
						})),
						swLog: (window as any).__e2eSwLog || [],
						caches: cacheEntries,
					};
				});
				swSnapshots.push({ url, ...swInfo });
			} catch (e) {
				swSnapshots.push({ url, error: String(e) });
			}

			try {
				const dbs = await inspectAllOriginIndexedDbs(page);
				idbSnapshots.push({ url, dbs });
			} catch (e) {
				idbSnapshots.push({ url, error: String(e) });
			}

			try {
				const wikiInfo = await page.evaluate(() => {
					const tw = (window as any).$tw;
					const adaptor = tw?.syncadaptor;
					const statusTiddlers: Record<string, string> = {};
					if (tw?.wiki) {
						const titles = tw.wiki.filterTiddlers(
							'[prefix[$:/status/TiddlyPWA]] [[$:/status/RequireReloadDueToPluginChange]]',
						);
						for (const t of titles) {
							statusTiddlers[t] = tw.wiki.getTiddlerText(t, '');
						}
					}
					let bootState: string | null = null;
					try {
						const scopePath = new URL('.', location.href).pathname;
						bootState = localStorage.getItem(`tiddlypwa:bootState:${scopePath}`);
					} catch {
						// ignore
					}
					return {
						diagnostics: typeof adaptor?.getDiagnostics === 'function' ? adaptor.getDiagnostics() : null,
						statusTiddlers,
						bootState,
						prebootLoadedTitles: (window as any).__TIDDLYPWA_PREBOOT_LOADED_TITLES__ || null,
						prebootRemovedBase: (window as any).__TIDDLYPWA_PREBOOT_REMOVED_BASE__ || null,
						safeMode: Boolean((window as any).__TIDDLYPWA_SAFE_MODE__),
					};
				});
				wikiSnapshots.push({ url, ...wikiInfo });
			} catch (e) {
				wikiSnapshots.push({ url, error: String(e) });
			}
		}

		await testInfo.attach('sw-lifecycle-and-caches.json', {
			contentType: 'application/json',
			body: Buffer.from(JSON.stringify(swSnapshots, null, 2)),
		});
		await testInfo.attach('indexeddb-dump.json', {
			contentType: 'application/json',
			body: Buffer.from(JSON.stringify(idbSnapshots, null, 2)),
		});
		await testInfo.attach('wiki-and-preboot-diagnostics.json', {
			contentType: 'application/json',
			body: Buffer.from(JSON.stringify(wikiSnapshots, null, 2)),
		});
	}
}
