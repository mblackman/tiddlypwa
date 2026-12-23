import { expect, test as base } from '@playwright/test';
import { DiagnosticsCollector } from './diagnostics.ts';
import { startTestServer, type TestServer } from './server.ts';
import { createPersistentProfile, type PersistentProfileHandle } from './session.ts';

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
		async ({ context, page, server }, use, testInfo) => {
			const collector = new DiagnosticsCollector();
			collector.attachContext(context);
			collector.attachPage(page);
			try {
				await use(collector);
			} finally {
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
export { DiagnosticsCollector, type ConsoleRecord, type PageErrorRecord } from './diagnostics.ts';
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
