/*\
title: $:/plugins/mblackman/tiddlypwa/capture_store.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function (root) {
	'use strict';

	const CAPTURE_DB_PREFIX = 'tiddlypwa-capture:';
	const STORE_NAME = 'items';
	const DB_VERSION = 1;
	const MAX_ITEMS = 50;
	const MAX_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MiB
	const MAX_FILE_BYTES = 40 * 1024 * 1024; // 40 MiB per-file guardrail

	/**
	 * @typedef {Object} StagedCaptureFile
	 * @property {string} name
	 * @property {string} type
	 * @property {number} size
	 * @property {Blob} [blob]
	 * @property {ArrayBuffer | Uint8Array} [data]
	 */

	/**
	 * @typedef {Object} StagedCaptureRecord
	 * @property {string} id
	 * @property {'share-target' | 'quick-capture' | 'scratchpad' | 'file-handler' | 'web-clipper' | string} source
	 * @property {number} createdAt
	 * @property {'pending' | string} [status]
	 * @property {'inbox' | 'journal' | 'custom' | string} [routeHint]
	 * @property {string} [title]
	 * @property {string} [text]
	 * @property {string} [url]
	 * @property {string[]} [tags]
	 * @property {Record<string, string>} [fields]
	 * @property {StagedCaptureFile[]} [files]
	 * @property {number} [byteSize]
	 * @property {boolean} [encrypted]
	 * @property {Uint8Array} [iv]
	 * @property {Uint8Array} [ct]
	 * @property {Array<{ iv: Uint8Array, ct: Uint8Array, size: number }>} [encFiles]
	 */

	/**
	 * @typedef {Object} CaptureStoreOptions
	 * @property {string} [scopePathname]
	 * @property {IDBFactory} [indexedDB]
	 * @property {CryptoKey | null} [pushKey]
	 * @property {Crypto} [crypto]
	 * @property {number} [maxItems]
	 * @property {number} [maxTotalBytes]
	 * @property {number} [maxFileBytes]
	 * @property {boolean} [pruneOnLimit]
	 */

	/**
	 * Normalizes a scope pathname so it starts and ends with `/`.
	 * Works in both Window and Service Worker contexts with no DOM dependency.
	 * @param {string} [scopePathname]
	 * @returns {string}
	 */
	function resolveScopePathname(scopePathname) {
		if (typeof scopePathname === 'string' && scopePathname.trim().length > 0) {
			const trimmed = scopePathname.trim();
			try {
				if (/^https?:\/\//i.test(trimmed)) {
					return new URL('.', trimmed).pathname;
				}
				const withLeading = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
				// If it looks like a file path (e.g. /wiki/app.html), resolve its directory
				const lastSegment = withLeading.slice(withLeading.lastIndexOf('/') + 1);
				if (lastSegment && lastSegment.includes('.')) {
					return new URL('.', 'https://tiddlypwa.local' + withLeading).pathname;
				}
				return withLeading.endsWith('/') ? withLeading : withLeading + '/';
			} catch (_e) {
				const withLeading = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
				return withLeading.endsWith('/') ? withLeading : withLeading + '/';
			}
		}
		try {
			const scopeGlobal = /** @type {Record<string, unknown>} */ (root);
			const reg = /** @type {{ scope?: string } | undefined} */ (scopeGlobal && scopeGlobal.registration);
			if (reg && typeof reg.scope === 'string') {
				return new URL('.', reg.scope).pathname;
			}
			const loc = /** @type {{ href?: string, pathname?: string } | undefined} */ (
				scopeGlobal && scopeGlobal.location
			);
			if (loc && typeof loc.href === 'string') {
				return new URL('.', loc.href).pathname;
			}
			if (loc && typeof loc.pathname === 'string') {
				return resolveScopePathname(loc.pathname);
			}
		} catch (_e) {
			// Fallback to root scope
		}
		return '/';
	}

	/**
	 * Computes the scope-isolated IndexedDB database name for capture staging.
	 * @param {string} [scopePathname]
	 * @returns {string}
	 */
	function getCaptureDbName(scopePathname) {
		return `${CAPTURE_DB_PREFIX}${resolveScopePathname(scopePathname)}`;
	}

	/**
	 * Resolves the IDBFactory implementation from options or globalThis.
	 * @param {CaptureStoreOptions} [options]
	 * @returns {IDBFactory}
	 */
	function getIndexedDB(options) {
		const idb = (options && options.indexedDB) ||
			(typeof indexedDB !== 'undefined' ? indexedDB : /** @type {IDBFactory | undefined} */ (root && root.indexedDB));
		if (!idb || typeof idb.open !== 'function') {
			const err = new Error('IndexedDB is not available in this environment');
			/** @type {Error & { code?: string }} */ (err).code = 'ENOINDEXEDDB';
			throw err;
		}
		return idb;
	}

	/**
	 * Resolves the Web Crypto implementation from options or globalThis.
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Crypto}
	 */
	function getCrypto(options) {
		const c = (options && options.crypto) ||
			(typeof crypto !== 'undefined' ? crypto : /** @type {Crypto | undefined} */ (root && root.crypto));
		if (!c) {
			throw new Error('Web Crypto API is not available in this environment');
		}
		return c;
	}

	/**
	 * Generates a unique capture item ID.
	 * @param {CaptureStoreOptions} [options]
	 * @returns {string}
	 */
	function generateCaptureId(options) {
		try {
			const c = getCrypto(options);
			if (typeof c.randomUUID === 'function') {
				return c.randomUUID();
			}
		} catch (_e) {
			// Fallback below
		}
		return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	}

	/**
	 * Extracts raw bytes from a staged file entry (Blob, ArrayBuffer, or Uint8Array).
	 * @param {StagedCaptureFile} file
	 * @returns {Promise<Uint8Array>}
	 */
	async function fileToBytes(file) {
		if (!file) return new Uint8Array(0);
		if (file.data instanceof Uint8Array) return file.data;
		if (file.data instanceof ArrayBuffer) return new Uint8Array(file.data);
		if (ArrayBuffer.isView(file.data)) {
			return new Uint8Array(file.data.buffer, file.data.byteOffset, file.data.byteLength);
		}
		if (file.blob && typeof file.blob.arrayBuffer === 'function') {
			return new Uint8Array(await file.blob.arrayBuffer());
		}
		return new Uint8Array(0);
	}

	/**
	 * Computes the byte size of a single staged file entry.
	 * @param {StagedCaptureFile} file
	 * @returns {number}
	 */
	function getFileByteSize(file) {
		if (!file || typeof file !== 'object') return 0;
		if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0) {
			return Math.floor(file.size);
		}
		if (file.blob && typeof file.blob.size === 'number') return file.blob.size;
		if (file.data instanceof Uint8Array || file.data instanceof ArrayBuffer) return file.data.byteLength;
		if (ArrayBuffer.isView(file.data)) return file.data.byteLength;
		return 0;
	}

	/**
	 * Estimates the total byte size of a staged capture item (metadata + files).
	 * @param {Partial<StagedCaptureRecord>} item
	 * @returns {number}
	 */
	function estimateItemBytes(item) {
		if (!item || typeof item !== 'object') return 0;
		let total = 0;
		if (item.encrypted && item.ct) {
			total += item.ct.byteLength + (item.iv ? item.iv.byteLength : 0);
			if (Array.isArray(item.encFiles)) {
				for (const ef of item.encFiles) {
					total += (ef.ct ? ef.ct.byteLength : 0) + (ef.iv ? ef.iv.byteLength : 0);
				}
			}
			return total;
		}
		const metaJson = JSON.stringify({
			id: item.id || '',
			source: item.source || '',
			routeHint: item.routeHint || '',
			title: item.title || '',
			text: item.text || '',
			url: item.url || '',
			tags: item.tags || [],
			fields: item.fields || {},
		});
		total += new TextEncoder().encode(metaJson).byteLength;
		if (Array.isArray(item.files)) {
			for (const f of item.files) {
				total += getFileByteSize(f);
				if (f && typeof f.name === 'string') total += f.name.length;
				if (f && typeof f.type === 'string') total += f.type.length;
			}
		}
		return total;
	}

	/**
	 * Opens the scope-isolated `tiddlypwa-capture:<scopePathname>` IndexedDB database.
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Promise<IDBDatabase>}
	 */
	function openCaptureDb(options) {
		const idb = getIndexedDB(options);
		const dbName = getCaptureDbName(options && options.scopePathname);
		return new Promise((resolve, reject) => {
			const req = idb.open(dbName, DB_VERSION);
			req.onupgradeneeded = (evt) => {
				const db = /** @type {IDBOpenDBRequest} */ (evt.target).result;
				if (!db.objectStoreNames.contains(STORE_NAME)) {
					db.createObjectStore(STORE_NAME, { keyPath: 'id' });
				}
			};
			req.onsuccess = (evt) => resolve(/** @type {IDBOpenDBRequest} */ (evt.target).result);
			req.onerror = (evt) => reject(/** @type {IDBOpenDBRequest} */ (evt.target).error);
		});
	}

	/**
	 * Normalizes a raw capture item before persistence.
	 * @param {Partial<StagedCaptureRecord>} item
	 * @param {CaptureStoreOptions} [options]
	 * @returns {StagedCaptureRecord}
	 */
	function normalizeCaptureItem(item, options) {
		const src = item && typeof item === 'object' ? item : {};
		const maxFileBytes = (options && typeof options.maxFileBytes === 'number') ? options.maxFileBytes : MAX_FILE_BYTES;
		const normalizedFiles = [];
		if (Array.isArray(src.files)) {
			for (const f of src.files) {
				if (!f || typeof f !== 'object') continue;
				const size = getFileByteSize(f);
				if (size > maxFileBytes) {
					const err = new Error(
						`Capture file "${f.name || 'unnamed'}" (${size} bytes) exceeds ${maxFileBytes} byte per-file limit`,
					);
					/** @type {Error & { code?: string }} */ (err).code = 'ECAPTURE_FILE_TOO_LARGE';
					throw err;
				}
				/** @type {StagedCaptureFile} */
				const entry = {
					name: typeof f.name === 'string' && f.name.trim() ? f.name.trim() : 'attachment',
					type: typeof f.type === 'string' && f.type.trim() ? f.type.trim() : 'application/octet-stream',
					size,
				};
				if (f.blob) {
					entry.blob = f.blob;
				} else if (f.data) {
					entry.data = f.data;
				}
				normalizedFiles.push(entry);
			}
		}

		/** @type {StagedCaptureRecord} */
		const record = {
			id: typeof src.id === 'string' && src.id.trim() ? src.id.trim() : generateCaptureId(options),
			source: typeof src.source === 'string' && src.source.trim() ? src.source.trim() : 'share-target',
			createdAt: typeof src.createdAt === 'number' && Number.isFinite(src.createdAt) ? src.createdAt : Date.now(),
			status: typeof src.status === 'string' && src.status.trim() ? src.status.trim() : 'pending',
		};
		if (typeof src.routeHint === 'string' && src.routeHint.trim()) record.routeHint = src.routeHint.trim();
		if (typeof src.title === 'string') record.title = src.title;
		if (typeof src.text === 'string') record.text = src.text;
		if (typeof src.url === 'string') record.url = src.url;
		if (Array.isArray(src.tags)) {
			record.tags = src.tags.map((t) => String(t).trim()).filter(Boolean);
		}
		if (src.fields && typeof src.fields === 'object' && !Array.isArray(src.fields)) {
			/** @type {Record<string, string>} */
			const cleanFields = {};
			for (const [k, v] of Object.entries(src.fields)) {
				if (v !== undefined && v !== null) cleanFields[k] = String(v);
			}
			record.fields = cleanFields;
		}
		if (normalizedFiles.length > 0) {
			record.files = normalizedFiles;
		}
		record.byteSize = estimateItemBytes(record);
		return record;
	}

	/**
	 * Encrypts a normalized capture record at rest using AES-GCM with the provided CryptoKey.
	 * @param {StagedCaptureRecord} record
	 * @param {CryptoKey} pushKey
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Promise<StagedCaptureRecord>}
	 */
	async function encryptCaptureRecord(record, pushKey, options) {
		const c = getCrypto(options);
		const fileMeta = [];
		const encFiles = [];

		if (Array.isArray(record.files)) {
			for (const f of record.files) {
				const rawBytes = await fileToBytes(f);
				const fileIv = c.getRandomValues(new Uint8Array(12));
				const fileCtBuf = await c.subtle.encrypt({ name: 'AES-GCM', iv: fileIv }, pushKey, rawBytes);
				fileMeta.push({ name: f.name, type: f.type, size: rawBytes.byteLength });
				encFiles.push({ iv: fileIv, ct: new Uint8Array(fileCtBuf), size: rawBytes.byteLength });
			}
		}

		const sensitivePayload = {
			routeHint: record.routeHint,
			title: record.title,
			text: record.text,
			url: record.url,
			tags: record.tags,
			fields: record.fields,
			fileMeta: fileMeta.length > 0 ? fileMeta : undefined,
		};
		const plainBytes = new TextEncoder().encode(JSON.stringify(sensitivePayload));
		const iv = c.getRandomValues(new Uint8Array(12));
		const ctBuf = await c.subtle.encrypt({ name: 'AES-GCM', iv }, pushKey, plainBytes);
		const ct = new Uint8Array(ctBuf);

		/** @type {StagedCaptureRecord} */
		const encryptedRecord = {
			id: record.id,
			source: record.source,
			createdAt: record.createdAt,
			status: record.status || 'pending',
			encrypted: true,
			iv,
			ct,
		};
		if (encFiles.length > 0) {
			encryptedRecord.encFiles = encFiles;
		}
		encryptedRecord.byteSize = estimateItemBytes(encryptedRecord);
		return encryptedRecord;
	}

	/**
	 * Decrypts an encrypted capture record using the provided CryptoKey.
	 * If the record is not encrypted or no key is provided, returns the record as-is.
	 * @param {StagedCaptureRecord} record
	 * @param {CryptoKey | null | undefined} pushKey
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Promise<StagedCaptureRecord>}
	 */
	async function decryptCaptureRecord(record, pushKey, options) {
		if (!record || !record.encrypted || !pushKey || !record.iv || !record.ct) {
			return record;
		}
		const c = getCrypto(options);
		const plainBuf = await c.subtle.decrypt({ name: 'AES-GCM', iv: record.iv }, pushKey, record.ct);
		const payload = JSON.parse(new TextDecoder().decode(plainBuf));

		/** @type {StagedCaptureRecord} */
		const decrypted = {
			id: record.id,
			source: record.source,
			createdAt: record.createdAt,
			status: record.status || 'pending',
			encrypted: true,
			byteSize: record.byteSize,
		};
		if (payload.routeHint !== undefined) decrypted.routeHint = payload.routeHint;
		if (payload.title !== undefined) decrypted.title = payload.title;
		if (payload.text !== undefined) decrypted.text = payload.text;
		if (payload.url !== undefined) decrypted.url = payload.url;
		if (Array.isArray(payload.tags)) decrypted.tags = payload.tags;
		if (payload.fields && typeof payload.fields === 'object') decrypted.fields = payload.fields;

		if (Array.isArray(record.encFiles) && record.encFiles.length > 0) {
			const metaList = Array.isArray(payload.fileMeta) ? payload.fileMeta : [];
			const files = [];
			for (let i = 0; i < record.encFiles.length; i++) {
				const ef = record.encFiles[i];
				const meta = metaList[i] || { name: `attachment-${i + 1}`, type: 'application/octet-stream', size: ef.size };
				const filePlainBuf = await c.subtle.decrypt({ name: 'AES-GCM', iv: ef.iv }, pushKey, ef.ct);
				const fileBytes = new Uint8Array(filePlainBuf);
				/** @type {StagedCaptureFile} */
				const restored = {
					name: meta.name || `attachment-${i + 1}`,
					type: meta.type || 'application/octet-stream',
					size: fileBytes.byteLength,
					data: fileBytes,
				};
				if (typeof Blob !== 'undefined') {
					restored.blob = new Blob([fileBytes], { type: restored.type });
				}
				files.push(restored);
			}
			decrypted.files = files;
		}
		return decrypted;
	}

	/**
	 * Reads all raw records from the object store inside an open database.
	 * @param {IDBDatabase} db
	 * @returns {Promise<StagedCaptureRecord[]>}
	 */
	function readAllRawRecords(db) {
		return new Promise((resolve, reject) => {
			const txn = db.transaction(STORE_NAME, 'readonly');
			const store = txn.objectStore(STORE_NAME);
			const req = store.getAll();
			req.onsuccess = (evt) => {
				const rows = /** @type {IDBRequest<StagedCaptureRecord[]>} */ (evt.target).result;
				resolve(Array.isArray(rows) ? rows : []);
			};
			req.onerror = (evt) => reject(/** @type {IDBRequest} */ (evt.target).error);
		});
	}

	/**
	 * Stages a capture item in `tiddlypwa-capture:<scopePathname>`, enforcing the 50-item
	 * and 100 MiB total storage caps (and 40 MiB per-file cap) and optionally encrypting at rest.
	 * @param {Partial<StagedCaptureRecord>} item
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Promise<StagedCaptureRecord>}
	 */
	async function stageCaptureItem(item, options) {
		const opts = options || {};
		const maxItems = typeof opts.maxItems === 'number' ? opts.maxItems : MAX_ITEMS;
		const maxTotalBytes = typeof opts.maxTotalBytes === 'number' ? opts.maxTotalBytes : MAX_TOTAL_BYTES;
		const pruneOnLimit = Boolean(opts.pruneOnLimit);

		const normalized = normalizeCaptureItem(item, opts);
		const toStore = opts.pushKey ? await encryptCaptureRecord(normalized, opts.pushKey, opts) : normalized;
		const itemBytes = typeof toStore.byteSize === 'number' ? toStore.byteSize : estimateItemBytes(toStore);

		if (itemBytes > maxTotalBytes) {
			const err = new Error(
				`Capture item (${itemBytes} bytes) exceeds maximum capture queue capacity (${maxTotalBytes} bytes)`,
			);
			/** @type {Error & { code?: string }} */ (err).code = 'ECAPTURE_MAX_BYTES';
			throw err;
		}

		const db = await openCaptureDb(opts);
		try {
			const existing = await readAllRawRecords(db);
			existing.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

			// Exclude same ID if overwriting an existing record
			const others = existing.filter((r) => r && r.id !== toStore.id);
			let totalBytes = others.reduce(
				(sum, r) => sum + (typeof r.byteSize === 'number' ? r.byteSize : estimateItemBytes(r)),
				0,
			);
			const toDeleteIds = [];

			if (others.length + 1 > maxItems) {
				if (!pruneOnLimit) {
					const err = new Error(`Capture staging queue is full (max ${maxItems} items)`);
					/** @type {Error & { code?: string }} */ (err).code = 'ECAPTURE_MAX_ITEMS';
					throw err;
				}
				while (others.length + 1 > maxItems && others.length > 0) {
					const oldest = others.shift();
					if (oldest) {
						toDeleteIds.push(oldest.id);
						totalBytes -= typeof oldest.byteSize === 'number' ? oldest.byteSize : estimateItemBytes(oldest);
					}
				}
			}

			if (totalBytes + itemBytes > maxTotalBytes) {
				if (!pruneOnLimit) {
					const err = new Error(
						`Capture staging queue byte limit exceeded (${totalBytes + itemBytes} > ${maxTotalBytes} bytes)`,
					);
					/** @type {Error & { code?: string }} */ (err).code = 'ECAPTURE_MAX_BYTES';
					throw err;
				}
				while (totalBytes + itemBytes > maxTotalBytes && others.length > 0) {
					const oldest = others.shift();
					if (oldest) {
						toDeleteIds.push(oldest.id);
						totalBytes -= typeof oldest.byteSize === 'number' ? oldest.byteSize : estimateItemBytes(oldest);
					}
				}
			}

			await new Promise((resolve, reject) => {
				const txn = db.transaction(STORE_NAME, 'readwrite');
				const store = txn.objectStore(STORE_NAME);
				for (const delId of toDeleteIds) {
					store.delete(delId);
				}
				store.put(toStore);
				txn.oncomplete = () => resolve(undefined);
				txn.onerror = () => reject(txn.error);
			});

			return toStore;
		} finally {
			db.close();
		}
	}

	/**
	 * Retrieves a single staged capture item by ID, decrypting if `options.pushKey` is provided.
	 * @param {string} id
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Promise<StagedCaptureRecord | null>}
	 */
	async function getCaptureItem(id, options) {
		if (!id) return null;
		const opts = options || {};
		const db = await openCaptureDb(opts);
		try {
			const record = await new Promise((resolve, reject) => {
				const txn = db.transaction(STORE_NAME, 'readonly');
				const req = txn.objectStore(STORE_NAME).get(id);
				req.onsuccess = (evt) =>
					resolve(/** @type {IDBRequest<StagedCaptureRecord | undefined>} */ (evt.target).result);
				req.onerror = (evt) => reject(/** @type {IDBRequest} */ (evt.target).error);
			});
			if (!record) return null;
			return await decryptCaptureRecord(record, opts.pushKey, opts);
		} finally {
			db.close();
		}
	}

	/**
	 * Lists all staged capture items in chronological order (oldest first).
	 * Decrypts encrypted records when `options.pushKey` is provided.
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Promise<StagedCaptureRecord[]>}
	 */
	async function listCaptureItems(options) {
		const opts = options || {};
		const db = await openCaptureDb(opts);
		try {
			const rows = await readAllRawRecords(db);
			rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
			const out = [];
			for (const row of rows) {
				out.push(await decryptCaptureRecord(row, opts.pushKey, opts));
			}
			return out;
		} finally {
			db.close();
		}
	}

	/**
	 * Deletes a single staged capture item by ID.
	 * @param {string} id
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Promise<void>}
	 */
	async function deleteCaptureItem(id, options) {
		if (!id) return;
		const db = await openCaptureDb(options);
		try {
			await new Promise((resolve, reject) => {
				const txn = db.transaction(STORE_NAME, 'readwrite');
				txn.objectStore(STORE_NAME).delete(id);
				txn.oncomplete = () => resolve(undefined);
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			db.close();
		}
	}

	/**
	 * Clears all staged capture items for the current scope.
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Promise<void>}
	 */
	async function clearCaptureItems(options) {
		const db = await openCaptureDb(options);
		try {
			await new Promise((resolve, reject) => {
				const txn = db.transaction(STORE_NAME, 'readwrite');
				txn.objectStore(STORE_NAME).clear();
				txn.oncomplete = () => resolve(undefined);
				txn.onerror = () => reject(txn.error);
			});
		} finally {
			db.close();
		}
	}

	/**
	 * Returns current queue usage statistics for the scope-isolated capture store.
	 * @param {CaptureStoreOptions} [options]
	 * @returns {Promise<{ count: number, totalBytes: number, maxItems: number, maxTotalBytes: number, remainingItems: number, remainingBytes: number }>}
	 */
	async function getCaptureStats(options) {
		const opts = options || {};
		const maxItems = typeof opts.maxItems === 'number' ? opts.maxItems : MAX_ITEMS;
		const maxTotalBytes = typeof opts.maxTotalBytes === 'number' ? opts.maxTotalBytes : MAX_TOTAL_BYTES;
		const db = await openCaptureDb(opts);
		try {
			const rows = await readAllRawRecords(db);
			const count = rows.length;
			const totalBytes = rows.reduce(
				(sum, r) => sum + (typeof r.byteSize === 'number' ? r.byteSize : estimateItemBytes(r)),
				0,
			);
			return {
				count,
				totalBytes,
				maxItems,
				maxTotalBytes,
				remainingItems: Math.max(0, maxItems - count),
				remainingBytes: Math.max(0, maxTotalBytes - totalBytes),
			};
		} finally {
			db.close();
		}
	}

	const api = {
		CAPTURE_DB_PREFIX,
		STORE_NAME,
		DB_VERSION,
		MAX_ITEMS,
		MAX_TOTAL_BYTES,
		MAX_FILE_BYTES,
		resolveScopePathname,
		getCaptureDbName,
		openCaptureDb,
		estimateItemBytes,
		stageCaptureItem,
		getCaptureItem,
		listCaptureItems,
		deleteCaptureItem,
		clearCaptureItems,
		getCaptureStats,
	};

	if (typeof exports !== 'undefined') {
		Object.assign(exports, api);
	}
	if (typeof module !== 'undefined' && module && module.exports) {
		module.exports = api;
	}
	if (root && typeof root === 'object') {
		/** @type {Record<string, unknown>} */ (root).TiddlyPWACaptureStore = api;
	}
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
