import { defineConfig, devices } from '@playwright/test';

const isCI = Boolean(process.env.CI);

const CORE_CROSS_BROWSER_SPEC_NAMES = [
	'harness-smoke',
	'idb-durability',
	'sw-offline-lifecycle',
	'plugin-lifecycle',
	'multitab-coordination',
	'sync-chaos',
	'conflict-merge',
	'scale-and-blobs',
	'pwa-surfaces',
	'os-capture',
	'realtime-multitab',
	'scale-recovery',
	'upgrade-idb-v1-to-v2',
];

const CORE_CROSS_BROWSER_SPECS = new RegExp(`(${CORE_CROSS_BROWSER_SPEC_NAMES.join('|')})\\.spec\\.ts`);

export default defineConfig({
	testDir: './specs',
	globalSetup: './harness/global-setup.ts',
	timeout: isCI ? 90_000 : 60_000,
	expect: {
		timeout: 15_000,
	},
	fullyParallel: true,
	forbidOnly: isCI,
	retries: isCI ? 1 : 0,
	workers: isCI ? 2 : undefined,
	reporter: isCI
		? [
			['github'],
			['html', { outputFolder: 'playwright-report', open: 'never' }],
		]
		: [
			['list'],
			['html', { outputFolder: 'playwright-report', open: 'never' }],
		],
	outputDir: './test-results',
	use: {
		trace: 'retain-on-failure',
		screenshot: 'only-on-failure',
		video: 'retain-on-failure',
		serviceWorkers: 'allow',
		viewport: { width: 1280, height: 800 },
	},
	projects: [
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'] },
		},
		{
			name: 'firefox',
			testMatch: CORE_CROSS_BROWSER_SPECS,
			use: { ...devices['Desktop Firefox'] },
		},
		{
			name: 'webkit',
			testMatch: CORE_CROSS_BROWSER_SPECS,
			use: { ...devices['Desktop Safari'] },
		},
	],
});
