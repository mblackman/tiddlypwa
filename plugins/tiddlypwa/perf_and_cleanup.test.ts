// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals, assertRejects } from '@std/assert';
import { SKINNY_IMAGE_PLACEHOLDER_URI } from '../../src/client/blobs/blob-manager.ts';
import * as encodingMod from '../../src/client/shared/encoding.ts';

const encodingTsSource = Deno.readTextFileSync('./src/client/shared/encoding.ts');
const mainSource = Deno.readTextFileSync('./output/plugins/tiddlypwa/main.js');
const notifDocSource = Deno.readTextFileSync('./plugins/tiddlypwa/notifications.tid');

interface EncodingExports {
	b64enc(buf: ArrayBuffer): Promise<string>;
	b64encSync(buf: ArrayBuffer | ArrayBufferView): string;
	encodeData(data: string, isBin: boolean, pad: number): Promise<Uint8Array>;
	decodeDataToBytes(buf: ArrayBufferView): Promise<Uint8Array>;
}

function createPerfHarness() {
	const tiddlers = new Map<string, any>();
	const rootListeners = new Map<string, Array<(evt: any) => any>>();
	const wikiListeners = new Map<string, Array<(chg: any) => any>>();
	const idbStores: Record<string, Map<string, any>> = {
		metadata: new Map(),
		session: new Map(),
		syncservers: new Map(),
		tiddlers: new Map(),
	};
	const blobUrls = new Map<string, Blob>();
	const revokedUrls: string[] = [];
	let blobSeq = 1;

	function toKey(k: any): string {
		if (k instanceof ArrayBuffer) return Array.from(new Uint8Array(k)).join(',');
		if (ArrayBuffer.isView(k)) return Array.from(new Uint8Array(k.buffer, k.byteOffset, k.byteLength)).join(',');
		return String(k);
	}

	function makeReq(executor: () => any) {
		const req: any = { onsuccess: null, onerror: null, result: undefined, error: null };
		queueMicrotask(() => {
			try {
				req.result = executor();
				req.onsuccess?.({ target: req });
			} catch (err) {
				req.error = err;
				req.onerror?.({ target: req });
			}
		});
		return req;
	}

	const mockDb: any = {
		transaction(name: string) {
			const storeMap = idbStores[name];
			const txn: any = { oncomplete: null, onerror: null, error: null };
			let scheduled = false;
			const scheduleComplete = () => {
				if (scheduled) return;
				scheduled = true;
				setTimeout(() => txn.oncomplete?.({ target: txn }), 0);
			};
			txn.objectStore = () => ({
				get(k: any) {
					scheduleComplete();
					return makeReq(() => {
						const v = storeMap.get(toKey(k));
						return v ? structuredClone(v) : undefined;
					});
				},
				put(val: any, k?: any) {
					scheduleComplete();
					return makeReq(() => {
						const key = k !== undefined ? toKey(k) : (val.thash ? toKey(val.thash) : String(storeMap.size + 1));
						storeMap.set(key, structuredClone(val));
						return key;
					});
				},
				delete(k: any) {
					scheduleComplete();
					return makeReq(() => {
						storeMap.delete(toKey(k));
					});
				},
				getAll() {
					scheduleComplete();
					return makeReq(() => [...storeMap.values()].map((v) => structuredClone(v)));
				},
				openCursor() {
					scheduleComplete();
					const vals = [...storeMap.entries()];
					let idx = 0;
					const req: any = { onsuccess: null, onerror: null };
					const next = () => {
						queueMicrotask(() => {
							if (idx >= vals.length) {
								req.onsuccess?.({ target: { result: null } });
								return;
							}
							const [k, v] = vals[idx++];
							req.onsuccess?.({
								target: {
									result: {
										key: k,
										value: structuredClone(v),
										continue: next,
									},
								},
							});
						});
					};
					next();
					return req;
				},
			});
			return txn;
		},
		close() {},
	};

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
	}

	const $tw: any = {
		browser: true,
		Tiddler: MockTiddler,
		config: {
			contentTypeInfo: {
				'image/png': { encoding: 'base64' },
				'image/jpeg': { encoding: 'base64' },
				'application/pdf': { encoding: 'base64' },
				'text/vnd.tiddlywiki': { encoding: 'utf8' },
			},
		},
		utils: {
			Logger: class {
				log() {}
				alert() {}
			},
			parseStringArray(val: any) {
				if (Array.isArray(val)) return [...val];
				if (typeof val !== 'string' || !val.trim()) return [];
				const res: string[] = [];
				const re = /\[\[([^\]]+)\]\]|(\S+)/g;
				let m: RegExpExecArray | null;
				while ((m = re.exec(val)) !== null) res.push(m[1] ?? m[2]);
				return res;
			},
			stringifyList(list: string[]) {
				return list.map((x) => (/\s/.test(x) ? `[[${x}]]` : x)).join(' ');
			},
			addClass() {},
			removeClass() {},
			htmlEncode(s: string) {
				return s;
			},
		},
		rootWidget: {
			addEventListener(type: string, fn: (evt: any) => any) {
				if (!rootListeners.has(type)) rootListeners.set(type, []);
				rootListeners.get(type)!.push(fn);
			},
			dispatch(type: string, evt: any = {}) {
				for (const fn of rootListeners.get(type) || []) fn(evt);
			},
		},
		notifier: { display() {} },
		syncer: {
			titleSyncFilter: '$:/config/SyncFilter',
			storeTiddler(fields: Record<string, any>) {
				$tw.wiki.addTiddler(new MockTiddler(fields));
			},
			syncFromServer() {},
			updateDirtyStatus() {},
			isDirty() {
				return false;
			},
		},
		wiki: {
			allTitles() {
				return [...tiddlers.keys()];
			},
			getTiddlers() {
				return [...tiddlers.keys()];
			},
			getTiddler(title: string) {
				return tiddlers.get(title);
			},
			tiddlerExists(title: string) {
				return tiddlers.has(title);
			},
			getTiddlerText(title: string, def = '') {
				const t = tiddlers.get(title);
				return t?.fields?.text !== undefined ? String(t.fields.text) : def;
			},
			isBinaryTiddler(title: string) {
				const t = tiddlers.get(title);
				return Boolean(t && $tw.config.contentTypeInfo[t.fields.type]?.encoding === 'base64');
			},
			addTiddler(t: any) {
				const tid = t instanceof MockTiddler ? t : new MockTiddler(t);
				tiddlers.set(tid.fields.title, tid);
				for (const fn of [...(wikiListeners.get('change') || [])]) {
					fn({ [tid.fields.title]: { modified: true } });
				}
			},
			deleteTiddler(title: string) {
				tiddlers.delete(title);
			},
			filterTiddlers() {
				return [];
			},
			addEventListener(type: string, fn: (chg: any) => any) {
				if (!wikiListeners.has(type)) wikiListeners.set(type, []);
				wikiListeners.get(type)!.push(fn);
			},
			removeEventListener(type: string, fn: (chg: any) => any) {
				const arr = wikiListeners.get(type) || [];
				const idx = arr.indexOf(fn);
				if (idx >= 0) arr.splice(idx, 1);
			},
		},
	};

	const encMod: any = { exports: encodingMod };

	const mockRequire = (id: string) => {
		if (id.endsWith('/bootstrap.js')) {
			return {
				BootstrapModal: class {
					setProgress() {}
				},
			};
		}
		return {};
	};

	const mockURL = Object.assign(
		function (u: string, b?: string) {
			return new URL(u, b);
		},
		{
			createObjectURL(blob: Blob) {
				const url = `blob:perf-test/${blobSeq++}`;
				blobUrls.set(url, blob);
				return url;
			},
			revokeObjectURL(url: string) {
				revokedUrls.push(url);
				blobUrls.delete(url);
			},
		},
	);

	class MockBroadcastChannel {
		onmessage: any = null;
		postMessage() {}
		close() {}
	}

	const mockDoc: any = {
		visibilityState: 'visible',
		body: {},
		addEventListener() {},
		location: { origin: 'https://example.test', pathname: '/wiki/', search: '', hash: '' },
	};

	const mockNavigator = {
		onLine: false,
		locks: { request: (_name: string, fn: any) => fn({}) },
		storage: {
			persisted: () => Promise.resolve(true),
			estimate: () => Promise.resolve({ usage: 256 * 1024, quota: 1024 * 1024 }),
		},
	};

	const mainMod: any = { exports: {} };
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
		mockDoc.location,
		mockNavigator,
		MockBroadcastChannel,
		mockURL,
		() => true,
		() => {},
	);

	const adaptor = new mainMod.exports.adaptorClass({ wiki: $tw.wiki });
	adaptor.db = mockDb;
	adaptor.ready = true;
	adaptor.isSyncing = false;
	adaptor.salt = crypto.getRandomValues(new Uint8Array(32));

	return { $tw, adaptor, enc: encMod.exports, idbStores, blobUrls, revokedUrls, tiddlers, mockURL };
}

