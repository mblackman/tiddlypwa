/*\
title: $:/plugins/mblackman/tiddlypwa/wake_lock.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function (root) {
	'use strict';

	const STATUS_TIDDLER = '$:/status/TiddlyPWAWakeLock';
	const PINNED_STATE_TIDDLER = '$:/state/TiddlyPWA/WakeLockPinned';
	const DEFAULT_REASON = 'default';

	const WAKE_LOCK_REASONS = Object.freeze({
		SYNC: 'sync',
		EXPORT: 'export',
		PAIR_QR: 'pair-qr',
		READING_PIN: 'reading-pin',
	});

	/**
	 * @typedef {'active' | 'inactive' | 'unsupported'} WakeLockStatus
	 */

	/**
	 * @typedef {Object} WakeLockSentinelLike
	 * @property {boolean} [released]
	 * @property {() => Promise<void>} release
	 * @property {(type: string, listener: () => void) => void} [addEventListener]
	 * @property {(type: string, listener: () => void) => void} [removeEventListener]
	 */

	/**
	 * @typedef {Object} NavigatorWakeLockLike
	 * @property {{ request: (type: 'screen') => Promise<WakeLockSentinelLike> }} [wakeLock]
	 */

	/**
	 * @typedef {Object} DocumentLike
	 * @property {string} [visibilityState]
	 * @property {(type: string, listener: () => void, options?: unknown) => void} [addEventListener]
	 * @property {(type: string, listener: () => void, options?: unknown) => void} [removeEventListener]
	 */

	/**
	 * @typedef {Object} WikiLike
	 * @property {(fields: { title: string, text: string }) => void} [addTiddler]
	 */

	/**
	 * @typedef {Object} WakeLockStatusDetails
	 * @property {string[]} activeReasons
	 * @property {number} refCount
	 * @property {boolean} supported
	 */

	/**
	 * @typedef {Object} WakeLockControllerOptions
	 * @property {NavigatorWakeLockLike | null} [navTarget] - Optional navigator override for testing.
	 * @property {DocumentLike | null} [docTarget] - Optional document override for testing.
	 * @property {WikiLike | null} [wiki] - Optional TiddlyWiki instance for `$:/status/TiddlyPWAWakeLock` updates.
	 * @property {(status: WakeLockStatus, details: WakeLockStatusDetails) => void} [onStatusChange] - Optional callback invoked on status transitions.
	 */

	/**
	 * Normalizes a wake lock reason string.
	 * @param {unknown} reason - Caller-supplied reason identifier.
	 * @returns {string} Non-empty trimmed reason string.
	 */
	function normalizeReason(reason) {
		if (typeof reason === 'string') {
			const trimmed = reason.trim();
			if (trimmed.length > 0) return trimmed;
		}
		return DEFAULT_REASON;
	}

	/**
	 * Feature-detects the Screen Wake Lock API on a navigator-like object.
	 * @param {NavigatorWakeLockLike | null | undefined} [navTarget] - Navigator to inspect.
	 * @returns {boolean} True when `navigator.wakeLock.request` is available.
	 */
	function isWakeLockSupported(navTarget) {
		const nav = navTarget !== undefined ? navTarget : (typeof navigator !== 'undefined' ? navigator : null);
		return Boolean(nav && nav.wakeLock && typeof nav.wakeLock.request === 'function');
	}

	/**
	 * Reference-counted Screen Wake Lock controller with automatic visibility re-acquisition
	 * and `$:/status/TiddlyPWAWakeLock` reporting.
	 */
	class WakeLockController {
		/**
		 * @param {WakeLockControllerOptions} [options]
		 */
		constructor(options) {
			const opts = options || {};
			/** @type {NavigatorWakeLockLike | null} */
			this._nav = opts.navTarget !== undefined
				? opts.navTarget
				: (typeof navigator !== 'undefined' ? /** @type {NavigatorWakeLockLike} */ (navigator) : null);
			/** @type {DocumentLike | null} */
			this._doc = opts.docTarget !== undefined
				? opts.docTarget
				: (typeof document !== 'undefined' ? /** @type {DocumentLike} */ (document) : null);
			/** @type {WikiLike | null} */
			this._wiki = opts.wiki || null;
			/** @type {((status: WakeLockStatus, details: WakeLockStatusDetails) => void) | null} */
			this._onStatusChange = typeof opts.onStatusChange === 'function' ? opts.onStatusChange : null;

			/** @type {Map<string, number>} */
			this._reasons = new Map();
			/** @type {WakeLockSentinelLike | null} */
			this._sentinel = null;
			/** @type {(() => void) | null} */
			this._sentinelReleaseListener = null;
			/** @type {Promise<boolean> | null} */
			this._pendingRequest = null;
			this._visibilityListening = false;
			this._destroyed = false;

			/** @type {WakeLockStatus} */
			this._status = isWakeLockSupported(this._nav) ? 'inactive' : 'unsupported';

			this._onVisibilityChange = () => {
				if (this._destroyed) return;
				if (!this._doc || this._doc.visibilityState !== 'visible') return;
				if (this.getRefCount() > 0 && !this._hasActiveSentinel()) {
					void this._requestSentinel();
				}
			};

			this._emitStatus(true);
		}

		/**
		 * Whether the Screen Wake Lock API is supported in this environment.
		 * @returns {boolean}
		 */
		isSupported() {
			return isWakeLockSupported(this._nav);
		}

		/**
		 * Current wake lock status (`'active'`, `'inactive'`, or `'unsupported'`).
		 * @returns {WakeLockStatus}
		 */
		getStatus() {
			return this._status;
		}

		/**
		 * Total active reference count across all reasons.
		 * @returns {number}
		 */
		getRefCount() {
			let total = 0;
			for (const count of this._reasons.values()) {
				total += count;
			}
			return total;
		}

		/**
		 * Reference count for a specific reason.
		 * @param {string} reason - Reason identifier.
		 * @returns {number}
		 */
		getReasonCount(reason) {
			return this._reasons.get(normalizeReason(reason)) || 0;
		}

		/**
		 * List of currently active reason identifiers.
		 * @returns {string[]}
		 */
		getActiveReasons() {
			return Array.from(this._reasons.keys());
		}

		/**
		 * Checks whether a live, unreleased sentinel is currently held.
		 * @returns {boolean}
		 */
		_hasActiveSentinel() {
			return Boolean(this._sentinel && this._sentinel.released !== true);
		}

		/**
		 * Updates internal status and notifies wiki/callback when changed (or forced).
		 * @param {boolean} [force=false]
		 */
		_emitStatus(force = false) {
			const supported = this.isSupported();
			/** @type {WakeLockStatus} */
			const nextStatus = !supported ? 'unsupported' : (this._hasActiveSentinel() ? 'active' : 'inactive');
			const changed = nextStatus !== this._status;
			this._status = nextStatus;

			if (!changed && !force) return;

			if (this._wiki && typeof this._wiki.addTiddler === 'function') {
				try {
					this._wiki.addTiddler({ title: STATUS_TIDDLER, text: nextStatus });
				} catch {
					// Ignore wiki write errors during teardown/boot.
				}
			}
			if (this._onStatusChange) {
				try {
					this._onStatusChange(nextStatus, {
						activeReasons: this.getActiveReasons(),
						refCount: this.getRefCount(),
						supported,
					});
				} catch {
					// Ignore listener errors.
				}
			}
		}

		/**
		 * Attaches the document `visibilitychange` listener once while refs > 0.
		 */
		_attachVisibilityListener() {
			if (this._visibilityListening || !this._doc || typeof this._doc.addEventListener !== 'function') return;
			this._doc.addEventListener('visibilitychange', this._onVisibilityChange);
			this._visibilityListening = true;
		}

		/**
		 * Detaches the document `visibilitychange` listener.
		 */
		_detachVisibilityListener() {
			if (!this._visibilityListening || !this._doc || typeof this._doc.removeEventListener !== 'function') return;
			this._doc.removeEventListener('visibilitychange', this._onVisibilityChange);
			this._visibilityListening = false;
		}

		/**
		 * Detaches any `'release'` listener from the currently held sentinel.
		 */
		_detachSentinelListener() {
			if (this._sentinel && this._sentinelReleaseListener && typeof this._sentinel.removeEventListener === 'function') {
				try {
					this._sentinel.removeEventListener('release', this._sentinelReleaseListener);
				} catch {
					// Ignore listener removal errors.
				}
			}
			this._sentinelReleaseListener = null;
		}

		/**
		 * Requests a screen wake lock sentinel if supported, visible, and refs > 0.
		 * Deduplicates concurrent in-flight requests and releases immediately if refs dropped to 0 mid-flight.
		 * @returns {Promise<boolean>} True if a wake lock sentinel is active after the call.
		 */
		_requestSentinel() {
			if (this._destroyed || !this.isSupported() || this.getRefCount() === 0) {
				this._emitStatus();
				return Promise.resolve(false);
			}
			if (this._hasActiveSentinel()) {
				this._emitStatus();
				return Promise.resolve(true);
			}
			// W3C Screen Wake Lock requires a visible document; defer until visibilitychange -> visible.
			if (this._doc && this._doc.visibilityState === 'hidden') {
				this._emitStatus();
				return Promise.resolve(false);
			}
			if (this._pendingRequest) {
				return this._pendingRequest;
			}

			const nav = this._nav;
			const requestPromise = (async () => {
				try {
					if (!nav || !nav.wakeLock) return false;
					const sentinel = await nav.wakeLock.request('screen');
					if (!sentinel) {
						this._emitStatus();
						return false;
					}
					// If all refs were released (or controller destroyed) while awaiting request(), release immediately.
					if (this._destroyed || this.getRefCount() === 0) {
						if (typeof sentinel.release === 'function') {
							try {
								await sentinel.release();
							} catch {
								// Ignore release errors on cancelled sentinel.
							}
						}
						this._emitStatus();
						return false;
					}

					this._detachSentinelListener();
					this._sentinel = sentinel;
					const onRelease = () => {
						if (this._sentinel === sentinel) {
							this._detachSentinelListener();
							this._sentinel = null;
							this._emitStatus();
						}
					};
					this._sentinelReleaseListener = onRelease;
					if (typeof sentinel.addEventListener === 'function') {
						sentinel.addEventListener('release', onRelease);
					}
					this._emitStatus();
					return this._hasActiveSentinel();
				} catch {
					// NotAllowedError (e.g. iOS 16.4-18.3 standalone PWA bug, low-battery / Power Saver mode)
					this._emitStatus();
					return false;
				} finally {
					this._pendingRequest = null;
				}
			})();

			this._pendingRequest = requestPromise;
			return requestPromise;
		}

		/**
		 * Releases the currently held sentinel, if any.
		 * @returns {Promise<void>}
		 */
		async _releaseSentinel() {
			const sentinel = this._sentinel;
			this._detachSentinelListener();
			this._sentinel = null;
			if (sentinel && sentinel.released !== true && typeof sentinel.release === 'function') {
				try {
					await sentinel.release();
				} catch {
					// Ignore release errors.
				}
			}
			this._emitStatus();
		}

		/**
		 * Increments the ref count for `reason` and acquires a screen wake lock if needed.
		 * @param {string} [reason='default'] - Reason tag (e.g. `'sync'`, `'export'`, `'pair-qr'`, `'reading-pin'`).
		 * @returns {Promise<boolean>} True if a wake lock sentinel is active.
		 */
		async acquireWakeLock(reason) {
			if (this._destroyed) return false;
			const key = normalizeReason(reason);
			this._reasons.set(key, (this._reasons.get(key) || 0) + 1);
			if (!this.isSupported()) {
				this._emitStatus();
				return false;
			}
			this._attachVisibilityListener();
			return await this._requestSentinel();
		}

		/**
		 * Decrements the ref count for `reason` and releases the screen wake lock when total refs reach 0.
		 * Safe to call if `reason` is not currently held.
		 * @param {string} [reason='default'] - Reason tag previously passed to `acquireWakeLock`.
		 * @returns {Promise<void>}
		 */
		async releaseWakeLock(reason) {
			const key = normalizeReason(reason);
			const current = this._reasons.get(key) || 0;
			if (current <= 1) {
				this._reasons.delete(key);
			} else {
				this._reasons.set(key, current - 1);
			}

			if (this.getRefCount() === 0) {
				this._detachVisibilityListener();
				await this._releaseSentinel();
			}
		}

		/**
		 * Idempotently activates (count = 1) or clears (count = 0) a reason, useful for boolean UI toggles
		 * such as `$:/state/TiddlyPWA/WakeLockPinned`.
		 * @param {string} reason - Reason tag.
		 * @param {boolean} active - Whether the reason should be active.
		 * @returns {Promise<boolean>} True if a wake lock sentinel is active after the update.
		 */
		async setReasonActive(reason, active) {
			if (this._destroyed) return false;
			const key = normalizeReason(reason);
			if (active) {
				if ((this._reasons.get(key) || 0) === 0) {
					return await this.acquireWakeLock(key);
				}
				return this._hasActiveSentinel() ? true : await this._requestSentinel();
			}
			if (this._reasons.has(key)) {
				this._reasons.delete(key);
				if (this.getRefCount() === 0) {
					this._detachVisibilityListener();
					await this._releaseSentinel();
				}
			}
			return this._hasActiveSentinel();
		}

		/**
		 * Runs an async operation while holding a wake lock for `reason`, guaranteeing release in `finally`.
		 * @template T
		 * @param {string} reason - Reason tag.
		 * @param {() => Promise<T> | T} fn - Operation to run.
		 * @returns {Promise<T>}
		 */
		async withWakeLock(reason, fn) {
			await this.acquireWakeLock(reason);
			try {
				return await fn();
			} finally {
				await this.releaseWakeLock(reason);
			}
		}

		/**
		 * Releases all active reasons and any held wake lock sentinel.
		 * @returns {Promise<void>}
		 */
		async releaseAll() {
			this._reasons.clear();
			this._detachVisibilityListener();
			await this._releaseSentinel();
		}

		/**
		 * Permanently tears down the controller, releasing any wake lock and detaching listeners.
		 * @returns {Promise<void>}
		 */
		async destroy() {
			this._destroyed = true;
			await this.releaseAll();
		}
	}

	/**
	 * Factory helper for creating a WakeLockController.
	 * @param {WakeLockControllerOptions} [options]
	 * @returns {WakeLockController}
	 */
	function createWakeLockController(options) {
		return new WakeLockController(options);
	}

	/** @type {WakeLockController | null} */
	let defaultController = null;

	/**
	 * Returns (lazily creating) the shared default WakeLockController for the current window.
	 * @returns {WakeLockController}
	 */
	function getDefaultWakeLockController() {
		if (!defaultController) {
			defaultController = new WakeLockController();
		}
		return defaultController;
	}

	/**
	 * Acquires a wake lock on the default shared controller.
	 * @param {string} [reason]
	 * @returns {Promise<boolean>}
	 */
	function acquireWakeLock(reason) {
		return getDefaultWakeLockController().acquireWakeLock(reason);
	}

	/**
	 * Releases a wake lock on the default shared controller.
	 * @param {string} [reason]
	 * @returns {Promise<void>}
	 */
	function releaseWakeLock(reason) {
		return getDefaultWakeLockController().releaseWakeLock(reason);
	}

	/**
	 * Reads current wake lock status from the default shared controller.
	 * @returns {WakeLockStatus}
	 */
	function getWakeLockStatus() {
		return getDefaultWakeLockController().getStatus();
	}

	const api = {
		STATUS_TIDDLER,
		PINNED_STATE_TIDDLER,
		DEFAULT_REASON,
		WAKE_LOCK_REASONS,
		isWakeLockSupported,
		WakeLockController,
		createWakeLockController,
		getDefaultWakeLockController,
		acquireWakeLock,
		releaseWakeLock,
		getWakeLockStatus,
	};

	if (typeof exports !== 'undefined') {
		Object.assign(exports, api);
	}
	if (typeof module !== 'undefined' && module && module.exports) {
		module.exports = api;
	}
	if (root && typeof root === 'object') {
		/** @type {Record<string, unknown>} */ (root).TiddlyPWAWakeLock = api;
	}
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
