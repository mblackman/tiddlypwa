// deno-lint-ignore-file no-explicit-any
/**
 * Reusable, spec-compliant in-memory IndexedDB mock for TiddlyPWA client & plugin unit tests.
 *
 * Supports:
 * - Object stores with `keyPath` (in-line keys) or out-of-line keys, plus `autoIncrement`
 * - Secondary indexes (`createIndex`, `index(name)`) with `get`, `getKey`, `getAll`, `getAllKeys`, `count`, `openCursor`, `openKeyCursor`
 * - Store operations: `get`, `getKey`, `put`, `add`, `delete`, `clear`, `getAll`, `getAllKeys`, `count`, `openCursor`, `openKeyCursor`
 * - Key ranges (`MockIDBKeyRange`: `only`, `lowerBound`, `upperBound`, `bound`)
 * - Transaction lifecycle (`oncomplete`, `onerror`, `onabort`, `abort()`) with microtask scheduling
 *   (no lingering timers so Deno's async-op leak sanitizer stays clean)
 * - Factory API (`createMockIndexedDbFactory`) supporting `open()` with `onupgradeneeded` and `deleteDatabase()`
 */

export type MockTransactionMode = 'readonly' | 'readwrite' | 'versionchange';
export type MockCursorDirection = 'next' | 'nextunique' | 'prev' | 'prevunique';
export interface MockDomStringList extends Array<string> {
	contains(name: string): boolean;
	item(index: number): string | null;
}

export interface MockIndexConfig {
	name: string;
	keyPath: string;
	unique?: boolean;
}

export interface MockStoreConfig {
	keyPath?: string | null;
	autoIncrement?: boolean;
	indexes?: MockIndexConfig[];
}

export interface MockKeyRangeLike {
	lower?: unknown;
	upper?: unknown;
	lowerOpen?: boolean;
	upperOpen?: boolean;
}

export class MockIDBKeyRange implements MockKeyRangeLike {
	readonly lower: unknown;
	readonly upper: unknown;
	readonly lowerOpen: boolean;
	readonly upperOpen: boolean;

	constructor(lower: unknown, upper: unknown, lowerOpen = false, upperOpen = false) {
		this.lower = lower;
		this.upper = upper;
		this.lowerOpen = lowerOpen;
		this.upperOpen = upperOpen;
	}

	static only(value: unknown): MockIDBKeyRange {
		return new MockIDBKeyRange(value, value, false, false);
	}

	static lowerBound(lower: unknown, open = false): MockIDBKeyRange {
		return new MockIDBKeyRange(lower, undefined, open, false);
	}

	static upperBound(upper: unknown, open = false): MockIDBKeyRange {
		return new MockIDBKeyRange(undefined, upper, false, open);
	}

	static bound(lower: unknown, upper: unknown, lowerOpen = false, upperOpen = false): MockIDBKeyRange {
		return new MockIDBKeyRange(lower, upper, lowerOpen, upperOpen);
	}

	includes(key: unknown): boolean {
		return matchesKeyQuery(key, this);
	}
}

/**
 * Normalizes an IndexedDB key (including ArrayBuffer, TypedArray, Date, Array, primitives)
 * into a deterministic string map key.
 */
export function toIdbKey(k: unknown): string {
	if (k instanceof ArrayBuffer) {
		return Array.from(new Uint8Array(k)).join(',');
	}
	if (ArrayBuffer.isView(k)) {
		return Array.from(new Uint8Array(k.buffer, k.byteOffset, k.byteLength)).join(',');
	}
	if (k instanceof Date) {
		return `date:${k.getTime()}`;
	}
	if (Array.isArray(k)) {
		return `arr:[${k.map((item) => toIdbKey(item)).join('|')}]`;
	}
	return String(k);
}

function getKeyTypeRank(k: unknown): number {
	if (typeof k === 'number') return 1;
	if (k instanceof Date) return 2;
	if (typeof k === 'string') return 3;
	if (k instanceof ArrayBuffer || ArrayBuffer.isView(k)) return 4;
	if (Array.isArray(k)) return 5;
	return 6;
}

function toBytes(k: ArrayBuffer | ArrayBufferView): Uint8Array {
	if (k instanceof ArrayBuffer) return new Uint8Array(k);
	return new Uint8Array(k.buffer, k.byteOffset, k.byteLength);
}

