const utfenc = new TextEncoder();

export const DEFAULT_MAX_SSE_PER_WIKI = 16;
export const DEFAULT_MAX_SSE_TOTAL = 512;
export const DEFAULT_SSE_HEARTBEAT_MS = 25_000;

export interface SseBrokerOptions {
	maxPerWiki?: number;
	maxTotal?: number;
	heartbeatMs?: number;
}

export interface SseSubscribeOptions {
	signal?: AbortSignal;
	clientId?: string;
	deviceId?: string;
}

export type SseSubscribeResult =
	| { ok: true; stream: ReadableStream<Uint8Array>; close: () => void }
	| { ok: false; reason: 'per-wiki' | 'total' };

interface SseSubscriber {
	clientId?: string;
	deviceId?: string;
	send: (chunk: Uint8Array) => void;
	close: () => void;
}

const KEEPALIVE_FRAME = utfenc.encode(': keepalive\n\n');

function normalizePositiveInt(value: number | undefined, fallback: number): number {
	if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
		return Math.floor(value);
	}
	return fallback;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
	if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
		return Math.floor(value);
	}
	return fallback;
}

export class SseBroker {
	readonly maxPerWiki: number;
	readonly maxTotal: number;
	readonly heartbeatMs: number;

	#subscribers: Map<string, Set<SseSubscriber>> = new Map();
	#revisions: Map<string, number> = new Map();
	#totalConnections = 0;

	constructor(options?: SseBrokerOptions) {
		this.maxPerWiki = normalizePositiveInt(options?.maxPerWiki, DEFAULT_MAX_SSE_PER_WIKI);
		this.maxTotal = normalizePositiveInt(options?.maxTotal, DEFAULT_MAX_SSE_TOTAL);
		this.heartbeatMs = normalizeNonNegativeInt(options?.heartbeatMs, DEFAULT_SSE_HEARTBEAT_MS);
	}

	get totalConnections(): number {
		return this.#totalConnections;
	}

	get activeWikiCount(): number {
		return this.#subscribers.size;
	}

	wikiConnectionCount(wikiId: string): number {
		return this.#subscribers.get(wikiId)?.size ?? 0;
	}

	getRevision(wikiId: string): number {
		return this.#revisions.get(wikiId) ?? 0;
	}

	subscribe(wikiId: string, options?: SseSubscribeOptions): SseSubscribeResult {
		if (this.wikiConnectionCount(wikiId) >= this.maxPerWiki) {
			return { ok: false, reason: 'per-wiki' };
		}
		if (this.#totalConnections >= this.maxTotal) {
			return { ok: false, reason: 'total' };
		}

		const signal = options?.signal;
		if (signal?.aborted) {
			const emptyStream = new ReadableStream<Uint8Array>({
				start(ctrl) {
					ctrl.close();
				},
			});
			return { ok: true, stream: emptyStream, close: () => {} };
		}

		let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
		let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
		let cleaned = false;
		let onAbort: (() => void) | undefined;

		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			if (heartbeatTimer !== undefined) {
				clearInterval(heartbeatTimer);
				heartbeatTimer = undefined;
			}
			if (signal && onAbort) {
				signal.removeEventListener('abort', onAbort);
				onAbort = undefined;
			}
			const subs = this.#subscribers.get(wikiId);
			if (subs && subs.delete(subscriber)) {
				this.#totalConnections = Math.max(0, this.#totalConnections - 1);
				if (subs.size === 0) {
					this.#subscribers.delete(wikiId);
				}
			}
		};

		const close = () => {
			cleanup();
			if (controllerRef) {
				const ctrl = controllerRef;
				controllerRef = null;
				try {
					ctrl.close();
				} catch (_e) {
					// stream already closed or cancelled
				}
			}
		};

		const subscriber: SseSubscriber = {
			clientId: options?.clientId,
			deviceId: options?.deviceId,
			send(chunk: Uint8Array) {
				if (cleaned || !controllerRef) return;
				try {
					controllerRef.enqueue(chunk);
				} catch (_e) {
					close();
				}
			},
			close,
		};

