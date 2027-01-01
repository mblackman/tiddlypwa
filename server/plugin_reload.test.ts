import { assertEquals } from '@std/assert';
import tiddlywiki from 'tiddlywiki/boot/boot.js';
import { installTw5CorePatches, type PluginManagerClassifier, type Tw5Global } from '../src/client/tw5/tw5-bridge.ts';
import * as pluginManager from '../src/client/shared/plugin_manager.ts';

function setupTiddlyWiki(classifier: PluginManagerClassifier | null = null) {
	Deno.env.set('TIDDLYWIKI_PLUGIN_PATH', 'output/plugins');
	const $tw = tiddlywiki.TiddlyWiki();
	$tw.boot.argv = ['.'];
	$tw.boot.boot();

	installTw5CorePatches($tw as unknown as Tw5Global, {
		requireFn: (id: string) => $tw.modules.execute(id),
		pluginManager: classifier,
	});

	return $tw;
}

Deno.test('Plugin Reload Detection: $:/temp/info-plugin updates do NOT trigger reload warning', async () => {
	const $tw = setupTiddlyWiki(null);

	// Reset status tiddler to "no" as core startup does
	$tw.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'no' });
	assertEquals($tw.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'no');

	// 1. Simulate dimensions.js / mediaquerytracker.js updating $:/temp/info-plugin
	$tw.wiki.addTiddler(
		new $tw.Tiddler({
			title: '$:/temp/info-plugin',
			type: 'application/json',
			'plugin-type': 'info',
			text: JSON.stringify({ tiddlers: { '$:/info/browser/window/width': { text: '1920' } } }),
		}),
	);

	await new Promise((r) => setTimeout(r, 60));
	assertEquals($tw.wiki.doesPluginRequireReload('$:/temp/info-plugin'), false);
	assertEquals($tw.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'no');

	// 2. Normal content tiddlers do not trigger reload
	$tw.wiki.addTiddler(new $tw.Tiddler({ title: 'MyNote', text: 'Hello World' }));
	await new Promise((r) => setTimeout(r, 60));
	assertEquals($tw.wiki.doesPluginRequireReload('MyNote'), false);
	assertEquals($tw.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'no');

	// 3. Import payloads (plugin-type: import) do not trigger reload
	$tw.wiki.addTiddler(
		new $tw.Tiddler({
			title: '$:/Import',
			type: 'application/json',
			'plugin-type': 'import',
			text: JSON.stringify({ tiddlers: {} }),
		}),
	);
	await new Promise((r) => setTimeout(r, 60));
	assertEquals($tw.wiki.doesPluginRequireReload('$:/Import'), false);
	assertEquals($tw.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'no');

	// 3.5. Server-side pwa-watcher JS tiddlers do NOT trigger reload
	$tw.wiki.addTiddler(
		new $tw.Tiddler({
			title: '$:/config/push-test/hn-rss-watcher.js',
			type: 'application/javascript',
			'module-type': 'pwa-watcher',
			text: 'export async function evaluate() { return []; }',
		}),
	);
	await new Promise((r) => setTimeout(r, 60));
	assertEquals($tw.wiki.doesPluginRequireReload('$:/config/push-test/hn-rss-watcher.js'), false);
	assertEquals($tw.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'no');

	// 4. Real plugin addition triggers reload warning when no live classifier is provided
	$tw.wiki.addTiddler(
		new $tw.Tiddler({
			title: '$:/plugins/example/testplugin',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: JSON.stringify({ tiddlers: { '$:/plugins/example/testplugin/readme': { text: 'Readme' } } }),
		}),
	);
	await new Promise((r) => setTimeout(r, 60));
	assertEquals($tw.wiki.doesPluginRequireReload('$:/plugins/example/testplugin'), true);
	assertEquals($tw.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'yes');
});

