import { defineConfig, devices } from '@playwright/test';

const isCI = Boolean(process.env.CI);

export default defineConfig({
	testDir: './specs',
	globalSetup: './harness/global-setup.ts',
	timeout: 60_000,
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
	],
});