/**
 * Compares two IndexedDB keys according to the IndexedDB key ordering spec
 * (number < Date < string < binary < array).
 */
export function compareIdbKeys(a: unknown, b: unknown): number {
	const rankA = getKeyTypeRank(a);
	const rankB = getKeyTypeRank(b);
	if (rankA !== rankB) return rankA - rankB;

	if (typeof a === 'number' && typeof b === 'number') {
		return a < b ? -1 : a > b ? 1 : 0;
	}
	if (a instanceof Date && b instanceof Date) {
		const ta = a.getTime();
		const tb = b.getTime();
		return ta < tb ? -1 : ta > tb ? 1 : 0;
	}
	if (typeof a === 'string' && typeof b === 'string') {
		return a < b ? -1 : a > b ? 1 : 0;
	}
	if (
		(a instanceof ArrayBuffer || ArrayBuffer.isView(a)) &&
		(b instanceof ArrayBuffer || ArrayBuffer.isView(b))
	) {
		const ba = toBytes(a);
		const bb = toBytes(b);
		const len = Math.min(ba.length, bb.length);
		for (let i = 0; i < len; i++) {
			if (ba[i] !== bb[i]) return ba[i] - bb[i];
		}
		return ba.length - bb.length;
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		const len = Math.min(a.length, b.length);
		for (let i = 0; i < len; i++) {
			const c = compareIdbKeys(a[i], b[i]);
			if (c !== 0) return c;
		}
		return a.length - b.length;
	}
	const sa = toIdbKey(a);
	const sb = toIdbKey(b);
	return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function isKeyRange(query: unknown): query is MockKeyRangeLike {
	return Boolean(
		query &&
			typeof query === 'object' &&
			(query instanceof MockIDBKeyRange ||
				'lower' in query ||
				'upper' in query ||
				'lowerOpen' in query ||
				'upperOpen' in query),
	);
}

function matchesKeyQuery(candidateKey: unknown, query?: unknown): boolean {
	if (query === undefined || query === null) return true;
	if (isKeyRange(query)) {
		if (query.lower !== undefined) {
			const cmp = compareIdbKeys(candidateKey, query.lower);
			if (query.lowerOpen ? cmp <= 0 : cmp < 0) return false;
		}
		if (query.upper !== undefined) {
			const cmp = compareIdbKeys(candidateKey, query.upper);
			if (query.upperOpen ? cmp >= 0 : cmp > 0) return false;
		}
		return true;
	}
	return toIdbKey(candidateKey) === toIdbKey(query);
}

function extractKeyPath(value: unknown, keyPath: string): unknown {
	if (!value || typeof value !== 'object') return undefined;
	const parts = keyPath.split('.');
	let cur: any = value;
	for (const part of parts) {
		if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
		cur = cur[part];
	}
	return cur;
}

/**
 * Clones values stored in mock IDB using structuredClone when possible, with a safe
 * fallback for non-cloneable runtime objects like WebCrypto CryptoKey handles.
 */
function cloneIdbValue<T>(value: T): T {
	if (value === null || value === undefined || typeof value !== 'object') {
		return value;
	}
	try {
		return structuredClone(value);
	} catch (_e) {
		return fallbackClone(value) as T;
	}
}

function fallbackClone(value: unknown): unknown {
	if (value === null || value === undefined || typeof value !== 'object') {
		return value;
	}
	if (value instanceof Date) return new Date(value.getTime());
	if (value instanceof ArrayBuffer) return value.slice(0);
	if (value instanceof Uint8Array) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) {
		const copy = new Uint8Array(value.byteLength);
		copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
		return copy;
	}
	if (Array.isArray(value)) return value.map((item) => fallbackClone(item));
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		// Preserve opaque host objects such as CryptoKey
		return value;
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		out[k] = fallbackClone(v);
	}
	return out;
}

interface InternalStoreState {
	name: string;
	keyPath: string | null;
	autoIncrement: boolean;
	nextAutoKey: number;
	/** Primary key string -> stored record (exposed directly for test inspection/seeding). */
	map: Map<string, any>;
	/** Primary key string -> original typed key (for cursor.key & key ordering). */
	rawKeys: Map<string, unknown>;
	indexes: Map<string, MockIndexConfig>;
}

