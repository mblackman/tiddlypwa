/**
 * Cross-tab leader election, Web Locks sync serialization, sanitized BroadcastChannel messaging,
 * and header-authenticated SSE streaming client (strict TypeScript).
 */

const SENSITIVE_KEYS_LOWER = new Set([
	'passphrase',
	'password',
	'basebits',
	'enckeys',
	'mackey',
	'recoverykey',
	'key',
]);

export type BroadcastEventType =
	| 'tiddlers-updated'
	| 'sync-status'
	| 'vault-locked'
	| 'vault-activity'
	| 'conflicts-updated'
	| 'servers-updated'
	| 'session-updated'
	| 'plugins-updated'
	| 'close-db';

export interface BroadcastEvent {
	type: BroadcastEventType;
	titles?: string[];
	deletedTitles?: string[];
	status?: string;
	state?: string;
	reason?: string;
	at?: number;
	origin?: string;
	remembered?: boolean;
	biometric?: boolean;
	[key: string]: unknown;
}

export interface LockManagerLike {
	request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
}

export interface BroadcastChannelLike {
	onmessage: ((event: { data: unknown }) => void) | null;
	postMessage(message: unknown): void;
	close(): void;
}

export type BroadcastChannelCtor = new (name: string) => BroadcastChannelLike;

export interface TabCoordinatorOptions {
	wikiId: string;
	clientId?: string;
	locks?: LockManagerLike | null;
	BroadcastChannelImpl?: BroadcastChannelCtor | null;
	onLog?: (msg: string, ...args: unknown[]) => void;
}

export interface SseFrame {
	event: string;
	data: string;
}

export interface ParseSseResult {
	events: SseFrame[];
	remainder: string;
}

export type SseConnectionState = 'connecting' | 'connected' | 'disconnected' | 'paused';

export interface SseEventPayload {
	event: string;
	data: Record<string, unknown> | null;
	rawData: string;
	rev?: number;
	origin?: string;
}

export interface EventTargetLike {
	addEventListener(type: string, listener: () => void): void;
	removeEventListener(type: string, listener: () => void): void;
}

export interface DocumentTargetLike extends EventTargetLike {
	visibilityState?: string;
}

export interface SseClientOptions {
	url: string | (() => string | Promise<string>);
	getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
	clientId: string;
	onEvent: (evt: SseEventPayload) => void;
	onStateChange?: (state: SseConnectionState) => void;
	fetchFn?: typeof fetch;
	isOnlineFn?: () => boolean;
	eventTarget?: EventTargetLike | null;
	docTarget?: DocumentTargetLike | null;
	baseDelayMs?: number;
	maxDelayMs?: number;
	randomFn?: () => number;
}

function generateClientId(): string {
	const bytes = new Uint8Array(12);
	if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
		crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = Math.floor(Math.random() * 256);
		}
	}
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	if (typeof btoa === 'function') {
		return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	}
	let hex = '';
	for (let i = 0; i < bytes.length; i++) {
		hex += bytes[i].toString(16).padStart(2, '0');
	}
	return hex;
}

function sanitizeValue(value: unknown, stripped: string[]): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeValue(item, stripped));
	}
	if (value !== null && typeof value === 'object') {
		const proto = Object.getPrototypeOf(value);
		if (proto === Object.prototype || proto === null) {
			const record = value as Record<string, unknown>;
			const out: Record<string, unknown> = {};
			const keys = Object.keys(record);
			for (let i = 0; i < keys.length; i++) {
				const k = keys[i];
				if (SENSITIVE_KEYS_LOWER.has(k.toLowerCase())) {
					stripped.push(k);
					continue;
				}
				if (record[k] !== undefined) {
					out[k] = sanitizeValue(record[k], stripped);
				}
			}
			return out;
		}
	}
	return value;
}

