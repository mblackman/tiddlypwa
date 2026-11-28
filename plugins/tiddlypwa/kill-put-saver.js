/*\
title: $:/core/modules/savers/put.js
type: application/javascript
module-type: saver

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	// Because put.js performs OPTIONS and HEAD requests in the *constructor*,
	// before core can even check that it has priority >_< we have to neutralize it.
	/**
	 * No-op saver that replaces TiddlyWiki's built-in HTTP PUT saver.
	 */
	class DummySaver {
		info = {
			name: 'nope',
			priority: 0,
			capabilities: [],
		};

		/**
		 * @param {unknown} _wiki - TiddlyWiki instance (unused).
		 */
		constructor(_wiki) {
		}

		/**
		 * @param {string} _text - Serialized wiki text (unused).
		 * @param {string} _method - Save method (unused).
		 * @param {(err: Error | null) => void} _cb - Completion callback (unused).
		 * @returns {boolean} Always true.
		 */
		save(_text, _method, _cb) {
			return true;
		}
	}

	/**
	 * @param {unknown} _wiki - TiddlyWiki instance.
	 * @returns {boolean} Always false so this dummy saver is never selected.
	 */
	exports.canSave = (_wiki) => false;

	/**
	 * @param {unknown} wiki - TiddlyWiki instance.
	 * @returns {DummySaver} A neutralized saver instance.
	 */
	exports.create = (wiki) => new DummySaver(wiki);
})();