function makeDomStringList(getNames: () => string[]): MockDomStringList {
	const arr = getNames() as unknown as MockDomStringList;
	Object.defineProperty(arr, 'contains', {
		enumerable: false,
		value: (name: string) => getNames().includes(name),
	});
	Object.defineProperty(arr, 'item', {
		enumerable: false,
		value: (idx: number) => getNames()[idx] ?? null,
	});
	return arr;
}

interface MockRequestInternal<T = any> {
	onsuccess: ((evt: { target: MockRequestInternal<T> }) => void) | null;
	onerror: ((evt: { target: MockRequestInternal<T>; preventDefault?: () => void }) => void) | null;
	result: T;
	error: unknown;
	readyState: 'pending' | 'done';
	source: unknown;
	transaction: unknown;
}

class MockTransactionImpl {
	readonly mode: MockTransactionMode;
	readonly objectStoreNames: MockDomStringList;
	readonly db: MockDatabaseImpl;
	oncomplete: ((evt: { target: MockTransactionImpl }) => void) | null = null;
	onerror: ((evt: { target: MockTransactionImpl }) => void) | null = null;
	onabort: ((evt: { target: MockTransactionImpl }) => void) | null = null;
	error: unknown = null;

	private readonly _storeNames: string[];
	private _pending = 0;
	private _completed = false;
	private _aborted = false;
	private _completionScheduled = false;

	constructor(db: MockDatabaseImpl, storeNames: string[], mode: MockTransactionMode) {
		this.db = db;
		this._storeNames = storeNames;
		this.mode = mode;
		this.objectStoreNames = makeDomStringList(() => [...this._storeNames]);
		// Ensure even an empty transaction completes cleanly
		this._scheduleCompletionCheck();
	}

	_beginOp(): void {
		this._pending++;
	}

	_endOp(err?: unknown): void {
		this._pending = Math.max(0, this._pending - 1);
		if (err !== undefined) {
			this.error = err;
			if (!this._aborted && !this._completed) {
				this._aborted = true;
				this.onerror?.({ target: this });
				this.onabort?.({ target: this });
			}
			return;
		}
		if (this._pending === 0) {
			this._scheduleCompletionCheck();
		}
	}

	private _scheduleCompletionCheck(): void {
		if (this._completionScheduled || this._completed || this._aborted) return;
		this._completionScheduled = true;
		queueMicrotask(() => {
			queueMicrotask(() => {
				this._completionScheduled = false;
				if (!this._completed && !this._aborted && this._pending === 0) {
					this._completed = true;
					this.oncomplete?.({ target: this });
				}
			});
		});
	}

	_makeRequest<T>(source: unknown, executor: () => T): MockRequestInternal<T> {
		this._beginOp();
		const req: MockRequestInternal<T> = {
			onsuccess: null,
			onerror: null,
			result: undefined as unknown as T,
			error: null,
			readyState: 'pending',
			source,
			transaction: this,
		};
		queueMicrotask(() => {
			if (this._aborted) {
				req.readyState = 'done';
				req.error = this.error || new DOMException('Transaction aborted', 'AbortError');
				this._endOp();
				return;
			}
			try {
				req.result = executor();
				req.readyState = 'done';
				req.onsuccess?.({ target: req });
				this._endOp();
			} catch (err) {
				req.error = err;
				req.readyState = 'done';
				let prevented = false;
				req.onerror?.({
					target: req,
					preventDefault: () => {
						prevented = true;
					},
				});
				if (prevented) {
					this._endOp();
				} else {
					this._endOp(err);
				}
			}
		});
		return req;
	}

	abort(): void {
		if (this._completed || this._aborted) return;
		this._aborted = true;
		this.error = new DOMException('Transaction aborted', 'AbortError');
		this.onabort?.({ target: this });
	}

	objectStore(name?: string): MockObjectStoreHandle {
		const targetName = name || this._storeNames[0];
		if (!this._storeNames.includes(targetName)) {
			throw new DOMException(`Object store "${targetName}" is not in transaction scope`, 'NotFoundError');
		}
		const state = this.db._getStoreState(targetName);
		if (!state) {
			throw new DOMException(`Object store "${targetName}" not found`, 'NotFoundError');
		}
		return new MockObjectStoreHandle(this, state);
	}
}

