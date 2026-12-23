/*\
title: $:/plugins/mblackman/tiddlypwa/share-target.js
type: application/javascript
module-type: startup

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	exports.name = 'tiddlypwa-share-target';
	exports.platforms = ['browser'];
	exports.after = ['story'];
	exports.synchronous = true;

	const CONFIG_MODE = '$:/config/TiddlyPWA/Capture/Mode';
	const CONFIG_DEFAULT_TAGS = '$:/config/TiddlyPWA/Capture/DefaultTags';
	const CONFIG_TITLE_TEMPLATE = '$:/config/TiddlyPWA/Capture/TitleTemplate';
	const CONFIG_JOURNAL_FORMAT = '$:/config/TiddlyPWA/Capture/JournalFormat';
	const CONFIG_ALLOW_LOCKED = '$:/config/TiddlyPWA/Capture/AllowLockedCapture';

	const DEFAULT_MODE = 'inbox-tiddler';
	const DEFAULT_TAGS_TEXT = 'Inbox Shared';
	const DEFAULT_TITLE_TEMPLATE = 'Shared/YYYY-0MM-0DD 0hh:0mm:0ss';
	const DEFAULT_JOURNAL_FORMAT = 'YYYY-0MM-0DD';

	/**
	 * Parses a TiddlyWiki space/bracket tag list string into an array of tag strings.
	 * @param {string | string[] | undefined} raw
	 * @returns {string[]}
	 */
	function parseTagList(raw) {
		if (Array.isArray(raw)) {
			return raw.map((t) => String(t).trim()).filter(Boolean);
		}
		if (typeof raw !== 'string' || !raw.trim()) return [];
		if (typeof $tw !== 'undefined' && $tw.utils && typeof $tw.utils.parseStringArray === 'function') {
			return $tw.utils.parseStringArray(raw) || [];
		}
		const tags = [];
		const re = /\[\[([^\]]+)\]\]|(\S+)/g;
		let match;
		while ((match = re.exec(raw)) !== null) {
			const val = (match[1] || match[2] || '').trim();
			if (val) tags.push(val);
		}
		return tags;
	}

	/**
	 * @typedef {Object} WikiLike
	 * @property {(title: string, defaultText?: string) => string | undefined} [getTiddlerText]
	 * @property {(title: string) => { fields?: Record<string, unknown> } | Record<string, unknown> | null | undefined} [getTiddler]
	 * @property {(tiddler: $tw.Tiddler | Record<string, unknown>) => void} [addTiddler]
	 * @property {(baseTitle: string) => string} [generateNewTitle]
	 */

	/**
	 * Formats a Date using `$tw.utils.formatDateString` with an ISO-like fallback.
	 * @param {Date} date
	 * @param {string} template
	 * @returns {string}
	 */
	function formatDate(date, template) {
		if (typeof $tw !== 'undefined' && $tw.utils && typeof $tw.utils.formatDateString === 'function') {
			return $tw.utils.formatDateString(date, template);
		}
		/** @param {number} n */
		const pad = (n) => String(n).padStart(2, '0');
		return template
			.replace(/YYYY/g, String(date.getFullYear()))
			.replace(/0MM/g, pad(date.getMonth() + 1))
			.replace(/0DD/g, pad(date.getDate()))
			.replace(/0hh/g, pad(date.getHours()))
			.replace(/0mm/g, pad(date.getMinutes()))
			.replace(/0ss/g, pad(date.getSeconds()));
	}

	/**
	 * Reads capture routing configuration tiddlers from a wiki instance.
	 * @param {WikiLike | null | undefined} wiki
	 * @returns {{ mode: 'inbox-tiddler' | 'append-journal', defaultTags: string[], titleTemplate: string, journalFormat: string, journalTags: string[], allowLockedCapture: boolean }}
	 */
	function readCaptureConfig(wiki) {
		/**
		 * @param {string} title
		 * @param {string} fallback
		 * @returns {string}
		 */
		const getText = (title, fallback) => {
			if (wiki && typeof wiki.getTiddlerText === 'function') {
				const val = wiki.getTiddlerText(title);
				if (typeof val === 'string' && val.trim().length > 0) return val.trim();
			}
			return fallback;
		};
		const rawMode = getText(CONFIG_MODE, DEFAULT_MODE);
		const mode = rawMode === 'append-journal' ? 'append-journal' : 'inbox-tiddler';
		const defaultTags = parseTagList(getText(CONFIG_DEFAULT_TAGS, DEFAULT_TAGS_TEXT));
		const titleTemplate = getText(CONFIG_TITLE_TEMPLATE, DEFAULT_TITLE_TEMPLATE);
		const journalFormat = getText(CONFIG_JOURNAL_FORMAT, getText('$:/config/NewJournal/Title', DEFAULT_JOURNAL_FORMAT));
		const journalTags = parseTagList(getText('$:/config/NewJournal/Tags', 'Journal'));
		const rawAllowLocked = getText(CONFIG_ALLOW_LOCKED, 'yes').toLowerCase();
		const allowLockedCapture = rawAllowLocked !== 'no' && rawAllowLocked !== 'false' && rawAllowLocked !== '0';
		return {
			mode,
			defaultTags,
			titleTemplate,
			journalFormat,
			journalTags,
			allowLockedCapture,
		};
	}

	/**
	 * Extracts zero-knowledge client-side URL metadata (domain & normalized URL) without network calls.
	 * @param {string | undefined} rawUrl
	 * @returns {{ url?: string, domain?: string }}
	 */
	function extractUrlMetadata(rawUrl) {
		if (typeof rawUrl !== 'string' || !rawUrl.trim()) return {};
		const trimmed = rawUrl.trim();
		try {
			const parsed = new URL(trimmed);
			const domain = parsed.hostname.replace(/^www\./i, '');
			return { url: parsed.href, domain };
		} catch (_e) {
			return { url: trimmed };
		}
	}

	/**
	 * Determines whether a MIME type should be stored as a binary attachment via `registerBinaryBlob`.
	 * @param {string} mimeType
	 * @returns {boolean}
	 */
	function isBinaryMimeType(mimeType) {
		if (!mimeType) return true;
		const lower = mimeType.toLowerCase();
		if (lower.startsWith('image/') || lower.startsWith('audio/') || lower.startsWith('video/')) return true;
		if (lower === 'application/pdf' || lower === 'application/octet-stream') return true;
		return !lower.startsWith('text/') && lower !== 'application/json' && lower !== 'application/x-tiddler';
	}

	/**
	 * Encodes a Uint8Array as base64 (fallback when registerBinaryBlob is unavailable).
	 * @param {Uint8Array} bytes
	 * @returns {string}
	 */
	function bytesToBase64(bytes) {
		let bin = '';
		const chunkSize = 0x8000;
		for (let i = 0; i < bytes.length; i += chunkSize) {
			bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
		}
		return btoa(bin);
	}

	/**
	 * Extracts raw bytes from a staged file descriptor.
	 * @param {{ data?: Uint8Array | ArrayBuffer, blob?: Blob }} file
	 * @returns {Promise<Uint8Array>}
	 */
	async function extractFileBytes(file) {
		if (file.data instanceof Uint8Array) return file.data;
		if (file.data instanceof ArrayBuffer) return new Uint8Array(file.data);
		if (file.blob && typeof file.blob.arrayBuffer === 'function') {
			return new Uint8Array(await file.blob.arrayBuffer());
		}
		return new Uint8Array(0);
	}

	/**
	 * Resolves the capture_store module from TiddlyWiki require or globalThis.
	 * @returns {Record<string, unknown> | null}
	 */
	function getCaptureStore() {
		if (typeof globalThis !== 'undefined' && globalThis.TiddlyPWACaptureStore) {
			return globalThis.TiddlyPWACaptureStore;
		}
		if (typeof require === 'function') {
			try {
				return require('$:/plugins/mblackman/tiddlypwa/capture_store.js');
			} catch (_e) {
				// Not available
			}
		}
		return null;
	}

	/**
	 * Generates a unique tiddler title using `$tw.wiki.generateNewTitle` when available.
	 * @param {WikiLike | null | undefined} wiki
	 * @param {string} baseTitle
	 * @returns {string}
	 */
	function uniqueTitle(wiki, baseTitle) {
		if (wiki && typeof wiki.generateNewTitle === 'function') {
			return wiki.generateNewTitle(baseTitle);
		}
		return baseTitle;
	}

	/**
	 * Materializes a single staged capture item into TiddlyWiki tiddlers (and lazy binary blobs).
	 * @param {Record<string, unknown>} item
	 * @param {{
	 *   wiki?: WikiLike,
	 *   Tiddler?: new (fields: Record<string, unknown>) => $tw.Tiddler | Record<string, unknown>,
	 *   registerBinaryBlob?: (title: string, bytes: Uint8Array, mimeType: string) => Promise<string>,
	 *   navigate?: boolean,
	 * }} [options]
	 * @returns {Promise<{ createdTitles: string[], primaryTitle: string }>}
	 */
	async function ingestCaptureItem(item, options) {
		const opts = options || {};
		const wiki = opts.wiki || (typeof $tw !== 'undefined' ? $tw.wiki : null);
		const TiddlerCtor = opts.Tiddler || (typeof $tw !== 'undefined' ? $tw.Tiddler : null);
		if (!wiki || typeof wiki.addTiddler !== 'function') {
			throw new Error('TiddlyWiki wiki instance is required to ingest capture items');
		}

		const config = readCaptureConfig(wiki);
		const rawCreatedAt = item.createdAt;
		const now = (typeof rawCreatedAt === 'number' || typeof rawCreatedAt === 'string' || rawCreatedAt instanceof Date)
			? new Date(rawCreatedAt)
			: new Date();
		const isoNow = now.toISOString();
		const itemTags = Array.isArray(item.tags) ? item.tags : [];
		const mergedTags = Array.from(new Set([...config.defaultTags, ...itemTags]));
		const registerBinaryBlob = opts.registerBinaryBlob ||
			(typeof $tw !== 'undefined' && $tw.syncer && $tw.syncer.syncadaptor &&
					typeof $tw.syncer.syncadaptor.registerBinaryBlob === 'function'
				? $tw.syncer.syncadaptor.registerBinaryBlob.bind($tw.syncer.syncadaptor)
				: null);

		const createdTitles = [];
		const embedLines = [];

		// 1. Ingest attached files first so we can embed references in the note tiddler
		const files = Array.isArray(item.files) ? item.files : [];
		for (const file of files) {
			if (!file || typeof file !== 'object') continue;
			const rawName = (typeof file.name === 'string' && file.name.trim()) ? file.name.trim() : 'attachment';
			const safeName = rawName.replace(/[[\]{}|]/g, '_');
			const mime = (typeof file.type === 'string' && file.type.trim()) ? file.type.trim() : 'application/octet-stream';
			const attachmentTitle = uniqueTitle(wiki, `Shared/Attachments/${safeName}`);
			const bytes = await extractFileBytes(file);

			/** @type {Record<string, unknown>} */
			const tiddlerFields = {
				title: attachmentTitle,
				type: mime,
				tags: mergedTags,
				'capture-source': item.source || 'share-target',
				'captured-at': isoNow,
				created: now,
				modified: now,
			};

			if (isBinaryMimeType(mime)) {
				if (registerBinaryBlob) {
					const blobUrl = await registerBinaryBlob(attachmentTitle, bytes, mime);
					tiddlerFields._canonical_uri = blobUrl;
				} else {
					tiddlerFields.text = bytesToBase64(bytes);
				}
			} else {
				tiddlerFields.text = new TextDecoder().decode(bytes);
			}

			wiki.addTiddler(TiddlerCtor ? new TiddlerCtor(tiddlerFields) : tiddlerFields);
			createdTitles.push(attachmentTitle);

			if (mime.toLowerCase().startsWith('image/')) {
				embedLines.push(`[img[${attachmentTitle}]]`);
			} else {
				embedLines.push(`{{${attachmentTitle}}}`);
			}
		}

		// 2. Build note body from text, URL, and attachment embeds
		const urlMeta = extractUrlMetadata(typeof item.url === 'string' ? item.url : '');
		const bodyParts = [];
		if (typeof item.text === 'string' && item.text.trim()) {
			bodyParts.push(item.text.trim());
		}
		if (urlMeta.url) {
			bodyParts.push(urlMeta.url);
		}
		if (embedLines.length > 0) {
			bodyParts.push(embedLines.join('\n\n'));
		}
		const content = bodyParts.join('\n\n');

		// If only files were shared with no title/text/url, return the first attachment as primary
		const hasNoteContent = Boolean(
			(typeof item.title === 'string' && item.title.trim()) ||
				(typeof item.text === 'string' && item.text.trim()) ||
				urlMeta.url,
		);
		if (!hasNoteContent && createdTitles.length > 0 && config.mode !== 'append-journal') {
			return { createdTitles, primaryTitle: createdTitles[0] };
		}

		// 3. Route to Journal or Inbox tiddler
		const effectiveMode = item.routeHint === 'journal'
			? 'append-journal'
			: (item.routeHint === 'inbox' ? 'inbox-tiddler' : config.mode);

		let primaryTitle;
		if (effectiveMode === 'append-journal') {
			primaryTitle = formatDate(now, config.journalFormat);
			const existingTiddler = typeof wiki.getTiddler === 'function' ? wiki.getTiddler(primaryTitle) : null;
			const existingFields = /** @type {Record<string, unknown> | null} */ (
				existingTiddler && typeof existingTiddler === 'object' && 'fields' in existingTiddler && existingTiddler.fields
					? existingTiddler.fields
					: existingTiddler
			);
			const heading = (typeof item.title === 'string' && item.title.trim()) ? `!! ${item.title.trim()}\n\n` : '';
			const entryBlock = `${heading}${content}`.trim();
			if (existingFields && typeof existingFields === 'object') {
				const prevText = typeof existingFields.text === 'string' ? existingFields.text : '';
				const nextText = prevText ? `${prevText}\n\n---\n\n${entryBlock}` : entryBlock;
				const nextFields = {
					...existingFields,
					title: primaryTitle,
					text: nextText,
					modified: now,
				};
				wiki.addTiddler(TiddlerCtor ? new TiddlerCtor(nextFields) : nextFields);
			} else {
				const nextFields = {
					title: primaryTitle,
					text: entryBlock,
					tags: Array.from(new Set([...config.journalTags, ...itemTags])),
					created: now,
					modified: now,
				};
				wiki.addTiddler(TiddlerCtor ? new TiddlerCtor(nextFields) : nextFields);
			}
			createdTitles.push(primaryTitle);
		} else {
			const trimmedTitle = typeof item.title === 'string' ? item.title.trim() : '';
			const baseTitle = trimmedTitle || formatDate(now, config.titleTemplate);
			primaryTitle = uniqueTitle(wiki, baseTitle);
			/** @type {Record<string, unknown>} */
			const noteFields = {
				...(item.fields && typeof item.fields === 'object' ? item.fields : {}),
				title: primaryTitle,
				text: content,
				tags: mergedTags,
				'capture-source': item.source || 'share-target',
				'captured-at': isoNow,
				created: now,
				modified: now,
			};
			if (urlMeta.url) noteFields.url = urlMeta.url;
			if (urlMeta.domain) noteFields['source-domain'] = urlMeta.domain;
			wiki.addTiddler(TiddlerCtor ? new TiddlerCtor(noteFields) : noteFields);
			createdTitles.push(primaryTitle);
		}

		if (opts.navigate !== false && typeof $tw !== 'undefined' && typeof $tw.Story === 'function') {
			const story = new $tw.Story({ wiki: /** @type {$tw.Wiki} */ (wiki) });
			if (typeof story.navigateTiddler === 'function') {
				story.navigateTiddler(primaryTitle);
			}
		}

		return { createdTitles, primaryTitle };
	}

	/**
	 * Drains all staged items from `tiddlypwa-capture:<scopePathname>` into TiddlyWiki,
	 * deleting each record only after it has been committed to `$tw.wiki`.
	 * Intended to be called by `PWAStorage.afterUnlock()` and on SW `capture-staged` messages.
	 * @param {{
	 *   captureStore?: Record<string, unknown>,
	 *   storeOptions?: Record<string, unknown>,
	 *   wiki?: WikiLike,
	 *   Tiddler?: new (fields: Record<string, unknown>) => $tw.Tiddler | Record<string, unknown>,
	 *   registerBinaryBlob?: (title: string, bytes: Uint8Array, mimeType: string) => Promise<string>,
	 *   navigate?: boolean,
	 *   adaptor?: { flushLocalWrites?: () => Promise<void> },
	 *   onWebClip?: (item: Record<string, unknown>) => boolean | Promise<boolean>,
	 * }} [options]
	 * @returns {Promise<{ drainedCount: number, createdTitles: string[], failedIds: string[] }>}
	 */
	async function drainStagedCaptures(options) {
		const opts = options || {};
		const store = opts.captureStore || getCaptureStore();
		if (!store || typeof store.listCaptureItems !== 'function') {
			return { drainedCount: 0, createdTitles: [], failedIds: [] };
		}

		const storeOptions = opts.storeOptions || {};
		const items = await store.listCaptureItems(storeOptions);
		let drainedCount = 0;
		const createdTitles = [];
		const failedIds = [];
		const adaptor = opts.adaptor ||
			(typeof $tw !== 'undefined' ? (($tw.syncer && $tw.syncer.syncadaptor) || $tw.syncadaptor) : null);

		for (const item of items) {
			if (!item || !item.id) continue;
			// Skip encrypted records that could not be decrypted yet (no pushKey supplied)
			if (item.encrypted && item.ct && item.text === undefined && item.title === undefined && !item.files) {
				failedIds.push(item.id);
				continue;
			}
			try {
				let handledExternally = false;
				if (item.source === 'web-clipper' && typeof opts.onWebClip === 'function') {
					handledExternally = Boolean(await opts.onWebClip(item));
				}
				if (!handledExternally) {
					const res = await ingestCaptureItem(item, {
						wiki: opts.wiki,
						Tiddler: opts.Tiddler,
						registerBinaryBlob: opts.registerBinaryBlob,
						navigate: opts.navigate,
					});
					createdTitles.push(...res.createdTitles);
				}
				if (adaptor && typeof adaptor.flushLocalWrites === 'function') {
					await adaptor.flushLocalWrites();
				}
				if (typeof store.deleteCaptureItem === 'function') {
					await store.deleteCaptureItem(item.id, storeOptions);
				}
				drainedCount++;
			} catch (err) {
				console.warn('Failed to drain staged capture item:', item.id, err);
				failedIds.push(item.id);
			}
		}

		return { drainedCount, createdTitles, failedIds };
	}

	/**
	 * Removes share-target query parameters from the browser URL without reloading.
	 * @param {Window | typeof globalThis} win
	 * @returns {void}
	 */
	function cleanShareQueryParams(win) {
		if (!win || !win.location || !win.history || typeof win.history.replaceState !== 'function') return;
		const params = new URLSearchParams(win.location.search || '');
		params.delete('share-target');
		params.delete('title');
		params.delete('text');
		params.delete('url');
		params.delete('captureId');
		params.delete('captureError');
		const remaining = params.toString();
		const cleanUrl = (win.location.pathname || '') + (remaining ? `?${remaining}` : '') + (win.location.hash || '');
		const docTitle = typeof document !== 'undefined' && document ? document.title : '';
		win.history.replaceState({}, docTitle, cleanUrl);
	}

	/**
	 * Handles incoming Web Share Target query parameters on startup:
	 * - Legacy `GET ?share-target=1` creates a tiddler immediately (backwards-compatible)
	 * - Share Target v2 `GET ?share-target=2&captureId=...` cleans URL params and drains
	 *   immediately if the wiki is already unlocked (otherwise `afterUnlock()` drains it).
	 * @returns {void}
	 */
	exports.startup = function () {
		const win = typeof window !== 'undefined' ? window : globalThis;
		if (!win || !win.location) return;

		const params = new URLSearchParams(win.location.search);
		const shareTargetVersion = params.get('share-target');

		if (shareTargetVersion === '1') {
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

			$tw.wiki.addTiddler(
				new $tw.Tiddler({
					title: title,
					text: content,
					tags: ['Shared', 'Inbox'],
					created: new Date(),
					modified: new Date(),
				}),
			);

			const story = new $tw.Story({ wiki: $tw.wiki });
			story.navigateTiddler(title);

			const cleanUrl = win.location.pathname + win.location.hash;
			win.history.replaceState({}, document.title, cleanUrl);
			return;
		}

		if (shareTargetVersion === '2') {
			const captureError = params.get('captureError');
			if (captureError && typeof $tw !== 'undefined' && $tw.wiki && typeof $tw.wiki.addTiddler === 'function') {
				$tw.wiki.addTiddler({
					title: '$:/temp/TiddlyPWA/CaptureError',
					text: captureError,
				});
			}
			cleanShareQueryParams(win);

			// If vault is already unlocked, drain immediately; otherwise PWAStorage.afterUnlock() drains it
			const adaptor = typeof $tw !== 'undefined' && $tw.syncer ? $tw.syncer.syncadaptor : null;
			if (adaptor && typeof adaptor.isReady === 'function' && adaptor.isReady()) {
				const drainPromise = typeof adaptor.drainStagedCaptures === 'function'
					? adaptor.drainStagedCaptures()
					: drainStagedCaptures();
				drainPromise.catch((e) => console.warn('Failed to drain staged captures on startup:', e));
			}
		}
	};

	exports.CONFIG_MODE = CONFIG_MODE;
	exports.CONFIG_DEFAULT_TAGS = CONFIG_DEFAULT_TAGS;
	exports.CONFIG_TITLE_TEMPLATE = CONFIG_TITLE_TEMPLATE;
	exports.CONFIG_JOURNAL_FORMAT = CONFIG_JOURNAL_FORMAT;
	exports.CONFIG_ALLOW_LOCKED = CONFIG_ALLOW_LOCKED;
	exports.readCaptureConfig = readCaptureConfig;
	exports.extractUrlMetadata = extractUrlMetadata;
	exports.ingestCaptureItem = ingestCaptureItem;
	exports.drainStagedCaptures = drainStagedCaptures;

	if (typeof window !== 'undefined' && typeof globalThis !== 'undefined') {
		globalThis.TiddlyPWAShareTarget = {
			CONFIG_MODE,
			CONFIG_DEFAULT_TAGS,
			CONFIG_TITLE_TEMPLATE,
			CONFIG_JOURNAL_FORMAT,
			CONFIG_ALLOW_LOCKED,
			readCaptureConfig,
			extractUrlMetadata,
			ingestCaptureItem,
			drainStagedCaptures,
		};
	}
})();
