/*\
title: $:/plugins/mblackman/tiddlypwa/saver.js
type: application/javascript
module-type: saver

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
/// <reference types="npm:tw5-typed" />
(function () {
	'use strict';

	if (!$tw.browser) return;

	class PWASaver {
		info = {
			name: 'TiddlyPWA',
			priority: 6969,
			capabilities: ['save'],
		};

		/**
		 * @param {unknown} wiki
		 */
		constructor(wiki) {
			this.wiki = wiki;
		}

		/**
		 * Handle TiddlyWiki save requests by opening the TiddlyPWA save dialog when ready.
		 * @param {string} _text
		 * @param {string} _method
		 * @param {Function} _cb
		 * @param {Record<string, unknown>} _options
		 * @returns {boolean}
		 */
		save(_text, _method, _cb, _options) {
			if ($tw.syncadaptor.isReady()) {
				$tw.modal.display('$:/plugins/mblackman/tiddlypwa/save-dialog', {});
			} else {
				alert('No saving in TiddlyPWA installer/documentation mode!');
			}
			return true;
		}
	}

	/**
	 * Determine whether PWASaver should handle saves in the current browser context.
	 * Matches secure contexts (https, localhost, 127.0.0.1, [::1]) with a fallback when isSecureContext is unavailable.
	 * @param {unknown} _wiki
	 * @returns {boolean}
	 */
	exports.canSave = (_wiki) => {
		if (typeof globalThis.isSecureContext === 'boolean') {
			return globalThis.isSecureContext;
		}
		return location.protocol === 'https:' ||
			location.hostname === 'localhost' ||
			location.hostname === '127.0.0.1' ||
			location.hostname === '[::1]';
	};

	/**
	 * @param {unknown} wiki
	 * @returns {PWASaver}
	 */
	exports.create = (wiki) => new PWASaver(wiki);
})();
