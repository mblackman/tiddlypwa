/*\
title: $:/plugins/mblackman/tiddlypwa/os-launch.js
type: application/javascript
module-type: startup

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function (root) {
	'use strict';

	const SUPPORTED_ACTIONS = new Set(['quick-capture', 'journal', 'voice-memo', 'open-file']);

	const EXTENSION_TO_MIME = Object.freeze({
		'.tid': 'application/x-tiddler',
		'.md': 'text/markdown',
		'.markdown': 'text/markdown',
		'.json': 'application/json',
		'.txt': 'text/plain',
	});

	const SUPPORTED_MIME_TYPES = new Set([
		'application/x-tiddler',
		'text/markdown',
		'application/json',
		'text/plain',
	]);

	const QUICK_CAPTURE_MESSAGE = 'tm-pwa-quick-capture';
	const VOICE_MEMO_MESSAGE = 'tm-pwa-voice-memo';
	const IMPORT_MESSAGE = 'tm-import-tiddlers';
	const IMPORT_TIDDLER_TITLE = '$:/Import';

	/** @type {string[]} */
	const pendingActions = [];
	/** @type {Array<{ getFile?: () => Promise<File> } | File>} */
	const pendingFileHandles = [];
	/** @type {WeakSet<object>} */
	const installedLaunchQueueWindows = new WeakSet();

	/**
	 * Parses a supported `?action=...` parameter from a URL string or query string.
	 * @param {string | URL | null | undefined} urlOrSearch - Full URL or query string.
	 * @returns {string | null} Normalized action name if supported, otherwise null.
	 */
	function parseActionFromUrl(urlOrSearch) {
		if (!urlOrSearch) return null;
		let search = '';
		if (typeof urlOrSearch === 'string') {
			const trimmed = urlOrSearch.trim();
			if (!trimmed) return null;
			if (trimmed.startsWith('?')) {
				search = trimmed;
			} else if (trimmed.includes('://')) {
				try {
					search = new URL(trimmed).search;
				} catch (_e) {
					return null;
				}
			} else {
				const qIdx = trimmed.indexOf('?');
				search = qIdx >= 0 ? trimmed.slice(qIdx) : '?' + trimmed;
			}
		} else if (typeof urlOrSearch === 'object' && typeof urlOrSearch.search === 'string') {
			search = urlOrSearch.search;
		}
		const params = new URLSearchParams(search);
		const raw = params.get('action');
		if (!raw) return null;
		const normalized = raw.trim().toLowerCase();
		return SUPPORTED_ACTIONS.has(normalized) ? normalized : null;
	}

	/**
	 * Removes the `action` query parameter from `win.location` via `history.replaceState`
	 * while preserving other query parameters and the URL hash.
	 * @param {Window | { location?: { pathname?: string, search?: string, hash?: string }, history?: { replaceState?: Function } }} win
	 * @returns {boolean} True if an `action` param was present and scrubbed.
	 */
	function scrubActionQueryParam(win) {
		if (!win || !win.location || typeof win.location.search !== 'string') return false;
		const params = new URLSearchParams(win.location.search);
		if (!params.has('action')) return false;
		params.delete('action');
		const remaining = params.toString();
		const cleanUrl = (win.location.pathname || '') + (remaining ? '?' + remaining : '') + (win.location.hash || '');
		if (win.history && typeof win.history.replaceState === 'function') {
			const docTitle = typeof document !== 'undefined' && document && typeof document.title === 'string'
				? document.title
				: '';
			win.history.replaceState(null, docTitle, cleanUrl);
		}
		return true;
	}

	/**
	 * Resolves a supported MIME type from a file name and optional declared MIME type.
	 * @param {string} fileName - File name (e.g., `note.md`).
	 * @param {string} [declaredType] - Browser-supplied MIME type.
	 * @returns {string | null} Supported MIME type or null if unsupported.
	 */
	function resolveFileMimeType(fileName, declaredType) {
		if (typeof fileName === 'string' && fileName.trim()) {
			const lower = fileName.trim().toLowerCase();
			for (const [ext, mime] of Object.entries(EXTENSION_TO_MIME)) {
				if (lower.endsWith(ext)) return mime;
			}
		}
		if (typeof declaredType === 'string') {
			const baseType = declaredType.split(';')[0].trim().toLowerCase();
			if (SUPPORTED_MIME_TYPES.has(baseType)) return baseType;
		}
		return null;
	}

	/**
	 * Strips a known supported extension from a filename for use as a fallback tiddler title.
	 * @param {string} fileName
	 * @returns {string}
	 */
	function stripFileExtension(fileName) {
		if (typeof fileName !== 'string' || !fileName.trim()) return 'Imported Tiddler';
		const trimmed = fileName.trim();
		const lower = trimmed.toLowerCase();
		for (const ext of Object.keys(EXTENSION_TO_MIME)) {
			if (lower.endsWith(ext) && trimmed.length > ext.length) {
				return trimmed.slice(0, -ext.length);
			}
		}
		return trimmed;
	}

	/**
	 * Fallback parser for `.tid` files when `$tw.wiki.deserializeTiddlers` is unavailable.
	 * @param {string} text
	 * @param {string} fallbackTitle
	 * @returns {Array<Record<string, unknown>>}
	 */
	function parseTidFallback(text, fallbackTitle) {
		const normalized = text.replace(/\r\n/g, '\n');
		const splitIdx = normalized.indexOf('\n\n');
		const headerBlock = splitIdx === -1 ? normalized : normalized.slice(0, splitIdx);
		const body = splitIdx === -1 ? '' : normalized.slice(splitIdx + 2);
		/** @type {Record<string, unknown>} */
		const fields = {};
		for (const line of headerBlock.split('\n')) {
			const colonIdx = line.indexOf(':');
			if (colonIdx > 0) {
				const key = line.slice(0, colonIdx).trim();
				const val = line.slice(colonIdx + 1).trim();
				if (key) fields[key] = val;
			}
		}
		if (!fields.title) fields.title = fallbackTitle;
		fields.text = body;
		return [fields];
	}

	/**
	 * @typedef {Object} WikiLike
	 * @property {(type: string, text: string, srcFields?: Record<string, unknown>) => Array<Record<string, unknown>>} [deserializeTiddlers]
	 * @property {(tiddler: $tw.Tiddler | Record<string, unknown>) => void} [addTiddler]
	 * @property {(title: string, defaultText?: string) => string | undefined} [getTiddlerText]
	 * @property {(baseTitle: string) => string} [generateNewTitle]
	 * @property {(title: string) => boolean} [tiddlerExists]
	 * @property {(title: string) => unknown} [getTiddler]
	 */

	/**
	 * @typedef {Object} TwLike
	 * @property {WikiLike} [wiki]
	 * @property {{ dispatchEvent?: (event: $tw.WidgetEvent) => boolean }} [rootWidget]
	 * @property {new (fields: Record<string, unknown>) => $tw.Tiddler | Record<string, unknown>} [Tiddler]
	 * @property {new (options?: { wiki?: any }) => { navigateTiddler: (title: string) => void }} [Story]
	 * @property {{ parseStringArray?: (raw: string) => string[] | null, formatDateString?: (date: Date, format: string) => string }} [utils]
	 * @property {{ isReady?: () => boolean }} [syncadaptor]
	 */

	/**
	 * @typedef {Object} WinLike
	 * @property {{ pathname?: string, search?: string, hash?: string }} [location]
	 * @property {{ replaceState?: (data: unknown, unused: string, url?: string | URL | null) => void }} [history]
	 * @property {{ isReady?: () => boolean }} [__tiddlypwa_storage__]
	 * @property {LaunchQueue} [launchQueue]
	 */

	/**
	 * Deserializes a single launched file into TiddlyWiki tiddler field objects.
	 * @param {string} fileName
	 * @param {string} mimeType
	 * @param {string} content
	 * @param {TwLike} tw
	 * @returns {Array<Record<string, unknown>>}
	 */
	function deserializeLaunchedFile(fileName, mimeType, content, tw) {
		const fallbackTitle = stripFileExtension(fileName);
		if (tw && tw.wiki && typeof tw.wiki.deserializeTiddlers === 'function') {
			const deserialized = tw.wiki.deserializeTiddlers(mimeType, content, { title: fallbackTitle });
			if (Array.isArray(deserialized) && deserialized.length > 0) {
				return deserialized.map((tid) => {
					const copy = { ...tid };
					if (!copy.title) copy.title = fallbackTitle;
					return copy;
				});
			}
		}
		if (mimeType === 'application/json') {
			try {
				const parsed = JSON.parse(content);
				if (Array.isArray(parsed)) {
					return parsed.filter((item) => item && typeof item === 'object' && typeof item.title === 'string');
				}
				if (parsed && typeof parsed === 'object' && typeof parsed.title === 'string') {
					return [parsed];
				}
			} catch (_e) {
				return [];
			}
			return [];
		}
		if (mimeType === 'application/x-tiddler') {
			return parseTidFallback(content, fallbackTitle);
		}
		return [{
			title: fallbackTitle,
			text: content,
			type: mimeType,
		}];
	}

	/**
	 * Routes deserialized tiddlers through TiddlyWiki's `$:/Import` preview workflow
	 * so the user explicitly reviews and confirms before importing.
	 * @param {Array<Record<string, unknown>>} tiddlers
	 * @param {TwLike} tw
	 * @returns {{ queued: number, viaMessage: boolean, importTitle: string }}
	 */
	function routeTiddlersToImportPreview(tiddlers, tw) {
		if (!Array.isArray(tiddlers) || tiddlers.length === 0 || !tw || !tw.wiki) {
			return { queued: 0, viaMessage: false, importTitle: IMPORT_TIDDLER_TITLE };
		}

		// First try TiddlyWiki's native tm-import-tiddlers message (handled by NavigatorWidget -> $:/Import).
		if (tw.rootWidget && typeof tw.rootWidget.dispatchEvent === 'function') {
			const unhandled = tw.rootWidget.dispatchEvent({
				type: IMPORT_MESSAGE,
				param: JSON.stringify(tiddlers),
			});
			if (unhandled === false) {
				return { queued: tiddlers.length, viaMessage: true, importTitle: IMPORT_TIDDLER_TITLE };
			}
		}

		// Fallback: build the standard $:/Import plugin-type=import preview tiddler directly and navigate to it.
		/** @type {Record<string, Record<string, unknown>>} */
		const tiddlersMap = {};
		let count = 0;
		for (const tid of tiddlers) {
			if (tid && typeof tid.title === 'string' && tid.title.trim()) {
				tiddlersMap[tid.title] = tid;
				count++;
			}
		}
		if (count === 0) {
			return { queued: 0, viaMessage: false, importTitle: IMPORT_TIDDLER_TITLE };
		}

		const importFields = {
			title: IMPORT_TIDDLER_TITLE,
			type: 'application/json',
			'plugin-type': 'import',
			status: 'pending',
			text: JSON.stringify({ tiddlers: tiddlersMap }, null, 4),
		};
		const tiddlerObj = typeof tw.Tiddler === 'function' ? new tw.Tiddler(importFields) : importFields;
		tw.wiki.addTiddler?.(tiddlerObj);
		if (typeof tw.Story === 'function') {
			const story = new tw.Story({ wiki: tw.wiki });
			story.navigateTiddler(IMPORT_TIDDLER_TITLE);
		}
		return { queued: count, viaMessage: false, importTitle: IMPORT_TIDDLER_TITLE };
	}

	/**
	 * Reads OS-launched `FileSystemFileHandle`s (or `File` objects), filters supported types
	 * (`.tid`, `.md`, `.json`, `.txt`), and routes them to TiddlyWiki's `$:/Import` preview.
	 * @param {Array<{ getFile?: () => Promise<File>, name?: string } | File>} fileHandles
	 * @param {TwLike} tw
	 * @returns {Promise<{ processedFiles: number, skippedFiles: number, queuedTiddlers: number, viaMessage: boolean, importTitle: string }>}
	 */
	async function handleLaunchedFiles(fileHandles, tw) {
		if (!Array.isArray(fileHandles) || fileHandles.length === 0) {
			return {
				processedFiles: 0,
				skippedFiles: 0,
				queuedTiddlers: 0,
				viaMessage: false,
				importTitle: IMPORT_TIDDLER_TITLE,
			};
		}

		/** @type {Array<Record<string, unknown>>} */
		const collected = [];
		let processedFiles = 0;
		let skippedFiles = 0;

		for (const handle of fileHandles) {
			if (!handle) {
				skippedFiles++;
				continue;
			}
			let file;
			try {
				file = 'getFile' in handle && typeof handle.getFile === 'function' ? await handle.getFile() : handle;
			} catch (_e) {
				skippedFiles++;
				continue;
			}
			if (!file || !('text' in file) || typeof file.text !== 'function') {
				skippedFiles++;
				continue;
			}
			const fileName = typeof file.name === 'string' ? file.name : '';
			const mimeType = resolveFileMimeType(fileName, file.type);
			if (!mimeType) {
				skippedFiles++;
				continue;
			}
			try {
				const content = await file.text();
				const tiddlers = deserializeLaunchedFile(fileName, mimeType, content, tw);
				if (tiddlers.length > 0) {
					collected.push(...tiddlers);
					processedFiles++;
				} else {
					skippedFiles++;
				}
			} catch (_e) {
				skippedFiles++;
			}
		}

		const routed = routeTiddlersToImportPreview(collected, tw);
		return {
			processedFiles,
			skippedFiles,
			queuedTiddlers: routed.queued,
			viaMessage: routed.viaMessage,
			importTitle: routed.importTitle,
		};
	}

	/**
	 * Reads a text tiddler value with a fallback default.
	 * @param {WikiLike | undefined} wiki
	 * @param {string} title
	 * @param {string} fallback
	 * @returns {string}
	 */
	function readWikiText(wiki, title, fallback) {
		if (!wiki || typeof wiki.getTiddlerText !== 'function') return fallback;
		const val = wiki.getTiddlerText(title);
		return typeof val === 'string' && val.trim() ? val.trim() : fallback;
	}

	/**
	 * Parses a TiddlyWiki list string (e.g. `[[Quick Note]] Inbox`) into a tag array.
	 * @param {TwLike} tw
	 * @param {string} raw
	 * @param {string[]} fallback
	 * @returns {string[]}
	 */
	function parseTags(tw, raw, fallback) {
		if (!raw || !raw.trim()) return fallback.slice();
		if (tw && tw.utils && typeof tw.utils.parseStringArray === 'function') {
			const parsed = tw.utils.parseStringArray(raw);
			return Array.isArray(parsed) && parsed.length > 0 ? parsed : fallback.slice();
		}
		const parts = raw.trim().split(/\s+/).filter(Boolean);
		return parts.length > 0 ? parts : fallback.slice();
	}

	/**
	 * Formats a Date using `$tw.utils.formatDateString` or an ISO fallback.
	 * @param {TwLike} tw
	 * @param {Date} date
	 * @param {string} format
	 * @returns {string}
	 */
	function formatDate(tw, date, format) {
		if (tw && tw.utils && typeof tw.utils.formatDateString === 'function') {
			return tw.utils.formatDateString(date, format);
		}
		/** @param {number} n */
		const pad = (n) => String(n).padStart(2, '0');
		return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	}

	/**
	 * Dispatches a supported OS launch action (`quick-capture`, `journal`, `voice-memo`, `open-file`).
	 * @param {string} action - Action identifier.
	 * @param {TwLike} tw - TiddlyWiki `$tw` instance.
	 * @param {{ now?: Date }} [options]
	 * @returns {{ action: string, handled: boolean, handledByPlugin?: boolean, title?: string, draftTitle?: string, created?: boolean }}
	 */
	function dispatchAction(action, tw, options) {
		const normalized = typeof action === 'string' ? action.trim().toLowerCase() : '';
		if (!SUPPORTED_ACTIONS.has(normalized) || !tw) {
			return { action: normalized, handled: false };
		}
		const now = (options && options.now instanceof Date) ? options.now : new Date();

		if (normalized === 'quick-capture') {
			let handledByPlugin = false;
			if (tw.rootWidget && typeof tw.rootWidget.dispatchEvent === 'function') {
				const unhandled = tw.rootWidget.dispatchEvent({
					type: QUICK_CAPTURE_MESSAGE,
					param: '',
					tiddlerTitle: '',
				});
				handledByPlugin = unhandled === false;
			}
			if (handledByPlugin) {
				return { action: 'quick-capture', handled: true, handledByPlugin: true };
			}
			// Fallback when no external quick-capture plugin handles tm-pwa-quick-capture:
			// create and open a new Inbox draft tiddler.
			if (!tw.wiki) {
				return { action: 'quick-capture', handled: false, handledByPlugin: false };
			}
			const baseTitle = 'Quick Note ' + formatDate(tw, now, 'YYYY-0MM-0DD 0hh:0mm:0ss');
			const targetTitle = typeof tw.wiki.generateNewTitle === 'function'
				? tw.wiki.generateNewTitle(baseTitle)
				: baseTitle;
			const draftBase = `Draft of '${targetTitle}'`;
			const draftTitle = typeof tw.wiki.generateNewTitle === 'function'
				? tw.wiki.generateNewTitle(draftBase)
				: draftBase;
			const defaultTagsRaw = readWikiText(tw.wiki, '$:/config/TiddlyPWA/Capture/DefaultTags', 'Inbox');
			const tags = parseTags(tw, defaultTagsRaw, ['Inbox']);
			const draftFields = {
				title: draftTitle,
				'draft.title': targetTitle,
				'draft.of': targetTitle,
				text: '',
				tags,
				created: now,
				modified: now,
			};
			tw.wiki.addTiddler?.(typeof tw.Tiddler === 'function' ? new tw.Tiddler(draftFields) : draftFields);
			if (typeof tw.Story === 'function') {
				new tw.Story({ wiki: tw.wiki }).navigateTiddler(draftTitle);
			}
			return {
				action: 'quick-capture',
				handled: true,
				handledByPlugin: false,
				title: targetTitle,
				draftTitle,
				created: true,
			};
		}

		if (normalized === 'voice-memo') {
			let handledByPlugin = false;
			if (tw.rootWidget && typeof tw.rootWidget.dispatchEvent === 'function') {
				const unhandled = tw.rootWidget.dispatchEvent({
					type: VOICE_MEMO_MESSAGE,
					param: '',
					tiddlerTitle: '',
				});
				handledByPlugin = unhandled === false;
			}
			return {
				action: 'voice-memo',
				handled: true,
				handledByPlugin,
			};
		}

		if (normalized === 'journal') {
			if (!tw.wiki) return { action: 'journal', handled: false };
			const journalFormat = readWikiText(
				tw.wiki,
				'$:/config/TiddlyPWA/Capture/JournalFormat',
				readWikiText(tw.wiki, '$:/config/NewJournal/Title', 'YYYY-0MM-0DD'),
			);
			const journalTitle = formatDate(tw, now, journalFormat);
			const exists = typeof tw.wiki.tiddlerExists === 'function'
				? Boolean(tw.wiki.tiddlerExists(journalTitle))
				: Boolean(typeof tw.wiki.getTiddler === 'function' && tw.wiki.getTiddler(journalTitle));
			let created = false;
			if (!exists) {
				const journalTagsRaw = readWikiText(tw.wiki, '$:/config/NewJournal/Tags', 'Journal');
				const tags = parseTags(tw, journalTagsRaw, ['Journal']);
				const journalText = typeof tw.wiki.getTiddlerText === 'function'
					? (tw.wiki.getTiddlerText('$:/config/NewJournal/Text') || '')
					: '';
				const fields = {
					title: journalTitle,
					text: journalText,
					tags,
					created: now,
					modified: now,
				};
				tw.wiki.addTiddler?.(typeof tw.Tiddler === 'function' ? new tw.Tiddler(fields) : fields);
				created = true;
			}
			if (typeof tw.Story === 'function') {
				new tw.Story({ wiki: tw.wiki }).navigateTiddler(journalTitle);
			}
			return {
				action: 'journal',
				handled: true,
				title: journalTitle,
				created,
			};
		}

		// 'open-file' is paired with launchQueue files; no standalone action needed once scrubbed.
		return { action: 'open-file', handled: true };
	}

	/**
	 * Checks whether the TiddlyPWA vault is unlocked and ready for wiki writes/navigation.
	 * @param {TwLike | undefined} tw
	 * @param {WinLike | undefined} win
	 * @returns {boolean}
	 */
	function isVaultReady(tw, win) {
		if (tw && tw.syncadaptor && typeof tw.syncadaptor.isReady === 'function') {
			return Boolean(tw.syncadaptor.isReady());
		}
		if (win && win.__tiddlypwa_storage__ && typeof win.__tiddlypwa_storage__.isReady === 'function') {
			return Boolean(win.__tiddlypwa_storage__.isReady());
		}
		return true;
	}

	/**
	 * Captures and scrubs `?action=...` from `win.location`, queuing it if not yet dispatched.
	 * Safe to call early during boot before `boot-gate.js` releases.
	 * @param {WinLike} win
	 * @returns {string | null} Captured action name, if any.
	 */
	function captureActionFromLocation(win) {
		if (!win || !win.location) return null;
		const action = parseActionFromUrl(win.location.search);
		if (!action) return null;
		scrubActionQueryParam(win);
		pendingActions.push(action);
		return action;
	}

	/**
	 * Drains all queued OS launch actions and launched file handles against `$tw`.
	 * Called automatically on startup when unlocked, and intended to be called by
	 * `PWAStorage.afterUnlock()` when launching into a locked vault.
	 * @param {TwLike} tw
	 * @param {{ now?: Date }} [options]
	 * @returns {Promise<{ actions: Array<ReturnType<typeof dispatchAction>>, filesResult: Awaited<ReturnType<typeof handleLaunchedFiles>> | null }>}
	 */
	async function flushPending(tw, options) {
		const actionsToRun = pendingActions.splice(0, pendingActions.length);
		const filesToRun = pendingFileHandles.splice(0, pendingFileHandles.length);
		const actions = actionsToRun.map((act) => dispatchAction(act, tw, options));
		const filesResult = filesToRun.length > 0 ? await handleLaunchedFiles(filesToRun, tw) : null;
		return { actions, filesResult };
	}

	/**
	 * Registers the `window.launchQueue` consumer for OS File Handling and `focus-existing` launches.
	 * @param {WinLike} win
	 * @param {TwLike} tw
	 * @returns {boolean} True if a consumer was registered on `win.launchQueue`.
	 */
	function installLaunchQueueConsumer(win, tw) {
		if (!win || !win.launchQueue || typeof win.launchQueue.setConsumer !== 'function') {
			return false;
		}
		if (installedLaunchQueueWindows.has(win)) return true;
		installedLaunchQueueWindows.add(win);

		win.launchQueue.setConsumer(async (launchParams) => {
			if (!launchParams || typeof launchParams !== 'object') return;
			const action = launchParams.targetURL ? parseActionFromUrl(launchParams.targetURL) : null;
			const files = Array.isArray(launchParams.files) ? launchParams.files : [];

			if (action) {
				if (isVaultReady(tw, win)) {
					dispatchAction(action, tw);
				} else {
					pendingActions.push(action);
				}
			}

			if (files.length > 0) {
				if (isVaultReady(tw, win)) {
					await handleLaunchedFiles(files, tw);
				} else {
					pendingFileHandles.push(...files);
				}
			}
		});
		return true;
	}

	/**
	 * Returns snapshots of queued actions and file handles (useful for inspection and tests).
	 * @returns {{ actions: string[], fileCount: number }}
	 */
	function getPendingState() {
		return {
			actions: pendingActions.slice(),
			fileCount: pendingFileHandles.length,
		};
	}

	/**
	 * Clears queued actions and file handles (primarily for unit tests).
	 * @returns {void}
	 */
	function resetPendingState() {
		pendingActions.length = 0;
		pendingFileHandles.length = 0;
	}

	/**
	 * TiddlyWiki startup hook: captures `?action=...`, installs `window.launchQueue` consumer,
	 * and dispatches immediately if the vault is ready (or defers until `flushPending()`).
	 * @returns {void}
	 */
	function startup() {
		const win = typeof window !== 'undefined' ? window : root;
		const tw = typeof $tw !== 'undefined' ? $tw : undefined;
		if (!win || !tw) return;

		captureActionFromLocation(win);
		installLaunchQueueConsumer(win, tw);

		if (isVaultReady(tw, win)) {
			void flushPending(tw);
		}
	}

	const api = {
		name: 'tiddlypwa-os-launch',
		platforms: ['browser'],
		after: ['story'],
		synchronous: true,
		SUPPORTED_ACTIONS,
		EXTENSION_TO_MIME,
		QUICK_CAPTURE_MESSAGE,
		VOICE_MEMO_MESSAGE,
		IMPORT_MESSAGE,
		IMPORT_TIDDLER_TITLE,
		parseActionFromUrl,
		scrubActionQueryParam,
		resolveFileMimeType,
		deserializeLaunchedFile,
		routeTiddlersToImportPreview,
		handleLaunchedFiles,
		dispatchAction,
		isVaultReady,
		captureActionFromLocation,
		installLaunchQueueConsumer,
		flushPending,
		getPendingState,
		resetPendingState,
		startup,
	};

	if (typeof exports !== 'undefined') {
		Object.assign(exports, api);
	}
	if (typeof module !== 'undefined' && module && module.exports) {
		module.exports = api;
	}
	if (typeof window !== 'undefined' && root && typeof root === 'object') {
		/** @type {Record<string, unknown>} */ (root).TiddlyPWAOsLaunch = api;
	}
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
