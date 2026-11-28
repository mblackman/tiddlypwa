import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import {
	formatHumanReport,
	isSandboxViolationError,
	normalizeFixtureItems,
	parseTidFile,
	runWatcherHarness,
	type WatcherHarnessReport,
} from './test_watcher.ts';

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const cmd = new Deno.Command(Deno.execPath(), {
		args: ['run', '-A', 'scripts/test_watcher.ts', ...args],
		stdout: 'piped',
		stderr: 'piped',
	});
	const out = await cmd.output();
	const dec = new TextDecoder();
	return {
		code: out.code,
		stdout: dec.decode(out.stdout),
		stderr: dec.decode(out.stderr),
	};
}

Deno.test('normalizeFixtureItems accepts both WatchedItem and flat TiddlyWiki tiddler objects', () => {
	const normalized = normalizeFixtureItems([
		{
			title: 'Structured Item',
			fields: { 'due-date': '2026-11-20T00:00:00Z', status: 'open' },
		},
		{
			title: 'Flat Tiddler',
			tags: ['todo', 'urgent'],
			threshold: 100,
			'current-value': 120,
		},
	]);

	assertEquals(normalized.length, 2);
	assertEquals(normalized[0], {
		title: 'Structured Item',
		fields: { 'due-date': '2026-11-20T00:00:00Z', status: 'open' },
	});
	assertEquals(normalized[1], {
		title: 'Flat Tiddler',
		fields: {
			'current-value': '120',
			tags: 'todo urgent',
			threshold: '100',
			title: 'Flat Tiddler',
		},
	});
});

Deno.test('parseTidFile extracts header fields and JavaScript body', () => {
	const tid = [
		'title: $:/plugins/example/my-watcher.js',
		'type: application/javascript',
		'module-type: pwa-watcher',
		'allowed-hosts: api.example.com, feeds.example.com',
		'',
		'export async function evaluate() { return []; }',
	].join('\n');

	const parsed = parseTidFile(tid);
	assertEquals(parsed.fields['module-type'], 'pwa-watcher');
	assertEquals(parsed.fields['allowed-hosts'], 'api.example.com, feeds.example.com');
	assertEquals(parsed.text, 'export async function evaluate() { return []; }');
});

Deno.test('sample-watcher.js executes via harness with fixtures, --now, and --json', async () => {
	const tmpDir = await Deno.makeTempDir();
	try {
		const fixturesPath = `${tmpDir}/tiddlers.json`;
		await Deno.writeTextFile(
			fixturesPath,
			JSON.stringify([
				{
					title: 'Pay Rent',
					'due-date': '2026-11-28T09:00:00Z',
					status: 'open',
				},
				{
					title: 'Future Task',
					'due-date': '2026-12-05T09:00:00Z',
					status: 'open',
				},
				{
					title: 'CPU Temperature',
					fields: {
						'current-value': '88',
						threshold: '80',
					},
				},
				{
					title: 'Already Completed',
					'due-date': '2026-11-01T00:00:00Z',
					status: 'done',
				},
			]),
		);

		const cliRes = await runCli([
			'--watcher',
			'scripts/fixtures/sample-watcher.js',
			'--fixtures',
			fixturesPath,
			'--now',
			'2026-11-28T12:00:00Z',
			'--json',
		]);

		assertEquals(cliRes.code, 0, `Unexpected stderr: ${cliRes.stderr}`);
		const report = JSON.parse(cliRes.stdout) as WatcherHarnessReport;
		assertEquals(report.ok, true);
		assertEquals(report.sandboxViolation, false);
		assertEquals(report.now, '2026-11-28T12:00:00.000Z');
		assertEquals(report.itemCount, 4);
		assertEquals(report.notifications.length, 2);
		assertEquals(report.notifications[0].title, 'Due: Pay Rent');
		assertEquals(report.notifications[0].navigateTo, 'Pay Rent');
		assertEquals(report.notifications[0].actions?.[0]?.action, 'mark-done');
		assertEquals(report.notifications[1].title, 'Threshold Alert: CPU Temperature');
		assertEquals(report.stagedPatches.length, 2);
		assertEquals(report.stagedPatches[0].patchTarget, {
			title: 'Pay Rent',
			fields: { 'last-alerted': '2026-11-28T12:00:00.000Z' },
		});
		assertEquals(report.nextState.custom?.runCount, 1);
		assertEquals(report.nextState.custom?.lastEvaluatedAt, '2026-11-28T12:00:00.000Z');
		assert(report.durationMs >= 0);

		const humanText = formatHumanReport(report);
		assertStringIncludes(humanText, 'Watcher Test Harness: OK');
		assertStringIncludes(humanText, 'Due: Pay Rent');
		assertStringIncludes(humanText, 'Threshold Alert: CPU Temperature');
	} finally {
		await Deno.remove(tmpDir, { recursive: true });
	}
});

Deno.test('sample-watcher.js works gracefully with empty fixtures (no --fixtures flag)', async () => {
	const report = await runWatcherHarness({
		watcherPath: 'scripts/fixtures/sample-watcher.js',
		nowIso: '2026-11-28T12:00:00Z',
	});

	assertEquals(report.ok, true);
	assertEquals(report.itemCount, 0);
	assertEquals(report.notifications.length, 0);
	assertEquals(report.stagedPatches.length, 0);
	assertEquals(report.nextState.custom?.runCount, 1);
});

