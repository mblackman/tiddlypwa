// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertNotEquals, assertRejects } from '@std/assert';
import * as encodingMod from '../../src/client/shared/encoding.ts';
import { createTiddlyPwaMockDb } from './test_helpers/mock_idb.ts';

const bootstrapSource = Deno.readTextFileSync('./plugins/tiddlypwa/bootstrap.js');
const mainSource = Deno.readTextFileSync('./output/plugins/tiddlypwa/main.js');

function loadMergeEngineForTests(): any {
	const src = Deno.readTextFileSync('./plugins/tiddlypwa/merge_engine.js');
	const mod: any = { exports: {} };
	new Function('module', 'exports', src)(mod, mod.exports);
	if (!mod.exports || typeof mod.exports.mergeTiddler !== 'function') {
		throw new Error('Failed to load real plugins/tiddlypwa/merge_engine.js: mergeTiddler export missing');
	}
	return mod.exports;
}

const defaultTestMergeEngine = loadMergeEngineForTests();

export function createTestHarness(options: { mergeEngine?: any; onLine?: boolean } = {}) {
	const tiddlers = new Map<string, any>();
	const rootListeners = new Map<string, Array<(evt: any) => any>>();
	const wikiListeners = new Map<string, Array<(chg: any) => any>>();
	const { db: mockDb, stores: idbStores, toKey } = createTiddlyPwaMockDb();
	const blobUrls = new Map<string, Blob>();
	const revokedUrls: string[] = [];
	let blobSeq = 1;

	class MockTiddler {
		fields: Record<string, any>;
		constructor(fields: Record<string, any>) {
			this.fields = { ...fields };
		}
		getFieldString(name: string) {
			const v = this.fields[name];
			if (v === undefined || v === null) return '';
			if (Array.isArray(v)) return v.map((x) => (/\s/.test(x) ? `[[${x}]]` : x)).join(' ');
			if (v instanceof Date) return v.toISOString();
			return String(v);
		}
		isDraft() {
			return Boolean(this.fields['draft.of']);
		}
	}

	const $tw: any = {
		browser: true,
		Tiddler: MockTiddler,
		config: {
			contentTypeInfo: {
				'image/png': { encoding: 'base64' },
				'video/mp4': { encoding: 'base64' },
				'text/vnd.tiddlywiki': { encoding: 'utf8' },
			},
		},
		utils: {
			Logger: class {
				log() {}
				alert() {}
			},
			domMaker: (_tag: string, opts: any = {}) => ({
				children: [] as any[],
				style: {},
				className: opts.class || '',
				innerHTML: opts.innerHTML || '',
				textContent: opts.text || '',
				setAttribute() {},
				appendChild(c: any) {
					this.children.push(c);
				},
				insertBefore() {},
				removeChild() {},
				querySelector() {
					return null;
				},
				querySelectorAll() {
					return [];
				},
			}),
			addClass() {},
			removeClass() {},
			toggleClass() {},
			htmlEncode: (s: string) =>
				String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
			parseStringArray: (val: any) => {
				if (Array.isArray(val)) return val.slice();
				if (typeof val !== 'string' || !val.trim()) return [];
				const out: string[] = [];
				const re = /\[\[([^\]]+)\]\]|(\S+)/g;
				let m: RegExpExecArray | null;
				while ((m = re.exec(val)) !== null) out.push(m[1] ?? m[2]);
				return out;
			},
			stringifyList: (arr: any) => {
				if (!Array.isArray(arr)) return String(arr || '');
				return arr.map((x) => (/\s/.test(String(x)) ? `[[${x}]]` : String(x))).join(' ');
			},
		},
		hooks: { invokeHook() {} },
		modules: { titles: {} },
		rootWidget: {
			addEventListener(type: string, fn: (evt: any) => any) {
				const arr = rootListeners.get(type) || [];
				arr.push(fn);
				rootListeners.set(type, arr);
			},
			dispatch(type: string, evt: any) {
				for (const fn of rootListeners.get(type) || []) fn(evt);
			},
		},
		wiki: {
			allTitles: () => [...tiddlers.keys()],
			getTiddlers: () => [...tiddlers.keys()],
			getTiddler: (title: string) => tiddlers.get(title),
			tiddlerExists: (title: string) => tiddlers.has(title),
			isShadowTiddler: () => false,
			isBinaryTiddler: (title: string) => {
				const t = tiddlers.get(title);
				return Boolean(t && $tw.config.contentTypeInfo[t.fields.type]?.encoding === 'base64');
			},
			getTiddlerText: (title: string, def = '') => tiddlers.get(title)?.fields?.text ?? def,
			getTiddlerData: () => ({}),
			getTiddlersWithTag: (tag: string) =>
				[...tiddlers.values()]
					.filter((t) => $tw.utils.parseStringArray(t.fields.tags).includes(tag))
					.map((t) => t.fields.title),
			findDraft: (title: string) => (tiddlers.has(`Draft of '${title}'`) ? `Draft of '${title}'` : undefined),
			filterTiddlers: (f: string) => {
				if (f.includes('$:/tags/TiddlyPWA/Conflict')) {
					return $tw.wiki.getTiddlersWithTag('$:/tags/TiddlyPWA/Conflict');
				}
				return [];
			},
			addTiddler(t: any) {
				const tid = t instanceof MockTiddler ? t : new MockTiddler(t);
				tiddlers.set(tid.fields.title, tid);
				for (const fn of wikiListeners.get('change') || []) {
					fn({ [tid.fields.title]: { modified: true } });
				}
			},
			deleteTiddler(title: string) {
				tiddlers.delete(title);
			},
			addEventListener(type: string, fn: any) {
				const arr = wikiListeners.get(type) || [];
				arr.push(fn);
				wikiListeners.set(type, arr);
			},
			removeEventListener(type: string, fn: any) {
				const arr = wikiListeners.get(type) || [];
				wikiListeners.set(type, arr.filter((x) => x !== fn));
			},
			renderTiddler: () => '',
		},
		syncer: {
			tiddlerInfo: {} as Record<string, any>,
			storeTiddler(fields: any) {
				$tw.wiki.addTiddler(fields);
			},
			syncFromServer() {},
			updateDirtyStatus() {},
			isDirty: () => false,
		},
		modal: { display() {} },
		notifier: { display() {} },
		__update_tiddlypwa_manifest__() {},
	};

	const encMod: any = { exports: encodingMod };
	const bootMod: any = { exports: {} };
	const mockDoc: any = {
		body: {
			firstChild: null,
			insertBefore() {},
			appendChild() {},
			removeChild() {},
		},
		addEventListener() {},
		getElementById: () => null,
		querySelector: () => null,
		createElement: () => ({
			style: { setProperty() {} },
			appendChild() {},
			querySelector: () => null,
		}),
	};
	const mockLoc = {
		origin: 'https://wiki.example.com',
		pathname: '/w/app.html',
		search: '',
		hash: '',
		href: 'https://wiki.example.com/w/app.html',
	};
	new Function('$tw', 'module', 'document', 'location', bootstrapSource)($tw, bootMod, mockDoc, mockLoc);

	const mainMod: any = { exports: {} };
	const channels: any[] = [];
	class MockBroadcastChannel {
		onmessage: any = null;
		constructor(_name: string) {
			channels.push(this);
		}
		postMessage() {}
		close() {}
	}
	const mockRequire = (id: string) => {
		if (id.endsWith('/bootstrap.js')) return bootMod.exports;
		if (id.endsWith('/merge_engine.js')) {
			return options.mergeEngine !== undefined ? options.mergeEngine : defaultTestMergeEngine;
		}
		return {};
	};
	const origCreate = URL.createObjectURL;
	const origRevoke = URL.revokeObjectURL;
	const mockURL = Object.assign(
		function (u: string, b?: string) {
			return new URL(u, b);
		},
		{
			createObjectURL: (blob: Blob) => {
				const url = `blob:https://wiki.example.com/test-${blobSeq++}`;
				blobUrls.set(url, blob);
				return url;
			},
			revokeObjectURL: (url: string) => {
				revokedUrls.push(url);
				blobUrls.delete(url);
			},
		},
	);

	// Provide globalThis.URL hooks during construction/execution
	const mockNavigator = {
		onLine: options.onLine ?? false,
		locks: { request: (_name: string, fn: any) => fn({}) },
	};
	new Function(
		'$tw',
		'require',
		'exports',
		'document',
		'location',
		'navigator',
		'BroadcastChannel',
		'URL',
		'confirm',
		'alert',
		mainSource,
	)(
		$tw,
		mockRequire,
		mainMod.exports,
		mockDoc,
		mockLoc,
		mockNavigator,
		MockBroadcastChannel,
		mockURL,
		() => true,
		() => {},
	);

	// Restore globals if touched
	URL.createObjectURL = origCreate;
	URL.revokeObjectURL = origRevoke;

	const adaptor = new mainMod.exports.adaptorClass({ wiki: $tw.wiki });
	adaptor.db = mockDb;
	adaptor.ready = true;
	adaptor.isSyncing = false;
	adaptor.salt = crypto.getRandomValues(new Uint8Array(32));

	return {
		$tw,
		adaptor,
		enc: encMod.exports,
		idbStores,
		mockDb,
		mockNavigator,
		blobUrls,
		revokedUrls,
		tiddlers,
		mockURL,
		toKey,
	};
}