function getEffectiveRawKey(state: InternalStoreState, strKey: string, val: any): unknown {
	if (state.rawKeys.has(strKey)) return state.rawKeys.get(strKey);
	if (state.keyPath && val && typeof val === 'object') {
		const extracted = extractKeyPath(val, state.keyPath);
		if (extracted !== undefined) return extracted;
	}
	return strKey;
}

function collectStoreEntries(
	state: InternalStoreState,
	query?: unknown,
	direction: MockCursorDirection = 'next',
): Array<{ strKey: string; key: unknown; value: any }> {
	const entries: Array<{ strKey: string; key: unknown; value: any }> = [];
	for (const [strKey, val] of state.map.entries()) {
		const rawKey = getEffectiveRawKey(state, strKey, val);
		if (matchesKeyQuery(rawKey, query)) {
			entries.push({ strKey, key: rawKey, value: val });
		}
	}
	entries.sort((a, b) => compareIdbKeys(a.key, b.key));
	if (direction === 'prev' || direction === 'prevunique') {
		entries.reverse();
	}
	return entries;
}

function collectIndexEntries(
	state: InternalStoreState,
	idxCfg: MockIndexConfig,
	query?: unknown,
	direction: MockCursorDirection = 'next',
): Array<{ strKey: string; indexKey: unknown; primaryKey: unknown; value: any }> {
	const entries: Array<{ strKey: string; indexKey: unknown; primaryKey: unknown; value: any }> = [];
	for (const [strKey, val] of state.map.entries()) {
		const indexKey = extractKeyPath(val, idxCfg.keyPath);
		if (indexKey === undefined || indexKey === null) continue;
		if (matchesKeyQuery(indexKey, query)) {
			const primaryKey = getEffectiveRawKey(state, strKey, val);
			entries.push({ strKey, indexKey, primaryKey, value: val });
		}
	}
	entries.sort((a, b) => {
		const cmp = compareIdbKeys(a.indexKey, b.indexKey);
		return cmp !== 0 ? cmp : compareIdbKeys(a.primaryKey, b.primaryKey);
	});
	if (direction === 'prev' || direction === 'prevunique') {
		entries.reverse();
	}
	if (direction === 'nextunique' || direction === 'prevunique') {
		const seen = new Set<string>();
		return entries.filter((e) => {
			const k = toIdbKey(e.indexKey);
			if (seen.has(k)) return false;
			seen.add(k);
			return true;
		});
	}
	return entries;
}

class MockIndexHandle {
	readonly name: string;
	readonly keyPath: string;
	readonly unique: boolean;
	readonly objectStore: MockObjectStoreHandle;

	private readonly _txn: MockTransactionImpl;
	private readonly _state: InternalStoreState;
	private readonly _cfg: MockIndexConfig;

	constructor(txn: MockTransactionImpl, store: MockObjectStoreHandle, state: InternalStoreState, cfg: MockIndexConfig) {
		this._txn = txn;
		this.objectStore = store;
		this._state = state;
		this._cfg = cfg;
		this.name = cfg.name;
		this.keyPath = cfg.keyPath;
		this.unique = Boolean(cfg.unique);
	}

	get(query: unknown): MockRequestInternal<any> {
		return this._txn._makeRequest(this, () => {
			const entries = collectIndexEntries(this._state, this._cfg, query);
			return entries.length > 0 ? cloneIdbValue(entries[0].value) : undefined;
		});
	}

	getKey(query: unknown): MockRequestInternal<unknown> {
		return this._txn._makeRequest(this, () => {
			const entries = collectIndexEntries(this._state, this._cfg, query);
			return entries.length > 0 ? cloneIdbValue(entries[0].primaryKey) : undefined;
		});
	}

	getAll(query?: unknown, count?: number): MockRequestInternal<any[]> {
		return this._txn._makeRequest(this, () => {
			const entries = collectIndexEntries(this._state, this._cfg, query);
			const slice = typeof count === 'number' && count >= 0 ? entries.slice(0, count) : entries;
			return slice.map((e) => cloneIdbValue(e.value));
		});
	}

	getAllKeys(query?: unknown, count?: number): MockRequestInternal<unknown[]> {
		return this._txn._makeRequest(this, () => {
			const entries = collectIndexEntries(this._state, this._cfg, query);
			const slice = typeof count === 'number' && count >= 0 ? entries.slice(0, count) : entries;
			return slice.map((e) => cloneIdbValue(e.primaryKey));
		});
	}

