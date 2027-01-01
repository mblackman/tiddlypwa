import { assert, assertEquals } from '@std/assert';

function readPluginFile(name: string): string {
	return Deno.readTextFileSync(`./plugins/tiddlypwa/${name}`);
}

Deno.test('Control Panel settings expose 7 consolidated tabs in deterministic order', () => {
	const expectedTabs = [
		{ file: 'config-sync.tid', caption: 'Sync', after: null },
		{ file: 'config-devices.tid', caption: 'Devices', after: '$:/plugins/mblackman/tiddlypwa/config-sync' },
		{
			file: 'config-crypto.tid',
			caption: 'Security & Lock',
			after: '$:/plugins/mblackman/tiddlypwa/config-devices',
		},
		{
			file: 'config-push.tid',
			caption: 'Notifications & App',
			after: '$:/plugins/mblackman/tiddlypwa/config-crypto',
		},
		{
			file: 'config-capture.tid',
			caption: 'Capture & Share',
			after: '$:/plugins/mblackman/tiddlypwa/config-push',
		},
		{
			file: 'config-storage.tid',
			caption: 'Storage & Trash',
			after: '$:/plugins/mblackman/tiddlypwa/config-capture',
		},
		{
			file: 'config-plugins.tid',
			caption: 'Plugins',
			after: '$:/plugins/mblackman/tiddlypwa/config-storage',
		},
	];

	for (const tab of expectedTabs) {
		const src = readPluginFile(tab.file);
		assert(
			src.includes('tags: $:/tags/ControlPanel/TiddlyPWA'),
			`${tab.file} must be tagged $:/tags/ControlPanel/TiddlyPWA`,
		);
		assert(src.includes(`caption: ${tab.caption}`), `${tab.file} must have caption: ${tab.caption}`);
		if (tab.after) {
			assert(src.includes(`list-after: ${tab.after}`), `${tab.file} must chain list-after: ${tab.after}`);
		}
		assertEquals(src.includes('\u2014'), false, `${tab.file} must not contain em-dashes`);
	}

	const consolidatedSubTemplates = ['config-pair.tid', 'config-conflicts.tid', 'config-trash.tid'];
	for (const sub of consolidatedSubTemplates) {
		const src = readPluginFile(sub);
		assertEquals(
			src.includes('$:/tags/ControlPanel/TiddlyPWA'),
			false,
			`${sub} must not render as a top-level Control Panel sub-tab`,
		);
		assertEquals(src.includes('\u2014'), false, `${sub} must not contain em-dashes`);
	}

	const configRoot = readPluginFile('config.tid');
	assert(configRoot.includes('default="$:/plugins/mblackman/tiddlypwa/config-sync"'));
	assert(configRoot.includes('explicitState="$:/state/tab--84302341"'));
});

