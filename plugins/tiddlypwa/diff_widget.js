/*\
title: $:/plugins/mblackman/tiddlypwa/diff_widget.js
type: application/javascript
module-type: widget

Visual diff and field-picker conflict resolver widget for TiddlyPWA.

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	const Widget = require('$:/core/modules/widgets/widget.js').widget;

	const CONFLICT_TAG = '$:/tags/TiddlyPWA/Conflict';
	const CONFLICT_FIELD_PREFIX = 'tiddlypwa-conflict-';
	const SAFE_IMAGE_MIME = /^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/i;

	/**
	 * @typedef {Object} DiffHunk
	 * @property {'context' | 'local' | 'remote' | 'conflict' | 'added' | 'removed'} type
	 * @property {string[]} lines
	 * @property {string[]} [localLines]
	 * @property {string[]} [remoteLines]
	 * @property {string[]} [baseLines]
	 * @property {number} localStart
	 * @property {number} remoteStart
	 */

	/**
	 * @typedef {Object} MergeResult
	 * @property {'clean' | 'conflict'} status
	 * @property {'merged' | 'field-conflict' | 'binary-conflict' | 'delete-conflict'} kind
	 * @property {Record<string, unknown> | null} mergedFields
	 * @property {string[]} autoMergedFields
	 * @property {string[]} conflictingFields
	 * @property {{ status: 'clean' | 'conflict', text: string, hunks: DiffHunk[] }} [textMerge]
	 * @property {'local' | 'remote'} [deleteSide]
	 */

	/**
	 * @typedef {Object} MergeEngineApi
	 * @property {(base: Record<string, unknown> | null | undefined, local: Record<string, unknown> | null, remote: Record<string, unknown> | null) => MergeResult} [mergeTiddler]
	 * @property {(localText: string, remoteText: string, baseText?: string | null) => DiffHunk[]} [computeLineDiff]
	 * @property {(value: unknown) => string[]} [parseTitleList]
	 * @property {(list: string[]) => string} [stringifyTitleList]
	 * @property {(fields: Record<string, unknown> | null | undefined) => boolean} [isBinaryOrStructuredTiddler]
	 */

	/**
	 * @typedef {Object} ConflictPayload
	 * @property {'field-conflict' | 'binary-conflict' | 'delete-conflict'} [kind]
	 * @property {string[]} [conflictingFields]
	 * @property {string[]} [autoMergedFields]
	 * @property {'local' | 'remote' | null} [deleteSide]
	 * @property {string | null} [originDeviceId]
	 * @property {string | null} [originDeviceLabel]
	 * @property {number | null} [canonicalSeq]
	 * @property {Record<string, unknown> | null} [base]
	 * @property {Record<string, unknown> | null} [local]
	 * @property {Record<string, unknown> | null} [remote]
	 */

	/**
	 * Lazily loads the merge_engine library if installed.
	 * @returns {MergeEngineApi | null}
	 */
	function loadMergeEngine() {
		try {
			const mod = require('$:/plugins/mblackman/tiddlypwa/merge_engine.js');
			return mod && typeof mod === 'object' ? mod : null;
		} catch (_err) {
			return null;
		}
	}

	/**
	 * Parses a TiddlyWiki title list string or array into an array of titles.
	 * @param {unknown} value - Field value.
	 * @param {MergeEngineApi | null} engine - Optional merge engine.
	 * @returns {string[]}
	 */
	function parseList(value, engine) {
		if (engine && typeof engine.parseTitleList === 'function') {
			return engine.parseTitleList(value);
		}
		if (Array.isArray(value)) {
			return value.map((item) => String(item)).filter((item) => item.length > 0);
		}
		if (typeof value !== 'string' || !value.trim()) {
			return [];
		}
		if (typeof $tw !== 'undefined' && $tw.utils && typeof $tw.utils.parseStringArray === 'function') {
			return $tw.utils.parseStringArray(value) || [];
		}
		return value.trim().split(/\s+/);
	}

	/**
	 * Formats a field value for human display.
	 * @param {unknown} value - Raw tiddler field value.
	 * @returns {string}
	 */
	function formatFieldValue(value) {
		if (value === undefined || value === null || value === '') {
			return '(empty)';
		}
		if (Array.isArray(value)) {
			if (value.length === 0) return '(empty)';
			return value.map((item) => (/\s/.test(String(item)) ? `[[${item}]]` : String(item))).join(' ');
		}
		if (value instanceof Date) {
			return value.toISOString();
		}
		return String(value);
	}

	/**
	 * Checks whether a tiddler field map represents a binary or structured tiddler.
	 * @param {Record<string, unknown> | null | undefined} fields - Tiddler fields.
	 * @param {MergeEngineApi | null} engine - Optional merge engine.
	 * @returns {boolean}
	 */
	function isBinaryTiddler(fields, engine) {
		if (!fields) return false;
		if (engine && typeof engine.isBinaryOrStructuredTiddler === 'function') {
			return engine.isBinaryOrStructuredTiddler(fields);
		}
		if (fields._canonical_uri || fields.encoding === 'base64') {
			return true;
		}
		const type = typeof fields.type === 'string' ? fields.type.toLowerCase() : '';
		return (
			type.startsWith('image/') ||
			type.startsWith('audio/') ||
			type.startsWith('video/') ||
			type === 'application/pdf' ||
			type === 'application/json' ||
			type === 'application/x-tiddler-dictionary' ||
			type === 'application/octet-stream'
		);
	}

	/**
	 * Strips TiddlyPWA conflict metadata fields and conflict tag from a field map.
	 * @param {Record<string, unknown>} rawFields - Source fields.
	 * @returns {Record<string, unknown>}
	 */
	function stripConflictMetadata(rawFields) {
		/** @type {Record<string, unknown>} */
		const out = Object.create(null);
		for (const [key, val] of Object.entries(rawFields)) {
			if (key.startsWith(CONFLICT_FIELD_PREFIX)) {
				continue;
			}
			if (key === 'tags') {
				const cleaned = parseList(val, null).filter((tag) => tag !== CONFLICT_TAG);
				if (cleaned.length > 0) {
					out.tags = cleaned;
				}
				continue;
			}
			out[key] = val;
		}
		return out;
	}

	/**
	 * Fallback line diff when merge_engine.js is unavailable.
	 * @param {string} localText - Local text.
	 * @param {string} remoteText - Remote text.
	 * @returns {DiffHunk[]}
	 */
	function fallbackLineDiff(localText, remoteText) {
		const localLines = localText.length > 0 ? localText.split('\n') : [];
		const remoteLines = remoteText.length > 0 ? remoteText.split('\n') : [];
		if (localText === remoteText) {
			return localLines.length > 0 ? [{ type: 'context', lines: localLines, localStart: 1, remoteStart: 1 }] : [];
		}
		let prefix = 0;
		while (prefix < localLines.length && prefix < remoteLines.length && localLines[prefix] === remoteLines[prefix]) {
			prefix++;
		}
		let suffix = 0;
		while (
			suffix < localLines.length - prefix &&
			suffix < remoteLines.length - prefix &&
			localLines[localLines.length - 1 - suffix] === remoteLines[remoteLines.length - 1 - suffix]
		) {
			suffix++;
		}
		/** @type {DiffHunk[]} */
		const hunks = [];
		if (prefix > 0) {
			hunks.push({
				type: 'context',
				lines: localLines.slice(0, prefix),
				localStart: 1,
				remoteStart: 1,
			});
		}
		const midLocal = localLines.slice(prefix, localLines.length - suffix);
		const midRemote = remoteLines.slice(prefix, remoteLines.length - suffix);
		if (midLocal.length > 0 || midRemote.length > 0) {
			hunks.push({
				type: 'conflict',
				lines: midLocal,
				localLines: midLocal,
				remoteLines: midRemote,
				localStart: prefix + 1,
				remoteStart: prefix + 1,
			});
		}
		if (suffix > 0) {
			hunks.push({
				type: 'context',
				lines: localLines.slice(localLines.length - suffix),
				localStart: localLines.length - suffix + 1,
				remoteStart: remoteLines.length - suffix + 1,
			});
		}
		return hunks;
	}

	/**
	 * Computes line diff hunks using merge_engine.js when available, falling back cleanly.
	 * @param {string} localText - Local text.
	 * @param {string} remoteText - Remote text.
	 * @param {string | null} baseText - Optional base ancestor text.
	 * @param {MergeEngineApi | null} engine - Optional merge engine.
	 * @returns {DiffHunk[]}
	 */
	function computeDiffHunks(localText, remoteText, baseText, engine) {
		if (engine && typeof engine.computeLineDiff === 'function') {
			try {
				const hunks = engine.computeLineDiff(localText, remoteText, baseText === null ? undefined : baseText);
				if (Array.isArray(hunks)) {
					return hunks;
				}
			} catch (_err) {
				// Fall through to fallback diff.
			}
		}
		return fallbackLineDiff(localText, remoteText);
	}

	/**
	 * Builds merged text for the editable textarea from diff hunks and optional per-hunk choices.
	 * @param {DiffHunk[]} hunks - Computed diff hunks.
	 * @param {string} localText - Local text fallback.
	 * @param {Record<number, 'local' | 'remote'>} [hunkChoices] - Per-conflict-hunk side choices.
	 * @returns {string}
	 */
	function buildInitialMergedText(hunks, localText, hunkChoices) {
		if (!Array.isArray(hunks) || hunks.length === 0) {
			return localText;
		}
		/** @type {string[]} */
		const out = [];
		let conflictIndex = 0;
		for (const hunk of hunks) {
			if (hunk.type === 'context' || hunk.type === 'local' || hunk.type === 'remote' || hunk.type === 'added') {
				for (const line of hunk.lines || []) {
					out.push(line);
				}
			} else if (hunk.type === 'conflict') {
				const choice = hunkChoices ? hunkChoices[conflictIndex] : undefined;
				conflictIndex++;
				const localLines = Array.isArray(hunk.localLines) ? hunk.localLines : hunk.lines || [];
				const remoteLines = Array.isArray(hunk.remoteLines) ? hunk.remoteLines : [];
				if (choice === 'local') {
					for (const line of localLines) {
						out.push(line);
					}
				} else if (choice === 'remote') {
					for (const line of remoteLines) {
						out.push(line);
					}
				} else {
					out.push('<<<<<<< local');
					for (const line of localLines) {
						out.push(line);
					}
					out.push('=======');
					for (const line of remoteLines) {
						out.push(line);
					}
					out.push('>>>>>>> remote');
				}
			}
		}
		return out.join('\n');
	}

	/**
	 * Returns a safe image src URL for binary image preview, or null if not previewable.
	 * @param {Record<string, unknown> | null | undefined} fields - Tiddler fields.
	 * @returns {string | null}
	 */
	function getSafeImageSrc(fields) {
		if (!fields) return null;
		const uri = typeof fields._canonical_uri === 'string' ? fields._canonical_uri.trim() : '';
		if (uri.startsWith('blob:') || uri.startsWith('data:image/')) {
			return uri;
		}
		const type = typeof fields.type === 'string' ? fields.type.trim() : '';
		const text = typeof fields.text === 'string' ? fields.text.trim() : '';
		if (SAFE_IMAGE_MIME.test(type) && text.length > 0 && !/\s/.test(text.slice(0, 64))) {
			return `data:${type};base64,${text}`;
		}
		return null;
	}

	/**
	 * Compares two tiddler field maps for semantic differences (ignoring volatile metadata).
	 * @param {Record<string, unknown> | null | undefined} a - First field map.
	 * @param {Record<string, unknown> | null | undefined} b - Second field map.
	 * @param {MergeEngineApi | null} engine - Optional merge engine.
	 * @returns {boolean}
	 */
	function tiddlersDiffer(a, b, engine) {
		if (!a && !b) return false;
		if (!a || !b) return true;
		const cleanA = stripConflictMetadata(a);
		const cleanB = stripConflictMetadata(b);
		if ((cleanA.text || '') !== (cleanB.text || '')) return true;
		const ignored = new Set([
			'modified',
			'created',
			'revision',
			'revision-tag',
			'text',
			'title',
			'draft.of',
			'draft.title',
			'_is_skinny',
			'_blob_size',
		]);
		const uriA = typeof cleanA._canonical_uri === 'string' ? cleanA._canonical_uri : '';
		const uriB = typeof cleanB._canonical_uri === 'string' ? cleanB._canonical_uri : '';
		if (uriA.startsWith('blob:') && uriB.startsWith('blob:')) {
			ignored.add('_canonical_uri');
		}
		/**
		 * @param {string} key
		 * @param {unknown} val
		 * @returns {string}
		 */
		const normVal = (key, val) => {
			if (key === 'tags') {
				const list = parseList(val, engine);
				return list.join('\0');
			}
			if (val instanceof Date) return val.toISOString();
			return String(val ?? '');
		};
		const keysA = Object.keys(cleanA).filter((k) => !ignored.has(k) && cleanA[k] !== undefined && cleanA[k] !== '');
		const keysB = Object.keys(cleanB).filter((k) => !ignored.has(k) && cleanB[k] !== undefined && cleanB[k] !== '');
		if (keysA.length !== keysB.length) return true;
		for (const key of keysA) {
			if (normVal(key, cleanA[key]) !== normVal(key, cleanB[key])) return true;
		}
		return false;
	}

	/**
	 * Creates a DOM element with optional className and textContent.
	 * @param {Document} doc - Owner document.
	 * @param {string} tag - Tag name.
	 * @param {string} [className] - CSS class list.
	 * @param {string} [text] - Text content.
	 * @returns {HTMLElement}
	 */
	function createEl(doc, tag, className, text) {
		const el = doc.createElement(tag);
		if (className) el.className = className;
		if (text !== undefined) el.textContent = text;
		return el;
	}

	/**
	 * @typedef {Object} ConflictState
	 * @property {string} origTitle
	 * @property {string} conflictSource
	 * @property {string} conflictDate
	 * @property {'field-conflict' | 'binary-conflict' | 'delete-conflict'} kind
	 * @property {'local' | 'remote'} deleteSide
	 * @property {boolean} hasPayload
	 * @property {string | null} originDeviceId
	 * @property {string | null} originDeviceLabel
	 * @property {number | null} canonicalSeq
	 * @property {boolean} isOriginDevice
	 * @property {string} localLabel
	 * @property {string} remoteLabel
	 * @property {boolean} canonicalDiverged
	 * @property {Record<string, unknown> | null} baseFields
	 * @property {Record<string, unknown> | null} localFields
	 * @property {Record<string, unknown> | null} remoteFields
	 * @property {string[]} conflictingFields
	 * @property {string[]} autoMergedFields
	 */

	/**
	 * Conflict resolver widget (`<$tiddlypwa-conflict-resolver conflictTitle="..." />`).
	 */
	class ConflictResolverWidget extends Widget {
		/**
		 * @param {object} parseTreeNode - Widget parse tree node.
		 * @param {object} options - Widget initialization options.
		 */
		constructor(parseTreeNode, options) {
			super(parseTreeNode, options);
			/** @type {'unified' | 'split'} */
			this.diffMode = 'unified';
			/** @type {Record<string, 'local' | 'remote'>} */
			this.fieldChoices = Object.create(null);
			/** @type {Record<number, 'local' | 'remote'>} */
			this.hunkChoices = Object.create(null);
			/** @type {string | null} */
			this.draftMergedText = null;
			this.renderedConflictKey = '';
			this.conflictTitle = '';
			this.origTitle = '';
		}

		/**
		 * Computes widget attributes from parse tree.
		 */
		execute() {
			this.conflictTitle = this.getAttribute('conflictTitle', this.getVariable('currentTiddler') || '');
			const tid = this.conflictTitle ? this.wiki.getTiddler(this.conflictTitle) : null;
			this.origTitle = tid && typeof tid.fields['tiddlypwa-conflict-of'] === 'string'
				? tid.fields['tiddlypwa-conflict-of']
				: '';
		}

		/**
		 * Dispatches a `tiddlypwa-resolve-conflict` message to TiddlyPWA.
		 * @param {string} action - Resolution action identifier.
		 * @param {string} [mergedFields] - Optional JSON string of merged fields.
		 */
		dispatchResolve(action, mergedFields) {
			/** @type {Record<string, string>} */
			const paramObject = {
				conflictTitle: this.conflictTitle,
				action,
			};
			if (mergedFields !== undefined) {
				paramObject.mergedFields = mergedFields;
			}
			this.dispatchEvent({
				type: 'tiddlypwa-resolve-conflict',
				paramObject,
			});
		}

		/**
		 * Navigates to a tiddler in the story river.
		 * @param {string} targetTitle - Tiddler title to open.
		 * @param {Event} event - Triggering DOM event.
		 */
		navigateToTiddler(targetTitle, event) {
			if (!targetTitle) return;
			event.preventDefault();
			this.dispatchEvent({
				type: 'tm-navigate',
				navigateTo: targetTitle,
				navigateFromTitle: this.getVariable('storyTiddler'),
				navigateFromNode: this,
				event,
			});
		}

		/**
		 * Parses the conflict tiddler and normalizes local/remote/base snapshots.
		 * @param {MergeEngineApi | null} engine - Optional merge engine.
		 * @returns {ConflictState | null}
		 */
		readConflictState(engine) {
			if (!this.conflictTitle) return null;
			const conflictTiddler = this.wiki.getTiddler(this.conflictTitle);
			if (!conflictTiddler) return null;

			const fields = conflictTiddler.fields;
			const origTitle = typeof fields['tiddlypwa-conflict-of'] === 'string' ? fields['tiddlypwa-conflict-of'] : '';
			const conflictSource = typeof fields['tiddlypwa-conflict-source'] === 'string'
				? fields['tiddlypwa-conflict-source']
				: 'local';
			const conflictDate = typeof fields['tiddlypwa-conflict-date'] === 'string'
				? fields['tiddlypwa-conflict-date']
				: '';
			const kindField = typeof fields['tiddlypwa-conflict-kind'] === 'string' ? fields['tiddlypwa-conflict-kind'] : '';
			const deleteSideField = typeof fields['tiddlypwa-conflict-delete-side'] === 'string'
				? fields['tiddlypwa-conflict-delete-side']
				: '';

			/** @type {ConflictPayload | null} */
			let payload = null;
			const rawPayload = fields['tiddlypwa-conflict-payload'];
			if (typeof rawPayload === 'string' && rawPayload.trim().length > 0) {
				try {
					const parsed = JSON.parse(rawPayload);
					if (parsed && typeof parsed === 'object') {
						payload = parsed;
					}
				} catch (_err) {
					payload = null;
				}
			}

			const origTiddler = origTitle ? this.wiki.getTiddler(origTitle) : null;
			const strippedConflict = stripConflictMetadata(fields);
			if (origTitle) {
				strippedConflict.title = origTitle;
			}

			let baseFields = null;
			let localFields = null;
			let remoteFields = null;
			/** @type {string[]} */
			let conflictingFields = [];
			/** @type {string[]} */
			let autoMergedFields = [];

			if (payload) {
				baseFields = payload.base && typeof payload.base === 'object' ? payload.base : null;
				localFields = payload.local && typeof payload.local === 'object' ? payload.local : null;
				remoteFields = payload.remote && typeof payload.remote === 'object' ? payload.remote : null;
				conflictingFields = Array.isArray(payload.conflictingFields)
					? payload.conflictingFields.map(String)
					: parseList(fields['tiddlypwa-conflict-fields'], engine);
				autoMergedFields = Array.isArray(payload.autoMergedFields) ? payload.autoMergedFields.map(String) : [];
			} else {
				if (conflictSource === 'remote') {
					remoteFields = strippedConflict;
					localFields = origTiddler ? stripConflictMetadata(origTiddler.fields) : null;
				} else {
					localFields = strippedConflict;
					remoteFields = origTiddler ? stripConflictMetadata(origTiddler.fields) : null;
				}
				conflictingFields = parseList(fields['tiddlypwa-conflict-fields'], engine);
				if (conflictingFields.length === 0) {
					conflictingFields = ['text'];
				}
			}

			const originDeviceId = payload && typeof payload.originDeviceId === 'string' && payload.originDeviceId.trim()
				? payload.originDeviceId.trim()
				: null;
			const originDeviceLabel =
				payload && typeof payload.originDeviceLabel === 'string' && payload.originDeviceLabel.trim()
					? payload.originDeviceLabel.trim()
					: null;
			const canonicalSeq = payload && typeof payload.canonicalSeq === 'number' && Number.isFinite(payload.canonicalSeq)
				? payload.canonicalSeq
				: null;
			const currentDeviceId = (this.wiki.getTiddlerText('$:/status/TiddlyPWADeviceId', '') || '').trim() || null;

			let isOriginDevice = true;
			let localLabel = 'Local';
			let remoteLabel = 'Remote';
			if (originDeviceId) {
				isOriginDevice = Boolean(currentDeviceId && originDeviceId === currentDeviceId);
				localLabel = isOriginDevice ? 'This device' : (originDeviceLabel || 'Other device');
				remoteLabel = isOriginDevice ? 'Other device' : 'Synced version';
			}

			let canonicalDiverged = false;
			if (payload && origTitle) {
				if (payload.remote && typeof payload.remote === 'object') {
					if (!origTiddler) {
						canonicalDiverged = conflictSource === 'local';
					} else {
						const matchesRemote = !tiddlersDiffer(origTiddler.fields, payload.remote, engine);
						const matchesLocal = Boolean(
							payload.local && typeof payload.local === 'object' &&
								!tiddlersDiffer(origTiddler.fields, payload.local, engine),
						);
						canonicalDiverged = !matchesRemote && !matchesLocal;
					}
				} else if (payload.remote === null && origTiddler) {
					const matchesLocal = Boolean(
						payload.local && typeof payload.local === 'object' &&
							!tiddlersDiffer(origTiddler.fields, payload.local, engine),
					);
					canonicalDiverged = conflictSource === 'local' && !matchesLocal;
				}
			}

			/** @type {'field-conflict' | 'binary-conflict' | 'delete-conflict'} */
			let kind = 'field-conflict';
			const rawKind = (payload && payload.kind) || kindField;
			if (rawKind === 'delete-conflict' || rawKind === 'binary-conflict' || rawKind === 'field-conflict') {
				kind = rawKind;
			} else if (
				isBinaryTiddler(localFields, engine) ||
				isBinaryTiddler(remoteFields, engine) ||
				isBinaryTiddler(fields, engine)
			) {
				kind = 'binary-conflict';
			}

			/** @type {'local' | 'remote'} */
			let deleteSide = 'remote';
			if (payload && (payload.deleteSide === 'local' || payload.deleteSide === 'remote')) {
				deleteSide = payload.deleteSide;
			} else if (deleteSideField === 'local' || deleteSideField === 'remote') {
				deleteSide = deleteSideField;
			} else if (localFields === null && remoteFields !== null) {
				deleteSide = 'local';
			}

			return {
				origTitle,
				conflictSource,
				conflictDate,
				kind,
				deleteSide,
				hasPayload: payload !== null,
				originDeviceId,
				originDeviceLabel,
				canonicalSeq,
				isOriginDevice,
				localLabel,
				remoteLabel,
				canonicalDiverged,
				baseFields,
				localFields,
				remoteFields,
				conflictingFields,
				autoMergedFields,
			};
		}

		/**
		 * Renders the widget into the DOM.
		 * @param {HTMLElement} parent - Parent container element.
		 * @param {Node | null} nextSibling - Reference sibling node.
		 */
		render(parent, nextSibling) {
			this.parentDomNode = parent;
			this.computeAttributes();
			this.execute();

			const engine = loadMergeEngine();
			const state = this.readConflictState(engine);
			if (!state) return;

			const conflictKey = `${this.conflictTitle}|${state.conflictDate}|${state.kind}`;
			if (this.renderedConflictKey !== conflictKey) {
				this.renderedConflictKey = conflictKey;
				this.fieldChoices = Object.create(null);
				this.hunkChoices = Object.create(null);
				this.draftMergedText = null;
			}

			const doc = this.document;
			const card = createEl(doc, 'div', 'tiddlypwa-conflict-card');
			card.setAttribute('data-conflict-kind', state.kind);
			card.setAttribute('data-conflict-title', this.conflictTitle);
			if (state.canonicalDiverged) {
				card.setAttribute('data-conflict-diverged', 'true');
			}

			// Header with original title link and conflict kind badge
			const header = createEl(doc, 'div', 'tiddlypwa-conflict-header');
			const titleWrap = createEl(doc, 'div', 'tiddlypwa-conflict-title');
			const displayTitle = state.origTitle || this.conflictTitle;
			const titleLink = createEl(doc, 'a', 'tc-tiddlylink tiddlypwa-conflict-link', displayTitle);
			titleLink.setAttribute('href', `#${encodeURIComponent(displayTitle)}`);
			titleLink.addEventListener('click', (evt) => this.navigateToTiddler(displayTitle, evt));
			titleWrap.appendChild(titleLink);

			const badgeLabel = state.kind === 'delete-conflict'
				? 'Delete vs Edit'
				: state.kind === 'binary-conflict'
				? 'Binary Conflict'
				: 'Field Conflict';
			const badge = createEl(
				doc,
				'span',
				`tiddlypwa-conflict-badge tiddlypwa-conflict-badge-${state.kind}`,
				badgeLabel,
			);
			header.appendChild(titleWrap);
			header.appendChild(badge);
			card.appendChild(header);

			// Metadata line
			const meta = createEl(doc, 'div', 'tiddlypwa-conflict-meta');
			meta.appendChild(doc.createTextNode('Original: '));
			const origCode = createEl(doc, 'strong', '', displayTitle);
			meta.appendChild(origCode);
			if (state.originDeviceId) {
				meta.appendChild(doc.createTextNode(' \u2022 Origin: '));
				meta.appendChild(createEl(doc, 'code', '', state.isOriginDevice ? 'This device' : state.localLabel));
			} else {
				meta.appendChild(doc.createTextNode(' \u2022 Branch: '));
				meta.appendChild(createEl(doc, 'code', '', state.conflictSource));
			}
			if (state.conflictDate) {
				meta.appendChild(doc.createTextNode(` \u2022 Date: ${state.conflictDate}`));
			}
			if (state.autoMergedFields.length > 0) {
				meta.appendChild(doc.createTextNode(` \u2022 Auto-merged: ${state.autoMergedFields.join(', ')}`));
			}
			card.appendChild(meta);

			if (state.canonicalDiverged) {
				const divergedNotice = createEl(
					doc,
					'div',
					'tiddlypwa-callout-warning tiddlypwa-conflict-diverged-notice',
					`The current version of "${displayTitle}" has been updated since this conflict was recorded. "Keep Current" will preserve the newer live version and discard this conflict.`,
				);
				divergedNotice.setAttribute('data-testid', 'conflict-diverged-notice');
				card.appendChild(divergedNotice);
			}

			if (state.kind === 'delete-conflict') {
				this.renderDeleteConflict(doc, card, state);
			} else if (state.kind === 'binary-conflict') {
				this.renderBinaryConflict(doc, card, state);
			} else {
				this.renderFieldConflict(doc, card, state, engine);
			}

			parent.insertBefore(card, nextSibling);
			this.domNodes.push(card);
		}

		/**
		 * Renders UI for delete-vs-edit conflicts.
		 * @param {Document} doc - Owner document.
		 * @param {HTMLElement} card - Card element.
		 * @param {ConflictState} state - Normalized conflict state.
		 */
		renderDeleteConflict(doc, card, state) {
			const notice = createEl(doc, 'div', 'tiddlypwa-delete-notice');
			const originActor = state.isOriginDevice ? 'This device' : state.localLabel;
			const summaryText = state.deleteSide === 'local'
				? `${originActor} deleted this tiddler while another device edited it. Choose whether to restore the edited version or confirm deletion.`
				: `Another device deleted this tiddler while ${
					state.isOriginDevice ? 'this device' : state.localLabel
				} edited it. Choose whether to keep the edited version or confirm deletion.`;
			notice.textContent = summaryText;
			card.appendChild(notice);

			const editedFields = state.deleteSide === 'local'
				? (state.remoteFields || state.localFields)
				: (state.localFields || state.remoteFields);

			if (editedFields) {
				const previewWrap = createEl(doc, 'div', 'tiddlypwa-conflict-preview');
				const previewHeader = createEl(
					doc,
					'div',
					'tiddlypwa-preview-label',
					state.deleteSide === 'local'
						? `Edited content (${state.remoteLabel}):`
						: `Edited content (${state.localLabel}):`,
				);
				previewWrap.appendChild(previewHeader);

				const imgSrc = getSafeImageSrc(editedFields);
				if (imgSrc) {
					const img = doc.createElement('img');
					img.className = 'tiddlypwa-binary-img';
					img.src = imgSrc;
					img.alt = state.origTitle || 'Edited binary attachment';
					previewWrap.appendChild(img);
				} else {
					const textValue = typeof editedFields.text === 'string' ? editedFields.text : '';
					const pre = createEl(doc, 'pre', '', textValue || '(empty text)');
					previewWrap.appendChild(pre);
				}
				card.appendChild(previewWrap);
			}

			const actions = createEl(doc, 'div', 'tiddlypwa-conflict-actions');
			const keepBtn = createEl(doc, 'button', 'tiddlypwa-btn-primary tiddlypwa-btn-keep-edited', 'Keep Edited');
			keepBtn.setAttribute('type', 'button');
			keepBtn.addEventListener('click', () => this.dispatchResolve('keep-edited'));

			const deleteBtn = createEl(doc, 'button', 'tiddlypwa-btn-danger tiddlypwa-btn-confirm-delete', 'Confirm Delete');
			deleteBtn.setAttribute('type', 'button');
			deleteBtn.addEventListener('click', () => this.dispatchResolve('confirm-delete'));

			actions.appendChild(keepBtn);
			actions.appendChild(deleteBtn);
			card.appendChild(actions);
		}

		/**
		 * Renders a single side pane for binary/structured conflict comparison.
		 * @param {Document} doc - Owner document.
		 * @param {string} heading - Side heading ('Local Version' | 'Remote Version').
		 * @param {Record<string, unknown> | null} fields - Side fields.
		 * @returns {HTMLElement}
		 */
		buildBinaryPane(doc, heading, fields) {
			const pane = createEl(doc, 'div', 'tiddlypwa-binary-pane');
			pane.appendChild(createEl(doc, 'div', 'tiddlypwa-binary-pane-title', heading));

			if (!fields) {
				pane.appendChild(createEl(doc, 'div', 'tiddlypwa-text-muted', 'Not present on this side.'));
				return pane;
			}

			const type = typeof fields.type === 'string' ? fields.type : 'unknown';
			const textStr = typeof fields.text === 'string' ? fields.text : '';
			const metaList = createEl(doc, 'div', 'tiddlypwa-binary-meta');
			metaList.appendChild(createEl(doc, 'div', '', `Type: ${type}`));
			if (typeof fields._canonical_uri === 'string' && fields._canonical_uri) {
				metaList.appendChild(createEl(doc, 'div', '', `URI: ${fields._canonical_uri}`));
			}
			if (textStr.length > 0) {
				metaList.appendChild(createEl(doc, 'div', '', `Size: ${textStr.length} chars`));
			}
			if (fields.tags) {
				metaList.appendChild(createEl(doc, 'div', '', `Tags: ${formatFieldValue(fields.tags)}`));
			}
			pane.appendChild(metaList);

			const imgSrc = getSafeImageSrc(fields);
			if (imgSrc) {
				const img = doc.createElement('img');
				img.className = 'tiddlypwa-binary-img';
				img.src = imgSrc;
				img.alt = heading;
				pane.appendChild(img);
			} else if (
				(type === 'application/json' || type === 'application/x-tiddler-dictionary') &&
				textStr.length > 0
			) {
				const snippet = textStr.length > 500 ? `${textStr.slice(0, 500)}\n...` : textStr;
				pane.appendChild(createEl(doc, 'pre', 'tiddlypwa-conflict-preview', snippet));
			}

			return pane;
		}

		/**
		 * Renders UI for binary/structured tiddler conflicts (never line-diffed).
		 * @param {Document} doc - Owner document.
		 * @param {HTMLElement} card - Card element.
		 * @param {ConflictState} state - Normalized conflict state.
		 */
		renderBinaryConflict(doc, card, state) {
			const note = createEl(
				doc,
				'div',
				'tiddlypwa-text-muted',
				'Binary and structured tiddlers cannot be line-merged automatically. Choose which version to keep.',
			);
			card.appendChild(note);

			const compare = createEl(doc, 'div', 'tiddlypwa-binary-compare');
			compare.appendChild(this.buildBinaryPane(doc, `${state.localLabel} Version`, state.localFields));
			compare.appendChild(this.buildBinaryPane(doc, `${state.remoteLabel} Version`, state.remoteFields));
			card.appendChild(compare);

			const actions = createEl(doc, 'div', 'tiddlypwa-conflict-actions');
			this.appendKeepSideButtons(doc, actions, state);
			card.appendChild(actions);
		}

		/**
		 * Appends fast Keep Local and Keep Remote buttons to an actions container.
		 * @param {Document} doc - Owner document.
		 * @param {HTMLElement} actions - Actions container.
		 * @param {ConflictState} state - Normalized conflict state.
		 */
		appendKeepSideButtons(doc, actions, state) {
			const keepLocalAction = state.hasPayload
				? 'keep-local'
				: state.conflictSource === 'local'
				? 'keep-conflict'
				: 'discard-conflict';
			const keepRemoteAction = state.canonicalDiverged
				? 'keep-current'
				: state.hasPayload
				? 'keep-remote'
				: state.conflictSource === 'remote'
				? 'keep-conflict'
				: 'discard-conflict';

			const keepLocalLabel = state.originDeviceId ? `Keep ${state.localLabel}` : 'Keep Local';
			const keepRemoteLabel = state.canonicalDiverged
				? 'Keep Current'
				: state.originDeviceId
				? `Keep ${state.remoteLabel}`
				: 'Keep Remote';

			const keepLocalBtn = createEl(doc, 'button', 'tc-btn-small tiddlypwa-btn-keep-local', keepLocalLabel);
			keepLocalBtn.setAttribute('type', 'button');
			if (state.conflictSource === 'local') {
				keepLocalBtn.setAttribute('aria-label', `${keepLocalLabel} (Keep This Version)`);
			}
			keepLocalBtn.addEventListener('click', () => this.dispatchResolve(keepLocalAction));

			const keepRemoteBtn = createEl(doc, 'button', 'tc-btn-small tiddlypwa-btn-keep-remote', keepRemoteLabel);
			keepRemoteBtn.setAttribute('type', 'button');
			if (state.canonicalDiverged) {
				keepRemoteBtn.setAttribute('data-canonical-diverged', 'true');
				keepRemoteBtn.setAttribute('aria-label', 'Keep Current (Preserve Newer Live Version)');
			} else if (state.conflictSource === 'remote') {
				keepRemoteBtn.setAttribute('aria-label', `${keepRemoteLabel} (Keep This Version)`);
			}
			keepRemoteBtn.addEventListener('click', () => this.dispatchResolve(keepRemoteAction));

			actions.appendChild(keepLocalBtn);
			actions.appendChild(keepRemoteBtn);
		}

		/**
		 * Builds a conflict hunk wrapper with per-hunk quick-pick chips.
		 * @param {Document} doc - Owner document.
		 * @param {number} conflictIndex - Zero-based index of this colliding hunk.
		 * @param {(hunkIndex: number, side: 'local' | 'remote') => void} [onPickHunk] - Callback when a chip is picked.
		 * @param {{ localLabel?: string, remoteLabel?: string }} [sideLabels] - Display labels for the two sides.
		 * @returns {HTMLElement}
		 */
		buildConflictHunkBlock(doc, conflictIndex, onPickHunk, sideLabels) {
			const block = createEl(doc, 'div', 'tiddlypwa-diff-hunk tiddlypwa-diff-hunk-conflict');
			block.setAttribute('data-hunk-index', String(conflictIndex));

			const actionBar = createEl(doc, 'div', 'tiddlypwa-diff-hunk-actions');
			actionBar.appendChild(createEl(doc, 'span', 'tiddlypwa-diff-hunk-label', `Conflict #${conflictIndex + 1}`));

			const chips = createEl(doc, 'div', 'tiddlypwa-diff-hunk-chips');
			chips.setAttribute('role', 'group');
			chips.setAttribute('aria-label', `Conflict #${conflictIndex + 1} quick pick`);

			const localTextLabel = sideLabels && sideLabels.localLabel ? `Use ${sideLabels.localLabel}` : 'Use Local';
			const remoteTextLabel = sideLabels && sideLabels.remoteLabel ? `Use ${sideLabels.remoteLabel}` : 'Use Remote';

			const localBtn = createEl(doc, 'button', 'tiddlypwa-hunk-pick-btn tiddlypwa-hunk-pick-local', localTextLabel);
			localBtn.setAttribute('type', 'button');
			localBtn.setAttribute('data-hunk-index', String(conflictIndex));
			localBtn.setAttribute('data-side', 'local');

			const remoteBtn = createEl(doc, 'button', 'tiddlypwa-hunk-pick-btn tiddlypwa-hunk-pick-remote', remoteTextLabel);
			remoteBtn.setAttribute('type', 'button');
			remoteBtn.setAttribute('data-hunk-index', String(conflictIndex));
			remoteBtn.setAttribute('data-side', 'remote');

			const syncChipState = () => {
				const chosen = this.hunkChoices[conflictIndex];
				localBtn.classList.toggle('is-selected', chosen === 'local');
				localBtn.setAttribute('aria-pressed', String(chosen === 'local'));
				remoteBtn.classList.toggle('is-selected', chosen === 'remote');
				remoteBtn.setAttribute('aria-pressed', String(chosen === 'remote'));
				block.classList.toggle('is-resolved-local', chosen === 'local');
				block.classList.toggle('is-resolved-remote', chosen === 'remote');
				if (chosen) {
					block.setAttribute('data-hunk-choice', chosen);
				} else {
					block.removeAttribute('data-hunk-choice');
				}
			};
			syncChipState();

			localBtn.addEventListener('click', () => {
				if (typeof onPickHunk === 'function') {
					onPickHunk(conflictIndex, 'local');
				} else {
					this.hunkChoices[conflictIndex] = 'local';
				}
				syncChipState();
			});

			remoteBtn.addEventListener('click', () => {
				if (typeof onPickHunk === 'function') {
					onPickHunk(conflictIndex, 'remote');
				} else {
					this.hunkChoices[conflictIndex] = 'remote';
				}
				syncChipState();
			});

			chips.appendChild(localBtn);
			chips.appendChild(remoteBtn);
			actionBar.appendChild(chips);
			block.appendChild(actionBar);
			return block;
		}

		/**
		 * Populates a `.tiddlypwa-diff-view` container with unified or side-by-side hunks.
		 * @param {Document} doc - Owner document.
		 * @param {HTMLElement} container - Diff view container.
		 * @param {DiffHunk[]} hunks - Computed diff hunks.
		 * @param {'unified' | 'split'} mode - Display mode.
		 * @param {(hunkIndex: number, side: 'local' | 'remote') => void} [onPickHunk] - Callback when a conflict hunk chip is clicked.
		 * @param {{ localLabel?: string, remoteLabel?: string }} [sideLabels] - Display labels for the two sides.
		 */
		populateDiffView(doc, container, hunks, mode, onPickHunk, sideLabels) {
			container.textContent = '';
			container.setAttribute('data-diff-mode', mode);
			if (mode === 'split') {
				container.classList.add('tiddlypwa-diff-view-split');
			} else {
				container.classList.remove('tiddlypwa-diff-view-split');
			}

			if (hunks.length === 0) {
				container.appendChild(createEl(doc, 'div', 'tiddlypwa-diff-empty', 'No text differences.'));
				return;
			}

			const localHeader = (sideLabels && sideLabels.localLabel) || 'Local';
			const remoteHeader = (sideLabels && sideLabels.remoteLabel) || 'Remote';
			let conflictIndex = 0;

			if (mode === 'split') {
				const headRow = createEl(doc, 'div', 'tiddlypwa-diff-split-header');
				headRow.appendChild(createEl(doc, 'div', 'tiddlypwa-diff-split-col-title', localHeader));
				headRow.appendChild(createEl(doc, 'div', 'tiddlypwa-diff-split-col-title', remoteHeader));
				container.appendChild(headRow);

				for (const hunk of hunks) {
					if (hunk.type === 'context') {
						for (const line of hunk.lines || []) {
							const row = createEl(doc, 'div', 'tiddlypwa-diff-split-row');
							row.appendChild(this.buildDiffLine(doc, 'context', ' ', line));
							row.appendChild(this.buildDiffLine(doc, 'context', ' ', line));
							container.appendChild(row);
						}
					} else if (hunk.type === 'local' || hunk.type === 'added') {
						for (const line of hunk.lines || []) {
							const row = createEl(doc, 'div', 'tiddlypwa-diff-split-row');
							row.appendChild(this.buildDiffLine(doc, 'local', '+L', line));
							row.appendChild(this.buildDiffLine(doc, 'context', '', ''));
							container.appendChild(row);
						}
					} else if (hunk.type === 'remote' || hunk.type === 'removed') {
						for (const line of hunk.lines || []) {
							const row = createEl(doc, 'div', 'tiddlypwa-diff-split-row');
							row.appendChild(this.buildDiffLine(doc, 'context', '', ''));
							row.appendChild(this.buildDiffLine(doc, 'remote', '+R', line));
							container.appendChild(row);
						}
					} else if (hunk.type === 'conflict') {
						const block = this.buildConflictHunkBlock(doc, conflictIndex, onPickHunk, sideLabels);
						conflictIndex++;
						const localLines = Array.isArray(hunk.localLines) ? hunk.localLines : hunk.lines || [];
						const remoteLines = Array.isArray(hunk.remoteLines) ? hunk.remoteLines : [];
						const maxLen = Math.max(localLines.length, remoteLines.length, 1);
						for (let i = 0; i < maxLen; i++) {
							const row = createEl(doc, 'div', 'tiddlypwa-diff-split-row');
							const leftText = i < localLines.length ? localLines[i] : '';
							const rightText = i < remoteLines.length ? remoteLines[i] : '';
							row.appendChild(
								this.buildDiffLine(
									doc,
									i < localLines.length ? 'conflict' : 'context',
									i < localLines.length ? 'L' : '',
									leftText,
									i < localLines.length ? 'tiddlypwa-diff-line-local' : '',
								),
							);
							row.appendChild(
								this.buildDiffLine(
									doc,
									i < remoteLines.length ? 'conflict' : 'context',
									i < remoteLines.length ? 'R' : '',
									rightText,
									i < remoteLines.length ? 'tiddlypwa-diff-line-remote' : '',
								),
							);
							block.appendChild(row);
						}
						container.appendChild(block);
					}
				}
				return;
			}

			// Unified mode
			for (const hunk of hunks) {
				if (hunk.type === 'context') {
					for (const line of hunk.lines || []) {
						container.appendChild(this.buildDiffLine(doc, 'context', ' ', line));
					}
				} else if (hunk.type === 'local' || hunk.type === 'added') {
					for (const line of hunk.lines || []) {
						container.appendChild(this.buildDiffLine(doc, 'local', '+L', line));
					}
				} else if (hunk.type === 'remote' || hunk.type === 'removed') {
					for (const line of hunk.lines || []) {
						container.appendChild(this.buildDiffLine(doc, 'remote', '+R', line));
					}
				} else if (hunk.type === 'conflict') {
					const block = this.buildConflictHunkBlock(doc, conflictIndex, onPickHunk, sideLabels);
					conflictIndex++;
					const localLines = Array.isArray(hunk.localLines) ? hunk.localLines : hunk.lines || [];
					const remoteLines = Array.isArray(hunk.remoteLines) ? hunk.remoteLines : [];
					if (localLines.length === 0 && remoteLines.length === 0) {
						for (const line of hunk.lines || []) {
							block.appendChild(this.buildDiffLine(doc, 'conflict', '!', line));
						}
					} else {
						for (const line of localLines) {
							block.appendChild(this.buildDiffLine(doc, 'conflict', 'L', line, 'tiddlypwa-diff-line-local'));
						}
						for (const line of remoteLines) {
							block.appendChild(this.buildDiffLine(doc, 'conflict', 'R', line, 'tiddlypwa-diff-line-remote'));
						}
					}
					container.appendChild(block);
				}
			}
		}

		/**
		 * Builds a single diff line element.
		 * @param {Document} doc - Owner document.
		 * @param {'context' | 'local' | 'remote' | 'conflict'} lineKind - Line classification.
		 * @param {string} gutter - Gutter marker text.
		 * @param {string} code - Line content.
		 * @param {string} [extraClass] - Optional extra CSS class.
		 * @returns {HTMLElement}
		 */
		buildDiffLine(doc, lineKind, gutter, code, extraClass) {
			const cls = extraClass
				? `tiddlypwa-diff-line tiddlypwa-diff-line-${lineKind} ${extraClass}`
				: `tiddlypwa-diff-line tiddlypwa-diff-line-${lineKind}`;
			const row = createEl(doc, 'div', cls);
			row.appendChild(createEl(doc, 'span', 'tiddlypwa-diff-gutter', gutter));
			row.appendChild(createEl(doc, 'span', 'tiddlypwa-diff-code', code));
			return row;
		}

		/**
		 * Renders UI for field-level and text conflicts.
		 * @param {Document} doc - Owner document.
		 * @param {HTMLElement} card - Card element.
		 * @param {ConflictState} state - Normalized conflict state.
		 * @param {MergeEngineApi | null} engine - Optional merge engine.
		 */
		renderFieldConflict(doc, card, state, engine) {
			const localFields = state.localFields || Object.create(null);
			const remoteFields = state.remoteFields || Object.create(null);
			const baseFields = state.baseFields || null;

			const localText = typeof localFields.text === 'string' ? localFields.text : '';
			const remoteText = typeof remoteFields.text === 'string' ? remoteFields.text : '';
			const baseText = baseFields && typeof baseFields.text === 'string' ? baseFields.text : null;

			// Non-text conflicting fields picker
			const nonTextFields = state.conflictingFields.filter(
				(field) => field && field !== 'text' && field !== '*' && !field.startsWith(CONFLICT_FIELD_PREFIX),
			);

			if (nonTextFields.length > 0) {
				const pickerSection = createEl(doc, 'div', 'tiddlypwa-field-pickers');
				pickerSection.appendChild(createEl(doc, 'div', 'tiddlypwa-section-label', 'Conflicting Fields'));

				for (const fieldName of nonTextFields) {
					if (!this.fieldChoices[fieldName]) {
						this.fieldChoices[fieldName] = 'local';
					}
					const row = createEl(doc, 'div', 'tiddlypwa-field-picker-row');
					row.setAttribute('data-field', fieldName);

					row.appendChild(createEl(doc, 'div', 'tiddlypwa-field-picker-name', fieldName));

					const optionsWrap = createEl(doc, 'div', 'tiddlypwa-field-picker-options');
					const localVal = formatFieldValue(localFields[fieldName]);
					const remoteVal = formatFieldValue(remoteFields[fieldName]);

					const localBtn = createEl(doc, 'button', 'tiddlypwa-field-picker-btn');
					localBtn.setAttribute('type', 'button');
					localBtn.setAttribute('data-side', 'local');
					localBtn.appendChild(createEl(doc, 'span', 'tiddlypwa-field-picker-side', state.localLabel));
					localBtn.appendChild(createEl(doc, 'code', 'tiddlypwa-field-picker-val', localVal));

					const remoteBtn = createEl(doc, 'button', 'tiddlypwa-field-picker-btn');
					remoteBtn.setAttribute('type', 'button');
					remoteBtn.setAttribute('data-side', 'remote');
					remoteBtn.appendChild(createEl(doc, 'span', 'tiddlypwa-field-picker-side', state.remoteLabel));
					remoteBtn.appendChild(createEl(doc, 'code', 'tiddlypwa-field-picker-val', remoteVal));

					const syncSelection = () => {
						const chosen = this.fieldChoices[fieldName];
						localBtn.classList.toggle('is-selected', chosen === 'local');
						localBtn.setAttribute('aria-pressed', String(chosen === 'local'));
						remoteBtn.classList.toggle('is-selected', chosen === 'remote');
						remoteBtn.setAttribute('aria-pressed', String(chosen === 'remote'));
					};
					syncSelection();

					localBtn.addEventListener('click', () => {
						this.fieldChoices[fieldName] = 'local';
						syncSelection();
					});
					remoteBtn.addEventListener('click', () => {
						this.fieldChoices[fieldName] = 'remote';
						syncSelection();
					});

					optionsWrap.appendChild(localBtn);
					optionsWrap.appendChild(remoteBtn);
					row.appendChild(optionsWrap);
					pickerSection.appendChild(row);
				}
				card.appendChild(pickerSection);
			}

			// Visual line diff section
			const sideLabels = { localLabel: state.localLabel, remoteLabel: state.remoteLabel };
			const hunks = computeDiffHunks(localText, remoteText, baseText, engine);
			const diffToolbar = createEl(doc, 'div', 'tiddlypwa-diff-toolbar');
			const legend = createEl(doc, 'div', 'tiddlypwa-diff-legend');
			legend.appendChild(createEl(doc, 'span', 'tiddlypwa-diff-chip tiddlypwa-diff-chip-local', state.localLabel));
			legend.appendChild(createEl(doc, 'span', 'tiddlypwa-diff-chip tiddlypwa-diff-chip-remote', state.remoteLabel));
			legend.appendChild(createEl(doc, 'span', 'tiddlypwa-diff-chip tiddlypwa-diff-chip-conflict', 'Conflict'));
			diffToolbar.appendChild(legend);

			const toggleBtn = createEl(
				doc,
				'button',
				'tc-btn-small tiddlypwa-diff-mode-toggle',
				this.diffMode === 'split' ? 'Unified View' : 'Side-by-Side',
			);
			toggleBtn.setAttribute('type', 'button');
			diffToolbar.appendChild(toggleBtn);
			card.appendChild(diffToolbar);

			/** @type {HTMLTextAreaElement | null} */
			let mergedTextarea = null;
			/**
			 * @param {number} hunkIndex
			 * @param {'local' | 'remote'} side
			 */
			const onPickHunk = (hunkIndex, side) => {
				this.hunkChoices[hunkIndex] = side;
				const updatedText = buildInitialMergedText(hunks, localText, this.hunkChoices);
				this.draftMergedText = updatedText;
				if (mergedTextarea) {
					mergedTextarea.value = updatedText;
				}
			};

			const diffView = createEl(doc, 'div', 'tiddlypwa-diff-view');
			this.populateDiffView(doc, diffView, hunks, this.diffMode, onPickHunk, sideLabels);
			card.appendChild(diffView);

			toggleBtn.addEventListener('click', () => {
				this.diffMode = this.diffMode === 'split' ? 'unified' : 'split';
				toggleBtn.textContent = this.diffMode === 'split' ? 'Unified View' : 'Side-by-Side';
				this.populateDiffView(doc, diffView, hunks, this.diffMode, onPickHunk, sideLabels);
			});

			// Editable merged text area
			const mergedSection = createEl(doc, 'div', 'tiddlypwa-merged-section');
			const mergedLabel = createEl(doc, 'label', 'tiddlypwa-section-label', 'Merged Text (editable)');
			const textareaId = `tpwa-merged-${this.conflictTitle.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
			mergedLabel.setAttribute('for', textareaId);
			mergedSection.appendChild(mergedLabel);

			const textarea = doc.createElement('textarea');
			mergedTextarea = textarea;
			textarea.id = textareaId;
			textarea.className = 'tiddlypwa-merged-text';
			textarea.rows = Math.min(
				14,
				Math.max(4, Math.max(localText.split('\n').length, remoteText.split('\n').length) + 2),
			);
			if (this.draftMergedText === null) {
				this.draftMergedText = buildInitialMergedText(hunks, localText, this.hunkChoices);
			}
			textarea.value = this.draftMergedText;
			textarea.addEventListener('input', () => {
				this.draftMergedText = textarea.value;
			});
			mergedSection.appendChild(textarea);
			card.appendChild(mergedSection);

			// Resolution actions
			const actions = createEl(doc, 'div', 'tiddlypwa-conflict-actions');
			const saveMergedBtn = createEl(
				doc,
				'button',
				'tiddlypwa-btn-primary tiddlypwa-btn-save-merged',
				'Save Merged Resolution',
			);
			saveMergedBtn.setAttribute('type', 'button');
			saveMergedBtn.addEventListener('click', () => {
				const resolved = this.composeMergedFields(state, textarea.value, engine);
				this.dispatchResolve('apply-merged', JSON.stringify(resolved));
			});

			actions.appendChild(saveMergedBtn);
			this.appendKeepSideButtons(doc, actions, state);
			card.appendChild(actions);
		}

		/**
		 * Combines auto-merged fields, user-picked non-text fields, and edited merged text.
		 * @param {ConflictState} state - Normalized conflict state.
		 * @param {string} editedText - Current value of the merged-text textarea.
		 * @param {MergeEngineApi | null} engine - Optional merge engine.
		 * @returns {Record<string, unknown>}
		 */
		composeMergedFields(state, editedText, engine) {
			/** @type {Record<string, unknown>} */
			let merged = Object.create(null);

			if (engine && typeof engine.mergeTiddler === 'function' && (state.localFields || state.remoteFields)) {
				try {
					const result = engine.mergeTiddler(state.baseFields, state.localFields, state.remoteFields);
					if (result && result.mergedFields && typeof result.mergedFields === 'object') {
						merged = Object.assign(Object.create(null), result.mergedFields);
					}
				} catch (_err) {
					merged = Object.create(null);
				}
			}

			if (Object.keys(merged).length === 0) {
				if (state.baseFields) Object.assign(merged, state.baseFields);
				if (state.remoteFields) Object.assign(merged, state.remoteFields);
				if (state.localFields) Object.assign(merged, state.localFields);
			}

			// Apply user per-field picks
			const localFields = state.localFields || Object.create(null);
			const remoteFields = state.remoteFields || Object.create(null);
			for (const [fieldName, side] of Object.entries(this.fieldChoices)) {
				const chosenSource = side === 'remote' ? remoteFields : localFields;
				if (Object.prototype.hasOwnProperty.call(chosenSource, fieldName) && chosenSource[fieldName] !== undefined) {
					merged[fieldName] = chosenSource[fieldName];
				} else {
					delete merged[fieldName];
				}
			}

			merged.text = editedText;
			const clean = stripConflictMetadata(merged);
			if (state.origTitle) {
				clean.title = state.origTitle;
			}
			return clean;
		}

		/**
		 * Selectively refreshes the widget when the conflict tiddler or canonical tiddler changes.
		 * @param {Record<string, unknown>} changedTiddlers - Map of changed tiddler titles.
		 * @returns {boolean}
		 */
		refresh(changedTiddlers) {
			const changedAttributes = this.computeAttributes();
			if (
				changedAttributes.conflictTitle ||
				(this.conflictTitle && changedTiddlers[this.conflictTitle]) ||
				(this.origTitle && changedTiddlers[this.origTitle])
			) {
				this.refreshSelf();
				return true;
			}
			return false;
		}
	}

	exports['tiddlypwa-conflict-resolver'] = ConflictResolverWidget;
})();
