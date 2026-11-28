/*\
title: $:/plugins/mblackman/tiddlypwa/filters.js
type: application/javascript
module-type: isfilteroperator

Filter function for TiddlyPWA-managed tiddler identification

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/

'use strict';

/**
 * TiddlyWiki `is[tiddlypwa]` filter operator.
 * Matches tiddlers managed by TiddlyPWA storage (or file-backed tiddlers when negated).
 * @param {(callback: (tiddler: unknown, title: string) => void) => void} source - Input tiddler iterator.
 * @param {string} prefix - Filter operator prefix ('!' to negate).
 * @param {object} _options - Filter execution options.
 * @returns {string[]} Matching tiddler titles.
 */
exports.tiddlypwa = function (source, prefix, _options) {
	const results = [];

	const pwaStorage = $tw.syncer.syncadaptor;
	if (!pwaStorage || !pwaStorage.tiddlersInFile) {
		return ['Error: TiddlyPWA not available'];
	}

	if (prefix === '!') {
		source(function (_tiddler, title) {
			if (pwaStorage.tiddlersInFile.has(title)) {
				results.push(title);
			}
		});
	} else {
		source(function (_tiddler, title) {
			if (!pwaStorage.tiddlersInFile.has(title)) {
				results.push(title);
			}
		});
	}
	return results;
};
