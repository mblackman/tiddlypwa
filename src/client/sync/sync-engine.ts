/**
 * Sync v2 client engine:
 * - Chunked outbound `op: "sync_push"` bounded by <=250 items and <=8 MiB decoded bytes per batch
 * - Bounded paged inbound `op: "sync_pull"` with resumable per-page `lastSeq` persistence
 * - Race-free `resetRequired` snapshot reconciliation (`snapshotSeq` + `liveThashes`)
 * - Targeted `op: "get_tiddlers"` lazy binary blob hydration
 */

export const MAX_PUSH_BATCH_ITEMS = 250;
export const MAX_PUSH_BATCH_DECODED_BYTES = 8 * 1024 * 1024;
export const DEFAULT_PULL_LIMIT = 200;
export const DEFAULT_PULL_MAX_BYTES = 8 * 1024 * 1024;

export interface PushChangePayload {
	thash: string;
	iv?: string | null;
	ct?: string | null;
	sbiv?: string | null;
	sbct?: string | null;
	mtime: string | Date;
	deleted: boolean;
	retainPayload?: boolean;
	baseSeq?: number | null;
	baseMtime?: string | null;
	/** Estimated decoded byte size for batch slicing (stripped before JSON serialization). */
	_decodedBytes?: number;
}

export interface WireTiddlerRow {
	thash: string;
	iv: string | null;
	ct: string | null;
	sbiv: string | null;
	sbct: string | null;
	hasBlob: boolean;
	blobSize: number;
	mtime: string;
	deleted: boolean;
	serverSeq: number;
}

export interface SyncPushCommittedItem {
	thash: string;
	mtime: string;
	serverSeq: number;
}

export interface SyncPushConflictItem {
	thash: string;
	serverRow: WireTiddlerRow | null;
}

export interface SyncPushResponse {
	committed: SyncPushCommittedItem[];
	conflicts: SyncPushConflictItem[];
	headSeq: number;
}

export interface PendingWatcherPatchItem {
	patchId: string;
	watcherId: string;
	patch: unknown;
	createdAt: number;
}

export interface SyncPullResponse {
	appEtag: string | null;
	headSeq: number;
	nextSeq: number;
	hasMore: boolean;
	resetRequired: boolean;
	snapshotSeq?: number;
	liveThashes?: string[];
	changes: WireTiddlerRow[];
	pendingPatches?: PendingWatcherPatchItem[];
	keyEnvelope?: unknown;
	keyEnvelopeVersion?: number;
}

