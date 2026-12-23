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
	onBatchCommitted?: (res: SyncPushResponse, batch: PushChangePayload[]) => Promise<void> | void;
	onItemOversized?: (item: PushChangePayload, error: unknown) => Promise<void> | void;
}

export interface RunPushResult {
	committedByHash: Map<string, SyncPushCommittedItem>;
	conflictsByHash: Map<string, WireTiddlerRow | null>;
	quarantinedHashes: string[];
	headSeq: number;
	batchCount: number;
}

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

/**
 * Executes chunked `op: "sync_push"` batches sequentially, returning O(1) Maps for
 * committed items and conflicts. On HTTP 413 ETOOLARGE, batches with >1 item are
 * recursively bisected so aggregate batch size never falsely quarantines valid items;
 * only a 1-item batch that still returns 413 is quarantined.
 */
export async function runChunkedSyncPush(opts: RunPushOptions): Promise<RunPushResult> {
	const batches = slicePushBatches(
		opts.changes,
		opts.maxItemsPerBatch ?? MAX_PUSH_BATCH_ITEMS,
		opts.maxDecodedBytesPerBatch ?? MAX_PUSH_BATCH_DECODED_BYTES,
	);
	const committedByHash = new Map<string, SyncPushCommittedItem>();
	const conflictsByHash = new Map<string, WireTiddlerRow | null>();
	const quarantinedHashes: string[] = [];
	let headSeq = 0;
	let batchCount = 0;
	let sentAck = false;

	const pushBatch = async (batch: PushChangePayload[], allowKeepalive: boolean): Promise<void> => {
		if (batch.length === 0) return;
		const includeAck = !sentAck && Boolean(opts.ackPatches && opts.ackPatches.length > 0);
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
					changes: stripPushInternalFields(batch),
					...(includeAck ? { ackPatches: opts.ackPatches } : {}),
				},
				{ keepalive: allowKeepalive },
			);
			if (includeAck) sentAck = true;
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
				await opts.onBatchCommitted(res, batch);
			}
		} catch (err) {
			if (!isPayloadTooLargeError(err)) {
				throw err;
			}
			if (batch.length > 1) {
				const mid = Math.ceil(batch.length / 2);
				await pushBatch(batch.slice(0, mid), false);
				await pushBatch(batch.slice(mid), false);
				return;
			}
			const item = batch[0];
			quarantinedHashes.push(item.thash);
			if (opts.onItemOversized) {
				await opts.onItemOversized(item, err);
			}
		}
	};

	for (let i = 0; i < batches.length; i++) {
		await pushBatch(batches[i], Boolean(opts.keepalive && batches.length === 1));
	}

	return { committedByHash, conflictsByHash, quarantinedHashes, headSeq, batchCount };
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
