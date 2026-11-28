import { assert, assertEquals } from '@std/assert';

const mergeEngineSource = Deno.readTextFileSync('./plugins/tiddlypwa/merge_engine.js');

type DiffHunkType = 'context' | 'local' | 'remote' | 'conflict' | 'added' | 'removed';

interface DiffHunk {
	type: DiffHunkType;
	lines: string[];
	localLines?: string[];
	remoteLines?: string[];
	baseLines?: string[];
	localStart: number;
	remoteStart: number;
}

interface TextMergeResult {
	status: 'clean' | 'conflict';
	text: string;
	hunks: DiffHunk[];
}

interface MergeResult {
	status: 'clean' | 'conflict';
	kind: 'merged' | 'field-conflict' | 'binary-conflict' | 'delete-conflict';
	mergedFields: Record<string, unknown> | null;
	autoMergedFields: string[];
	conflictingFields: string[];
	textMerge?: TextMergeResult;
	deleteSide?: 'local' | 'remote';
}

interface MergeEngineExports {
	mergeTiddler(
		base: Record<string, unknown> | null | undefined,
		local: Record<string, unknown> | null,
		remote: Record<string, unknown> | null,
	): MergeResult;
	computeLineDiff(localText: string, remoteText: string, baseText?: string | null): DiffHunk[];
	parseTitleList(value: unknown): string[];
	stringifyTitleList(list: readonly string[] | null | undefined): string;
	isBinaryOrStructuredTiddler(fields: Record<string, unknown> | null | undefined): boolean;
}

function loadMergeEngine(): MergeEngineExports {
	const mod: { exports: Partial<MergeEngineExports> } = { exports: {} };
	new Function('module', 'exports', mergeEngineSource)(mod, mod.exports);
	return mod.exports as MergeEngineExports;
}

const engine = loadMergeEngine();

Deno.test('parseTitleList and stringifyTitleList preserve bracketed tags and round-trip', () => {
	assertEquals(engine.parseTitleList('Alpha [[Multi Word Tag]] Beta'), [
		'Alpha',
		'Multi Word Tag',
		'Beta',
	]);
	assertEquals(engine.parseTitleList('  Alpha   [[Multi Word Tag]]   Alpha  '), [
		'Alpha',
		'Multi Word Tag',
	]);
	assertEquals(engine.parseTitleList(['Alpha', 'Multi Word Tag', 'Alpha', '']), [
		'Alpha',
		'Multi Word Tag',
	]);
	assertEquals(engine.parseTitleList(null), []);
	assertEquals(engine.parseTitleList(undefined), []);
	assertEquals(engine.parseTitleList(''), []);

	const list = ['Simple', 'Multi Word Tag', 'tag[1]', '[prefixed]', 'Tail'];
	const serialized = engine.stringifyTitleList(list);
	assertEquals(serialized, 'Simple [[Multi Word Tag]] [[tag[1]]] [[[prefixed]]] Tail');
	assertEquals(engine.parseTitleList(serialized), list);
	assertEquals(engine.stringifyTitleList([]), '');
	assertEquals(engine.stringifyTitleList(null), '');
});

Deno.test('isBinaryOrStructuredTiddler identifies binary, structured, base64, and canonical URI tiddlers', () => {
	const binaryCases: Array<Record<string, unknown>> = [
		{ title: 'a', type: 'image/png' },
		{ title: 'b', type: 'image/svg+xml; charset=utf-8' },
		{ title: 'c', type: 'audio/mpeg' },
		{ title: 'd', type: 'video/mp4' },
		{ title: 'e', type: 'application/pdf' },
		{ title: 'f', type: 'application/json' },
		{ title: 'g', type: 'APPLICATION/JSON; charset=utf-8' },
		{ title: 'h', type: 'application/x-tiddler-dictionary' },
		{ title: 'i', type: 'application/octet-stream' },
		{ title: 'j', encoding: 'base64', text: 'YWJj' },
		{ title: 'k', _canonical_uri: 'https://example.com/photo.jpg' },
	];
	for (const fields of binaryCases) {
		assertEquals(engine.isBinaryOrStructuredTiddler(fields), true, `expected binary for ${JSON.stringify(fields)}`);
	}

	const textCases: Array<Record<string, unknown> | null | undefined> = [
		null,
		undefined,
		{ title: 'p1', text: 'hello' },
		{ title: 'p2', type: 'text/vnd.tiddlywiki', text: '!! Heading' },
		{ title: 'p3', type: 'text/plain', text: 'plain' },
		{ title: 'p4', type: 'text/markdown', text: '# Heading' },
		{ title: 'p5', _canonical_uri: '   ', text: 'empty uri' },
	];
	for (const fields of textCases) {
		assertEquals(engine.isBinaryOrStructuredTiddler(fields), false, `expected text for ${JSON.stringify(fields)}`);
	}
});

