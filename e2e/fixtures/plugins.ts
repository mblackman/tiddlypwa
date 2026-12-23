/**
 * Deterministic TiddlyWiki plugin fixtures for cross-browser E2E testing.
 */

export function makeJsProbePlugin(version: string): Record<string, unknown> {
	return {
		title: '$:/plugins/e2e/js-probe',
		type: 'application/json',
		'plugin-type': 'plugin',
		version,
		description: `E2E JS probe plugin v${version}`,
		text: JSON.stringify({
			tiddlers: {
				'$:/plugins/e2e/js-probe/startup.js': {
					title: '$:/plugins/e2e/js-probe/startup.js',
					type: 'application/javascript',
					'module-type': 'startup',
					text: `exports.name="e2e-js-probe";exports.synchronous=true;exports.startup=function(){` +
						`var prev=window.__e2eJsProbe;window.__e2eJsProbe={version:${
							JSON.stringify(version)
						},bootCount:(prev&&prev.bootCount?prev.bootCount:0)+1};` +
						`$tw.wiki.addTiddler({title:"$:/temp/e2e/js-probe-active",text:${JSON.stringify(version)}});};`,
				},
				'$:/plugins/e2e/js-probe/macro.js': {
					title: '$:/plugins/e2e/js-probe/macro.js',
					type: 'application/javascript',
					'module-type': 'macro',
					text: `exports.name="e2e-js-probe";exports.params=[];exports.run=function(){return ${
						JSON.stringify(`js-probe-v${version}`)
					};};`,
				},
			},
		}),
	};
}

export const TEST_JS_PLUGIN_V1 = makeJsProbePlugin('1.0.0');
export const TEST_JS_PLUGIN_V2 = makeJsProbePlugin('1.1.0');

export const TEST_UI_PLUGIN: Record<string, unknown> = {
	title: '$:/plugins/e2e/ui-probe',
	type: 'application/json',
	'plugin-type': 'plugin',
	version: '1.0.0',
	description: 'E2E Tier 1 pure WikiText/CSS UI plugin',
	text: JSON.stringify({
		tiddlers: {
			'$:/plugins/e2e/ui-probe/banner': {
				title: '$:/plugins/e2e/ui-probe/banner',
				tags: '$:/tags/AboveStory',
				text: '<div data-testid="e2e-ui-probe" class="e2e-ui-probe-box">UI Plugin Active</div>',
			},
			'$:/plugins/e2e/ui-probe/styles': {
				title: '$:/plugins/e2e/ui-probe/styles',
				tags: '$:/tags/Stylesheet',
				text: '.e2e-ui-probe-box { padding: 4px 8px; border: 1px solid #2a5a9e; }',
			},
		},
	}),
};

export const TEST_LIB_JS: Record<string, unknown> = {
	title: '$:/plugins/e2e/lib.js',
	type: 'application/javascript',
	library: 'yes',
	text: 'window.__e2eLibLoaded = true;',
};

export const TEST_CRASH_JS_PLUGIN: Record<string, unknown> = {
	title: '$:/plugins/e2e/crash-probe.js',
	type: 'application/javascript',
	library: 'yes',
	text:
		'if (window.$tw && window.$tw.boot) { window.$tw.boot.boot = function() { throw new Error("E2E_SIMULATED_BOOT_CRASH"); }; } ' +
		'throw new Error("E2E_SIMULATED_BOOT_CRASH");',
};