function estimateBase64DecodedBytes(b64: string | null | undefined): number {
	if (!b64) return 0;
	let padding = 0;
	if (b64.endsWith('==')) padding = 2;
	else if (b64.endsWith('=')) padding = 1;
	return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

export function estimatePushChangeDecodedBytes(item: PushChangePayload): number {
	if (typeof item._decodedBytes === 'number' && item._decodedBytes >= 0) {
		return item._decodedBytes;
	}
	return estimateBase64DecodedBytes(item.thash) +
		estimateBase64DecodedBytes(item.iv) +
		estimateBase64DecodedBytes(item.ct) +
		estimateBase64DecodedBytes(item.sbiv) +
		estimateBase64DecodedBytes(item.sbct);
}

/**
 * Slices outbound changes into batches bounded by both item count (<= maxItems)
 * and decoded payload byte budget (<= maxDecodedBytes). A single item larger than
 * `maxDecodedBytes` is placed in its own 1-item batch so large binary attachments never deadlock.
 */
export function slicePushBatches(
	items: PushChangePayload[],
	maxItems = MAX_PUSH_BATCH_ITEMS,
	maxDecodedBytes = MAX_PUSH_BATCH_DECODED_BYTES,
): PushChangePayload[][] {
	if (items.length === 0) return [];
	const batches: PushChangePayload[][] = [];
	let current: PushChangePayload[] = [];
	let currentBytes = 0;

	for (const item of items) {
		const estBytes = estimatePushChangeDecodedBytes(item);
		if (
			current.length > 0 &&
			(current.length >= maxItems || currentBytes + estBytes > maxDecodedBytes)
		) {
			batches.push(current);
			current = [];
			currentBytes = 0;
		}
		current.push(item);
		currentBytes += estBytes;
	}
	if (current.length > 0) {
		batches.push(current);
	}
	return batches;
}

export function stripPushInternalFields(batch: PushChangePayload[]): Array<Omit<PushChangePayload, '_decodedBytes'>> {
	return batch.map((item) => {
		const { _decodedBytes: _ignored, ...wire } = item;
		return wire;
	});
}

export interface SyncRpcCaller {
	postJson<T>(body: Record<string, unknown>, opts?: { keepalive?: boolean }): Promise<T>;
}

export interface RunPushOptions {
	rpc: SyncRpcCaller;
	token: string;
	authcode: string;
	saltB64: string;
	browserToken?: string;
	changes: PushChangePayload[];
	ackPatches?: string[];
	keepalive?: boolean;
	maxItemsPerBatch?: number;
	maxDecodedBytesPerBatch?: number;
	/** Optional lazy per-batch materializer (loads blobs and base64-encodes only the active batch). */
	materializeBatch?: (batch: PushChangePayload[]) => Promise<PushChangePayload[]> | PushChangePayload[];
	onBatchCommitted?: (res: SyncPushResponse, batch: PushChangePayload[]) => Promise<void> | void;
	onItemOversized?: (item: PushChangePayload, error: unknown) => Promise<void> | void;
	onProgress?: (progress: { uploaded: number; total: number; batchIndex: number }) => void;
	onMaxDecodedBytesAdjusted?: (nextMaxDecodedBytes: number) => void;
}

export interface RunPushResult {
	committedByHash: Map<string, SyncPushCommittedItem>;
	conflictsByHash: Map<string, WireTiddlerRow | null>;
	quarantinedHashes: string[];
	headSeq: number;
	batchCount: number;
	learnedMaxDecodedBytes?: number;
}

const MIN_ADAPTIVE_PUSH_BYTES = 32 * 1024;
const MIN_TIMEOUT_ADAPTIVE_PUSH_BYTES = 128 * 1024;
const MIN_NETWORK_PROBE_BATCH_BYTES = 256 * 1024;

function isPayloadTooLargeError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const e = err as { status?: unknown; code?: unknown; message?: unknown; cause?: unknown };
	if (e.status === 413 || e.code === 'ETOOLARGE') return true;
	if (typeof e.message === 'string' && (e.message.includes('ETOOLARGE') || e.message.includes('413'))) {
		return true;
	}
	if (e.cause && e.cause !== err) {
		return isPayloadTooLargeError(e.cause);
	}
	return false;
}

function isTimeoutError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	const e = err as { name?: unknown; code?: unknown; isTimeout?: unknown; cause?: unknown };
	if (e.name === 'TimeoutError' || e.code === 'ETIMEOUT' || e.isTimeout === true) return true;
	if (e.cause && e.cause !== err) {
		return isTimeoutError(e.cause);
	}
	return false;
}

function isNetworkProbeError(err: unknown): boolean {
	if (!err || typeof err !== 'object') return false;
	if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
	const e = err as { name?: unknown; status?: unknown; code?: unknown };
	if (typeof e.status === 'number' && e.status > 0) return false;
	if (typeof e.code === 'string' && e.code.length > 0) return false;
	return e.name === 'FetchError';
}

function sumBatchDecodedBytes(batch: PushChangePayload[]): number {
	let total = 0;
	for (const item of batch) {
		total += estimatePushChangeDecodedBytes(item);
	}
	return total;
}

function sliceNextPushBatch(
	items: PushChangePayload[],
	startIndex: number,
	maxItems: number,
	maxDecodedBytes: number,
): PushChangePayload[] {
	const batch: PushChangePayload[] = [];
	let currentBytes = 0;
	for (let i = startIndex; i < items.length; i++) {
		const item = items[i];
		const estBytes = estimatePushChangeDecodedBytes(item);
		if (batch.length > 0 && (batch.length >= maxItems || currentBytes + estBytes > maxDecodedBytes)) {
			break;
		}
		batch.push(item);
		currentBytes += estBytes;
	}
	return batch;
}

