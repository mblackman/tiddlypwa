/**
 * TiddlyPWA Blob LRU Cache & Lazy Binary Detection (strict TypeScript).
 */

export const DEFAULT_LAZY_BLOB_THRESHOLD = 64 * 1024;
export const DEFAULT_BLOB_CACHE_MAX_BYTES = 32 * 1024 * 1024;

const NON_BINARY_MIME_TYPES = new Set([
	'image/svg+xml',
	'application/json',
	'application/javascript',
	'application/ecmascript',
	'application/x-tiddler',
	'application/x-tiddlers',
	'application/x-tiddler-dictionary',
	'application/xml',
	'application/xhtml+xml',
]);

const BINARY_APPLICATION_MIME_TYPES = new Set([
	'application/pdf',
	'application/octet-stream',
	'application/zip',
	'application/gzip',
	'application/wasm',
	'application/font-woff',
	'application/font-woff2',
	'application/vnd.ms-fontobject',
	'application/x-font-ttf',
	'application/x-font-otf',
]);

function parseTagList(rawTags: unknown): string[] {
	if (Array.isArray(rawTags)) {
		return rawTags.filter((tag): tag is string => typeof tag === 'string');
	}
	if (typeof rawTags !== 'string' || !rawTags.trim()) {
		return [];
	}
	const result: string[] = [];
	const re = /\[\[([^\]]+)\]\]|(\S+)/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(rawTags)) !== null) {
		result.push(match[1] ?? match[2]);
	}
	return result;
}

function normalizeMimeType(type: unknown): string {
	if (typeof type !== 'string') return '';
	return type.toLowerCase().split(';')[0].trim();
}

export function isBinaryMimeType(type: unknown): boolean {
	const mime = normalizeMimeType(type);
	if (!mime) return false;
	if (mime.startsWith('text/')) return false;
	if (NON_BINARY_MIME_TYPES.has(mime)) return false;
	if (
		mime.startsWith('image/') ||
		mime.startsWith('audio/') ||
		mime.startsWith('video/') ||
		mime.startsWith('font/')
	) {
		return true;
	}
	return BINARY_APPLICATION_MIME_TYPES.has(mime);
}

export function estimateTiddlerByteSize(tiddlerFields: Record<string, unknown> | null | undefined): number {
	if (!tiddlerFields || typeof tiddlerFields !== 'object') return 0;
	const blobSize = tiddlerFields._blob_size;
	if (typeof blobSize === 'number' && Number.isFinite(blobSize) && blobSize >= 0) {
		return blobSize;
	}
	if (typeof blobSize === 'string' && blobSize.trim() !== '') {
		const parsed = Number(blobSize);
		if (Number.isFinite(parsed) && parsed >= 0) {
			return parsed;
		}
	}
	const explicitByteSize = tiddlerFields.byteSize;
	if (typeof explicitByteSize === 'number' && Number.isFinite(explicitByteSize) && explicitByteSize >= 0) {
		return explicitByteSize;
	}
	const text = tiddlerFields.text;
	if (typeof text === 'string' && text.length > 0) {
		if (isBinaryMimeType(tiddlerFields.type)) {
			const trimmed = text.replace(/\s+/g, '');
			if (trimmed.length === 0) return 0;
			let padding = 0;
			if (trimmed.endsWith('==')) padding = 2;
			else if (trimmed.endsWith('=')) padding = 1;
			return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
		}
		return text.length;
	}
	return 0;
}

export function isLazyBlobCandidate(
	tiddlerFields: Record<string, unknown> | null | undefined,
	thresholdBytes = DEFAULT_LAZY_BLOB_THRESHOLD,
): boolean {
	if (!tiddlerFields || typeof tiddlerFields !== 'object') return false;
	const title = tiddlerFields.title;
	if (typeof title === 'string') {
		if (title.startsWith('$:')) return false;
		if (title.startsWith("Draft of '")) return false;
	}
	if (tiddlerFields['draft.of']) return false;
	const tags = parseTagList(tiddlerFields.tags);
	for (const tag of tags) {
		if (tag.startsWith('$:')) return false;
	}
	if (!isBinaryMimeType(tiddlerFields.type)) return false;
	const effectiveThreshold = typeof thresholdBytes === 'number' && Number.isFinite(thresholdBytes)
		? Math.max(0, thresholdBytes)
		: DEFAULT_LAZY_BLOB_THRESHOLD;
	const size = estimateTiddlerByteSize(tiddlerFields);
	return size >= effectiveThreshold;
}

export interface BlobLruCacheEntry<T> {
	value: T;
	byteSize: number;
}

export interface BlobLruCacheStats {
	entries: number;
	totalBytes: number;
	maxBytes: number;
	hits: number;
	misses: number;
}

export interface BlobLruCacheOptions<T> {
	maxBytes?: number;
	onEvict?: ((key: string, value: T, byteSize: number) => void) | null;
}