Deno.test('mergeTiddler: both deleted returns clean null mergedFields', () => {
	const res = engine.mergeTiddler({ title: 'Gone', text: 'old' }, null, null);
	assertEquals(res, {
		status: 'clean',
		kind: 'merged',
		mergedFields: null,
		autoMergedFields: [],
		conflictingFields: [],
	});
});

Deno.test('mergeTiddler: delete vs edit NEVER auto-resolves (local deleted)', () => {
	const base = { title: 'Note', text: 'v1' };
	const remote = { title: 'Note', text: 'v2' };
	const res = engine.mergeTiddler(base, null, remote);

	assertEquals(res.status, 'conflict');
	assertEquals(res.kind, 'delete-conflict');
	assertEquals(res.deleteSide, 'local');
	assertEquals(res.conflictingFields, ['*']);
	assertEquals(res.mergedFields, remote);
	assert(res.mergedFields !== remote);
});

Deno.test('mergeTiddler: delete vs edit NEVER auto-resolves (remote deleted)', () => {
	const base = { title: 'Note', text: 'v1' };
	const local = { title: 'Note', text: 'v1-edited' };
	const res = engine.mergeTiddler(base, local, null);

	assertEquals(res.status, 'conflict');
	assertEquals(res.kind, 'delete-conflict');
	assertEquals(res.deleteSide, 'remote');
	assertEquals(res.conflictingFields, ['*']);
	assertEquals(res.mergedFields, local);
	assert(res.mergedFields !== local);
});

Deno.test('mergeTiddler: binary/structured tiddler escalates on any semantic diff, clean if identical', () => {
	const base = {
		title: 'Data.json',
		type: 'application/json',
		text: '{"a":1,"b":2}',
		caption: 'old',
		modified: '20260101000000000',
		modifier: 'base',
	};

	// Semantically identical ignoring modified/modifier/revision -> clean
	const identicalLocal = {
		...base,
		modified: '20260101000001000',
		modifier: 'alice',
		revision: 2,
	};
	const identicalRemote = {
		...base,
		modified: '20260101000005000',
		modifier: 'bob',
		revision: 3,
	};
	const cleanRes = engine.mergeTiddler(base, identicalLocal, identicalRemote);
	assertEquals(cleanRes.status, 'clean');
	assertEquals(cleanRes.kind, 'merged');
	assertEquals(cleanRes.mergedFields?.modified, '20260101000005000');
	assertEquals(cleanRes.mergedFields?.modifier, 'bob');
	assertEquals(cleanRes.mergedFields?.revision, 3);

	// Even disjoint edits on JSON must NOT auto-merge
	const jsonLocal = { ...base, text: '{"a":10,"b":2}' };
	const jsonRemote = { ...base, caption: 'new-caption' };
	const conflictRes = engine.mergeTiddler(base, jsonLocal, jsonRemote);
	assertEquals(conflictRes.status, 'conflict');
	assertEquals(conflictRes.kind, 'binary-conflict');
	assertEquals(conflictRes.conflictingFields, ['caption', 'text']);
	assertEquals(conflictRes.textMerge, undefined);

	// Canonical URI conflict
	const uriLocal = { title: 'Pic', _canonical_uri: 'blob://1' };
	const uriRemote = { title: 'Pic', _canonical_uri: 'blob://2' };
	const uriRes = engine.mergeTiddler(null, uriLocal, uriRemote);
	assertEquals(uriRes.status, 'conflict');
	assertEquals(uriRes.kind, 'binary-conflict');
	assertEquals(uriRes.conflictingFields, ['_canonical_uri']);

	// Base is binary while one side changes type -> still binary-conflict
	const baseImg = { title: 'Img', type: 'image/png', text: 'AAA' };
	const imgRes = engine.mergeTiddler(baseImg, { title: 'Img', type: 'text/plain', text: 'BBB' }, baseImg);
	assertEquals(imgRes.status, 'conflict');
	assertEquals(imgRes.kind, 'binary-conflict');
});