Deno.test('Plugin Reload Detection: Themes, JS modules, and plugin deletions trigger reload warning', async () => {
	const $tw = setupTiddlyWiki(null);

	// 1. Theme tiddler triggers reload when no live classifier is provided
	const themeTid = new $tw.Tiddler({
		title: '$:/themes/example/cooltheme',
		type: 'application/json',
		'plugin-type': 'theme',
		text: JSON.stringify({ tiddlers: {} }),
	});
	$tw.wiki.addTiddler(themeTid);
	assertEquals($tw.wiki.doesPluginRequireReload('$:/themes/example/cooltheme'), true);

	// 2. Standalone JS module triggers reload
	const jsModTid = new $tw.Tiddler({
		title: '$:/my-widget.js',
		type: 'application/javascript',
		'module-type': 'widget',
		text: 'exports.name = "mywidget";',
	});
	$tw.wiki.addTiddler(jsModTid);
	assertEquals($tw.wiki.doesPluginRequireReload('$:/my-widget.js'), true);

	// 3. Deleting $:/temp/info-plugin does NOT trigger reload
	assertEquals($tw.wiki.doesPluginRequireReload('$:/temp/info-plugin'), false);

	// 4. Disabling a plugin via $:/config/Plugins/Disabled/ requires reload
	assertEquals($tw.wiki.doesPluginRequireReload('$:/config/Plugins/Disabled/$:/plugins/example/test'), true);

	// 5. Deleting a real plugin triggers reload
	const realPlugin = new $tw.Tiddler({
		title: '$:/plugins/test/installed',
		type: 'application/json',
		'plugin-type': 'plugin',
		text: JSON.stringify({ tiddlers: { '$:/plugins/test/installed/file': { text: '123' } } }),
	});
	$tw.wiki.addTiddler(realPlugin);
	$tw.wiki.readPluginInfo(['$:/plugins/test/installed']);
	$tw.wiki.registerPluginTiddlers('plugin', ['$:/plugins/test/installed']);
	$tw.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'no' });

	$tw.wiki.deleteTiddler('$:/plugins/test/installed');
	await new Promise((r) => setTimeout(r, 60));
	assertEquals($tw.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange'), 'yes');
});

Deno.test('Plugin Reload Detection: Real pluginManager classifier separates tier1-live from tier2-boot', () => {
	const $tw = setupTiddlyWiki(pluginManager);

	// Pure WikiText UI plugin is tier1-live (no reload required)
	$tw.wiki.addTiddler(
		new $tw.Tiddler({
			title: '$:/plugins/example/liveui',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/example/liveui/styles': { text: '.foo { color: red; }', tags: '$:/tags/Stylesheet' },
				},
			}),
		}),
	);
	assertEquals($tw.wiki.doesPluginRequireReload('$:/plugins/example/liveui'), false);

	// Plugin containing a JS module is tier2-boot (reload required)
	$tw.wiki.addTiddler(
		new $tw.Tiddler({
			title: '$:/plugins/example/bootjs',
			type: 'application/json',
			'plugin-type': 'plugin',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/example/bootjs/widget.js': {
						type: 'application/javascript',
						'module-type': 'widget',
						text: 'exports.name = "bootjs";',
					},
				},
			}),
		}),
	);
	assertEquals($tw.wiki.doesPluginRequireReload('$:/plugins/example/bootjs'), true);

	// doesPluginInfoRequireReload mirrors the same classification
	assertEquals(
		$tw.wiki.doesPluginInfoRequireReload({
			'plugin-type': 'plugin',
			tiddlers: { '$:/plugins/example/liveui/styles': { text: '.a{}', tags: '$:/tags/Stylesheet' } },
		}),
		false,
	);
	assertEquals(
		$tw.wiki.doesPluginInfoRequireReload({
			'plugin-type': 'plugin',
			tiddlers: {
				'$:/plugins/example/bootraw/head': { tags: '$:/tags/RawMarkup', text: '<!-- raw -->' },
			},
		}),
		true,
	);
});

Deno.test('Plugin Upgrade Flow: same-version plugin re-import is allowed while older version is blocked', () => {
	const $tw = setupTiddlyWiki(pluginManager);

	const existingPlugin = $tw.wiki.getTiddler('$:/plugins/mblackman/tiddlypwa');
	const currentVersion = existingPlugin.fields.version;

	// 1. Re-importing same version (e.g. rebuilt plugin during development/hotfix) is NOT suppressed
	const sameVerMap: Record<string, Record<string, unknown>> = {
		'$:/plugins/mblackman/tiddlypwa': {
			...existingPlugin.fields,
			version: currentVersion,
			text: JSON.stringify({ tiddlers: { '$:/plugins/mblackman/tiddlypwa/readme': { text: 'Updated same version' } } }),
		},
	};
	const msgsSame = $tw.wiki.invokeUpgraders(['$:/plugins/mblackman/tiddlypwa'], sameVerMap);
	assertEquals(Object.keys(sameVerMap['$:/plugins/mblackman/tiddlypwa']).length > 0, true);
	assertEquals(msgsSame['$:/plugins/mblackman/tiddlypwa'].includes('Blocked'), false);

	// 2. Importing an older version IS suppressed
	const olderVerMap: Record<string, Record<string, unknown>> = {
		'$:/plugins/mblackman/tiddlypwa': {
			...existingPlugin.fields,
			version: '0.0.1',
			text: JSON.stringify({ tiddlers: {} }),
		},
	};
	const msgsOlder = $tw.wiki.invokeUpgraders(['$:/plugins/mblackman/tiddlypwa'], olderVerMap);
	assertEquals(Object.keys(olderVerMap['$:/plugins/mblackman/tiddlypwa']).length, 0);
	assertEquals(msgsOlder['$:/plugins/mblackman/tiddlypwa'].includes('Blocked'), true);
});

