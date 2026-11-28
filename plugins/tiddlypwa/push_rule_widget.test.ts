import { assert, assertEquals } from '@std/assert';

const widgetSource = Deno.readTextFileSync('./plugins/tiddlypwa/push_rule_widget.js');

interface DryRunMatch {
	title: string;
	fireAtMs: number;
	fireAtIso: string;
	renderedTitle: string;
	renderedBody: string;
}

interface DryRunResult {
	valid: boolean;
	errors: string[];
	warnings: string[];
	matches: DryRunMatch[];
	totalMatched: number;
}

interface WikiLikeTiddler {
	fields: Record<string, unknown>;
	getFieldString?: (fieldName: string) => string;
}

interface WikiLike {
	filterTiddlers: (filter: string) => string[];
	getTiddler: (title: string) => WikiLikeTiddler | null | undefined;
}

interface PushRuleWidgetExports {
	parseRuleDate: (rawValue: unknown, defaultTime?: string) => number | null;
	renderRuleTemplate: (template: string | null | undefined, fields: Record<string, unknown>) => string;
	evaluateRuleDryRun: (
		rule: Record<string, unknown>,
		wiki: WikiLike,
		nowMs?: number,
		limit?: number,
	) => DryRunResult;
	buildRuleTiddlerFields: (formState: Record<string, unknown>) => Record<string, string>;
}

function loadPushRuleModule(): PushRuleWidgetExports {
	const mod: { exports: Partial<PushRuleWidgetExports> } = { exports: {} };
	new Function('module', 'exports', widgetSource)(mod, mod.exports);
	return mod.exports as PushRuleWidgetExports;
}

function createMockWiki(
	tiddlers: Record<string, Record<string, unknown>>,
	filterImpl?: (filter: string) => string[],
): WikiLike {
	return {
		filterTiddlers(filter: string): string[] {
			if (filterImpl) return filterImpl(filter);
			return Object.keys(tiddlers);
		},
		getTiddler(title: string): WikiLikeTiddler | undefined {
			const fields = tiddlers[title];
			if (!fields) return undefined;
			return {
				fields: { title, ...fields },
				getFieldString(fieldName: string): string {
					const val = fieldName === 'title' ? title : fields[fieldName];
					return val === undefined || val === null ? '' : String(val);
				},
			};
		},
	};
}

Deno.test('parseRuleDate: parses TW 14/17-digit UTC, YYYY-MM-DD, YYYYMMDD, and ISO 8601', () => {
	const { parseRuleDate } = loadPushRuleModule();

	// 14-digit and 17-digit TW UTC timestamps
	assertEquals(parseRuleDate('20260510143000'), Date.UTC(2026, 4, 10, 14, 30, 0, 0));
	assertEquals(parseRuleDate('20260510143000500'), Date.UTC(2026, 4, 10, 14, 30, 0, 500));

	// YYYY-MM-DD with default and custom time
	assertEquals(
		parseRuleDate('2026-05-10', '09:00'),
		new Date(2026, 4, 10, 9, 0, 0, 0).getTime(),
	);
	assertEquals(
		parseRuleDate('2026-05-10', '16:45'),
		new Date(2026, 4, 10, 16, 45, 0, 0).getTime(),
	);

	// YYYYMMDD date-only
	assertEquals(
		parseRuleDate('20260510', '08:15'),
		new Date(2026, 4, 10, 8, 15, 0, 0).getTime(),
	);

	// ISO 8601 full timestamps
	assertEquals(parseRuleDate('2026-05-10T14:30:00Z'), Date.UTC(2026, 4, 10, 14, 30, 0, 0));
	assertEquals(parseRuleDate('2026-05-10T16:30:00+02:00'), Date.UTC(2026, 4, 10, 14, 30, 0, 0));

	// Invalid / unparseable inputs
	assertEquals(parseRuleDate(''), null);
	assertEquals(parseRuleDate(null), null);
	assertEquals(parseRuleDate(undefined), null);
	assertEquals(parseRuleDate('not-a-date'), null);
	assertEquals(parseRuleDate('2026-02-31'), null);
	assertEquals(parseRuleDate('20261301'), null);
	assertEquals(parseRuleDate('99999'), null);
});

