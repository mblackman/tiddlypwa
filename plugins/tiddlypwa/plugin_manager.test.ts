import { assertEquals } from '@std/assert';
import * as pluginManagerMod from '../../src/client/shared/plugin_manager.ts';

const pm = pluginManagerMod as unknown as {
	classifyPluginTiddler: (fields: Record<string, unknown>) => 'tier1-live' | 'tier2-boot' | 'none';
	hasRawMarkupWikified: (fields: Record<string, unknown>) => boolean;
	extractBootArtifacts: (
		tiddlers: Array<Record<string, string>>,
	) => {
		preloadTiddlers: Array<Record<string, string>>;
		libraryModules: Array<{ title: string; text: string }>;
		rawMarkupItems: Array<{ title: string; tag: string; text: string }>;
	};
	pushPluginSnapshot: (
		history: Array<Record<string, unknown>>,
		next: Record<string, unknown>,
	) => Array<Record<string, unknown>>;
	computeRollbackDiff: (
		current: Array<Record<string, string>>,
		target: { tiddlers: Array<Record<string, string>>; removedBaseTitles?: string[] },
	) => { toWrite: Array<Record<string, string>>; toDelete: string[]; removedBaseTitles: string[] };
};

Deno.test('Dual-Tier classifier: separates pure UI/theme/WikiText (tier1-live) from boot-code plugins (tier2-boot)', () => {
	// Pure theme -> tier1-live
	assertEquals(
		pm.classifyPluginTiddler({
			title: '$:/themes/example/clean',
			type: 'application/json',
			'plugin-type': 'theme',
			text: JSON.stringify({
				tiddlers: {
					'$:/themes/example/clean/styles': { text: 'body { color: #222; }', tags: '$:/tags/Stylesheet' },
				},
			}),
		}),
		'tier1-live',
	);

	// Pure WikiText/CSS plugin -> tier1-live
	assertEquals(
		pm.classifyPluginTiddler({
			title: '$:/plugins/example/macros',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/example/macros/hi': { text: '\\procedure hi() Hello', tags: '$:/tags/Global' },
				},
			}),
		}),
		'tier1-live',
	);

	// Plugin containing JS module -> tier2-boot
	assertEquals(
		pm.classifyPluginTiddler({
			title: '$:/plugins/example/jsmod',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/example/jsmod/run.js': {
						type: 'application/javascript',
						'module-type': 'startup',
						text: 'exports.startup = () => {};',
					},
				},
			}),
		}),
		'tier2-boot',
	);

	// Plugin containing $:/tags/StartupAction/Browser -> tier2-boot
	assertEquals(
		pm.classifyPluginTiddler({
			title: '$:/plugins/example/startup-action',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/example/startup-action/init': {
						tags: '$:/tags/StartupAction/Browser',
						text: '<$action-setfield $tiddler="$:/temp/x" text="1"/>',
					},
				},
			}),
		}),
		'tier2-boot',
	);

	// Plugin containing $:/tags/RawMarkup -> tier2-boot
	assertEquals(
		pm.classifyPluginTiddler({
			title: '$:/plugins/example/fonts',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/example/fonts/head': {
						tags: '$:/tags/RawMarkup',
						text: '<link rel="stylesheet" href="https://example.com/font.css">',
					},
				},
			}),
		}),
		'tier2-boot',
	);

	// Plugin containing $:/config/WikiParserRules/* -> tier2-boot
	assertEquals(
		pm.classifyPluginTiddler({
			title: '$:/plugins/example/rules',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: JSON.stringify({
				tiddlers: {
					'$:/config/WikiParserRules/Inline/wikilink': { text: 'disable' },
				},
			}),
		}),
		'tier2-boot',
	);

	// Disabled plugin flag -> tier2-boot
	assertEquals(
		pm.classifyPluginTiddler({
			title: '$:/config/Plugins/Disabled/$:/plugins/example/jsmod',
			text: 'yes',
		}),
		'tier2-boot',
	);

	// Protected core, server watcher, draft, and normal note -> none
	assertEquals(
		pm.classifyPluginTiddler({
			title: '$:/core',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: '{"tiddlers":{}}',
		}),
		'none',
	);
	assertEquals(
		pm.classifyPluginTiddler({
			title: '$:/watchers/rss.js',
			type: 'application/javascript',
			'module-type': 'pwa-watcher',
			text: 'export default () => {};',
		}),
		'none',
	);
	assertEquals(pm.classifyPluginTiddler({ title: 'MyNote', text: 'hello' }), 'none');
});