	count(query?: unknown): MockRequestInternal<number> {
		return this._txn._makeRequest(this, () => {
			return collectIndexEntries(this._state, this._cfg, query).length;
		});
	}

	openCursor(query?: unknown, direction: MockCursorDirection = 'next'): MockRequestInternal<any> {
		return this._openCursorInternal(query, direction, true);
	}

	openKeyCursor(query?: unknown, direction: MockCursorDirection = 'next'): MockRequestInternal<any> {
		return this._openCursorInternal(query, direction, false);
	}

	private _openCursorInternal(
		query: unknown,
		direction: MockCursorDirection,
		withValue: boolean,
	): MockRequestInternal<any> {
		const entries = collectIndexEntries(this._state, this._cfg, query, direction);
		let idx = 0;
		const req: MockRequestInternal<any> = {
			onsuccess: null,
			onerror: null,
			result: null,
			error: null,
			readyState: 'pending',
			source: this,
			transaction: this._txn,
		};

		const step = () => {
			this._txn._beginOp();
			queueMicrotask(() => {
				if (idx >= entries.length) {
					req.result = null;
					req.readyState = 'done';
					req.onsuccess?.({ target: req });
					this._txn._endOp();
					return;
				}
				const entry = entries[idx++];
				const cursor: Record<string, any> = {
					source: this,
					direction,
					key: cloneIdbValue(entry.indexKey),
					primaryKey: cloneIdbValue(entry.primaryKey),
					continue: () => step(),
					advance: (n: number) => {
						idx += Math.max(0, n - 1);
						step();
					},
					update: (nextVal: any) => {
						return this.objectStore.put(nextVal, this._state.keyPath ? undefined : entry.primaryKey);
					},
					delete: () => {
						return this.objectStore.delete(entry.primaryKey);
					},
				};
				if (withValue) {
					cursor.value = cloneIdbValue(entry.value);
				}
				req.result = cursor;
				req.readyState = 'done';
				req.onsuccess?.({ target: req });
				this._txn._endOp();
			});
		};
		step();
		return req;
	}
}

class MockObjectStoreHandle {
	readonly name: string;
	readonly keyPath: string | null;
	readonly autoIncrement: boolean;
	readonly indexNames: MockDomStringList;
	readonly transaction: MockTransactionImpl;

	private readonly _txn: MockTransactionImpl;
	private readonly _state: InternalStoreState;

	constructor(txn: MockTransactionImpl, state: InternalStoreState) {
		this._txn = txn;
		this.transaction = txn;
		this._state = state;
		this.name = state.name;
		this.keyPath = state.keyPath;
		this.autoIncrement = state.autoIncrement;
		this.indexNames = makeDomStringList(() => [...this._state.indexes.keys()]);
	}

	private _assertWritable(): void {
		if (this._txn.mode === 'readonly') {
			throw new DOMException('Transaction is read-only', 'ReadOnlyError');
		}
	}

	private _resolveWriteKey(val: any, explicitKey?: unknown): { rawKey: unknown; strKey: string } {
		let rawKey: unknown = explicitKey;
		if (rawKey === undefined && this._state.keyPath) {
			rawKey = extractKeyPath(val, this._state.keyPath);
		}
		if (rawKey === undefined && this._state.autoIncrement) {
			rawKey = this._state.nextAutoKey++;
			if (this._state.keyPath && val && typeof val === 'object') {
				val[this._state.keyPath] = rawKey;
			}
		}
		if (rawKey === undefined) {
			throw new DOMException('Unable to derive key for object store write', 'DataError');
		}
		return { rawKey, strKey: toIdbKey(rawKey) };
	}

	createIndex(name: string, keyPath: string, options?: { unique?: boolean }): MockIndexHandle {
		const cfg: MockIndexConfig = { name, keyPath, unique: Boolean(options?.unique) };
		this._state.indexes.set(name, cfg);
		return new MockIndexHandle(this._txn, this, this._state, cfg);
	}

	deleteIndex(name: string): void {
		this._state.indexes.delete(name);
	}