export class TabCoordinator {
	readonly wikiId: string;
	readonly clientId: string;
	isLeader: boolean;
	private _locks: LockManagerLike | null;
	private _BroadcastChannelImpl: BroadcastChannelCtor | null;
	private _onLog: ((msg: string, ...args: unknown[]) => void) | null;
	private _leaderLoopStarted: boolean;
	private _leaderRunId: number;
	private _releaseLeaderLock: (() => void) | null;
	private _onBecomeLeader: (() => void) | null;
	private _onLoseLeader: (() => void) | null;
	private _syncQueue: Promise<void>;
	private _channel: BroadcastChannelLike | null;
	private _subscribers: Set<(msg: BroadcastEvent) => void>;
	private _closed: boolean;

	constructor(options?: TabCoordinatorOptions) {
		const opts = options || ({ wikiId: '' } as TabCoordinatorOptions);
		this.wikiId = String(opts.wikiId || '');
		this.clientId = typeof opts.clientId === 'string' && opts.clientId.length > 0 ? opts.clientId : generateClientId();
		this.isLeader = false;

		this._locks = opts.locks !== undefined
			? opts.locks
			: (typeof navigator !== 'undefined' && navigator.locks ? (navigator.locks as unknown as LockManagerLike) : null);
		this._BroadcastChannelImpl = opts.BroadcastChannelImpl !== undefined
			? opts.BroadcastChannelImpl
			: (typeof BroadcastChannel !== 'undefined' ? (BroadcastChannel as unknown as BroadcastChannelCtor) : null);
		this._onLog = typeof opts.onLog === 'function' ? opts.onLog : null;

		this._leaderLoopStarted = false;
		this._leaderRunId = 0;
		this._releaseLeaderLock = null;
		this._onBecomeLeader = null;
		this._onLoseLeader = null;

		this._syncQueue = Promise.resolve();
		this._channel = null;
		this._subscribers = new Set();
		this._closed = false;
	}

	private _log(msg: string, ...args: unknown[]): void {
		if (this._onLog) {
			try {
				this._onLog(msg, ...args);
			} catch {
				// Ignore logger errors.
			}
		}
	}

