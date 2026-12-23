import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Browser, BrowserContext, BrowserType, Page } from '@playwright/test';
import type { DiagnosticsCollector } from './diagnostics.ts';

export interface WikiSession {
	context: BrowserContext;
	page: Page;
	close(): Promise<void>;
}

export interface OpenWikiSessionOptions {
	diagnostics?: DiagnosticsCollector;
	viewport?: { width: number; height: number };
	offline?: boolean;
}

let activeDiagnosticsCollector: DiagnosticsCollector | null = null;

/**
 * Sets the active test's `DiagnosticsCollector` so `openWikiSession` and
 * `createPersistentProfile` attach contexts even when callers omit `diagnostics`.
 */
export function setActiveDiagnosticsCollector(collector: DiagnosticsCollector | null): void {
	activeDiagnosticsCollector = collector;
}

/**
 * Opens an isolated BrowserContext + Page with `serviceWorkers: 'allow'`
 * and automatic failure diagnostics attachment.
 */
export async function openWikiSession(
	browser: Browser,
	options: OpenWikiSessionOptions = {},
): Promise<WikiSession> {
	const collector = options.diagnostics ?? activeDiagnosticsCollector ?? undefined;
	const context = await browser.newContext({
		serviceWorkers: 'allow',
		viewport: options.viewport ?? { width: 1280, height: 800 },
		offline: options.offline ?? false,
	});
	collector?.attachContext(context);
	const page = await context.newPage();
	collector?.attachPage(page);
	let closed = false;
	return {
		context,
		page,
		async close() {
			if (closed) return;
			closed = true;
			await context.close();
		},
	};
}

export interface PersistentProfileHandle {
	readonly userDataDir: string;
	context: BrowserContext | null;
	page: Page | null;
	launch(options?: { offline?: boolean }): Promise<{ context: BrowserContext; page: Page }>;
	close(): Promise<void>;
	relaunch(options?: { offline?: boolean }): Promise<{ context: BrowserContext; page: Page }>;
	dispose(): Promise<void>;
}

/**
 * Creates a disk-backed persistent browser profile (`launchPersistentContext`)
 * for testing full browser-context close/relaunch durability across Chromium, Firefox, and WebKit.
 */
export async function createPersistentProfile(
	browserType: BrowserType,
	diagnostics?: DiagnosticsCollector,
): Promise<PersistentProfileHandle> {
	const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'tiddlypwa-pw-profile-'));
	let currentContext: BrowserContext | null = null;
	let currentPage: Page | null = null;

	const launch = async (options: { offline?: boolean } = {}) => {
		if (currentContext) {
			await currentContext.close();
			currentContext = null;
			currentPage = null;
		}
		const collector = diagnostics ?? activeDiagnosticsCollector ?? undefined;
		const context = await browserType.launchPersistentContext(userDataDir, {
			headless: true,
			serviceWorkers: 'allow',
			viewport: { width: 1280, height: 800 },
			offline: options.offline ?? false,
		});
		collector?.attachContext(context);
		const page = context.pages()[0] ?? (await context.newPage());
		collector?.attachPage(page);
		currentContext = context;
		currentPage = page;
		return { context, page };
	};

	const close = async () => {
		if (currentContext) {
			await currentContext.close();
			currentContext = null;
			currentPage = null;
		}
	};

	const relaunch = async (options: { offline?: boolean } = {}) => {
		await close();
		return await launch(options);
	};

	const dispose = async () => {
		await close();
		await rm(userDataDir, { recursive: true, force: true });
	};

	return {
		userDataDir,
		get context() {
			return currentContext;
		},
		get page() {
			return currentPage;
		},
		launch,
		close,
		relaunch,
		dispose,
	};
}
