/*\
title: $:/plugins/mblackman/tiddlypwa/share_link.js
type: application/javascript
module-type: library

Zero-Knowledge Single-Tiddler Read-Only Sharing (RFC-04).
Client-side snapshot encryption with fragment-only AES-GCM-256 key (#k=),
AAD bound to shareId, shareMetaKey owner metadata encryption, 4 MiB cap,
and allowlist HTML sanitization.

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function (root) {
	'use strict';

	const utfenc = new TextEncoder();
	const utfdec = new TextDecoder('utf-8');

	const SHARE_MAX_CIPHERTEXT_BYTES = 4 * 1024 * 1024; // 4 MiB
	const SHARE_AAD_PREFIX = 'tiddlypwa:share:v1:';
	const SHARE_META_AAD = 'tiddlypwa:share-meta:v1';
	const SHARE_META_HKDF_SALT = 'tiddly.pwa.shares';
	const SHARE_DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
	const SHARE_MIN_TTL_SECONDS = 300; // 5 minutes
	const SHARE_MAX_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
	const SHARE_IV_BYTES = 12;
	const SHARE_KEY_BYTES = 32;
	const SHARE_ID_BYTES = 16;
	const SHARE_PAD_BLOCK_BYTES = 256;
	const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
	const SHARE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

	const ALLOWED_TAGS = new Set([
		'h1',
		'h2',
		'h3',
		'h4',
		'h5',
		'h6',
		'p',
		'br',
		'hr',
		'div',
		'span',
		'blockquote',
		'pre',
		'code',
		'ul',
		'ol',
		'li',
		'dl',
		'dt',
		'dd',
		'table',
		'thead',
		'tbody',
		'tfoot',
		'tr',
		'th',
		'td',
		'strong',
		'b',
		'em',
		'i',
		'u',
		's',
		'del',
		'ins',
		'mark',
		'sub',
		'sup',
		'small',
		'abbr',
		'a',
		'img',
		'figure',
		'figcaption',
		'details',
		'summary',
		'kbd',
		'samp',
		'var',
		'cite',
		'q',
		'time',
	]);

	const VOID_TAGS = new Set(['br', 'hr', 'img']);

	const DROP_SUBTREE_TAGS = new Set([
		'script',
		'style',
		'iframe',
		'frame',
		'frameset',
		'object',
		'embed',
		'applet',
		'form',
		'input',
		'button',
		'select',
		'textarea',
		'meta',
		'link',
		'base',
		'title',
		'head',
		'svg',
		'math',
		'template',
		'noscript',
		'audio',
		'video',
		'source',
		'track',
		'canvas',
		'portal',
	]);

	/** @type {Record<string, Set<string>>} */
	const ALLOWED_ATTRS = {
		'*': new Set(['title', 'lang', 'dir']),
		a: new Set(['href', 'title']),
		img: new Set(['src', 'alt', 'title', 'width', 'height']),
		th: new Set(['colspan', 'rowspan', 'scope']),
		td: new Set(['colspan', 'rowspan', 'scope']),
		ol: new Set(['start', 'type']),
		time: new Set(['datetime']),
		details: new Set(['open']),
		abbr: new Set(['title']),
	};

	const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;

	/**
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} data
	 * @returns {Uint8Array<ArrayBuffer>}
	 */
	function toUint8(data) {
		if (data instanceof Uint8Array) return /** @type {Uint8Array<ArrayBuffer>} */ (data);
		if (ArrayBuffer.isView(data)) {
			return /** @type {Uint8Array<ArrayBuffer>} */ (new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
		}
		if (data instanceof ArrayBuffer) return new Uint8Array(data);
		throw new TypeError('Expected binary ArrayBuffer or ArrayBufferView');
	}

	/**
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} data
	 * @returns {string}
	 */
	function b64enc(data) {
		const bytes = toUint8(data);
		const CHUNK = 0x8000;
		let bin = '';
		for (let i = 0; i < bytes.length; i += CHUNK) {
			bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
		}
		return btoa(bin);
	}

	/**
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} data
	 * @returns {string}
	 */
	function b64urlEnc(data) {
		return b64enc(data).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	}

	/**
	 * @param {string} input
	 * @returns {Uint8Array<ArrayBuffer>}
	 */
	function b64dec(input) {
		const norm = String(input || '').replace(/-/g, '+').replace(/_/g, '/');
		const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
		const bin = atob(padded);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	}

	/**
	 * @param {unknown} value
	 * @returns {string}
	 */
	function escapeHtmlAttr(value) {
		return String(value || '')
			.replace(/&/g, '&amp;')
			.replace(/"/g, '&quot;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;');
	}

	/**
	 * @param {unknown} url
	 * @param {boolean} isImage
	 * @returns {string | null}
	 */
	function sanitizeUrl(url, isImage) {
		const trimmed = String(url || '').trim();
		if (!trimmed) return null;
		if (isImage) {
			return SAFE_DATA_IMAGE_RE.test(trimmed) ? trimmed : null;
		}
		if (trimmed.startsWith('#')) return trimmed;
		try {
			const parsed = new URL(trimmed, 'https://invalid.local');
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
				return trimmed;
			}
		} catch (_e) {
			return null;
		}
		return null;
	}

	/**
	 * Pure-JS allowlist HTML sanitizer fallback for non-DOM environments (e.g. unit tests).
	 * @param {string} rawHtml
	 * @returns {string}
	 */
	function sanitizeHtmlFallback(rawHtml) {
		let input = String(rawHtml || '');
		// Remove HTML comments.
		input = input.replace(/<!--[\s\S]*?-->/g, '');
		// Remove forbidden tags and their entire subtrees (iteratively to prevent nesting tricks).
		const dropTagList = Array.from(DROP_SUBTREE_TAGS).join('|');
		const pairedDropRe = new RegExp(`<(${dropTagList})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, 'gi');
		const singleDropRe = new RegExp(`<\\/?(${dropTagList})\\b[^>]*\\/?>`, 'gi');
		let prev = '';
		while (prev !== input) {
			prev = input;
			input = input.replace(pairedDropRe, '');
		}
		input = input.replace(singleDropRe, '');

		// Filter remaining tags and attributes against the strict allowlist.
		return input.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g, (_match, slash, rawTag, rawAttrs) => {
			const tag = rawTag.toLowerCase();
			if (!ALLOWED_TAGS.has(tag)) return '';
			if (slash) {
				return VOID_TAGS.has(tag) ? '' : `</${tag}>`;
			}
			const globalAllowed = ALLOWED_ATTRS['*'];
			const tagAllowed = ALLOWED_ATTRS[tag] || null;
			const keptAttrs = [];
			let hasSafeHref = false;
			const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
			let attrMatch;
			while ((attrMatch = attrRe.exec(rawAttrs || '')) !== null) {
				const name = attrMatch[1].toLowerCase();
				const rawVal = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
				if (name.startsWith('on')) continue;
				if (!globalAllowed.has(name) && (!tagAllowed || !tagAllowed.has(name))) continue;
				if (tag === 'a' && name === 'href') {
					const safeHref = sanitizeUrl(rawVal, false);
					if (safeHref) {
						keptAttrs.push(`href="${escapeHtmlAttr(safeHref)}"`);
						hasSafeHref = true;
					}
					continue;
				}
				if (tag === 'img' && name === 'src') {
					const safeSrc = sanitizeUrl(rawVal, true);
					if (safeSrc) {
						keptAttrs.push(`src="${escapeHtmlAttr(safeSrc)}"`);
					}
					continue;
				}
				keptAttrs.push(`${name}="${escapeHtmlAttr(rawVal)}"`);
			}
			if (tag === 'a' && hasSafeHref) {
				keptAttrs.push('target="_blank"');
				keptAttrs.push('rel="noopener noreferrer"');
			}
			const attrStr = keptAttrs.length > 0 ? ' ' + keptAttrs.join(' ') : '';
			return `<${tag}${attrStr}>`;
		});
	}

	/**
	 * @param {Node} node
	 * @param {Document} outDoc
	 * @returns {Node | null}
	 */
	function sanitizeDomNode(node, outDoc) {
		if (node.nodeType === 3) {
			return outDoc.createTextNode(node.nodeValue || '');
		}
		if (node.nodeType !== 1) return null;
		const element = /** @type {Element} */ (node);
		const tag = element.tagName.toLowerCase();
		if (DROP_SUBTREE_TAGS.has(tag)) return null;
		if (!ALLOWED_TAGS.has(tag)) {
			const frag = outDoc.createDocumentFragment();
			for (const child of Array.from(element.childNodes)) {
				const cleanChild = sanitizeDomNode(child, outDoc);
				if (cleanChild) frag.appendChild(cleanChild);
			}
			return frag;
		}
		const el = outDoc.createElement(tag);
		const globalAllowed = ALLOWED_ATTRS['*'];
		const tagAllowed = ALLOWED_ATTRS[tag] || null;
		for (const attr of Array.from(element.attributes)) {
			const name = attr.name.toLowerCase();
			if (name.startsWith('on')) continue;
			if (!globalAllowed.has(name) && (!tagAllowed || !tagAllowed.has(name))) continue;
			if (tag === 'a' && name === 'href') {
				const safeHref = sanitizeUrl(attr.value, false);
				if (safeHref) el.setAttribute('href', safeHref);
				continue;
			}
			if (tag === 'img' && name === 'src') {
				const safeSrc = sanitizeUrl(attr.value, true);
				if (safeSrc) el.setAttribute('src', safeSrc);
				continue;
			}
			el.setAttribute(name, attr.value);
		}
		if (tag === 'a' && el.hasAttribute('href')) {
			el.setAttribute('target', '_blank');
			el.setAttribute('rel', 'noopener noreferrer');
		}
		for (const child of Array.from(element.childNodes)) {
			const cleanChild = sanitizeDomNode(child, outDoc);
			if (cleanChild) el.appendChild(cleanChild);
		}
		return el;
	}

	/**
	 * Sanitizes rendered tiddler HTML using a strict allowlist.
	 * Uses DOMParser in browsers and a pure-JS allowlist sanitizer in non-DOM runtimes.
	 * @param {string} rawHtml
	 * @returns {string}
	 */
	function sanitizeShareHtml(rawHtml) {
		const str = String(rawHtml || '');
		if (typeof DOMParser !== 'undefined' && typeof document !== 'undefined' && document.implementation) {
			const parser = new DOMParser();
			const parsed = parser.parseFromString(str, 'text/html');
			const outDoc = document.implementation.createHTMLDocument('');
			const container = outDoc.createElement('div');
			for (const child of Array.from(parsed.body.childNodes)) {
				const clean = sanitizeDomNode(child, outDoc);
				if (clean) container.appendChild(clean);
			}
			return container.innerHTML;
		}
		return sanitizeHtmlFallback(str);
	}

	function generateShareId() {
		const bytes = new Uint8Array(SHARE_ID_BYTES);
		crypto.getRandomValues(bytes);
		return b64urlEnc(bytes);
	}

	function generateShareKey() {
		const keyBytes = new Uint8Array(SHARE_KEY_BYTES);
		crypto.getRandomValues(keyBytes);
		return { keyBytes, keyB64Url: b64urlEnc(keyBytes) };
	}

	/**
	 * @param {string} shareId
	 * @returns {Uint8Array<ArrayBuffer>}
	 */
	function buildShareAad(shareId) {
		if (typeof shareId !== 'string' || !SHARE_ID_RE.test(shareId)) {
			throw new Error('Invalid shareId for AAD binding');
		}
		return /** @type {Uint8Array<ArrayBuffer>} */ (utfenc.encode(SHARE_AAD_PREFIX + shareId));
	}

	/**
	 * Derives the owner's `shareMetaKey` (AES-GCM-256) from `basebits` (Uint8Array)
	 * or an already-imported HKDF `basekey` (CryptoKey), using HKDF salt `tiddly.pwa.shares`.
	 * @param {Uint8Array | ArrayBuffer | CryptoKey} basebitsOrKey
	 * @returns {Promise<CryptoKey>}
	 */
	async function deriveShareMetaKey(basebitsOrKey) {
		/** @type {CryptoKey} */
		let hkdfKey;
		if (
			basebitsOrKey instanceof Uint8Array || ArrayBuffer.isView(basebitsOrKey) || basebitsOrKey instanceof ArrayBuffer
		) {
			hkdfKey = await crypto.subtle.importKey('raw', toUint8(basebitsOrKey), { name: 'HKDF' }, false, ['deriveKey']);
		} else {
			hkdfKey = basebitsOrKey;
		}
		return crypto.subtle.deriveKey(
			{
				name: 'HKDF',
				hash: 'SHA-256',
				salt: utfenc.encode(SHARE_META_HKDF_SALT),
				info: new Uint8Array(),
			},
			hkdfKey,
			{ name: 'AES-GCM', length: 256 },
			false,
			['encrypt', 'decrypt'],
		);
	}

	/**
	 * Encodes a UTF-8 JSON string into TiddlyPWA's 5-byte framed, 256-byte padded format
	 * with optional gzip compression for payloads > 512 bytes.
	 * @param {string} jsonStr
	 * @param {boolean} [compress=true]
	 * @returns {Promise<Uint8Array<ArrayBuffer>>}
	 */
	async function encodeSnapshotPayload(jsonStr, compress = true) {
		let flags = 0;
		let bodyBytes;
		if (compress && jsonStr.length > 512 && typeof CompressionStream !== 'undefined') {
			flags |= 1 << 1;
			const stream = new Blob([jsonStr]).stream().pipeThrough(new CompressionStream('gzip'));
			const reader = stream.getReader();
			const chunks = [];
			let total = 0;
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					chunks.push(value);
					total += value.byteLength;
				}
			} finally {
				reader.releaseLock();
			}
			bodyBytes = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				bodyBytes.set(chunk, offset);
				offset += chunk.byteLength;
			}
		} else {
			bodyBytes = utfenc.encode(jsonStr);
		}
		const rawLen = 5 + bodyBytes.byteLength;
		const rem = rawLen % SHARE_PAD_BLOCK_BYTES;
		const paddedLen = rem === 0 ? rawLen : rawLen + (SHARE_PAD_BLOCK_BYTES - rem);
		const out = new Uint8Array(paddedLen);
		const dw = new DataView(out.buffer);
		dw.setUint8(0, flags);
		dw.setUint32(1, bodyBytes.byteLength);
		out.set(bodyBytes, 5);
		return out;
	}

	/**
	 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} bytes
	 * @returns {Promise<string>}
	 */
	async function decodeSnapshotPayload(bytes) {
		const u8 = toUint8(bytes);
		if (u8.byteLength >= 5 && (u8[0] === 0 || u8[0] === 2)) {
			const dw = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
			const flags = dw.getUint8(0);
			const bodyLen = dw.getUint32(1);
			if (5 + bodyLen <= u8.byteLength) {
				const body = u8.subarray(5, 5 + bodyLen);
				if (flags & (1 << 1)) {
					const decoder = new TextDecoder('utf-8');
					const stream = new Blob([/** @type {Uint8Array<ArrayBuffer>} */ (body)]).stream().pipeThrough(
						new DecompressionStream('gzip'),
					);
					const reader = stream.getReader();
					let total = 0;
					let text = '';
					try {
						while (true) {
							const { done, value } = await reader.read();
							if (done) break;
							total += value.byteLength;
							if (total > MAX_DECOMPRESSED_BYTES) {
								await reader.cancel().catch(() => {});
								throw new Error('Decompressed share payload exceeds maximum size');
							}
							text += decoder.decode(value, { stream: true });
						}
						text += decoder.decode();
					} finally {
						reader.releaseLock();
					}
					return text;
				}
				return utfdec.decode(body);
			}
		}
		return utfdec.decode(u8);
	}

	/**
	 * Builds a sanitized read-only tiddler snapshot object.
	 * Tags are excluded by default unless `options.includeTags` is true.
	 * @param {{ fields?: Record<string, unknown> } | Record<string, unknown> | null | undefined} tiddlerFields
	 * @param {{ renderedHtml?: string, wiki?: { renderTiddler?: (type: string, title: string) => string }, includeTags?: boolean }} [options]
	 * @returns {{ v: number, title: string, html: string, text: string, type: string, created: string | null, modified: string | null, tags?: string[] }}
	 */
	function buildTiddlerSnapshot(tiddlerFields, options) {
		const opts = options || {};
		const fields = /** @type {Record<string, unknown>} */ (
			tiddlerFields && typeof tiddlerFields === 'object' && 'fields' in tiddlerFields && tiddlerFields.fields
				? tiddlerFields.fields
				: (tiddlerFields || {})
		);
		const title = typeof fields.title === 'string' ? fields.title : 'Untitled';
		const text = typeof fields.text === 'string' ? fields.text : '';
		const type = typeof fields.type === 'string' && fields.type ? fields.type : 'text/vnd.tiddlywiki';
		const created = fields.created instanceof Date
			? fields.created.toISOString()
			: (typeof fields.created === 'string' ? fields.created : null);
		const modified = fields.modified instanceof Date
			? fields.modified.toISOString()
			: (typeof fields.modified === 'string' ? fields.modified : null);

		let rawHtml = typeof opts.renderedHtml === 'string' ? opts.renderedHtml : '';
		if (!rawHtml && opts.wiki && typeof opts.wiki.renderTiddler === 'function' && title) {
			try {
				rawHtml = opts.wiki.renderTiddler('text/html', title);
			} catch (_e) {
				rawHtml = '';
			}
		}

		/** @type {{ v: number, title: string, html: string, text: string, type: string, created: string | null, modified: string | null, tags?: string[] }} */
		const snapshot = {
			v: 1,
			title,
			html: rawHtml ? sanitizeShareHtml(rawHtml) : '',
			text,
			type,
			created,
			modified,
		};

		if (opts.includeTags && Array.isArray(fields.tags)) {
			snapshot.tags = fields.tags.filter((/** @type {unknown} */ t) => typeof t === 'string' && t.length > 0);
		}
		return snapshot;
	}

	/**
	 * Encrypts a tiddler snapshot with an ephemeral 256-bit AES-GCM key and AAD bound to `shareId`.
	 * Enforces the 4 MiB ciphertext size cap.
	 * @param {{
	 *   shareId?: string,
	 *   keyBytes?: Uint8Array | ArrayBuffer | ArrayBufferView,
	 *   snapshot?: unknown,
	 *   compress?: boolean,
	 *   maxCiphertextBytes?: number,
	 * }} [params]
	 */
	async function encryptShareSnapshot(params) {
		const opts = params || {};
		const shareId = opts.shareId || generateShareId();
		const aad = buildShareAad(shareId);
		const keyMaterial = opts.keyBytes
			? { keyBytes: toUint8(opts.keyBytes), keyB64Url: b64urlEnc(toUint8(opts.keyBytes)) }
			: generateShareKey();
		if (keyMaterial.keyBytes.byteLength !== SHARE_KEY_BYTES) {
			throw new Error('Share key must be 32 bytes (256 bits)');
		}

		const jsonStr = JSON.stringify(opts.snapshot || {});
		const framed = await encodeSnapshotPayload(jsonStr, opts.compress !== false);
		const iv = new Uint8Array(SHARE_IV_BYTES);
		crypto.getRandomValues(iv);

		const cryptoKey = await crypto.subtle.importKey(
			'raw',
			keyMaterial.keyBytes,
			{ name: 'AES-GCM' },
			false,
			['encrypt'],
		);
		const ctBuf = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv, additionalData: aad },
			cryptoKey,
			framed,
		);
		const ct = new Uint8Array(ctBuf);
		const maxBytes = typeof opts.maxCiphertextBytes === 'number' ? opts.maxCiphertextBytes : SHARE_MAX_CIPHERTEXT_BYTES;
		if (ct.byteLength > maxBytes) {
			const err =
				/** @type {Error & { code?: string }} */ (new Error(`Encrypted share exceeds ${maxBytes} byte limit`));
			err.code = 'ETOOLARGE';
			throw err;
		}

		return {
			shareId,
			iv,
			ct,
			ivB64: b64enc(iv),
			ctB64: b64enc(ct),
			keyB64Url: keyMaterial.keyB64Url,
			sizeBytes: ct.byteLength,
		};
	}

	/**
	 * Decrypts a share snapshot using `keyB64Url` and AAD bound to `shareId`.
	 * @param {{
	 *   shareId: string,
	 *   keyB64Url?: string,
	 *   keyBytes?: Uint8Array | ArrayBuffer | ArrayBufferView,
	 *   iv: string | Uint8Array | ArrayBuffer | ArrayBufferView,
	 *   ct: string | Uint8Array | ArrayBuffer | ArrayBufferView,
	 * }} params
	 */
	async function decryptShareSnapshot(params) {
		const opts = params || {};
		const aad = buildShareAad(opts.shareId);
		const keyBytes = typeof opts.keyB64Url === 'string'
			? b64dec(opts.keyB64Url)
			: toUint8(/** @type {Uint8Array | ArrayBuffer | ArrayBufferView} */ (opts.keyBytes));
		if (keyBytes.byteLength !== SHARE_KEY_BYTES) {
			throw new Error('Invalid share key length');
		}
		const iv = typeof opts.iv === 'string' ? b64dec(opts.iv) : toUint8(opts.iv);
		const ct = typeof opts.ct === 'string' ? b64dec(opts.ct) : toUint8(opts.ct);
		const cryptoKey = await crypto.subtle.importKey(
			'raw',
			keyBytes,
			{ name: 'AES-GCM' },
			false,
			['decrypt'],
		);
		const plainBuf = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv, additionalData: aad },
			cryptoKey,
			ct,
		);
		const plainStr = await decodeSnapshotPayload(new Uint8Array(plainBuf));
		return JSON.parse(plainStr);
	}

	/**
	 * Encrypts owner-only share list metadata (`title`, `createdAt`, `expiresAt`, `maxViews`)
	 * using `shareMetaKey`.
	 * @param {CryptoKey} shareMetaKey
	 * @param {{ title?: string, createdAt?: number, expiresAt?: number | null, maxViews?: number | null } | null | undefined} meta
	 */
	async function encryptOwnerShareMeta(shareMetaKey, meta) {
		const payload = {
			title: typeof meta?.title === 'string' ? meta.title : 'Untitled',
			createdAt: typeof meta?.createdAt === 'number' ? meta.createdAt : Date.now(),
			expiresAt: typeof meta?.expiresAt === 'number' ? meta.expiresAt : null,
			maxViews: typeof meta?.maxViews === 'number' ? meta.maxViews : null,
		};
		const iv = new Uint8Array(SHARE_IV_BYTES);
		crypto.getRandomValues(iv);
		const ctBuf = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv, additionalData: utfenc.encode(SHARE_META_AAD) },
			shareMetaKey,
			utfenc.encode(JSON.stringify(payload)),
		);
		const ct = new Uint8Array(ctBuf);
		return {
			iv,
			ct,
			ivB64: b64enc(iv),
			ctB64: b64enc(ct),
		};
	}

	/**
	 * Decrypts owner-only share list metadata using `shareMetaKey`.
	 * @param {CryptoKey} shareMetaKey
	 * @param {string | Uint8Array | ArrayBuffer | ArrayBufferView} ivInput
	 * @param {string | Uint8Array | ArrayBuffer | ArrayBufferView} ctInput
	 */
	async function decryptOwnerShareMeta(shareMetaKey, ivInput, ctInput) {
		const iv = typeof ivInput === 'string' ? b64dec(ivInput) : toUint8(ivInput);
		const ct = typeof ctInput === 'string' ? b64dec(ctInput) : toUint8(ctInput);
		const plainBuf = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv, additionalData: utfenc.encode(SHARE_META_AAD) },
			shareMetaKey,
			ct,
		);
		return JSON.parse(utfdec.decode(plainBuf));
	}

	/**
	 * @param {string} baseUrl
	 * @param {string} shareId
	 * @param {string} keyB64Url
	 * @returns {string}
	 */
	function buildShareUrl(baseUrl, shareId, keyB64Url) {
		if (!SHARE_ID_RE.test(shareId)) {
			throw new Error('Invalid shareId');
		}
		const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
		return `${cleanBase}/s/${encodeURIComponent(shareId)}#k=${encodeURIComponent(keyB64Url)}`;
	}

	/**
	 * @param {string} hashStr
	 * @returns {string | null}
	 */
	function parseShareFragment(hashStr) {
		const raw = String(hashStr || '').replace(/^#/, '');
		if (!raw) return null;
		const params = new URLSearchParams(raw);
		const key = params.get('k');
		if (!key || !/^[A-Za-z0-9_-]{40,64}$/.test(key)) return null;
		return key;
	}

	/**
	 * High-level client RPC helper: encrypts a tiddler snapshot and uploads via `share_create`.
	 * @param {{
	 *   rpcRequest?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
	 *   snapshot?: { title?: string, [key: string]: unknown },
	 *   tiddler?: { fields?: Record<string, unknown> } | Record<string, unknown>,
	 *   wiki?: { renderTiddler?: (type: string, title: string) => string },
	 *   renderedHtml?: string,
	 *   includeTags?: boolean,
	 *   ttlSeconds?: number,
	 *   maxViews?: number | null,
	 *   shareId?: string,
	 *   compress?: boolean,
	 *   shareMetaKey?: CryptoKey,
	 *   baseUrl?: string,
	 * }} [options]
	 */
	async function createShareLink(options) {
		const opts = options || {};
		if (typeof opts.rpcRequest !== 'function') {
			throw new TypeError('createShareLink requires options.rpcRequest');
		}
		const snapshot = opts.snapshot || buildTiddlerSnapshot(opts.tiddler, {
			wiki: opts.wiki,
			renderedHtml: opts.renderedHtml,
			includeTags: Boolean(opts.includeTags),
		});
		const ttlSeconds = typeof opts.ttlSeconds === 'number' ? opts.ttlSeconds : SHARE_DEFAULT_TTL_SECONDS;
		const maxViews = opts.maxViews ?? null;
		const encrypted = await encryptShareSnapshot({
			shareId: opts.shareId,
			snapshot,
			compress: opts.compress !== false,
		});

		let ownerMetaIv = null;
		let ownerMetaCt = null;
		if (opts.shareMetaKey) {
			const nowMs = Date.now();
			const encMeta = await encryptOwnerShareMeta(opts.shareMetaKey, {
				title: snapshot.title,
				createdAt: nowMs,
				expiresAt: nowMs + ttlSeconds * 1000,
				maxViews,
			});
			ownerMetaIv = encMeta.ivB64;
			ownerMetaCt = encMeta.ctB64;
		}

		const resp = await opts.rpcRequest({
			op: 'share_create',
			shareId: encrypted.shareId,
			iv: encrypted.ivB64,
			ct: encrypted.ctB64,
			ownerMetaIv,
			ownerMetaCt,
			ttlSeconds,
			maxViews,
		});

		const shareUrl = opts.baseUrl
			? buildShareUrl(opts.baseUrl, encrypted.shareId, encrypted.keyB64Url)
			: `/s/${encodeURIComponent(encrypted.shareId)}#k=${encodeURIComponent(encrypted.keyB64Url)}`;

		return {
			shareId: encrypted.shareId,
			keyB64Url: encrypted.keyB64Url,
			shareUrl,
			sizeBytes: encrypted.sizeBytes,
			expiresAt: resp?.expiresAt ?? (Date.now() + ttlSeconds * 1000),
			maxViews,
		};
	}

	/**
	 * High-level client RPC helper: lists active shares and decrypts owner metadata locally.
	 * @param {{
	 *   rpcRequest?: (payload: Record<string, unknown>) => Promise<{ shares?: Array<Record<string, unknown>> }>,
	 *   shareMetaKey?: CryptoKey,
	 * }} [options]
	 */
	async function listShareLinks(options) {
		const opts = options || {};
		if (typeof opts.rpcRequest !== 'function') {
			throw new TypeError('listShareLinks requires options.rpcRequest');
		}
		const resp = await opts.rpcRequest({ op: 'share_list' });
		const rawShares = Array.isArray(resp?.shares) ? resp.shares : [];
		const out = [];
		for (const item of rawShares) {
			let meta = null;
			if (
				opts.shareMetaKey && typeof item.ownerMetaIv === 'string' && typeof item.ownerMetaCt === 'string' &&
				item.ownerMetaIv && item.ownerMetaCt
			) {
				try {
					meta = await decryptOwnerShareMeta(opts.shareMetaKey, item.ownerMetaIv, item.ownerMetaCt);
				} catch (_e) {
					meta = null;
				}
			}
			out.push({
				shareId: item.shareId,
				title: meta?.title ?? '(Encrypted)',
				createdAt: item.createdAt,
				expiresAt: item.expiresAt,
				maxViews: item.maxViews ?? null,
				viewCount: item.viewCount ?? 0,
				sizeBytes: item.sizeBytes ?? null,
			});
		}
		return out;
	}

	/**
	 * High-level client RPC helper: revokes a shared link on the server.
	 * @param {{
	 *   rpcRequest?: (payload: Record<string, unknown>) => Promise<unknown>,
	 *   shareId?: string,
	 * }} [options]
	 */
	async function revokeShareLink(options) {
		const opts = options || {};
		if (typeof opts.rpcRequest !== 'function') {
			throw new TypeError('revokeShareLink requires options.rpcRequest');
		}
		return await opts.rpcRequest({
			op: 'share_revoke',
			shareId: opts.shareId,
		});
	}

	const exported = {
		SHARE_MAX_CIPHERTEXT_BYTES,
		SHARE_AAD_PREFIX,
		SHARE_META_AAD,
		SHARE_META_HKDF_SALT,
		SHARE_DEFAULT_TTL_SECONDS,
		SHARE_MIN_TTL_SECONDS,
		SHARE_MAX_TTL_SECONDS,
		SHARE_IV_BYTES,
		SHARE_KEY_BYTES,
		SHARE_ID_BYTES,
		b64enc,
		b64urlEnc,
		b64dec,
		generateShareId,
		generateShareKey,
		buildShareAad,
		deriveShareMetaKey,
		sanitizeShareHtml,
		encodeSnapshotPayload,
		decodeSnapshotPayload,
		buildTiddlerSnapshot,
		encryptShareSnapshot,
		decryptShareSnapshot,
		encryptOwnerShareMeta,
		decryptOwnerShareMeta,
		buildShareUrl,
		parseShareFragment,
		createShareLink,
		listShareLinks,
		revokeShareLink,
	};

	if (typeof module !== 'undefined' && module.exports) {
		module.exports = exported;
	}
	if (root) {
		root.TiddlyPWAShareLink = exported;
	}
})(typeof globalThis !== 'undefined' ? globalThis : self);
