import type { BrowserContext, Page, Request, Response, TestInfo, Worker } from '@playwright/test';
import { inspectAllOriginIndexedDbs } from './idb.ts';
import type { TestServer } from './server.ts';

export interface ConsoleRecord {
	timestamp: string;
	pageUrl: string;
	type: string;
	text: string;
	source?: 'page' | 'serviceworker';
}

export interface PageErrorRecord {
	timestamp: string;
	pageUrl: string;
	message: string;
	stack?: string;
	source?: 'pageerror' | 'weberror';
}

export interface RequestFailedRecord {
	timestamp: string;
	pageUrl: string;
	url: string;
	method: string;
	resourceType: string;
	failureText: string;
	source?: 'page' | 'serviceworker';
	ignoredReason?: string;
}

export interface HttpErrorRecord {
	timestamp: string;
	pageUrl: string;
	url: string;
	method: string;
	status: number;
	statusText: string;
	source?: 'page' | 'serviceworker';
}

export interface ServerStderrRecord {
	line: string;
	matchedRule: string;
}

const SERVER_STDERR_ERROR_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
	{ name: 'uncaught-exception', pattern: /(?:^|\s)(?:error:\s*)?Uncaught\b/ },
	{ name: 'unhandled-request-error', pattern: /Unhandled request error/i },
	{ name: 'unhandled-rejection', pattern: /UnhandledPromiseRejection|unhandled rejection/i },
	{ name: 'js-error', pattern: /\b(?:Type|Reference|Range|Syntax|URI|Eval|Aggregate|Assertion|Sqlite)?Error:/ },
	{ name: 'deno-request-signal-deprecation', pattern: /Deno\.serve:\s*request\.signal/i },
	{ name: 'deprecation-warning', pattern: /DeprecationWarning|\bdeprecated\b/i },
	{ name: 'panic', pattern: /panicked at|\bpanic\b|Fatal error/i },
	{ name: 'scheduler-error', pattern: /Scheduler loop error:/i },
	{ name: 'default-app-load-error', pattern: /Failed to load default app file:/i },
	{
		name: 'push-dispatch-error',
		pattern: /Error dispatching scheduled push notification:|Failed to broadcast push notification/i,
	},
];

const SSE_ABORT_FAILURE_PATTERN =
	/(?:net::ERR_ABORTED|NS_BINDING_ABORTED|NS_ERROR_ABORT|^cancelled$|Load request cancelled|^Aborted$|Connection terminated unexpectedly)/i;

const WEBKIT_SSE_TEARDOWN_CONSOLE_PATTERN = /^Failed to load resource:\s*Connection terminated unexpectedly$/i;

