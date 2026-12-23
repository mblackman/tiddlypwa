/*\
title: $:/plugins/mblackman/web-app-manifest/macro.js
type: application/javascript
module-type: macro

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	if (!$tw.browser) return;

	exports.name = 'tiddlypwa-manifest-data-uri';

	/** @type {Array<{ name: string, default?: string }>} */
	exports.params = [];

	/**
	 * Returns the current web app manifest JSON encoded as a URI component wrapped in backticks.
	 * @returns {string} Backtick-wrapped URI-encoded manifest string.
	 */
	exports.run = function () {
		return '`' + encodeURIComponent($tw.__tiddlypwa_manifest__) + '`';
	};
})();