Deno.test('renderRuleTemplate: substitutes {{!!title}} and {{!!field}} placeholders safely', () => {
	const { renderRuleTemplate } = loadPushRuleModule();

	assertEquals(
		renderRuleTemplate('Task: {{!!title}} (Due {{!!due}}, Priority: {{!!priority}})', {
			title: 'Renew Passport',
			due: '2026-06-01',
			priority: 'high',
		}),
		'Task: Renew Passport (Due 2026-06-01, Priority: high)',
	);

	// Missing fields resolve to empty string; array fields join with spaces
	assertEquals(
		renderRuleTemplate('{{!!title}} [{{!!tags}}] {{!!missing}}', {
			title: 'Weekly Review',
			tags: ['Task', 'Work'],
		}),
		'Weekly Review [Task Work] ',
	);

	assertEquals(renderRuleTemplate('', { title: 'Test' }), '');
	assertEquals(renderRuleTemplate(null, { title: 'Test' }), '');
});

Deno.test('evaluateRuleDryRun: returns next 5 upcoming triggers sorted chronologically with offset', () => {
	const { evaluateRuleDryRun } = loadPushRuleModule();
	const nowMs = Date.UTC(2026, 4, 1, 12, 0, 0, 0);

	const wiki = createMockWiki({
		'Past Task': { due: '2026-05-01T10:00:00Z', project: 'Ops' },
		'Task 6': { due: '2026-05-07T09:00:00Z', project: 'Ops' },
		'Task 2': { due: '2026-05-03T09:00:00Z', project: 'Core' },
		'Task 4': { due: '2026-05-05T09:00:00Z', project: 'Core' },
		'Task 1': { due: '2026-05-02T09:00:00Z', project: 'Launch' },
		'Task 5': { due: '2026-05-06T09:00:00Z', project: 'Launch' },
		'Task 3': { due: '2026-05-04T09:00:00Z', project: 'Core' },
		'Draft Task': { due: '2026-05-02T08:00:00Z', 'draft.of': 'Task 1' },
	});

	const result = evaluateRuleDryRun(
		{
			filter: '[tag[Task]has[due]]',
			dateField: 'due',
			defaultTime: '09:00',
			offsetMinutes: -15,
			titleTemplate: 'Reminder: {{!!title}}',
			bodyTemplate: 'Project {{!!project}} due {{!!due}}',
		},
		wiki,
		nowMs,
		5,
	);

	assertEquals(result.valid, true);
	assertEquals(result.errors, []);
	assertEquals(result.warnings, []);
	assertEquals(result.totalMatched, 6);
	assertEquals(result.matches.length, 5);
	assertEquals(
		result.matches.map((m) => m.title),
		['Task 1', 'Task 2', 'Task 3', 'Task 4', 'Task 5'],
	);

	// Verify -15 minute offset applied to Task 1 (09:00Z -> 08:45Z)
	assertEquals(result.matches[0].fireAtMs, Date.UTC(2026, 4, 2, 8, 45, 0, 0));
	assertEquals(result.matches[0].fireAtIso, '2026-05-02T08:45:00.000Z');
	assertEquals(result.matches[0].renderedTitle, 'Reminder: Task 1');
	assertEquals(result.matches[0].renderedBody, 'Project Launch due 2026-05-02T09:00:00Z');
});