	private _ensureChannel(): BroadcastChannelLike | null {
		if (this._closed || !this._BroadcastChannelImpl) {
			return null;
		}
		if (!this._channel) {
			const ChannelCtor = this._BroadcastChannelImpl;
			const ch = new ChannelCtor(`tiddlypwa:${this.wikiId}`);
			ch.onmessage = (ev) => {
				const raw = ev ? ev.data : null;
				if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
					return;
				}
				const msg = raw as BroadcastEvent;
				if (msg.origin === this.clientId) {
					return;
				}
				for (const handler of Array.from(this._subscribers)) {
					try {
						handler(msg);
					} catch (err) {
						this._log('BroadcastChannel subscriber threw', err);
					}
				}
			};
			this._channel = ch;
		}
		return this._channel;
	}

	startLeaderLoop(onBecomeLeader?: () => void, onLoseLeader?: () => void): void {
		if (this._closed || this._leaderLoopStarted) {
			return;
		}
		this._leaderLoopStarted = true;
		this._onBecomeLeader = typeof onBecomeLeader === 'function' ? onBecomeLeader : null;
		this._onLoseLeader = typeof onLoseLeader === 'function' ? onLoseLeader : null;
		const runId = ++this._leaderRunId;

		if (!this._locks || typeof this._locks.request !== 'function') {
			this.isLeader = true;
			if (this._onBecomeLeader) {
				try {
					this._onBecomeLeader();
				} catch (err) {
					this._log('onBecomeLeader threw', err);
				}
			}
			return;
		}

		const lockName = `tiddlypwa-leader:${this.wikiId}`;
		Promise.resolve()
			.then(() =>
				this._locks &&
				this._locks.request(lockName, () => {
					if (!this._leaderLoopStarted || this._leaderRunId !== runId || this._closed) {
						return Promise.resolve();
					}
					const holdPromise = new Promise<void>((resolve) => {
						this._releaseLeaderLock = resolve;
					});
					this.isLeader = true;
					const become = this._onBecomeLeader;
					if (become) {
						try {
							become();
						} catch (err) {
							this._log('onBecomeLeader threw', err);
						}
					}
					return holdPromise;
				})
			)
			.catch((err) => {
				this._log('Leader lock request failed', err);
				if (this._leaderRunId === runId) {
					const wasLeader = this.isLeader;
					this.isLeader = false;
					this._leaderLoopStarted = false;
					this._releaseLeaderLock = null;
					const lose = this._onLoseLeader;
					this._onBecomeLeader = null;
					this._onLoseLeader = null;
					if (wasLeader && lose) {
						try {
							lose();
						} catch (loseErr) {
							this._log('onLoseLeader threw', loseErr);
						}
					}
				}
			});
	}

	stopLeaderLoop(): void {
		this._leaderLoopStarted = false;
		this._leaderRunId++;
		const wasLeader = this.isLeader;
		this.isLeader = false;
		const release = this._releaseLeaderLock;
		this._releaseLeaderLock = null;
		const lose = this._onLoseLeader;
		this._onBecomeLeader = null;
		this._onLoseLeader = null;

		if (release) {
			release();
		}
		if (wasLeader && lose) {
			try {
				lose();
			} catch (err) {
				this._log('onLoseLeader threw', err);
			}
		}
	}

	withSyncLock<T>(fn: () => Promise<T> | T): Promise<T> {
		if (this._locks && typeof this._locks.request === 'function') {
			const lockName = `tiddlypwa-sync:${this.wikiId}`;
			return this._locks.request(lockName, () => Promise.resolve().then(fn));
		}

		const prev = this._syncQueue;
		let release = () => {};
		this._syncQueue = new Promise<void>((resolve) => {
			release = resolve;
		});

		return prev
			.then(() => Promise.resolve().then(fn))
			.finally(() => {
				release();
			});
	}

	broadcast(event: BroadcastEvent): void {
		if (this._closed || !event || typeof event !== 'object') {
			return;
		}
		const ch = this._ensureChannel();
		if (!ch) {
			return;
		}
		const stripped: string[] = [];
		const sanitized = sanitizeValue(event, stripped) as Record<string, unknown>;
		if (stripped.length > 0) {
			this._log('Stripped sensitive keys from broadcast payload:', stripped);
		}
		if (typeof sanitized.origin !== 'string' || sanitized.origin.length === 0) {
			sanitized.origin = this.clientId;
		}
		ch.postMessage(sanitized);
	}

	subscribe(handler: (msg: BroadcastEvent) => void): () => void {
		if (typeof handler !== 'function') {
			return () => {};
		}
		this._ensureChannel();
		this._subscribers.add(handler);
		return () => {
			this._subscribers.delete(handler);
		};
	}

	close(): void {
		this._closed = true;
		this.stopLeaderLoop();
		this._subscribers.clear();
		if (this._channel) {
			try {
				this._channel.onmessage = null;
				this._channel.close();
			} catch {
				// Ignore close errors.
			}
			this._channel = null;
		}
	}
}

