import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import {
	expect,
	putTiddler,
	test,
	unlockFreshWiki,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

async function openPushNotificationsTab(page: Page): Promise<void> {
	await page.evaluate(() => {
		const tw = globalThis.$tw!;
		const story = new tw.Story({ wiki: tw.wiki });
		story.navigateTiddler('$:/ControlPanel');
	});
	const cpFrame = page.locator('[data-tiddler-title="$:/ControlPanel"]');
	await expect(cpFrame).toBeVisible();

	const storageAndSyncTab = cpFrame.getByRole('tab', { name: 'Storage and Sync', exact: true });
	await expect(storageAndSyncTab).toBeVisible();
	await storageAndSyncTab.click();

	const pushTab = cpFrame.getByRole('tab', { name: 'Notifications & App', exact: true });
	await expect(pushTab).toBeVisible();
	await pushTab.click();
}

function futureIsoDate(daysAhead: number): string {
	const d = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
	const yyyy = d.getUTCFullYear();
	const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
	const dd = String(d.getUTCDate()).padStart(2, '0');
	return `${yyyy}-${mm}-${dd}`;
}

test.describe('Push notifications, rule builder & watcher CLI', () => {
	test('visual NotificationRule builder previews upcoming triggers, shows diagnostics, and saves rule tiddler', async ({ page, server }) => {
		const wiki = await server.createWiki('push-rule-builder');
		await unlockFreshWiki(page, wiki, 'push-rule-builder-passphrase-123!');
		await waitForServiceWorkerControlled(page);
		await waitForSyncIdle(page);

		const due1 = futureIsoDate(1);
		const due2 = futureIsoDate(2);
		const due3 = futureIsoDate(3);

		// Seed future due-date Task tiddlers plus one completed task that must be excluded
		await putTiddler(page, {
			title: 'TaskAlpha',
			tags: ['Task'],
			due: due1,
			text: 'First upcoming due task.',
		});
		await putTiddler(page, {
			title: 'TaskBeta',
			tags: ['Task'],
			due: due2,
			text: 'Second upcoming due task.',
		});
		await putTiddler(page, {
			title: 'TaskGamma',
			tags: ['Task'],
			due: due3,
			text: 'Third upcoming due task.',
		});
		await putTiddler(page, {
			title: 'TaskCompleted',
			tags: ['Task', 'Done'],
			due: due1,
			text: 'Already completed task.',
		});
		await waitForSyncIdle(page);

		await openPushNotificationsTab(page);

		// Verify Push Diagnostics panel and visual rule builder are rendered
		const diagnosticsPanel = page.getByTestId('push-diagnostics-panel');
		await expect(diagnosticsPanel).toBeVisible();
		await expect(page.getByTestId('push-diag-sw')).toBeVisible();
		await expect(page.getByTestId('push-diag-permission')).toBeVisible();

		const builder = page.getByTestId('push-rule-builder');
		await expect(builder).toBeVisible();

		await page.getByTestId('push-rule-id').fill('e2e-task-due-rule');
		await page.getByTestId('push-rule-filter').fill('[tag[Task]!tag[Done]has[due]]');
		await page.getByTestId('push-rule-date-field').fill('due');
		await page.getByTestId('push-rule-default-time').fill('09:00');
		await page.getByTestId('push-rule-offset-minutes').fill('-15');
		await page.getByTestId('push-rule-title-template').fill('Reminder: {{!!title}}');
		await page.getByTestId('push-rule-body-template').fill('Due on {{!!due}}');

		const actionsToggle = page.getByTestId('push-rule-actions-toggle');
		if (!(await actionsToggle.isChecked())) {
			await actionsToggle.check();
		}

		// Assert live dry-run preview lists upcoming triggers in chronological order and excludes Done tasks
		const previewList = page.getByTestId('push-rule-preview-list');
		await expect(previewList).toBeVisible();
		const previewItems = previewList.getByTestId('push-rule-preview-item');
		await expect(previewItems).toHaveCount(3);
		await expect(previewItems.nth(0)).toHaveAttribute('data-tiddler-title', 'TaskAlpha');
		await expect(previewItems.nth(1)).toHaveAttribute('data-tiddler-title', 'TaskBeta');
		await expect(previewItems.nth(2)).toHaveAttribute('data-tiddler-title', 'TaskGamma');
		await expect(previewItems.nth(0)).toHaveAttribute('data-fire-at-iso', /^\d{4}-\d{2}-\d{2}T/);
		await expect(previewList).toContainText('Reminder: TaskAlpha');
		await expect(previewList).toContainText('Reminder: TaskBeta');
		await expect(previewList).toContainText('Reminder: TaskGamma');
		await expect(previewList).not.toContainText('TaskCompleted');

		// Save the rule and verify it is stored in $tw.wiki with $:/tags/NotificationRule
		await page.getByTestId('push-rule-save-btn').click();
		await expect(page.getByTestId('push-rule-list')).toContainText('e2e-task-due-rule');

		const savedRule = await page.evaluate(() => {
			const titles = globalThis.$tw!.wiki.getTiddlersWithTag('$:/tags/NotificationRule');
			for (const title of titles) {
				const tid = globalThis.$tw!.wiki.getTiddler(title);
				if (tid && (tid.fields?.['rule-id'] === 'e2e-task-due-rule' || title.includes('e2e-task-due-rule'))) {
					return JSON.parse(JSON.stringify(tid.fields));
				}
			}
			return null;
		});

		expect(savedRule).not.toBeNull();
		expect(savedRule.tags).toContain('$:/tags/NotificationRule');
		expect(savedRule.filter).toBe('[tag[Task]!tag[Done]has[due]]');
		expect(savedRule['date-field']).toBe('due');
		expect(savedRule['default-time']).toBe('09:00');
		expect(savedRule['offset-minutes']).toBe('-15');
		expect(savedRule['title-template']).toBe('Reminder: {{!!title}}');
		expect(savedRule['body-template']).toBe('Due on {{!!due}}');
		expect(savedRule['actions-json']).toContain('"open"');
		expect(savedRule['actions-json']).toContain('"snooze"');
	});

	test('SW notification click actions open target tiddler and trigger snooze scheduling', async ({ page, server }) => {
		const wiki = await server.createWiki('push-sw-actions');
		await unlockFreshWiki(page, wiki, 'push-sw-actions-passphrase-123!');
		const swUrl = await waitForServiceWorkerControlled(page);
		expect(swUrl).toBe(`${wiki.scopeUrl}sw.js`);
		await waitForSyncIdle(page);

		// Verify the live Service Worker script served for this wiki includes actionable click/snooze/dismiss handlers
		const swResp = await page.request.get(swUrl);
		expect(swResp.ok()).toBe(true);
		const swSource = await swResp.text();
		expect(swSource).toContain('push-click');
		expect(swSource).toContain('push-snooze');
		expect(swSource).toContain('pendingSnoozes');

		await putTiddler(page, {
			title: 'PushActionTarget',
			text: 'Target tiddler navigated via Service Worker push action.',
		});
		await waitForSyncIdle(page);

		// Observe th-pwa-notification-action and tm-pwa-schedule-notification events in the active wiki tab
		await page.evaluate(() => {
			const w = globalThis as unknown as Record<string, unknown>;
			w.__observedPushActions = [];
			w.__observedSchedules = [];
			globalThis.$tw!.hooks.addHook('th-pwa-notification-action', (evt: unknown) => {
				(w.__observedPushActions as unknown[]).push(evt);
			});
			globalThis.$tw!.rootWidget.addEventListener('tm-pwa-schedule-notification', (evt: { paramObject?: unknown }) => {
				(w.__observedSchedules as unknown[]).push(evt.paramObject ?? evt);
			});
		});

		// 1. Simulate SW 'open' click persisted in push IndexedDB + delivered via push-click bridge
		await page.evaluate(async () => {
			const dbName = `tiddlypwa-push:${new URL('.', location.href).pathname}`;
			const db = await new Promise<IDBDatabase>((resolveDb, rejectDb) => {
				const req = indexedDB.open(dbName, 1);
				req.onupgradeneeded = () => {
					const d = req.result;
					if (!d.objectStoreNames.contains('state')) d.createObjectStore('state');
				};
				req.onsuccess = () => resolveDb(req.result);
				req.onerror = () => rejectDb(req.error);
			});
			const clickEvent = {
				id: 'e2e-open-click-1',
				clickedAt: Date.now(),
				action: 'open',
				tag: 'e2e-task-open',
				data: {
					tiddlerTitle: 'PushActionTarget',
					navigateTo: 'PushActionTarget',
					snoozeMinutes: 30,
				},
			};
			try {
				await new Promise<void>((resolveTxn, rejectTxn) => {
					const txn = db.transaction('state', 'readwrite');
					txn.objectStore('state').put([clickEvent], 'pendingClicks');
					txn.oncomplete = () => resolveTxn();
					txn.onerror = () => rejectTxn(txn.error);
				});
			} finally {
				db.close();
			}
			globalThis.$tw!.syncadaptor.handleServiceWorkerPushClick(clickEvent);
		});

		// Assert 'open' navigated to PushActionTarget in the active wiki tab without leaking title in URL hash
		await expect(page.locator('[data-tiddler-title="PushActionTarget"]')).toBeVisible();
		expect(await page.evaluate(() => globalThis.location.hash)).not.toContain('PushActionTarget');

		const observedOpen = await page.evaluate(() => {
			const w = globalThis as unknown as Record<string, unknown>;
			return w.__observedPushActions as Array<{ action?: string; navigateTo?: string }>;
		});
		expect(observedOpen.some((e) => e.action === 'open' && e.navigateTo === 'PushActionTarget')).toBe(true);

		// 2. Simulate 'snooze' intent scheduling a follow-up reminder via tm-pwa-schedule-notification
		await page.evaluate(() => {
			const snoozePayload = {
				op: 'push-snooze',
				intent: 'snooze',
				message: 'tm-pwa-schedule-notification',
				snoozeMinutes: 30,
				triggerAt: Date.now() + 30 * 60 * 1000,
				tiddlerTitle: 'PushActionTarget',
				navigateTo: 'PushActionTarget',
			};
			globalThis.$tw!.rootWidget.dispatchEvent({
				type: snoozePayload.message,
				paramObject: {
					id: `snooze:${snoozePayload.tiddlerTitle}`,
					delaySeconds: String(snoozePayload.snoozeMinutes * 60),
					title: `Snoozed: ${snoozePayload.tiddlerTitle}`,
					navigateTo: snoozePayload.navigateTo,
				},
			});
		});

		const observedSchedules = await page.evaluate(() => {
			const w = globalThis as unknown as Record<string, unknown>;
			return w.__observedSchedules as Array<{ id?: string; delaySeconds?: string; navigateTo?: string }>;
		});
		expect(
			observedSchedules.some(
				(s) =>
					s.id === 'snooze:PushActionTarget' &&
					s.delaySeconds === '1800' &&
					s.navigateTo === 'PushActionTarget',
			),
		).toBe(true);
	});

	test('deno task test:watcher executes sample watcher cleanly and blocks sandbox violations', () => {
		const tmpDir = mkdtempSync(join(tmpdir(), 'tiddlypwa-e2e-watcher-'));
		try {
			const fixturesPath = join(tmpDir, 'fixtures.json');
			writeFileSync(
				fixturesPath,
				JSON.stringify([
					{
						title: 'OverdueTask',
						fields: {
							due: '2026-10-20',
							status: 'open',
						},
					},
					{
						title: 'BudgetAlert',
						fields: {
							threshold: '10',
							'current-value': '15',
						},
					},
				]),
				'utf8',
			);

			const stdout = execFileSync(
				'deno',
				[
					'task',
					'test:watcher',
					'--watcher',
					'scripts/fixtures/sample-watcher.js',
					'--fixtures',
					fixturesPath,
					'--now',
					'2026-10-25T10:00:00Z',
					'--json',
				],
				{
					cwd: REPO_ROOT,
					encoding: 'utf8',
				},
			);

			const parsed = JSON.parse(stdout) as {
				ok: boolean;
				itemCount: number;
				resultCount: number;
				durationMs: number;
				notifications: Array<{ title?: string; navigateTo?: string }>;
				nextState: { custom?: Record<string, unknown> };
				sandboxViolation: boolean;
			};

			expect(parsed.ok).toBe(true);
			expect(parsed.itemCount).toBe(2);
			expect(parsed.resultCount).toBeGreaterThan(0);
			expect(Array.isArray(parsed.notifications)).toBe(true);
			expect(parsed.notifications.length).toBeGreaterThan(0);
			expect(typeof parsed.durationMs).toBe('number');
			expect(parsed.sandboxViolation).toBe(false);
			expect(parsed.nextState?.custom?.runCount).toBe(1);

			// Verify sandbox enforcement: a watcher attempting Deno.readTextFile must fail with non-zero exit
			const hostileWatcherPath = join(tmpDir, 'hostile-watcher.js');
			writeFileSync(
				hostileWatcherPath,
				'export async function evaluate() { await Deno.readTextFile("/etc/hosts"); return []; }\n',
				'utf8',
			);

			let failed = false;
			try {
				execFileSync(
					'deno',
					[
						'task',
						'test:watcher',
						'--watcher',
						hostileWatcherPath,
						'--fixtures',
						fixturesPath,
						'--json',
					],
					{
						cwd: REPO_ROOT,
						encoding: 'utf8',
						stdio: 'pipe',
					},
				);
			} catch (err) {
				failed = true;
				const execErr = err as { status?: number; stdout?: string; stderr?: string };
				expect(execErr.status).toBe(1);
				const errOutput = `${execErr.stdout ?? ''}${execErr.stderr ?? ''}`;
				if (execErr.stdout && execErr.stdout.trim().startsWith('{')) {
					const errJson = JSON.parse(execErr.stdout) as { ok?: boolean; sandboxViolation?: boolean };
					expect(errJson.ok).toBe(false);
					expect(errJson.sandboxViolation).toBe(true);
				} else {
					expect(errOutput.length).toBeGreaterThan(0);
				}
			}
			expect(failed).toBe(true);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