Deno.test('mergeTiddler: missing base falls back to conservative 2-way comparison', () => {
	// Identical semantic fields with different timestamps -> clean
	const sameLocal = {
		title: 'Shared',
		text: 'same content',
		tags: 'Alpha [[Multi Word]]',
		modified: '20260101000001000',
		modifier: 'alice',
	};
	const sameRemote = {
		title: 'Shared',
		text: 'same content',
		tags: ['Alpha', 'Multi Word'],
		modified: '20260101000002000',
		modifier: 'bob',
	};
	const cleanRes = engine.mergeTiddler(null, sameLocal, sameRemote);
	assertEquals(cleanRes.status, 'clean');
	assertEquals(cleanRes.kind, 'merged');
	assertEquals(cleanRes.mergedFields?.modified, '20260101000002000');
	assertEquals(cleanRes.mergedFields?.modifier, 'bob');
	assertEquals(cleanRes.mergedFields?.tags, 'Alpha [[Multi Word]]');

	// Differing text and field without base -> field-conflict with textMerge hunks
	const diffLocal = { title: 'Shared', text: 'line1\nlocal-line\nline3', custom: 'L' };
	const diffRemote = { title: 'Shared', text: 'line1\nremote-line\nline3', custom: 'R' };
	const conflictRes = engine.mergeTiddler(undefined, diffLocal, diffRemote);
	assertEquals(conflictRes.status, 'conflict');
	assertEquals(conflictRes.kind, 'field-conflict');
	assertEquals(conflictRes.conflictingFields, ['custom', 'text']);
	assert(conflictRes.textMerge !== undefined);
	assertEquals(conflictRes.textMerge.status, 'conflict');
	assert(conflictRes.textMerge.hunks.some((h) => h.type === 'conflict'));
});

Deno.test('mergeTiddler: 3-way disjoint field auto-merge including field deletion', () => {
	const base = {
		title: 'Task',
		text: 'body',
		status: 'todo',
		priority: 'low',
		obsolete: 'drop-me',
		modified: '20260101000000000',
		modifier: 'base',
	};
	const local = {
		title: 'Task',
		text: 'body',
		status: 'done',
		priority: 'low',
		modified: '20260101000003000',
		modifier: 'alice',
	};
	const remote = {
		title: 'Task',
		text: 'body',
		status: 'todo',
		priority: 'high',
		obsolete: 'drop-me',
		owner: 'bob',
		modified: '20260101000002000',
		modifier: 'bob',
	};

	const res = engine.mergeTiddler(base, local, remote);
	assertEquals(res.status, 'clean');
	assertEquals(res.kind, 'merged');
	assertEquals(res.conflictingFields, []);
	assertEquals(res.autoMergedFields, ['obsolete', 'owner', 'priority', 'status']);
	assertEquals(res.mergedFields, {
		title: 'Task',
		text: 'body',
		status: 'done',
		priority: 'high',
		owner: 'bob',
		modified: '20260101000003000',
		modifier: 'alice',
	});
});

Deno.test('mergeTiddler: 3-way tags set merge preserves bracketed tags and handles add/remove', () => {
	const base = {
		title: 'Tagged',
		tags: 'KeepMe RemoveLocal RemoveRemote [[Base Multi Word]]',
	};
	const local = {
		title: 'Tagged',
		tags: 'KeepMe RemoveRemote [[Base Multi Word]] [[Local Multi Word]] Zeta',
	};
	const remote = {
		title: 'Tagged',
		tags: 'KeepMe RemoveLocal [[Base Multi Word]] Alpha [[Remote Multi Word]]',
	};

	const res = engine.mergeTiddler(base, local, remote);
	assertEquals(res.status, 'clean');
	assertEquals(res.kind, 'merged');
	assertEquals(res.autoMergedFields, ['tags']);
	assertEquals(
		res.mergedFields?.tags,
		'KeepMe [[Base Multi Word]] Alpha [[Local Multi Word]] [[Remote Multi Word]] Zeta',
	);
});