Deno.test('Plugin Deletion Flow: unregisterPluginTiddlers removes deleted plugin shadows before first render', () => {
	const $tw = setupTiddlyWiki(pluginManager);

	// 1. Install a plugin with a shadow tiddler and RawMarkup injection
	const customPluginTitle = '$:/plugins/test/deleteme';
	$tw.wiki.addTiddler(
		new $tw.Tiddler({
			title: customPluginTitle,
			type: 'application/json',
			'plugin-type': 'plugin',
			version: '1.0.0',
			text: JSON.stringify({
				tiddlers: {
					'$:/plugins/test/deleteme/readme': {
						title: '$:/plugins/test/deleteme/readme',
						text: 'DeleteMe Readme',
					},
					'$:/plugins/test/deleteme/rawmarkup': {
						title: '$:/plugins/test/deleteme/rawmarkup',
						tags: '$:/tags/RawMarkup',
						text: '<!-- DELETEME_RAW_MARKUP_MARKER -->',
					},
				},
			}),
		}),
	);

	// Unpack on install
	const prevInstall = $tw.wiki.unregisterPluginTiddlers(null);
	$tw.wiki.readPluginInfo(Array.from(new Set([...prevInstall, ...$tw.wiki.allTitles()])));
	$tw.wiki.registerPluginTiddlers();
	$tw.wiki.unpackPluginTiddlers();

	const publishFilter = $tw.wiki.getTiddlerText('$:/plugins/mblackman/tiddlypwa/app-filter');
	const htmlAfterInstall = $tw.wiki.renderTiddler('text/plain', '$:/core/save/all', { variables: { publishFilter } });
	assertEquals(htmlAfterInstall.includes('DELETEME_RAW_MARKUP_MARKER'), true);
	assertEquals($tw.wiki.isShadowTiddler('$:/plugins/test/deleteme/readme'), true);

	// 2. Delete the plugin tiddler and run the exact unpack sequence used by uploadAppWiki
	$tw.wiki.deleteTiddler(customPluginTitle);

	const prevDelete = $tw.wiki.unregisterPluginTiddlers(null);
	$tw.wiki.readPluginInfo(Array.from(new Set([...prevDelete, ...$tw.wiki.allTitles()])));
	$tw.wiki.registerPluginTiddlers();
	$tw.wiki.unpackPluginTiddlers();

	assertEquals($tw.wiki.isShadowTiddler('$:/plugins/test/deleteme/readme'), false);
	const htmlAfterDelete = $tw.wiki.renderTiddler('text/plain', '$:/core/save/all', { variables: { publishFilter } });
	assertEquals(htmlAfterDelete.includes('DELETEME_RAW_MARKUP_MARKER'), false);
	assertEquals(htmlAfterDelete.includes(customPluginTitle), false);
});

Deno.test('Single-file export publishFilter strips tiddlypwa and web-app-manifest plugins and manifest link', () => {
	const exportDialog = Deno.readTextFileSync('./plugins/tiddlypwa/save-dialog-export.tid');
	const match = exportDialog.match(/publishFilter="([^"]+)"/);
	assertEquals(Boolean(match), true, 'save-dialog-export.tid must declare a publishFilter');
	const publishFilter = match![1];

	const $tw = tiddlywiki.TiddlyWiki();
	$tw.boot.argv = ['output/build-wiki'];
	const prevPluginPath = Deno.env.get('TIDDLYWIKI_PLUGIN_PATH');
	Deno.env.set('TIDDLYWIKI_PLUGIN_PATH', 'output/plugins');
	try {
		$tw.boot.boot();
	} finally {
		if (prevPluginPath === undefined) {
			Deno.env.delete('TIDDLYWIKI_PLUGIN_PATH');
		} else {
			Deno.env.set('TIDDLYWIKI_PLUGIN_PATH', prevPluginPath);
		}
	}

	const exportedHtml = $tw.wiki.renderTiddler('text/plain', '$:/core/save/all', { variables: { publishFilter } });
	assertEquals(exportedHtml.includes('"$:/plugins/mblackman/tiddlypwa"'), false);
	assertEquals(exportedHtml.includes('$:/plugins/mblackman/web-app-manifest'), false);
	assertEquals(exportedHtml.includes('manifest.webmanifest'), false);
	assertEquals(exportedHtml.includes('window.$tw.boot.suppressBoot = true'), false);
	assertEquals(exportedHtml.includes('tiddlypwa-splash'), false);
});