Deno.test('P0-1: Binary blob lifecycle preserves conflict payload, suppresses identical blobs, and hydrates export', async () => {
	const h = createTestHarness();
	const origCreate = URL.createObjectURL;
	const origRevoke = URL.revokeObjectURL;
	URL.createObjectURL = h.mockURL.createObjectURL;
	URL.revokeObjectURL = h.mockURL.revokeObjectURL;
	try {
		await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(7));

		// 1. Seed a binary image tiddler into IDB (1x1 PNG bytes)
		const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
		const pngB64 = btoa(String.fromCharCode(...pngBytes));
		await h.adaptor._saveTiddler(
			new h.$tw.Tiddler({
				title: 'Photo.png',
				type: 'image/png',
				text: pngB64,
				tags: ['Media'],
			}),
		);

		// 2. Load via initialRead -> must hydrate as blob: _canonical_uri, NOT base64 text
		h.tiddlers.clear();
		const ok = await h.adaptor.initialRead();
		assertEquals(ok, true);
		const loaded = h.$tw.wiki.getTiddler('Photo.png');
		assert(loaded.fields._canonical_uri?.startsWith('blob:'), 'Expected initialRead to produce blob: _canonical_uri');
		assertEquals(loaded.fields.text, undefined);

		// 3. _loadTiddler must also return blob: _canonical_uri for binary tiddlers
		const reloaded = await h.adaptor._loadTiddler('Photo.png');
		assert(reloaded._canonical_uri?.startsWith('blob:'), 'Expected _loadTiddler to produce blob: _canonical_uri');

		// 4. tiddlersAreEqual must treat identical binary payloads with different blob: URLs as equal
		const thash = await h.adaptor.titlehash('Photo.png');
		const idbRec = h.idbStores.tiddlers.get(h.toKey(thash));
		const recCopyA = await h.adaptor.decryptRawTiddler(idbRec);
		const recCopyB = await h.adaptor.decryptRawTiddler(idbRec);
		assertNotEquals(recCopyA._canonical_uri, recCopyB._canonical_uri);
		assertEquals(h.adaptor.tiddlersAreEqual(recCopyA, recCopyB), true);

		// 5. Creating a conflict copy of a binary tiddler must save valid sbiv/sbct under its new thash
		const altPngBytes = new Uint8Array([137, 80, 78, 71, 99, 88, 77, 66, 1, 2, 3, 4]);
		const altIv = crypto.getRandomValues(new Uint8Array(12));
		const altMetaIv = crypto.getRandomValues(new Uint8Array(12));
		const altMetaCt = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: altMetaIv },
			h.adaptor.enckey(thash),
			await h.enc.encodeData(JSON.stringify({ title: 'Photo.png', type: 'image/png', tags: 'Media' }), false, 256),
		);
		const altSbCt = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: altIv },
			h.adaptor.enckey(thash),
			await h.enc.encodeBinaryBytes(altPngBytes, 256),
		);
		const altDecrypted = await h.adaptor.decryptRawTiddler({
			thash,
			iv: altMetaIv,
			ct: altMetaCt,
			sbiv: altIv,
			sbct: altSbCt,
		});
		const conflictTid = h.adaptor.createConflictTiddler(altDecrypted, 'Photo.png', 'local', new Date());
		h.$tw.wiki.addTiddler(conflictTid);
		await h.adaptor._saveTiddler(conflictTid);

		const conflictHash = await h.adaptor.titlehash(conflictTid.fields.title);
		const conflictRec = h.idbStores.tiddlers.get(h.toKey(conflictHash));
		const conflictBlobRec = h.idbStores.blobs.get(h.toKey(conflictHash));
		assert(
			conflictRec?.hasBlob === true && conflictRec?.sbct === undefined,
			'IDB v2 tiddlers store must reference blob without storing sbct inline',
		);
		assert(
			conflictBlobRec?.sbiv && conflictBlobRec?.sbct,
			'Conflict binary tiddler must persist sbiv/sbct in blobs store',
		);

		// 6. Resolving conflict via tiddlypwa-resolve-conflict (keep-conflict) must write altPngBytes into Photo.png
		h.$tw.rootWidget.dispatch('tiddlypwa-resolve-conflict', {
			paramObject: { conflictTitle: conflictTid.fields.title, action: 'keep-conflict' },
		});
		const resolvedTid = h.$tw.wiki.getTiddler('Photo.png');
		await h.adaptor._saveTiddler(resolvedTid);
		const resolvedFromIdb = await h.adaptor._loadTiddler('Photo.png');
		const resolvedBlob = h.blobUrls.get(resolvedFromIdb._canonical_uri);
		assert(resolvedBlob, 'Resolved binary tiddler must have registered blob');
		assertEquals(new Uint8Array(await resolvedBlob.arrayBuffer()), altPngBytes);

		// 7. Single-file export hydration temporarily converts blob: URLs back into base64 text
		const exportedText = h.adaptor.hydrateWikiBlobsTemporarily(() => h.$tw.wiki.getTiddler('Photo.png').fields.text);
		assertEquals(exportedText, btoa(String.fromCharCode(...altPngBytes)));
		assertEquals(h.$tw.wiki.getTiddler('Photo.png').fields._canonical_uri?.startsWith('blob:'), true);
	} finally {
		URL.createObjectURL = origCreate;
		URL.revokeObjectURL = origRevoke;
	}
});