/**
 * Executes chunked `op: "sync_push"` batches sequentially with lazy per-batch materialization
 * and adaptive payload sizing:
 * - On HTTP 413 ETOOLARGE, multi-item batches bisect recursively and lower the byte ceiling
 *   for subsequent batches; only a 1-item batch that still returns 413 is quarantined.
 * - On TimeoutError, multi-item batches bisect and shrink the byte ceiling without quarantining.
 * - On CORS-blocked reverse-proxy 413 (FetchError on a large multi-item batch while online),
 *   a single probe-bisect tests the smaller half and fails fast if the server is actually unreachable.
 */
export async function runChunkedSyncPush(opts: RunPushOptions): Promise<RunPushResult> {
	const initialMaxItems = opts.maxItemsPerBatch ?? MAX_PUSH_BATCH_ITEMS;
	const initialMaxDecodedBytes = opts.maxDecodedBytesPerBatch ?? MAX_PUSH_BATCH_DECODED_BYTES;
	let effectiveMaxDecodedBytes = initialMaxDecodedBytes;
	let learnedMaxDecodedBytes: number | undefined;

	const committedByHash = new Map<string, SyncPushCommittedItem>();
	const conflictsByHash = new Map<string, WireTiddlerRow | null>();
	const quarantinedHashes: string[] = [];
	let headSeq = 0;
	let batchCount = 0;
	let sentAck = false;
	let uploadedCount = 0;
	const totalItems = opts.changes.length;

	const recordLearnedCeiling = (candidateBytes: number, floorBytes: number) => {
		const nextCap = Math.max(floorBytes, Math.floor(candidateBytes));
		if (nextCap < effectiveMaxDecodedBytes) {
			effectiveMaxDecodedBytes = nextCap;
			learnedMaxDecodedBytes = nextCap;
			opts.onMaxDecodedBytesAdjusted?.(nextCap);
		}
	};

	interface QueuedBatch {
		items: PushChangePayload[];
		isNetworkProbe?: boolean;
		probeParentBytes?: number;
	}

	const pendingBatches: QueuedBatch[] = [];
	const unqueuedTail: PushChangePayload[] = [];
	let nextIndex = 0;

	const takeNextBatch = (): { queued: QueuedBatch; isSingleTotalBatch: boolean } | null => {
		if (pendingBatches.length > 0) {
			return { queued: pendingBatches.shift()!, isSingleTotalBatch: false };
		}
		if (unqueuedTail.length > 0) {
			const sliced = sliceNextPushBatch(unqueuedTail, 0, initialMaxItems, effectiveMaxDecodedBytes);
			unqueuedTail.splice(0, sliced.length);
			return { queued: { items: sliced }, isSingleTotalBatch: false };
		}
		if (nextIndex < opts.changes.length) {
			const sliced = sliceNextPushBatch(opts.changes, nextIndex, initialMaxItems, effectiveMaxDecodedBytes);
			const isSingleTotalBatch = nextIndex === 0 && sliced.length === opts.changes.length;
			nextIndex += sliced.length;
			return { queued: { items: sliced }, isSingleTotalBatch };
		}
		return null;
	};

	while (true) {
		const next = takeNextBatch();
		if (!next) break;
		const { queued, isSingleTotalBatch } = next;

		const batch = queued.items;
		if (batch.length === 0) continue;
		const allowKeepalive = Boolean(opts.keepalive && isSingleTotalBatch && !queued.isNetworkProbe);
		const includeAck = !sentAck && Boolean(opts.ackPatches && opts.ackPatches.length > 0);
		const wireBatch = opts.materializeBatch ? await opts.materializeBatch(batch) : batch;
		const batchBytes = sumBatchDecodedBytes(wireBatch);
		batchCount++;

		try {
			const res = await opts.rpc.postJson<SyncPushResponse>(
				{
					tiddlypwa: 1,
					op: 'sync_push',
					token: opts.token,
					authcode: opts.authcode,
					salt: opts.saltB64,
					...(opts.browserToken ? { browserToken: opts.browserToken } : {}),
					changes: stripPushInternalFields(wireBatch),
					...(includeAck ? { ackPatches: opts.ackPatches } : {}),
				},
				{ keepalive: allowKeepalive },
			);
			if (includeAck) sentAck = true;
			if (queued.isNetworkProbe && typeof queued.probeParentBytes === 'number') {
				recordLearnedCeiling(queued.probeParentBytes / 2, MIN_ADAPTIVE_PUSH_BYTES);
			}
			for (const item of res.committed || []) {
				committedByHash.set(item.thash, item);
			}
			for (const conf of res.conflicts || []) {
				conflictsByHash.set(conf.thash, conf.serverRow ?? null);
			}
			if (typeof res.headSeq === 'number' && res.headSeq > headSeq) {
				headSeq = res.headSeq;
			}
			if (opts.onBatchCommitted) {
				await opts.onBatchCommitted(res, wireBatch);
			}
			uploadedCount += batch.length;
			opts.onProgress?.({ uploaded: uploadedCount, total: totalItems, batchIndex: batchCount });
		} catch (err) {
			if (isPayloadTooLargeError(err)) {
				if (batch.length > 1) {
					const mid = Math.ceil(batch.length / 2);
					recordLearnedCeiling(batchBytes / 2, MIN_ADAPTIVE_PUSH_BYTES);
					unqueuedTail.unshift(...batch.slice(mid));
					pendingBatches.unshift({ items: batch.slice(0, mid) });
					continue;
				}
				const item = batch[0];
				quarantinedHashes.push(item.thash);
				if (opts.onItemOversized) {
					await opts.onItemOversized(item, err);
				}
				uploadedCount += 1;
				opts.onProgress?.({ uploaded: uploadedCount, total: totalItems, batchIndex: batchCount });
				continue;
			}
			if (isTimeoutError(err) && batch.length > 1) {
				const mid = Math.ceil(batch.length / 2);
				recordLearnedCeiling(batchBytes / 2, MIN_TIMEOUT_ADAPTIVE_PUSH_BYTES);
				unqueuedTail.unshift(...batch.slice(mid));
				pendingBatches.unshift({ items: batch.slice(0, mid) });
				continue;
			}
			if (
				!queued.isNetworkProbe &&
				isNetworkProbeError(err) &&
				batch.length > 1 &&
				batchBytes > MIN_NETWORK_PROBE_BATCH_BYTES
			) {
				// Probe with 1 item first: if the server is truly unreachable, we fail fast in 1 attempt;
				// if the single item succeeds, a proxy dropped the larger body so we halve the ceiling
				// and re-slice the remaining items under the new byte cap.
				unqueuedTail.unshift(...batch.slice(1));
				pendingBatches.unshift({
					items: batch.slice(0, 1),
					isNetworkProbe: true,
					probeParentBytes: batchBytes,
				});
				continue;
			}
			throw err;
		}
	}

	return {
		committedByHash,
		conflictsByHash,
		quarantinedHashes,
		headSeq,
		batchCount,
		...(learnedMaxDecodedBytes !== undefined ? { learnedMaxDecodedBytes } : {}),
	};
}

