/*\
title: $:/themes/nico/notebook-mobile/js/notebookSidebarNav.js
type: application/javascript
module-type: global

Closes the notebook sidebar on mobile when navigating

\*/
(function () {
	/*jslint node: true, browser: true */
	/*global $tw: false */
	'use strict';

	/**
	 * Returns whether the mobile bottom bar is currently visible.
	 * @returns {boolean} True when the mobile layout bottom bar is rendered.
	 */
	const isOnMobile = () => {
		const bottombar = document.querySelector('.nc-bottombar');
		return Boolean(bottombar && bottombar.getClientRects().length > 0);
	};

	/**
	 * Closes the Notebook theme sidebar.
	 * @returns {void}
	 */
	const closeSidebar = () => {
		$tw.wiki.setText('$:/state/notebook-sidebar', 'text', undefined, 'no');
	};

	/**
	 * Closes the Notebook sidebar only when running in mobile layout.
	 * @returns {void}
	 */
	const closeSidebarOnMobile = () => {
		if (isOnMobile()) {
			closeSidebar();
		}
	};

	/**
	 * Registers the navigation hook to auto-close the mobile sidebar.
	 * @returns {void}
	 */
	const setup = () => {
		$tw.hooks.addHook('th-navigating', function (event) {
			closeSidebarOnMobile();
			return event;
		});
	};

	setup();

	exports.closeNotebookSidebar = closeSidebar;
})();
