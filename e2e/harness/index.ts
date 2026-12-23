import { type Browser, expect, test as base } from '@playwright/test';
import { DiagnosticsCollector } from './diagnostics.ts';
import { onTestServerStarted, startTestServer, type TestServer } from './server.ts';
import { createPersistentProfile, type PersistentProfileHandle, setActiveDiagnosticsCollector } from './session.ts';

export interface HarnessFixtures {
	server: TestServer;
	diagnostics: DiagnosticsCollector;
	persistentProfile: PersistentProfileHandle;
}

export const test = base.extend<HarnessFixtures>({
	// deno-lint-ignore no-empty-pattern -- Playwright requires an object destructuring pattern as the first fixture parameter
	server: async ({}, use) => {
		const server = await startTestServer();
		try {
			await use(server);
		} finally {
			await server.stop();
		}
	},
	diagnostics: [
		async ({ browser, context, page, server }, use, testInfo) => {
			const collector = new DiagnosticsCollector();
			collector.attachContext(context);
			collector.attachPage(page);
			collector.attachServer(server);

			const unsubscribeServers = onTestServerStarted((srv) => {
				collector.attachServer(srv);
			});
			setActiveDiagnosticsCollector(collector);

			// Hook browser.newContext and browser.newPage for the test lifetime so every
			// spec-created BrowserContext / Page is monitored even when bypassing openWikiSession().
			const browserRecord = browser as unknown as Record<string, unknown>;
			const hadOwnNewContext = Object.prototype.hasOwnProperty.call(browser, 'newContext');
			const hadOwnNewPage = Object.prototype.hasOwnProperty.call(browser, 'newPage');
			const savedNewContext = browser.newContext;
			const savedNewPage = browser.newPage;

			const origNewContext = savedNewContext.bind(browser);
			const origNewPage = savedNewPage.bind(browser);

			const patchedNewContext: Browser['newContext'] = async (...args) => {
				const createdContext = await origNewContext(...args);
				collector.attachContext(createdContext);
				return createdContext;
			};
			const patchedNewPage: Browser['newPage'] = async (...args) => {
				const createdPage = await origNewPage(...args);
				collector.attachContext(createdPage.context());
				collector.attachPage(createdPage);
				return createdPage;
			};

			browser.newContext = patchedNewContext;
			browser.newPage = patchedNewPage;

			try {
				await use(collector);
			} finally {
				if (hadOwnNewContext) {
					browser.newContext = savedNewContext;
				} else {
					delete browserRecord.newContext;
				}
				if (hadOwnNewPage) {
					browser.newPage = savedNewPage;
				} else {
					delete browserRecord.newPage;
				}
				unsubscribeServers();
				setActiveDiagnosticsCollector(null);
				await collector.finalize(testInfo, server);
			}
		},
		{ auto: true },
	],
	persistentProfile: async ({ playwright, browserName, diagnostics }, use) => {
		const browserType = playwright[browserName];
		const profile = await createPersistentProfile(browserType, diagnostics);
		try {
			await use(profile);
		} finally {
			await profile.dispose();
		}
	},
});

export { expect };
export { type EnsureBuildOptions, ensureDefaultAppBuilt } from './build.ts';
export {
	type ConsoleRecord,
	DiagnosticsCollector,
	type HttpErrorRecord,
	type PageErrorRecord,
	type RequestFailedRecord,
	type ServerStderrRecord,
} from './diagnostics.ts';
export {
	type IndexedDbInspection,
	type IndexedDbStoreSummary,
	inspectAllOriginIndexedDbs,
	inspectIndexedDb,
	type TiddlerIdbCommitment,
	verifyTiddlerCommittedInIdb,
} from './idb.ts';
export {
	type DeployCustomAppOptions,
	type ProvisionedWiki,
	startTestServer,
	TEST_ADMIN_HASH,
	TEST_ADMIN_PASSWORD,
	TEST_ADMIN_SALT,
	type TestServer,
	type TestServerOptions,
	type WikiListEntry,
} from './server.ts';
export {
	createPersistentProfile,
	openWikiSession,
	type OpenWikiSessionOptions,
	type PersistentProfileHandle,
	type WikiSession,
} from './session.ts';
export {
	type CachedAppEntry,
	normalizeEtagCore,
	querySwDebugState,
	type SwDebugState,
	type SwWaitOptions,
	waitForAppCached,
	waitForServiceWorkerControlled,
	waitForServiceWorkerUpdate,
} from './sw.ts';
export {
	clickPluginReloadBannerAndWait,
	deleteTiddler,
	getIndexedDbStats,
	getSyncStatus,
	getTiddler,
	importTiddlersViaUi,
	type IndexedDbStats,
	putTiddler,
	reloadAndWait,
	type ReloadAndWaitOptions,
	type SyncIdleOptions,
	type SyncStatusSnapshot,
	triggerSync,
	type TriggerSyncOptions,
	unlockExistingWiki,
	unlockFreshWiki,
	type UnlockOptions,
	unlockPrompt,
	waitForLocalWriteCommitted,
	waitForSyncIdle,
	waitForWikiReady,
	type WaitOptions,
} from './wiki.ts';