export function parseSseEvents(buffer: string): ParseSseResult {
	if (typeof buffer !== 'string' || buffer.length === 0) {
		return { events: [], remainder: '' };
	}

	let working = buffer;
	let trailingCr = '';
	if (working.endsWith('\r')) {
		trailingCr = '\r';
		working = working.slice(0, -1);
	}

	const normalized = working.replace(/\r\n/g, '\n');
	const rawFrames = normalized.split('\n\n');
	const remainder = (rawFrames.pop() || '') + trailingCr;

	const events: SseFrame[] = [];

	for (let i = 0; i < rawFrames.length; i++) {
		const frameText = rawFrames[i];
		if (frameText.length === 0) {
			continue;
		}
		const lines = frameText.split('\n');
		let eventType = '';
		let hasData = false;
		const dataLines: string[] = [];

		for (let j = 0; j < lines.length; j++) {
			const line = lines[j];
			if (line.length === 0 || line.charCodeAt(0) === 58 /* ':' */) {
				continue;
			}
			const colonIdx = line.indexOf(':');
			let field: string;
			let value: string;
			if (colonIdx === -1) {
				field = line;
				value = '';
			} else {
				field = line.slice(0, colonIdx);
				value = line.slice(colonIdx + 1);
				if (value.startsWith(' ')) {
					value = value.slice(1);
				}
			}
			if (field === 'event') {
				eventType = value;
			} else if (field === 'data') {
				hasData = true;
				dataLines.push(value);
			}
		}

		if (hasData) {
			events.push({
				event: eventType || 'message',
				data: dataLines.join('\n'),
			});
		}
	}

	return { events, remainder };
}

export class SseClient {
	private _url: string | (() => string | Promise<string>);
	private _getHeaders: (() => Record<string, string> | Promise<Record<string, string>>) | null;
	private _clientId: string;
	private _onEvent: (evt: SseEventPayload) => void;
	private _onStateChange: ((state: SseConnectionState) => void) | null;
	private _fetchFn: typeof fetch;
	private _isOnlineFn: () => boolean;
	private _eventTarget: EventTargetLike | null;
	private _docTarget: DocumentTargetLike | null;
	private _baseDelayMs: number;
	private _maxDelayMs: number;
	private _randomFn: () => number;
	private _active: boolean;
	private _connGen: number;
	private _attempt: number;
	private _state: SseConnectionState;
	private _abortController: AbortController | null;
	private _reader: ReadableStreamDefaultReader<Uint8Array> | null;
	private _backoffTimer: ReturnType<typeof setTimeout> | null;
	private _listenersAttached: boolean;
	private _boundOffline: () => void;
	private _boundOnline: () => void;
	private _boundVisibility: () => void;

	constructor(options: SseClientOptions) {
		this._url = options.url;
		this._getHeaders = typeof options.getHeaders === 'function' ? options.getHeaders : null;
		this._clientId = String(options.clientId || '');
		this._onEvent = options.onEvent;
		this._onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
		this._fetchFn = typeof options.fetchFn === 'function'
			? options.fetchFn
			: ((input, init) => globalThis.fetch(input, init));
		this._isOnlineFn = typeof options.isOnlineFn === 'function'
			? options.isOnlineFn
			: () => (typeof navigator === 'undefined' || navigator.onLine !== false);
		this._eventTarget = options.eventTarget !== undefined
			? options.eventTarget
			: (typeof globalThis.addEventListener === 'function' ? (globalThis as unknown as EventTargetLike) : null);
		this._docTarget = options.docTarget !== undefined
			? options.docTarget
			: (typeof globalThis.document !== 'undefined' &&
					typeof globalThis.document.addEventListener === 'function'
				? (globalThis.document as unknown as DocumentTargetLike)
				: null);
		this._baseDelayMs = typeof options.baseDelayMs === 'number' && options.baseDelayMs >= 0
			? options.baseDelayMs
			: 1000;
		this._maxDelayMs = typeof options.maxDelayMs === 'number' && options.maxDelayMs >= 0 ? options.maxDelayMs : 30000;
		this._randomFn = typeof options.randomFn === 'function' ? options.randomFn : () => Math.random();

		this._active = false;
		this._connGen = 0;
		this._attempt = 0;
		this._state = 'disconnected';
		this._abortController = null;
		this._reader = null;
		this._backoffTimer = null;
		this._listenersAttached = false;

		this._boundOffline = () => this._handleOffline();
		this._boundOnline = () => this._handleOnline();
		this._boundVisibility = () => this._handleVisibilityChange();
	}

