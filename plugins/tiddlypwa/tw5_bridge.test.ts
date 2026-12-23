/// <reference lib="dom" />
import { assert, assertEquals } from '@std/assert';
import TiddlyWikiModule from 'tiddlywiki';
import {
	clearTwLocationHash,
	clearTwUnloadTasks,
	installTw5CorePatches,
	isSafariNonStandalone,
	TW5_CORE_PATCH_INVENTORY,
	type Tw5Global,
	wrapSaverHandlerForDownloadHydration,
} from '../../src/client/tw5/tw5-bridge.ts';
import * as pluginManager from '../../src/client/shared/plugin_manager.ts';

function bootFreshTw5(): Tw5Global {
	const $tw = (TiddlyWikiModule as unknown as { TiddlyWiki: () => Record<string, unknown> }).TiddlyWiki();
	$tw.boot = ($tw.boot as Record<string, unknown>) || {};
	($tw.boot as Record<string, unknown>).argv = ['--clearpassword'];
	($tw.boot as { boot: () => void }).boot();
	return $tw as unknown as Tw5Global;
}

Deno.test('TW5 5.4.1 contract: every monkey-patched core symbol and module exists with expected signature', () => {
	const $tw = bootFreshTw5();

	assert(TW5_CORE_PATCH_INVENTORY.length >= 10);

	// 1. Core version extraction & version property
	assertEquals(typeof $tw.utils.extractVersionInfo, 'function');
	assertEquals(typeof $tw.version, 'string');
	assert($tw.wiki.getTiddler('$:/core') !== undefined, '$:/core tiddler must exist');

	// 2. Plugin upgrader module & version comparison helpers
	assert($tw.modules?.titles?.['$:/core/modules/upgraders/plugins.js'] !== undefined);
	assertEquals(typeof $tw.utils.checkVersions, 'function');
	assertEquals(typeof $tw.utils.compareVersions, 'function');
	const upgraderMod = ($tw.modules as unknown as { execute: (title: string) => { upgrade?: unknown } })
		.execute('$:/core/modules/upgraders/plugins.js');
	assertEquals(typeof upgraderMod.upgrade, 'function');

	// 3. Plugin reload classification hooks on Wiki
	assertEquals(typeof $tw.wiki.doesPluginRequireReload, 'function');
	assertEquals(typeof $tw.wiki.doesPluginInfoRequireReload, 'function');

	// 4. Syncer module exports (isDirty, storeTiddler, syncFromServer, processTaskQueue)
	assert($tw.modules?.titles?.['$:/core/modules/syncer.js'] !== undefined);
	const syncerMod =
		($tw.modules as unknown as { execute: (title: string) => { Syncer?: { prototype: Record<string, unknown> } } })
			.execute('$:/core/modules/syncer.js');
	assertEquals(typeof syncerMod.Syncer?.prototype.isDirty, 'function');
	assertEquals(typeof syncerMod.Syncer?.prototype.storeTiddler, 'function');
	assertEquals(typeof syncerMod.Syncer?.prototype.syncFromServer, 'function');
	assertEquals(typeof syncerMod.Syncer?.prototype.processTaskQueue, 'function');

	// 5. SaverHandler & Story & contentTypeInfo
	assert($tw.modules?.titles?.['$:/core/modules/saver-handler.js'] !== undefined);
	const saverMod = ($tw.modules as unknown as {
		execute: (title: string) => { SaverHandler?: { prototype: Record<string, unknown> } };
	}).execute('$:/core/modules/saver-handler.js');
	assertEquals(typeof saverMod.SaverHandler?.prototype.saveWiki, 'function');

	assert($tw.modules?.titles?.['$:/core/modules/story.js'] !== undefined);
	const storyMod =
		($tw.modules as unknown as { execute: (title: string) => { Story?: { prototype: Record<string, unknown> } } })
			.execute('$:/core/modules/story.js');
	assertEquals(typeof storyMod.Story?.prototype.navigateTiddler, 'function');
	assertEquals($tw.config?.contentTypeInfo?.['image/png']?.encoding, 'base64');

	// 6. Verify installTw5CorePatches works cleanly against real TW5 5.4.1
	installTw5CorePatches($tw, {
		requireFn: (id: string) => ($tw.modules as unknown as { execute: (t: string) => unknown }).execute(id),
		pluginManager,
	});

	assertEquals($tw.version, String($tw.wiki.getTiddler('$:/core')?.fields?.version || ''));

	// Same-version plugin upgrader patch: upgrading a plugin with identical version must NOT be rejected
	const patchedUpgrader = ($tw.modules as unknown as {
		execute: (title: string) => {
			upgrade: (
				wiki: Tw5Global['wiki'],
				titles: string[],
				tiddlers: Record<string, Record<string, unknown>>,
			) => Record<string, string>;
		};
	}).execute('$:/core/modules/upgraders/plugins.js');

	$tw.wiki.addTiddler({
		title: '$:/plugins/test/sample',
		type: 'application/json',
		'plugin-type': 'plugin',
		version: '1.2.3',
		text: JSON.stringify({ tiddlers: { '$:/plugins/test/sample/readme': { text: 'v1' } } }),
	});
	const incoming: Record<string, Record<string, unknown>> = {
		'$:/plugins/test/sample': {
			title: '$:/plugins/test/sample',
			type: 'application/json',
			'plugin-type': 'plugin',
			version: '1.2.3',
			text: JSON.stringify({ tiddlers: { '$:/plugins/test/sample/readme': { text: 'v1-reimport' } } }),
		},
	};
	const messages = patchedUpgrader.upgrade($tw.wiki, ['$:/plugins/test/sample'], incoming);
	assertEquals(messages['$:/plugins/test/sample'], '', 'Same-version plugin re-import should be allowed');

	const olderIncoming: Record<string, Record<string, unknown>> = {
		'$:/plugins/test/sample': {
			title: '$:/plugins/test/sample',
			type: 'application/json',
			'plugin-type': 'plugin',
			version: '1.0.0',
			text: JSON.stringify({ tiddlers: { '$:/plugins/test/sample/readme': { text: 'v1-older' } } }),
		},
	};
	const olderMessages = patchedUpgrader.upgrade($tw.wiki, ['$:/plugins/test/sample'], olderIncoming);
	assert(
		typeof olderMessages['$:/plugins/test/sample'] === 'string' && olderMessages['$:/plugins/test/sample'].length > 0,
		'Older-version plugin import should still be blocked',
	);

	// Dual-tier reload classifier: tier1 pure wikitext -> false, tier2 JS module -> true
	$tw.wiki.addTiddler({
		title: '$:/plugins/test/ui-only',
		type: 'application/json',
		'plugin-type': 'plugin',
		text: JSON.stringify({
			tiddlers: { '$:/plugins/test/ui-only/view': { title: '$:/plugins/test/ui-only/view', text: 'Hello' } },
		}),
	});
	$tw.wiki.addTiddler({
		title: '$:/plugins/test/js-boot',
		type: 'application/json',
		'plugin-type': 'plugin',
		text: JSON.stringify({
			tiddlers: {
				'$:/plugins/test/js-boot/mod.js': {
					title: '$:/plugins/test/js-boot/mod.js',
					type: 'application/javascript',
					'module-type': 'macro',
					text: 'exports.name = "x";',
				},
			},
		}),
	});
	assertEquals($tw.wiki.doesPluginRequireReload?.('$:/plugins/test/ui-only'), false);
	assertEquals($tw.wiki.doesPluginRequireReload?.('$:/plugins/test/js-boot'), true);
	assertEquals($tw.wiki.doesPluginRequireReload?.('$:/temp/info-plugin'), false);

	// Syncer unloadTasks + locationHash + saverHandler wrapper
	$tw.unloadTasks = [() => {}];
	clearTwUnloadTasks($tw);
	assertEquals($tw.unloadTasks.length, 0);

	$tw.wiki.addTiddler({ title: '$:/info/url/hash', text: '#token=secret' });
	clearTwLocationHash($tw);
	assertEquals($tw.locationHash, '#');
	assertEquals($tw.wiki.getTiddlerText('$:/info/url/hash'), '');

	let hydratedDownloadCalled = false;
	$tw.saverHandler = {
		saveWiki: () => {
			hydratedDownloadCalled = true;
			return 'ok';
		},
	};
	const wrapped = wrapSaverHandlerForDownloadHydration($tw, $tw.wiki, {
		isSkinny: () => false,
		hydrateAllSkinnyBlobs: () => Promise.resolve(),
		hydrateWikiBlobsTemporarily: (fn) => fn(),
	});
	assertEquals(wrapped, true);
	$tw.saverHandler.saveWiki?.({ method: 'download' });
	assertEquals(hydratedDownloadCalled, true);
});

Deno.test('isSafariNonStandalone detects Safari/iOS non-standalone and excludes Chrome/Firefox/standalone PWA', () => {
	const safariUa =
		'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
	const chromeUa =
		'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
	const firefoxUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:131.0) Gecko/20100101 Firefox/131.0';

	assertEquals(isSafariNonStandalone({ userAgent: safariUa, standalone: false }, {}), true);
	assertEquals(isSafariNonStandalone({ userAgent: safariUa, standalone: true }, {}), false);
	assertEquals(
		isSafariNonStandalone(
			{ userAgent: safariUa, standalone: false },
			{ matchMedia: (q) => ({ matches: q.includes('standalone') }) },
		),
		false,
	);
	assertEquals(isSafariNonStandalone({ userAgent: chromeUa }, {}), false);
	assertEquals(isSafariNonStandalone({ userAgent: firefoxUa }, {}), false);
});
