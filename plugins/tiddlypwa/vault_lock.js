/*\
title: $:/plugins/mblackman/tiddlypwa/vault_lock.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
/// <reference types="npm:tw5-typed" />
(function () {
	'use strict';

	const PRIVACY_VEIL_ID = 'tiddlypwa-privacy-veil';
	const VEIL_ACTIVE_CLASS = 'tiddlypwa-veiled';
	const DEFAULT_ACTIVITY_THROTTLE_MS = 5000;
	const DEFAULT_BUSY_RETRY_MS = 5000;
	const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'scroll'];

	/**
	 * @typedef {'idle' | 'background' | 'manual'} VaultLockReason
	 */

	/**
	 * @typedef {Object} ClassListLike
	 * @property {(token: string) => void} add
	 * @property {(token: string) => void} remove
	 * @property {(token: string) => boolean} [contains]
	 */

	/**
	 * @typedef {Object} ElementLike
	 * @property {string} [id]
	 * @property {string} [className]
	 * @property {string} [textContent]
	 * @property {(name: string, value: string) => void} [setAttribute]
	 * @property {(child: ElementLike) => void} [appendChild]
	 * @property {() => void} [remove]
	 */

	/**
	 * @typedef {Object} EventTargetLike
	 * @property {(type: string, listener: () => void, options?: unknown) => void} addEventListener
	 * @property {(type: string, listener: () => void, options?: unknown) => void} removeEventListener
	 */

	/**
	 * @typedef {EventTargetLike & {
	 *   visibilityState?: string,
	 *   documentElement?: { classList?: ClassListLike } | null,
	 *   body?: { appendChild?: (el: ElementLike) => void } | null,
	 *   getElementById?: (id: string) => ElementLike | null,
	 *   createElement?: (tag: string) => ElementLike,
	 *   createElementNS?: (ns: string, tag: string) => ElementLike,
	 * }} DocumentLike
	 */

	/**
	 * @typedef {Object} VaultLockOptions
	 * @property {number} [idleTimeoutMs] - Idle lock timeout in ms (<= 0 disables idle auto-lock).
	 * @property {number | null} [backgroundGraceMs] - Background lock grace period in ms (null or < 0 disables; 0 locks immediately on return).
	 * @property {number | null} [backgroundLockMs] - Alias for backgroundGraceMs.
	 * @property {boolean} [privacyVeilEnabled] - Show synchronous privacy veil when hidden/pagehide.
	 * @property {boolean} [veilOnBlur] - Also show privacy veil on window blur (requires privacyVeilEnabled).
	 * @property {number} [activityThrottleMs] - Throttle window for DOM activity events in ms (default 5000).
	 * @property {number} [busyRetryMs] - Deferral interval when isBusy() returns true on idle timeout (default min(idleTimeoutMs, 5000)).
	 * @property {(reason: VaultLockReason) => void | Promise<void>} [onLock] - Invoked when vault transitions to locked.
	 * @property {(timestamp: number) => void} [onActivity] - Invoked on throttled local user activity (e.g., to broadcast heartbeat across tabs).
	 * @property {(veiled: boolean) => void} [onVeilChange] - Optional callback when privacy veil visibility toggles.
	 * @property {() => boolean} [isBusy] - Optional predicate; defers idle auto-lock while returning true.
	 * @property {DocumentLike | null} [docTarget] - Optional document override for testing.
	 * @property {EventTargetLike | null} [winTarget] - Optional window override for testing.
	 * @property {() => number} [nowFn] - Optional clock function override for testing.
	 * @property {(fn: () => void, delay: number) => unknown} [setTimeoutFn] - Optional timer override.
	 * @property {(id: unknown) => void} [clearTimeoutFn] - Optional clearTimeout override.
	 */

	/**
	 * @typedef {Object} RawAutoLockConfig
	 * @property {string | number | null} [idleMinutes]
	 * @property {string | number | null} [backgroundSeconds]
	 * @property {string | boolean | null} [privacyVeilEnabled]
	 * @property {string | boolean | null} [privacyVeilOnBlur]
	 */

	/**
	 * @typedef {Object} ParsedAutoLockConfig
	 * @property {number} idleTimeoutMs
	 * @property {number | null} backgroundGraceMs
	 * @property {boolean} privacyVeilEnabled
	 * @property {boolean} veilOnBlur
	 */

	/**
	 * Parses TiddlyWiki config tiddler values into normalized VaultLockController options.
	 * @param {RawAutoLockConfig} [raw] - Raw config tiddler text values.
	 * @returns {ParsedAutoLockConfig} Normalized options.
	 */
	function parseAutoLockConfig(raw) {
		const cfg = raw || {};

		let idleTimeoutMs = 0;
		const idleRaw = cfg.idleMinutes !== undefined && cfg.idleMinutes !== null ? String(cfg.idleMinutes).trim() : '';
		if (idleRaw.length > 0 && idleRaw.toLowerCase() !== 'off') {
			const mins = Number(idleRaw);
			if (Number.isFinite(mins) && mins > 0) {
				idleTimeoutMs = Math.round(mins * 60 * 1000);
			}
		}

		/** @type {number | null} */
		let backgroundGraceMs = null;
		const bgRaw = cfg.backgroundSeconds !== undefined && cfg.backgroundSeconds !== null
			? String(cfg.backgroundSeconds).trim().toLowerCase()
			: '';
		if (bgRaw === 'immediate') {
			backgroundGraceMs = 0;
		} else if (bgRaw.length > 0 && bgRaw !== 'off' && bgRaw !== 'disabled' && bgRaw !== 'none') {
			const secs = Number(bgRaw);
			if (Number.isFinite(secs) && secs >= 0) {
				backgroundGraceMs = Math.round(secs * 1000);
			}
		}

		const veilRaw = cfg.privacyVeilEnabled;
		const privacyVeilEnabled = veilRaw === true || String(veilRaw || '').trim().toLowerCase() === 'yes';

		const blurRaw = cfg.privacyVeilOnBlur;
		const veilOnBlur = blurRaw === true || String(blurRaw || '').trim().toLowerCase() === 'yes';

		return {
			idleTimeoutMs,
			backgroundGraceMs,
			privacyVeilEnabled,
			veilOnBlur,
		};
	}

	/**
	 * Normalizes an idle timeout value in ms.
	 * @param {unknown} value
	 * @returns {number}
	 */
	function normalizeIdleTimeoutMs(value) {
		if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
			return Math.floor(value);
		}
		return 0;
	}

	/**
	 * Normalizes a background grace period in ms (null = disabled, 0 = immediate, >0 = grace period).
	 * @param {unknown} value
	 * @returns {number | null}
	 */
	function normalizeBackgroundGraceMs(value) {
		if (value === null || value === undefined) {
			return null;
		}
		if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
			return Math.floor(value);
		}
		return null;
	}

	/**
	 * Builds the privacy veil DOM overlay element.
	 * @param {DocumentLike} doc
	 * @returns {ElementLike | null}
	 */
	function createPrivacyVeilElement(doc) {
		if (!doc || typeof doc.createElement !== 'function') {
			return null;
		}
		const overlay = doc.createElement('div');
		overlay.id = PRIVACY_VEIL_ID;
		if (typeof overlay.setAttribute === 'function') {
			overlay.setAttribute('aria-hidden', 'true');
			overlay.setAttribute('data-testid', 'privacy-veil');
		}

		const card = doc.createElement('div');
		card.className = 'tiddlypwa-privacy-veil-card';

		const iconWrap = doc.createElement('div');
		iconWrap.className = 'tiddlypwa-privacy-veil-icon';
		if (typeof doc.createElementNS === 'function') {
			const svgNs = 'http://www.w3.org/2000/svg';
			const svg = doc.createElementNS(svgNs, 'svg');
			if (typeof svg.setAttribute === 'function') {
				svg.setAttribute('viewBox', '0 0 24 24');
				svg.setAttribute('width', '28');
				svg.setAttribute('height', '28');
				svg.setAttribute('aria-hidden', 'true');
			}
			const rect = doc.createElementNS(svgNs, 'rect');
			if (typeof rect.setAttribute === 'function') {
				rect.setAttribute('x', '5');
				rect.setAttribute('y', '11');
				rect.setAttribute('width', '14');
				rect.setAttribute('height', '10');
				rect.setAttribute('rx', '2');
			}
			const path = doc.createElementNS(svgNs, 'path');
			if (typeof path.setAttribute === 'function') {
				path.setAttribute('d', 'M8 11V7a4 4 0 0 1 8 0v4');
			}
			if (typeof svg.appendChild === 'function') {
				svg.appendChild(rect);
				svg.appendChild(path);
			}
			if (typeof iconWrap.appendChild === 'function') {
				iconWrap.appendChild(svg);
			}
		}

		const title = doc.createElement('div');
		title.className = 'tiddlypwa-privacy-veil-title';
		title.textContent = 'TiddlyPWA Protected';

		if (typeof card.appendChild === 'function') {
			card.appendChild(iconWrap);
			card.appendChild(title);
		}
		if (typeof overlay.appendChild === 'function') {
			overlay.appendChild(card);
		}
		return overlay;
	}

	/**
	 * Auto-lock state machine and synchronous app-switcher privacy veil controller.
	 * Uses timestamp checks (`hiddenAt` and `lastActivityAt`) on resume so background
	 * timer freezing on iOS Safari / Android Chrome cannot bypass lock thresholds.
	 */
	class VaultLockController {
		/**
		 * @param {VaultLockOptions} [options]
		 */
		constructor(options) {
			const opts = options || {};

			/** @type {number} */
			this._idleTimeoutMs = normalizeIdleTimeoutMs(opts.idleTimeoutMs);
			/** @type {number | null} */
			this._backgroundGraceMs = normalizeBackgroundGraceMs(
				opts.backgroundGraceMs !== undefined ? opts.backgroundGraceMs : opts.backgroundLockMs,
			);
			/** @type {boolean} */
			this._privacyVeilEnabled = Boolean(opts.privacyVeilEnabled);
			/** @type {boolean} */
			this._veilOnBlur = Boolean(opts.veilOnBlur);
			/** @type {number} */
			this._activityThrottleMs = typeof opts.activityThrottleMs === 'number' && opts.activityThrottleMs >= 0
				? opts.activityThrottleMs
				: DEFAULT_ACTIVITY_THROTTLE_MS;
			/** @type {number | null} */
			this._busyRetryMs = typeof opts.busyRetryMs === 'number' && opts.busyRetryMs > 0 ? opts.busyRetryMs : null;

			/** @type {((reason: VaultLockReason) => void | Promise<void>) | null} */
			this._onLock = typeof opts.onLock === 'function' ? opts.onLock : null;
			/** @type {((timestamp: number) => void) | null} */
			this._onActivity = typeof opts.onActivity === 'function' ? opts.onActivity : null;
			/** @type {((veiled: boolean) => void) | null} */
			this._onVeilChange = typeof opts.onVeilChange === 'function' ? opts.onVeilChange : null;
			/** @type {(() => boolean) | null} */
			this._isBusy = typeof opts.isBusy === 'function' ? opts.isBusy : null;

			/** @type {DocumentLike | null} */
			this._docTarget = opts.docTarget !== undefined
				? opts.docTarget
				: (typeof globalThis.document !== 'undefined' ? /** @type {DocumentLike} */ (globalThis.document) : null);
			/** @type {EventTargetLike | null} */
			this._winTarget = opts.winTarget !== undefined
				? opts.winTarget
				: (typeof globalThis.addEventListener === 'function' ? /** @type {EventTargetLike} */ (globalThis) : null);

			/** @type {() => number} */
			this._nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
			/** @type {(fn: () => void, delay: number) => unknown} */
			this._setTimeoutFn = typeof opts.setTimeoutFn === 'function'
				? opts.setTimeoutFn
				: (fn, delay) => setTimeout(fn, delay);
			/** @type {(id: unknown) => void} */
			this._clearTimeoutFn = typeof opts.clearTimeoutFn === 'function'
				? opts.clearTimeoutFn
				: (id) => clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (id));

			/** @type {boolean} */
			this._started = false;
			/** @type {boolean} */
			this.isLocked = false;
			/** @type {boolean} */
			this.isVeiled = false;
			/** @type {number} */
			this.lastActivityAt = this._nowFn();
			/** @type {number | null} */
			this.hiddenAt = null;
			/** @type {number} */
			this._lastDomActivityAt = -Infinity;
			/** @type {unknown} */
			this._idleTimer = null;
			/** @type {boolean} */
			this._listenersAttached = false;
			/** @type {ElementLike | null} */
			this._createdVeilEl = null;

			this._boundVisibilityChange = () => this._handleVisibilityChange();
			this._boundPageHide = () => this._handlePageHide();
			this._boundPageShow = () => this._handlePageShow();
			this._boundBlur = () => this._handleBlur();
			this._boundFocus = () => this._handleFocus();
			this._boundResume = () => this._handleResume();
			this._boundDomActivity = () => this._handleDomActivity();
		}

		/**
		 * Updates controller configuration dynamically while preserving active state.
		 * @param {Partial<VaultLockOptions>} partial
		 */
		configure(partial) {
			if (!partial || typeof partial !== 'object') {
				return;
			}
			if (partial.idleTimeoutMs !== undefined) {
				this._idleTimeoutMs = normalizeIdleTimeoutMs(partial.idleTimeoutMs);
			}
			if (partial.backgroundGraceMs !== undefined) {
				this._backgroundGraceMs = normalizeBackgroundGraceMs(partial.backgroundGraceMs);
			} else if (partial.backgroundLockMs !== undefined) {
				this._backgroundGraceMs = normalizeBackgroundGraceMs(partial.backgroundLockMs);
			}
			if (partial.privacyVeilEnabled !== undefined) {
				this._privacyVeilEnabled = Boolean(partial.privacyVeilEnabled);
			}
			if (partial.veilOnBlur !== undefined) {
				this._veilOnBlur = Boolean(partial.veilOnBlur);
			}
			if (typeof partial.activityThrottleMs === 'number' && partial.activityThrottleMs >= 0) {
				this._activityThrottleMs = partial.activityThrottleMs;
			}
			if (partial.busyRetryMs !== undefined) {
				this._busyRetryMs = typeof partial.busyRetryMs === 'number' && partial.busyRetryMs > 0
					? partial.busyRetryMs
					: null;
			}
			if (partial.onLock !== undefined) {
				this._onLock = typeof partial.onLock === 'function' ? partial.onLock : null;
			}
			if (partial.onActivity !== undefined) {
				this._onActivity = typeof partial.onActivity === 'function' ? partial.onActivity : null;
			}
			if (partial.onVeilChange !== undefined) {
				this._onVeilChange = typeof partial.onVeilChange === 'function' ? partial.onVeilChange : null;
			}
			if (partial.isBusy !== undefined) {
				this._isBusy = typeof partial.isBusy === 'function' ? partial.isBusy : null;
			}

			if (this._started && !this.isLocked) {
				if (this._privacyVeilEnabled) {
					this._ensureVeilElement();
				} else if (this.isVeiled) {
					this.hideVeil();
				}
				this._armIdleTimer();
			}
		}

		/**
		 * Ensures the `#tiddlypwa-privacy-veil` DOM overlay exists when a full document is available.
		 * @returns {ElementLike | null}
		 */
		_ensureVeilElement() {
			const doc = this._docTarget;
			if (!doc) {
				return null;
			}
			if (typeof doc.getElementById === 'function') {
				const existing = doc.getElementById(PRIVACY_VEIL_ID);
				if (existing) {
					return existing;
				}
			}
			if (doc.body && typeof doc.body.appendChild === 'function') {
				const el = createPrivacyVeilElement(doc);
				if (el) {
					doc.body.appendChild(el);
					this._createdVeilEl = el;
					return el;
				}
			}
			return null;
		}

		/**
		 * Synchronously displays the privacy veil overlay.
		 */
		showVeil() {
			this._ensureVeilElement();
			const classList = this._docTarget && this._docTarget.documentElement && this._docTarget.documentElement.classList;
			if (classList && typeof classList.add === 'function') {
				classList.add(VEIL_ACTIVE_CLASS);
			}
			const wasVeiled = this.isVeiled;
			this.isVeiled = true;
			if (!wasVeiled && this._onVeilChange) {
				try {
					this._onVeilChange(true);
				} catch {
					// Ignore callback errors.
				}
			}
		}

		/**
		 * Synchronously hides the privacy veil overlay (unless the vault is locked).
		 * @param {boolean} [force=false] - Force hide even if locked (used during stop()).
		 */
		hideVeil(force) {
			if (this.isLocked && !force) {
				return;
			}
			const classList = this._docTarget && this._docTarget.documentElement && this._docTarget.documentElement.classList;
			if (classList && typeof classList.remove === 'function') {
				classList.remove(VEIL_ACTIVE_CLASS);
			}
			const wasVeiled = this.isVeiled;
			this.isVeiled = false;
			if (wasVeiled && this._onVeilChange) {
				try {
					this._onVeilChange(false);
				} catch {
					// Ignore callback errors.
				}
			}
		}

		/**
		 * Clears any scheduled idle timer.
		 */
		_clearIdleTimer() {
			if (this._idleTimer !== null) {
				this._clearTimeoutFn(this._idleTimer);
				this._idleTimer = null;
			}
		}

		/**
		 * Schedules the idle timer for the remaining idle window.
		 * @param {number} [overrideDelayMs]
		 */
		_armIdleTimer(overrideDelayMs) {
			this._clearIdleTimer();
			if (!this._started || this.isLocked || this._idleTimeoutMs <= 0) {
				return;
			}
			const delay = typeof overrideDelayMs === 'number'
				? Math.max(0, overrideDelayMs)
				: Math.max(0, this._idleTimeoutMs - Math.max(0, this._nowFn() - this.lastActivityAt));
			this._idleTimer = this._setTimeoutFn(() => this._onIdleTimerFired(), delay);
		}

		/**
		 * Handles idle timer expiration, respecting the isBusy guard and verifying elapsed time.
		 */
		_onIdleTimerFired() {
			this._idleTimer = null;
			if (!this._started || this.isLocked || this._idleTimeoutMs <= 0) {
				return;
			}
			const elapsed = Math.max(0, this._nowFn() - this.lastActivityAt);
			if (elapsed < this._idleTimeoutMs) {
				this._armIdleTimer(this._idleTimeoutMs - elapsed);
				return;
			}
			if (this._isBusy) {
				let busy = false;
				try {
					busy = Boolean(this._isBusy());
				} catch {
					busy = false;
				}
				if (busy) {
					const retryMs = this._busyRetryMs !== null
						? this._busyRetryMs
						: Math.min(this._idleTimeoutMs, DEFAULT_BUSY_RETRY_MS);
					this._armIdleTimer(retryMs);
					return;
				}
			}
			if (this._privacyVeilEnabled) {
				this.showVeil();
			}
			this._triggerLock('idle');
		}

		/**
		 * Transitions the controller to locked state and invokes onLock once.
		 * @param {VaultLockReason} reason
		 * @returns {boolean} True if lock was triggered, false if already locked.
		 */
		_triggerLock(reason) {
			if (this.isLocked) {
				return false;
			}
			this.isLocked = true;
			this._clearIdleTimer();
			if (this._onLock) {
				try {
					const result = this._onLock(reason);
					if (result && typeof (/** @type {Promise<void>} */ (result)).catch === 'function') {
						/** @type {Promise<void>} */ (result).catch(() => {});
					}
				} catch {
					// Ignore callback errors to keep state consistent.
				}
			}
			return true;
		}

		/**
		 * Records user activity (local or remote from another tab) and resets the idle timer.
		 * @param {{ remote?: boolean, at?: number }} [opts]
		 */
		recordActivity(opts) {
			if (!this._started || this.isLocked) {
				return;
			}
			const now = opts && typeof opts.at === 'number' && Number.isFinite(opts.at) ? opts.at : this._nowFn();
			if (now > this.lastActivityAt) {
				this.lastActivityAt = now;
			}
			this._armIdleTimer();
			if (!(opts && opts.remote) && this._onActivity) {
				try {
					this._onActivity(now);
				} catch {
					// Ignore callback errors.
				}
			}
		}

		/**
		 * Throttled DOM activity listener to avoid main-thread overhead on scroll/keydown.
		 */
		_handleDomActivity() {
			if (!this._started || this.isLocked) {
				return;
			}
			const now = this._nowFn();
			if (this._activityThrottleMs > 0 && now - this._lastDomActivityAt < this._activityThrottleMs) {
				return;
			}
			this._lastDomActivityAt = now;
			this.recordActivity({ remote: false, at: now });
		}

		/**
		 * Handles document visibilitychange synchronously.
		 */
		_handleVisibilityChange() {
			if (!this._started || this.isLocked || !this._docTarget) {
				return;
			}
			if (this._docTarget.visibilityState === 'hidden') {
				if (this.hiddenAt === null) {
					this.hiddenAt = this._nowFn();
				}
				if (this._privacyVeilEnabled) {
					this.showVeil();
				}
			} else {
				this._handleResume();
			}
		}

		/**
		 * Handles window pagehide synchronously (iOS Safari / mobile app-switcher transition).
		 */
		_handlePageHide() {
			if (!this._started || this.isLocked) {
				return;
			}
			if (this.hiddenAt === null) {
				this.hiddenAt = this._nowFn();
			}
			if (this._privacyVeilEnabled) {
				this.showVeil();
			}
		}

		/**
		 * Handles window pageshow (e.g., BFCache / mobile resume).
		 */
		_handlePageShow() {
			if (!this._started || this.isLocked) {
				return;
			}
			if (this._docTarget && this._docTarget.visibilityState === 'hidden') {
				return;
			}
			this._handleResume();
		}

		/**
		 * Handles window blur (optional desktop privacy veil).
		 */
		_handleBlur() {
			if (!this._started || this.isLocked) {
				return;
			}
			if (this._privacyVeilEnabled && this._veilOnBlur) {
				this.showVeil();
			}
		}

		/**
		 * Handles window focus.
		 */
		_handleFocus() {
			if (!this._started || this.isLocked) {
				return;
			}
			if (this._docTarget && this._docTarget.visibilityState === 'hidden') {
				return;
			}
			this._handleResume();
		}

		/**
		 * Evaluates background and idle elapsed timestamps on resume.
		 * Keeps the privacy veil up if a lock threshold was exceeded so plaintext never flashes.
		 */
		_handleResume() {
			if (!this._started || this.isLocked) {
				return;
			}
			const now = this._nowFn();
			const hiddenAt = this.hiddenAt;
			this.hiddenAt = null;

			if (hiddenAt !== null && this._backgroundGraceMs !== null && this._backgroundGraceMs >= 0) {
				const elapsedHidden = Math.max(0, now - hiddenAt);
				if (elapsedHidden >= this._backgroundGraceMs) {
					if (this._privacyVeilEnabled) {
						this.showVeil();
					}
					this._triggerLock('background');
					return;
				}
			}

			if (this._idleTimeoutMs > 0) {
				const elapsedIdle = Math.max(0, now - this.lastActivityAt);
				if (elapsedIdle >= this._idleTimeoutMs) {
					let busy = false;
					if (this._isBusy) {
						try {
							busy = Boolean(this._isBusy());
						} catch {
							busy = false;
						}
					}
					if (!busy) {
						if (this._privacyVeilEnabled) {
							this.showVeil();
						}
						this._triggerLock('idle');
						return;
					}
					const retryMs = this._busyRetryMs !== null
						? this._busyRetryMs
						: Math.min(this._idleTimeoutMs, DEFAULT_BUSY_RETRY_MS);
					this._armIdleTimer(retryMs);
				} else {
					this._armIdleTimer(this._idleTimeoutMs - elapsedIdle);
				}
			}

			this.hideVeil();
		}

		/**
		 * Immediately locks the vault, keeping the privacy veil visible if enabled.
		 * @param {VaultLockReason} [reason='manual']
		 * @returns {boolean} True if lock was triggered, false if already locked.
		 */
		lockNow(reason) {
			if (this.isLocked) {
				return false;
			}
			if (this._privacyVeilEnabled) {
				this.showVeil();
			}
			return this._triggerLock(reason || 'manual');
		}

		/**
		 * Attaches DOM visibility, lifecycle, and activity listeners.
		 */
		_attachListeners() {
			if (this._listenersAttached) {
				return;
			}
			this._listenersAttached = true;

			if (this._docTarget && typeof this._docTarget.addEventListener === 'function') {
				this._docTarget.addEventListener('visibilitychange', this._boundVisibilityChange);
				this._docTarget.addEventListener('resume', this._boundResume);
				for (let i = 0; i < ACTIVITY_EVENTS.length; i++) {
					this._docTarget.addEventListener(ACTIVITY_EVENTS[i], this._boundDomActivity, { passive: true });
				}
			}

			if (this._winTarget && typeof this._winTarget.addEventListener === 'function') {
				this._winTarget.addEventListener('pagehide', this._boundPageHide);
				this._winTarget.addEventListener('pageshow', this._boundPageShow);
				this._winTarget.addEventListener('blur', this._boundBlur);
				this._winTarget.addEventListener('focus', this._boundFocus);
			}
		}

		/**
		 * Detaches all DOM listeners.
		 */
		_detachListeners() {
			if (!this._listenersAttached) {
				return;
			}
			this._listenersAttached = false;

			if (this._docTarget && typeof this._docTarget.removeEventListener === 'function') {
				this._docTarget.removeEventListener('visibilitychange', this._boundVisibilityChange);
				this._docTarget.removeEventListener('resume', this._boundResume);
				for (let i = 0; i < ACTIVITY_EVENTS.length; i++) {
					this._docTarget.removeEventListener(ACTIVITY_EVENTS[i], this._boundDomActivity, { passive: true });
				}
			}

			if (this._winTarget && typeof this._winTarget.removeEventListener === 'function') {
				this._winTarget.removeEventListener('pagehide', this._boundPageHide);
				this._winTarget.removeEventListener('pageshow', this._boundPageShow);
				this._winTarget.removeEventListener('blur', this._boundBlur);
				this._winTarget.removeEventListener('focus', this._boundFocus);
			}
		}

		/**
		 * Starts monitoring activity, visibility, and auto-lock timers. Idempotent.
		 */
		start() {
			if (this._started) {
				return;
			}
			this._started = true;
			this.isLocked = false;
			this.hiddenAt = null;
			this.lastActivityAt = this._nowFn();
			this._lastDomActivityAt = -Infinity;
			if (this._privacyVeilEnabled) {
				this._ensureVeilElement();
			}
			this._attachListeners();
			this._armIdleTimer();
		}

		/**
		 * Stops monitoring, cancels timers, detaches listeners, and cleans up the veil.
		 */
		stop() {
			this._started = false;
			this._clearIdleTimer();
			this._detachListeners();
			this.hiddenAt = null;
			this.isLocked = false;
			this.hideVeil(true);
			if (this._createdVeilEl && typeof this._createdVeilEl.remove === 'function') {
				try {
					this._createdVeilEl.remove();
				} catch {
					// Ignore DOM removal errors.
				}
			}
			this._createdVeilEl = null;
		}
	}

	if (typeof exports !== 'undefined') {
		exports.VaultLockController = VaultLockController;
		exports.parseAutoLockConfig = parseAutoLockConfig;
		exports.PRIVACY_VEIL_ID = PRIVACY_VEIL_ID;
		exports.VEIL_ACTIVE_CLASS = VEIL_ACTIVE_CLASS;
		exports.DEFAULT_ACTIVITY_THROTTLE_MS = DEFAULT_ACTIVITY_THROTTLE_MS;
		exports.ACTIVITY_EVENTS = ACTIVITY_EVENTS;
	}
	if (typeof module !== 'undefined' && module.exports && module.exports !== exports) {
		module.exports.VaultLockController = VaultLockController;
		module.exports.parseAutoLockConfig = parseAutoLockConfig;
		module.exports.PRIVACY_VEIL_ID = PRIVACY_VEIL_ID;
		module.exports.VEIL_ACTIVE_CLASS = VEIL_ACTIVE_CLASS;
		module.exports.DEFAULT_ACTIVITY_THROTTLE_MS = DEFAULT_ACTIVITY_THROTTLE_MS;
		module.exports.ACTIVITY_EVENTS = ACTIVITY_EVENTS;
	}
})();