Deno.test('extractBootArtifacts respects Disabled plugins, extracts library:yes and static RawMarkup, and flags RawMarkupWikified', () => {
	const disabledPlugin = {
		title: '$:/plugins/example/disabled-lib',
		type: 'application/json',
		'plugin-type': 'plugin',
		text: JSON.stringify({
			tiddlers: {
				'$:/plugins/example/disabled-lib/lib.js': {
					type: 'application/javascript',
					library: 'yes',
					text: 'window.__SHOULD_NOT_RUN__ = true;',
				},
			},
		}),
	};
	const activePlugin = {
		title: '$:/plugins/example/active',
		type: 'application/json',
		'plugin-type': 'plugin',
		text: JSON.stringify({
			tiddlers: {
				'$:/plugins/example/active/lib.js': {
					type: 'application/javascript',
					library: 'yes',
					text: 'window.__ACTIVE_LIB__ = true;',
				},
				'$:/plugins/example/active/head': {
					tags: '$:/tags/RawMarkup',
					text: '<meta name="x-test" content="1">',
				},
				'$:/plugins/example/active/wikified': {
					tags: '$:/tags/RawMarkupWikified/TopHead',
					text: '<style>body{}</style>',
				},
			},
		}),
	};
	assertEquals(pm.hasRawMarkupWikified(activePlugin), true);
	assertEquals(pm.hasRawMarkupWikified(disabledPlugin), false);

	const extracted = pm.extractBootArtifacts([
		disabledPlugin,
		{ title: '$:/config/Plugins/Disabled/$:/plugins/example/disabled-lib', text: 'yes' },
		activePlugin,
	]);
	assertEquals(extracted.libraryModules.map((m) => m.title), ['$:/plugins/example/active/lib.js']);
	assertEquals(extracted.rawMarkupItems.map((r) => r.title), ['$:/plugins/example/active/head']);
});

Deno.test('pushPluginSnapshot caps retention at 5 and computeRollbackDiff computes exact forward-revision diff', () => {
	let history: Array<Record<string, unknown>> = [];
	for (let i = 1; i <= 7; i++) {
		history = pm.pushPluginSnapshot(history, {
			reason: `step ${i}`,
			tiddlers: [{ title: `$:/plugins/ex/p${i}`, text: '{}' }],
			removedBaseTitles: i === 3 ? ['$:/themes/tiddlywiki/snowwhite'] : [],
			now: 1000 + i,
		});
	}
	assertEquals(history.length, 5);
	assertEquals(history[0].reason, 'step 3');
	assertEquals(history[4].reason, 'step 7');

	const diff = pm.computeRollbackDiff(
		[
			{ title: '$:/plugins/ex/p7', text: '{"v":7}' },
			{ title: '$:/plugins/ex/common', text: '{"v":2}' },
		],
		{
			tiddlers: [
				{ title: '$:/plugins/ex/p3', text: '{"v":3}' },
				{ title: '$:/plugins/ex/common', text: '{"v":1}' },
			],
			removedBaseTitles: ['$:/themes/tiddlywiki/snowwhite'],
		},
	);
	assertEquals(diff.toDelete, ['$:/plugins/ex/p7']);
	assertEquals(diff.toWrite.map((t) => t.title), ['$:/plugins/ex/p3', '$:/plugins/ex/common']);
	assertEquals(diff.removedBaseTitles, ['$:/themes/tiddlywiki/snowwhite']);
});