export class BlobLruCache<T = unknown> {
	readonly maxBytes: number;
	readonly onEvict: ((key: string, value: T, byteSize: number) => void) | null;
	entries: Map<string, BlobLruCacheEntry<T>>;
	totalBytes: number;
	hits: number;
	misses: number;

	constructor(options: BlobLruCacheOptions<T> = {}) {
		const maxBytes = typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes)
			? Math.max(0, Math.floor(options.maxBytes))
			: DEFAULT_BLOB_CACHE_MAX_BYTES;
		this.maxBytes = maxBytes;
		this.onEvict = typeof options.onEvict === 'function' ? options.onEvict : null;
		this.entries = new Map();
		this.totalBytes = 0;
		this.hits = 0;
		this.misses = 0;
	}

	get(key: string): T | undefined {
		const entry = this.entries.get(key);
		if (!entry) {
			this.misses += 1;
			return undefined;
		}
		this.hits += 1;
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.value;
	}

	set(key: string, value: T, byteSize: number): boolean {
		const size = typeof byteSize === 'number' && Number.isFinite(byteSize) && byteSize >= 0 ? Math.floor(byteSize) : 0;
		if (this.entries.has(key)) {
			const existing = this.entries.get(key);
			if (existing) {
				this.totalBytes -= existing.byteSize;
			}
			this.entries.delete(key);
		}
		if (size > this.maxBytes) {
			return false;
		}
		while (this.totalBytes + size > this.maxBytes && this.entries.size > 0) {
			const oldestKey = this.entries.keys().next().value;
			if (oldestKey === undefined) break;
			const oldestEntry = this.entries.get(oldestKey);
			this.entries.delete(oldestKey);
			if (oldestEntry) {
				this.totalBytes -= oldestEntry.byteSize;
				if (this.onEvict) {
					try {
						this.onEvict(oldestKey, oldestEntry.value, oldestEntry.byteSize);
					} catch (_e) {
						// Ignore eviction callback errors
					}
				}
			}
		}
		this.entries.set(key, { value, byteSize: size });
		this.totalBytes += size;
		return true;
	}

	delete(key: string): boolean {
		const existing = this.entries.get(key);
		if (!existing) return false;
		this.entries.delete(key);
		this.totalBytes -= existing.byteSize;
		return true;
	}

	clear(): { clearedEntries: number; freedBytes: number } {
		const clearedEntries = this.entries.size;
		const freedBytes = this.totalBytes;
		this.entries.clear();
		this.totalBytes = 0;
		return { clearedEntries, freedBytes };
	}

	getStats(): BlobLruCacheStats {
		return {
			entries: this.entries.size,
			totalBytes: this.totalBytes,
			maxBytes: this.maxBytes,
			hits: this.hits,
			misses: this.misses,
		};
	}
}

function defaultYield(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

export interface ProcessInChunksOptions {
	chunkSize?: number;
	concurrency?: number;
	yieldToEventLoop?: boolean | (() => Promise<void> | void);
	onChunkProgress?: ((completed: number, total: number) => void) | null;
}

export async function processInChunks<T, R>(
	items: readonly T[],
	workerFn: (item: T, index: number) => Promise<R> | R,
	options: ProcessInChunksOptions = {},
): Promise<R[]> {
	if (!Array.isArray(items) || items.length === 0) {
		return [];
	}
	const chunkSize = typeof options.chunkSize === 'number' && Number.isFinite(options.chunkSize)
		? Math.max(1, Math.floor(options.chunkSize))
		: 32;
	const concurrency = typeof options.concurrency === 'number' && Number.isFinite(options.concurrency)
		? Math.max(1, Math.floor(options.concurrency))
		: 4;
	const yieldOption = options.yieldToEventLoop !== undefined ? options.yieldToEventLoop : true;
	const onChunkProgress = typeof options.onChunkProgress === 'function' ? options.onChunkProgress : null;

	const results: R[] = new Array(items.length);

	for (let chunkStart = 0; chunkStart < items.length; chunkStart += chunkSize) {
		const chunkEnd = Math.min(items.length, chunkStart + chunkSize);
		let nextIndex = chunkStart;
		const workerCount = Math.min(concurrency, chunkEnd - chunkStart);

		const runWorker = async (): Promise<void> => {
			while (nextIndex < chunkEnd) {
				const currentIndex = nextIndex;
				nextIndex += 1;
				results[currentIndex] = await workerFn(items[currentIndex], currentIndex);
			}
		};

		const workers: Promise<void>[] = [];
		for (let w = 0; w < workerCount; w += 1) {
			workers.push(runWorker());
		}
		await Promise.all(workers);

		if (onChunkProgress) {
			onChunkProgress(chunkEnd, items.length);
		}

		if (chunkEnd < items.length && yieldOption) {
			if (typeof yieldOption === 'function') {
				await yieldOption();
			} else {
				await defaultYield();
			}
		}
	}

	return results;
}