Deno.test('mergeTiddler: 3-way non-overlapping text hunks auto-merge cleanly', () => {
	const base = {
		title: 'Doc',
		text: ['Line 1', 'Line 2', 'Line 3', 'Line 4', 'Line 5'].join('\n'),
	};
	const local = {
		title: 'Doc',
		text: ['Line 1 (local)', 'Line 2', 'Line 3', 'Line 4', 'Line 5'].join('\n'),
	};
	const remote = {
		title: 'Doc',
		text: ['Line 1', 'Line 2', 'Line 3', 'Line 4', 'Line 5 (remote)', 'Line 6 (added)'].join('\n'),
	};

	const res = engine.mergeTiddler(base, local, remote);
	assertEquals(res.status, 'clean');
	assertEquals(res.kind, 'merged');
	assertEquals(res.autoMergedFields, ['text']);
	assertEquals(res.conflictingFields, []);
	assert(res.textMerge !== undefined);
	assertEquals(res.textMerge.status, 'clean');
	const expectedText = [
		'Line 1 (local)',
		'Line 2',
		'Line 3',
		'Line 4',
		'Line 5 (remote)',
		'Line 6 (added)',
	].join('\n');
	assertEquals(res.textMerge.text, expectedText);
	assertEquals(res.mergedFields?.text, expectedText);
	assertEquals(res.textMerge.hunks.map((h) => h.type), ['local', 'context', 'remote']);
});

Deno.test('mergeTiddler: 3-way overlapping and adjacent text hunks escalate to conflict', () => {
	// Same line edited differently
	const base = { title: 'Doc', text: 'a\nb\nc\nd' };
	const localSame = { title: 'Doc', text: 'a\nb-local\nc\nd' };
	const remoteSame = { title: 'Doc', text: 'a\nb-remote\nc\nd' };
	const sameRes = engine.mergeTiddler(base, localSame, remoteSame);
	assertEquals(sameRes.status, 'conflict');
	assertEquals(sameRes.kind, 'field-conflict');
	assertEquals(sameRes.conflictingFields, ['text']);
	assert(sameRes.textMerge !== undefined);
	assertEquals(sameRes.textMerge.status, 'conflict');
	assert(sameRes.textMerge.text.includes('<<<<<<< LOCAL'));
	assert(sameRes.textMerge.text.includes('b-local'));
	assert(sameRes.textMerge.text.includes('b-remote'));
	assert(sameRes.textMerge.text.includes('>>>>>>> REMOTE'));

	// Adjacent lines (line 1 vs line 2, no intervening context line) -> escalate to conflict
	const localAdj = { title: 'Doc', text: 'A\nb\nc\nd' };
	const remoteAdj = { title: 'Doc', text: 'a\nB\nc\nd' };
	const adjRes = engine.mergeTiddler(base, localAdj, remoteAdj);
	assertEquals(adjRes.status, 'conflict');
	assertEquals(adjRes.kind, 'field-conflict');
	assertEquals(adjRes.conflictingFields, ['text']);
	assertEquals(adjRes.textMerge?.status, 'conflict');
	assert(adjRes.textMerge?.hunks.some((h) => h.type === 'conflict'));
});

Deno.test('mergeTiddler: modified and modifier differences alone never cause a conflict', () => {
	const base = {
		title: 'Note',
		text: 'hello',
		modified: '20260101000000000',
		modifier: 'base',
	};
	const local = {
		title: 'Note',
		text: 'hello',
		modified: '20260102120000000',
		modifier: 'alice',
	};
	const remote = {
		title: 'Note',
		text: 'hello',
		modified: '20260103120000000',
		modifier: 'bob',
	};

	const res = engine.mergeTiddler(base, local, remote);
	assertEquals(res.status, 'clean');
	assertEquals(res.kind, 'merged');
	assertEquals(res.conflictingFields, []);
	assertEquals(res.mergedFields?.modified, '20260103120000000');
	assertEquals(res.mergedFields?.modifier, 'bob');

	// Also works with Date objects
	const d1 = new Date('2026-01-02T12:00:00.000Z');
	const d2 = new Date('2026-01-05T12:00:00.000Z');
	const dateRes = engine.mergeTiddler(
		base,
		{ title: 'Note', text: 'hello', modified: d2, modifier: 'alice' },
		{ title: 'Note', text: 'hello', modified: d1, modifier: 'bob' },
	);
	assertEquals(dateRes.status, 'clean');
	assertEquals((dateRes.mergedFields?.modified as Date).getTime(), d2.getTime());
	assertEquals(dateRes.mergedFields?.modifier, 'alice');
});

