import { parseArgs } from '@std/cli/parse-args';
import {
	canonicalizeWatchedItems,
	parseAllowedHosts,
	runSandboxedWatcher,
	type WatchedItem,
	type WatcherActionPatch,
	type WatcherResultItem,
	type WatcherState,
} from '../server/watcher_runner.ts';

export interface ParsedWatcherSource {
	codeSource: string;
	allowedHosts: string;
	tiddlerFields: Record<string, string>;
}

export interface StagedPatchSummary {
	itemTitle: string;
	patchTarget?: { title: string; fields: Record<string, string> };
	createTiddler?: { title: string; fields?: Record<string, string>; [k: string]: unknown };
}

export interface EmittedNotificationSummary {
	itemTitle?: string;
	title: string;
	body: string;
	tag?: string;
	navigateTo?: string | null;
	openUrl?: string;
	clickAction?: 'navigate' | 'open-url' | 'none';
	actions?: Array<{ action: string; title: string }>;
	actionPatches?: Record<string, WatcherActionPatch>;
	data?: Record<string, unknown>;
}

export interface WatcherHarnessReport {
	ok: boolean;
	watcherPath: string;
	fixturesPath: string | null;
	allowedHosts: string[];
	now: string;
	durationMs: number;
	itemCount: number;
	resultCount: number;
	notifications: EmittedNotificationSummary[];
	stagedPatches: StagedPatchSummary[];
	nextState: WatcherState;
	results: WatcherResultItem[];
	error: string | null;
	sandboxViolation: boolean;
}

export interface WatcherHarnessOptions {
	watcherPath: string;
	fixturesPath?: string;
	nowIso?: string;
	allowedHosts?: string;
	timeoutMs?: number;
	initialState?: WatcherState;
}

export interface CliOptions {
	watcher?: string;
	fixtures?: string;
	now?: string;
	allowedHosts?: string;
	timeoutMs?: number;
	json: boolean;
	help: boolean;
}

const SANDBOX_VIOLATION_PATTERNS: RegExp[] = [
	/Requires\s+(?:read|write|net|env|run|ffi|sys|import)\s+access/i,
	/NotCapable/i,
	/PermissionDenied/i,
	/not in allowed-hosts/i,
	/SSRF blocked/i,
	/Disallowed protocol/i,
	/timed out after \d+ms/i,
	/exceeds maximum size limit/i,
	/exceeds 64KB limit/i,
];

export function isSandboxViolationError(message: string): boolean {
	return SANDBOX_VIOLATION_PATTERNS.some((re) => re.test(message));
}

export function parseTidFile(raw: string): { fields: Record<string, string>; text: string } {
	const normalized = raw.replace(/\r\n/g, '\n');
	const sepIdx = normalized.indexOf('\n\n');
	const headerBlock = sepIdx === -1 ? normalized : normalized.slice(0, sepIdx);
	const body = sepIdx === -1 ? '' : normalized.slice(sepIdx + 2);
	const fields: Record<string, string> = {};

	for (const line of headerBlock.split('\n')) {
		const match = /^([a-zA-Z0-9_.-]+):\s*(.*)$/.exec(line);
		if (match) {
			fields[match[1].toLowerCase()] = match[2].trim();
		}
	}

	return { fields, text: body };
}

export async function loadWatcherSource(watcherPath: string): Promise<ParsedWatcherSource> {
	const raw = await Deno.readTextFile(watcherPath);
	if (watcherPath.toLowerCase().endsWith('.tid')) {
		const { fields, text } = parseTidFile(raw);
		return {
			codeSource: text,
			allowedHosts: fields['allowed-hosts'] ?? '',
			tiddlerFields: fields,
		};
	}
	return {
		codeSource: raw,
		allowedHosts: '',
		tiddlerFields: {},
	};
}

function stringifyFieldValue(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (Array.isArray(value)) return value.map((v) => String(v)).join(' ');
	if (typeof value === 'object') return JSON.stringify(value);
	return String(value);
}