	index(name: string): MockIndexHandle {
		const cfg = this._state.indexes.get(name);
		if (!cfg) {
			throw new DOMException(`Index "${name}" not found on store "${this.name}"`, 'NotFoundError');
		}
		return new MockIndexHandle(this._txn, this, this._state, cfg);
	}

	get(query: unknown): MockRequestInternal<any> {
		return this._txn._makeRequest(this, () => {
			if (isKeyRange(query)) {
				const entries = collectStoreEntries(this._state, query);
				return entries.length > 0 ? cloneIdbValue(entries[0].value) : undefined;
			}
			const v = this._state.map.get(toIdbKey(query));
			return v !== undefined ? cloneIdbValue(v) : undefined;
		});
	}

	getKey(query: unknown): MockRequestInternal<unknown> {
		return this._txn._makeRequest(this, () => {
			const entries = collectStoreEntries(this._state, query);
			return entries.length > 0 ? cloneIdbValue(entries[0].key) : undefined;
		});
	}

	put(val: any, key?: unknown): MockRequestInternal<unknown> {
		this._assertWritable();
		return this._txn._makeRequest(this, () => {
			const cloned = cloneIdbValue(val);
			const { rawKey, strKey } = this._resolveWriteKey(cloned, key);
			this._checkUniqueIndexes(cloned, strKey);
			this._state.map.set(strKey, cloned);
			this._state.rawKeys.set(strKey, cloneIdbValue(rawKey));
			return cloneIdbValue(rawKey);
		});
	}

	add(val: any, key?: unknown): MockRequestInternal<unknown> {
		this._assertWritable();
		return this._txn._makeRequest(this, () => {
			const cloned = cloneIdbValue(val);
			const { rawKey, strKey } = this._resolveWriteKey(cloned, key);
			if (this._state.map.has(strKey)) {
				throw new DOMException('Key already exists in the object store', 'ConstraintError');
			}
			this._checkUniqueIndexes(cloned, strKey);
			this._state.map.set(strKey, cloned);
			this._state.rawKeys.set(strKey, cloneIdbValue(rawKey));
			return cloneIdbValue(rawKey);
		});
	}

	private _checkUniqueIndexes(val: any, strKey: string): void {
		for (const idxCfg of this._state.indexes.values()) {
			if (!idxCfg.unique) continue;
			const idxVal = extractKeyPath(val, idxCfg.keyPath);
			if (idxVal === undefined || idxVal === null) continue;
			const target = toIdbKey(idxVal);
			for (const [existingKey, existingVal] of this._state.map.entries()) {
				if (existingKey === strKey) continue;
				const existingIdxVal = extractKeyPath(existingVal, idxCfg.keyPath);
				if (existingIdxVal !== undefined && existingIdxVal !== null && toIdbKey(existingIdxVal) === target) {
					throw new DOMException(`Unique index "${idxCfg.name}" constraint violated`, 'ConstraintError');
				}
			}
		}
	}

	delete(query: unknown): MockRequestInternal<undefined> {
		this._assertWritable();
		return this._txn._makeRequest(this, () => {
			if (isKeyRange(query)) {
				for (const entry of collectStoreEntries(this._state, query)) {
					this._state.map.delete(entry.strKey);
					this._state.rawKeys.delete(entry.strKey);
				}
			} else {
				const k = toIdbKey(query);
				this._state.map.delete(k);
				this._state.rawKeys.delete(k);
			}
			return undefined;
		});
	}

	clear(): MockRequestInternal<undefined> {
		this._assertWritable();
		return this._txn._makeRequest(this, () => {
			this._state.map.clear();
			this._state.rawKeys.clear();
			return undefined;
		});
	}

	getAll(query?: unknown, count?: number): MockRequestInternal<any[]> {
		return this._txn._makeRequest(this, () => {
			const entries = collectStoreEntries(this._state, query);
			const slice = typeof count === 'number' && count >= 0 ? entries.slice(0, count) : entries;
			return slice.map((e) => cloneIdbValue(e.value));
		});
	}

	getAllKeys(query?: unknown, count?: number): MockRequestInternal<unknown[]> {
		return this._txn._makeRequest(this, () => {
			const entries = collectStoreEntries(this._state, query);
			const slice = typeof count === 'number' && count >= 0 ? entries.slice(0, count) : entries;
			return slice.map((e) => cloneIdbValue(e.key));
		});
	}

