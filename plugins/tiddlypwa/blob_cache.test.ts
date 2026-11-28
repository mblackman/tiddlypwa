import { assert, assertEquals, assertRejects } from '@std/assert';

const blobCacheSource = Deno.readTextFileSync('./plugins/tiddlypwa/blob_cache.js');

interface BlobLruCacheStats {
	entries: number;
	totalBytes: number;
	maxBytes: number;
	hits: number;
	misses: number;
}

interface BlobLruCacheInstance<T> {
	get(key: string): T | undefined;
	set(key: string, value: T, byteSize: number): boolean;
	delete(key: string): boolean;
	clear(): { clearedEntries: number; freedBytes: number };
	getStats(): BlobLruCacheStats;
}

interface BlobCacheExports {
	DEFAULT_LAZY_BLOB_THRESHOLD: number;
	DEFAULT_BLOB_CACHE_MAX_BYTES: number;
	BlobLruCache: new <T>(options?: {
		maxBytes?: number;
		onEvict?: ((key: string, value: T, byteSize: number) => void) | null;
	}) => BlobLruCacheInstance<T>;
	processInChunks: <T, R>(
		items: readonly T[],
		workerFn: (item: T, index: number) => Promise<R> | R,
		options?: {
			chunkSize?: number;
			concurrency?: number;
			yieldToEventLoop?: boolean | (() => Promise<void> | void);
			onChunkProgress?: ((completed: number, total: number) => void) | null;
		},
	) => Promise<R[]>;
	isLazyBlobCandidate: (
		tiddlerFields: Record<string, unknown> | null | undefined,
		thresholdBytes?: number,
	) => boolean;
}

function loadBlobCache(): BlobCacheExports {
	const mod: { exports: Partial<BlobCacheExports> } = { exports: {} };
	new Function('module', 'exports', blobCacheSource)(mod, mod.exports);
	return mod.exports as BlobCacheExports;
}

Deno.test('BlobLruCache: constants, get/set, LRU eviction, oversized entries, delete, clear, and stats', () => {
	const {
		DEFAULT_LAZY_BLOB_THRESHOLD,
		DEFAULT_BLOB_CACHE_MAX_BYTES,
		BlobLruCache,
	} = loadBlobCache();

	assertEquals(DEFAULT_LAZY_BLOB_THRESHOLD, 64 * 1024);
	assertEquals(DEFAULT_BLOB_CACHE_MAX_BYTES, 32 * 1024 * 1024);

	const evicted: string[] = [];
	const cache = new BlobLruCache<string>({
		maxBytes: 100,
		onEvict: (key) => evicted.push(key),
	});

	assertEquals(cache.get('missing'), undefined);
	assertEquals(cache.getStats(), {
		entries: 0,
		totalBytes: 0,
		maxBytes: 100,
		hits: 0,
		misses: 1,
	});

	assertEquals(cache.set('a', 'val-a', 40), true);
	assertEquals(cache.set('b', 'val-b', 40), true);
	assertEquals(cache.get('a'), 'val-a'); // promotes 'a' to MRU; 'b' is now LRU

	// Adding 'c' (40 bytes) exceeds 100 bytes -> must evict 'b' (LRU), keeping 'a' and 'c'
	assertEquals(cache.set('c', 'val-c', 40), true);
	assertEquals(evicted, ['b']);
	assertEquals(cache.get('b'), undefined);
	assertEquals(cache.get('a'), 'val-a');
	assertEquals(cache.get('c'), 'val-c');
	assertEquals(cache.getStats().totalBytes, 80);
	assertEquals(cache.getStats().entries, 2);

	// Updating an existing key replaces byte accounting cleanly
	assertEquals(cache.set('a', 'val-a-bigger', 60), true);
	assertEquals(cache.getStats().totalBytes, 100);
	assertEquals(cache.get('a'), 'val-a-bigger');

	// Oversized entry (> maxBytes) is rejected without evicting existing entries
	assertEquals(cache.set('huge', 'too-big', 101), false);
	assertEquals(cache.get('huge'), undefined);
	assertEquals(cache.getStats().entries, 2);
	assertEquals(cache.getStats().totalBytes, 100);

	// Delete removes entry and frees bytes
	assertEquals(cache.delete('a'), true);
	assertEquals(cache.delete('nonexistent'), false);
	assertEquals(cache.getStats().entries, 1);
	assertEquals(cache.getStats().totalBytes, 40);

	// Clear resets entries and totalBytes
	const cleared = cache.clear();
	assertEquals(cleared, { clearedEntries: 1, freedBytes: 40 });
	assertEquals(cache.getStats().entries, 0);
	assertEquals(cache.getStats().totalBytes, 0);
	assertEquals(cache.getStats().hits, 4);
	assertEquals(cache.getStats().misses, 3);
});

Deno.test('processInChunks: bounded concurrency, ordering, chunk yielding, and error propagation', async () => {
	const { processInChunks } = loadBlobCache();

	const items = Array.from({ length: 15 }, (_, i) => i + 1);
	let active = 0;
	let peakActive = 0;
	let yieldCount = 0;
	const progressLog: Array<[number, number]> = [];

	const results = await processInChunks(
		items,
		async (item) => {
			active += 1;
			if (active > peakActive) peakActive = active;
			// Vary delay inversely with item index to prove output order is preserved
			await new Promise((resolve) => setTimeout(resolve, (16 - item) % 4));
			active -= 1;
			return item * 10;
		},
		{
			chunkSize: 5,
			concurrency: 3,
			yieldToEventLoop: () => {
				yieldCount += 1;
			},
			onChunkProgress: (completed, total) => progressLog.push([completed, total]),
		},
	);

	assertEquals(results, items.map((x) => x * 10));
	assert(peakActive <= 3, `Expected peak concurrency <= 3, got ${peakActive}`);
	assert(peakActive >= 2, `Expected concurrent execution, got peak ${peakActive}`);
	assertEquals(yieldCount, 2); // 15 items / chunkSize 5 = 3 chunks -> 2 yields between chunks
	assertEquals(progressLog, [[5, 15], [10, 15], [15, 15]]);

	// Empty input returns empty array immediately
	assertEquals(await processInChunks([], (x) => x), []);

	// Errors propagate cleanly
	await assertRejects(
		async () => {
			await processInChunks(
				[1, 2, 3, 4],
				(item) => {
					if (item === 3) throw new Error('boom-on-3');
					return item;
				},
				{ chunkSize: 2, concurrency: 2, yieldToEventLoop: false },
			);
		},
		Error,
		'boom-on-3',
	);
});

