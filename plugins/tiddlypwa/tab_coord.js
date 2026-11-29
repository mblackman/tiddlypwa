/*\
title: $:/plugins/mblackman/tiddlypwa/tab_coord.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
/// <reference types="npm:tw5-typed" />
(function () {
	'use strict';

	const SENSITIVE_KEYS_LOWER = new Set([
		'passphrase',
		'password',
		'basebits',
		'enckeys',
		'mackey',
		'recoverykey',
		'key',
	]);

	/**
	 * @typedef {'tiddlers-updated' | 'sync-status' | 'vault-locked' | 'vault-activity' | 'conflicts-updated'} BroadcastEventType
	 */

	/**
	 * @typedef {Object} BroadcastEvent
	 * @property {BroadcastEventType} type - Event discriminator.
	 * @property {string[]} [titles] - Updated tiddler titles.
	 * @property {string[]} [deletedTitles] - Deleted tiddler titles.
	 * @property {string} [status] - Sync status string.
	 * @property {string} [state] - State string.
	 * @property {string} [reason] - Optional lock reason ('idle' | 'background' | 'manual' | 'auto').
	 * @property {number} [at] - Optional activity timestamp in ms since epoch.
	 * @property {string} [origin] - Originating tab clientId.
	 */

	/**
	 * @typedef {Object} LockManagerLike
	 * @property {<T>(name: string, callback: () => Promise<T> | T) => Promise<T>} request
	 */

	/**
	 * @typedef {Object} BroadcastChannelLike
	 * @property {((event: { data: unknown }) => void) | null} onmessage
	 * @property {(message: unknown) => void} postMessage
	 * @property {() => void} close
	 */

	/**
	 * @typedef {new (name: string) => BroadcastChannelLike} BroadcastChannelCtor
	 */

	/**
	 * @typedef {Object} TabCoordinatorOptions
	 * @property {string} wikiId - Wiki identifier used to scope locks and channel names.
	 * @property {string} [clientId] - Optional unique tab identifier; auto-generated if omitted.
	 * @property {LockManagerLike | null} [locks] - Optional Web Locks implementation override (pass null to simulate absence).
	 * @property {BroadcastChannelCtor | null} [BroadcastChannelImpl] - Optional BroadcastChannel constructor override (pass null to simulate absence).
	 * @property {(msg: string, ...args: unknown[]) => void} [onLog] - Optional diagnostic logger.
	 */

	/**
	 * @typedef {Object} SseFrame
	 * @property {string} event - SSE event name (defaults to 'message').
	 * @property {string} data - Joined data payload.
	 */

	/**
	 * @typedef {Object} ParseSseResult
	 * @property {SseFrame[]} events - Complete parsed SSE frames.
	 * @property {string} remainder - Unparsed trailing fragment for the next chunk.
	 */

	/**
	 * @typedef {'connecting' | 'connected' | 'disconnected' | 'paused'} SseConnectionState
	 */

	/**
	 * @typedef {Object} SseEventPayload
	 * @property {string} event - SSE event name.
	 * @property {Record<string, unknown> | null} data - Parsed JSON object payload, or null if not a JSON object.
	 * @property {string} rawData - Raw string data from the SSE frame.
	 * @property {number} [rev] - Optional numeric revision extracted from JSON data.
	 * @property {string} [origin] - Optional origin clientId extracted from JSON data.
	 */

	/**
	 * @typedef {Object} EventTargetLike
	 * @property {(type: string, listener: () => void) => void} addEventListener
	 * @property {(type: string, listener: () => void) => void} removeEventListener
	 */

	/**
	 * @typedef {EventTargetLike & { visibilityState?: string }} DocumentTargetLike
	 */

	/**
	 * @typedef {Object} SseClientOptions
	 * @property {string | (() => string | Promise<string>)} url - SSE endpoint URL or async provider.
	 * @property {() => Record<string, string> | Promise<Record<string, string>>} [getHeaders] - Auth/metadata header provider.
	 * @property {string} clientId - Tab clientId used to filter self-origin sync echoes.
	 * @property {(evt: SseEventPayload) => void} onEvent - Callback invoked for incoming SSE events.
	 * @property {(state: SseConnectionState) => void} [onStateChange] - Optional connection state callback.
	 * @property {typeof fetch} [fetchFn] - Optional fetch implementation override.
	 * @property {() => boolean} [isOnlineFn] - Optional online status predicate.
	 * @property {EventTargetLike | null} [eventTarget] - Optional target for online/offline events.
	 * @property {DocumentTargetLike | null} [docTarget] - Optional target for visibilitychange events.
	 * @property {number} [baseDelayMs] - Initial reconnect backoff delay in ms (default 1000).
	 * @property {number} [maxDelayMs] - Maximum reconnect backoff delay in ms (default 30000).
	 * @property {() => number} [randomFn] - Optional PRNG in [0, 1) for deterministic jitter testing.
	 */

	/**
	 * Generates a random URL-safe identifier using crypto.getRandomValues.
	 * @returns {string} Random URL-safe ID.
	 */
	function generateClientId() {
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

	/**
	 * Recursively strips sensitive credential/key fields from a broadcast payload.
	 * @param {unknown} value - Candidate value to sanitize.
	 * @param {string[]} stripped - Accumulator for stripped key names.
	 * @returns {unknown} Sanitized clone.
	 */
	function sanitizeValue(value, stripped) {
		if (Array.isArray(value)) {
			return value.map((item) => sanitizeValue(item, stripped));
		}
		if (value !== null && typeof value === 'object') {
			const proto = Object.getPrototypeOf(value);
			if (proto === Object.prototype || proto === null) {
				/** @type {Record<string, unknown>} */
				const record = /** @type {Record<string, unknown>} */ (value);
				/** @type {Record<string, unknown>} */
				const out = {};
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

	/**
	 * Coordinates leader election, cross-tab sync locking, and BroadcastChannel events.
	 */
	class TabCoordinator {
		/**
		 * @param {TabCoordinatorOptions} options - Coordinator configuration.
		 */
		constructor(options) {
			const opts = options || /** @type {TabCoordinatorOptions} */ ({ wikiId: '' });
			/** @type {string} */
			this.wikiId = String(opts.wikiId || '');
			/** @type {string} */
			this.clientId = typeof opts.clientId === 'string' && opts.clientId.length > 0
				? opts.clientId
				: generateClientId();
			/** @type {boolean} */
			this.isLeader = false;

			/** @type {LockManagerLike | null} */
			this._locks = opts.locks !== undefined
				? opts.locks
				: (typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null);
			/** @type {BroadcastChannelCtor | null} */
			this._BroadcastChannelImpl = opts.BroadcastChannelImpl !== undefined
				? opts.BroadcastChannelImpl
				: (typeof BroadcastChannel !== 'undefined' ? BroadcastChannel : null);
			/** @type {((msg: string, ...args: unknown[]) => void) | null} */
			this._onLog = typeof opts.onLog === 'function' ? opts.onLog : null;

			/** @type {boolean} */
			this._leaderLoopStarted = false;
			/** @type {number} */
			this._leaderRunId = 0;
			/** @type {(() => void) | null} */
			this._releaseLeaderLock = null;
			/** @type {(() => void) | null} */
			this._onBecomeLeader = null;
			/** @type {(() => void) | null} */
			this._onLoseLeader = null;

			/** @type {Promise<void>} */
			this._syncQueue = Promise.resolve();

			/** @type {BroadcastChannelLike | null} */
			this._channel = null;
			/** @type {Set<(msg: BroadcastEvent) => void>} */
			this._subscribers = new Set();
			/** @type {boolean} */
			this._closed = false;
		}

		/**
		 * Emits a diagnostic log message if onLog was configured.
		 * @param {string} msg - Log message.
		 * @param {...unknown} args - Additional log arguments.
		 */
		_log(msg, ...args) {
			if (this._onLog) {
				try {
					this._onLog(msg, ...args);
				} catch {
					// Ignore logger errors.
				}
			}
		}

		/**
		 * Lazily opens the BroadcastChannel when supported and not closed.
		 * @returns {BroadcastChannelLike | null} Active channel or null.
		 */
		_ensureChannel() {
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
					const msg = /** @type {BroadcastEvent} */ (raw);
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

		/**
		 * Starts leader election using Web Locks (or immediately becomes leader if unavailable).
		 * Idempotent while already started.
		 * @param {() => void} [onBecomeLeader] - Invoked when leadership is acquired.
		 * @param {() => void} [onLoseLeader] - Invoked when leadership is lost or stopped.
		 */
		startLeaderLoop(onBecomeLeader, onLoseLeader) {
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
						/** @type {Promise<void>} */
						const holdPromise = new Promise((resolve) => {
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

		/**
		 * Releases the leader lock (if held) and invokes onLoseLeader if previously leader.
		 */
		stopLeaderLoop() {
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

		/**
		 * Serializes async execution across tabs via Web Locks, falling back to an in-process mutex.
		 * @template T
		 * @param {() => Promise<T> | T} fn - Critical section function.
		 * @returns {Promise<T>} Result of fn.
		 */
		withSyncLock(fn) {
			if (this._locks && typeof this._locks.request === 'function') {
				const lockName = `tiddlypwa-sync:${this.wikiId}`;
				return this._locks.request(lockName, () => Promise.resolve().then(fn));
			}

			const prev = this._syncQueue;
			/** @type {() => void} */
			let release = () => {};
			this._syncQueue = new Promise((resolve) => {
				release = resolve;
			});

			return prev
				.then(() => Promise.resolve().then(fn))
				.finally(() => {
					release();
				});
		}

		/**
		 * Broadcasts a sanitized event to sibling tabs over BroadcastChannel.
		 * Automatically stamps origin and strips sensitive credential/key fields.
		 * @param {BroadcastEvent & Record<string, unknown>} event - Event payload to broadcast.
		 */
		broadcast(event) {
			if (this._closed || !event || typeof event !== 'object') {
				return;
			}
			const ch = this._ensureChannel();
			if (!ch) {
				return;
			}
			/** @type {string[]} */
			const stripped = [];
			const sanitized = /** @type {Record<string, unknown>} */ (sanitizeValue(event, stripped));
			if (stripped.length > 0) {
				this._log('Stripped sensitive keys from broadcast payload:', stripped);
			}
			if (typeof sanitized.origin !== 'string' || sanitized.origin.length === 0) {
				sanitized.origin = this.clientId;
			}
			ch.postMessage(sanitized);
		}

		/**
		 * Subscribes to incoming BroadcastChannel messages (excluding self-origin messages).
		 * @param {(msg: BroadcastEvent) => void} handler - Message handler.
		 * @returns {() => void} Unsubscribe function.
		 */
		subscribe(handler) {
			if (typeof handler !== 'function') {
				return () => {};
			}
			this._ensureChannel();
			this._subscribers.add(handler);
			return () => {
				this._subscribers.delete(handler);
			};
		}

		/**
		 * Stops leader election, clears subscribers, and closes the BroadcastChannel.
		 */
		close() {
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

	/**
	 * Parses complete SSE frames from a string buffer, preserving any incomplete tail.
	 * Supports CRLF and LF line endings, multi-line data fields, event fields, and comment lines.
	 * @param {string} buffer - Accumulated UTF-8 SSE text buffer.
	 * @returns {ParseSseResult} Parsed events and unparsed remainder.
	 */
	function parseSseEvents(buffer) {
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

		/** @type {SseFrame[]} */
		const events = [];

		for (let i = 0; i < rawFrames.length; i++) {
			const frameText = rawFrames[i];
			if (frameText.length === 0) {
				continue;
			}
			const lines = frameText.split('\n');
			let eventType = '';
			let hasData = false;
			/** @type {string[]} */
			const dataLines = [];

			for (let j = 0; j < lines.length; j++) {
				const line = lines[j];
				if (line.length === 0 || line.charCodeAt(0) === 58 /* ':' */) {
					continue;
				}
				const colonIdx = line.indexOf(':');
				let field;
				let value;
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

	/**
	 * Header-authenticated fetch-based SSE streaming client with exponential backoff,
	 * jitter, self-origin filtering, and offline/visibility handling.
	 */
	class SseClient {
		/**
		 * @param {SseClientOptions} options - SSE client configuration.
		 */
		constructor(options) {
			/** @type {string | (() => string | Promise<string>)} */
			this._url = options.url;
			/** @type {(() => Record<string, string> | Promise<Record<string, string>>) | null} */
			this._getHeaders = typeof options.getHeaders === 'function' ? options.getHeaders : null;
			/** @type {string} */
			this._clientId = String(options.clientId || '');
			/** @type {(evt: SseEventPayload) => void} */
			this._onEvent = options.onEvent;
			/** @type {((state: SseConnectionState) => void) | null} */
			this._onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
			/** @type {typeof fetch} */
			this._fetchFn = typeof options.fetchFn === 'function'
				? options.fetchFn
				: ((input, init) => globalThis.fetch(input, init));
			/** @type {() => boolean} */
			this._isOnlineFn = typeof options.isOnlineFn === 'function'
				? options.isOnlineFn
				: () => (typeof navigator === 'undefined' || navigator.onLine !== false);
			/** @type {EventTargetLike | null} */
			this._eventTarget = options.eventTarget !== undefined
				? options.eventTarget
				: (typeof globalThis.addEventListener === 'function' ? /** @type {EventTargetLike} */ (globalThis) : null);
			/** @type {DocumentTargetLike | null} */
			this._docTarget = options.docTarget !== undefined
				? options.docTarget
				: (typeof globalThis.document !== 'undefined' &&
						typeof globalThis.document.addEventListener === 'function'
					? /** @type {DocumentTargetLike} */ (globalThis.document)
					: null);
			/** @type {number} */
			this._baseDelayMs = typeof options.baseDelayMs === 'number' && options.baseDelayMs >= 0
				? options.baseDelayMs
				: 1000;
			/** @type {number} */
			this._maxDelayMs = typeof options.maxDelayMs === 'number' && options.maxDelayMs >= 0 ? options.maxDelayMs : 30000;
			/** @type {() => number} */
			this._randomFn = typeof options.randomFn === 'function' ? options.randomFn : () => Math.random();

			/** @type {boolean} */
			this._active = false;
			/** @type {number} */
			this._connGen = 0;
			/** @type {number} */
			this._attempt = 0;
			/** @type {SseConnectionState} */
			this._state = 'disconnected';
			/** @type {AbortController | null} */
			this._abortController = null;
			/** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
			this._reader = null;
			/** @type {ReturnType<typeof setTimeout> | null} */
			this._backoffTimer = null;
			/** @type {boolean} */
			this._listenersAttached = false;

			this._boundOffline = () => this._handleOffline();
			this._boundOnline = () => this._handleOnline();
			this._boundVisibility = () => this._handleVisibilityChange();
		}

		/**
		 * Updates the connection state and notifies onStateChange if it changed.
		 * @param {SseConnectionState} nextState - New state.
		 */
		_setState(nextState) {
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

		/**
		 * Clears any pending reconnect timer.
		 */
		_clearBackoffTimer() {
			if (this._backoffTimer !== null) {
				clearTimeout(this._backoffTimer);
				this._backoffTimer = null;
			}
		}

		/**
		 * Aborts any in-flight fetch request and cancels any active stream reader.
		 */
		_abortInFlight() {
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

		/**
		 * Attaches online/offline and visibilitychange listeners.
		 */
		_attachListeners() {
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

		/**
		 * Detaches online/offline and visibilitychange listeners.
		 */
		_detachListeners() {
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

		/**
		 * Computes the next exponential backoff delay with jitter and advances attempt counter.
		 * @returns {number} Delay in milliseconds.
		 */
		_computeBackoffDelay() {
			const expDelay = Math.min(this._maxDelayMs, this._baseDelayMs * Math.pow(2, this._attempt));
			const jitter = 0.5 + 0.5 * this._randomFn();
			this._attempt++;
			return Math.round(expDelay * jitter);
		}

		/**
		 * Schedules a reconnect attempt after backoff delay (or pauses if offline).
		 * @param {number} gen - Connection generation token.
		 */
		_scheduleReconnect(gen) {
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

		/**
		 * Parses and dispatches a single SSE frame to onEvent, filtering self-origin sync echoes.
		 * @param {SseFrame} frame - Parsed SSE frame.
		 */
		_dispatchFrame(frame) {
			const rawData = frame.data;
			/** @type {Record<string, unknown> | null} */
			let parsed = null;
			if (rawData.length > 0) {
				try {
					const candidate = JSON.parse(rawData);
					if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
						parsed = /** @type {Record<string, unknown>} */ (candidate);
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

			/** @type {SseEventPayload} */
			const payload = {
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

		/**
		 * Handles browser offline event by aborting active stream and pausing reconnects.
		 */
		_handleOffline() {
			if (!this._active) {
				return;
			}
			this._connGen++;
			this._clearBackoffTimer();
			this._abortInFlight();
			this._setState('paused');
		}

		/**
		 * Handles browser online event by immediately reconnecting.
		 */
		_handleOnline() {
			if (!this._active) {
				return;
			}
			this._attempt = 0;
			this._clearBackoffTimer();
			this._abortInFlight();
			this._startAttempt();
		}

		/**
		 * Handles document visibilitychange: immediately reconnects if visible and waiting on backoff.
		 */
		_handleVisibilityChange() {
			if (!this._active || !this._docTarget) {
				return;
			}
			if (this._docTarget.visibilityState === 'visible' && this._backoffTimer !== null) {
				this._clearBackoffTimer();
				this._startAttempt();
			}
		}

		/**
		 * Starts a single fetch-based SSE connection attempt and reads frames until completion or error.
		 */
		_startAttempt() {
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

					/** @type {Record<string, string>} */
					const headers = Object.assign({}, customHeaders || {}, {
						Accept: 'text/event-stream',
					});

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

		/**
		 * Starts the SSE streaming loop and registers online/offline/visibility listeners.
		 */
		connect() {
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

		/**
		 * Aborts in-flight requests, cancels backoff timers, detaches listeners, and sets state to disconnected.
		 */
		disconnect() {
			this._active = false;
			this._connGen++;
			this._clearBackoffTimer();
			this._abortInFlight();
			this._detachListeners();
			this._setState('disconnected');
		}
	}

	if (typeof exports !== 'undefined') {
		exports.TabCoordinator = TabCoordinator;
		exports.SseClient = SseClient;
		exports.parseSseEvents = parseSseEvents;
	}
	if (typeof module !== 'undefined' && module.exports && module.exports !== exports) {
		module.exports.TabCoordinator = TabCoordinator;
		module.exports.SseClient = SseClient;
		module.exports.parseSseEvents = parseSseEvents;
	}
})();
