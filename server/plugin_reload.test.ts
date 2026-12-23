import { assertEquals } from '@std/assert';
import tiddlywiki from 'tiddlywiki/boot/boot.js';

function setupTiddlyWiki() {
	Deno.env.set('TIDDLYWIKI_PLUGIN_PATH', 'output/plugins');
	Deno.env.set('TIDDLYWIKI_THEME_PATH', 'themes');
	const $tw = tiddlywiki.TiddlyWiki();
	$tw.boot.argv = ['.'];
	$tw.boot.boot();

	if ($tw.modules?.titles?.['$:/core/modules/upgraders/plugins.js']) {
		const pluginUpgrader = $tw.modules.execute('$:/core/modules/upgraders/plugins.js');
		const origUpgrade = pluginUpgrader.upgrade;
		if (typeof origUpgrade === 'function') {
			pluginUpgrader.upgrade = function (
				wiki: unknown,
				titles: string[],
				tiddlers: Record<string, Record<string, unknown>>,
			) {
				const origCheckVersions = $tw.utils.checkVersions;
				$tw.utils.checkVersions = (vA: string, vB: string) => $tw.utils.compareVersions(vA, vB) === 1;
				try {
					return origUpgrade.call(this, wiki, titles, tiddlers);
				} finally {
					$tw.utils.checkVersions = origCheckVersions;
				}
			};
		}
	}

	const origDoesPluginRequireReload = $tw.wiki.doesPluginRequireReload;
	$tw.wiki.doesPluginRequireReload = function (title: string) {
		if (title === '$:/temp/info-plugin' || (typeof title === 'string' && title.startsWith('$:/temp/'))) {
			return false;
		}
		const tiddler = this.getTiddler(title);
		if (tiddler && tiddler.fields.type === 'application/json' && tiddler.fields['plugin-type']) {
			if (tiddler.fields['plugin-type'] === 'import' || tiddler.fields['plugin-type'] === 'info') {
				return false;
			}
			return true;
		}
		if (tiddler && tiddler.fields.type === 'application/javascript' && tiddler.fields['module-type']) {
			if (tiddler.fields['module-type'] === 'pwa-watcher') {
				return false;
			}
			return true;
		}
		return origDoesPluginRequireReload ? origDoesPluginRequireReload.call(this, title) : false;
	};

	$tw.wiki.doesPluginInfoRequireReload = (x: Record<string, unknown> | null) => {
		if (!x || typeof x !== 'object' || !('tiddlers' in x)) return false;
		if (x['plugin-type'] === 'import' || x['plugin-type'] === 'info') return false;
		return true;
	};

	return $tw;
}

Deno.test('Plugin Reload Detection: $:/temp/info-plugin updates do NOT trigger reload warning', async () => {
	const $tw = setupTiddlyWiki();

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

	// 4. Real plugin addition triggers reload warning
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
	const $tw = setupTiddlyWiki();

	// 1. Theme tiddler triggers reload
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

	// 4. Deleting a real plugin triggers reload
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

Deno.test('Plugin Upgrade Flow: same-version plugin re-import is allowed while older version is blocked', () => {
	const $tw = setupTiddlyWiki();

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
	const $tw = setupTiddlyWiki();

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