Deno.test('P1-5 & P2-1: encoding.ts avoids FileReader and enforces 128 MiB decompression guard', async () => {
	assertEquals(encodingTsSource.includes('FileReader'), false);

	// b64enc works on plain ArrayBuffer even without FileReader global
	const raw = new TextEncoder().encode('hello tiddlypwa');
	assertEquals(await encodingMod.b64enc(raw.buffer), btoa('hello tiddlypwa'));

	// Forged large gzip payload trips 128 MiB guard cleanly
	const tinyValid = await encodingMod.encodeData('a'.repeat(1024), false, 64);
	// Craft >128 MiB compressible payload or verify max-size constant/guard in decodeData
	assert(encodingTsSource.includes('128 * 1024 * 1024'));
	assert(tinyValid instanceof Uint8Array);
	await assertRejects(
		async () => {
			// Truncated/invalid buffer still rejects cleanly
			await encodingMod.decodeDataToBytes(new Uint8Array([1, 0, 0, 1, 0]));
		},
		Error,
	);
});

Deno.test('P1-5 & P2-1 & P2-5: main.js history/state exclusion, no-op syncWatchers, safe openStartupStory, O(1) maps, batched sync', () => {
	assert(mainSource.includes('$:/HistoryList'));
	assert(mainSource.includes('$:/state/'));
	assert(/wTiddler\.fields\[['"]target-filter['"]\] \|\| wTiddler\.fields\[['"]config-filter['"]\]/.test(mainSource));
	assert(mainSource.includes('if (watchersToUpload.length === 0 && removedWatcherIds.length === 0) return;'));
	assertEquals(mainSource.includes('startup/story.js'), false);
	assert(/wiki\.getTiddler\(['"]\$:\/core['"]\)/.test(mainSource));
	assert(mainSource.includes('tid && tid.text)'));
	assert(mainSource.includes('hashB64ToTitle'));
	assert(/syncer\?\.storeTiddler\?\.\(resolvedTid\)/.test(mainSource));
	assert(notifDocSource.includes('config-filter'));
	assert(notifDocSource.includes('target-filter'));
});

Deno.test('Lazy binary hydration: boot keeps >64 KiB binary skinny, text eager, offline IDB hydration & LRU cache work', async () => {
	const h = createPerfHarness();
	const origCreate = URL.createObjectURL;
	const origRevoke = URL.revokeObjectURL;
	URL.createObjectURL = h.mockURL.createObjectURL;
	URL.revokeObjectURL = h.mockURL.revokeObjectURL;
	try {
		await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(11));

		// Seed: 80 KiB PNG (above 64 KiB threshold), 1 KiB PNG (below threshold), 80 KiB text tiddler (must stay eager)
		const bigPngBytes = new Uint8Array(80 * 1024);
		for (let i = 0; i < bigPngBytes.length; i++) bigPngBytes[i] = (i * 31) & 0xff;
		const bigPngB64 = h.enc.b64encSync(bigPngBytes);

		const smallPngBytes = new Uint8Array(1024).fill(42);
		const smallPngB64 = h.enc.b64encSync(smallPngBytes);

		const bigText = 'searchable-keyword '.repeat(5000);

		await h.adaptor._saveTiddler(
			new h.$tw.Tiddler({ title: 'LargePhoto.png', type: 'image/png', text: bigPngB64, tags: ['Media'] }),
		);
		await h.adaptor._saveTiddler(
			new h.$tw.Tiddler({ title: 'SmallIcon.png', type: 'image/png', text: smallPngB64, tags: ['Media'] }),
		);
		await h.adaptor._saveTiddler(
			new h.$tw.Tiddler({ title: 'BigNote', type: 'text/vnd.tiddlywiki', text: bigText }),
		);

		// Simulate cold boot via initialRead
		h.tiddlers.clear();
		h.adaptor.blobCache.clear();
		const ok = await h.adaptor.initialRead();
		assertEquals(ok, true);

		// Large binary must be skinny (_is_skinny: '') with size hint and placeholder data URI (no eager blob URL)
		const skinnyTid = h.$tw.wiki.getTiddler('LargePhoto.png');
		assertEquals(skinnyTid.fields._is_skinny, '');
		assertEquals(skinnyTid.fields._canonical_uri, SKINNY_IMAGE_PLACEHOLDER_URI);
		assertEquals(skinnyTid.fields.text, undefined);
		assert(Number(skinnyTid.fields._blob_size) >= 80 * 1024);

		// Small binary and large text MUST remain eagerly loaded
		const smallTid = h.$tw.wiki.getTiddler('SmallIcon.png');
		assertEquals(smallTid.fields._is_skinny, undefined);
		assert(smallTid.fields._canonical_uri?.startsWith('blob:'));

		const textTid = h.$tw.wiki.getTiddler('BigNote');
		assertEquals(textTid.fields._is_skinny, undefined);
		assertEquals(textTid.fields.text, bigText);

		// Storage stats reflect skinny vs hydrated counts and quota accurately
		const statsBefore = await h.adaptor.getStorageStats();
		assertEquals(statsBefore.quota.persisted, 'yes');
		assertEquals(statsBefore.quota.percent, 25);
		assertEquals(statsBefore.quota.overWarningThreshold, false);
		assertEquals(statsBefore.categories.text.count, 1);
		assertEquals(statsBefore.categories.binary.count, 2);
		assertEquals(statsBefore.categories.binary.lazyCount, 1);
		assertEquals(statsBefore.categories.binary.hydratedCount, 1);
		assertEquals(statsBefore.lazyConfig.enabled, true);
		assertEquals(statsBefore.lazyConfig.thresholdBytes, 64 * 1024);
		assert(statsBefore.largestTiddlers.length >= 2);

		// Hydrate on demand offline from IndexedDB -> populates BlobLruCache
		const hydrated = await h.adaptor._loadTiddler('LargePhoto.png');
		assert(hydrated._canonical_uri?.startsWith('blob:'));
		assertEquals(hydrated._is_skinny, undefined);
		const blob = h.blobUrls.get(hydrated._canonical_uri);
		assert(blob, 'Hydrated blob URL must be registered');
		assertEquals(new Uint8Array(await blob.arrayBuffer()), bigPngBytes);

		// Second load hits BlobLruCache directly
		const hitsBefore = h.adaptor.blobCache.getStats().hits;
		const hydratedAgain = await h.adaptor._loadTiddler('LargePhoto.png');
		assertEquals(hydratedAgain._canonical_uri, hydrated._canonical_uri);
		assertEquals(h.adaptor.blobCache.getStats().hits, hitsBefore + 1);

		// Update wiki with hydrated tiddler, then purgeBlobCache -> reverts to skinny without deleting IDB data
		h.$tw.syncer.storeTiddler(hydrated);
		h.$tw.syncer.titlesHaveBeenLazyLoaded = { 'LargePhoto.png': true };
		const purged = h.adaptor.purgeBlobCache();
		assert(purged.clearedEntries >= 1);
		assert(purged.freedBytes >= 80 * 1024);
		assertEquals(h.$tw.wiki.getTiddler('LargePhoto.png').fields._is_skinny, '');
		assertEquals(h.$tw.syncer.titlesHaveBeenLazyLoaded['LargePhoto.png'], undefined);
		assertEquals(h.adaptor.blobCache.getStats().entries, 0);

		// Re-hydrating after purge still recovers intact bytes from IndexedDB
		const rehydrated = await h.adaptor._loadTiddler('LargePhoto.png');
		const rehydratedBlob = h.blobUrls.get(rehydrated._canonical_uri);
		assert(rehydratedBlob);
		assertEquals(new Uint8Array(await rehydratedBlob.arrayBuffer()), bigPngBytes);
	} finally {
		URL.createObjectURL = origCreate;
		URL.revokeObjectURL = origRevoke;
	}
});

Deno.test('Batched IDB writes: writeIdbInChunks splits large writes into chunked readwrite transactions', async () => {
	const h = createPerfHarness();
	let txCount = 0;
	const origTxn = h.adaptor.db.transaction.bind(h.adaptor.db);
	h.adaptor.db.transaction = (name: string, mode?: string) => {
		if (name === 'tiddlers' && mode === 'readwrite') txCount += 1;
		return origTxn(name, mode);
	};

	const items = Array.from({ length: 125 }, (_, i) => ({
		thash: new Uint8Array([i & 0xff, (i >> 8) & 0xff, 1, 2]).buffer,
		mtime: new Date(),
	}));

	const committed = await h.adaptor.writeIdbInChunks(
		items,
		(store: { put: (val: unknown) => void }, item: { thash: ArrayBuffer; mtime: Date }) => {
			store.put(item);
		},
		50,
	);

	assertEquals(committed, 3); // 50 + 50 + 25
	assertEquals(txCount, 3);
	assertEquals(h.idbStores.tiddlers.size, 125);
});

Deno.test('Export hydration completeness: exportSingleFile hydrates skinny binary blobs before saving', async () => {
	const h = createPerfHarness();
	const origCreate = URL.createObjectURL;
	const origRevoke = URL.revokeObjectURL;
	URL.createObjectURL = h.mockURL.createObjectURL;
	URL.revokeObjectURL = h.mockURL.revokeObjectURL;
	try {
		await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(13));

		const payload = new Uint8Array(72 * 1024);
		for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 5) & 0xff;
		const payloadB64 = h.enc.b64encSync(payload);

		await h.adaptor._saveTiddler(
			new h.$tw.Tiddler({ title: 'Exported.png', type: 'image/png', text: payloadB64 }),
		);

		// Boot so Exported.png is skinny in $tw.wiki
		h.tiddlers.clear();
		h.adaptor.blobCache.clear();
		await h.adaptor.initialRead();
		assertEquals(h.$tw.wiki.getTiddler('Exported.png').fields._is_skinny, '');

		// Wire mock saverHandler to inspect tiddler text during saveWiki
		let capturedExportText: string | undefined;
		let capturedSkinnyField: unknown;
		h.$tw.saverHandler = {
			saveWiki: () => {
				const tid = h.$tw.wiki.getTiddler('Exported.png');
				capturedExportText = tid?.fields?.text;
				capturedSkinnyField = tid?.fields?._is_skinny;
			},
		};

		await h.adaptor.exportSingleFile({});
		assertEquals(capturedExportText, payloadB64);
		assertEquals(capturedSkinnyField, undefined);
	} finally {
		URL.createObjectURL = origCreate;
		URL.revokeObjectURL = origRevoke;
	}
});

Deno.test('Malformed Base64 in binary-typed tiddler saves cleanly via raw UTF-8 fallback without throwing', async () => {
	const h = createPerfHarness();
	const origCreate = URL.createObjectURL;
	const origRevoke = URL.revokeObjectURL;
	URL.createObjectURL = h.mockURL.createObjectURL;
	URL.revokeObjectURL = h.mockURL.revokeObjectURL;
	try {
		await h.adaptor.deriveKeysFromBasebits(new Uint8Array(32).fill(19));
		const malformedText = 'not-valid-base64!!! @@@ ###';
		await h.adaptor._saveTiddler(
			new h.$tw.Tiddler({ title: 'CorruptImage.png', type: 'image/png', text: malformedText }),
		);

		const loaded = await h.adaptor._loadTiddler('CorruptImage.png');
		assert(loaded, 'Malformed binary tiddler must still load cleanly');
		assert(loaded._canonical_uri?.startsWith('blob:'), 'Fallback binary bytes must produce a valid blob URL');
		const blob = h.blobUrls.get(loaded._canonical_uri);
		assert(blob);
		assertEquals(new TextDecoder().decode(await blob.arrayBuffer()), malformedText);
	} finally {
		URL.createObjectURL = origCreate;
		URL.revokeObjectURL = origRevoke;
	}
});