Deno.test('mergeTiddler: symmetry and idempotency invariants', () => {
	const base = {
		title: 'Sym',
		text: 'top\nmid1\nmid2\nmid3\nbottom',
		tags: 'Shared [[Old Tag]]',
		fieldA: '0',
		fieldB: '0',
		modified: '20260101000000000',
		modifier: 'base',
	};
	const local = {
		title: 'Sym',
		text: 'top-edited\nmid1\nmid2\nmid3\nbottom',
		tags: 'Shared [[New Local]]',
		fieldA: '1',
		fieldB: '0',
		modified: '20260101000010000',
		modifier: 'alice',
	};
	const remote = {
		title: 'Sym',
		text: 'top\nmid1\nmid2\nmid3\nbottom-edited',
		tags: 'Shared [[New Remote]]',
		fieldA: '0',
		fieldB: '2',
		modified: '20260101000020000',
		modifier: 'bob',
	};

	const lr = engine.mergeTiddler(base, local, remote);
	const rl = engine.mergeTiddler(base, remote, local);

	assertEquals(lr.status, 'clean');
	assertEquals(rl.status, 'clean');
	assertEquals(lr.kind, rl.kind);
	assertEquals(lr.mergedFields, rl.mergedFields);
	assertEquals(lr.autoMergedFields, rl.autoMergedFields);
	assertEquals(lr.conflictingFields, rl.conflictingFields);

	// Idempotency: merging the result with itself is a clean no-op
	const idem = engine.mergeTiddler(base, lr.mergedFields, lr.mergedFields);
	assertEquals(idem.status, 'clean');
	assertEquals(idem.kind, 'merged');
	assertEquals(idem.mergedFields, lr.mergedFields);
	assertEquals(idem.autoMergedFields, []);
	assertEquals(idem.conflictingFields, []);
});

Deno.test('computeLineDiff: 2-way added, removed, context, and conflict hunks with accurate starts', () => {
	const hunks = engine.computeLineDiff(
		'keep1\nremoved-line\nkeep2\nold-val\nkeep3',
		'keep1\nkeep2\nnew-val\nkeep3\nadded-line',
	);
	assertEquals(hunks, [
		{ type: 'context', lines: ['keep1'], localStart: 1, remoteStart: 1 },
		{
			type: 'removed',
			lines: ['removed-line'],
			localLines: ['removed-line'],
			remoteLines: [],
			localStart: 2,
			remoteStart: 2,
		},
		{ type: 'context', lines: ['keep2'], localStart: 3, remoteStart: 2 },
		{
			type: 'conflict',
			lines: ['old-val'],
			localLines: ['old-val'],
			remoteLines: ['new-val'],
			localStart: 4,
			remoteStart: 3,
		},
		{ type: 'context', lines: ['keep3'], localStart: 5, remoteStart: 4 },
		{
			type: 'added',
			lines: ['added-line'],
			localLines: [],
			remoteLines: ['added-line'],
			localStart: 6,
			remoteStart: 5,
		},
	]);
});

Deno.test('computeLineDiff: 3-way convergent identical edits resolve as context without conflict', () => {
	const hunks = engine.computeLineDiff('a\nSAME\nc', 'a\nSAME\nc', 'a\nb\nc');
	assertEquals(
		hunks.every((h) => h.type === 'context'),
		true,
	);
	const mergedLines = hunks.flatMap((h) => h.lines);
	assertEquals(mergedLines, ['a', 'SAME', 'c']);
});