	private _setState(nextState: SseConnectionState): void {
		if (this._state === nextState) {
			return;
		}
		this._state = nextState;
		if (this._onStateChange) {
			try {
				this._onStateChange(nextState);
			} catch {
				// Ignore callback errors.
			}
		}
	}

	private _clearBackoffTimer(): void {
		if (this._backoffTimer !== null) {
			clearTimeout(this._backoffTimer);
			this._backoffTimer = null;
		}
	}

	private _abortInFlight(): void {
		const controller = this._abortController;
		this._abortController = null;
		if (controller) {
			try {
				controller.abort();
			} catch {
				// Ignore abort errors.
			}
		}
		const reader = this._reader;
		this._reader = null;
		if (reader) {
			reader.cancel().catch(() => {});
		}
	}

	private _attachListeners(): void {
		if (this._listenersAttached) {
			return;
		}
		this._listenersAttached = true;
		if (this._eventTarget && typeof this._eventTarget.addEventListener === 'function') {
			this._eventTarget.addEventListener('offline', this._boundOffline);
			this._eventTarget.addEventListener('online', this._boundOnline);
		}
		if (this._docTarget && typeof this._docTarget.addEventListener === 'function') {
			this._docTarget.addEventListener('visibilitychange', this._boundVisibility);
		}
	}

	private _detachListeners(): void {
		if (!this._listenersAttached) {
			return;
		}
		this._listenersAttached = false;
		if (this._eventTarget && typeof this._eventTarget.removeEventListener === 'function') {
			this._eventTarget.removeEventListener('offline', this._boundOffline);
			this._eventTarget.removeEventListener('online', this._boundOnline);
		}
		if (this._docTarget && typeof this._docTarget.removeEventListener === 'function') {
			this._docTarget.removeEventListener('visibilitychange', this._boundVisibility);
		}
	}

	private _computeBackoffDelay(): number {
		const expDelay = Math.min(this._maxDelayMs, this._baseDelayMs * Math.pow(2, this._attempt));
		const jitter = 0.5 + 0.5 * this._randomFn();
		this._attempt++;
		return Math.round(expDelay * jitter);
	}

	private _scheduleReconnect(gen: number): void {
		if (!this._active || gen !== this._connGen) {
			return;
		}
		if (!this._isOnlineFn()) {
			this._setState('paused');
			return;
		}
		this._setState('disconnected');
		this._clearBackoffTimer();
		const delay = this._computeBackoffDelay();
		this._backoffTimer = setTimeout(() => {
			this._backoffTimer = null;
			if (this._active && gen === this._connGen) {
				this._startAttempt();
			}
		}, delay);
	}

	private _dispatchFrame(frame: SseFrame): void {
		const rawData = frame.data;
		let parsed: Record<string, unknown> | null = null;
		if (rawData.length > 0) {
			try {
				const candidate = JSON.parse(rawData);
				if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
					parsed = candidate as Record<string, unknown>;
				}
			} catch {
				parsed = null;
			}
		}

		const origin = parsed && typeof parsed.origin === 'string' ? parsed.origin : undefined;
		const rev = parsed && typeof parsed.rev === 'number' ? parsed.rev : undefined;

		if (frame.event === 'sync' && origin !== undefined && origin === this._clientId) {
			return;
		}
		if (frame.event === 'connected') {
			this._attempt = 0;
		}