Deno.test('P0-8: Custom fields are preserved on conflict resolution and checked on draft collision', async () => {
	const h = createTestHarness();
	await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(9));

	// Canonical tiddler with custom fields
	h.$tw.wiki.addTiddler({
		title: 'Task A',
		text: 'Same body',
		tags: ['Task'],
		due: '20261201',
		priority: 'low',
	});
	// Conflict tiddler with modified custom fields and tags
	h.$tw.wiki.addTiddler({
		title: 'Task A (Conflict 2026-11-23 12:00:00)',
		text: 'Same body',
		tags: ['Task', 'Urgent', '$:/tags/TiddlyPWA/Conflict'],
		due: '20261124',
		priority: 'high',
		'custom-note': 'keep me',
		'tiddlypwa-conflict-of': 'Task A',
		'tiddlypwa-conflict-source': 'remote',
		'tiddlypwa-conflict-date': '2026-11-23T12:00:00.000Z',
	});

	h.$tw.rootWidget.dispatch('tiddlypwa-resolve-conflict', {
		paramObject: {
			conflictTitle: 'Task A (Conflict 2026-11-23 12:00:00)',
			action: 'keep-conflict',
		},
	});

	const updated = h.$tw.wiki.getTiddler('Task A');
	assertEquals(updated.fields.due, '20261124');
	assertEquals(updated.fields.priority, 'high');
	assertEquals(updated.fields['custom-note'], 'keep me');
	assertEquals(updated.fields['tiddlypwa-conflict-of'], undefined);
	assertEquals(h.$tw.utils.parseStringArray(updated.fields.tags), ['Task', 'Urgent']);
	assertEquals(h.$tw.wiki.tiddlerExists('Task A (Conflict 2026-11-23 12:00:00)'), false);

	// Draft collision when ONLY a custom field changed on remote
	h.$tw.wiki.addTiddler({
		title: "Draft of 'Task A'",
		'draft.of': 'Task A',
		'draft.title': 'Task A',
		text: 'Same body',
		tags: ['Task', 'Urgent'],
		due: '20261124',
		priority: 'high',
		'custom-note': 'keep me',
	});
	const remoteUpdate = {
		title: 'Task A',
		text: 'Same body',
		tags: 'Task Urgent',
		due: '20261231', // changed on another device!
		priority: 'high',
		'custom-note': 'keep me',
	};
	h.adaptor.checkDraftCollision('Task A', remoteUpdate, new Date('2026-11-23T13:00:00Z'));
	const conflicts = h.$tw.wiki.getTiddlersWithTag('$:/tags/TiddlyPWA/Conflict');
	assertEquals(conflicts.length, 1);
	const conflictCopy = h.$tw.wiki.getTiddler(conflicts[0]);
	assertEquals(conflictCopy.fields.due, '20261231');
});