export function normalizeFixtureItems(parsed: unknown): WatchedItem[] {
	if (!Array.isArray(parsed)) {
		throw new Error('Fixtures JSON must be an array of { title, fields } or TiddlyWiki tiddler objects');
	}

	const rawItems: WatchedItem[] = [];
	for (let i = 0; i < parsed.length; i++) {
		const entry = parsed[i];
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new Error(`Fixture entry at index ${i} must be an object`);
		}
		const rec = entry as Record<string, unknown>;
		const maybeFields = rec.fields;
		if (maybeFields && typeof maybeFields === 'object' && !Array.isArray(maybeFields)) {
			const fieldsObj: Record<string, string> = {};
			for (const [k, v] of Object.entries(maybeFields as Record<string, unknown>)) {
				fieldsObj[k] = stringifyFieldValue(v);
			}
			const title = typeof rec.title === 'string' ? rec.title : (fieldsObj.title ?? '');
			rawItems.push({ title, fields: fieldsObj });
		} else {
			const fieldsObj: Record<string, string> = {};
			for (const [k, v] of Object.entries(rec)) {
				fieldsObj[k] = stringifyFieldValue(v);
			}
			const title = typeof rec.title === 'string' ? rec.title : '';
			rawItems.push({ title, fields: fieldsObj });
		}
	}

	return canonicalizeWatchedItems(rawItems);
}

export async function loadFixtureItems(fixturesPath: string): Promise<WatchedItem[]> {
	const raw = await Deno.readTextFile(fixturesPath);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(`Invalid JSON in fixtures file "${fixturesPath}": ${(err as Error).message}`);
	}
	return normalizeFixtureItems(parsed);
}

function extractNotificationsAndPatches(results: WatcherResultItem[]): {
	notifications: EmittedNotificationSummary[];
	stagedPatches: StagedPatchSummary[];
} {
	const notifications: EmittedNotificationSummary[] = [];
	const stagedPatches: StagedPatchSummary[] = [];

	for (const res of results) {
		if (!res || typeof res !== 'object') continue;
		if (
			res.notify && typeof res.notify === 'object' && typeof res.notify.title === 'string' && res.notify.title.trim()
		) {
			const notify = res.notify;
			const actionPatches = res.actionPatches || notify.actionPatches || undefined;
			notifications.push({
				...(res.itemTitle !== undefined ? { itemTitle: res.itemTitle } : {}),
				title: notify.title,
				body: notify.body || '',
				...(notify.tag ? { tag: notify.tag } : {}),
				...(notify.navigateTo !== undefined ? { navigateTo: notify.navigateTo } : {}),
				...(notify.openUrl ? { openUrl: notify.openUrl } : {}),
				...(notify.clickAction ? { clickAction: notify.clickAction } : {}),
				...(Array.isArray(notify.actions) ? { actions: notify.actions } : {}),
				...(actionPatches ? { actionPatches } : {}),
				...(notify.data && typeof notify.data === 'object' ? { data: notify.data } : {}),
			});
		}

		if (res.patchTarget || res.createTiddler) {
			const itemTitle = typeof res.itemTitle === 'string'
				? res.itemTitle
				: (res.patchTarget?.title || res.createTiddler?.title || '');
			stagedPatches.push({
				itemTitle,
				...(res.patchTarget ? { patchTarget: res.patchTarget } : {}),
				...(res.createTiddler ? { createTiddler: res.createTiddler } : {}),
			});
		}
	}

	return { notifications, stagedPatches };
}

