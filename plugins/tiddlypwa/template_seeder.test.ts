/// <reference lib="dom" />
import { assert, assertEquals } from '@std/assert';
import { applyPendingWikiSeed } from '../../src/client/plugins/template-seeder.ts';
import type { PwaStorageHost } from '../../src/client/shared/runtime.ts';
import { setTw, type Tw5Runtime } from '../../src/client/shared/runtime.ts';

Deno.test('applyPendingWikiSeed encrypts tiddlers, unpacks Tier 1 themes/plugins with null type, mirrors Tier 2 boot plugins, and consumes seed', async () => {
	const addedToWiki: Array<Record<string, unknown>> = [];
	const savedToIdb: string[] = [];
	const mirroredBoot: string[] = [];
	const snapshots: string[] = [];
	const rpcCalls: Array<Record<string, unknown>> = [];
	let registeredPluginType: string | null | undefined = 'unset';
	let registeredTitles: string[] = [];
	let unpacked = false;
	let openedStartupStory = false;
	let reflectedSplash = false;

	const wikiMap = new Map<string, Record<string, unknown>>();

	const mockTw = {
		Tiddler: class {
			fields: Record<string, unknown>;
			constructor(fields: Record<string, unknown>) {
				this.fields = { ...fields };
			}
			getFieldString(k: string): string {
				return this.fields[k] === undefined ? '' : String(this.fields[k]);
			}
		},
		syncer: {
			storeTiddler(fields: Record<string, unknown>) {
				const title = String(fields.title || '');
				wikiMap.set(title, fields);
				addedToWiki.push(fields);
			},
		},
	} as unknown as Tw5Runtime;
	setTw(mockTw);

	try {
		const host = {
			db: {} as IDBDatabase,
			enckeys: [{} as CryptoKey],
			modal: {
				setProgress: () => {},
			},
			wiki: {
				addTiddler(fields: Record<string, unknown>) {
					const title = String(fields.title || '');
					wikiMap.set(title, fields);
				},
				getTiddlerText(title: string, def = '') {
					const tid = wikiMap.get(title);
					return tid && typeof tid.text === 'string' ? tid.text : def;
				},
				readPluginInfo: () => {},
				registerPluginTiddlers: (pluginType: string | null, titles?: string[]) => {
					registeredPluginType = pluginType;
					registeredTitles = titles ?? [];
				},
				unpackPluginTiddlers: () => {
					unpacked = true;
				},
			},
			rpcToServer: (_server: unknown, payload: Record<string, unknown>) => {
				rpcCalls.push(payload);
				if (payload.op === 'get_wiki_seed') {
					return Promise.resolve({
						hasSeed: true,
						templateName: 'Acme Base',
						sha256: 'abc123',
						tiddlers: [
							// Protected plugin should be skipped defensively
							{ title: '$:/core', type: 'application/json', 'plugin-type': 'plugin', text: '{}' },
							{ title: '$:/DefaultTiddlers', text: 'Welcome' },
							{ title: 'Welcome', text: 'Hello from template' },
							{
								title: '$:/themes/acme/minimal',
								type: 'application/json',
								'plugin-type': 'theme',
								text: JSON.stringify({
									tiddlers: {
										'$:/themes/acme/minimal/style.css': { tags: '$:/tags/Stylesheet', text: 'body{}' },
									},
								}),
							},
							{
								title: '$:/plugins/acme/bootjs',
								type: 'application/json',
								'plugin-type': 'plugin',
								text: JSON.stringify({
									tiddlers: {
										'$:/plugins/acme/bootjs/init.js': {
											type: 'application/javascript',
											'module-type': 'startup',
											text: 'exports.startup = function() {};',
										},
									},
								}),
							},
						],
					});
				}
				if (payload.op === 'consume_wiki_seed') {
					return Promise.resolve({ ok: true, consumed: true });
				}
				return Promise.resolve({});
			},
			_saveTiddler: (tid: { fields: Record<string, unknown> }) => {
				const title = String(tid.fields.title || '');
				savedToIdb.push(title);
				return Promise.resolve({
					thash: new Uint8Array(32),
					iv: new Uint8Array(12),
					ct: new Uint8Array(16),
				});
			},
			mirrorBootPluginRecord: (_rec: unknown, title?: string) => {
				if (title) mirroredBoot.push(title);
				return Promise.resolve();
			},
			capturePluginSnapshot: (reason: string) => {
				snapshots.push(reason);
				return Promise.resolve();
			},
			openStartupStory: () => {
				openedStartupStory = true;
			},
			reflectSplashCache: () => {
				reflectedSplash = true;
			},
			reflectPluginStatus: () => Promise.resolve(),
		} as unknown as PwaStorageHost;

		const res = await applyPendingWikiSeed(host, {
			url: 'http://localhost/tid.dly',
			token: 'tok-123',
			lastSeq: 0,
			lastSync: new Date(0),
		});

		assertEquals(res.applied, true);
		assertEquals(res.templateName, 'Acme Base');
		assertEquals(res.count, 4);
		assertEquals(res.tier1Count, 1);
		assertEquals(res.tier2Count, 1);
		assertEquals(res.consumed, true);

		assert(!savedToIdb.includes('$:/core'));
		assertEquals(savedToIdb.length, 4);
		assertEquals(addedToWiki.length, 4);
		assertEquals(registeredPluginType, null);
		assertEquals(registeredTitles, ['$:/themes/acme/minimal']);
		assertEquals(unpacked, true);
		assertEquals(mirroredBoot, ['$:/plugins/acme/bootjs']);
		assertEquals(snapshots, ['Initialized from template: Acme Base']);
		assertEquals(wikiMap.get('$:/status/RequireReloadDueToPluginChange')?.text, 'yes');
		assertEquals(wikiMap.get('$:/status/TiddlyPWALocalPluginReloadPending')?.text, 'yes');
		assertEquals(openedStartupStory, true);
		assertEquals(reflectedSplash, true);
		assertEquals(rpcCalls.map((c) => c.op), ['get_wiki_seed', 'consume_wiki_seed']);
	} finally {
		setTw(null);
	}
});
