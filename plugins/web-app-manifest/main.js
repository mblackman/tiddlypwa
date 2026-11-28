/*\
title: $:/plugins/mblackman/web-app-manifest/main.js
type: application/javascript
module-type: startup

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
/// <reference types="npm:tw5-typed" />
(function () {
	'use strict';

	if (!$tw.browser) return;

	/**
	 * @typedef {object} ManifestIcon
	 * @property {string} src - Data URI for the icon image.
	 * @property {string} type - MIME type of the icon tiddler.
	 * @property {string} sizes - Icon dimensions string or 'any'.
	 * @property {string} purpose - Web app manifest icon purpose.
	 */

	/**
	 * Initializes dynamic Web App Manifest generation and keeps the document
	 * `<link rel="manifest">` synchronized with relevant wiki tiddler changes.
	 * @returns {void}
	 */
	exports.startup = function () {
		let link = document.querySelector('head > link[rel=manifest]');
		if (!link) {
			link = document.createElement('link');
			link.rel = 'manifest';
			document.head.appendChild(link);
		}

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
		 * Converts an icon tiddler into a Web App Manifest icon entry.
		 * @param {string} x - Tiddler title.
		 * @returns {ManifestIcon} Manifest icon descriptor.
		 */
		function parseIconTiddler(x) {
			const fields = $tw.wiki.getTiddler(x).fields;

			return {
				src: $tw.wiki.isBinaryTiddler(x)
					? `data:${fields.type};base64,${fields.text}`
					: `data:${fields.type},${encodeURIComponent(fields.text)}`,
				type: fields.type,
				sizes: fields.sizes || 'any',
				purpose: fields.purpose || 'any',
			};
		}

		/**
		 * Rebuilds the Web App Manifest JSON blob and updates `<link rel="manifest">`.
		 * @returns {void}
		 */
		function render() {
			try {
				URL.revokeObjectURL(link.href);
			} catch (_e) { /* probably was initial/empty */ }
			const scopeUrl = new URL('./', location.href);
			const pageUrl = new URL(location.pathname, location.origin);
			const appName = $tw.wiki.renderTiddler('text/plain', '$:/plugins/mblackman/web-app-manifest/name');
			const manifest = {
				id: pageUrl.href,
				name: appName,
				short_name: appName,
				start_url: pageUrl.href,
				scope: scopeUrl.href,
				display: 'standalone',
				theme_color: $tw.wiki.renderTiddler(
					'text/plain',
					'$:/plugins/mblackman/web-app-manifest/theme-color',
				),
				background_color: $tw.wiki.renderTiddler(
					'text/plain',
					'$:/plugins/mblackman/web-app-manifest/background-color',
				),
				icons: [],
				share_target: {
					action: pageUrl.href + '?share-target=1',
					method: 'GET',
					enctype: 'application/x-www-form-urlencoded',
					params: {
						title: 'title',
						text: 'text',
						url: 'url',
					},
				},
			};
			const iconTids = $tw.wiki.getTiddlersWithTag('$:/tags/ManifestIcon');
			if (iconTids.length == 0 && $tw.wiki.getTiddler('$:/favicon.ico')) {
				iconTids.push('$:/favicon.ico');
			}
			for (const x of iconTids) {
				if (!$tw.wiki.getTiddler(x).isDraft()) {
					manifest.icons.push(parseIconTiddler(x));
				}
			}
			const json = JSON.stringify(manifest);
			link.href = URL.createObjectURL(new Blob([json], { type: 'application/manifest+json' }));
			$tw.__tiddlypwa_manifest__ = json;
		}

		$tw.__update_tiddlypwa_manifest__ = render;
		render();
		$tw.wiki.addEventListener('change', (chg) => {
			if (Object.keys(chg).some(isTiddlerMaybeRelevant)) render();
		});
		$tw.rootWidget.addEventListener('tiddlypwa-get-manifest', (_evt) => {
			const a = document.createElement('a');
			a.href = link.href;
			a.download = 'manifest.json';
			document.body.appendChild(a);
			a.click();
			document.body.removeChild(a);
		});
	};
})();