export async function runWatcherHarness(options: WatcherHarnessOptions): Promise<WatcherHarnessReport> {
	let nowMs: number;
	let nowIso: string;
	if (options.nowIso !== undefined) {
		const parsedNow = Date.parse(options.nowIso);
		if (!Number.isFinite(parsedNow)) {
			throw new Error(`Invalid --now ISO timestamp: "${options.nowIso}"`);
		}
		nowMs = parsedNow;
		nowIso = new Date(parsedNow).toISOString();
	} else {
		nowMs = Date.now();
		nowIso = new Date(nowMs).toISOString();
	}

	if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
		throw new Error(`Invalid --timeout value: ${options.timeoutMs}. Must be a positive number of milliseconds.`);
	}

	const loaded = await loadWatcherSource(options.watcherPath);
	const allowedHostsRaw = options.allowedHosts !== undefined ? options.allowedHosts : loaded.allowedHosts;
	const allowedHostsList = [...parseAllowedHosts(allowedHostsRaw)].sort();
	const watchedItems = options.fixturesPath ? await loadFixtureItems(options.fixturesPath) : [];

	const initialState: WatcherState = {
		...(options.initialState?.httpCache ? { httpCache: structuredClone(options.initialState.httpCache) } : {}),
		...(options.initialState?.custom ? { custom: structuredClone(options.initialState.custom) } : {}),
	};
	if (options.nowIso !== undefined) {
		if (!initialState.custom) initialState.custom = {};
		if (initialState.custom.now === undefined) {
			initialState.custom.now = nowIso;
		}
	}

	const startedAt = performance.now();
	try {
		const runOut = await runSandboxedWatcher(
			loaded.codeSource,
			watchedItems,
			allowedHostsRaw,
			initialState,
			{
				timeoutMs: options.timeoutMs,
				nowMs,
			},
		);
		const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
		const results = Array.isArray(runOut.results) ? runOut.results : [];
		const { notifications, stagedPatches } = extractNotificationsAndPatches(results);

		return {
			ok: true,
			watcherPath: options.watcherPath,
			fixturesPath: options.fixturesPath ?? null,
			allowedHosts: allowedHostsList,
			now: nowIso,
			durationMs,
			itemCount: watchedItems.length,
			resultCount: results.length,
			notifications,
			stagedPatches,
			nextState: runOut.nextState,
			results,
			error: null,
			sandboxViolation: false,
		};
	} catch (err) {
		const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
		const errorMessage = String((err as Error)?.message || err);
		return {
			ok: false,
			watcherPath: options.watcherPath,
			fixturesPath: options.fixturesPath ?? null,
			allowedHosts: allowedHostsList,
			now: nowIso,
			durationMs,
			itemCount: watchedItems.length,
			resultCount: 0,
			notifications: [],
			stagedPatches: [],
			nextState: initialState,
			results: [],
			error: errorMessage,
			sandboxViolation: isSandboxViolationError(errorMessage),
		};
	}
}

export function formatHumanReport(report: WatcherHarnessReport): string {
	const lines: string[] = [];
	const statusLabel = report.ok ? 'OK' : (report.sandboxViolation ? 'SANDBOX VIOLATION' : 'ERROR');

	lines.push(`Watcher Test Harness: ${statusLabel}`);
	lines.push(`  Watcher:       ${report.watcherPath}`);
	lines.push(`  Fixtures:      ${report.fixturesPath ?? '(none)'} (${report.itemCount} items)`);
	lines.push(`  Allowed hosts: ${report.allowedHosts.length > 0 ? report.allowedHosts.join(', ') : '(none)'}`);
	lines.push(`  Now:           ${report.now}`);
	lines.push(`  Duration:      ${report.durationMs.toFixed(2)} ms`);

	if (!report.ok) {
		lines.push('');
		lines.push(report.sandboxViolation ? 'Sandbox Violation:' : 'Error:');
		lines.push(`  ${report.error}`);
		return lines.join('\n');
	}

	lines.push('');
	lines.push(`Notifications (${report.notifications.length}):`);
	if (report.notifications.length === 0) {
		lines.push('  (none)');
	} else {
		for (const n of report.notifications) {
			lines.push(`  - ${n.title}`);
			if (n.body) lines.push(`    body: ${n.body}`);
			if (n.navigateTo) lines.push(`    navigateTo: ${n.navigateTo}`);
			if (n.openUrl) lines.push(`    openUrl: ${n.openUrl}`);
			if (n.actions && n.actions.length > 0) {
				const actionSummary = n.actions.map((a) => `${a.action} (${a.title})`).join(', ');
				lines.push(`    actions: ${actionSummary}`);
			}
		}
	}

	lines.push('');
	lines.push(`Staged Patches / Created Tiddlers (${report.stagedPatches.length}):`);
	if (report.stagedPatches.length === 0) {
		lines.push('  (none)');
	} else {
		for (const p of report.stagedPatches) {
			if (p.patchTarget) {
				lines.push(`  - patchTarget "${p.patchTarget.title}": ${JSON.stringify(p.patchTarget.fields)}`);
			}
			if (p.createTiddler) {
				lines.push(`  - createTiddler "${p.createTiddler.title}": ${JSON.stringify(p.createTiddler)}`);
			}
		}
	}

	lines.push('');
	lines.push('Next State:');
	lines.push(`  ${JSON.stringify(report.nextState)}`);

	return lines.join('\n');
}

