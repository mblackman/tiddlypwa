/*\
title: $:/plugins/mblackman/tiddlypwa/share-target.js
type: application/javascript
module-type: startup

Licensed under 0BSD, see license.tid.
\*/
(function () {
	'use strict';

	exports.name = 'tiddlypwa-share-target';
	exports.platforms = ['browser'];
	exports.after = ['story'];
	exports.synchronous = true;

	/**
	 * Handles incoming Web Share Target query parameters on startup by creating
	 * a new tiddler, navigating to it, and cleaning the URL query string.
	 * @returns {void}
	 */
	exports.startup = function () {
		const win = typeof window !== 'undefined' ? window : globalThis;
		if (!win || !win.location) return;

		const params = new URLSearchParams(win.location.search);
		if (params.get('share-target') === '1') {
			const sharedTitle = params.get('title') || '';
			const sharedText = params.get('text') || '';
			const sharedUrl = params.get('url') || '';

			let content = sharedText;
			if (sharedUrl) {
				content += (content ? '\n\n' : '') + sharedUrl;
			}

			const baseTitle = 'Shared Note: ' +
				(sharedTitle || $tw.utils.formatDateString(new Date(), 'YYYY-0MM-0DD 0hh:0mm:0ss'));
			const title = typeof $tw.wiki.generateNewTitle === 'function' ? $tw.wiki.generateNewTitle(baseTitle) : baseTitle;

			// Create the new tiddler
			$tw.wiki.addTiddler(
				new $tw.Tiddler({
					title: title,
					text: content,
					tags: ['Shared', 'Inbox'],
					created: new Date(),
					modified: new Date(),
				}),
			);

			// Open it in the story list
			const story = new $tw.Story({ wiki: $tw.wiki });
			story.navigateTiddler(title);

			// Clean up the URL without reloading the page
			const cleanUrl = win.location.pathname + win.location.hash;
			win.history.replaceState({}, document.title, cleanUrl);
		}
	};
})();