	count(query?: unknown): MockRequestInternal<number> {
		return this._txn._makeRequest(this, () => {
			return collectStoreEntries(this._state, query).length;
		});
	}

	openCursor(query?: unknown, direction: MockCursorDirection = 'next'): MockRequestInternal<any> {
		return this._openCursorInternal(query, direction, true);
	}

	openKeyCursor(query?: unknown, direction: MockCursorDirection = 'next'): MockRequestInternal<any> {
		return this._openCursorInternal(query, direction, false);
	}

	private _openCursorInternal(
		query: unknown,
		direction: MockCursorDirection,
		withValue: boolean,
	): MockRequestInternal<any> {
		const entries = collectStoreEntries(this._state, query, direction);
		let idx = 0;
		const req: MockRequestInternal<any> = {
			onsuccess: null,
			onerror: null,
			result: null,
			error: null,
			readyState: 'pending',
			source: this,
			transaction: this._txn,
		};

		const step = () => {
			this._txn._beginOp();
			queueMicrotask(() => {
				if (idx >= entries.length) {
					req.result = null;
					req.readyState = 'done';
					req.onsuccess?.({ target: req });
					this._txn._endOp();
					return;
				}
				const entry = entries[idx++];
				const cursor: Record<string, any> = {
					source: this,
					direction,
					key: cloneIdbValue(entry.key),
					primaryKey: cloneIdbValue(entry.key),
					continue: () => step(),
					advance: (n: number) => {
						idx += Math.max(0, n - 1);
						step();
					},
					update: (nextVal: any) => {
						this._assertWritable();
						const cloned = cloneIdbValue(nextVal);
						this._state.map.set(entry.strKey, cloned);
						return this._txn._makeRequest(this, () => cloneIdbValue(entry.key));
					},
					delete: () => {
						this._assertWritable();
						this._state.map.delete(entry.strKey);
						this._state.rawKeys.delete(entry.strKey);
						return this._txn._makeRequest(this, () => undefined);
					},
				};
				if (withValue) {
					cursor.value = cloneIdbValue(entry.value);
				}
				req.result = cursor;
				req.readyState = 'done';
				req.onsuccess?.({ target: req });
				this._txn._endOp();
			});
		};
		step();
		return req;
	}
}

export class MockDatabaseImpl {
	readonly name: string;
	version: number;
	onversionchange: ((evt: Event) => void) | null = null;
	closed = false;

	private readonly _stores = new Map<string, InternalStoreState>();

	constructor(name = 'mock-db', version = 1) {
		this.name = name;
		this.version = version;
	}

	get objectStoreNames(): MockDomStringList {
		return makeDomStringList(() => [...this._stores.keys()]);
	}

	_getStoreState(name: string): InternalStoreState | undefined {
		return this._stores.get(name);
	}

	getStoreMap(name: string): Map<string, any> {
		const state = this._stores.get(name);
		if (!state) {
			throw new Error(`MockDatabase: store "${name}" does not exist`);
		}
		return state.map;
	}

	getAllStoreMaps(): Record<string, Map<string, any>> {
		const out: Record<string, Map<string, any>> = {};
		for (const [name, state] of this._stores.entries()) {
			out[name] = state.map;
		}
		return out;
	}

	createObjectStore(
		name: string,
		options?: { keyPath?: string | null; autoIncrement?: boolean; indexes?: MockIndexConfig[] },
	): MockObjectStoreHandle {
		if (this._stores.has(name)) {
			throw new DOMException(`Object store "${name}" already exists`, 'ConstraintError');
		}
		const state: InternalStoreState = {
			name,
			keyPath: options?.keyPath ?? null,
			autoIncrement: Boolean(options?.autoIncrement),
			nextAutoKey: 1,
			map: new Map(),
			rawKeys: new Map(),
			indexes: new Map(),
		};
		if (options?.indexes) {
			for (const idx of options.indexes) {
				state.indexes.set(idx.name, { ...idx });
			}
		}
		this._stores.set(name, state);
		const upgradeTxn = new MockTransactionImpl(this, [name], 'versionchange');
		return new MockObjectStoreHandle(upgradeTxn, state);
	}

	deleteObjectStore(name: string): void {
		this._stores.delete(name);
	}

