export const CAPTURE_DB_PREFIX = 'tiddlypwa-capture:';
export const STORE_NAME = 'items';
export const DB_VERSION = 1;
export const MAX_ITEMS = 50;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_FILE_BYTES = 40 * 1024 * 1024;

export interface StagedCaptureFile {
	name: string;
	type: string;
	size: number;
	blob?: Blob;
	data?: ArrayBuffer | Uint8Array;
}

export interface StagedCaptureRecord {
	id: string;
	source: string;
	createdAt: number;
	status?: string;
	routeHint?: string;
	title?: string;
	text?: string;
	url?: string;
	tags?: string[];
	fields?: Record<string, string>;
	files?: StagedCaptureFile[];
	byteSize?: number;
	encrypted?: boolean;
	iv?: Uint8Array<ArrayBuffer>;
	ct?: Uint8Array<ArrayBuffer>;
	encFiles?: Array<{ iv: Uint8Array<ArrayBuffer>; ct: Uint8Array<ArrayBuffer>; size: number }>;
}

export interface CaptureStoreOptions {
	scopePathname?: string;
	indexedDB?: IDBFactory;
	pushKey?: CryptoKey | null;
	crypto?: Crypto;
	maxItems?: number;
	maxTotalBytes?: number;
	maxFileBytes?: number;
	pruneOnLimit?: boolean;
}

function withCode(message: string, code: string): Error & { code: string } {
	const err = new Error(message) as Error & { code: string };
	err.code = code;
	return err;
}