Deno.test('isLazyBlobCandidate: text vs binary, threshold boundary, and system/draft/tag exclusions', () => {
	const { isLazyBlobCandidate, DEFAULT_LAZY_BLOB_THRESHOLD } = loadBlobCache();
	const bigSize = DEFAULT_LAZY_BLOB_THRESHOLD;
	const belowSize = DEFAULT_LAZY_BLOB_THRESHOLD - 1;

	// Text/code/json/svg/default types MUST NEVER be lazy
	assertEquals(isLazyBlobCandidate({ title: 'Note', text: 'x'.repeat(100_000) }), false);
	assertEquals(isLazyBlobCandidate({ title: 'Note', type: 'text/vnd.tiddlywiki', _blob_size: bigSize }), false);
	assertEquals(isLazyBlobCandidate({ title: 'Plain', type: 'text/plain', _blob_size: bigSize }), false);
	assertEquals(isLazyBlobCandidate({ title: 'Md', type: 'text/markdown', _blob_size: bigSize }), false);
	assertEquals(isLazyBlobCandidate({ title: 'Html', type: 'text/html', _blob_size: bigSize }), false);
	assertEquals(isLazyBlobCandidate({ title: 'Css', type: 'text/css', _blob_size: bigSize }), false);
	assertEquals(isLazyBlobCandidate({ title: 'Data', type: 'application/json', _blob_size: bigSize }), false);
	assertEquals(isLazyBlobCandidate({ title: 'Script', type: 'application/javascript', _blob_size: bigSize }), false);
	assertEquals(isLazyBlobCandidate({ title: 'Vector.svg', type: 'image/svg+xml', _blob_size: bigSize }), false);

	// Binary/media types above or equal to threshold MUST be lazy
	assertEquals(isLazyBlobCandidate({ title: 'Photo.png', type: 'image/png', _blob_size: bigSize }), true);
	assertEquals(isLazyBlobCandidate({ title: 'Photo.jpg', type: 'image/jpeg', byteSize: bigSize }), true);
	assertEquals(isLazyBlobCandidate({ title: 'Track.mp3', type: 'audio/mpeg', _blob_size: bigSize }), true);
	assertEquals(isLazyBlobCandidate({ title: 'Clip.mp4', type: 'video/mp4', _blob_size: bigSize }), true);
	assertEquals(isLazyBlobCandidate({ title: 'Doc.pdf', type: 'application/pdf', _blob_size: bigSize }), true);
	assertEquals(
		isLazyBlobCandidate({ title: 'Raw.bin', type: 'application/octet-stream', _blob_size: String(bigSize) }),
		true,
	);
	assertEquals(isLazyBlobCandidate({ title: 'Font.woff2', type: 'font/woff2', _blob_size: bigSize }), true);

	// Base64 text length estimation when _blob_size/byteSize is absent
	const b64AtThreshold = 'A'.repeat(Math.ceil((bigSize * 4) / 3));
	assertEquals(isLazyBlobCandidate({ title: 'Inline.png', type: 'image/png', text: b64AtThreshold }), true);
	assertEquals(isLazyBlobCandidate({ title: 'Tiny.png', type: 'image/png', text: 'AAAA' }), false);

	// Threshold boundary: strictly below returns false, equal returns true
	assertEquals(isLazyBlobCandidate({ title: 'Almost.png', type: 'image/png', _blob_size: belowSize }), false);
	assertEquals(isLazyBlobCandidate({ title: 'Exact.png', type: 'image/png', _blob_size: bigSize }), true);
	assertEquals(isLazyBlobCandidate({ title: 'Custom.png', type: 'image/png', _blob_size: 1024 }, 1024), true);
	assertEquals(isLazyBlobCandidate({ title: 'Custom.png', type: 'image/png', _blob_size: 1023 }, 1024), false);

	// System tiddlers, drafts, and $:* tags MUST be excluded
	assertEquals(isLazyBlobCandidate({ title: '$:/favicon.ico', type: 'image/x-icon', _blob_size: bigSize }), false);
	assertEquals(
		isLazyBlobCandidate({ title: "Draft of 'Photo.png'", type: 'image/png', _blob_size: bigSize }),
		false,
	);
	assertEquals(
		isLazyBlobCandidate({ title: 'Editing', 'draft.of': 'Photo.png', type: 'image/png', _blob_size: bigSize }),
		false,
	);
	assertEquals(
		isLazyBlobCandidate({
			title: 'AppIcon.png',
			type: 'image/png',
			tags: 'Media [[$:/tags/ManifestIcon]]',
			_blob_size: bigSize,
		}),
		false,
	);
	assertEquals(
		isLazyBlobCandidate({
			title: 'Bg.png',
			type: 'image/png',
			tags: ['$:/tags/Stylesheet'],
			_blob_size: bigSize,
		}),
		false,
	);
	assertEquals(isLazyBlobCandidate(null), false);
});