Deno.test('Consolidated settings preserve config keys, widget messages, and transclusions', () => {
	const syncSrc = readPluginFile('config-sync.tid');
	assert(syncSrc.includes('$:/plugins/mblackman/tiddlypwa/config-conflicts'));
	assert(syncSrc.includes('$:/plugins/mblackman/tiddlypwa/sync-status'));
	assert(syncSrc.includes('$:/config/TiddlyPWA/RealtimeSync'));
	assert(syncSrc.includes('tiddlypwa-add-sync-server'));
	assert(syncSrc.includes('tiddlypwa-delete-sync-server'));

	const devicesSrc = readPluginFile('config-devices.tid');
	assert(devicesSrc.includes('$:/plugins/mblackman/tiddlypwa/config-pair'));
	assert(devicesSrc.includes('tiddlypwa-device-rename'));
	assert(devicesSrc.includes('tiddlypwa-devices-refresh'));
	assert(devicesSrc.includes('tiddlypwa-device-revoke'));
	assertEquals(
		devicesSrc.includes('tiddlypwa-device-toggle-require-auth'),
		false,
		'config-devices.tid must not expose removed device policy toggle',
	);

	const cryptoSrc = readPluginFile('config-crypto.tid');
	for (
		const key of [
			'$:/config/TiddlyPWA/AutoLockIdleMinutes',
			'$:/config/TiddlyPWA/AutoLockOnBackgroundSeconds',
			'$:/config/TiddlyPWA/PrivacyVeilEnabled',
			'$:/config/TiddlyPWA/PrivacyVeilOnBlur',
			'tiddlypwa-enable-biometrics',
			'tiddlypwa-confirm-biometrics-step2',
			'tiddlypwa-disable-biometrics',
			'tiddlypwa-remove-prf-slot',
			'tiddlypwa-lock-now',
			'tiddlypwa-rotate-passphrase',
			'tiddlypwa-generate-recovery-key',
			'tiddlypwa-remember',
			'tiddlypwa-forget',
		]
	) {
		assert(cryptoSrc.includes(key), `config-crypto.tid missing ${key}`);
	}
	assert(
		cryptoSrc.includes('<$reveal type="nomatch" state="$:/status/TiddlyPWAEncryptionVersion" text="v2" tag="div">'),
		'config-crypto.tid must hide v1-only options when on v2',
	);
	assert(
		cryptoSrc.includes('data-testid="crypto-v1-details"'),
		'config-crypto.tid must gate v1 encryption format and salt section',
	);

	const pushSrc = readPluginFile('config-push.tid');
	for (
		const key of [
			'tiddlypwa-enable-push',
			'tiddlypwa-test-push',
			'tiddlypwa-disable-push',
			'$:/config/TiddlyPWA/BadgeEnabled',
			'$:/config/TiddlyPWA/BadgeIncludeUnsynced',
			'$:/state/TiddlyPWA/WakeLockPinned',
			'<$tiddlypwa-push-rules/>',
			'tiddlypwa-refresh-watchers',
			'tiddlypwa-run-watcher',
		]
	) {
		assert(pushSrc.includes(key), `config-push.tid missing ${key}`);
	}

	const captureSrc = readPluginFile('config-capture.tid');
	for (
		const key of [
			'$:/config/TiddlyPWA/Capture/AllowLockedCapture',
			'$:/config/TiddlyPWA/Capture/Mode',
			'$:/config/TiddlyPWA/Capture/DefaultTags',
			'$:/config/TiddlyPWA/Capture/TitleTemplate',
			'$:/config/TiddlyPWA/Capture/JournalFormat',
		]
	) {
		assert(captureSrc.includes(key), `config-capture.tid missing ${key}`);
	}

	const storageSrc = readPluginFile('config-storage.tid');
	for (
		const key of [
			'<$tiddlypwa-storage-stats/>',
			'$:/plugins/mblackman/tiddlypwa/config-trash',
			'tiddlypwa-enable-persistence',
			'tiddlypwa-drop-db',
		]
	) {
		assert(storageSrc.includes(key), `config-storage.tid missing ${key}`);
	}

	const mainSrc = Deno.readTextFileSync('./output/plugins/tiddlypwa/main.js');
	assert(
		/text:\s*['"]\$:\/plugins\/mblackman\/tiddlypwa\/config-sync['"]/.test(mainSrc),
		'openConflictsView() must select config-sync where conflicts are surfaced',
	);
	const pluginsSrc = readPluginFile('config-plugins.tid');
	for (
		const key of [
			'tiddlypwa-reload-plugins',
			'tiddlypwa-toggle-plugin-disabled',
			'tiddlypwa-restore-bundled-plugin',
			'tiddlypwa-rollback-plugin-snapshot',
			'tiddlypwa-open-safe-mode',
			'$:/status/TiddlyPWAPluginSnapshots',
			'$:/status/TiddlyPWARemovedBundledPlugins',
			'$:/status/TiddlyPWARawMarkupWikifiedPlugins',
		]
	) {
		assert(pluginsSrc.includes(key), `config-plugins.tid missing ${key}`);
	}
	assertEquals(pluginsSrc.includes('\u2014'), false, 'config-plugins.tid must not contain em-dashes');

	const pairBannerSrc = readPluginFile('banner-device-pairing.tid');
	assert(pairBannerSrc.includes('tags: $:/tags/PageTemplate'));
	assert(pairBannerSrc.includes('$:/status/TiddlyPWADeviceReenrollRequired'));
	assert(pairBannerSrc.includes('tiddlypwa-open-devices'));
	assertEquals(pairBannerSrc.includes('\u2014'), false, 'banner-device-pairing.tid must not contain em-dashes');

	const pairReqBannerSrc = readPluginFile('banner-pair-request.tid');
	assert(pairReqBannerSrc.includes('tags: $:/tags/PageTemplate'));
	assert(pairReqBannerSrc.includes('$:/status/TiddlyPWAPairStatus'));
	assert(pairReqBannerSrc.includes('tiddlypwa-open-devices'));
	assert(pairReqBannerSrc.includes('<$text text={{$:/temp/TiddlyPWAPairClaimDevice}}/>'));
	assertEquals(pairReqBannerSrc.includes('\u2014'), false, 'banner-pair-request.tid must not contain em-dashes');

	const pairSrc = readPluginFile('config-pair.tid');
	assert(pairSrc.includes('tiddlypwa-pair-copy-link'));
	assert(pairSrc.includes('tiddlypwa-self-pair-start'));
	assert(pairSrc.includes('tiddlypwa-self-pair-ticket'));
	assert(pairSrc.includes('$:/temp/TiddlyPWAPairDeviceName'));
	assert(pairSrc.includes('<$text text={{$:/temp/TiddlyPWAPairClaimDevice}}/>'));
	assertEquals(pairSrc.includes('\u2014'), false, 'config-pair.tid must not contain em-dashes');
});

Deno.test('save-dialog-export strips TiddlyPWA and web-app-manifest plugins from single-file exports', () => {
	const exportSrc = readPluginFile('save-dialog-export.tid');
	assert(exportSrc.includes('-[prefix[$:/plugins/mblackman/tiddlypwa]]'));
	assert(exportSrc.includes('-[prefix[$:/plugins/mblackman/web-app-manifest]]'));
	assert(exportSrc.includes('-[prefix[$:/plugins/valpackett/tiddlypwa]]'));
	assert(exportSrc.includes('-[prefix[$:/plugins/valpackett/web-app-manifest]]'));
});
