import { expect, test as base, type Browser } from '@playwright/test';
import { DiagnosticsCollector } from './diagnostics.ts';
import { onTestServerStarted, startTestServer, type TestServer } from './server.ts';
import {
	createPersistentProfile,
	setActiveDiagnosticsCollector,
	type PersistentProfileHandle,
} from './session.ts';

export interface HarnessFixtures {
	server: TestServer;
	diagnostics: DiagnosticsCollector;
	persistentProfile: PersistentProfileHandle;
}

export const test = base.extend<HarnessFixtures>({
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
export { ensureDefaultAppBuilt, type EnsureBuildOptions } from './build.ts';
export {
	DiagnosticsCollector,
	type ConsoleRecord,
	type HttpErrorRecord,
	type PageErrorRecord,
	type RequestFailedRecord,
	type ServerStderrRecord,
} from './diagnostics.ts';
export {
	inspectAllOriginIndexedDbs,
	inspectIndexedDb,
	verifyTiddlerCommittedInIdb,
	type IndexedDbInspection,
	type IndexedDbStoreSummary,
	type TiddlerIdbCommitment,
} from './idb.ts';
export {
	startTestServer,
	TEST_ADMIN_HASH,
	TEST_ADMIN_PASSWORD,
	TEST_ADMIN_SALT,
	type DeployCustomAppOptions,
	type ProvisionedWiki,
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
	normalizeEtagCore,
	querySwDebugState,
	waitForAppCached,
	waitForServiceWorkerControlled,
	waitForServiceWorkerUpdate,
	type CachedAppEntry,
	type SwDebugState,
	type SwWaitOptions,
} from './sw.ts';
export {
	clickPluginReloadBannerAndWait,
	deleteTiddler,
	getIndexedDbStats,
	getSyncStatus,
	getTiddler,
	importTiddlersViaUi,
	putTiddler,
	reloadAndWait,
	triggerSync,
	unlockExistingWiki,
	unlockFreshWiki,
	unlockPrompt,
	waitForLocalWriteCommitted,
	waitForSyncIdle,
	waitForWikiReady,
	type IndexedDbStats,
	type ReloadAndWaitOptions,
	type SyncIdleOptions,
	type SyncStatusSnapshot,
	type TriggerSyncOptions,
	type UnlockOptions,
	type WaitOptions,
} from './wiki.ts';
