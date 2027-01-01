/*\
title: $:/plugins/mblackman/web-app-manifest/main.js
type: application/javascript
module-type: startup

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	const MANIFEST_RELATIVE_URL = './manifest.webmanifest';
	const UPDATE_MANIFEST_OP = 'update-manifest';

	exports.name = 'web-app-manifest';
	exports.platforms = ['browser'];

	/**
	 * @typedef {object} ManifestIcon
	 * @property {string} src - Data URI for the icon image.
	 * @property {string} type - MIME type of the icon tiddler.
	 * @property {string} sizes - Icon dimensions string or 'any'.
	 * @property {string} purpose - Web app manifest icon purpose.
	 */

	/**
	 * Checks whether a changed tiddler title may affect the generated web app manifest.
	 * @param {string} x - Tiddler title.
	 * @returns {boolean} True if the tiddler could affect manifest output.
	 */
	function isTiddlerMaybeRelevant(x) {
		return x !== '$:/StoryList' && x !== '$:/HistoryList' && x.startsWith('$:/') && !x.startsWith('$:/state') &&
			!x.startsWith('$:/temp') &&
			!x.startsWith('$:/status');
	}

	/**
	 * @typedef {object} ServiceWorkerNavLike
	 * @property {{
	 *   controller?: { postMessage?: (msg: unknown) => void } | null,
	 *   ready?: Promise<{ active?: { postMessage?: (msg: unknown) => void } | null }>
	 * }} [serviceWorker]
	 */

	/**
	 * Converts an icon tiddler into a Web App Manifest icon entry.
	 * @param {$tw.Wiki} wiki - TiddlyWiki wiki instance.
	 * @param {string} x - Tiddler title.
	 * @returns {ManifestIcon} Manifest icon descriptor.
	 */
	function parseIconTiddler(wiki, x) {
		const tid = wiki.getTiddler(x);
		const fields = tid ? tid.fields : /** @type {$tw.TiddlerFields} */ ({ title: x });
		const type = typeof fields.type === 'string' ? fields.type : '';
		const text = typeof fields.text === 'string' ? fields.text : '';
		const sizes = typeof fields.sizes === 'string' && fields.sizes ? fields.sizes : 'any';
		const purpose = typeof fields.purpose === 'string' && fields.purpose ? fields.purpose : 'any';

		return {
			src: wiki.isBinaryTiddler(x) ? `data:${type};base64,${text}` : `data:${type},${encodeURIComponent(text)}`,
			type,
			sizes,
			purpose,
		};
	}

	/**
	 * Builds the personalized Web App Manifest object from wiki tiddlers and location.
	 * @param {$tw.Wiki} wiki - TiddlyWiki wiki instance.
	 * @param {{ href: string, origin?: string, pathname?: string, protocol?: string }} loc - Window location.
	 * @returns {Record<string, unknown>} Web App Manifest object.
	 */
	function buildManifest(wiki, loc) {
		const scopeUrl = new URL('./', loc.href);
		const pageUrl = new URL(loc.href);
		pageUrl.search = '';
		pageUrl.hash = '';
		const appName = wiki.renderTiddler('text/plain', '$:/plugins/mblackman/web-app-manifest/name');
		/** @type {ManifestIcon[]} */
		const icons = [];
		const manifest = {
			id: pageUrl.href,
			name: appName,
			short_name: appName,
			start_url: pageUrl.href,
			scope: scopeUrl.href,
			display: 'standalone',
			theme_color: wiki.renderTiddler(
				'text/plain',
				'$:/plugins/mblackman/web-app-manifest/theme-color',
			),
			background_color: wiki.renderTiddler(
				'text/plain',
				'$:/plugins/mblackman/web-app-manifest/background-color',
			),
			icons,
			launch_handler: {
				client_mode: ['focus-existing', 'auto'],
			},
			shortcuts: [
				{
					name: 'Quick Capture',
					short_name: 'Capture',
					description: 'Jot a note immediately into Inbox',
					url: './app.html?action=quick-capture',
				},
				{
					name: "Today's Journal",
					short_name: 'Journal',
					description: "Open or create today's journal tiddler",
					url: './app.html?action=journal',
				},
				{
					name: 'Voice Memo',
					short_name: 'Voice',
					description: 'Trigger voice memo capture plugin',
					url: './app.html?action=voice-memo',
				},
			],
			share_target: {
				action: './share-target',
				method: 'POST',
				enctype: 'multipart/form-data',
				params: {
					title: 'title',
					text: 'text',
					url: 'url',
					files: [
						{
							name: 'media',
							accept: [
								'image/*',
								'application/pdf',
								'audio/*',
								'text/plain',
								'text/markdown',
								'.tid',
								'.md',
								'.json',
							],
						},
					],
				},
			},
			file_handlers: [
				{
					action: './app.html?action=open-file',
					accept: {
						'application/x-tiddler': ['.tid'],
						'text/markdown': ['.md', '.markdown'],
						'application/json': ['.json'],
						'text/plain': ['.txt'],
					},
				},
			],
		};

		const iconTids = wiki.getTiddlersWithTag('$:/tags/ManifestIcon').slice();
		if (iconTids.length === 0 && wiki.getTiddler('$:/favicon.ico')) {
			iconTids.push('$:/favicon.ico');
		}
		for (const x of iconTids) {
			const tid = wiki.getTiddler(x);
			if (tid && !tid.isDraft()) {
				manifest.icons.push(parseIconTiddler(wiki, x));
			}
		}
		return manifest;
	}

	/**
	 * Determines whether the current environment supports a stable HTTP(S) Service Worker manifest.
	 * @param {{ protocol?: string }} loc - Window location.
	 * @param {ServiceWorkerNavLike | undefined} nav - Navigator object.
	 * @returns {boolean} True when HTTP(S) and Service Worker API are available.
	 */
	function supportsVirtualManifest(loc, nav) {
		const proto = loc && loc.protocol;
		const isHttp = proto === 'https:' || proto === 'http:';
		return Boolean(isHttp && nav && 'serviceWorker' in nav && nav.serviceWorker);
	}

	/**
	 * Pushes the locally generated manifest JSON to the Service Worker and CacheStorage.
	 * @param {string} manifestJson - Serialized manifest JSON.
	 * @param {{ href: string }} loc - Window location.
	 * @param {ServiceWorkerNavLike | undefined} nav - Navigator object.
	 * @param {CacheStorage | undefined} cacheStorage - Optional CacheStorage API.
	 * @returns {void}
	 */
	function syncManifestToServiceWorker(manifestJson, loc, nav, cacheStorage) {
		const scopeUrl = new URL('./', loc.href);
		const manifestUrl = new URL(MANIFEST_RELATIVE_URL, loc.href).href;
		const message = {
			op: UPDATE_MANIFEST_OP,
			manifestJson,
			url: manifestUrl,
		};

		if (nav && nav.serviceWorker) {
			try {
				if (nav.serviceWorker.controller && typeof nav.serviceWorker.controller.postMessage === 'function') {
					nav.serviceWorker.controller.postMessage(message);
				} else if (nav.serviceWorker.ready && typeof nav.serviceWorker.ready.then === 'function') {
					nav.serviceWorker.ready
						.then((reg) => {
							if (reg && reg.active && typeof reg.active.postMessage === 'function') {
								reg.active.postMessage(message);
							}
						})
						.catch(() => {});
				}
			} catch (_e) {
				// Ignore SW messaging failures in restricted environments
			}
		}

		if (cacheStorage && typeof cacheStorage.open === 'function' && typeof Response !== 'undefined') {
			const cacheName = `tiddlypwa:v2:${scopeUrl.pathname}`;
			Promise.resolve()
				.then(() => cacheStorage.open(cacheName))
				.then((cache) =>
					cache.put(
						manifestUrl,
						new Response(manifestJson, {
							status: 200,
							headers: {
								'content-type': 'application/manifest+json; charset=utf-8',
								'cache-control': 'no-cache',
							},
						}),
					)
				)
				.catch(() => {});
		}
	}

	exports.MANIFEST_RELATIVE_URL = MANIFEST_RELATIVE_URL;
	exports.UPDATE_MANIFEST_OP = UPDATE_MANIFEST_OP;
	exports.buildManifest = buildManifest;
	exports.supportsVirtualManifest = supportsVirtualManifest;
	exports.syncManifestToServiceWorker = syncManifestToServiceWorker;

	/**
	 * Initializes dynamic Web App Manifest generation and keeps the document
	 * `<link rel="manifest">` pointing to stable `./manifest.webmanifest` on HTTP(S)
	 * (with Service Worker cache synchronization) or a `data:` URI fallback on `file://`.
	 * @returns {void}
	 */
	exports.startup = function () {
		if (typeof $tw === 'undefined' || !$tw.browser) return;

		/** @type {HTMLLinkElement | null} */
		let existingLink = document.querySelector('head > link[rel=manifest]');
		if (!existingLink) {
			existingLink = document.createElement('link');
			existingLink.rel = 'manifest';
			document.head.appendChild(existingLink);
		}
		const link = existingLink;

		/**
		 * Rebuilds the Web App Manifest JSON and publishes it via SW cache or data URI fallback.
		 * @returns {void}
		 */
		function render() {
			const manifest = buildManifest($tw.wiki, location);
			const json = JSON.stringify(manifest);
			$tw.__tiddlypwa_manifest__ = json;

			const nav = typeof navigator !== 'undefined' ? navigator : undefined;
			const cacheApi = typeof caches !== 'undefined' ? caches : undefined;

			const currentHref = typeof link.getAttribute === 'function' ? link.getAttribute('href') : link.href;
			/** @param {string} val */
			const setHref = (val) => {
				if (typeof link.setAttribute === 'function') {
					link.setAttribute('href', val);
				} else {
					link.href = val;
				}
			};
			if (supportsVirtualManifest(location, nav)) {
				if (currentHref !== MANIFEST_RELATIVE_URL) {
					setHref(MANIFEST_RELATIVE_URL);
				}
				syncManifestToServiceWorker(json, location, nav, cacheApi);
			} else {
				setHref('data:application/manifest+json;charset=utf-8,' + encodeURIComponent(json));
			}
		}

		$tw.__update_tiddlypwa_manifest__ = render;
		render();
		$tw.wiki.addEventListener('change', (chg) => {
			if (Object.keys(chg).some(isTiddlerMaybeRelevant)) render();
		});
		$tw.rootWidget.addEventListener('tiddlypwa-get-manifest', (_evt) => {
			const json = $tw.__tiddlypwa_manifest__ || JSON.stringify(buildManifest($tw.wiki, location));
			const a = document.createElement('a');
			let objectUrl = null;
			if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
				objectUrl = URL.createObjectURL(new Blob([json], { type: 'application/manifest+json' }));
				a.href = objectUrl;
			} else {
				a.href = 'data:application/manifest+json;charset=utf-8,' + encodeURIComponent(json);
			}
			a.download = 'manifest.json';
			document.body.appendChild(a);
			a.click();
			document.body.removeChild(a);
			if (objectUrl && typeof URL.revokeObjectURL === 'function') {
				setTimeout(() => {
					try {
						URL.revokeObjectURL(objectUrl);
					} catch (_e) { /* ignore */ }
				}, 1000);
			}
		});
	};
})();
