import { expect, test as base } from '@playwright/test';
import { startTestServer, type TestServer } from './server.ts';

export interface HarnessFixtures {
	server: TestServer;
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
});

export { expect };
export { ensureDefaultAppBuilt, type EnsureBuildOptions } from './build.ts';
export {
	startTestServer,
	TEST_ADMIN_HASH,
	TEST_ADMIN_PASSWORD,
	TEST_ADMIN_SALT,
	type ProvisionedWiki,
	type TestServer,
	type TestServerOptions,
} from './server.ts';
export {
	deleteTiddler,
	getIndexedDbStats,
	getSyncStatus,
	getTiddler,
	putTiddler,
	triggerSync,
	unlockExistingWiki,
	unlockFreshWiki,
	unlockPrompt,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
	waitForWikiReady,
	type IndexedDbStats,
	type SyncIdleOptions,
	type SyncStatusSnapshot,
	type TriggerSyncOptions,
	type UnlockOptions,
	type WaitOptions,
} from './wiki.ts';