Deno.test('.tid watcher file extracts allowed-hosts and supports --allowed-hosts override', async () => {
	const tmpDir = await Deno.makeTempDir();
	try {
		const tidPath = `${tmpDir}/custom-watcher.tid`;
		await Deno.writeTextFile(
			tidPath,
			[
				'title: $:/plugins/test/watcher.js',
				'type: application/javascript',
				'module-type: pwa-watcher',
				'allowed-hosts: api.example.com',
				'',
				'export async function evaluate(items, host) {',
				'  await host.setState("seen", items.length);',
				'  return [{ createTiddler: { title: "Summary", fields: { count: String(items.length) } } }];',
				'}',
			].join('\n'),
		);

		const defaultReport = await runWatcherHarness({ watcherPath: tidPath });
		assertEquals(defaultReport.ok, true);
		assertEquals(defaultReport.allowedHosts, ['api.example.com']);
		assertEquals(defaultReport.stagedPatches.length, 1);
		assertEquals(defaultReport.stagedPatches[0].createTiddler?.title, 'Summary');

		const overrideReport = await runWatcherHarness({
			watcherPath: tidPath,
			allowedHosts: 'override.example.com, second.example.com',
		});
		assertEquals(overrideReport.ok, true);
		assertEquals(overrideReport.allowedHosts, ['override.example.com', 'second.example.com']);
	} finally {
		await Deno.remove(tmpDir, { recursive: true });
	}
});

Deno.test('sandbox rejects filesystem read (Deno.readTextFile), env access (Deno.env.get), direct fetch, disallowed host.fetch, and infinite loop timeout', async () => {
	const tmpDir = await Deno.makeTempDir();
	try {
		const fsWatcher = `${tmpDir}/fs-violation.js`;
		await Deno.writeTextFile(
			fsWatcher,
			`export async function evaluate() { await Deno.readTextFile('/etc/passwd'); return []; }`,
		);
		const fsReport = await runWatcherHarness({ watcherPath: fsWatcher });
		assertEquals(fsReport.ok, false);
		assertEquals(fsReport.sandboxViolation, true);
		assert(fsReport.error && isSandboxViolationError(fsReport.error));

		const envWatcher = `${tmpDir}/env-violation.js`;
		await Deno.writeTextFile(
			envWatcher,
			`export async function evaluate() { Deno.env.get('HOME'); return []; }`,
		);
		const envReport = await runWatcherHarness({ watcherPath: envWatcher });
		assertEquals(envReport.ok, false);
		assertEquals(envReport.sandboxViolation, true);

		const directFetchWatcher = `${tmpDir}/direct-fetch-violation.js`;
		await Deno.writeTextFile(
			directFetchWatcher,
			`export async function evaluate() { await fetch('https://example.com'); return []; }`,
		);
		const directFetchReport = await runWatcherHarness({
			watcherPath: directFetchWatcher,
			allowedHosts: 'example.com',
		});
		assertEquals(directFetchReport.ok, false);
		assertEquals(directFetchReport.sandboxViolation, true);

		const disallowedHostWatcher = `${tmpDir}/disallowed-host-violation.js`;
		await Deno.writeTextFile(
			disallowedHostWatcher,
			`export async function evaluate(_items, host) { await host.fetch('https://evil.example.com/data'); return []; }`,
		);
		const disallowedHostReport = await runWatcherHarness({
			watcherPath: disallowedHostWatcher,
			allowedHosts: 'allowed.example.com',
		});
		assertEquals(disallowedHostReport.ok, false);
		assertEquals(disallowedHostReport.sandboxViolation, true);
		assertStringIncludes(disallowedHostReport.error || '', 'not in allowed-hosts');

		const loopWatcher = `${tmpDir}/infinite-loop.js`;
		await Deno.writeTextFile(
			loopWatcher,
			`export async function evaluate() { while (true) {} return []; }`,
		);
		const loopCli = await runCli([
			'--watcher',
			loopWatcher,
			'--timeout',
			'300',
			'--json',
		]);
		assertEquals(loopCli.code, 1);
		const loopReport = JSON.parse(loopCli.stdout) as WatcherHarnessReport;
		assertEquals(loopReport.ok, false);
		assertEquals(loopReport.sandboxViolation, true);
		assertStringIncludes(loopReport.error || '', 'timed out');
	} finally {
		await Deno.remove(tmpDir, { recursive: true });
	}
});

Deno.test('CLI returns non-zero exit code on missing --watcher or invalid --now', async () => {
	const missingRes = await runCli(['--json']);
	assertEquals(missingRes.code, 2);
	const missingJson = JSON.parse(missingRes.stdout) as { ok: boolean; error: string };
	assertEquals(missingJson.ok, false);
	assertStringIncludes(missingJson.error, '--watcher');

	const badNowRes = await runCli([
		'--watcher',
		'scripts/fixtures/sample-watcher.js',
		'--now',
		'not-a-date',
		'--json',
	]);
	assertEquals(badNowRes.code, 1);
	const badNowJson = JSON.parse(badNowRes.stdout) as { ok: boolean; error: string };
	assertEquals(badNowJson.ok, false);
	assertStringIncludes(badNowJson.error, 'Invalid --now');
});