		const initialRev = this.getRevision(wikiId);
		const heartbeatMs = this.heartbeatMs;

		const stream = new ReadableStream<Uint8Array>({
			start: (ctrl) => {
				controllerRef = ctrl;
				let subs = this.#subscribers.get(wikiId);
				if (!subs) {
					subs = new Set();
					this.#subscribers.set(wikiId, subs);
				}
				subs.add(subscriber);
				this.#totalConnections++;

				const connectedFrame = utfenc.encode(`event: connected\ndata: ${JSON.stringify({ rev: initialRev })}\n\n`);
				try {
					ctrl.enqueue(connectedFrame);
				} catch (_e) {
					close();
					return;
				}

				if (heartbeatMs > 0) {
					heartbeatTimer = setInterval(() => {
						subscriber.send(KEEPALIVE_FRAME);
					}, heartbeatMs);
				}

				if (signal) {
					onAbort = () => {
						close();
					};
					signal.addEventListener('abort', onAbort, { once: true });
				}
			},
			cancel: () => {
				controllerRef = null;
				cleanup();
			},
		});

		return { ok: true, stream, close };
	}

	notify(wikiId: string, origin: string, rev?: number): number {
		const prev = this.#revisions.get(wikiId) ?? 0;
		const nextRev = typeof rev === 'number' && Number.isFinite(rev) && rev > prev ? Math.floor(rev) : prev + 1;
		this.#revisions.set(wikiId, nextRev);

		const subs = this.#subscribers.get(wikiId);
		if (!subs || subs.size === 0) {
			return nextRev;
		}

		const safeOrigin = typeof origin === 'string' ? origin.slice(0, 128) : '';
		const payload = JSON.stringify({ rev: nextRev, origin: safeOrigin });
		const frame = utfenc.encode(`event: sync\ndata: ${payload}\n\n`);

		for (const sub of [...subs]) {
			sub.send(frame);
		}
		return nextRev;
	}

	notifyPairingRequest(wikiId: string, sessionId: string, deviceHint?: string | null): void {
		const subs = this.#subscribers.get(wikiId);
		if (!subs || subs.size === 0) return;
		const payload = JSON.stringify({
			sessionId,
			deviceHint: typeof deviceHint === 'string' ? deviceHint.slice(0, 128) : null,
		});
		const frame = utfenc.encode(`event: pairing_request\ndata: ${payload}\n\n`);
		for (const sub of [...subs]) {
			sub.send(frame);
		}
	}

	disconnectClient(wikiId: string, deviceOrClientId: string): number {
		if (!deviceOrClientId) return 0;
		const subs = this.#subscribers.get(wikiId);
		if (!subs || subs.size === 0) return 0;
		let closed = 0;
		for (const sub of [...subs]) {
			if (sub.deviceId === deviceOrClientId || sub.clientId === deviceOrClientId) {
				sub.close();
				closed++;
			}
		}
		return closed;
	}

	disconnectWiki(wikiId: string): number {
		if (!wikiId) return 0;
		const subs = this.#subscribers.get(wikiId);
		if (!subs || subs.size === 0) return 0;
		let closed = 0;
		for (const sub of [...subs]) {
			sub.close();
			closed++;
		}
		return closed;
	}

	isDeviceOnline(wikiId: string, deviceId: string): boolean {
		if (!deviceId) return false;
		const subs = this.#subscribers.get(wikiId);
		if (!subs) return false;
		for (const sub of subs) {
			if (sub.deviceId === deviceId) return true;
		}
		return false;
	}

	onlineDeviceIds(wikiId: string): Set<string> {
		const out = new Set<string>();
		const subs = this.#subscribers.get(wikiId);
		if (!subs) return out;
		for (const sub of subs) {
			if (sub.deviceId) out.add(sub.deviceId);
		}
		return out;
	}

	closeAll(): void {
		for (const subs of [...this.#subscribers.values()]) {
			for (const sub of [...subs]) {
				sub.close();
			}
		}
	}
}
