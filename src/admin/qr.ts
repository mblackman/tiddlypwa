import { QRCode, QRErrorCorrectLevel } from '../../plugins/tiddlypwa/qrcode.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function renderQrSvgElement(text: string, margin = 3): SVGSVGElement {
	const qr = new QRCode(0, QRErrorCorrectLevel.M);
	qr.addData(text);
	qr.make();

	const count = qr.getModuleCount();
	const total = count + margin * 2;
	let pathD = '';
	for (let r = 0; r < count; r++) {
		for (let c = 0; c < count; c++) {
			if (qr.isDark(r, c)) {
				pathD += `M${c + margin},${r + margin}h1v1h-1z `;
			}
		}
	}

	const svg = document.createElementNS(SVG_NS, 'svg');
	svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
	svg.setAttribute('width', '208');
	svg.setAttribute('height', '208');
	svg.setAttribute('shape-rendering', 'crispEdges');
	svg.setAttribute('role', 'img');
	svg.setAttribute('aria-label', 'Pairing link QR code');
	svg.classList.add('qr-svg');

	const bg = document.createElementNS(SVG_NS, 'rect');
	bg.setAttribute('width', String(total));
	bg.setAttribute('height', String(total));
	bg.setAttribute('fill', '#ffffff');

	const path = document.createElementNS(SVG_NS, 'path');
	path.setAttribute('d', pathD.trim());
	path.setAttribute('fill', '#000000');

	svg.append(bg, path);
	return svg;
}