const UNDEFINED_PATH_PATTERN = /(?:^|\/)undefined(?:[/?#]|$)/;

function matchesAny(text: string, patterns: Array<RegExp | string>): boolean {
	return patterns.some((pat) => (typeof pat === 'string' ? text.includes(pat) : pat.test(text)));
}

function isSseEndpointUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		return parsed.pathname.endsWith('/api/events');
	} catch {
		return /\/api\/events(?:[?#]|$)/.test(rawUrl);
	}
}

function isUndefinedPathUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		return UNDEFINED_PATH_PATTERN.test(parsed.pathname);
	} catch {
		return UNDEFINED_PATH_PATTERN.test(rawUrl);
	}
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
	try {
		if ('serviceWorker' in navigator && navigator.serviceWorker) {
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
	} catch {
		// Sandboxed iframes (e.g. ZK share viewer) throw SecurityError when accessing navigator.serviceWorker.
	}
};

/**
 * Zero-tolerance runtime diagnostics collector for Playwright E2E tests.
 *
 * Records and fails `finalize()` on ANY unexpected:
 * 1. Uncaught `pageerror`s and unattributed context `weberror`s (`allowPageError`).
 * 2. Browser `console.error` messages from pages and Chromium Service Workers (`allowConsoleError`).
 * 3. Failed network requests from `requestfailed` (`allowRequestFailed`).
 *    Policy on aborts: ONLY SSE (`/api/events`) teardown aborts (`ERR_ABORTED`,
 *    `NS_BINDING_ABORTED`, `NS_ERROR_ABORT`, `cancelled`) are ignored automatically
 *    because page reloads, tab closes, and SSE leader handoffs intentionally abort the
 *    long-lived `/api/events` stream. All non-SSE `requestfailed` events and all
 *    non-abort SSE failures (e.g. offline/connection refused) fail `finalize()` unless
 *    explicitly allowed via `allowRequestFailed()`.
 * 4. Server HTTP `>= 500` responses and `404` responses to `/undefined` paths (`allowHttpError`).
 * 5. Service Worker errors via context `weberror`, `serviceworker` console events, and
 *    SW-originated `requestfailed`/`response` events (Chromium).
 * 6. Server `[stderr]` errors, panics, unhandled rejections, and deprecation warnings
 *    via `server.getLogs()` (`allowServerStderr`).
 */
export class DiagnosticsCollector {
	private readonly contexts = new Set<BrowserContext>();
	private readonly pages = new Set<Page>();
	private readonly serviceWorkers = new Set<Worker>();
	private readonly servers = new Set<TestServer>();
	private readonly consoleRecords: ConsoleRecord[] = [];
	private readonly consoleErrors: ConsoleRecord[] = [];
	private readonly pageErrors: PageErrorRecord[] = [];
	private readonly requestFailed: RequestFailedRecord[] = [];
	private readonly httpErrors: HttpErrorRecord[] = [];

	private readonly allowedPageErrorPatterns: Array<RegExp | string> = [];
	private readonly allowedConsoleErrorPatterns: Array<RegExp | string> = [];
	private readonly allowedRequestFailedPatterns: Array<RegExp | string> = [];
	private readonly allowedHttpErrorPatterns: Array<RegExp | string> = [];
	private readonly allowedServerStderrPatterns: Array<RegExp | string> = [];

	/**
	 * Permits expected uncaught `pageerror` / `weberror` messages (e.g. crash-watchdog tests).
	 */
	allowPageError(pattern: RegExp | string): void {
		this.allowedPageErrorPatterns.push(pattern);
	}

	/**
	 * Permits expected browser `console.error` messages (page or Service Worker).
	 */
	allowConsoleError(pattern: RegExp | string): void {
		this.allowedConsoleErrorPatterns.push(pattern);
	}

	/**
	 * Permits expected `requestfailed` events (matched against URL, failureText, or
	 * `"<METHOD> <URL> (<failureText>)"`).
	 */
	allowRequestFailed(pattern: RegExp | string): void {
		this.allowedRequestFailedPatterns.push(pattern);
	}

	/**
	 * Permits expected HTTP error responses (`>= 500` or `404 /undefined`, matched against
	 * URL, status code, or `"<STATUS> <METHOD> <URL>"`).
	 */
	allowHttpError(pattern: RegExp | string): void {
		this.allowedHttpErrorPatterns.push(pattern);
	}

	/**
	 * Permits expected server `[stderr]` error/warning lines.
	 */
	allowServerStderr(pattern: RegExp | string): void {
		this.allowedServerStderrPatterns.push(pattern);
	}

	/**
	 * Registers a `TestServer` so its logs are scanned in `finalize()` and attached on failure.
	 */
	attachServer(server: TestServer): void {
		this.servers.add(server);
	}

	attachContext(context: BrowserContext): void {
		if (this.contexts.has(context)) return;
		this.contexts.add(context);
		void context.addInitScript(SW_INIT_SCRIPT).catch(() => {});
		for (const page of context.pages()) {
			this.attachPage(page);
		}
		context.on('page', (page) => this.attachPage(page));

		// Capture unhandled errors not already observed via an attached page's `pageerror` event
		// (e.g. detached frames or worker-adjacent errors where `webError.page()` is null).
		context.on('weberror', (webError) => {
			const errPage = webError.page();
			if (errPage && this.pages.has(errPage)) return;
			const err = webError.error();
			const loc = typeof webError.location === 'function' ? webError.location() : undefined;
			this.pageErrors.push({
				timestamp: new Date().toISOString(),
				pageUrl: errPage ? errPage.url() : (loc?.url || '(context-weberror)'),
				message: err?.message || String(err),
				stack: err?.stack,
				source: 'weberror',
			});
		});

		// Monitor Chromium Service Worker console events (gracefully no-ops on Firefox/WebKit).
		try {
			if (typeof context.serviceWorkers === 'function') {
				for (const sw of context.serviceWorkers()) {
					this.attachServiceWorker(sw);
				}
			}
			context.on('serviceworker', (sw) => this.attachServiceWorker(sw));
		} catch {
			// Non-Chromium engines do not expose ServiceWorker objects.
		}

		// Monitor SW-originated network failures / HTTP errors (non-SW requests are handled in attachPage).
		context.on('requestfailed', (request) => {
			const sw = typeof request.serviceWorker === 'function' ? request.serviceWorker() : null;
			if (!sw) return;
			this.recordRequestFailed(sw.url() || '(serviceworker)', request, 'serviceworker');
		});
		context.on('response', (response) => {
			const req = response.request();
			const sw = typeof req.serviceWorker === 'function' ? req.serviceWorker() : null;
			if (!sw) return;
			this.recordResponse(sw.url() || '(serviceworker)', response, 'serviceworker');
		});

		context.on('close', () => {
			this.contexts.delete(context);
		});
	}

	private attachServiceWorker(worker: Worker): void {
		if (this.serviceWorkers.has(worker)) return;
		this.serviceWorkers.add(worker);
		worker.on('console', (msg) => {
			const rec: ConsoleRecord = {
				timestamp: new Date().toISOString(),
				pageUrl: worker.url() || '(serviceworker)',
				type: msg.type(),
				text: msg.text(),
				source: 'serviceworker',
			};
			this.consoleRecords.push(rec);
			if (this.consoleRecords.length > 500) this.consoleRecords.shift();
			if (rec.type === 'error') {
				this.consoleErrors.push(rec);
			}
		});
		worker.on('close', () => {
			this.serviceWorkers.delete(worker);
		});
	}

	attachPage(page: Page): void {
		if (this.pages.has(page)) return;
		this.pages.add(page);
		page.on('console', (msg) => {
			const rec: ConsoleRecord = {
				timestamp: new Date().toISOString(),
				pageUrl: page.url(),
				type: msg.type(),
				text: msg.text(),
				source: 'page',
			};
			this.consoleRecords.push(rec);
			if (this.consoleRecords.length > 500) this.consoleRecords.shift();
			if (rec.type === 'error') {
				this.consoleErrors.push(rec);
			}
		});
		page.on('pageerror', (err) => {
			this.pageErrors.push({
				timestamp: new Date().toISOString(),
				pageUrl: page.url(),
				message: err.message || String(err),
				stack: err.stack,
				source: 'pageerror',
			});
		});
		page.on('requestfailed', (request) => {
			this.recordRequestFailed(page.url(), request, 'page');
		});
		page.on('response', (response) => {
			this.recordResponse(page.url(), response, 'page');
		});
		page.on('close', () => {
			this.pages.delete(page);
		});
	}

	private recordRequestFailed(
		pageUrl: string,
		request: Request,
		source: 'page' | 'serviceworker',
	): void {
		const url = request.url();
		const failureText = request.failure()?.errorText || 'unknown failure';
		const ignoredReason = isSseEndpointUrl(url) && SSE_ABORT_FAILURE_PATTERN.test(failureText)
			? 'sse-teardown-abort'
			: undefined;
		this.requestFailed.push({
			timestamp: new Date().toISOString(),
			pageUrl,
			url,
			method: request.method(),
			resourceType: request.resourceType(),
			failureText,
			source,
			...(ignoredReason ? { ignoredReason } : {}),
		});
	}

	private recordResponse(
		pageUrl: string,
		response: Response,
		source: 'page' | 'serviceworker',
	): void {
		const status = response.status();
		const url = response.url();
		const isServerError = status >= 500;
		const isUndefined404 = status === 404 && isUndefinedPathUrl(url);
		if (!isServerError && !isUndefined404) return;
		this.httpErrors.push({
			timestamp: new Date().toISOString(),
			pageUrl,
			url,
			method: response.request().method(),
			status,
			statusText: response.statusText(),
			source,
		});
	}

	getUnexpectedPageErrors(): PageErrorRecord[] {
		return this.pageErrors.filter(
			(rec) => !matchesAny(rec.message, this.allowedPageErrorPatterns),
		);
	}

	getUnexpectedConsoleErrors(): ConsoleRecord[] {
		const hasIgnoredWebKitSseTeardown = this.requestFailed.some(
			(req) =>
				req.ignoredReason === 'sse-teardown-abort' &&
				/Connection terminated unexpectedly/i.test(req.failureText),
		);
		const hasUnignoredConnectionTerminated = this.requestFailed.some(
			(req) => !req.ignoredReason && /Connection terminated unexpectedly/i.test(req.failureText),
		);
		return this.consoleErrors.filter((rec) => {
			if (matchesAny(rec.text, this.allowedConsoleErrorPatterns)) return false;
			if (
				WEBKIT_SSE_TEARDOWN_CONSOLE_PATTERN.test(rec.text) &&
				hasIgnoredWebKitSseTeardown &&
				!hasUnignoredConnectionTerminated
			) {
				return false;
			}
			return true;
		});
	}

	getUnexpectedRequestFailed(): RequestFailedRecord[] {
		return this.requestFailed.filter((rec) => {
			if (rec.ignoredReason) return false;
			const combined = `${rec.method} ${rec.url} (${rec.failureText})`;
			return !(
				matchesAny(rec.url, this.allowedRequestFailedPatterns) ||
				matchesAny(rec.failureText, this.allowedRequestFailedPatterns) ||
				matchesAny(combined, this.allowedRequestFailedPatterns)
			);
		});
	}

	getUnexpectedHttpErrors(): HttpErrorRecord[] {
		return this.httpErrors.filter((rec) => {
			const combined = `${rec.status} ${rec.method} ${rec.url}`;
			return !(
				matchesAny(rec.url, this.allowedHttpErrorPatterns) ||
				matchesAny(String(rec.status), this.allowedHttpErrorPatterns) ||
				matchesAny(combined, this.allowedHttpErrorPatterns)
			);
		});
	}

	private collectAllServers(server?: TestServer): TestServer[] {
		const all = new Set<TestServer>(this.servers);
		if (server) all.add(server);
		return Array.from(all);
	}

	getServerStderrErrors(server?: TestServer): ServerStderrRecord[] {
		const results: ServerStderrRecord[] = [];
		for (const srv of this.collectAllServers(server)) {
			const logs = srv.getLogs();
			if (!logs) continue;
			for (const line of logs.split(/\r?\n/)) {
				if (!line.startsWith('[stderr] ')) continue;
				const content = line.slice('[stderr] '.length);
				for (const rule of SERVER_STDERR_ERROR_RULES) {
					if (rule.pattern.test(content)) {
						results.push({ line, matchedRule: rule.name });
						break;
					}
				}
			}
		}
		return results;
	}

	getUnexpectedServerStderrErrors(server?: TestServer): ServerStderrRecord[] {
		return this.getServerStderrErrors(server).filter((rec) => {
			const content = rec.line.startsWith('[stderr] ') ? rec.line.slice('[stderr] '.length) : rec.line;
			return !(
				matchesAny(rec.line, this.allowedServerStderrPatterns) ||
				matchesAny(content, this.allowedServerStderrPatterns)
			);
		});
	}

	/**
	 * Attaches full structured diagnostic dumps on failure and throws if ANY unexpected
	 * pageerror, console.error, failed request, HTTP >= 500 (or 404 /undefined), or
	 * server stderr error occurred during the test.
	 */
	async finalize(testInfo: TestInfo, server?: TestServer): Promise<void> {
		const unexpectedPageErrors = this.getUnexpectedPageErrors();
		const unexpectedConsoleErrors = this.getUnexpectedConsoleErrors();
		const unexpectedRequestFailed = this.getUnexpectedRequestFailed();
		const unexpectedHttpErrors = this.getUnexpectedHttpErrors();
		const unexpectedServerStderr = this.getUnexpectedServerStderrErrors(server);

		const hasUnexpected = unexpectedPageErrors.length > 0 ||
			unexpectedConsoleErrors.length > 0 ||
			unexpectedRequestFailed.length > 0 ||
			unexpectedHttpErrors.length > 0 ||
			unexpectedServerStderr.length > 0;

		const testFailed = testInfo.status !== testInfo.expectedStatus;
		const shouldAttach = testFailed || hasUnexpected;

		if (shouldAttach) {
			await this.attachAll(testInfo, server);
		}

		if (!testFailed && hasUnexpected) {
			const sections: string[] = [];
			if (unexpectedPageErrors.length > 0) {
				sections.push(
					`[pageerror] (${unexpectedPageErrors.length})\n` +
						unexpectedPageErrors
							.map((e) => `  - [${e.source ?? 'pageerror'}] [${e.pageUrl}] ${e.message}`)
							.join('\n'),
				);
			}
			if (unexpectedConsoleErrors.length > 0) {
				sections.push(
					`[console.error] (${unexpectedConsoleErrors.length})\n` +
						unexpectedConsoleErrors
							.map((e) => `  - [${e.source ?? 'page'}] [${e.pageUrl}] ${e.text}`)
							.join('\n'),
				);
			}
			if (unexpectedRequestFailed.length > 0) {
				sections.push(
					`[requestfailed] (${unexpectedRequestFailed.length})\n` +
						unexpectedRequestFailed
							.map((e) => `  - [${e.method} ${e.url}] ${e.failureText} (${e.source ?? 'page'}: ${e.pageUrl})`)
							.join('\n'),
				);
			}
			if (unexpectedHttpErrors.length > 0) {
				sections.push(
					`[http-error] (${unexpectedHttpErrors.length})\n` +
						unexpectedHttpErrors
							.map((e) =>
								`  - [${e.status} ${e.method} ${e.url}] ${e.statusText} (${e.source ?? 'page'}: ${e.pageUrl})`
							)
							.join('\n'),
				);
			}
			if (unexpectedServerStderr.length > 0) {
				sections.push(
					`[server-stderr] (${unexpectedServerStderr.length})\n` +
						unexpectedServerStderr
							.map((e) => `  - [${e.matchedRule}] ${e.line}`)
							.join('\n'),
				);
			}
			throw new Error(`Unexpected runtime diagnostic error(s) during test:\n${sections.join('\n')}`);
		}
	}

	private async attachAll(testInfo: TestInfo, server?: TestServer): Promise<void> {
		const serverStderrErrors = this.getServerStderrErrors(server);
		const unexpectedServerStderrErrors = this.getUnexpectedServerStderrErrors(server);

		await testInfo.attach('diagnostics.json', {
			contentType: 'application/json',
			body: Buffer.from(
				JSON.stringify(
					{
						pageErrors: this.pageErrors,
						unexpectedPageErrors: this.getUnexpectedPageErrors(),
						consoleErrors: this.consoleErrors,
						unexpectedConsoleErrors: this.getUnexpectedConsoleErrors(),
						console: this.consoleRecords,
						requestFailed: this.requestFailed,
						unexpectedRequestFailed: this.getUnexpectedRequestFailed(),
						httpErrors: this.httpErrors,
						unexpectedHttpErrors: this.getUnexpectedHttpErrors(),
						serverStderrErrors,
						unexpectedServerStderrErrors,
					},
					null,
					2,
				),
			),
		});

		const allServers = this.collectAllServers(server);
		if (allServers.length > 0) {
			const combinedLogs = allServers
				.map((srv, idx) => {
					const header = allServers.length > 1 ? `=== Server #${idx + 1} (${srv.baseUrl}) ===\n` : '';
					return `${header}${srv.getLogs() || '(no server logs)'}`;
				})
				.join('\n\n');
			await testInfo.attach('server-logs.txt', {
				contentType: 'text/plain',
				body: Buffer.from(combinedLogs),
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
						swLog: globalThis.__e2eSwLog || [],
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
					const tw = globalThis.$tw;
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
						prebootLoadedTitles: globalThis.__TIDDLYPWA_PREBOOT_LOADED_TITLES__ || null,
						prebootRemovedBase: globalThis.__TIDDLYPWA_PREBOOT_REMOVED_BASE__ || null,
						safeMode: Boolean(globalThis.__TIDDLYPWA_SAFE_MODE__),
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