	transaction(storeNames: string | string[], mode: MockTransactionMode = 'readonly'): MockTransactionImpl {
		const names = Array.isArray(storeNames) ? storeNames : [storeNames];
		for (const n of names) {
			if (!this._stores.has(n)) {
				throw new DOMException(`Object store "${n}" not found`, 'NotFoundError');
			}
		}
		return new MockTransactionImpl(this, names, mode);
	}

	close(): void {
		this.closed = true;
	}
}

export interface CreateMockDbResult {
	db: MockDatabaseImpl;
	stores: Record<string, Map<string, any>>;
	toKey: typeof toIdbKey;
}

/**
 * Creates a standalone Mock IndexedDB database with the specified stores and index configs.
 */
export function createMockIdbDatabase(
	storeConfigs: Record<string, MockStoreConfig>,
	options: { name?: string; version?: number } = {},
): CreateMockDbResult {
	const db = new MockDatabaseImpl(options.name ?? 'tiddlypwa:mock', options.version ?? 3);
	for (const [name, cfg] of Object.entries(storeConfigs)) {
		db.createObjectStore(name, {
			keyPath: cfg.keyPath ?? null,
			autoIncrement: cfg.autoIncrement,
			indexes: cfg.indexes,
		});
	}
	return {
		db,
		stores: db.getAllStoreMaps(),
		toKey: toIdbKey,
	};
}

/**
 * Creates a Mock IndexedDB database pre-configured with TiddlyPWA's v3 wiki schema
 * (`metadata`, `session`, `device`, `syncserver`, `tiddlers` with indexes, `blobs`).
 */
export function createTiddlyPwaMockDb(name = 'tiddlypwa:/'): CreateMockDbResult {
	return createMockIdbDatabase(
		{
			metadata: { keyPath: null },
			session: { keyPath: null },
			device: { keyPath: null },
			syncserver: { keyPath: null },
			tiddlers: {
				keyPath: 'thash',
				indexes: [
					{ name: 'by_dirty', keyPath: 'dirty' },
					{ name: 'by_deleted', keyPath: 'deleted' },
					{ name: 'by_mtime', keyPath: 'mtime' },
				],
			},
			blobs: {
				keyPath: 'thash',
			},
		},
		{ name, version: 3 },
	);
}

export interface MockIdbFactory {
	open(name: string, version?: number): any;
	deleteDatabase(name: string): any;
	cmp(a: unknown, b: unknown): number;
}

/**
 * Creates a spec-compliant mock `IDBFactory` supporting `open()` (with `onupgradeneeded`)
 * and `deleteDatabase()`.
 */
export function createMockIndexedDbFactory(): {
	indexedDB: MockIdbFactory;
	databases: Map<string, MockDatabaseImpl>;
} {
	const databases = new Map<string, MockDatabaseImpl>();

	const factory = {
		open(name: string, version?: number) {
			const req: any = {
				onsuccess: null,
				onerror: null,
				onupgradeneeded: null,
				onblocked: null,
				result: null,
				error: null,
				transaction: null,
			};
			queueMicrotask(() => {
				try {
					let db = databases.get(name);
					const oldVersion = db ? db.version : 0;
					const targetVersion = version ?? (db ? db.version : 1);
					if (db && version !== undefined && version < db.version) {
						throw new DOMException('Requested version is lower than existing version', 'VersionError');
					}
					if (!db) {
						db = new MockDatabaseImpl(name, targetVersion);
						databases.set(name, db);
					} else {
						db.closed = false;
					}
					req.result = db;
					if (targetVersion > oldVersion) {
						db.version = targetVersion;
						req.onupgradeneeded?.({
							target: req,
							oldVersion,
							newVersion: targetVersion,
						});
					}
					req.onsuccess?.({ target: req });
				} catch (err) {
					req.error = err;
					req.onerror?.({ target: req });
				}
			});
			return req;
		},

		deleteDatabase(name: string) {
			const req: any = {
				onsuccess: null,
				onerror: null,
				onblocked: null,
				result: undefined,
				error: null,
			};
			queueMicrotask(() => {
				const existing = databases.get(name);
				if (existing) {
					existing.close();
					databases.delete(name);
				}
				req.onsuccess?.({ target: req });
			});
			return req;
		},

		cmp(a: unknown, b: unknown): number {
			return compareIdbKeys(a, b);
		},
	};

	return {
		indexedDB: factory,
		databases,
	};
}
