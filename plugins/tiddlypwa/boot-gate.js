/*\
title: $:/plugins/mblackman/tiddlypwa/boot-gate.js
type: application/javascript
module-type: startup

Defers the core "story" and "render" startup tasks until the sync adaptor has loaded the
stored tiddlers (or needs to show interactive UI), so the page is rendered once with the
real wiki content instead of first rendering the app file's tiddlers and then re-rendering.

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	exports.name = 'tiddlypwa-boot-gate';
	exports.platforms = ['browser'];
	exports.after = ['startup', 'rootwidget'];
	exports.before = ['story'];
	exports.synchronous = false;

	// Safety net: never hold the UI back for longer than this, whatever happens.
	const MAX_WAIT_MS = 15000;
	const RENDER_WAIT_MS = 15000;

	/**
	 * Records a boot-hang or render failure in bootState so the next reload
	 * opens the Crash Recovery overlay instead of falsely marking boot healthy.
	 * @param {string} message
	 * @returns {void}
	 */
	function recordBootFailure(message) {
		const errText = String(message || 'Boot timed out waiting for wiki render').slice(0, 200);
		try {
			const helpers = typeof globalThis !== 'undefined' ? globalThis.__tiddlypwaPrebootHelpers : null;
			if (helpers && typeof helpers.readBootState === 'function' && typeof helpers.writeBootState === 'function') {
				const cur = helpers.readBootState();
				helpers.writeBootState({
					status: 'booting',
					crashCount: Math.max(cur && typeof cur.crashCount === 'number' ? cur.crashCount : 0, 1),
					lastChangedTitles: (cur && Array.isArray(cur.lastChangedTitles)) ? cur.lastChangedTitles : [],
					lastError: (cur && typeof cur.lastError === 'string' && cur.lastError) ? cur.lastError : errText,
				});
				return;
			}
			if (typeof globalThis !== 'undefined' && globalThis.localStorage && typeof location !== 'undefined') {
				const scopePath = new URL('.', location.href).pathname;
				const key = `tiddlypwa:bootState:${scopePath}`;
				const raw = globalThis.localStorage.getItem(key);
				const cur = raw ? JSON.parse(raw) : {};
				globalThis.localStorage.setItem(
					key,
					JSON.stringify({
						status: 'booting',
						crashCount: Math.max(typeof cur.crashCount === 'number' ? cur.crashCount : 0, 1),
						lastChangedTitles: Array.isArray(cur.lastChangedTitles) ? cur.lastChangedTitles : [],
						lastError: (typeof cur.lastError === 'string' && cur.lastError) ? cur.lastError : errText,
					}),
				);
			}
		} catch (_e) {
			// Ignore storage errors
		}
	}

	/**
	 * Checks whether TW5 story/render has actually mounted `.tc-page-container` in the DOM.
	 * @returns {boolean}
	 */
	function hasRenderedPageContainer() {
		return typeof document !== 'undefined' &&
			typeof document.querySelector === 'function' &&
			Boolean(document.querySelector('.tc-page-container'));
	}

	/**
	 * Removes the core TW5 synchronous splash-removal class so boot-gate can orchestrate
	 * a smooth .is-exiting crossfade after the first painted frame.
	 * @param {HTMLElement | null} splashEl
	 * @returns {void}
	 */
	function detachSyncRemovalClass(splashEl) {
		if (!splashEl) return;
		if (splashEl.classList && typeof splashEl.classList.remove === 'function') {
			splashEl.classList.remove('tc-remove-when-wiki-loaded');
		} else if (typeof splashEl.className === 'string') {
			splashEl.className = splashEl.className.replace(/\btc-remove-when-wiki-loaded\b/g, '').trim();
		}
	}

	/**
	 * Dismisses the splash screen via bootstrap.js dismissSplash() (or an inline fallback).
	 * Respects data-tpwa-splash-hold so inline biometric prompts stay visible until resolved.
	 * @returns {void}
	 */
	function triggerSplashExit() {
		try {
			if (typeof require === 'function') {
				const bootMod = require('$:/plugins/mblackman/tiddlypwa/bootstrap.js');
				if (bootMod && typeof bootMod.dismissSplash === 'function') {
					bootMod.dismissSplash();
					return;
				}
			}
		} catch (_e) {
			// Fall back to inline dismissal if bootstrap.js is unavailable
		}
		const splashEl = typeof document !== 'undefined' ? document.getElementById('tiddlypwa-splash') : null;
		if (!splashEl || !splashEl.parentNode) return;
		if (splashEl.getAttribute?.('data-tpwa-splash-hold') === 'true') return;
		const reduced = typeof globalThis.matchMedia === 'function' &&
			globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
		if (reduced) {
			splashEl.parentNode.removeChild(splashEl);
			return;
		}
		/** @type {(fn: () => void) => unknown} */
		const scheduleFrame = typeof globalThis.requestAnimationFrame === 'function'
			? globalThis.requestAnimationFrame
			: (fn) => setTimeout(fn, 0);
		scheduleFrame(() => {
			if (!splashEl.parentNode) return;
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(fallbackTimer);
				splashEl.removeEventListener?.('transitionend', onTransitionEnd);
				if (splashEl.parentNode) splashEl.parentNode.removeChild(splashEl);
			};
			/** @param {TransitionEvent} evt */
			const onTransitionEnd = (evt) => {
				if (evt && evt.target !== splashEl) return;
				if (evt && evt.propertyName && evt.propertyName !== 'opacity') return;
				finish();
			};
			const fallbackTimer = setTimeout(finish, 250);
			splashEl.addEventListener?.('transitionend', onTransitionEnd);
			if (splashEl.classList && typeof splashEl.classList.add === 'function') {
				splashEl.classList.add('is-exiting');
			} else if (typeof splashEl.className === 'string' && !splashEl.className.includes('is-exiting')) {
				splashEl.className = `${splashEl.className} is-exiting`.trim();
			}
		});
	}

	/**
	 * Waits until TW5's story/render tasks mount `.tc-page-container` in the DOM before
	 * marking boot healthy and removing `#tiddlypwa-splash`. If render never mounts within
	 * RENDER_WAIT_MS, records a boot-hang failure instead of marking healthy.
	 * @param {boolean} allowMarkHealthy
	 * @returns {void}
	 */
	function waitForPageContainerMount(allowMarkHealthy) {
		const complete = () => {
			if (
				allowMarkHealthy &&
				typeof globalThis !== 'undefined' &&
				typeof globalThis.__tiddlypwaMarkBootHealthy === 'function'
			) {
				globalThis.__tiddlypwaMarkBootHealthy();
			}
			const refreshSplash = () => {
				try {
					const adaptor = $tw?.syncadaptor;
					if (adaptor && typeof adaptor.reflectSplashCache === 'function') {
						adaptor.reflectSplashCache();
					}
				} catch (_e) {
					// Ignore splash cache refresh errors
				}
			};
			if (typeof globalThis !== 'undefined' && typeof globalThis.requestAnimationFrame === 'function') {
				globalThis.requestAnimationFrame(refreshSplash);
			} else {
				refreshSplash();
			}
			triggerSplashExit();
		};
		if (hasRenderedPageContainer()) {
			complete();
			return;
		}
		if (typeof document === 'undefined') return;

		let settled = false;
		/** @type {MutationObserver | null} */
		let observer = null;
		/** @type {ReturnType<typeof setInterval> | null} */
		let pollTimer = null;
		const cleanup = () => {
			if (observer) {
				try {
					observer.disconnect();
				} catch (_e) {
					// ignore
				}
				observer = null;
			}
			if (pollTimer !== null) {
				clearInterval(pollTimer);
				pollTimer = null;
			}
			clearTimeout(renderTimer);
		};
		const check = () => {
			if (settled) return;
			if (hasRenderedPageContainer()) {
				settled = true;
				cleanup();
				complete();
			}
		};
		const renderTimer = setTimeout(() => {
			if (settled) return;
			settled = true;
			cleanup();
			recordBootFailure('Boot timed out waiting for .tc-page-container to render');
		}, RENDER_WAIT_MS);

		const observeRoot = document.body || document.documentElement;
		if (typeof MutationObserver === 'function' && observeRoot) {
			observer = new MutationObserver(check);
			observer.observe(observeRoot, { childList: true, subtree: true });
		} else {
			pollTimer = setInterval(check, 50);
		}
		queueMicrotask(check);
	}

	/**
	 * Waits for the sync adaptor boot gate (or MAX_WAIT_MS timeout) before invoking
	 * the TiddlyWiki startup callback.
	 * @param {() => void} callback - TiddlyWiki async startup completion callback.
	 * @returns {void}
	 */
	exports.startup = function (callback) {
		const gate = $tw.syncadaptor && $tw.syncadaptor.bootGate;
		if (!gate) {
			const splashEl = typeof document !== 'undefined' ? document.getElementById('tiddlypwa-splash') : null;
			detachSyncRemovalClass(splashEl);
			try {
				callback();
			} catch (err) {
				recordBootFailure(err instanceof Error && err.message ? err.message : String(err || 'Startup error'));
				throw err;
			}
			waitForPageContainerMount(true);
			return;
		}
		let released = false;
		/**
		 * @param {boolean} timedOut
		 * @param {string} [failureMessage]
		 */
		const release = (timedOut, failureMessage) => {
			if (released) return;
			released = true;
			clearTimeout(timer);
			const splashEl = typeof document !== 'undefined' ? document.getElementById('tiddlypwa-splash') : null;
			detachSyncRemovalClass(splashEl);
			// Mark the adaptor as released too (matters if we got here via the timeout)
			$tw.syncadaptor.releaseBoot?.();
			if (timedOut) {
				recordBootFailure(failureMessage || 'Boot gate timed out waiting for storage unlock');
			}
			try {
				callback();
			} catch (err) {
				recordBootFailure(err instanceof Error && err.message ? err.message : String(err || 'Startup error'));
				throw err;
			}
			waitForPageContainerMount(!timedOut);
		};
		const timer = setTimeout(() => release(true, 'Boot gate timed out waiting for storage unlock'), MAX_WAIT_MS);
		gate.then(
			() => release(false),
			(err) => release(true, err && err.message ? err.message : String(err || 'Boot gate failed')),
		);
	};
})();
