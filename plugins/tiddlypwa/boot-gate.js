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
/// <reference types="npm:tw5-typed" />
(function () {
	'use strict';

	exports.name = 'tiddlypwa-boot-gate';
	exports.platforms = ['browser'];
	exports.after = ['startup', 'rootwidget'];
	exports.before = ['story'];
	exports.synchronous = false;

	// Safety net: never hold the UI back for longer than this, whatever happens.
	const MAX_WAIT_MS = 15000;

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
			callback();
			triggerSplashExit();
			return;
		}
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			clearTimeout(timer);
			const splashEl = typeof document !== 'undefined' ? document.getElementById('tiddlypwa-splash') : null;
			detachSyncRemovalClass(splashEl);
			// Mark the adaptor as released too (matters if we got here via the timeout)
			$tw.syncadaptor.releaseBoot?.();
			callback();
			if (typeof globalThis !== 'undefined' && typeof globalThis.__tiddlypwaMarkBootHealthy === 'function') {
				globalThis.__tiddlypwaMarkBootHealthy();
			}
			triggerSplashExit();
		};
		const timer = setTimeout(release, MAX_WAIT_MS);
		gate.then(release, release);
	};
})();