export function parseCliArgs(args: string[]): CliOptions {
	const parsed = parseArgs(args, {
		string: ['watcher', 'fixtures', 'now', 'allowed-hosts', 'timeout'],
		boolean: ['json', 'help'],
		alias: { h: 'help', w: 'watcher', f: 'fixtures' },
	});

	let timeoutMs: number | undefined;
	if (parsed.timeout !== undefined && parsed.timeout !== '') {
		timeoutMs = Number(parsed.timeout);
	}

	return {
		watcher: parsed.watcher,
		fixtures: parsed.fixtures,
		now: parsed.now,
		allowedHosts: parsed['allowed-hosts'],
		timeoutMs,
		json: Boolean(parsed.json),
		help: Boolean(parsed.help),
	};
}

export function usageText(): string {
	return [
		'Usage: deno task test:watcher --watcher <path> [options]',
		'',
		'Options:',
		'  --watcher, -w <path>      Path to a pwa-watcher .js module or .tid tiddler file (required)',
		'  --fixtures, -f <path>     Path to JSON array of { title, fields } or TiddlyWiki tiddler objects',
		'  --now <ISO>               Simulated ISO-8601 timestamp (exposed via host.getState("now"))',
		'  --allowed-hosts <csv>     Comma-separated host allowlist (overrides .tid allowed-hosts header)',
		'  --timeout <ms>            Execution timeout in milliseconds (default: 8000)',
		'  --json                    Emit machine-readable JSON output',
		'  --help, -h                Show this help message',
	].join('\n');
}

export async function main(args: string[]): Promise<number> {
	const cli = parseCliArgs(args);
	if (cli.help) {
		console.log(usageText());
		return 0;
	}
	if (!cli.watcher) {
		const msg = 'Missing required --watcher <path> argument.';
		if (cli.json) {
			console.log(JSON.stringify({ ok: false, error: msg, sandboxViolation: false }, null, 2));
		} else {
			console.error(msg);
			console.error('');
			console.error(usageText());
		}
		return 2;
	}

	let report: WatcherHarnessReport;
	try {
		report = await runWatcherHarness({
			watcherPath: cli.watcher,
			fixturesPath: cli.fixtures,
			nowIso: cli.now,
			allowedHosts: cli.allowedHosts,
			timeoutMs: cli.timeoutMs,
		});
	} catch (err) {
		const msg = String((err as Error)?.message || err);
		if (cli.json) {
			console.log(JSON.stringify({ ok: false, error: msg, sandboxViolation: false }, null, 2));
		} else {
			console.error(`Error: ${msg}`);
		}
		return 1;
	}

	if (cli.json) {
		console.log(JSON.stringify(report, null, 2));
	} else if (report.ok) {
		console.log(formatHumanReport(report));
	} else {
		console.error(formatHumanReport(report));
	}

	return report.ok ? 0 : 1;
}

if (import.meta.main) {
	const code = await main(Deno.args);
	Deno.exit(code);
}