export interface RunPullOptions {
	rpc: SyncRpcCaller;
	token: string;
	authcode: string;
	saltB64: string;
	sinceSeq: number;
	limit?: number;
	maxBytes?: number;
	includeBlobs?: boolean;
	inlineBlobMaxBytes?: number;
	ackPatches?: string[];
	onPage: (page: SyncPullResponse) => Promise<void> | void;
	onResetSnapshotDrained?: (liveThashes: Set<string>, snapshotSeq: number) => Promise<void> | void;
}

export interface RunPullResult {
	finalSeq: number;
	headSeq: number;
	pageCount: number;
	totalChanges: number;
	resetPerformed: boolean;
	appEtag: string | null;
	pendingPatches: PendingWatcherPatchItem[];
	keyEnvelope?: unknown;
	keyEnvelopeVersion?: number;
}

/**
 * Executes bounded paged `op: "sync_pull"` until caught up to `headSeq`.
 * Handles `resetRequired` atomically by draining up to `snapshotSeq`, reconciling
 * deletions against `liveThashes` only for rows `<= snapshotSeq`, and then continuing
 * normal delta pulls from `snapshotSeq` to `headSeq`.
 */
export async function runPagedSyncPull(opts: RunPullOptions): Promise<RunPullResult> {
	let cursorSeq = Math.max(0, Math.floor(opts.sinceSeq || 0));
	let headSeq = cursorSeq;
	let pageCount = 0;
	let totalChanges = 0;
	let resetPerformed = false;
	let appEtag: string | null = null;
	let pendingPatches: PendingWatcherPatchItem[] = [];
	let keyEnvelope: unknown = undefined;
	let keyEnvelopeVersion: number | undefined = undefined;

	let activeResetSnapshotSeq: number | null = null;
	let activeResetLiveThashes: Set<string> | null = null;
	let sentAck = false;

	while (true) {
		const body: Record<string, unknown> = {
			tiddlypwa: 1,
			op: 'sync_pull',
			token: opts.token,
			authcode: opts.authcode,
			salt: opts.saltB64,
			sinceSeq: cursorSeq,
			limit: opts.limit ?? DEFAULT_PULL_LIMIT,
			maxBytes: opts.maxBytes ?? DEFAULT_PULL_MAX_BYTES,
			includeBlobs: Boolean(opts.includeBlobs),
			...(opts.inlineBlobMaxBytes !== undefined ? { inlineBlobMaxBytes: opts.inlineBlobMaxBytes } : {}),
			...(activeResetSnapshotSeq !== null ? { maxSeq: activeResetSnapshotSeq } : {}),
			...(!sentAck && opts.ackPatches && opts.ackPatches.length > 0 ? { ackPatches: opts.ackPatches } : {}),
		};
		sentAck = true;

		const page = await opts.rpc.postJson<SyncPullResponse>(body);
		pageCount++;
		if (page.appEtag !== undefined) appEtag = page.appEtag;
		if (typeof page.headSeq === 'number' && page.headSeq > headSeq) {
			headSeq = page.headSeq;
		}
		if (page.pendingPatches && page.pendingPatches.length > 0) {
			pendingPatches = page.pendingPatches;
		}
		if (page.keyEnvelope !== undefined) {
			keyEnvelope = page.keyEnvelope;
			keyEnvelopeVersion = page.keyEnvelopeVersion;
		}

		if (page.resetRequired && activeResetSnapshotSeq === null) {
			resetPerformed = true;
			activeResetSnapshotSeq = typeof page.snapshotSeq === 'number' ? page.snapshotSeq : page.headSeq;
			activeResetLiveThashes = new Set(Array.isArray(page.liveThashes) ? page.liveThashes : []);
		}

		totalChanges += (page.changes || []).length;
		await opts.onPage(page);

		const nextSeq = typeof page.nextSeq === 'number' ? page.nextSeq : cursorSeq;
		if (page.hasMore && nextSeq > cursorSeq) {
			cursorSeq = nextSeq;
			continue;
		}

		// Reached end of current bounded range
		cursorSeq = Math.max(cursorSeq, nextSeq);
		if (activeResetSnapshotSeq !== null && activeResetLiveThashes !== null) {
			const snapSeq = activeResetSnapshotSeq;
			const liveSet = activeResetLiveThashes;
			activeResetSnapshotSeq = null;
			activeResetLiveThashes = null;
			cursorSeq = Math.max(cursorSeq, snapSeq);
			if (opts.onResetSnapshotDrained) {
				await opts.onResetSnapshotDrained(liveSet, snapSeq);
			}
			// If newer writes arrived while draining the reset snapshot, pull the delta!
			if (headSeq > cursorSeq) {
				continue;
			}
		}

		break;
	}

	return {
		finalSeq: cursorSeq,
		headSeq,
		pageCount,
		totalChanges,
		resetPerformed,
		appEtag,
		pendingPatches,
		keyEnvelope,
		keyEnvelopeVersion,
	};
}