export function resolveScopePathname(scopePathname?: string): string {
	if (typeof scopePathname === 'string' && scopePathname.trim().length > 0) {
		const trimmed = scopePathname.trim();
		try {
			if (/^https?:\/\//i.test(trimmed)) {
				return new URL('.', trimmed).pathname;
			}
			const withLeading = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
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
		const g = globalThis as unknown as {
			registration?: { scope?: string };
			location?: { href?: string; pathname?: string };
		};
		if (g.registration && typeof g.registration.scope === 'string') {
			return new URL('.', g.registration.scope).pathname;
		}
		if (g.location && typeof g.location.href === 'string') {
			return new URL('.', g.location.href).pathname;
		}
		if (g.location && typeof g.location.pathname === 'string') {
			return resolveScopePathname(g.location.pathname);
		}
	} catch (_e) {
		// fallback
	}
	return '/';
}

export function getCaptureDbName(scopePathname?: string): string {
	return `${CAPTURE_DB_PREFIX}${resolveScopePathname(scopePathname)}`;
}

function getIndexedDB(options?: CaptureStoreOptions): IDBFactory {
	const g = globalThis as unknown as { indexedDB?: IDBFactory };
	const idb = options?.indexedDB || g.indexedDB;
	if (!idb || typeof idb.open !== 'function') {
		throw withCode('IndexedDB is not available in this environment', 'ENOINDEXEDDB');
	}
	return idb;
}

function getCrypto(options?: CaptureStoreOptions): Crypto {
	const g = globalThis as unknown as { crypto?: Crypto };
	const c = options?.crypto || g.crypto;
	if (!c) {
		throw new Error('Web Crypto API is not available in this environment');
	}
	return c;
}

function generateCaptureId(options?: CaptureStoreOptions): string {
	try {
		const c = getCrypto(options);
		if (typeof c.randomUUID === 'function') {
			return c.randomUUID();
		}
	} catch (_e) {
		// fallback
	}
	return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function fileToBytes(file: StagedCaptureFile): Promise<Uint8Array<ArrayBuffer>> {
	if (!file) return new Uint8Array(0);
	if (file.data instanceof Uint8Array) return new Uint8Array(file.data);
	if (file.data instanceof ArrayBuffer) return new Uint8Array(file.data);
	if (ArrayBuffer.isView(file.data)) {
		const view = file.data as ArrayBufferView;
		return new Uint8Array(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
	}
	if (file.blob && typeof file.blob.arrayBuffer === 'function') {
		return new Uint8Array(await file.blob.arrayBuffer());
	}
	return new Uint8Array(0);
}

function getFileByteSize(file: StagedCaptureFile): number {
	if (!file || typeof file !== 'object') return 0;
	if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0) {
		return Math.floor(file.size);
	}
	if (file.blob && typeof file.blob.size === 'number') return file.blob.size;
	if (file.data instanceof Uint8Array || file.data instanceof ArrayBuffer) return file.data.byteLength;
	if (ArrayBuffer.isView(file.data)) return (file.data as ArrayBufferView).byteLength;
	return 0;
}

export function estimateItemBytes(item: Partial<StagedCaptureRecord>): number {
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

export function openCaptureDb(options?: CaptureStoreOptions): Promise<IDBDatabase> {
	const idb = getIndexedDB(options);
	const dbName = getCaptureDbName(options?.scopePathname);
	return new Promise((resolve, reject) => {
		const req = idb.open(dbName, DB_VERSION);
		req.onupgradeneeded = (evt) => {
			const db = (evt.target as IDBOpenDBRequest).result;
			if (!db.objectStoreNames.contains(STORE_NAME)) {
				db.createObjectStore(STORE_NAME, { keyPath: 'id' });
			}
		};
		req.onsuccess = (evt) => {
			const db = (evt.target as IDBOpenDBRequest).result;
			db.onversionchange = () => {
				try {
					db.close();
				} catch (_e) {
					// ignore
				}
			};
			resolve(db);
		};
		req.onerror = (evt) => reject((evt.target as IDBOpenDBRequest).error);
	});
}

function normalizeCaptureItem(
	item: Partial<StagedCaptureRecord>,
	options?: CaptureStoreOptions,
): StagedCaptureRecord {
	const src = item && typeof item === 'object' ? item : {};
	const maxFileBytes = typeof options?.maxFileBytes === 'number' ? options.maxFileBytes : MAX_FILE_BYTES;
	const normalizedFiles: StagedCaptureFile[] = [];
	if (Array.isArray(src.files)) {
		for (const f of src.files) {
			if (!f || typeof f !== 'object') continue;
			const size = getFileByteSize(f);
			if (size > maxFileBytes) {
				throw withCode(
					`Capture file "${f.name || 'unnamed'}" (${size} bytes) exceeds ${maxFileBytes} byte per-file limit`,
					'ECAPTURE_FILE_TOO_LARGE',
				);
			}
			const entry: StagedCaptureFile = {
				name: typeof f.name === 'string' && f.name.trim() ? f.name.trim() : 'attachment',
				type: typeof f.type === 'string' && f.type.trim() ? f.type.trim() : 'application/octet-stream',
				size,
			};
			if (f.blob) entry.blob = f.blob;
			if (f.data) entry.data = f.data;
			normalizedFiles.push(entry);
		}
	}

	const record: StagedCaptureRecord = {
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
		const cleanFields: Record<string, string> = {};
		for (const [k, v] of Object.entries(src.fields)) {
			if (v !== undefined && v !== null) cleanFields[k] = String(v);
		}
		record.fields = cleanFields;
	}
	if (normalizedFiles.length > 0) record.files = normalizedFiles;
	record.byteSize = estimateItemBytes(record);
	return record;
}

async function encryptCaptureRecord(
	record: StagedCaptureRecord,
	pushKey: CryptoKey,
	options?: CaptureStoreOptions,
): Promise<StagedCaptureRecord> {
	const c = getCrypto(options);
	const fileMeta: Array<{ name: string; type: string; size: number }> = [];
	const encFiles: Array<{ iv: Uint8Array<ArrayBuffer>; ct: Uint8Array<ArrayBuffer>; size: number }> = [];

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

	const encryptedRecord: StagedCaptureRecord = {
		id: record.id,
		source: record.source,
		createdAt: record.createdAt,
		status: record.status || 'pending',
		encrypted: true,
		iv,
		ct,
	};
	if (encFiles.length > 0) encryptedRecord.encFiles = encFiles;
	encryptedRecord.byteSize = estimateItemBytes(encryptedRecord);
	return encryptedRecord;
}

async function decryptCaptureRecord(
	record: StagedCaptureRecord,
	pushKey: CryptoKey | null | undefined,
	options?: CaptureStoreOptions,
): Promise<StagedCaptureRecord> {
	if (!record || !record.encrypted || !pushKey || !record.iv || !record.ct) {
		return record;
	}
	const c = getCrypto(options);
	const plainBuf = await c.subtle.decrypt({ name: 'AES-GCM', iv: record.iv }, pushKey, record.ct);
	const payload = JSON.parse(new TextDecoder().decode(plainBuf)) as {
		routeHint?: string;
		title?: string;
		text?: string;
		url?: string;
		tags?: string[];
		fields?: Record<string, string>;
		fileMeta?: Array<{ name?: string; type?: string; size?: number }>;
	};

	const decrypted: StagedCaptureRecord = {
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
		const files: StagedCaptureFile[] = [];
		for (let i = 0; i < record.encFiles.length; i++) {
			const ef = record.encFiles[i];
			const meta = metaList[i] || { name: `attachment-${i + 1}`, type: 'application/octet-stream', size: ef.size };
			const filePlainBuf = await c.subtle.decrypt({ name: 'AES-GCM', iv: ef.iv }, pushKey, ef.ct);
			const fileBytes = new Uint8Array(filePlainBuf);
			const restored: StagedCaptureFile = {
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

function readAllRawRecords(db: IDBDatabase): Promise<StagedCaptureRecord[]> {
	return new Promise((resolve, reject) => {
		const txn = db.transaction(STORE_NAME, 'readonly');
		const store = txn.objectStore(STORE_NAME);
		const req = store.getAll();
		req.onsuccess = (evt) => {
			const rows = (evt.target as IDBRequest<StagedCaptureRecord[]>).result;
			resolve(Array.isArray(rows) ? rows : []);
		};
		req.onerror = (evt) => reject((evt.target as IDBRequest).error);
	});
}

export async function stageCaptureItem(
	item: Partial<StagedCaptureRecord>,
	options?: CaptureStoreOptions,
): Promise<StagedCaptureRecord> {
	const opts = options || {};
	const maxItems = typeof opts.maxItems === 'number' ? opts.maxItems : MAX_ITEMS;
	const maxTotalBytes = typeof opts.maxTotalBytes === 'number' ? opts.maxTotalBytes : MAX_TOTAL_BYTES;
	const pruneOnLimit = Boolean(opts.pruneOnLimit);

	const normalized = normalizeCaptureItem(item, opts);
	const toStore = opts.pushKey ? await encryptCaptureRecord(normalized, opts.pushKey, opts) : normalized;
	const itemBytes = typeof toStore.byteSize === 'number' ? toStore.byteSize : estimateItemBytes(toStore);

	if (itemBytes > maxTotalBytes) {
		throw withCode(
			`Capture item (${itemBytes} bytes) exceeds maximum capture queue capacity (${maxTotalBytes} bytes)`,
			'ECAPTURE_MAX_BYTES',
		);
	}

	const db = await openCaptureDb(opts);
	try {
		const existing = await readAllRawRecords(db);
		existing.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

		const others = existing.filter((r) => r && r.id !== toStore.id);
		let totalBytes = others.reduce(
			(sum, r) => sum + (typeof r.byteSize === 'number' ? r.byteSize : estimateItemBytes(r)),
			0,
		);
		const toDeleteIds: string[] = [];

		if (others.length + 1 > maxItems) {
			if (!pruneOnLimit) {
				throw withCode(`Capture staging queue is full (max ${maxItems} items)`, 'ECAPTURE_MAX_ITEMS');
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
				throw withCode(
					`Capture staging queue byte limit exceeded (${totalBytes + itemBytes} > ${maxTotalBytes} bytes)`,
					'ECAPTURE_MAX_BYTES',
				);
			}
			while (totalBytes + itemBytes > maxTotalBytes && others.length > 0) {
				const oldest = others.shift();
				if (oldest) {
					toDeleteIds.push(oldest.id);
					totalBytes -= typeof oldest.byteSize === 'number' ? oldest.byteSize : estimateItemBytes(oldest);
				}
			}
		}

		await new Promise<void>((resolve, reject) => {
			const txn = db.transaction(STORE_NAME, 'readwrite');
			const store = txn.objectStore(STORE_NAME);
			for (const delId of toDeleteIds) {
				store.delete(delId);
			}
			store.put(toStore);
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});

		return toStore;
	} finally {
		db.close();
	}
}

export async function getCaptureItem(
	id: string,
	options?: CaptureStoreOptions,
): Promise<StagedCaptureRecord | null> {
	if (!id) return null;
	const opts = options || {};
	const db = await openCaptureDb(opts);
	try {
		const record = await new Promise<StagedCaptureRecord | undefined>((resolve, reject) => {
			const txn = db.transaction(STORE_NAME, 'readonly');
			const req = txn.objectStore(STORE_NAME).get(id);
			req.onsuccess = (evt) => resolve((evt.target as IDBRequest<StagedCaptureRecord | undefined>).result);
			req.onerror = (evt) => reject((evt.target as IDBRequest).error);
		});
		if (!record) return null;
		return await decryptCaptureRecord(record, opts.pushKey, opts);
	} finally {
		db.close();
	}
}

export async function listCaptureItems(options?: CaptureStoreOptions): Promise<StagedCaptureRecord[]> {
	const opts = options || {};
	const db = await openCaptureDb(opts);
	try {
		const rows = await readAllRawRecords(db);
		rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
		const out: StagedCaptureRecord[] = [];
		for (const row of rows) {
			out.push(await decryptCaptureRecord(row, opts.pushKey, opts));
		}
		return out;
	} finally {
		db.close();
	}
}

export async function deleteCaptureItem(id: string, options?: CaptureStoreOptions): Promise<void> {
	if (!id) return;
	const db = await openCaptureDb(options);
	try {
		await new Promise<void>((resolve, reject) => {
			const txn = db.transaction(STORE_NAME, 'readwrite');
			txn.objectStore(STORE_NAME).delete(id);
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} finally {
		db.close();
	}
}

export async function clearCaptureItems(options?: CaptureStoreOptions): Promise<void> {
	const db = await openCaptureDb(options);
	try {
		await new Promise<void>((resolve, reject) => {
			const txn = db.transaction(STORE_NAME, 'readwrite');
			txn.objectStore(STORE_NAME).clear();
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} finally {
		db.close();
	}
}

export async function getCaptureStats(options?: CaptureStoreOptions): Promise<{
	count: number;
	totalBytes: number;
	maxItems: number;
	maxTotalBytes: number;
	remainingItems: number;
	remainingBytes: number;
}> {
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