Deno.test('Ancestor baseEnc capture, preservation across offline edits, and pruning on clean sync', async () => {
	const h = createTestHarness();
	await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(11));
	const server = { url: 'https://sync.example.com/tid.dly', token: 'tok-base-1', lastSync: new Date(0) };

	// 1. Seed a tiddler and simulate it being cleanly synced at t1
	await h.adaptor._saveTiddler(new h.$tw.Tiddler({ title: 'TrackedNote', text: 'v1 base', tags: ['Alpha'] }));
	const thash = await h.adaptor.titlehash('TrackedNote');
	const thashKey = h.toKey(thash);
	const t1 = new Date(Date.now() - 10_000);
	const rec1 = h.idbStores.tiddlers.get(thashKey);
	rec1.mtime = t1;
	rec1.baseMtime = t1;
	rec1.dirty = 0;
	rec1.syncedSeq = 1;
	delete rec1.baseEnc;
	h.idbStores.tiddlers.set(thashKey, rec1);

	// Cleanly synced record has NO baseEnc overhead
	assertEquals(h.idbStores.tiddlers.get(thashKey).baseEnc, undefined);

	// 2. First local offline edit captures baseEnc = v1
	await h.adaptor._saveTiddler(new h.$tw.Tiddler({ title: 'TrackedNote', text: 'v2 local', tags: ['Alpha'] }));
	const afterEdit1 = h.idbStores.tiddlers.get(thashKey);
	assert(afterEdit1.baseEnc?.iv && afterEdit1.baseEnc?.ct, 'baseEnc must be captured on first local edit');
	const decBase1 = await h.adaptor.decryptBaseAncestor(afterEdit1);
	assertEquals(decBase1.text, 'v1 base');

	// 3. Second local offline edit preserves original v1 baseEnc (does not overwrite with v2)
	await h.adaptor._saveTiddler(new h.$tw.Tiddler({ title: 'TrackedNote', text: 'v3 local', tags: ['Alpha'] }));
	const afterEdit2 = h.idbStores.tiddlers.get(thashKey);
	const decBase2 = await h.adaptor.decryptBaseAncestor(afterEdit2);
	assertEquals(decBase2.text, 'v1 base');

	// 4. Clean sync prunes baseEnc immediately
	const origFetch = globalThis.fetch;
	const b64Hash = await h.enc.b64enc(thash);
	const t2 = new Date(Date.now() + 1000);
	globalThis.fetch = ((_u: any, init?: RequestInit) => {
		const reqBody = JSON.parse(String(init?.body || '{}'));
		if (reqBody.op === 'device_register') {
			return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
		}
		if (reqBody.op === 'sync_push') {
			return Promise.resolve(
				new Response(
					JSON.stringify({
						committed: [{ thash: b64Hash, mtime: t2.toISOString(), serverSeq: 2 }],
						conflicts: [],
						headSeq: 2,
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				),
			);
		}
		return Promise.resolve(
			new Response(
				JSON.stringify({ appEtag: null, headSeq: 2, nextSeq: 2, hasMore: false, resetRequired: false, changes: [] }),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			),
		);
	}) as any;
	try {
		await h.adaptor._syncOneUnlocked(server, false);
	} finally {
		globalThis.fetch = origFetch;
	}
	const afterSync = h.idbStores.tiddlers.get(thashKey);
	assertEquals(afterSync.baseEnc, undefined, 'baseEnc must be pruned after clean sync');

	// 5. Local delete on cleanly synced tiddler captures baseEnc, then clean sync prunes it
	await h.adaptor._deleteTiddler('TrackedNote');
	const afterDel = h.idbStores.tiddlers.get(thashKey);
	assertEquals(Boolean(afterDel.deleted), true);
	assert(afterDel.baseEnc?.iv && afterDel.baseEnc?.ct, 'baseEnc must be captured on local delete');
	const decDelBase = await h.adaptor.decryptBaseAncestor(afterDel);
	assertEquals(decDelBase.text, 'v3 local');

	const t3 = new Date(Date.now() + 2000);
	globalThis.fetch = ((_u: any, init?: RequestInit) => {
		const reqBody = JSON.parse(String(init?.body || '{}'));
		if (reqBody.op === 'device_register') {
			return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
		}
		if (reqBody.op === 'sync_push') {
			return Promise.resolve(
				new Response(
					JSON.stringify({
						committed: [{ thash: b64Hash, mtime: t3.toISOString(), serverSeq: 3 }],
						conflicts: [],
						headSeq: 3,
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				),
			);
		}
		return Promise.resolve(
			new Response(
				JSON.stringify({ appEtag: null, headSeq: 3, nextSeq: 3, hasMore: false, resetRequired: false, changes: [] }),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			),
		);
	}) as any;
	try {
		await h.adaptor._syncOneUnlocked(server, false);
	} finally {
		globalThis.fetch = origFetch;
	}
	assertEquals(h.idbStores.tiddlers.get(thashKey).baseEnc, undefined, 'baseEnc must be pruned after clean delete sync');
});

Deno.test('3-way auto-merge in _syncOneUnlocked merges disjoint edits cleanly without conflict tiddler', async () => {
	const h = createTestHarness();
	await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(13));
	const server = { url: 'https://sync.example.com/tid.dly', token: 'tok-automerge', lastSeq: 1, lastSync: new Date(0) };

	// 1. Seed base v1 synced state
	await h.adaptor._saveTiddler(
		new h.$tw.Tiddler({
			title: 'AutoMergeDoc',
			text: 'Line 1\nLine 2\nLine 3',
			tags: ['BaseTag'],
			priority: 'low',
		}),
	);
	const thash = await h.adaptor.titlehash('AutoMergeDoc');
	const thashKey = h.toKey(thash);
	const b64Hash = await h.enc.b64enc(thash);
	const t1 = new Date(Date.now() - 10_000);
	const rec1 = h.idbStores.tiddlers.get(thashKey);
	rec1.mtime = t1;
	rec1.baseMtime = t1;
	rec1.dirty = 0;
	rec1.syncedSeq = 1;
	h.idbStores.tiddlers.set(thashKey, rec1);

	// 2. Local offline edit modifies line 1 and priority
	await h.adaptor._saveTiddler(
		new h.$tw.Tiddler({
			title: 'AutoMergeDoc',
			text: 'Line 1 (local)\nLine 2\nLine 3',
			tags: ['BaseTag'],
			priority: 'high',
		}),
	);

	// 3. Remote concurrent edit modifies line 3 and adds a [[Multi Word Tag]]
	const remoteFields = {
		title: 'AutoMergeDoc',
		text: 'Line 1\nLine 2\nLine 3 (remote)',
		tags: 'BaseTag [[Multi Word Tag]]',
		priority: 'low',
	};
	const encRemote = await h.adaptor.encryptTiddlerFields(remoteFields, thash);
	const tRemote = new Date(Date.now() - 2_000);

	const origFetch = globalThis.fetch;
	const remoteIvB64 = await h.enc.b64enc(encRemote.iv);
	const remoteCtB64 = await h.enc.b64enc(encRemote.ct);
	const remoteWireRow = {
		thash: b64Hash,
		iv: remoteIvB64,
		ct: remoteCtB64,
		sbiv: null,
		sbct: null,
		hasBlob: false,
		blobSize: 0,
		mtime: tRemote.toISOString(),
		deleted: false,
		serverSeq: 2,
	};
	globalThis.fetch = ((_u: any, init?: RequestInit) => {
		const reqBody = JSON.parse(String(init?.body || '{}'));
		if (reqBody.op === 'device_register') {
			return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
		}
		if (reqBody.op === 'sync_push') {
			return Promise.resolve(
				new Response(
					JSON.stringify({
						committed: [],
						conflicts: [{ thash: b64Hash, serverRow: remoteWireRow }],
						headSeq: 2,
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				),
			);
		}
		return Promise.resolve(
			new Response(
				JSON.stringify({
					appEtag: null,
					headSeq: 2,
					nextSeq: 2,
					hasMore: false,
					resetRequired: false,
					changes: [remoteWireRow],
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			),
		);
	}) as any;
	try {
		await h.adaptor._syncOneUnlocked(server, false);
	} finally {
		globalThis.fetch = origFetch;
	}

	// Verify NO conflict tiddlers created
	assertEquals(h.$tw.wiki.getTiddlersWithTag('$:/tags/TiddlyPWA/Conflict').length, 0);
	assertEquals(h.$tw.wiki.getTiddlerText('$:/status/TiddlyPWAAutoMergeCount'), '1');
	assertEquals(h.$tw.wiki.getTiddlerText('$:/status/TiddlyPWALastAutoMerge'), 'AutoMergeDoc');

	// Verify merged tiddler in wiki store and IDB has BOTH local and remote edits
	const wikiTid = h.$tw.wiki.getTiddler('AutoMergeDoc');
	assertEquals(wikiTid.fields.text, 'Line 1 (local)\nLine 2\nLine 3 (remote)');
	assertEquals(wikiTid.fields.priority, 'high');
	assertEquals(h.$tw.utils.parseStringArray(wikiTid.fields.tags), ['BaseTag', 'Multi Word Tag']);

	const idbRec = h.idbStores.tiddlers.get(thashKey);
	assert(
		idbRec.baseEnc && idbRec.baseEnc.iv && idbRec.baseEnc.ct,
		'baseEnc must be preserved from remote ancestor on auto-merge until pushed (QA-25)',
	);
	assertEquals(idbRec.dirty, 1, 'auto-merged record must stay dirty for push');
	const decIdb = await h.adaptor._loadTiddler('AutoMergeDoc');
	assertEquals(decIdb.text, 'Line 1 (local)\nLine 2\nLine 3 (remote)');
	assertEquals(decIdb.priority, 'high');
});

Deno.test('Conflict escalation payload (field-conflict, delete-conflict) and all resolveConflict actions', async () => {
	const h = createTestHarness();
	await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(17));
	const server = {
		url: 'https://sync.example.com/tid.dly',
		token: 'tok-conflict-actions',
		lastSeq: 1,
		lastSync: new Date(0),
	};

	// --- Part 1: Field conflict escalation payload ---
	await h.adaptor._saveTiddler(
		new h.$tw.Tiddler({ title: 'CollideDoc', text: 'Base line', priority: 'low' }),
	);
	const thash = await h.adaptor.titlehash('CollideDoc');
	const thashKey = h.toKey(thash);
	const b64Hash = await h.enc.b64enc(thash);
	const t1 = new Date(Date.now() - 10_000);
	const rec1 = h.idbStores.tiddlers.get(thashKey);
	rec1.mtime = t1;
	rec1.baseMtime = t1;
	rec1.dirty = 0;
	rec1.syncedSeq = 1;
	h.idbStores.tiddlers.set(thashKey, rec1);

	// Local edit
	await h.adaptor._saveTiddler(
		new h.$tw.Tiddler({ title: 'CollideDoc', text: 'Local line', priority: 'high' }),
	);
	// Remote conflicting edit on same line
	const encRemote = await h.adaptor.encryptTiddlerFields(
		{ title: 'CollideDoc', text: 'Remote line', priority: 'low' },
		thash,
	);
	const tRemote = new Date(Date.now() - 1_000);
	const origFetch = globalThis.fetch;
	const remoteIvB64 = await h.enc.b64enc(encRemote.iv);
	const remoteCtB64 = await h.enc.b64enc(encRemote.ct);
	const remoteWireRow = {
		thash: b64Hash,
		iv: remoteIvB64,
		ct: remoteCtB64,
		sbiv: null,
		sbct: null,
		hasBlob: false,
		blobSize: 0,
		mtime: tRemote.toISOString(),
		deleted: false,
		serverSeq: 2,
	};
	globalThis.fetch = ((_u: any, init?: RequestInit) => {
		const reqBody = JSON.parse(String(init?.body || '{}'));
		if (reqBody.op === 'device_register') {
			return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
		}
		if (reqBody.op === 'sync_push') {
			return Promise.resolve(
				new Response(
					JSON.stringify({
						committed: [],
						conflicts: [{ thash: b64Hash, serverRow: remoteWireRow }],
						headSeq: 2,
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				),
			);
		}
		return Promise.resolve(
			new Response(
				JSON.stringify({
					appEtag: null,
					headSeq: 2,
					nextSeq: 2,
					hasMore: false,
					resetRequired: false,
					changes: [remoteWireRow],
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			),
		);
	}) as any;
	try {
		await h.adaptor._syncOneUnlocked(server, false);
	} finally {
		globalThis.fetch = origFetch;
	}

	const conflicts = h.$tw.wiki.getTiddlersWithTag('$:/tags/TiddlyPWA/Conflict');
	assertEquals(conflicts.length, 1);
	const cTid = h.$tw.wiki.getTiddler(conflicts[0]);
	assertEquals(cTid.fields['tiddlypwa-conflict-of'], 'CollideDoc');
	assertEquals(cTid.fields['tiddlypwa-conflict-kind'], 'field-conflict');
	assertEquals(cTid.fields['tiddlypwa-conflict-fields'], 'text');
	const payload = JSON.parse(cTid.fields['tiddlypwa-conflict-payload']);
	assertEquals(payload.kind, 'field-conflict');
	assertEquals(payload.base.text, 'Base line');
	assertEquals(payload.local.text, 'Local line');
	assertEquals(payload.remote.text, 'Remote line');

	// Seed a baseEnc to verify resolveConflict prunes it
	h.idbStores.tiddlers.get(thashKey).baseEnc = { iv: encRemote.iv, ct: encRemote.ct };

	// Test apply-merged action
	await h.adaptor.resolveConflict({
		conflictTitle: conflicts[0],
		action: 'apply-merged',
		mergedFields: JSON.stringify({
			title: 'CollideDoc',
			text: 'Merged local + remote',
			priority: 'high',
			tags: ['Resolved', '$:/tags/TiddlyPWA/Conflict'],
			'tiddlypwa-conflict-kind': 'field-conflict',
		}),
	});
	const mergedWiki = h.$tw.wiki.getTiddler('CollideDoc');
	assertEquals(mergedWiki.fields.text, 'Merged local + remote');
	assertEquals(mergedWiki.fields.priority, 'high');
	assertEquals(mergedWiki.fields['tiddlypwa-conflict-kind'], undefined);
	assertEquals(h.$tw.utils.parseStringArray(mergedWiki.fields.tags), ['Resolved']);
	assertEquals(h.$tw.wiki.tiddlerExists(conflicts[0]), false);
	assertEquals(h.idbStores.tiddlers.get(thashKey).baseEnc, undefined);

	// --- Part 2: keep-local and keep-remote actions ---
	const payload2 = JSON.stringify({
		kind: 'field-conflict',
		conflictingFields: ['text'],
		autoMergedFields: [],
		deleteSide: null,
		base: { title: 'ChoiceDoc', text: 'v0' },
		local: { title: 'ChoiceDoc', text: 'v-local', custom: 'L' },
		remote: { title: 'ChoiceDoc', text: 'v-remote', custom: 'R' },
	});
	h.$tw.wiki.addTiddler({
		title: 'ChoiceDoc (Conflict 1)',
		tags: ['$:/tags/TiddlyPWA/Conflict'],
		'tiddlypwa-conflict-of': 'ChoiceDoc',
		'tiddlypwa-conflict-source': 'local',
		'tiddlypwa-conflict-kind': 'field-conflict',
		'tiddlypwa-conflict-payload': payload2,
	});
	await h.adaptor.resolveConflict({ conflictTitle: 'ChoiceDoc (Conflict 1)', action: 'keep-local' });
	assertEquals(h.$tw.wiki.getTiddler('ChoiceDoc').fields.text, 'v-local');
	assertEquals(h.$tw.wiki.getTiddler('ChoiceDoc').fields.custom, 'L');
	assertEquals(h.$tw.wiki.getTiddler('ChoiceDoc').fields['tiddlypwa-conflict-payload'], undefined);

	h.$tw.wiki.addTiddler({
		title: 'ChoiceDoc (Conflict 2)',
		tags: ['$:/tags/TiddlyPWA/Conflict'],
		'tiddlypwa-conflict-of': 'ChoiceDoc',
		'tiddlypwa-conflict-source': 'local',
		'tiddlypwa-conflict-kind': 'field-conflict',
		'tiddlypwa-conflict-payload': payload2,
	});
	await h.adaptor.resolveConflict({ conflictTitle: 'ChoiceDoc (Conflict 2)', action: 'keep-remote' });
	assertEquals(h.$tw.wiki.getTiddler('ChoiceDoc').fields.text, 'v-remote');
	assertEquals(h.$tw.wiki.getTiddler('ChoiceDoc').fields.custom, 'R');

	// --- Part 3: Delete-vs-edit escalation + keep-edited & confirm-delete ---
	await h.adaptor._saveTiddler(new h.$tw.Tiddler({ title: 'DeleteDoc', text: 'Original' }));
	const delHash = await h.adaptor.titlehash('DeleteDoc');
	const delKey = h.toKey(delHash);
	const delB64 = await h.enc.b64enc(delHash);
	const delRec = h.idbStores.tiddlers.get(delKey);
	delRec.mtime = t1;
	delRec.baseMtime = t1;
	delRec.dirty = 0;
	delRec.syncedSeq = 2;
	h.idbStores.tiddlers.set(delKey, delRec);

	// Local edits while remote deletes
	await h.adaptor._saveTiddler(new h.$tw.Tiddler({ title: 'DeleteDoc', text: 'Important local edit' }));
	const tDel = new Date(Date.now() + 500);
	const delWireRow = {
		thash: delB64,
		iv: null,
		ct: null,
		sbiv: null,
		sbct: null,
		hasBlob: false,
		blobSize: 0,
		mtime: tDel.toISOString(),
		deleted: true,
		serverSeq: 3,
	};
	globalThis.fetch = ((_u: any, init?: RequestInit) => {
		const reqBody = JSON.parse(String(init?.body || '{}'));
		if (reqBody.op === 'device_register') {
			return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
		}
		if (reqBody.op === 'sync_push') {
			return Promise.resolve(
				new Response(
					JSON.stringify({
						committed: [],
						conflicts: [{ thash: delB64, serverRow: delWireRow }],
						headSeq: 3,
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				),
			);
		}
		return Promise.resolve(
			new Response(
				JSON.stringify({
					appEtag: null,
					headSeq: 3,
					nextSeq: 3,
					hasMore: false,
					resetRequired: false,
					changes: [delWireRow],
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			),
		);
	}) as any;
	try {
		await h.adaptor._syncOneUnlocked(server, false);
	} finally {
		globalThis.fetch = origFetch;
	}

	const delConflicts = h.$tw.wiki.getTiddlersWithTag('$:/tags/TiddlyPWA/Conflict');
	assertEquals(delConflicts.length, 1);
	const delConflictTid = h.$tw.wiki.getTiddler(delConflicts[0]);
	assertEquals(delConflictTid.fields['tiddlypwa-conflict-kind'], 'delete-conflict');
	assertEquals(delConflictTid.fields['tiddlypwa-conflict-delete-side'], 'remote');
	assertEquals(delConflictTid.fields.text, 'Important local edit');

	// Keep Edited restores DeleteDoc
	await h.adaptor.resolveConflict({ conflictTitle: delConflicts[0], action: 'keep-edited' });
	assertEquals(h.$tw.wiki.getTiddler('DeleteDoc').fields.text, 'Important local edit');
	assertEquals(h.$tw.wiki.getTiddlersWithTag('$:/tags/TiddlyPWA/Conflict').length, 0);

	// Confirm Delete removes DeleteDoc
	h.$tw.wiki.addTiddler({
		title: 'DeleteDoc (Conflict Confirm)',
		text: 'Important local edit',
		tags: ['$:/tags/TiddlyPWA/Conflict'],
		'tiddlypwa-conflict-of': 'DeleteDoc',
		'tiddlypwa-conflict-kind': 'delete-conflict',
		'tiddlypwa-conflict-delete-side': 'remote',
	});
	await h.adaptor.resolveConflict({ conflictTitle: 'DeleteDoc (Conflict Confirm)', action: 'confirm-delete' });
	assertEquals(h.$tw.wiki.tiddlerExists('DeleteDoc'), false);
	assertEquals(h.$tw.wiki.tiddlerExists('DeleteDoc (Conflict Confirm)'), false);
});

Deno.test('QA-02 & QA-14: Conflict payload stamps originDeviceId/Label; stale keep-remote preserves canonical v2 while restore-snapshot restores v1', async () => {
	const h = createTestHarness();
	await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(21));

	// Configure local device identity on the adaptor
	h.adaptor._localDeviceIdentity = {
		deviceId: 'dev-macbook-pro-1',
		deviceName: 'MacBook Pro',
		platform: 'Chrome on macOS',
	};

	// Create a local-branch conflict against remote v1
	const conflictTid = h.adaptor.createConflictTiddler(
		{ title: 'SharedSpec', text: 'v1-local', tags: ['Spec'] },
		'SharedSpec',
		'local',
		new Date('2026-12-20T10:00:00.000Z'),
		{
			kind: 'field-conflict',
			conflictingFields: ['text'],
			autoMergedFields: [],
			deleteSide: null,
			canonicalSeq: 5,
			base: { title: 'SharedSpec', text: 'v0-base' },
			local: { title: 'SharedSpec', text: 'v1-local' },
			remote: { title: 'SharedSpec', text: 'v1-remote' },
		},
	);
	h.$tw.wiki.addTiddler(conflictTid);

	const payload = JSON.parse(conflictTid.fields['tiddlypwa-conflict-payload']);
	assertEquals(payload.originDeviceId, 'dev-macbook-pro-1');
	assertEquals(payload.originDeviceLabel, 'MacBook Pro');
	assertEquals(payload.canonicalSeq, 5);

	// Meanwhile, canonical SharedSpec has moved ahead to v2 on another device
	h.$tw.wiki.addTiddler({ title: 'SharedSpec', text: 'v2-canonical-newer', tags: ['Spec'] });

	// Stale keep-remote MUST preserve newer canonical v2 instead of rolling back to v1-remote
	await h.adaptor.resolveConflict({
		conflictTitle: conflictTid.fields.title,
		action: 'keep-remote',
	});
	assertEquals(h.$tw.wiki.getTiddler('SharedSpec').fields.text, 'v2-canonical-newer');
	assertEquals(h.$tw.wiki.tiddlerExists(conflictTid.fields.title), false);

	// Re-add the same conflict and invoke explicit restore-snapshot -> MUST restore v1-remote
	const conflictTid2 = h.adaptor.createConflictTiddler(
		{ title: 'SharedSpec', text: 'v1-local', tags: ['Spec'] },
		'SharedSpec',
		'local',
		new Date('2026-12-20T10:05:00.000Z'),
		{
			kind: 'field-conflict',
			conflictingFields: ['text'],
			autoMergedFields: [],
			deleteSide: null,
			base: { title: 'SharedSpec', text: 'v0-base' },
			local: { title: 'SharedSpec', text: 'v1-local' },
			remote: { title: 'SharedSpec', text: 'v1-remote' },
		},
	);
	h.$tw.wiki.addTiddler(conflictTid2);

	await h.adaptor.resolveConflict({
		conflictTitle: conflictTid2.fields.title,
		action: 'restore-snapshot',
	});
	assertEquals(h.$tw.wiki.getTiddler('SharedSpec').fields.text, 'v1-remote');
	assertEquals(h.$tw.wiki.tiddlerExists(conflictTid2.fields.title), false);
});

Deno.test('QA-08: Interrupted fetchMissingBodyFromServer keeps _is_skinny intact and rejects instead of stripping _is_skinny', async () => {
	const h = createTestHarness({ onLine: true });
	await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(23));

	// Seed primary sync server so fetchMissingBodyFromServer attempts a network call
	h.idbStores.syncserver.set('primary', {
		url: 'https://sync.example.com/tid.dly',
		token: 'tok-skinny-qa08-0123456789abcdef',
		lastSeq: 1,
		lastSync: new Date(),
	});
	const serverKey = h.adaptor.getServerSyncKey({
		url: 'https://sync.example.com/tid.dly',
		token: 'tok-skinny-qa08-0123456789abcdef',
	});
	h.adaptor._registeredDeviceServers.add(serverKey);

	// Seed a binary tiddler metadata record in IDB with hasBlob: true, but NO blob record in IDB blobs store
	const thash = await h.adaptor.titlehash('LargeDiagram.png');
	const encMeta = await h.adaptor.encryptTiddlerFields(
		{ title: 'LargeDiagram.png', type: 'image/png', tags: 'Diagrams' },
		thash,
	);
	h.idbStores.tiddlers.set(h.toKey(thash), {
		thash,
		iv: encMeta.iv,
		ct: encMeta.ct,
		hasBlob: true,
		blobSize: 256 * 1024,
		mtime: new Date(),
		deleted: 0,
		dirty: 0,
		syncedSeq: 1,
	});
	// Wiki currently holds the skinny stub
	h.$tw.wiki.addTiddler({
		title: 'LargeDiagram.png',
		type: 'image/png',
		_is_skinny: '',
		_blob_size: String(256 * 1024),
	});

	// 1. Network interruption during fetch -> _loadTiddler must reject and wiki stub must keep _is_skinny
	const origFetch = globalThis.fetch;
	globalThis.fetch = (() => Promise.reject(new TypeError('network connection aborted'))) as any;
	try {
		await assertRejects(() => h.adaptor._loadTiddler('LargeDiagram.png'));
		const stubAfterAbort = h.$tw.wiki.getTiddler('LargeDiagram.png');
		assert(
			Object.prototype.hasOwnProperty.call(stubAfterAbort.fields, '_is_skinny'),
			'_is_skinny must remain intact after interrupted fetch',
		);

		// Verify loadTiddler callback propagates error and does not pass a stripped tiddler
		const cbResult = await new Promise<{ err: unknown; tid: unknown }>((resolve) => {
			h.adaptor.loadTiddler('LargeDiagram.png', (err: unknown, tid?: unknown) => resolve({ err, tid }));
		});
		assert(cbResult.err, 'loadTiddler must propagate error to callback on interrupted fetch');
		assertEquals(cbResult.tid, undefined);
		assert(
			Object.prototype.hasOwnProperty.call(h.$tw.wiki.getTiddler('LargeDiagram.png').fields, '_is_skinny'),
			'_is_skinny must remain intact after loadTiddler callback error',
		);

		// 2. Server HTTP 503 failure -> must also reject and preserve _is_skinny
		globalThis.fetch = (() => Promise.resolve(new Response('Service Unavailable', { status: 503 }))) as any;
		await assertRejects(() => h.adaptor._loadTiddler('LargeDiagram.png'));
		assert(
			Object.prototype.hasOwnProperty.call(h.$tw.wiki.getTiddler('LargeDiagram.png').fields, '_is_skinny'),
			'_is_skinny must remain intact after HTTP 503',
		);

		// 3. Offline -> must also reject and preserve _is_skinny
		h.mockNavigator.onLine = false;
		await assertRejects(() => h.adaptor._loadTiddler('LargeDiagram.png'));
		assert(
			Object.prototype.hasOwnProperty.call(h.$tw.wiki.getTiddler('LargeDiagram.png').fields, '_is_skinny'),
			'_is_skinny must remain intact while offline',
		);
	} finally {
		globalThis.fetch = origFetch;
	}
});

Deno.test('QA-23: restoreTrashItem rejects bodyStripped binary items with EBODYSTRIPPED while normal items restore cleanly', async () => {
	const h = createTestHarness();
	await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(29));

	// 1. Seed a soft-deleted large binary tiddler whose body was stripped (>512 KiB trash cap)
	const strippedTitle = 'HugeVideo.mp4';
	const strippedThash = await h.adaptor.titlehash(strippedTitle);
	const strippedB64 = await h.enc.b64enc(strippedThash);
	const strippedEnc = await h.adaptor.encryptTiddlerFields(
		{ title: strippedTitle, type: 'video/mp4', tags: 'Media' },
		strippedThash,
	);
	h.idbStores.tiddlers.set(h.toKey(strippedThash), {
		thash: strippedThash,
		iv: strippedEnc.iv,
		ct: strippedEnc.ct,
		hasBlob: false,
		blobSize: 0,
		mtime: new Date(),
		deleted: 1,
		dirty: 0,
		syncedSeq: 10,
	});

	// 2. Seed a normal soft-deleted text tiddler for contrast
	const normalTitle = 'RecoverableNote';
	const normalThash = await h.adaptor.titlehash(normalTitle);
	const normalB64 = await h.enc.b64enc(normalThash);
	const normalEnc = await h.adaptor.encryptTiddlerFields(
		{ title: normalTitle, type: 'text/vnd.tiddlywiki', text: 'Still recoverable!' },
		normalThash,
	);
	h.idbStores.tiddlers.set(h.toKey(normalThash), {
		thash: normalThash,
		iv: normalEnc.iv,
		ct: normalEnc.ct,
		hasBlob: false,
		blobSize: 0,
		mtime: new Date(),
		deleted: 1,
		dirty: 0,
		syncedSeq: 11,
	});

	const trashList = await h.adaptor.listTrashItems();
	const strippedEntry = trashList.find((item: any) => item.b64thash === strippedB64);
	const normalEntry = trashList.find((item: any) => item.b64thash === normalB64);
	assert(strippedEntry, 'Expected stripped binary entry in listTrashItems');
	assertEquals(strippedEntry.bodyStripped, true);
	assert(normalEntry, 'Expected normal text entry in listTrashItems');
	assertEquals(normalEntry.bodyStripped, false);

	// Attempting to restore stripped binary item (directly or as copy) must fail with EBODYSTRIPPED
	const resDirect = await h.adaptor.restoreTrashItem(strippedB64, { asCopy: false });
	assertEquals(resDirect, { ok: false, error: 'EBODYSTRIPPED' });
	assertEquals(h.$tw.wiki.tiddlerExists(strippedTitle), false);

	const resCopy = await h.adaptor.restoreTrashItem(strippedB64, { asCopy: true });
	assertEquals(resCopy, { ok: false, error: 'EBODYSTRIPPED' });
	assertEquals(h.$tw.wiki.tiddlerExists(`${strippedTitle} (Restored)`), false);

	// Normal item restores cleanly
	const resNormal = await h.adaptor.restoreTrashItem(normalB64, { asCopy: false });
	assertEquals(resNormal.ok, true);
	assertEquals(resNormal.restoredTitle, normalTitle);
	assertEquals(h.$tw.wiki.getTiddler(normalTitle).fields.text, 'Still recoverable!');
});