Deno.test('evaluateRuleDryRun: reports malformed filters, invalid times, and unparseable dates', () => {
	const { evaluateRuleDryRun } = loadPushRuleModule();
	const nowMs = Date.UTC(2026, 4, 1, 0, 0, 0, 0);

	// Unbalanced filter brackets
	const emptyWiki = createMockWiki({});
	const unbalanced = evaluateRuleDryRun({ filter: '[tag[Task' }, emptyWiki, nowMs);
	assertEquals(unbalanced.valid, false);
	assert(unbalanced.errors.some((e) => e.includes('unbalanced brackets')));

	// TW-style Filter error return
	const errorWiki = createMockWiki({}, () => ['Filter error: Missing [ in filter expression']);
	const twErr = evaluateRuleDryRun({ filter: 'tag[Task]' }, errorWiki, nowMs);
	assertEquals(twErr.valid, false);
	assert(twErr.errors[0].startsWith('Filter error:'));

	// Filter throwing exception
	const throwingWiki = createMockWiki({}, () => {
		throw new Error('bad operator');
	});
	const thrownErr = evaluateRuleDryRun({ filter: '[bad[]]' }, throwingWiki, nowMs);
	assertEquals(thrownErr.valid, false);
	assert(thrownErr.errors.some((e) => e.includes('bad operator')));

	// Invalid default time and offset
	const badParams = evaluateRuleDryRun(
		{ filter: '[tag[Task]]', defaultTime: '25:99', offsetMinutes: 'abc' },
		emptyWiki,
		nowMs,
	);
	assertEquals(badParams.valid, false);
	assertEquals(badParams.errors.length, 2);

	// Unparseable and missing date fields produce warnings while keeping valid matches
	const mixedWiki = createMockWiki({
		'Good Task': { due: '2026-05-10T10:00:00Z' },
		'Bad Date Task': { due: 'tomorrow-ish' },
		'No Date Task': {},
	});
	const mixed = evaluateRuleDryRun({ filter: '[all[]]', dateField: 'due' }, mixedWiki, nowMs);
	assertEquals(mixed.valid, true);
	assertEquals(mixed.matches.length, 1);
	assertEquals(mixed.matches[0].title, 'Good Task');
	assertEquals(mixed.warnings.length, 2);
	assert(mixed.warnings.some((w) => w.includes('Bad Date Task')));
	assert(mixed.warnings.some((w) => w.includes('No Date Task')));
});

Deno.test('buildRuleTiddlerFields: constructs $:/tags/NotificationRule fields with optional actions', () => {
	const { buildRuleTiddlerFields } = loadPushRuleModule();

	const withActions = buildRuleTiddlerFields({
		title: '$:/config/TiddlyPWA/NotificationRules/tasks-due',
		ruleId: 'tasks-due',
		filter: '[tag[Task]!tag[Done]has[due]]',
		dateField: 'due',
		defaultTime: '08:30',
		offsetMinutes: -15,
		titleTemplate: 'Due soon: {{!!title}}',
		bodyTemplate: 'Due: {{!!due}}',
		actionableButtons: true,
	});

	assertEquals(withActions.title, '$:/config/TiddlyPWA/NotificationRules/tasks-due');
	assertEquals(withActions.tags, '$:/tags/NotificationRule');
	assertEquals(withActions['rule-id'], 'tasks-due');
	assertEquals(withActions.filter, '[tag[Task]!tag[Done]has[due]]');
	assertEquals(withActions['date-field'], 'due');
	assertEquals(withActions['default-time'], '08:30');
	assertEquals(withActions['offset-minutes'], '-15');
	assertEquals(withActions['title-template'], 'Due soon: {{!!title}}');
	assertEquals(withActions['body-template'], 'Due: {{!!due}}');
	assertEquals(withActions.enabled, 'yes');
	assertEquals(
		JSON.parse(withActions['actions-json']),
		[
			{ action: 'open', title: 'Open' },
			{ action: 'snooze', title: 'Snooze 1h' },
		],
	);

	// Without actionable buttons, with auto-generated title & extra tag preservation
	const withoutActions = buildRuleTiddlerFields({
		ruleId: 'my-rule',
		actionableButtons: false,
		enabled: false,
		tags: ['CustomTag'],
	});
	assertEquals(withoutActions.title, '$:/config/TiddlyPWA/NotificationRules/my-rule');
	assertEquals(withoutActions.tags, '$:/tags/NotificationRule CustomTag');
	assertEquals(withoutActions.enabled, 'no');
	assertEquals('actions-json' in withoutActions, false);
});
