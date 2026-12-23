/*\
title: $:/plugins/mblackman/tiddlypwa/macro-qrcode.js
type: application/javascript
module-type: macro

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	if (!$tw.browser) return;

	const { generateQRCodeSvg } = require('$:/plugins/mblackman/tiddlypwa/qrcode.js');

	exports.name = 'tiddlypwa-qrcode';
	exports.params = [
		{ name: 'text' },
		{ name: 'margin', default: '4' },
		{ name: 'ecLevel', default: 'M' },
	];

	/**
	 * Renders a QR code SVG string for the given text.
	 * @param {string} text - Content to encode in the QR code.
	 * @param {string} [margin] - Quiet zone margin in modules (parsed as base-10 integer, default 4).
	 * @param {string} [ecLevel] - Error correction level ('L', 'M', 'Q', or 'H'; default 'M').
	 * @returns {string} SVG markup or an error HTML snippet.
	 */
	exports.run = function (text, margin, ecLevel) {
		if (!text) return '';
		try {
			return generateQRCodeSvg(text, {
				margin: (margin !== undefined ? parseInt(margin, 10) : 4) || 4,
				ecLevel: ecLevel || 'M',
			});
		} catch (e) {
			const errMsg = e instanceof Error ? e.message : String(e);
			const msg = $tw.utils?.htmlEncode ? $tw.utils.htmlEncode(errMsg) : errMsg;
			return '<div class="tc-error">Failed to generate QR code: ' + msg + '</div>';
		}
	};
})();
