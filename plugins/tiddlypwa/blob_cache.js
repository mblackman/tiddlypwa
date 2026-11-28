/*\
title: $:/plugins/mblackman/tiddlypwa/blob_cache.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
/// <reference types="npm:tw5-typed" />
(function () {
	'use strict';

	const DEFAULT_LAZY_BLOB_THRESHOLD = 64 * 1024;
	const DEFAULT_BLOB_CACHE_MAX_BYTES = 32 * 1024 * 1024;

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

	/**
	 * Parse a TiddlyWiki title list (array or space/bracket delimited string) into an array of strings.
	 * @param {unknown} rawTags
	 * @returns {string[]}
	 */
	function parseTagList(rawTags) {
		if (Array.isArray(rawTags)) {
			return rawTags.filter((tag) => typeof tag === 'string');
		}
		if (typeof rawTags !== 'string' || !rawTags.trim()) {
			return [];
		}
		const result = [];
		const re = /\[\[([^\]]+)\]\]|(\S+)/g;
		let match;
		while ((match = re.exec(rawTags)) !== null) {
			result.push(match[1] ?? match[2]);
		}
		return result;
	}

	/**
	 * Normalize a MIME type string by lowercasing and stripping parameters.
	 * @param {unknown} type
	 * @returns {string}
	 */
	function normalizeMimeType(type) {
		if (typeof type !== 'string') return '';
		return type.toLowerCase().split(';')[0].trim();
	}

	/**
	 * Determine whether a MIME type represents a binary/media payload eligible for lazy loading.
	 * @param {unknown} type
	 * @returns {boolean}
	 */
	function isBinaryMimeType(type) {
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

	/**
	 * Estimate the decoded byte size of a tiddler payload from explicit size hints or base64/text length.
	 * @param {Record<string, unknown> | null | undefined} tiddlerFields
	 * @returns {number}
	 */
	function estimateTiddlerByteSize(tiddlerFields) {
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

	/**
	 * Pure predicate identifying binary/media tiddlers eligible for lazy hydration.
	 * Returns false for text, code, JSON, SVG, system ($:*) tiddlers, drafts, or tiddlers with $:* tags.
	 * @param {Record<string, unknown> | null | undefined} tiddlerFields
	 * @param {number} [thresholdBytes=DEFAULT_LAZY_BLOB_THRESHOLD]
	 * @returns {boolean}
	 */
	function isLazyBlobCandidate(tiddlerFields, thresholdBytes = DEFAULT_LAZY_BLOB_THRESHOLD) {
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

	/**
	 * @template T
	 * @typedef {Object} BlobLruCacheEntry
	 * @property {T} value
	 * @property {number} byteSize
	 */

	/**
	 * @typedef {Object} BlobLruCacheStats
	 * @property {number} entries
	 * @property {number} totalBytes
	 * @property {number} maxBytes
	 * @property {number} hits
	 * @property {number} misses
	 */

	/**
	 * Byte-budgeted Least Recently Used (LRU) cache for hydrated binary blobs.
	 * @template T
	 */
	class BlobLruCache {
		/**
		 * @param {{ maxBytes?: number, onEvict?: ((key: string, value: T, byteSize: number) => void) | null }} [options]
		 */
		constructor(options = {}) {
			const maxBytes = typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes)
				? Math.max(0, Math.floor(options.maxBytes))
				: DEFAULT_BLOB_CACHE_MAX_BYTES;
			this.maxBytes = maxBytes;
			this.onEvict = typeof options.onEvict === 'function' ? options.onEvict : null;
			/** @type {Map<string, BlobLruCacheEntry<T>>} */
			this.entries = new Map();
			this.totalBytes = 0;
			this.hits = 0;
			this.misses = 0;
		}

		/**
		 * Retrieve a cached entry and promote it to most-recently-used.
		 * @param {string} key
		 * @returns {T | undefined}
		 */
		get(key) {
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

		/**
		 * Store an entry in the cache, evicting least-recently-used entries as needed to stay within maxBytes.
		 * Oversized entries exceeding maxBytes are not cached and return false.
		 * @param {string} key
		 * @param {T} value
		 * @param {number} byteSize
		 * @returns {boolean}
		 */
		set(key, value, byteSize) {
			const size = typeof byteSize === 'number' && Number.isFinite(byteSize) && byteSize >= 0
				? Math.floor(byteSize)
				: 0;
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

		/**
		 * Delete a single key from the cache.
		 * @param {string} key
		 * @returns {boolean}
		 */
		delete(key) {
			const existing = this.entries.get(key);
			if (!existing) return false;
			this.entries.delete(key);
			this.totalBytes -= existing.byteSize;
			return true;
		}

		/**
		 * Remove all entries from the cache and return how many entries/bytes were freed.
		 * @returns {{ clearedEntries: number, freedBytes: number }}
		 */
		clear() {
			const clearedEntries = this.entries.size;
			const freedBytes = this.totalBytes;
			this.entries.clear();
			this.totalBytes = 0;
			return { clearedEntries, freedBytes };
		}

		/**
		 * Return current cache occupancy and hit/miss counters.
		 * @returns {BlobLruCacheStats}
		 */
		getStats() {
			return {
				entries: this.entries.size,
				totalBytes: this.totalBytes,
				maxBytes: this.maxBytes,
				hits: this.hits,
				misses: this.misses,
			};
		}
	}

	/**
	 * Default event-loop yield helper used between chunks to keep UI rendering responsive.
	 * @returns {Promise<void>}
	 */
	function defaultYield() {
		return new Promise((resolve) => setTimeout(resolve, 0));
	}

	/**
	 * Process an array of items in chunks with bounded concurrency, preserving output order
	 * and optionally yielding to the event loop between chunks.
	 * @template T, R
	 * @param {readonly T[]} items
	 * @param {(item: T, index: number) => Promise<R> | R} workerFn
	 * @param {{
	 *   chunkSize?: number,
	 *   concurrency?: number,
	 *   yieldToEventLoop?: boolean | (() => Promise<void> | void),
	 *   onChunkProgress?: ((completed: number, total: number) => void) | null
	 * }} [options]
	 * @returns {Promise<R[]>}
	 */
	async function processInChunks(items, workerFn, options = {}) {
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

		/** @type {R[]} */
		const results = new Array(items.length);

		for (let chunkStart = 0; chunkStart < items.length; chunkStart += chunkSize) {
			const chunkEnd = Math.min(items.length, chunkStart + chunkSize);
			let nextIndex = chunkStart;
			const workerCount = Math.min(concurrency, chunkEnd - chunkStart);

			const runWorker = async () => {
				while (nextIndex < chunkEnd) {
					const currentIndex = nextIndex;
					nextIndex += 1;
					results[currentIndex] = await workerFn(items[currentIndex], currentIndex);
				}
			};

			const workers = [];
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

	const api = {
		DEFAULT_LAZY_BLOB_THRESHOLD,
		DEFAULT_BLOB_CACHE_MAX_BYTES,
		BlobLruCache,
		processInChunks,
		isLazyBlobCandidate,
		isBinaryMimeType,
		estimateTiddlerByteSize,
	};

	if (typeof module !== 'undefined' && module.exports) {
		Object.assign(module.exports, api);
	}
	if (typeof exports !== 'undefined') {
		Object.assign(exports, api);
	}
})();
