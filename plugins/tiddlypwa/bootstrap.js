/*\
title: $:/plugins/mblackman/tiddlypwa/bootstrap.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	if (!$tw.browser) return;

	const dm = $tw.utils.domMaker;

	const NOTEBOOK_ICON_SVG =
		`<svg version="1.1" xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" aria-hidden="true">
			<path fill="#C49270" d="M427.932,4.041H134.917c-1.925-0.15-3.865-0.25-5.829-0.25c-40.814,0-73.901,33.086-73.901,73.9c0,1.986,0.08,3.952,0.234,5.898h-0.234v387.997c0,19.558,15.855,35.414,35.414,35.414h40.633v-81.18c3.453,1.059,7.118,1.631,10.918,1.631h297.662c20.544,0,37.199-16.654,37.199-37.199V53.121C477.013,26.015,455.039,4.041,427.932,4.041z"/>
			<path fill="#DCE2E2" d="M455.931,67.945c0-21.992-20.75-39.972-46.96-41.336v-0.093H129.088c-20.407,0-36.95,12.668-36.95,28.294s16.543,28.294,36.95,28.294v0.485H331.89v390.972l73.882,8.673c28.693,0,50.159-56.776,50.159-84.813V69.915h-0.06C455.908,69.262,455.931,68.606,455.931,67.945z"/>
			<path fill="#EDC0A2" d="M390.578,83.59H131.234V507h259.344c20.252,0,36.669-16.417,36.669-36.669V120.259C427.247,100.007,410.83,83.59,390.578,83.59z"/>
			<path fill="#F9F9F7" d="M333.49,240.399H200.546c-7.953,0-14.4-6.447-14.4-14.4v-50.115c0-7.953,6.447-14.4,14.4-14.4H333.49c7.953,0,14.4,6.447,14.4,14.4v50.115C347.89,233.952,341.443,240.399,333.49,240.399z"/>
		</svg>`;

	/**
	 * @typedef {object} SplashPersonalizationData
	 * @property {string} [bg] - Background CSS color token.
	 * @property {string} [surface] - Surface CSS color token.
	 * @property {string} [cardBg] - Card surface CSS color token.
	 * @property {string} [subtleBg] - Subtle surface CSS color token.
	 * @property {string} [fg] - Foreground CSS color token.
	 * @property {string} [muted] - Muted text CSS color token.
	 * @property {string} [accent] - Accent CSS color token.
	 * @property {string} [border] - Subtle border CSS color token.
	 * @property {string} [borderStrong] - Strong border CSS color token.
	 * @property {string} [colorScheme] - CSS color-scheme value ('light' or 'dark').
	 * @property {string} [title] - Cached wiki title.
	 * @property {string} [subtitle] - Cached wiki subtitle.
	 * @property {'mobile' | 'desktop'} [layout] - Cached viewport layout hint.
	 * @property {boolean} [hasBiometric] - Cached flag indicating biometric unlock availability.
	 * @property {boolean} [allowLockedCapture] - Cached flag indicating whether locked scratchpad capture is enabled.
	 */

	/**
	 * Removes the TW5 synchronous removal class so splash crossfade can complete cleanly.
	 * @param {HTMLElement | null} splashEl
	 * @returns {void}
	 */
	function stripSyncRemovalClass(splashEl) {
		if (!splashEl) return;
		if (splashEl.classList && typeof splashEl.classList.remove === 'function') {
			splashEl.classList.remove('tc-remove-when-wiki-loaded');
		} else if (typeof splashEl.className === 'string') {
			splashEl.className = splashEl.className.replace(/\btc-remove-when-wiki-loaded\b/g, '').trim();
		}
	}

	/**
	 * Smoothly crossfades and removes #tiddlypwa-splash (or removes immediately when
	 * requested or when prefers-reduced-motion: reduce is active).
	 * @param {{ immediate?: boolean, force?: boolean }} [options]
	 * @returns {void}
	 */
	function dismissSplash(options = {}) {
		const { immediate = false, force = false } = options;
		const splashEl = typeof document !== 'undefined' ? document.getElementById('tiddlypwa-splash') : null;
		if (!splashEl || !splashEl.parentNode) return;
		if (!force && splashEl.getAttribute?.('data-tpwa-splash-hold') === 'true') return;

		stripSyncRemovalClass(splashEl);
		if (force) {
			splashEl.removeAttribute?.('data-tpwa-splash-hold');
		}

		const prefersReducedMotion = typeof globalThis.matchMedia === 'function' &&
			globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
		if (immediate || prefersReducedMotion) {
			if (splashEl.parentNode) {
				splashEl.parentNode.removeChild(splashEl);
			}
			return;
		}

		if (splashEl.getAttribute?.('data-tpwa-exiting') === '1') return;
		splashEl.setAttribute?.('data-tpwa-exiting', '1');
		splashEl.setAttribute?.('aria-busy', 'false');

		/** @type {(fn: () => void) => unknown} */
		const scheduleFrame = typeof globalThis.requestAnimationFrame === 'function'
			? globalThis.requestAnimationFrame
			: (fn) => setTimeout(fn, 0);

		scheduleFrame(() => {
			if (!splashEl.parentNode) return;
			let finished = false;
			const finish = () => {
				if (finished) return;
				finished = true;
				clearTimeout(fallbackTimer);
				splashEl.removeEventListener?.('transitionend', onTransitionEnd);
				if (splashEl.parentNode) {
					splashEl.parentNode.removeChild(splashEl);
				}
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

	module.exports.dismissSplash = dismissSplash;

	/**
	 * Returns a time-of-day greeting string for the splash and unlock modal.
	 * @returns {string} Greeting text.
	 */
	function getTimeGreeting() {
		const h = new Date().getHours();
		if (h < 5) return 'Working late';
		if (h < 12) return 'Good morning';
		if (h < 18) return 'Good afternoon';
		return 'Good evening';
	}

	/**
	 * Reads cached splash personalization tokens from localStorage for the current pathname.
	 * @returns {SplashPersonalizationData | null} Parsed personalization data or null.
	 */
	function getCachedSplashData() {
		try {
			const raw = localStorage.getItem(`tiddlypwa-splash:${location.pathname}`);
			return raw ? JSON.parse(raw) : null;
		} catch (_e) {
			return null;
		}
	}

	const CAPTURE_DB_PREFIX = 'tiddlypwa-capture:';
	const CAPTURE_DB_VERSION = 1;
	const CAPTURE_STORE_NAME = 'items';
	const ALLOW_LOCKED_CAPTURE_PREFIX = 'tiddlypwa-allow-locked-capture:';
	const SCRATCHPAD_STYLE_ID = 'tiddlypwa-scratchpad-styles';

	const SCRATCHPAD_STYLES_CSS = `
.tiddlypwa-scratchpad-badge {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	min-inline-size: 1.25rem;
	block-size: 1.25rem;
	padding-inline: 0.35rem;
	border-radius: 9999px;
	background: var(--tpwa-accent);
	color: #ffffff;
	font-size: 0.72rem;
	font-weight: 700;
	line-height: 1;
	font-variant-numeric: tabular-nums;
}
.tiddlypwa-scratchpad-tabs {
	display: grid;
	grid-template-columns: 1fr 1fr;
	gap: 0.35rem;
	padding: 0.25rem;
	margin-block-end: 1rem;
	border-radius: var(--suite-radius-sm, 10px);
	background: var(--tpwa-subtle-bg);
	border: 1px solid var(--tpwa-border);
}
.tiddlypwa-scratchpad-tab {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 0.4rem;
	min-block-size: 2.5rem;
	padding-block: 0.35rem;
	padding-inline: 0.65rem;
	border: 1px solid transparent;
	border-radius: calc(var(--suite-radius-sm, 8px) - 2px);
	background: transparent;
	color: var(--tpwa-muted);
	font-family: inherit;
	font-size: 0.84rem;
	font-weight: 600;
	cursor: pointer;
	transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.tiddlypwa-scratchpad-tab:hover {
	color: var(--tpwa-fg);
}
.tiddlypwa-scratchpad-tab.is-active {
	background: var(--tpwa-surface);
	color: var(--tpwa-fg);
	border-color: var(--tpwa-border);
	box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
}
.tiddlypwa-scratchpad-tab:focus-visible {
	outline: 2px solid var(--tpwa-accent);
	outline-offset: 2px;
}
.tiddlypwa-scratchpad-panel {
	display: flex;
	flex-direction: column;
	gap: 0.65rem;
}
.tiddlypwa-scratchpad-hint {
	margin: 0;
	font-size: 0.82rem;
	color: var(--tpwa-muted);
	line-height: 1.4;
}
.tiddlypwa-scratchpad-form {
	display: flex;
	flex-direction: column;
	gap: 0.55rem;
}
.tiddlypwa-scratchpad-input,
.tiddlypwa-scratchpad-textarea {
	display: block;
	inline-size: 100%;
	box-sizing: border-box;
	padding-block: 0.55rem;
	padding-inline: 0.75rem;
	border-radius: var(--suite-radius-sm, 8px);
	border: 1px solid var(--tpwa-border-control, color-mix(in oklab, var(--tpwa-fg) 46%, var(--tpwa-surface)));
	background: var(--tpwa-surface);
	color: var(--tpwa-fg);
	font-family: inherit;
	font-size: 1rem;
	line-height: 1.45;
}
.tiddlypwa-scratchpad-textarea {
	min-block-size: 6.5rem;
	resize: vertical;
}
.tiddlypwa-scratchpad-input:focus-visible,
.tiddlypwa-scratchpad-textarea:focus-visible {
	outline: 2px solid var(--tpwa-accent);
	outline-offset: 2px;
	border-color: var(--tpwa-accent);
}
.tiddlypwa-scratchpad-status {
	margin: 0;
	font-size: 0.82rem;
	line-height: 1.4;
	border-radius: var(--suite-radius-sm, 8px);
}
.tiddlypwa-scratchpad-status:not(:empty) {
	padding-block: 0.5rem;
	padding-inline: 0.7rem;
}
.tiddlypwa-scratchpad-status.is-success {
	background: var(--tpwa-success-bg, color-mix(in oklab, #10b981 14%, var(--tpwa-surface)));
	color: var(--tpwa-success-fg, color-mix(in oklab, #10b981 74%, var(--tpwa-fg)));
	border: 1px solid var(--tpwa-success-border, color-mix(in oklab, #10b981 34%, transparent));
}
.tiddlypwa-scratchpad-status.is-error {
	background: var(--tpwa-danger-bg, color-mix(in oklab, #ef4444 12%, var(--tpwa-surface)));
	color: var(--tpwa-danger-fg, color-mix(in oklab, #ef4444 78%, var(--tpwa-fg)));
	border: 1px solid var(--tpwa-danger-border, color-mix(in oklab, #ef4444 32%, transparent));
}
@media (prefers-reduced-motion: reduce) {
	.tiddlypwa-scratchpad-tab {
		transition: none;
	}
}
`;

	/**
	 * Injects scratchpad modal styles into document.head (or a fallback container) once so
	 * styling persists after #tiddlypwa-splash is removed.
	 * @param {HTMLElement | null} [fallbackContainer]
	 * @returns {void}
	 */
	function ensureScratchpadStyles(fallbackContainer) {
		try {
			if (typeof document === 'undefined') return;
			if (typeof document.getElementById === 'function' && document.getElementById(SCRATCHPAD_STYLE_ID)) return;
			const target = document.head || fallbackContainer || document.body;
			if (!target || typeof target.appendChild !== 'function') return;
			const styleEl = dm('style', {
				attributes: { id: SCRATCHPAD_STYLE_ID },
				text: SCRATCHPAD_STYLES_CSS,
			});
			target.appendChild(styleEl);
		} catch (_e) {
			// Ignore style injection failures in minimal test environments
		}
	}

	/**
	 * Computes the directory scope pathname for the current wiki URL.
	 * Matches Service Worker registration scope (`new URL('.', location.href).pathname`).
	 * @returns {string}
	 */
	function getCaptureScopePathname() {
		try {
			if (typeof location !== 'undefined') {
				if (location.href) {
					return new URL('.', location.href).pathname;
				}
				if (location.pathname) {
					const idx = location.pathname.lastIndexOf('/');
					return idx >= 0 ? location.pathname.slice(0, idx + 1) : '/';
				}
			}
		} catch (_e) {
			// Fall back to root scope
		}
		return '/';
	}

	/**
	 * Returns the scope-isolated capture staging IndexedDB name for this wiki.
	 * @returns {string}
	 */
	function getCaptureDbName() {
		return `${CAPTURE_DB_PREFIX}${getCaptureScopePathname()}`;
	}

	/**
	 * Checks whether the pre-boot locked scratchpad is enabled.
	 * Defaults to true unless explicitly disabled via localStorage
	 * (`tiddlypwa-allow-locked-capture:<pathname>`) or cached splash config.
	 * @returns {boolean}
	 */
	function isLockedCaptureAllowed() {
		try {
			if (typeof localStorage !== 'undefined' && typeof location !== 'undefined' && location.pathname) {
				const raw = localStorage.getItem(`${ALLOW_LOCKED_CAPTURE_PREFIX}${location.pathname}`);
				if (raw !== null) {
					const normalized = String(raw).trim().toLowerCase();
					if (normalized === 'no' || normalized === 'false' || normalized === '0') {
						return false;
					}
					return true;
				}
			}
		} catch (_e) {
			// Ignore localStorage access errors
		}
		const cached = getCachedSplashData();
		if (cached && cached.allowLockedCapture === false) {
			return false;
		}
		return true;
	}

	/**
	 * Returns true when the current URL was launched with `?action=quick-capture`.
	 * @returns {boolean}
	 */
	function isQuickCaptureLaunch() {
		try {
			if (typeof location !== 'undefined' && typeof location.search === 'string' && location.search) {
				const params = new URLSearchParams(location.search);
				return params.get('action') === 'quick-capture';
			}
		} catch (_e) {
			// Ignore malformed search query
		}
		return false;
	}

	/**
	 * Parses a space-separated (or `[[bracketed]]`) tag string into an array of tag names.
	 * @param {string | string[]} raw
	 * @returns {string[]}
	 */
	function parseTagInput(raw) {
		if (Array.isArray(raw)) {
			return raw.map((t) => String(t).trim()).filter(Boolean);
		}
		if (typeof raw !== 'string' || !raw.trim()) return [];
		const tags = [];
		const re = /\[\[([^\]]+)\]\]|(\S+)/g;
		let m;
		while ((m = re.exec(raw)) !== null) {
			const val = (m[1] || m[2] || '').trim();
			if (val) tags.push(val);
		}
		return tags;
	}

	/**
	 * Generates a unique capture record identifier without external dependencies.
	 * @returns {string}
	 */
	function generateCaptureId() {
		if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
			return crypto.randomUUID();
		}
		return `scratchpad-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	}

	/**
	 * Returns the shared capture_store adapter if already loaded in the environment.
	 * @returns {{ stageCaptureItem: Function, listCaptureItems?: Function, getCaptureStats?: Function } | null}
	 */
	function getCaptureStoreAdapter() {
		if (globalThis.TiddlyPWACaptureStore && typeof globalThis.TiddlyPWACaptureStore.stageCaptureItem === 'function') {
			return globalThis.TiddlyPWACaptureStore;
		}
		try {
			if (typeof require === 'function') {
				const mod = require('$:/plugins/mblackman/tiddlypwa/capture_store.js');
				if (mod && typeof mod.stageCaptureItem === 'function') {
					return mod;
				}
			}
		} catch (_e) {
			// capture_store.js not loaded yet; fall back to inline IndexedDB helper
		}
		return null;
	}

	/**
	 * Opens the scope-isolated capture IndexedDB directly without TiddlyWiki dependencies.
	 * @returns {Promise<IDBDatabase>}
	 */
	function openCaptureDbInline() {
		return new Promise((resolve, reject) => {
			if (typeof indexedDB === 'undefined') {
				reject(new Error('IndexedDB is unavailable'));
				return;
			}
			const req = indexedDB.open(getCaptureDbName(), CAPTURE_DB_VERSION);
			req.onupgradeneeded = (evt) => {
				const db = /** @type {IDBOpenDBRequest} */ (evt.target).result;
				if (!db.objectStoreNames.contains(CAPTURE_STORE_NAME)) {
					db.createObjectStore(CAPTURE_STORE_NAME, { keyPath: 'id' });
				}
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error || new Error('Failed to open capture database'));
		});
	}

	/**
	 * Resolves the object store name inside an opened capture database.
	 * Prefers `items` (and falls back to `staged` if created by an older/alternate store).
	 * @param {IDBDatabase} db
	 * @returns {string}
	 */
	function resolveCaptureStoreName(db) {
		if (db.objectStoreNames.contains(CAPTURE_STORE_NAME)) return CAPTURE_STORE_NAME;
		if (db.objectStoreNames.contains('staged')) return 'staged';
		return CAPTURE_STORE_NAME;
	}

	/**
	 * Stages a locked scratchpad note into `tiddlypwa-capture:<scopePathname>`.
	 * Delegates to `globalThis.TiddlyPWACaptureStore` / `capture_store.js` when available,
	 * otherwise writes directly to IndexedDB.
	 * @param {{ title?: string, text: string, tags?: string | string[] }} note
	 * @returns {Promise<{ id: string, source: string, title: string, text: string, tags: string[], createdAt: number, status: string }>}
	 */
	async function stageScratchpadNote(note) {
		const record = {
			id: generateCaptureId(),
			source: 'scratchpad',
			title: String(note?.title || '').trim(),
			text: String(note?.text || ''),
			tags: parseTagInput(note?.tags || []),
			createdAt: Date.now(),
			status: 'pending',
		};
		const adapter = getCaptureStoreAdapter();
		if (adapter) {
			const staged = await adapter.stageCaptureItem(record);
			return staged || record;
		}
		const db = await openCaptureDbInline();
		try {
			const storeName = resolveCaptureStoreName(db);
			await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
				const tx = db.transaction(storeName, 'readwrite');
				tx.objectStore(storeName).put(record);
				tx.oncomplete = () => resolve();
				tx.onerror = () => reject(tx.error || new Error('Failed to stage scratchpad note'));
				tx.onabort = () => reject(tx.error || new Error('Capture staging transaction aborted'));
			}));
			return record;
		} finally {
			db.close();
		}
	}

	/**
	 * Counts currently queued capture records in `tiddlypwa-capture:<scopePathname>`.
	 * @returns {Promise<number>}
	 */
	async function countPendingScratchpadNotes() {
		const adapter = getCaptureStoreAdapter();
		if (adapter) {
			if (typeof adapter.getCaptureStats === 'function') {
				const stats = await adapter.getCaptureStats();
				if (stats && typeof stats.count === 'number') return stats.count;
			}
			if (typeof adapter.listCaptureItems === 'function') {
				const items = await adapter.listCaptureItems();
				return Array.isArray(items) ? items.length : 0;
			}
		}
		if (typeof indexedDB === 'undefined') return 0;
		const db = await openCaptureDbInline();
		try {
			const storeName = resolveCaptureStoreName(db);
			return await new Promise((resolve, reject) => {
				const tx = db.transaction(storeName, 'readonly');
				const req = tx.objectStore(storeName).count();
				req.onsuccess = () => resolve(typeof req.result === 'number' ? req.result : 0);
				req.onerror = () => reject(req.error || new Error('Failed to count staged notes'));
			});
		} finally {
			db.close();
		}
	}

	module.exports.getCaptureDbName = getCaptureDbName;
	module.exports.isLockedCaptureAllowed = isLockedCaptureAllowed;
	module.exports.isQuickCaptureLaunch = isQuickCaptureLaunch;
	module.exports.stageScratchpadNote = stageScratchpadNote;
	module.exports.countPendingScratchpadNotes = countPendingScratchpadNotes;

	/**
	 * Manages the pre-boot splash screen and interactive unlock / pairing modal.
	 */
	module.exports.BootstrapModal = class {
		wrapper = dm('div', {
			class: 'tc-modal-wrapper tiddlypwa-modal-wrapper',
			style: { 'z-index': 4000 }, // below alerts, above hide-sidebar-btn and others (e.g. side panel in Notebook theme has z-index=3000)
		});
		modal = dm('div', { class: 'tc-modal tiddlypwa-modal' });
		modalBody = dm('div', { class: 'tc-modal-body tiddlypwa-modal-body' });
		bodyContent = dm('div', { class: 'tiddlypwa-modal-copy' });
		/** @type {HTMLButtonElement | null} */
		giveUpBtn = null;
		modalShown = false;
		formShown = false;
		/** @type {ReturnType<typeof setTimeout> | undefined} */
		modalTimeout = undefined;
		/** @type {ReturnType<typeof setTimeout> | undefined} */
		timeoutGiveUpBtn = undefined;
		/** @type {boolean | undefined} */
		trustDeviceVisible = undefined;

		constructor() {
			this.wrapper.appendChild(dm('div', { class: 'tc-modal-backdrop' }));
			this.modalBody.appendChild(this.bodyContent);
			this.ensureSplash();
		}

		/**
		 * Inserts the splash screen element if the wiki has not rendered yet.
		 * @returns {void}
		 */
		ensureSplash() {
			if (!document.body || document.getElementById('tiddlypwa-splash')) return;
			if (document.querySelector('.tc-page-container-wrapper')) return;
			try {
				const html = $tw.wiki.renderTiddler('text/plain', '$:/core/templates/raw-static-tiddler', {
					variables: { currentTiddler: '$:/plugins/mblackman/tiddlypwa/splash' },
				});
				if (html && html.trim()) {
					const tmp = document.createElement('div');
					tmp.innerHTML = html.trim();
					const splashEl = tmp.firstElementChild;
					if (splashEl) {
						document.body.insertBefore(splashEl, document.body.firstChild);
						this.applySplashPersonalization(/** @type {HTMLElement} */ (splashEl));
					}
				}
			} catch (_e) {
				// Ignore if splash tiddler is unavailable
			}
		}

		/**
		 * Applies cached theme tokens, greeting, and wiki title/subtitle to a target container.
		 * @param {HTMLElement | null} targetEl - Splash or modal wrapper element.
		 * @returns {void}
		 */
		applySplashPersonalization(targetEl) {
			if (!targetEl) return;
			const gEl = targetEl.querySelector('#tiddlypwa-splash-greeting');
			if (gEl) gEl.textContent = getTimeGreeting();
			const data = getCachedSplashData();
			if (!data) return;
			if (data.bg) targetEl.style.setProperty('--tpwa-bg', data.bg);
			if (data.surface) targetEl.style.setProperty('--tpwa-surface', data.surface);
			if (data.cardBg) targetEl.style.setProperty('--tpwa-card-bg', data.cardBg);
			else if (data.surface) {
				targetEl.style.setProperty('--tpwa-card-bg', 'color-mix(in oklab, var(--tpwa-surface) 95%, var(--tpwa-fg) 5%)');
			}
			if (data.subtleBg) targetEl.style.setProperty('--tpwa-subtle-bg', data.subtleBg);
			else if (data.surface) {
				targetEl.style.setProperty(
					'--tpwa-subtle-bg',
					'color-mix(in oklab, var(--tpwa-surface) 91%, var(--tpwa-fg) 9%)',
				);
			}
			if (data.fg) targetEl.style.setProperty('--tpwa-fg', data.fg);
			if (data.muted) {
				targetEl.style.setProperty('--tpwa-muted-raw', data.muted);
				targetEl.style.setProperty('--tpwa-muted', data.muted);
			}
			if (data.accent) targetEl.style.setProperty('--tpwa-accent', data.accent);
			if (data.border) targetEl.style.setProperty('--tpwa-border', data.border);
			else if (data.fg) {
				targetEl.style.setProperty('--tpwa-border', 'color-mix(in oklab, var(--tpwa-fg) 13%, transparent)');
			}
			if (data.borderStrong) targetEl.style.setProperty('--tpwa-border-strong', data.borderStrong);
			else if (data.fg) {
				targetEl.style.setProperty('--tpwa-border-strong', 'color-mix(in oklab, var(--tpwa-fg) 22%, transparent)');
			}
			if (data.colorScheme) targetEl.style.setProperty('color-scheme', data.colorScheme);
			if (data.layout) targetEl.setAttribute?.('data-tpwa-layout', data.layout);
			if (data.hasBiometric) targetEl.setAttribute?.('data-tpwa-has-biometric', 'true');
			if (data.title) {
				const tEl = targetEl.querySelector('#tiddlypwa-splash-title');
				if (tEl) tEl.textContent = data.title;
			}
			if (data.subtitle) {
				const sEl = targetEl.querySelector('#tiddlypwa-splash-subtitle');
				if (sEl) sEl.textContent = data.subtitle;
			}
		}

		/**
		 * Eagerly spawns and compiles a pre-warmed ArgonWorker when the password modal mounts.
		 * Safe no-op if Worker or argon2ian.js is unavailable.
		 * @returns {void}
		 */
		prewarmArgonWorker() {
			try {
				if (typeof require !== 'function') return;
				const mod = require('$:/plugins/mblackman/tiddlypwa/argon2ian.js');
				if (mod?.ArgonWorker && typeof mod.ArgonWorker.prewarm === 'function') {
					mod.ArgonWorker.prewarm();
				}
			} catch (_e) {
				// Ignore pre-warm errors; unlock flow will instantiate a fresh worker on submit
			}
		}

		/**
		 * Terminates any unused pre-warmed ArgonWorker to free WASM memory on modal close/cancel.
		 * @returns {void}
		 */
		disposePrewarmedArgonWorker() {
			try {
				if (typeof require !== 'function') return;
				const mod = require('$:/plugins/mblackman/tiddlypwa/argon2ian.js');
				if (mod?.ArgonWorker && typeof mod.ArgonWorker.disposePrewarmed === 'function') {
					mod.ArgonWorker.disposePrewarmed();
				}
			} catch (_e) {
				// Ignore disposal errors
			}
		}

		/**
		 * Removes the splash screen element from the document, using a smooth crossfade unless immediate.
		 * @param {boolean} [immediate=false] - When true, removes synchronously without crossfade.
		 * @returns {void}
		 */
		removeSplash(immediate = false) {
			dismissSplash({ immediate: Boolean(immediate), force: true });
		}

		/**
		 * Displays the interactive bootstrap modal and removes the splash screen.
		 * @returns {void}
		 */
		showModal() {
			if (this.modalShown) return;
			this.modalShown = true;
			clearTimeout(this.modalTimeout);
			this.removeSplash(true);

			const cached = getCachedSplashData();
			this.applySplashPersonalization(this.wrapper);
			const wikiTitle = cached?.title && cached.title !== 'TiddlyPWA' ? cached.title : 'TiddlyPWA';

			const header = dm('div', { class: 'tc-modal-header tiddlypwa-modal-header' });
			const emblem = dm('div', { class: 'tiddlypwa-modal-emblem', innerHTML: NOTEBOOK_ICON_SVG });
			const greeting = dm('div', { class: 'tiddlypwa-modal-greeting', text: getTimeGreeting() });
			const heading = dm('h3', { text: `Welcome to ${wikiTitle}` });
			header.appendChild(emblem);
			header.appendChild(greeting);
			header.appendChild(heading);

			this.modal.appendChild(header);
			this.modal.appendChild(this.modalBody);
			this.wrapper.appendChild(this.modal);
			$tw.utils.addClass(document.body, 'tc-modal-prevent-scroll');
			document.body.appendChild(this.wrapper);

			if (this.giveUpBtn && !this.giveUpBtn.parentNode) {
				this.modalBody.appendChild(this.giveUpBtn);
			}
		}

		/**
		 * Schedules the modal to be displayed after a delay.
		 * @param {number} when - Delay in milliseconds.
		 * @returns {void}
		 */
		showModalDelayed(when) {
			this.modalTimeout = setTimeout(() => this.showModal(), when);
		}

		/**
		 * Closes the bootstrap modal and cleans up timers, pre-warmed workers, and splash elements.
		 * @returns {void}
		 */
		close() {
			clearTimeout(this.modalTimeout);
			if (this.pairingCountdownTimer) {
				clearInterval(this.pairingCountdownTimer);
				this.pairingCountdownTimer = null;
			}
			if (this._copyStatusTimer) {
				if (this._copyStatusTimer) clearTimeout(this._copyStatusTimer);
				this._copyStatusTimer = null;
			}
			if (this._pendingFormResolve) {
				const resolveForm = this._pendingFormResolve;
				this._pendingFormResolve = null;
				resolveForm('');
			}
			this.scratchpadMode = false;
			this.pendingQuickCapture = false;
			this.abortGiveUpButton();
			this.clearBiometricPrompt();
			this.disposePrewarmedArgonWorker();
			if (this.wrapper.parentNode) {
				this.wrapper.parentNode.removeChild(this.wrapper);
			}
			$tw.utils.removeClass(document.body, 'tc-modal-prevent-scroll');
			if (document.querySelector('.tc-page-container-wrapper')) {
				this.removeSplash(false);
			} else {
				// Let boot-gate crossfade after mainRender, with a fallback timer so it never lingers.
				setTimeout(() => this.removeSplash(false), 300);
			}
		}

		/**
		 * Sets the modal copy HTML content.
		 * @param {string} html - Trusted HTML string for modal body copy.
		 * @returns {void}
		 */
		setBody(html) {
			this.bodyContent.innerHTML = html;
		}

		/**
		 * Updates the splash and/or modal progress bar and status text.
		 * @param {number | null} percent - Completion percentage (0-100) or null for indeterminate.
		 * @param {string} [statusText] - Optional status label.
		 * @returns {void}
		 */
		setProgress(percent, statusText) {
			const clamped = typeof percent === 'number' ? Math.max(0, Math.min(100, Math.round(percent))) : null;
			const splashStatus = document.getElementById('tiddlypwa-splash-status');
			const splashPct = document.getElementById('tiddlypwa-splash-pct');
			const splashBar = document.getElementById('tiddlypwa-splash-bar');
			const splashProgress = document.getElementById('tiddlypwa-splash-progressbar');

			if (splashStatus && statusText) {
				splashStatus.textContent = statusText;
			}
			if (splashPct) {
				splashPct.textContent = clamped !== null ? `${clamped}%` : '';
			}
			if (splashBar) {
				if (clamped !== null) {
					splashBar.classList.remove('is-indeterminate');
					splashBar.style.inlineSize = `${clamped}%`;
					splashBar.style.width = `${clamped}%`;
					if (splashProgress) splashProgress.setAttribute('aria-valuenow', String(clamped));
				} else {
					splashBar.classList.add('is-indeterminate');
					splashBar.style.inlineSize = '';
					splashBar.style.width = '';
					if (splashProgress) splashProgress.removeAttribute('aria-valuenow');
				}
			}

			if (this.modalShown) {
				const pctHtml = clamped !== null ? `<span class="tiddlypwa-modal-progress-pct">${clamped}%</span>` : '';
				const barClass = clamped !== null ? 'tiddlypwa-splash-bar' : 'tiddlypwa-splash-bar is-indeterminate';
				const barStyle = clamped !== null ? `style="inline-size: ${clamped}%; width: ${clamped}%;"` : '';
				const label = statusText || 'Loading…';
				this.feedback.innerHTML = `
					<div class="tiddlypwa-modal-progress" role="status" aria-live="polite">
						<div class="tiddlypwa-modal-progress-row">
							<span class="tiddlypwa-splash-status-lead">
								<span class="tiddlypwa-splash-pulse" aria-hidden="true"></span>
								<span>${$tw.utils.htmlEncode(label)}</span>
							</span>
							${pctHtml}
						</div>
						<div class="tiddlypwa-splash-track">
							<div class="${barClass}" ${barStyle}></div>
						</div>
					</div>
				`;
			}
		}

		/**
		 * Schedules a "Give up waiting" button to appear after the specified delay.
		 * @param {number} when - Delay in milliseconds.
		 * @param {(evt: Event) => void} handlerFunction - Click handler for the button.
		 * @returns {void}
		 */
		showGiveUpButtonDelayed(when, handlerFunction) {
			this.timeoutGiveUpBtn = setTimeout(() => {
				this.giveUpBtn = dm('button', {
					class: 'tiddlypwa-btn-secondary',
					text: 'Give up waiting',
					attributes: { type: 'button' },
					eventListeners: [{ name: 'click', handlerFunction }],
				});
				const splashActions = document.getElementById('tiddlypwa-splash-actions');
				if (!this.modalShown && splashActions) {
					splashActions.appendChild(this.giveUpBtn);
				} else {
					this.modalBody.appendChild(this.giveUpBtn);
				}
			}, when);
		}

		/**
		 * Cancels any pending give-up button timer and removes the button if mounted.
		 * @returns {void}
		 */
		abortGiveUpButton() {
			clearTimeout(this.timeoutGiveUpBtn);
			if (this.giveUpBtn && this.giveUpBtn.parentNode) {
				this.giveUpBtn.parentNode.removeChild(this.giveUpBtn);
			}
			this.giveUpBtn = null;
		}

		form = dm('form', { class: 'tiddlypwa-form' });
		passLbl = dm('label', { attributes: { for: 'tiddlypwa-password' }, text: 'Password' });
		passInput = dm('input', {
			attributes: {
				id: 'tiddlypwa-password',
				type: 'password',
				name: 'password',
				autocomplete: 'current-password',
				spellcheck: 'false',
				enterkeyhint: 'done',
			},
		});
		/** @type {HTMLLabelElement | null} */
		confirmLbl = null;
		/** @type {HTMLInputElement | null} */
		confirmInput = null;
		/** @type {HTMLInputElement | null} */
		tokenInput = null;
		/** @type {HTMLInputElement | null} */
		saltInput = null;
		/** @type {((value: string) => string | null | undefined) | null} */
		saltValidator = null;
		isFresh = false;
		recoveryEnabled = false;
		recoveryMode = false;
		/** @type {HTMLLabelElement | null} */
		recoveryLbl = null;
		/** @type {HTMLInputElement | null} */
		recoveryInput = null;
		/** @type {HTMLButtonElement | null} */
		recoveryToggleBtn = null;
		trustDeviceDefault = true;
		/** @type {HTMLInputElement | null} */
		trustDeviceInput = null;
		/** @type {HTMLLabelElement | null} */
		trustDeviceLbl = null;
		iosInstallNoticeShown = false;
		/** @type {(() => void) | null} */
		pairExistingCallback = null;
		/** @type {HTMLButtonElement | null} */
		pairExistingBtn = null;
		submit = dm('button', { class: 'tiddlypwa-btn-primary', attributes: { type: 'submit' }, text: 'Log in' });
		feedback = dm('div', {});

		/**
		 * Wraps a password input element with a Show/Hide toggle button.
		 * @param {HTMLInputElement} inputEl - Password input element.
		 * @returns {HTMLDivElement} Wrapper element containing the input and toggle button.
		 */
		makePasswordField(inputEl) {
			inputEl.required = true;
			const wrap = dm('div', { class: 'tiddlypwa-password-wrap' });
			const toggleBtn = dm('button', {
				class: 'tiddlypwa-password-toggle',
				attributes: {
					type: 'button',
					'aria-pressed': 'false',
					'aria-label': 'Show password',
				},
				text: 'Show',
			});
			toggleBtn.addEventListener('click', () => {
				const reveal = inputEl.type === 'password';
				inputEl.type = reveal ? 'text' : 'password';
				toggleBtn.setAttribute('aria-pressed', reveal ? 'true' : 'false');
				toggleBtn.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
				toggleBtn.textContent = reveal ? 'Hide' : 'Show';
			});
			wrap.appendChild(inputEl);
			wrap.appendChild(toggleBtn);
			return wrap;
		}

		/** @type {HTMLDivElement | null} */
		biometricBox = null;
		scratchpadMode = false;
		scratchpadMounted = false;
		pendingQuickCapture = false;
		scratchpadQueueCount = 0;
		/** @type {HTMLDivElement | null} */
		scratchpadTabs = null;
		/** @type {HTMLButtonElement | null} */
		scratchpadUnlockTabBtn = null;
		/** @type {HTMLButtonElement | null} */
		scratchpadCaptureTabBtn = null;
		/** @type {HTMLSpanElement | null} */
		scratchpadBadge = null;
		/** @type {HTMLSpanElement | null} */
		splashQuickNoteBadge = null;
		/** @type {HTMLDivElement | null} */
		scratchpadPanel = null;
		/** @type {HTMLFormElement | null} */
		scratchpadForm = null;
		/** @type {HTMLInputElement | null} */
		scratchpadTitleInput = null;
		/** @type {HTMLTextAreaElement | null} */
		scratchpadTextInput = null;
		/** @type {HTMLInputElement | null} */
		scratchpadTagsInput = null;
		/** @type {HTMLButtonElement | null} */
		scratchpadSaveBtn = null;
		/** @type {HTMLDivElement | null} */
		scratchpadStatus = null;
		/** @type {HTMLButtonElement | null} */
		scratchpadBackBtn = null;

		/**
		 * Returns true when the modal is currently showing the locked Quick Note scratchpad.
		 * @returns {boolean}
		 */
		isScratchpadMode() {
			return Boolean(this.scratchpadMode);
		}

		/**
		 * Updates the queued-note count badge on both the modal tab and splash shortcut button.
		 * @param {number} count
		 * @returns {void}
		 */
		updateScratchpadBadge(count) {
			const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
			this.scratchpadQueueCount = safeCount;
			const targets = [this.scratchpadBadge, this.splashQuickNoteBadge];
			for (const badge of targets) {
				if (!badge) continue;
				badge.textContent = safeCount > 0 ? String(safeCount) : '';
				badge.style.display = safeCount > 0 ? '' : 'none';
				badge.setAttribute('aria-label', `${safeCount} queued notes`);
			}
		}

		/**
		 * Asynchronously refreshes the queued-note badge from IndexedDB.
		 * @returns {void}
		 */
		refreshScratchpadQueueCount() {
			countPendingScratchpadNotes()
				.then((count) => this.updateScratchpadBadge(count))
				.catch(() => {
					// Ignore IDB read failures in restricted or mock environments
				});
		}

		/**
		 * Lazily mounts the locked Quick Note scratchpad tabs and panel inside the modal body.
		 * @returns {void}
		 */
		ensureScratchpadMounted() {
			if (this.scratchpadMounted || this.isFresh || !isLockedCaptureAllowed()) return;
			this.scratchpadMounted = true;
			ensureScratchpadStyles(this.wrapper);

			this.scratchpadTabs = dm('div', {
				class: 'tiddlypwa-scratchpad-tabs',
				attributes: {
					role: 'tablist',
					'aria-label': 'Unlock or Quick Note',
					'data-testid': 'scratchpad-mode-tabs',
				},
			});

			this.scratchpadUnlockTabBtn = dm('button', {
				class: 'tiddlypwa-scratchpad-tab is-active',
				attributes: {
					type: 'button',
					role: 'tab',
					'aria-selected': 'true',
					'aria-pressed': 'true',
					'data-testid': 'scratchpad-mode-unlock',
				},
				text: 'Unlock',
				eventListeners: [{
					name: 'click',
					handlerFunction: () => this.setScratchpadMode(false),
				}],
			});

			this.scratchpadCaptureTabBtn = dm('button', {
				class: 'tiddlypwa-scratchpad-tab',
				attributes: {
					type: 'button',
					role: 'tab',
					'aria-selected': 'false',
					'aria-pressed': 'false',
					'data-testid': 'scratchpad-mode-capture',
				},
				eventListeners: [{
					name: 'click',
					handlerFunction: () => this.setScratchpadMode(true),
				}],
			});
			const captureLabel = dm('span', { text: 'Quick Note' });
			this.scratchpadBadge = dm('span', {
				class: 'tiddlypwa-scratchpad-badge',
				style: { display: 'none' },
				attributes: {
					'data-testid': 'scratchpad-queue-badge',
					'aria-label': '0 queued notes',
				},
			});
			this.scratchpadCaptureTabBtn.appendChild(captureLabel);
			this.scratchpadCaptureTabBtn.appendChild(this.scratchpadBadge);

			this.scratchpadTabs.appendChild(this.scratchpadUnlockTabBtn);
			this.scratchpadTabs.appendChild(this.scratchpadCaptureTabBtn);

			this.scratchpadPanel = dm('div', {
				class: 'tiddlypwa-scratchpad-panel',
				style: { display: 'none' },
				attributes: {
					'data-testid': 'locked-scratchpad',
				},
			});

			const hint = dm('p', {
				class: 'tiddlypwa-scratchpad-hint',
				text: 'Capture a note immediately while locked. Queued notes import automatically after unlock.',
			});

			this.scratchpadForm = dm('form', {
				class: 'tiddlypwa-scratchpad-form',
				attributes: { 'data-testid': 'scratchpad-form' },
			});

			this.scratchpadTitleInput = dm('input', {
				class: 'tiddlypwa-scratchpad-input',
				attributes: {
					id: 'tiddlypwa-scratchpad-title',
					type: 'text',
					name: 'scratchpad-title',
					placeholder: 'Title (optional)',
					autocomplete: 'off',
					enterkeyhint: 'next',
					'data-testid': 'scratchpad-title-input',
				},
			});

			this.scratchpadTextInput = dm('textarea', {
				class: 'tiddlypwa-scratchpad-textarea',
				attributes: {
					id: 'tiddlypwa-scratchpad-text',
					name: 'scratchpad-text',
					rows: '4',
					placeholder: 'Jot a quick note...',
					'aria-label': 'Quick note text',
					'data-testid': 'scratchpad-text-input',
				},
				eventListeners: [{
					name: 'keydown',
					handlerFunction: (evt) => {
						if ((evt.metaKey || evt.ctrlKey) && evt.key === 'Enter') {
							evt.preventDefault?.();
							this.submitScratchpadNote();
						}
					},
				}],
			});
			this.scratchpadTextInput.required = true;

			this.scratchpadTagsInput = dm('input', {
				class: 'tiddlypwa-scratchpad-input',
				attributes: {
					id: 'tiddlypwa-scratchpad-tags',
					type: 'text',
					name: 'scratchpad-tags',
					placeholder: 'Tags (optional, space-separated)',
					autocomplete: 'off',
					enterkeyhint: 'done',
					'data-testid': 'scratchpad-tags-input',
				},
			});

			this.scratchpadSaveBtn = dm('button', {
				class: 'tiddlypwa-btn-primary',
				attributes: {
					type: 'submit',
					'data-testid': 'scratchpad-save-btn',
				},
				text: 'Save Quick Note',
			});

			this.scratchpadStatus = dm('div', {
				class: 'tiddlypwa-scratchpad-status',
				attributes: {
					role: 'status',
					'aria-live': 'polite',
					'data-testid': 'scratchpad-status',
				},
			});

			this.scratchpadBackBtn = dm('button', {
				class: 'tiddlypwa-btn-secondary',
				attributes: {
					type: 'button',
					'data-testid': 'scratchpad-back-to-unlock',
				},
				text: 'Unlock Wiki',
				eventListeners: [{
					name: 'click',
					handlerFunction: () => this.setScratchpadMode(false),
				}],
			});

			this.scratchpadForm.onsubmit = (/** @type {SubmitEvent} */ evt) => {
				evt.preventDefault?.();
				this.submitScratchpadNote();
			};

			this.scratchpadForm.appendChild(this.scratchpadTitleInput);
			this.scratchpadForm.appendChild(this.scratchpadTextInput);
			this.scratchpadForm.appendChild(this.scratchpadTagsInput);
			this.scratchpadForm.appendChild(this.scratchpadSaveBtn);

			this.scratchpadPanel.appendChild(hint);
			this.scratchpadPanel.appendChild(this.scratchpadForm);
			this.scratchpadPanel.appendChild(this.scratchpadStatus);
			this.scratchpadPanel.appendChild(this.scratchpadBackBtn);

			if (typeof this.modalBody.insertBefore === 'function' && this.modalBody.firstChild) {
				this.modalBody.insertBefore(this.scratchpadTabs, this.modalBody.firstChild);
			} else {
				this.modalBody.appendChild(this.scratchpadTabs);
			}
			this.modalBody.appendChild(this.scratchpadPanel);
			this.updateScratchpadBadge(this.scratchpadQueueCount);
		}

		/**
		 * Validates and stages the current scratchpad note into IndexedDB.
		 * @returns {Promise<boolean>} True if the note was staged successfully.
		 */
		async submitScratchpadNote() {
			if (!this.scratchpadTextInput || !this.scratchpadSaveBtn) return false;
			const text = String(this.scratchpadTextInput.value || '').trim();
			const title = String(this.scratchpadTitleInput?.value || '').trim();
			const tags = String(this.scratchpadTagsInput?.value || '').trim();
			if (!text) {
				if (this.scratchpadStatus) {
					this.scratchpadStatus.className = 'tiddlypwa-scratchpad-status is-error';
					this.scratchpadStatus.textContent = 'Enter a note before saving.';
				}
				this.scratchpadTextInput.focus?.();
				return false;
			}
			this.scratchpadSaveBtn.disabled = true;
			try {
				await stageScratchpadNote({ title, text, tags });
				if (this.scratchpadTitleInput) this.scratchpadTitleInput.value = '';
				this.scratchpadTextInput.value = '';
				if (this.scratchpadTagsInput) this.scratchpadTagsInput.value = '';
				this.updateScratchpadBadge(this.scratchpadQueueCount + 1);
				this.refreshScratchpadQueueCount();
				if (this.scratchpadStatus) {
					this.scratchpadStatus.className = 'tiddlypwa-scratchpad-status is-success';
					this.scratchpadStatus.textContent = 'Saved to encrypted queue - will import on unlock';
				}
				this.scratchpadTextInput.focus?.();
				return true;
			} catch (err) {
				if (this.scratchpadStatus) {
					this.scratchpadStatus.className = 'tiddlypwa-scratchpad-status is-error';
					const errMsg = err instanceof Error && err.message ? err.message : 'storage unavailable';
					this.scratchpadStatus.textContent = `Could not save note: ${errMsg}`;
				}
				return false;
			} finally {
				this.scratchpadSaveBtn.disabled = false;
			}
		}

		/**
		 * Toggles the modal between the Unlock form and the locked Quick Note scratchpad.
		 * @param {boolean} enabled - True to show scratchpad, false to show unlock form.
		 * @returns {void}
		 */
		setScratchpadMode(enabled) {
			if (enabled && (this.isFresh || !isLockedCaptureAllowed())) return;
			if (enabled) this.ensureScratchpadMounted();
			if (!this.scratchpadMounted) return;
			this.scratchpadMode = Boolean(enabled);
			if (this.scratchpadMode) {
				this.bodyContent.style.display = 'none';
				this.form.style.display = 'none';
				if (this.scratchpadPanel) this.scratchpadPanel.style.display = '';
				if (this.scratchpadUnlockTabBtn) {
					this.scratchpadUnlockTabBtn.className = 'tiddlypwa-scratchpad-tab';
					this.scratchpadUnlockTabBtn.setAttribute('aria-selected', 'false');
					this.scratchpadUnlockTabBtn.setAttribute('aria-pressed', 'false');
				}
				if (this.scratchpadCaptureTabBtn) {
					this.scratchpadCaptureTabBtn.className = 'tiddlypwa-scratchpad-tab is-active';
					this.scratchpadCaptureTabBtn.setAttribute('aria-selected', 'true');
					this.scratchpadCaptureTabBtn.setAttribute('aria-pressed', 'true');
				}
				this.scratchpadTextInput?.focus?.();
			} else {
				this.bodyContent.style.display = '';
				this.form.style.display = '';
				if (this.scratchpadPanel) this.scratchpadPanel.style.display = 'none';
				if (this.scratchpadUnlockTabBtn) {
					this.scratchpadUnlockTabBtn.className = 'tiddlypwa-scratchpad-tab is-active';
					this.scratchpadUnlockTabBtn.setAttribute('aria-selected', 'true');
					this.scratchpadUnlockTabBtn.setAttribute('aria-pressed', 'true');
				}
				if (this.scratchpadCaptureTabBtn) {
					this.scratchpadCaptureTabBtn.className = 'tiddlypwa-scratchpad-tab';
					this.scratchpadCaptureTabBtn.setAttribute('aria-selected', 'false');
					this.scratchpadCaptureTabBtn.setAttribute('aria-pressed', 'false');
				}
				if (this.recoveryMode && this.recoveryInput) {
					this.recoveryInput.focus?.();
				} else {
					this.passInput?.focus?.();
				}
			}
		}

		/**
		 * Opens the modal directly into the locked Quick Note scratchpad if allowed.
		 * @returns {boolean} True when the scratchpad was opened.
		 */
		showScratchpad() {
			if (this.isFresh || !isLockedCaptureAllowed()) return false;
			this.pendingQuickCapture = true;
			if (!this.formShown) {
				this.showForm(false);
			}
			this.setScratchpadMode(true);
			return true;
		}

		/**
		 * Displays the biometric unlock prompt with a master password fallback button.
		 * Renders inline inside #tiddlypwa-splash-actions when the splash screen is active
		 * (avoiding a jarring splash-to-modal swap), falling back to the modal body otherwise.
		 * @param {(evt: Event) => void} onBiometricClick - Handler for the biometric unlock button.
		 * @param {() => void} [onPasswordFallbackClick] - Optional handler for switching to password unlock.
		 * @returns {void}
		 */
		showBiometricPrompt(onBiometricClick, onPasswordFallbackClick) {
			if (this.biometricBox) return;

			const openScratchpadFromBiometric = () => {
				this.pendingQuickCapture = true;
				this.clearBiometricPrompt();
				if (onPasswordFallbackClick) {
					onPasswordFallbackClick();
				} else {
					this.showForm(false);
				}
				this.setScratchpadMode(true);
			};

			if (!this.isFresh && isLockedCaptureAllowed() && isQuickCaptureLaunch()) {
				openScratchpadFromBiometric();
				return;
			}

			const makeQuickNoteBtn = () => {
				const btn = dm('button', {
					class: 'tiddlypwa-btn-secondary tiddlypwa-splash-quicknote',
					attributes: {
						type: 'button',
						'data-testid': 'splash-quick-note',
					},
					eventListeners: [{
						name: 'click',
						handlerFunction: openScratchpadFromBiometric,
					}],
				});
				btn.appendChild(dm('span', { text: 'Quick Note' }));
				this.splashQuickNoteBadge = dm('span', {
					class: 'tiddlypwa-scratchpad-badge',
					style: { display: 'none' },
					attributes: {
						'data-testid': 'splash-quick-note-badge',
						'aria-label': '0 queued notes',
					},
				});
				btn.appendChild(this.splashQuickNoteBadge);
				this.refreshScratchpadQueueCount();
				return btn;
			};

			const splashEl = !this.modalShown ? document.getElementById('tiddlypwa-splash') : null;
			const splashActions = splashEl ? document.getElementById('tiddlypwa-splash-actions') : null;
			if (splashEl && splashActions) {
				stripSyncRemovalClass(splashEl);
				splashEl.setAttribute?.('data-tpwa-splash-hold', 'true');
				const splashStatus = document.getElementById('tiddlypwa-splash-status');
				if (splashStatus) {
					splashStatus.textContent = 'Ready to unlock with biometrics';
				}
				this.biometricBox = dm('div', { class: 'tiddlypwa-splash-biometric' });
				const hint = dm('p', {
					class: 'tiddlypwa-splash-biometric-hint',
					text: 'Touch ID, Face ID, or Windows Hello',
				});
				const bioBtn = dm('button', {
					class: 'tiddlypwa-btn-primary',
					attributes: {
						type: 'button',
						'data-testid': 'splash-biometric-unlock',
					},
					text: 'Unlock with Biometrics',
					eventListeners: [{
						name: 'click',
						handlerFunction: (evt) => {
							bioBtn.disabled = true;
							onBiometricClick(evt);
						},
					}],
				});
				const passBtn = dm('button', {
					class: 'tiddlypwa-btn-secondary',
					attributes: {
						type: 'button',
						'data-testid': 'splash-password-fallback',
					},
					text: 'Enter Master Password instead',
					eventListeners: [{
						name: 'click',
						handlerFunction: () => {
							this.clearBiometricPrompt();
							if (onPasswordFallbackClick) onPasswordFallbackClick();
						},
					}],
				});
				this.biometricBox.appendChild(hint);
				this.biometricBox.appendChild(bioBtn);
				this.biometricBox.appendChild(passBtn);
				if (!this.isFresh && isLockedCaptureAllowed()) {
					this.biometricBox.appendChild(makeQuickNoteBtn());
				}
				splashActions.appendChild(this.biometricBox);
				return;
			}

			this.showModal();
			this.biometricBox = dm('div', { class: 'tiddlypwa-biometric-box' });
			this.biometricBox.innerHTML = `
				<div class="tiddlypwa-biometric-icon" aria-hidden="true">
					<svg viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
				</div>
				<p style="margin: 0.35rem 0 0.2rem;"><strong>Unlock your wiki with biometrics</strong></p>
				<p style="margin: 0 0 0.85rem; font-size: 0.84rem; opacity: 0.8;">Touch ID, Face ID, or Windows Hello</p>
			`;
			const bioBtn = dm('button', {
				class: 'tiddlypwa-btn-primary',
				style: { 'margin-top': '0' },
				attributes: { type: 'button' },
				text: 'Unlock with Biometrics',
				eventListeners: [{ name: 'click', handlerFunction: onBiometricClick }],
			});
			const passBtn = dm('button', {
				class: 'tiddlypwa-btn-secondary',
				attributes: { type: 'button' },
				text: 'Enter Master Password instead',
				eventListeners: [{
					name: 'click',
					handlerFunction: () => {
						this.clearBiometricPrompt();
						if (onPasswordFallbackClick) onPasswordFallbackClick();
					},
				}],
			});
			this.biometricBox.appendChild(bioBtn);
			this.biometricBox.appendChild(passBtn);
			if (!this.isFresh && isLockedCaptureAllowed()) {
				this.biometricBox.appendChild(makeQuickNoteBtn());
			}
			this.modalBody.insertBefore(this.biometricBox, this.bodyContent.nextSibling);
		}

		/**
		 * Removes the biometric prompt container from the splash or modal if present.
		 * @returns {void}
		 */
		clearBiometricPrompt() {
			if (this.biometricBox && this.biometricBox.parentNode) {
				this.biometricBox.parentNode.removeChild(this.biometricBox);
			}
			this.biometricBox = null;
			const splashEl = typeof document !== 'undefined' ? document.getElementById('tiddlypwa-splash') : null;
			splashEl?.removeAttribute?.('data-tpwa-splash-hold');
		}

		/**
		 * Prepends a pairing status notice banner to the modal body.
		 * @param {string} message - Trusted HTML message for the notice.
		 * @returns {void}
		 */
		setPairedNotice(message) {
			const notice = dm('div', {
				class: 'tiddlypwa-paired-notice',
				innerHTML: message,
			});
			this.modalBody.insertBefore(notice, this.modalBody.firstChild);
		}

		/**
		 * Prepends an iOS Safari Home-Screen onboarding notice to the modal body (at most once).
		 * @param {string} message - Trusted HTML message for the notice.
		 * @returns {void}
		 */
		setIosInstallNotice(message) {
			if (this.iosInstallNoticeShown || !message) return;
			this.iosInstallNoticeShown = true;
			const notice = dm('div', {
				class: 'tiddlypwa-paired-notice',
				attributes: { 'data-testid': 'ios-install-notice' },
				innerHTML: message,
			});
			this.modalBody.insertBefore(notice, this.modalBody.firstChild);
		}

		/**
		 * Sets whether the "Trust this device (Instant Open)" checkbox defaults to checked.
		 * @param {boolean} checked - Default checked state.
		 * @returns {void}
		 */
		setTrustDeviceDefault(checked) {
			this.trustDeviceDefault = Boolean(checked);
			if (this.trustDeviceInput) {
				this.trustDeviceInput.checked = this.trustDeviceDefault;
			}
		}

		/**
		 * Shows or hides the "Trust this device (Instant Open)" checkbox row.
		 * @param {boolean} visible - True to show, false to hide.
		 * @returns {void}
		 */
		setTrustDeviceVisible(visible) {
			this.trustDeviceVisible = Boolean(visible);
			if (this.trustDeviceLbl) {
				this.trustDeviceLbl.style.display = this.trustDeviceVisible ? 'flex' : 'none';
			}
		}

		/**
		 * Returns true if the user left "Trust this device (Instant Open)" checked.
		 * @returns {boolean}
		 */
		isTrustDeviceChecked() {
			if (this.trustDeviceInput) {
				return Boolean(this.trustDeviceInput.checked);
			}
			return Boolean(this.trustDeviceDefault);
		}

		/**
		 * Enables the "Pair with an existing device" button on fresh/unpaired devices (Flow B).
		 * @param {() => void} onClick - Callback triggered when user clicks to start Flow B pairing.
		 * @returns {void}
		 */
		enablePairWithExistingDevice(onClick) {
			this.pairExistingCallback = onClick;
		}

		/**
		 * Renders a dedicated pairing view inside the unlock modal (landing, waiting_code,
		 * waiting_sas, post_auth_approve, or expired), hiding inactive form controls and
		 * managing focus cleanly.
		 * @param {Record<string, any>} opts
		 * @returns {void}
		 */
		showPairingPanel(opts) {
			this.clearBiometricPrompt();
			this.showModal();
			if (this.pairingCountdownTimer) {
				clearInterval(this.pairingCountdownTimer);
				this.pairingCountdownTimer = null;
			}
			if (this.pairingPanel && this.pairingPanel.parentNode) {
				this.pairingPanel.parentNode.removeChild(this.pairingPanel);
			}
			this.bodyContent.hidden = true;
			this.form.hidden = true;

			const panel = dm('div', {
				class: 'tiddlypwa-pair-modal-panel',
				attributes: { 'data-testid': `pair-modal-${opts.view || 'panel'}` },
			});
			this.pairingPanel = panel;

			const iconSvg = opts.view === 'waiting_sas'
				? '<svg width="24" height="24" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg>'
				: opts.view === 'expired'
				? '<svg width="24" height="24" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>'
				: '<svg width="24" height="24" viewBox="0 0 24 24"><rect x="2" y="4" width="14" height="10" rx="2"/><path d="M6 18h6"/><rect x="14" y="10" width="8" height="11" rx="2"/></svg>';

			const headerBlock = dm('div', { class: 'tiddlypwa-pair-modal-header' });
			headerBlock.appendChild(dm('div', {
				class: 'tiddlypwa-biometric-icon tiddlypwa-pair-modal-icon',
				attributes: { 'aria-hidden': 'true' },
				innerHTML: iconSvg,
			}));
			const heading = dm('h4', {
				class: 'tiddlypwa-pair-modal-heading',
				attributes: { tabindex: '-1' },
				text: opts.title || 'Pair this browser',
			});
			headerBlock.appendChild(heading);

			if (opts.description) {
				headerBlock.appendChild(dm('p', {
					class: 'tiddlypwa-pair-modal-desc',
					text: opts.description,
				}));
			}
			panel.appendChild(headerBlock);

			const feedbackBox = dm('div', {
				class: 'tiddlypwa-pair-modal-feedback',
				attributes: { role: 'alert' },
			});
			if (opts.errorMessage) {
				feedbackBox.appendChild(dm('p', { class: 'tiddlypwa-form-error', text: opts.errorMessage }));
			}

			/**
			 * @param {string} text
			 * @param {HTMLElement} statusEl
			 */
			const copyToClipboard = async (text, statusEl) => {
				let ok = false;
				try {
					if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
						await navigator.clipboard.writeText(text);
						ok = true;
					}
				} catch (_e) {
					ok = false;
				}
				if (!ok) {
					const prev = document.activeElement;
					const ta = document.createElement('textarea');
					ta.value = text;
					ta.setAttribute('readonly', '');
					ta.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;';
					document.body.append(ta);
					ta.select();
					try {
						ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
					} catch (_e) {
						ok = false;
					} finally {
						ta.remove();
						/** @type {HTMLElement | null} */ (prev)?.focus?.({ preventScroll: true });
					}
				}
				const msg = ok ? 'Copied' : 'Copy failed';
				statusEl.textContent = '';
				requestAnimationFrame(() => {
					statusEl.textContent = this._lastCopyMsg === msg ? msg + '\u00A0' : msg;
					this._lastCopyMsg = statusEl.textContent;
				});
				if (this._copyStatusTimer) clearTimeout(this._copyStatusTimer);
				this._copyStatusTimer = setTimeout(() => {
					statusEl.textContent = '';
				}, 2000);
			};

			/**
			 * @param {string} statusLabel
			 * @param {number | undefined} expiresAt
			 */
			const appendWaitingProgress = (statusLabel, expiresAt) => {
				const progressCard = dm('div', { class: 'tiddlypwa-modal-progress tiddlypwa-pair-progress-card' });
				const row = dm('div', { class: 'tiddlypwa-modal-progress-row' });
				const left = dm('span', { class: 'tiddlypwa-pair-status-label' });
				left.appendChild(dm('span', { class: 'tiddlypwa-pair-pulse-dot', attributes: { 'aria-hidden': 'true' } }));
				left.appendChild(document.createTextNode(statusLabel));
				row.appendChild(left);
				if (typeof expiresAt === 'number') {
					const cdEl = dm('span', { class: 'tiddlypwa-modal-progress-pct tiddlypwa-pair-countdown' });
					const tick = () => {
						const rem = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
						const mins = Math.floor(rem / 60);
						const secs = rem % 60;
						cdEl.textContent = `${mins}:${String(secs).padStart(2, '0')}`;
					};
					tick();
					this.pairingCountdownTimer = setInterval(tick, 1000);
					row.appendChild(cdEl);
				}
				progressCard.appendChild(row);
				const track = dm('div', {
					class: 'tiddlypwa-pair-progress-track',
					attributes: { role: 'progressbar', 'aria-label': statusLabel },
				});
				track.appendChild(dm('div', { class: 'tiddlypwa-pair-progress-fill' }));
				progressCard.appendChild(track);
				panel.appendChild(progressCard);
			};

			if (opts.view === 'landing' || opts.view === 'post_auth_approve') {
				const primaryBtn = dm('button', {
					class: 'tiddlypwa-btn-primary',
					attributes: {
						type: 'button',
						'data-testid': opts.view === 'post_auth_approve'
							? 'pair-post-auth-code-btn'
							: 'unlock-pair-existing-device-btn',
					},
					text: opts.primaryLabel || 'Get 8-Character Pairing Code',
					eventListeners: [{
						name: 'click',
						handlerFunction: () => {
							primaryBtn.disabled = true;
							opts.onStartCode?.();
						},
					}],
				});
				panel.appendChild(primaryBtn);

				const altDetails = dm('details', {
					class: 'tiddlypwa-details tiddlypwa-pair-alt-details',
					attributes: {
						'data-testid': 'pair-modal-alt-details',
						...(opts.view === 'post_auth_approve' ? { open: '' } : {}),
					},
				});
				altDetails.appendChild(dm('summary', {
					text: opts.view === 'post_auth_approve'
						? 'Or paste an Admin Pair Link / one-time ticket'
						: 'Have a pairing link, admin ticket, or lost other devices?',
				}));
				const altBody = dm('div', { class: 'tiddlypwa-details-body' });

				if (opts.onSubmitPaste) {
					const pasteForm = dm('form', { class: 'tiddlypwa-pair-paste-form' });
					const pasteId = 'tiddlypwa-pair-paste-input';
					const hintId = 'tiddlypwa-pair-paste-hint';
					const pasteLbl = dm('label', {
						class: 'tiddlypwa-field-label',
						attributes: { for: pasteId },
						text: 'Pairing link or one-time ticket',
					});
					const pasteHint = dm('p', {
						class: 'tiddlypwa-field-hint',
						attributes: { id: hintId },
						text:
							'Paste a pairing link from another browser, or click "Pair New Browser" in your Server Admin Panel to mint a one-time link.',
					});
					const pasteInput = dm('input', {
						attributes: {
							id: pasteId,
							type: 'text',
							autocomplete: 'off',
							autocorrect: 'off',
							autocapitalize: 'none',
							spellcheck: 'false',
							enterkeyhint: 'done',
							placeholder: 'https://...#pair=... or #token=...&ticket=...',
							'aria-describedby': hintId,
							'data-testid': 'pair-modal-paste-input',
						},
					});
					const pasteSubmit = dm('button', {
						class: 'tiddlypwa-btn-secondary',
						attributes: {
							type: 'submit',
							'data-testid': 'pair-modal-paste-submit',
						},
						text: 'Apply Link / Ticket',
					});
					pasteForm.appendChild(pasteLbl);
					pasteForm.appendChild(pasteHint);
					pasteForm.appendChild(pasteInput);
					pasteForm.appendChild(pasteSubmit);
					pasteForm.addEventListener('submit', (evt) => {
						evt.preventDefault();
						const val = String(pasteInput.value || '').trim();
						if (!val) {
							feedbackBox.innerHTML = '';
							feedbackBox.appendChild(dm('p', {
								class: 'tiddlypwa-form-error',
								text: 'Paste a pairing link or one-time ticket first.',
							}));
							pasteInput.focus();
							return;
						}
						opts.onSubmitPaste(val, /** @param {string} errMsg */ (errMsg) => {
							feedbackBox.innerHTML = '';
							if (errMsg) {
								feedbackBox.appendChild(dm('p', { class: 'tiddlypwa-form-error', text: errMsg }));
							}
						});
					});
					altBody.appendChild(pasteForm);
				}

				if (opts.onManualSignIn) {
					const manualBtn = dm('button', {
						class: 'tiddlypwa-btn-secondary',
						attributes: {
							type: 'button',
							'data-testid': 'unlock-manual-signin-btn',
						},
						text: opts.manualLabel || 'Sign in manually with Token & Password',
						eventListeners: [{
							name: 'click',
							handlerFunction: () => opts.onManualSignIn(),
						}],
					});
					altBody.appendChild(manualBtn);
				}
				altDetails.appendChild(altBody);
				panel.appendChild(altDetails);
			} else if (opts.view === 'waiting_code') {
				const codeWrap = dm('div', { class: 'tiddlypwa-pair-code-box' });
				codeWrap.appendChild(dm('span', {
					class: 'tiddlypwa-pair-code-eyebrow',
					text: 'Pairing Code',
				}));
				const codeEl = dm('code', {
					class: 'tiddlypwa-pair-code-display',
					attributes: { 'data-testid': 'pair-modal-code' },
					text: opts.shortCode || '',
				});
				const copyGroup = dm('div', { class: 'tiddlypwa-copy-group tiddlypwa-copy-group-center' });
				const copyBtn = dm('button', {
					class: 'tiddlypwa-pair-copy-pill',
					attributes: {
						type: 'button',
						'data-testid': 'pair-modal-copy-code-btn',
					},
					text: 'Copy Code',
				});
				const copyStatus = dm('span', {
					class: 'tiddlypwa-copy-status',
					attributes: { role: 'status' },
				});
				copyBtn.addEventListener('click', () => {
					void copyToClipboard(opts.shortCode || '', copyStatus);
				});
				copyGroup.appendChild(copyBtn);
				copyGroup.appendChild(copyStatus);
				codeWrap.appendChild(codeEl);
				codeWrap.appendChild(copyGroup);
				panel.appendChild(codeWrap);

				const steps = dm('ol', { class: 'tiddlypwa-pair-steps tiddlypwa-pair-steps-card' });
				steps.innerHTML =
					'<li><span class="tiddlypwa-step-num" aria-hidden="true">1</span><span>On your signed-in browser, open <strong>Control Panel &rarr; Storage and Sync &rarr; Devices</strong>.</span></li>' +
					'<li><span class="tiddlypwa-step-num" aria-hidden="true">2</span><span>Paste this code under <strong>Approve a Browser by Code</strong> and click <strong>Approve &amp; Unlock</strong>.</span></li>';
				panel.appendChild(steps);

				appendWaitingProgress('Waiting for approval…', opts.expiresAt);

				if (opts.onCancel) {
					panel.appendChild(dm('button', {
						class: 'tiddlypwa-btn-secondary',
						attributes: { type: 'button', 'data-testid': 'pair-modal-cancel-btn' },
						text: 'Cancel',
						eventListeners: [{ name: 'click', handlerFunction: () => opts.onCancel() }],
					}));
				}
			} else if (opts.view === 'waiting_sas') {
				const sasWrap = dm('div', { class: 'tiddlypwa-pair-code-box' });
				sasWrap.appendChild(dm('span', {
					class: 'tiddlypwa-pair-code-eyebrow',
					text: '6-Digit Verification Code',
				}));
				sasWrap.appendChild(dm('code', {
					class: 'tiddlypwa-pair-code-display',
					attributes: { 'data-testid': 'pair-modal-sas-code' },
					text: opts.sasCode || '',
				}));
				panel.appendChild(sasWrap);

				const steps = dm('ol', { class: 'tiddlypwa-pair-steps tiddlypwa-pair-steps-card' });
				steps.innerHTML =
					'<li><span class="tiddlypwa-step-num" aria-hidden="true">1</span><span>Switch to your signed-in browser and confirm the 6-digit code matches.</span></li>' +
					'<li><span class="tiddlypwa-step-num" aria-hidden="true">2</span><span>Click <strong>Approve &amp; Unlock</strong> to finish signing in automatically.</span></li>';
				panel.appendChild(steps);

				appendWaitingProgress('Waiting for approval…', opts.expiresAt);

				if (opts.onCancel) {
					panel.appendChild(dm('button', {
						class: 'tiddlypwa-btn-secondary',
						attributes: { type: 'button', 'data-testid': 'pair-modal-cancel-btn' },
						text: 'Cancel',
						eventListeners: [{ name: 'click', handlerFunction: () => opts.onCancel() }],
					}));
				}
			} else if (opts.view === 'claiming') {
				appendWaitingProgress('Connecting to pairing session…', undefined);
				if (opts.onCancel) {
					panel.appendChild(dm('button', {
						class: 'tiddlypwa-btn-secondary',
						attributes: { type: 'button', 'data-testid': 'pair-modal-cancel-btn' },
						text: 'Cancel',
						eventListeners: [{ name: 'click', handlerFunction: () => opts.onCancel() }],
					}));
				}
			} else if (opts.view === 'expired') {
				if (opts.onRetry) {
					panel.appendChild(dm('button', {
						class: 'tiddlypwa-btn-primary',
						attributes: { type: 'button', 'data-testid': 'pair-modal-retry-btn' },
						text: 'Generate New Code',
						eventListeners: [{ name: 'click', handlerFunction: () => opts.onRetry() }],
					}));
				}
				if (opts.onCancel) {
					panel.appendChild(dm('button', {
						class: 'tiddlypwa-btn-secondary',
						attributes: { type: 'button', 'data-testid': 'pair-modal-back-btn' },
						text: 'Back',
						eventListeners: [{ name: 'click', handlerFunction: () => opts.onCancel() }],
					}));
				}
			}

			panel.appendChild(feedbackBox);
			this.modalBody.appendChild(panel);
			heading.focus?.();
		}

		/**
		 * Dismisses the pairing panel and optionally restores the standard unlock form.
		 * @param {{ showForm?: boolean }} [opts]
		 * @returns {void}
		 */
		hidePairingPanel(opts = {}) {
			if (this.pairingCountdownTimer) {
				clearInterval(this.pairingCountdownTimer);
				this.pairingCountdownTimer = null;
			}
			if (this._copyStatusTimer) {
				if (this._copyStatusTimer) clearTimeout(this._copyStatusTimer);
				this._copyStatusTimer = null;
			}
			if (this.pairingPanel && this.pairingPanel.parentNode) {
				this.pairingPanel.parentNode.removeChild(this.pairingPanel);
			}
			this.pairingPanel = null;
			this.bodyContent.hidden = false;
			if (opts.showForm !== false) {
				this.form.hidden = false;
				if (!this.formShown) {
					this.showForm();
				} else {
					/** @type {HTMLElement | null} */ (
						this.form.querySelector('input:not([readonly]), button') ||
						this.form.querySelector('input, button')
					)?.focus?.();
				}
			}
		}

		/**
		 * Updates the sync token input value and read-only lock state if mounted.
		 * @param {string} value
		 * @param {boolean} [locked=false]
		 * @returns {void}
		 */
		updateTokenValue(value, locked = false) {
			const input = this.tokenInput ||
				/** @type {HTMLInputElement | null} */ (document.getElementById('tiddlypwa-sync-token'));
			if (input) {
				input.value = value || '';
				input.readOnly = Boolean(locked);
			}
		}

		/**
		 * Returns the current trimmed sync token input value if mounted.
		 * @returns {string}
		 */
		getTokenValue() {
			const input = this.tokenInput ||
				/** @type {HTMLInputElement | null} */ (document.getElementById('tiddlypwa-sync-token'));
			return input ? String(input.value || '').trim() : '';
		}

		/**
		 * Sets feedback HTML inside the form and mirrors plain text to the splash status when closed.
		 * @param {string} html - Trusted HTML feedback content.
		 * @returns {void}
		 */
		setFeedback(html) {
			this.feedback.innerHTML = html;
			if (!this.modalShown && html) {
				const splashStatus = document.getElementById('tiddlypwa-splash-status');
				if (splashStatus) {
					const tmp = document.createElement('div');
					tmp.innerHTML = html;
					const plain = (tmp.textContent || '').trim();
					if (plain) splashStatus.textContent = plain;
				}
			}
		}

		/**
		 * Configures the password form for fresh wiki creation with confirmation input.
		 * @returns {void}
		 */
		setFresh() {
			this.isFresh = true;
			this.passInput.setAttribute('autocomplete', 'new-password');
			this.passInput.setAttribute('enterkeyhint', 'next');
			if (!this.confirmInput) {
				this.confirmLbl = dm('label', {
					attributes: { for: 'tiddlypwa-password-confirm' },
					text: 'Confirm password',
				});
				this.confirmInput = dm('input', {
					attributes: {
						id: 'tiddlypwa-password-confirm',
						type: 'password',
						name: 'new-password-confirm',
						autocomplete: 'new-password',
						spellcheck: 'false',
						enterkeyhint: 'done',
					},
				});
			}
			this.submit.textContent = 'Create & Encrypt Wiki';
		}

		/**
		 * Registers a validation callback for the optional salt input field.
		 * @param {(value: string) => string | null | undefined} fn - Returns an error message or falsy when valid.
		 * @returns {void}
		 */
		setSaltValidator(fn) {
			this.saltValidator = fn;
		}

		/**
		 * Enables the Recovery Key unlock toggle option in the login form.
		 * @returns {void}
		 */
		enableRecoveryKeyOption() {
			this.recoveryEnabled = true;
		}

		/**
		 * Returns true if the form is currently in Recovery Key unlock mode.
		 * @returns {boolean}
		 */
		isRecoveryMode() {
			return Boolean(this.recoveryMode);
		}

		/**
		 * Switches between password unlock and recovery key unlock mode.
		 * @param {boolean} enabled - True to show recovery key input, false for password input.
		 * @returns {void}
		 */
		setRecoveryMode(enabled) {
			this.recoveryMode = Boolean(enabled);
			if (this.recoveryMode) {
				this.passLbl.style.display = 'none';
				this.passInput.required = false;
				if (this.recoveryLbl) this.recoveryLbl.style.display = '';
				if (this.recoveryInput) this.recoveryInput.required = true;
				if (this.recoveryToggleBtn) this.recoveryToggleBtn.textContent = 'Use Password instead';
				this.submit.textContent = 'Unlock with Recovery Key';
				this.recoveryInput?.focus();
			} else {
				this.passLbl.style.display = '';
				this.passInput.required = true;
				if (this.recoveryLbl) this.recoveryLbl.style.display = 'none';
				if (this.recoveryInput) this.recoveryInput.required = false;
				if (this.recoveryToggleBtn) this.recoveryToggleBtn.textContent = 'Use Recovery Key';
				this.submit.textContent = this.isFresh ? 'Create & Encrypt Wiki' : 'Log in';
				this.passInput.focus();
			}
			this.setFeedback('');
		}

		/**
		 * Renders and appends the login/setup form to the modal.
		 * @param {boolean} [empty] - When true, renders only the feedback container without password inputs.
		 * @returns {void}
		 */
		showForm(empty) {
			if (this.formShown) {
				this.bodyContent.hidden = false;
				this.form.hidden = false;
				return;
			}
			this.formShown = true;
			this.bodyContent.hidden = false;
			this.form.hidden = false;
			this.clearBiometricPrompt();
			this.showModal();
			if (!empty) {
				this.prewarmArgonWorker();
				this.setInputsEnabled(false);
				this.passLbl.appendChild(this.makePasswordField(this.passInput));
				this.form.appendChild(this.passLbl);
				if (this.isFresh && this.confirmLbl && this.confirmInput) {
					this.confirmLbl.appendChild(this.makePasswordField(this.confirmInput));
					this.form.appendChild(this.confirmLbl);
				}
				if (this.recoveryEnabled && !this.isFresh) {
					this.recoveryLbl = dm('label', {
						attributes: { for: 'tiddlypwa-recovery-key' },
						style: { display: 'none' },
						text: 'Recovery Key',
					});
					this.recoveryInput = dm('input', {
						attributes: {
							id: 'tiddlypwa-recovery-key',
							type: 'text',
							name: 'recovery-key',
							autocomplete: 'off',
							spellcheck: 'false',
							placeholder: 'XXXX-XXXX-XXXX-...',
							'data-testid': 'unlock-recovery-key-input',
						},
					});
					this.recoveryLbl.appendChild(this.recoveryInput);
					this.form.appendChild(this.recoveryLbl);
				}
				this.trustDeviceInput = dm('input', {
					attributes: {
						id: 'tiddlypwa-remember',
						type: 'checkbox',
						name: 'trust-device',
						'data-testid': 'unlock-trust-device-checkbox',
					},
					style: {
						width: 'auto',
						margin: '0.2rem 0 0 0',
						flexShrink: '0',
					},
				});
				this.trustDeviceInput.checked = Boolean(this.trustDeviceDefault);
				this.trustDeviceLbl = dm('label', {
					class: 'tiddlypwa-trust-device-row',
					attributes: { for: 'tiddlypwa-remember' },
					style: {
						display: this.trustDeviceVisible === false ? 'none' : 'flex',
						alignItems: 'flex-start',
						gap: '0.55rem',
						margin: '0.55rem 0 0.35rem 0',
						cursor: 'pointer',
						fontSize: '0.88rem',
						lineHeight: '1.35',
					},
				});
				const trustText = dm('span', {
					innerHTML:
						'<strong>Trust this device</strong><br><span style="font-size:0.8rem;opacity:0.8;">Stay unlocked on this device without re-entering your password.</span>',
				});
				this.trustDeviceLbl.appendChild(this.trustDeviceInput);
				this.trustDeviceLbl.appendChild(trustText);
				this.form.appendChild(this.trustDeviceLbl);
				this.form.appendChild(this.submit);
				if (this.recoveryEnabled && !this.isFresh) {
					this.recoveryToggleBtn = dm('button', {
						class: 'tiddlypwa-btn-secondary',
						attributes: {
							type: 'button',
							'data-testid': 'unlock-use-recovery-key-toggle',
						},
						text: 'Use Recovery Key',
						eventListeners: [{
							name: 'click',
							handlerFunction: () => this.setRecoveryMode(!this.recoveryMode),
						}],
					});
					this.form.appendChild(this.recoveryToggleBtn);
				}
				if (this.pairExistingCallback) {
					this.pairExistingBtn = dm('button', {
						class: 'tiddlypwa-btn-secondary',
						attributes: {
							type: 'button',
							'data-testid': 'unlock-pair-existing-device-btn',
						},
						text: 'Pair with an existing device',
						eventListeners: [{
							name: 'click',
							handlerFunction: () => this.pairExistingCallback?.(),
						}],
					});
					this.form.appendChild(this.pairExistingBtn);
				}
			}
			this.form.appendChild(this.feedback);
			this.modalBody.appendChild(this.form);
			if (!empty && !this.isFresh && isLockedCaptureAllowed()) {
				this.ensureScratchpadMounted();
				this.refreshScratchpadQueueCount();
				if (this.pendingQuickCapture || isQuickCaptureLaunch()) {
					this.pendingQuickCapture = false;
					this.setScratchpadMode(true);
				}
			}
		}

		/**
		 * Schedules the login/setup form to be displayed after a delay.
		 * @param {number} when - Delay in milliseconds.
		 * @param {boolean} [empty] - Whether to show an empty feedback-only form.
		 * @returns {void}
		 */
		showFormDelayed(when, empty) {
			this.modalTimeout = setTimeout(() => this.showForm(empty), when);
		}

		/**
		 * Enables or disables all input and button controls inside the form.
		 * @param {boolean} enabled - True to enable inputs, false to disable.
		 * @returns {void}
		 */
		setInputsEnabled(enabled) {
			for (const el of this.form.querySelectorAll('input,button')) {
				/** @type {HTMLInputElement | HTMLButtonElement} */ (el).disabled = !enabled;
			}
		}

		/**
		 * Enables the form and resolves with the submitted password once validation passes.
		 * @returns {Promise<string>} Entered password string.
		 */
		formSubmitted() {
			this.setInputsEnabled(true);
			if (this.scratchpadMode && this.scratchpadTextInput) {
				this.scratchpadTextInput.focus?.();
			} else if (this.recoveryMode && this.recoveryInput) {
				this.recoveryInput.focus();
			} else {
				/** @type {HTMLElement | null} */ (
					this.form.querySelector('input:not([readonly])') || this.form.querySelector('input')
				)?.focus?.();
			}
			return new Promise((resolve) => {
				this._pendingFormResolve = resolve;
				const settle = /** @param {string} val */ (val) => {
					if (this._pendingFormResolve === resolve) {
						this._pendingFormResolve = null;
					}
					resolve(val);
				};
				this.form.onsubmit = (e) => {
					e.preventDefault();
					if (this.recoveryMode && this.recoveryInput) {
						this.setInputsEnabled(false);
						settle(this.recoveryInput.value);
						return;
					}
					if (this.isFresh && this.confirmInput && this.passInput.value !== this.confirmInput.value) {
						this.setFeedback(
							'<p class="tiddlypwa-form-error">Passwords do not match. Please enter the same password in both fields.</p>',
						);
						this.confirmInput.focus();
						return;
					}
					if (this.saltValidator) {
						const saltErr = this.saltValidator(this.saltInput ? this.saltInput.value : '');
						if (saltErr) {
							this.setFeedback(`<p class="tiddlypwa-form-error">${$tw.utils.htmlEncode(saltErr)}</p>`);
							this.saltInput?.focus();
							return;
						}
					}
					this.setInputsEnabled(false);
					settle(this.passInput.value);
				};
			});
		}

		/**
		 * Appends the sync token input field to the form.
		 * @param {(evt: Event) => void} handlerFunction - Change/input event listener.
		 * @param {string} [initialValue] - Optional pre-filled sync token value.
		 * @param {boolean} [isPaired=false] - Whether the token was supplied via a pairing link.
		 * @returns {void}
		 */
		addTokenInput(handlerFunction, initialValue, isPaired = false) {
			const tokLbl = dm('label', {
				attributes: { for: 'tiddlypwa-sync-token' },
				text: isPaired ? 'Sync token (configured from pairing link)' : 'Sync token',
			});
			const input = dm('input', {
				attributes: {
					id: 'tiddlypwa-sync-token',
					type: 'text',
					name: 'sync-token',
					autocomplete: 'off',
					autocorrect: 'off',
					autocapitalize: 'none',
					spellcheck: 'false',
					enterkeyhint: 'next',
				},
				eventListeners: [{ name: 'change', handlerFunction }, { name: 'input', handlerFunction }],
			});
			this.tokenInput = input;
			if (initialValue) {
				input.value = initialValue;
			}
			if (isPaired) {
				input.readOnly = true;
			}
			tokLbl.appendChild(input);
			this.form.appendChild(tokLbl);
		}

		/**
		 * Appends the collapsible salt input section for syncing an existing wiki.
		 * @param {(evt: Event) => void} handlerFunction - Change/input event listener.
		 * @returns {void}
		 */
		addSaltInput(handlerFunction) {
			const saltDtl = dm('details', {
				innerHTML: `
					<summary>Syncing an existing wiki? Enter salt</summary>
					<p>To sync an existing wiki here, enter the same salt and password from <strong>Settings</strong> → <strong>Storage and Sync</strong> or the sync admin panel.</p>
				`,
			});
			const saltLbl = dm('label', { attributes: { for: 'tiddlypwa-salt' }, text: 'Salt' });
			this.saltInput = dm('input', {
				attributes: {
					id: 'tiddlypwa-salt',
					type: 'text',
					name: 'salt',
					autocomplete: 'off',
					spellcheck: 'false',
					enterkeyhint: 'done',
				},
				eventListeners: [{ name: 'change', handlerFunction }, { name: 'input', handlerFunction }],
			});
			saltLbl.appendChild(this.saltInput);
			saltDtl.appendChild(saltLbl);
			this.form.appendChild(saltDtl);
		}
	};
})();
