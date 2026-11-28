# TiddlyPWA End-to-End (E2E) Test Suite

This directory contains Playwright browser E2E tests that run against a live local Deno server (`server/run.ts`) with a real Service Worker, real IndexedDB storage, and real AES-GCM client-side encryption.

## Prerequisites & One-Time Setup

Requirements:

- Deno 2.x
- Node.js 22+ and `npm`

Install the isolated E2E dependencies and Playwright's Chromium binary once:

```bash
npm --prefix e2e ci
npm --prefix e2e exec -- playwright install chromium
```

On Linux (Ubuntu/Debian), also install Chromium's OS shared-library dependencies:

```bash
npm --prefix e2e exec -- playwright install-deps chromium
```

Playwright caches browser binaries in `~/Library/Caches/ms-playwright` on macOS and `~/.cache/ms-playwright` on Linux.

## Running Tests Locally

Run the full E2E suite:

```bash
deno task test:e2e
```

Run only the fast `@smoke`-tagged tests:

```bash
deno task test:e2e:smoke
```

Run a single spec file or filter by test title:

```bash
npm --prefix e2e exec -- playwright test --config=e2e/playwright.config.ts e2e/specs/harness-smoke.spec.ts
npm --prefix e2e exec -- playwright test --config=e2e/playwright.config.ts -g "sync"
```

### Default App Build Reuse

`e2e/harness/global-setup.ts` checks whether `server/default_app/{app.html,sw.js}.{br,meta.json}` exist and are newer than `plugins/`, `themes/`, and `scripts/`. If missing or stale, it runs `deno task build:all` automatically before tests start.

- Set `E2E_SKIP_BUILD=1` to skip the build freshness check.
- Set `E2E_FORCE_BUILD=1` to force a clean rebuild before running tests.

## Debugging Failures

Playwright is configured (`e2e/playwright.config.ts`) to keep diagnostic artifacts whenever a test fails:

- Traces (`trace: 'retain-on-failure'`)
- Screenshots (`screenshot: 'only-on-failure'`)
- Videos (`video: 'retain-on-failure'`)

Artifacts are written to `e2e/test-results/` and the HTML summary report to `e2e/playwright-report/`. On GitHub Actions, both directories are uploaded as the `playwright-e2e-artifacts` artifact when the `e2e` job fails.

### Trace Viewer & HTML Report

Open the HTML report from the last run:

```bash
npm --prefix e2e exec -- playwright show-report e2e/playwright-report
```

Inspect a specific failure trace (local or downloaded from CI):

```bash
npm --prefix e2e exec -- playwright show-trace e2e/test-results/<test-folder>/trace.zip
```

### Headed, UI, and Debug Modes

Watch Chromium run visibly:

```bash
npm --prefix e2e exec -- playwright test --config=e2e/playwright.config.ts --headed
```

Open Playwright's interactive UI mode (time-travel trace, watch mode, locator picker):

```bash
npm --prefix e2e exec -- playwright test --config=e2e/playwright.config.ts --ui
```

Step through a spec with the Playwright Inspector:

```bash
npm --prefix e2e exec -- playwright test --config=e2e/playwright.config.ts --debug e2e/specs/harness-smoke.spec.ts
```

## Architecture of `e2e/harness/`

All tests run in Chromium with `serviceWorkers: 'allow'` and zero mocked browser storage or crypto primitives.

- `e2e/playwright.config.ts` - Playwright configuration: Chromium project, failure artifact retention, CI retries/workers, and `globalSetup`.
- `e2e/harness/global-setup.ts` & `e2e/harness/build.ts` - `ensureDefaultAppBuilt()` verifies or builds `server/default_app/` once per run.
- `e2e/harness/server.ts` - `startTestServer()` spawns `deno run -A server/run.ts` bound to an ephemeral port with an isolated temporary SQLite database (`DB_PATH`) and deterministic admin credentials (`TEST_ADMIN_PASSWORD`, `TEST_ADMIN_SALT`, `TEST_ADMIN_HASH`). The returned `TestServer` exposes `adminApi`, `createWiki`, `reauthWiki`, `deleteWiki`, `listWikis`, `getLogs`, and `stop` (which terminates the server with `SIGTERM` and deletes the temporary directory).
- `e2e/harness/wiki.ts` - High-level helpers for real Service Worker, IndexedDB, and sync lifecycles:
  - Boot & unlock: `waitForServiceWorkerControlled`, `waitForWikiReady`, `unlockPrompt`, `unlockFreshWiki`, `unlockExistingWiki`
  - Sync control & inspection: `waitForSyncIdle`, `triggerSync`, `getSyncStatus`, `getIndexedDbStats`
  - Tiddler CRUD: `getTiddler`, `putTiddler`, `deleteTiddler`
- `e2e/harness/index.ts` - Barrel entry point exporting the extended Playwright `test` (with the per-test isolated `server` fixture), `expect`, and all harness helpers.

## Writing New Specs (Without `waitForTimeout` Flakiness)

1. **Import from the harness**: Always import `test` and `expect` from `../harness/index.ts` so every test gets its own isolated `server` process and temporary SQLite database.
2. **Never use `page.waitForTimeout(...)`**: Arbitrary sleeps cause timing flakiness under CI load. Wait on observable conditions instead:
   - Use Playwright web-first assertions (`await expect(locator).toBeVisible()`, `await expect(locator).toHaveText(...)`, `await expect.poll(...)`).
   - Use harness waiters (`waitForServiceWorkerControlled`, `waitForWikiReady`, `waitForSyncIdle`) to synchronize with Service Worker activation, TiddlyWiki boot, and encrypted sync completion.
3. **Exercise the real stack**: Do not stub `navigator.serviceWorker`, `indexedDB`, or `crypto.subtle`. Use `page.context().setOffline(true)` / `page.route(...)` only to simulate real network partitions or server errors.
4. **Tag core paths with `@smoke`**: Include `@smoke` in the test title for fast critical-path specs that should run in `deno task test:e2e:smoke`.

### Example Spec

```ts
import { expect, getTiddler, putTiddler, test, unlockFreshWiki, waitForSyncIdle } from '../harness/index.ts';

test('creates and syncs an encrypted tiddler @smoke', async ({ page, server }) => {
	const wiki = await server.createWiki('example');

	await unlockFreshWiki(page, wiki, 'correct-horse-battery-staple');
	await putTiddler(page, { title: 'HelloE2E', text: 'Synced via real SW + AES-GCM' });
	await waitForSyncIdle(page);

	const saved = await getTiddler(page, 'HelloE2E');
	expect(saved?.text).toBe('Synced via real SW + AES-GCM');
});
```