		const payload: SseEventPayload = {
			event: frame.event,
			data: parsed,
			rawData,
		};
		if (rev !== undefined) {
			payload.rev = rev;
		}
		if (origin !== undefined) {
			payload.origin = origin;
		}
		this._onEvent(payload);
	}

	private _handleOffline(): void {
		if (!this._active) {
			return;
		}
		this._connGen++;
		this._clearBackoffTimer();
		this._abortInFlight();
		this._setState('paused');
	}

	private _handleOnline(): void {
		if (!this._active) {
			return;
		}
		this._attempt = 0;
		this._clearBackoffTimer();
		this._abortInFlight();
		this._startAttempt();
	}

	private _handleVisibilityChange(): void {
		if (!this._active || !this._docTarget) {
			return;
		}
		if (this._docTarget.visibilityState === 'visible' && this._backoffTimer !== null) {
			this._clearBackoffTimer();
			this._startAttempt();
		}
	}

	private _startAttempt(): void {
		if (!this._active) {
			return;
		}
		if (!this._isOnlineFn()) {
			this._setState('paused');
			return;
		}

		this._clearBackoffTimer();
		this._abortInFlight();
		const gen = ++this._connGen;
		this._setState('connecting');

		const controller = new AbortController();
		this._abortController = controller;

		(async () => {
			try {
				const resolvedUrl = typeof this._url === 'function' ? await this._url() : this._url;
				const customHeaders = this._getHeaders ? await this._getHeaders() : {};
				if (!this._active || gen !== this._connGen || controller.signal.aborted) {
					return;
				}

				const headers: Record<string, string> = {
					...(customHeaders || {}),
					Accept: 'text/event-stream',
				};

				const response = await this._fetchFn(resolvedUrl, {
					method: 'GET',
					headers,
					cache: 'no-store',
					signal: controller.signal,
				});

				if (!this._active || gen !== this._connGen || controller.signal.aborted) {
					if (response && response.body) {
						response.body.cancel().catch(() => {});
					}
					return;
				}

				if (!response || !response.ok) {
					if (response && response.body) {
						response.body.cancel().catch(() => {});
					}
					this._scheduleReconnect(gen);
					return;
				}

				this._attempt = 0;
				this._setState('connected');

				if (!response.body || typeof response.body.getReader !== 'function') {
					this._scheduleReconnect(gen);
					return;
				}

				const reader = response.body.getReader();
				this._reader = reader;
				const decoder = new TextDecoder('utf-8');
				let buffer = '';

				try {
					while (this._active && gen === this._connGen) {
						const chunk = await reader.read();
						if (!this._active || gen !== this._connGen) {
							break;
						}
						if (chunk.done) {
							const tail = decoder.decode();
							if (tail.length > 0) {
								buffer += tail;
							}
							if (buffer.length > 0) {
								const finalParsed = parseSseEvents(buffer);
								for (let i = 0; i < finalParsed.events.length; i++) {
									if (!this._active || gen !== this._connGen) {
										break;
									}
									this._dispatchFrame(finalParsed.events[i]);
								}
							}
							break;
						}
						if (chunk.value) {
							buffer += decoder.decode(chunk.value, { stream: true });
							const parsed = parseSseEvents(buffer);
							buffer = parsed.remainder;
							for (let i = 0; i < parsed.events.length; i++) {
								if (!this._active || gen !== this._connGen) {
									break;
								}
								this._dispatchFrame(parsed.events[i]);
							}
						}
					}
				} finally {
					if (this._reader === reader) {
						this._reader = null;
					}
					try {
						reader.releaseLock();
					} catch {
						// Ignore if already released or cancelled.
					}
				}

				if (this._active && gen === this._connGen) {
					this._scheduleReconnect(gen);
				}
			} catch {
				if (!this._active || gen !== this._connGen || controller.signal.aborted) {
					return;
				}
				this._scheduleReconnect(gen);
			}
		})();
	}

	connect(): void {
		if (this._active) {
			return;
		}
		this._active = true;
		this._attempt = 0;
		this._attachListeners();
		if (!this._isOnlineFn()) {
			this._setState('paused');
			return;
		}
		this._startAttempt();
	}

	disconnect(): void {
		this._active = false;
		this._connGen++;
		this._clearBackoffTimer();
		this._abortInFlight();
		this._detachListeners();
		this._setState('disconnected');
	}
}
