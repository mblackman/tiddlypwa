/*\
title: $:/plugins/mblackman/tiddlypwa/merge_engine.js
type: application/javascript
module-type: library

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
/// <reference types="npm:tw5-typed" />
(function () {
	'use strict';

	const MAX_MYERS_EDIT_DISTANCE = 2000;

	const BINARY_OR_STRUCTURED_EXACT_TYPES = new Set([
		'application/pdf',
		'application/json',
		'application/x-tiddler-dictionary',
		'application/octet-stream',
	]);

	const METADATA_FIELDS = new Set(['modified', 'modifier', 'revision']);

	/**
	 * @typedef {'context' | 'local' | 'remote' | 'conflict' | 'added' | 'removed'} DiffHunkType
	 */

	/**
	 * @typedef {Object} DiffHunk
	 * @property {DiffHunkType} type - Hunk classification.
	 * @property {string[]} lines - Primary lines for this hunk.
	 * @property {string[]} [localLines] - Local-side lines for non-context hunks.
	 * @property {string[]} [remoteLines] - Remote-side lines for non-context hunks.
	 * @property {string[]} [baseLines] - Base-side lines for 3-way hunks.
	 * @property {number} localStart - 1-based starting line number in local text.
	 * @property {number} remoteStart - 1-based starting line number in remote text.
	 */

	/**
	 * @typedef {Object} TextMergeResult
	 * @property {'clean' | 'conflict'} status - Whether the text merged cleanly.
	 * @property {string} text - Merged text (with conflict markers when status is 'conflict').
	 * @property {DiffHunk[]} hunks - Line diff hunks describing the merge.
	 */

	/**
	 * @typedef {Object} MergeResult
	 * @property {'clean' | 'conflict'} status - Overall merge status.
	 * @property {'merged' | 'field-conflict' | 'binary-conflict' | 'delete-conflict'} kind - Merge outcome kind.
	 * @property {Record<string, unknown> | null} mergedFields - Merged tiddler fields, or null if both deleted.
	 * @property {string[]} autoMergedFields - Semantic fields auto-merged without conflict.
	 * @property {string[]} conflictingFields - Fields that could not be auto-merged.
	 * @property {TextMergeResult} [textMerge] - Detailed text merge result when text was diffed/merged.
	 * @property {'local' | 'remote'} [deleteSide] - Which side deleted the tiddler in a delete-conflict.
	 */

	/**
	 * @typedef {Object} DiffOp
	 * @property {'equal' | 'delete' | 'insert'} op - Edit operation.
	 * @property {string} line - Line content.
	 */

	/**
	 * @typedef {Object} BaseChangeRegion
	 * @property {number} baseStart - Inclusive start index in base lines.
	 * @property {number} baseEnd - Exclusive end index in base lines.
	 * @property {string[]} lines - Replacement lines on this side.
	 */

	/**
	 * Checks whether a value is a non-null plain object.
	 * @param {unknown} value - Candidate value.
	 * @returns {value is Record<string, unknown>} True if plain object.
	 */
	function isPlainObject(value) {
		if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) {
			return false;
		}
		const proto = Object.getPrototypeOf(value);
		return proto === Object.prototype || proto === null;
	}

	/**
	 * Creates a safe shallow/deep clone of a field value so callers cannot alias inputs.
	 * @param {unknown} value - Field value.
	 * @returns {unknown} Cloned value.
	 */
	function cloneValue(value) {
		if (value instanceof Date) {
			return new Date(value.getTime());
		}
		if (Array.isArray(value)) {
			return value.map(cloneValue);
		}
		if (isPlainObject(value)) {
			/** @type {Record<string, unknown>} */
			const out = {};
			const keys = Object.keys(value);
			for (let i = 0; i < keys.length; i++) {
				const k = keys[i];
				out[k] = cloneValue(value[k]);
			}
			return out;
		}
		return value;
	}

	/**
	 * Clones a tiddler fields object.
	 * @param {Record<string, unknown>} fields - Tiddler fields object.
	 * @returns {Record<string, unknown>} Cloned fields object.
	 */
	function cloneFields(fields) {
		/** @type {Record<string, unknown>} */
		const out = {};
		const keys = Object.keys(fields);
		for (let i = 0; i < keys.length; i++) {
			const k = keys[i];
			if (fields[k] !== undefined) {
				out[k] = cloneValue(fields[k]);
			}
		}
		return out;
	}

	/**
	 * Deep-compares two field values for equality.
	 * @param {unknown} a - First value.
	 * @param {unknown} b - Second value.
	 * @returns {boolean} True if equal.
	 */
	function valuesEqual(a, b) {
		if (Object.is(a, b)) return true;
		if (a instanceof Date && b instanceof Date) {
			return a.getTime() === b.getTime();
		}
		if (Array.isArray(a) && Array.isArray(b)) {
			if (a.length !== b.length) return false;
			for (let i = 0; i < a.length; i++) {
				if (!valuesEqual(a[i], b[i])) return false;
			}
			return true;
		}
		if (isPlainObject(a) && isPlainObject(b)) {
			const keysA = Object.keys(a);
			const keysB = Object.keys(b);
			if (keysA.length !== keysB.length) return false;
			for (let i = 0; i < keysA.length; i++) {
				const k = keysA[i];
				if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
				if (!valuesEqual(a[k], b[k])) return false;
			}
			return true;
		}
		return false;
	}

	/**
	 * Compares two string arrays for exact element-by-element equality.
	 * @param {readonly string[]} a - First array.
	 * @param {readonly string[]} b - Second array.
	 * @returns {boolean} True if identical.
	 */
	function stringArraysEqual(a, b) {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (a[i] !== b[i]) return false;
		}
		return true;
	}

	/**
	 * Parses a TiddlyWiki title list (string or array) into unique titles in first-seen order.
	 * Preserves `[[Multi Word Tag]]` bracketed titles.
	 * @param {unknown} value - Title list string or array.
	 * @returns {string[]} Parsed list of unique titles.
	 */
	function parseTitleList(value) {
		if (value == null) return [];
		/** @type {string[]} */
		const raw = [];
		if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i++) {
				const item = value[i];
				if (typeof item === 'string') {
					if (item.length > 0) raw.push(item);
				} else if (item != null) {
					const s = String(item);
					if (s.length > 0) raw.push(s);
				}
			}
		} else if (typeof value === 'string') {
			const len = value.length;
			let pos = 0;
			while (pos < len) {
				while (pos < len && /\s/.test(value[pos])) {
					pos++;
				}
				if (pos >= len) break;
				if (value[pos] === '[' && value[pos + 1] === '[') {
					let closeIdx = value.indexOf(']]', pos + 2);
					while (closeIdx !== -1 && value[closeIdx + 2] === ']') {
						closeIdx++;
					}
					if (closeIdx !== -1) {
						const token = value.slice(pos + 2, closeIdx);
						if (token.length > 0) raw.push(token);
						pos = closeIdx + 2;
						continue;
					}
				}
				const start = pos;
				while (pos < len && !/\s/.test(value[pos])) {
					pos++;
				}
				const token = value.slice(start, pos);
				if (token.length > 0) raw.push(token);
			}
		} else {
			return [];
		}
		/** @type {string[]} */
		const result = [];
		const seen = new Set();
		for (let i = 0; i < raw.length; i++) {
			const title = raw[i];
			if (!seen.has(title)) {
				seen.add(title);
				result.push(title);
			}
		}
		return result;
	}

	/**
	 * Serializes a list of titles into a TiddlyWiki title list string.
	 * Wraps titles containing whitespace or brackets in `[[...]]`.
	 * @param {readonly string[] | null | undefined} list - Array of titles.
	 * @returns {string} Serialized title list.
	 */
	function stringifyTitleList(list) {
		if (!Array.isArray(list) || list.length === 0) return '';
		/** @type {string[]} */
		const parts = [];
		for (let i = 0; i < list.length; i++) {
			const item = list[i];
			if (typeof item !== 'string' || item.length === 0) continue;
			if (/[\s[\]]/.test(item)) {
				parts.push(`[[${item}]]`);
			} else {
				parts.push(item);
			}
		}
		return parts.join(' ');
	}

	/**
	 * Returns true if the tiddler fields represent a binary or structured payload that must
	 * never be line-merged or field-auto-merged when differing.
	 * @param {Record<string, unknown> | null | undefined} fields - Tiddler fields.
	 * @returns {boolean} True for binary/structured tiddlers.
	 */
	function isBinaryOrStructuredTiddler(fields) {
		if (!fields || typeof fields !== 'object') return false;
		if (fields._canonical_uri !== undefined && fields._canonical_uri !== null) {
			if (String(fields._canonical_uri).trim().length > 0) {
				return true;
			}
		}
		if (typeof fields.encoding === 'string' && fields.encoding.trim().toLowerCase() === 'base64') {
			return true;
		}
		if (typeof fields.type === 'string') {
			const mime = fields.type.split(';')[0].trim().toLowerCase();
			if (
				mime.startsWith('image/') ||
				mime.startsWith('audio/') ||
				mime.startsWith('video/') ||
				BINARY_OR_STRUCTURED_EXACT_TYPES.has(mime)
			) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Splits text into lines using a lossless bijection (`''` -> `[]`).
	 * @param {string} text - Input text.
	 * @returns {string[]} Array of lines.
	 */
	function splitLines(text) {
		if (typeof text !== 'string' || text.length === 0) return [];
		return text.split('\n');
	}

	/**
	 * Computes a Myers O(ND) shortest edit script between two line arrays.
	 * Falls back to a single replace block if edit distance exceeds MAX_MYERS_EDIT_DISTANCE.
	 * @param {readonly string[]} a - Source lines.
	 * @param {readonly string[]} b - Target lines.
	 * @returns {DiffOp[]} Edit operations transforming `a` into `b`.
	 */
	function myersDiff(a, b) {
		let prefix = 0;
		const minLen = Math.min(a.length, b.length);
		while (prefix < minLen && a[prefix] === b[prefix]) {
			prefix++;
		}
		let suffix = 0;
		while (
			suffix < minLen - prefix &&
			a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
		) {
			suffix++;
		}

		const midA = a.slice(prefix, a.length - suffix);
		const midB = b.slice(prefix, b.length - suffix);
		const n = midA.length;
		const m = midB.length;

		/** @type {DiffOp[]} */
		const ops = [];
		for (let i = 0; i < prefix; i++) {
			ops.push({ op: 'equal', line: a[i] });
		}

		if (n === 0) {
			for (let j = 0; j < m; j++) {
				ops.push({ op: 'insert', line: midB[j] });
			}
		} else if (m === 0) {
			for (let i = 0; i < n; i++) {
				ops.push({ op: 'delete', line: midA[i] });
			}
		} else {
			const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE);
			const offset = maxD;
			const v = new Int32Array(2 * maxD + 1);
			/** @type {Int32Array[]} */
			const trace = [];
			let foundD = -1;

			for (let d = 0; d <= maxD; d++) {
				trace.push(v.slice(offset - d, offset + d + 1));
				for (let k = -d; k <= d; k += 2) {
					let x;
					if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
						x = v[offset + k + 1];
					} else {
						x = v[offset + k - 1] + 1;
					}
					let y = x - k;
					while (x < n && y < m && midA[x] === midB[y]) {
						x++;
						y++;
					}
					v[offset + k] = x;
					if (x >= n && y >= m) {
						foundD = d;
						break;
					}
				}
				if (foundD !== -1) break;
			}

			if (foundD === -1) {
				for (let i = 0; i < n; i++) {
					ops.push({ op: 'delete', line: midA[i] });
				}
				for (let j = 0; j < m; j++) {
					ops.push({ op: 'insert', line: midB[j] });
				}
			} else {
				/** @type {DiffOp[]} */
				const midOps = [];
				let x = n;
				let y = m;
				for (let d = foundD; d > 0; d--) {
					const prevSlice = trace[d];
					const k = x - y;
					let prevK;
					if (
						k === -d ||
						(k !== d && prevSlice[k - 1 + d] < prevSlice[k + 1 + d])
					) {
						prevK = k + 1;
					} else {
						prevK = k - 1;
					}
					const prevX = prevSlice[prevK + d];
					const prevY = prevX - prevK;
					while (x > prevX && y > prevY) {
						midOps.push({ op: 'equal', line: midA[x - 1] });
						x--;
						y--;
					}
					if (x === prevX) {
						midOps.push({ op: 'insert', line: midB[y - 1] });
					} else {
						midOps.push({ op: 'delete', line: midA[x - 1] });
					}
					x = prevX;
					y = prevY;
				}
				while (x > 0 && y > 0) {
					midOps.push({ op: 'equal', line: midA[x - 1] });
					x--;
					y--;
				}
				for (let i = midOps.length - 1; i >= 0; i--) {
					ops.push(midOps[i]);
				}
			}
		}

		for (let i = a.length - suffix; i < a.length; i++) {
			ops.push({ op: 'equal', line: a[i] });
		}
		return ops;
	}

	/**
	 * Converts a 2-way diff (`base -> side`) into sorted base-anchored change regions.
	 * @param {readonly DiffOp[]} ops - Edit operations from base to side.
	 * @returns {BaseChangeRegion[]} Sorted list of change regions.
	 */
	function opsToBaseChanges(ops) {
		/** @type {BaseChangeRegion[]} */
		const changes = [];
		let baseIdx = 0;
		let i = 0;
		while (i < ops.length) {
			if (ops[i].op === 'equal') {
				baseIdx++;
				i++;
				continue;
			}
			const baseStart = baseIdx;
			/** @type {string[]} */
			const sideLines = [];
			while (i < ops.length && ops[i].op !== 'equal') {
				if (ops[i].op === 'delete') {
					baseIdx++;
				} else {
					sideLines.push(ops[i].line);
				}
				i++;
			}
			changes.push({
				baseStart,
				baseEnd: baseIdx,
				lines: sideLines,
			});
		}
		return changes;
	}

	/**
	 * Reconstructs a side's lines across a base interval `[regStart, regEnd)` given its changes.
	 * @param {readonly string[]} baseLines - Full base lines.
	 * @param {readonly BaseChangeRegion[]} group - Change regions on this side within the interval.
	 * @param {number} regStart - Inclusive base start index.
	 * @param {number} regEnd - Exclusive base end index.
	 * @returns {string[]} Reconstructed lines for this side.
	 */
	function reconstructSideSlice(baseLines, group, regStart, regEnd) {
		/** @type {string[]} */
		const out = [];
		let bPos = regStart;
		for (let i = 0; i < group.length; i++) {
			const c = group[i];
			for (let k = bPos; k < c.baseStart; k++) {
				out.push(baseLines[k]);
			}
			for (let k = 0; k < c.lines.length; k++) {
				out.push(c.lines[k]);
			}
			bPos = c.baseEnd;
		}
		for (let k = bPos; k < regEnd; k++) {
			out.push(baseLines[k]);
		}
		return out;
	}

	/**
	 * Computes 2-way line diff hunks between local and remote text.
	 * @param {readonly string[]} localLines - Local lines.
	 * @param {readonly string[]} remoteLines - Remote lines.
	 * @returns {DiffHunk[]} 2-way diff hunks.
	 */
	function computeTwoWayLineDiff(localLines, remoteLines) {
		const ops = myersDiff(localLines, remoteLines);
		/** @type {DiffHunk[]} */
		const hunks = [];
		let localIdx = 0;
		let remoteIdx = 0;
		let i = 0;

		while (i < ops.length) {
			if (ops[i].op === 'equal') {
				const localStart = localIdx + 1;
				const remoteStart = remoteIdx + 1;
				/** @type {string[]} */
				const lines = [];
				while (i < ops.length && ops[i].op === 'equal') {
					lines.push(ops[i].line);
					localIdx++;
					remoteIdx++;
					i++;
				}
				hunks.push({
					type: 'context',
					lines,
					localStart,
					remoteStart,
				});
			} else {
				const localStart = localIdx + 1;
				const remoteStart = remoteIdx + 1;
				/** @type {string[]} */
				const delLines = [];
				/** @type {string[]} */
				const insLines = [];
				while (i < ops.length && ops[i].op !== 'equal') {
					if (ops[i].op === 'delete') {
						delLines.push(ops[i].line);
						localIdx++;
					} else {
						insLines.push(ops[i].line);
						remoteIdx++;
					}
					i++;
				}
				if (delLines.length > 0 && insLines.length > 0) {
					hunks.push({
						type: 'conflict',
						lines: delLines,
						localLines: delLines,
						remoteLines: insLines,
						localStart,
						remoteStart,
					});
				} else if (delLines.length > 0) {
					hunks.push({
						type: 'removed',
						lines: delLines,
						localLines: delLines,
						remoteLines: [],
						localStart,
						remoteStart,
					});
				} else if (insLines.length > 0) {
					hunks.push({
						type: 'added',
						lines: insLines,
						localLines: [],
						remoteLines: insLines,
						localStart,
						remoteStart,
					});
				}
			}
		}
		return hunks;
	}

	/**
	 * Computes 3-way line diff hunks using a common base text.
	 * Strictly non-overlapping changes produce `'local'` / `'remote'` hunks;
	 * overlapping or adjacent conflicting changes produce `'conflict'` hunks.
	 * @param {readonly string[]} baseLines - Common ancestor lines.
	 * @param {readonly string[]} localLines - Local lines.
	 * @param {readonly string[]} remoteLines - Remote lines.
	 * @returns {DiffHunk[]} 3-way diff hunks.
	 */
	function computeThreeWayLineDiff(baseLines, localLines, remoteLines) {
		const localChanges = opsToBaseChanges(myersDiff(baseLines, localLines));
		const remoteChanges = opsToBaseChanges(myersDiff(baseLines, remoteLines));

		/** @type {DiffHunk[]} */
		const hunks = [];
		let li = 0;
		let ri = 0;
		let baseCursor = 0;
		let localCursor = 0;
		let remoteCursor = 0;

		while (li < localChanges.length || ri < remoteChanges.length) {
			/** @type {BaseChangeRegion[]} */
			const lGroup = [];
			/** @type {BaseChangeRegion[]} */
			const rGroup = [];
			let regStart = 0;
			let regEnd = 0;

			if (
				ri >= remoteChanges.length ||
				(li < localChanges.length && localChanges[li].baseStart <= remoteChanges[ri].baseStart)
			) {
				const seed = localChanges[li++];
				lGroup.push(seed);
				regStart = seed.baseStart;
				regEnd = seed.baseEnd;
			} else {
				const seed = remoteChanges[ri++];
				rGroup.push(seed);
				regStart = seed.baseStart;
				regEnd = seed.baseEnd;
			}

			let expanded = true;
			while (expanded) {
				expanded = false;
				while (li < localChanges.length && localChanges[li].baseStart <= regEnd) {
					const c = localChanges[li++];
					lGroup.push(c);
					if (c.baseEnd > regEnd) regEnd = c.baseEnd;
					expanded = true;
				}
				while (ri < remoteChanges.length && remoteChanges[ri].baseStart <= regEnd) {
					const c = remoteChanges[ri++];
					rGroup.push(c);
					if (c.baseEnd > regEnd) regEnd = c.baseEnd;
					expanded = true;
				}
			}

			if (baseCursor < regStart) {
				const ctxLines = baseLines.slice(baseCursor, regStart);
				hunks.push({
					type: 'context',
					lines: ctxLines,
					localStart: localCursor + 1,
					remoteStart: remoteCursor + 1,
				});
				const count = regStart - baseCursor;
				baseCursor = regStart;
				localCursor += count;
				remoteCursor += count;
			}

			const bSlice = baseLines.slice(regStart, regEnd);
			const lSlice = reconstructSideSlice(baseLines, lGroup, regStart, regEnd);
			const rSlice = reconstructSideSlice(baseLines, rGroup, regStart, regEnd);
			const hunkLocalStart = localCursor + 1;
			const hunkRemoteStart = remoteCursor + 1;

			if (stringArraysEqual(lSlice, rSlice)) {
				if (lSlice.length > 0) {
					hunks.push({
						type: 'context',
						lines: lSlice,
						localStart: hunkLocalStart,
						remoteStart: hunkRemoteStart,
					});
				}
			} else if (stringArraysEqual(lSlice, bSlice)) {
				hunks.push({
					type: 'remote',
					lines: rSlice,
					baseLines: bSlice,
					localLines: lSlice,
					remoteLines: rSlice,
					localStart: hunkLocalStart,
					remoteStart: hunkRemoteStart,
				});
			} else if (stringArraysEqual(rSlice, bSlice)) {
				hunks.push({
					type: 'local',
					lines: lSlice,
					baseLines: bSlice,
					localLines: lSlice,
					remoteLines: rSlice,
					localStart: hunkLocalStart,
					remoteStart: hunkRemoteStart,
				});
			} else {
				hunks.push({
					type: 'conflict',
					lines: lSlice,
					baseLines: bSlice,
					localLines: lSlice,
					remoteLines: rSlice,
					localStart: hunkLocalStart,
					remoteStart: hunkRemoteStart,
				});
			}

			baseCursor = regEnd;
			localCursor += lSlice.length;
			remoteCursor += rSlice.length;
		}

		if (baseCursor < baseLines.length) {
			hunks.push({
				type: 'context',
				lines: baseLines.slice(baseCursor),
				localStart: localCursor + 1,
				remoteStart: remoteCursor + 1,
			});
		}

		return hunks;
	}

	/**
	 * Computes line-level diff hunks between local and remote text, optionally using a common base.
	 * @param {string} localText - Local text content.
	 * @param {string} remoteText - Remote text content.
	 * @param {string | null} [baseText] - Optional common ancestor text.
	 * @returns {DiffHunk[]} Array of diff hunks.
	 */
	function computeLineDiff(localText, remoteText, baseText) {
		const localLines = splitLines(typeof localText === 'string' ? localText : '');
		const remoteLines = splitLines(typeof remoteText === 'string' ? remoteText : '');
		if (baseText !== undefined && baseText !== null) {
			const baseLines = splitLines(typeof baseText === 'string' ? baseText : '');
			return computeThreeWayLineDiff(baseLines, localLines, remoteLines);
		}
		return computeTwoWayLineDiff(localLines, remoteLines);
	}

	/**
	 * Renders merged text from diff hunks, inserting conflict markers for conflicting hunks.
	 * @param {readonly DiffHunk[]} hunks - Diff hunks.
	 * @returns {string} Rendered text.
	 */
	function renderTextFromHunks(hunks) {
		/** @type {string[]} */
		const out = [];
		for (let i = 0; i < hunks.length; i++) {
			const h = hunks[i];
			if (h.type === 'context' || h.type === 'local' || h.type === 'remote') {
				for (let j = 0; j < h.lines.length; j++) {
					out.push(h.lines[j]);
				}
			} else {
				const lLines = h.localLines ?? (h.type === 'removed' ? h.lines : []);
				const rLines = h.remoteLines ?? (h.type === 'added' ? h.lines : []);
				out.push('<<<<<<< LOCAL');
				for (let j = 0; j < lLines.length; j++) {
					out.push(lLines[j]);
				}
				out.push('=======');
				for (let j = 0; j < rLines.length; j++) {
					out.push(rLines[j]);
				}
				out.push('>>>>>>> REMOTE');
			}
		}
		return out.join('\n');
	}

	/**
	 * Parses a TiddlyWiki or ISO timestamp into epoch milliseconds for ordering.
	 * @param {unknown} value - Candidate timestamp value.
	 * @returns {number} Epoch milliseconds, or NaN if unparseable.
	 */
	function parseTimestampMs(value) {
		if (value instanceof Date) {
			return value.getTime();
		}
		if (typeof value === 'number' && Number.isFinite(value)) {
			return value;
		}
		if (typeof value !== 'string') return Number.NaN;
		const trimmed = value.trim();
		if (/^\d{14,17}$/.test(trimmed)) {
			const year = Number(trimmed.slice(0, 4));
			const month = Number(trimmed.slice(4, 6)) - 1;
			const day = Number(trimmed.slice(6, 8));
			const hour = Number(trimmed.slice(8, 10));
			const min = Number(trimmed.slice(10, 12));
			const sec = Number(trimmed.slice(12, 14));
			const ms = trimmed.length > 14 ? Number(trimmed.slice(14).padEnd(3, '0')) : 0;
			return Date.UTC(year, month, day, hour, min, sec, ms);
		}
		return Date.parse(trimmed);
	}

	/**
	 * Compares two `modified` timestamp values.
	 * Returns > 0 if `a` is newer than `b`, < 0 if `b` is newer, 0 if equal.
	 * @param {unknown} a - First timestamp.
	 * @param {unknown} b - Second timestamp.
	 * @returns {number} Comparison sign.
	 */
	function compareTimestamps(a, b) {
		const aPresent = a !== undefined && a !== null && a !== '';
		const bPresent = b !== undefined && b !== null && b !== '';
		if (!aPresent && !bPresent) return 0;
		if (aPresent && !bPresent) return 1;
		if (!aPresent && bPresent) return -1;
		const aMs = parseTimestampMs(a);
		const bMs = parseTimestampMs(b);
		if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
			if (aMs !== bMs) return aMs - bMs;
		}
		const aStr = String(a);
		const bStr = String(b);
		if (aStr < bStr) return -1;
		if (aStr > bStr) return 1;
		return 0;
	}

	/**
	 * Resolves non-semantic metadata fields (`modified`, `modifier`, `revision`) deterministically
	 * by picking the latest `modified` and its corresponding `modifier`.
	 * @param {Record<string, unknown>} target - Target mergedFields object to populate.
	 * @param {Record<string, unknown>} local - Local tiddler fields.
	 * @param {Record<string, unknown>} remote - Remote tiddler fields.
	 */
	function applyResolvedMetadata(target, local, remote) {
		const hasLocalMod = local.modified !== undefined;
		const hasRemoteMod = remote.modified !== undefined;
		const hasLocalModifier = local.modifier !== undefined;
		const hasRemoteModifier = remote.modifier !== undefined;

		if (hasLocalMod || hasRemoteMod) {
			const cmp = compareTimestamps(local.modified, remote.modified);
			if (cmp > 0) {
				target.modified = cloneValue(local.modified);
				if (hasLocalModifier) {
					target.modifier = cloneValue(local.modifier);
				} else if (hasRemoteModifier) {
					target.modifier = cloneValue(remote.modifier);
				}
			} else if (cmp < 0) {
				target.modified = cloneValue(remote.modified);
				if (hasRemoteModifier) {
					target.modifier = cloneValue(remote.modifier);
				} else if (hasLocalModifier) {
					target.modifier = cloneValue(local.modifier);
				}
			} else {
				target.modified = cloneValue(hasLocalMod ? local.modified : remote.modified);
				if (hasLocalModifier && hasRemoteModifier) {
					const lm = String(local.modifier);
					const rm = String(remote.modifier);
					target.modifier = cloneValue(lm <= rm ? local.modifier : remote.modifier);
				} else if (hasLocalModifier) {
					target.modifier = cloneValue(local.modifier);
				} else if (hasRemoteModifier) {
					target.modifier = cloneValue(remote.modifier);
				}
			}
		} else if (hasLocalModifier || hasRemoteModifier) {
			if (hasLocalModifier && hasRemoteModifier) {
				const lm = String(local.modifier);
				const rm = String(remote.modifier);
				target.modifier = cloneValue(lm <= rm ? local.modifier : remote.modifier);
			} else if (hasLocalModifier) {
				target.modifier = cloneValue(local.modifier);
			} else {
				target.modifier = cloneValue(remote.modifier);
			}
		}

		const hasLocalRev = local.revision !== undefined;
		const hasRemoteRev = remote.revision !== undefined;
		if (hasLocalRev && hasRemoteRev) {
			const lr = Number(local.revision);
			const rr = Number(remote.revision);
			if (Number.isFinite(lr) && Number.isFinite(rr)) {
				target.revision = lr >= rr ? cloneValue(local.revision) : cloneValue(remote.revision);
			} else {
				const ls = String(local.revision);
				const rs = String(remote.revision);
				target.revision = ls >= rs ? cloneValue(local.revision) : cloneValue(remote.revision);
			}
		} else if (hasLocalRev) {
			target.revision = cloneValue(local.revision);
		} else if (hasRemoteRev) {
			target.revision = cloneValue(remote.revision);
		}
	}

	/**
	 * Performs a deterministic 3-way set merge on TiddlyWiki `tags`:
	 * `(base - removedLocal - removedRemote) U addedLocal U addedRemote`.
	 * @param {unknown} baseTags - Ancestor tags field.
	 * @param {unknown} localTags - Local tags field.
	 * @param {unknown} remoteTags - Remote tags field.
	 * @returns {{ merged: string[], localList: string[], remoteList: string[], changed: boolean }} Merged tag result.
	 */
	function mergeTagsThreeWay(baseTags, localTags, remoteTags) {
		const bList = parseTitleList(baseTags);
		const lList = parseTitleList(localTags);
		const rList = parseTitleList(remoteTags);

		const bSet = new Set(bList);
		const lSet = new Set(lList);
		const rSet = new Set(rList);

		/** @type {string[]} */
		const surviving = [];
		for (let i = 0; i < bList.length; i++) {
			const tag = bList[i];
			if (lSet.has(tag) && rSet.has(tag)) {
				surviving.push(tag);
			}
		}

		/** @type {string[]} */
		const addedLocal = [];
		for (let i = 0; i < lList.length; i++) {
			const tag = lList[i];
			if (!bSet.has(tag)) addedLocal.push(tag);
		}

		/** @type {string[]} */
		const addedRemote = [];
		for (let i = 0; i < rList.length; i++) {
			const tag = rList[i];
			if (!bSet.has(tag)) addedRemote.push(tag);
		}

		/** @type {string[]} */
		const added = [];
		const addedSeen = new Set(surviving);
		if (addedLocal.length > 0 && addedRemote.length > 0) {
			/** @type {string[]} */
			const combined = [];
			for (let i = 0; i < addedLocal.length; i++) {
				if (!addedSeen.has(addedLocal[i])) {
					addedSeen.add(addedLocal[i]);
					combined.push(addedLocal[i]);
				}
			}
			for (let i = 0; i < addedRemote.length; i++) {
				if (!addedSeen.has(addedRemote[i])) {
					addedSeen.add(addedRemote[i]);
					combined.push(addedRemote[i]);
				}
			}
			combined.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
			for (let i = 0; i < combined.length; i++) {
				added.push(combined[i]);
			}
		} else {
			const single = addedLocal.length > 0 ? addedLocal : addedRemote;
			for (let i = 0; i < single.length; i++) {
				if (!addedSeen.has(single[i])) {
					addedSeen.add(single[i]);
					added.push(single[i]);
				}
			}
		}

		const merged = surviving.concat(added);
		const changed = !stringArraysEqual(lList, rList);
		return { merged, localList: lList, remoteList: rList, changed };
	}

	/**
	 * Collects sorted unique semantic field keys across one or more tiddler objects.
	 * @param {...(Record<string, unknown> | null | undefined)} objs - Tiddler field objects.
	 * @returns {string[]} Sorted semantic field names.
	 */
	function collectSemanticKeys(...objs) {
		const keySet = new Set();
		for (let i = 0; i < objs.length; i++) {
			const obj = objs[i];
			if (!obj || typeof obj !== 'object') continue;
			const keys = Object.keys(obj);
			for (let j = 0; j < keys.length; j++) {
				const k = keys[j];
				if (!METADATA_FIELDS.has(k) && obj[k] !== undefined) {
					keySet.add(k);
				}
			}
		}
		return Array.from(keySet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	}

	/**
	 * Compares a semantic field value between two tiddlers (normalizing `tags`).
	 * @param {string} key - Field name.
	 * @param {unknown} a - First value.
	 * @param {unknown} b - Second value.
	 * @returns {boolean} True if semantically equal.
	 */
	function semanticFieldEqual(key, a, b) {
		if (key === 'tags') {
			return stringifyTitleList(parseTitleList(a)) === stringifyTitleList(parseTitleList(b));
		}
		return valuesEqual(a, b);
	}

	/**
	 * Performs a deterministic 3-way (or conservative 2-way when `base` is null/undefined)
	 * field-level merge of a TiddlyWiki tiddler.
	 * @param {Record<string, unknown> | null | undefined} base - Common ancestor fields, or null/undefined.
	 * @param {Record<string, unknown> | null} local - Local tiddler fields, or null if deleted.
	 * @param {Record<string, unknown> | null} remote - Remote tiddler fields, or null if deleted.
	 * @returns {MergeResult} Structured merge outcome.
	 */
	function mergeTiddler(base, local, remote) {
		const localDeleted = local === null || local === undefined;
		const remoteDeleted = remote === null || remote === undefined;

		// 1. Both deleted -> clean
		if (localDeleted && remoteDeleted) {
			return {
				status: 'clean',
				kind: 'merged',
				mergedFields: null,
				autoMergedFields: [],
				conflictingFields: [],
			};
		}

		// 2. Delete vs Edit -> NEVER auto-resolve
		if (localDeleted || remoteDeleted) {
			/** @type {'local' | 'remote'} */
			const deleteSide = localDeleted ? 'local' : 'remote';
			const surviving = /** @type {Record<string, unknown>} */ (localDeleted ? remote : local);
			return {
				status: 'conflict',
				kind: 'delete-conflict',
				mergedFields: cloneFields(surviving),
				autoMergedFields: [],
				conflictingFields: ['*'],
				deleteSide,
			};
		}

		const localObj = /** @type {Record<string, unknown>} */ (local);
		const remoteObj = /** @type {Record<string, unknown>} */ (remote);
		const baseObj = base !== null && base !== undefined ? base : null;

		// 3. Binary or structured MIME types -> NEVER line-merge or field-auto-merge if differing
		if (
			isBinaryOrStructuredTiddler(baseObj) ||
			isBinaryOrStructuredTiddler(localObj) ||
			isBinaryOrStructuredTiddler(remoteObj)
		) {
			const keys = collectSemanticKeys(localObj, remoteObj);
			/** @type {string[]} */
			const differing = [];
			for (let i = 0; i < keys.length; i++) {
				const k = keys[i];
				if (!semanticFieldEqual(k, localObj[k], remoteObj[k])) {
					differing.push(k);
				}
			}
			if (differing.length === 0) {
				/** @type {Record<string, unknown>} */
				const mergedFields = {};
				for (let i = 0; i < keys.length; i++) {
					const k = keys[i];
					if (localObj[k] !== undefined) {
						mergedFields[k] = cloneValue(localObj[k]);
					}
				}
				applyResolvedMetadata(mergedFields, localObj, remoteObj);
				return {
					status: 'clean',
					kind: 'merged',
					mergedFields,
					autoMergedFields: [],
					conflictingFields: [],
				};
			}
			return {
				status: 'conflict',
				kind: 'binary-conflict',
				mergedFields: cloneFields(localObj),
				autoMergedFields: [],
				conflictingFields: differing,
			};
		}

		// 4. Missing base -> conservative 2-way comparison
		if (baseObj === null) {
			const keys = collectSemanticKeys(localObj, remoteObj);
			/** @type {Record<string, unknown>} */
			const mergedFields = {};
			/** @type {string[]} */
			const conflictingFields = [];
			/** @type {TextMergeResult | undefined} */
			let textMerge;

			for (let i = 0; i < keys.length; i++) {
				const k = keys[i];
				if (semanticFieldEqual(k, localObj[k], remoteObj[k])) {
					if (localObj[k] !== undefined) {
						mergedFields[k] = k === 'tags' ? stringifyTitleList(parseTitleList(localObj[k])) : cloneValue(localObj[k]);
					}
				} else {
					conflictingFields.push(k);
					if (k === 'text') {
						const lText = typeof localObj.text === 'string' ? localObj.text : '';
						const rText = typeof remoteObj.text === 'string' ? remoteObj.text : '';
						const hunks = computeLineDiff(lText, rText);
						const rendered = renderTextFromHunks(hunks);
						textMerge = {
							status: 'conflict',
							text: rendered,
							hunks,
						};
						mergedFields.text = rendered;
					} else if (localObj[k] !== undefined) {
						mergedFields[k] = cloneValue(localObj[k]);
					}
				}
			}

			applyResolvedMetadata(mergedFields, localObj, remoteObj);

			if (conflictingFields.length === 0) {
				return {
					status: 'clean',
					kind: 'merged',
					mergedFields,
					autoMergedFields: [],
					conflictingFields: [],
				};
			}
			/** @type {MergeResult} */
			const conflictResult = {
				status: 'conflict',
				kind: 'field-conflict',
				mergedFields,
				autoMergedFields: [],
				conflictingFields,
			};
			if (textMerge) {
				conflictResult.textMerge = textMerge;
			}
			return conflictResult;
		}

		// 5. Full 3-way merge
		const keys = collectSemanticKeys(baseObj, localObj, remoteObj);
		/** @type {Record<string, unknown>} */
		const mergedFields = {};
		/** @type {string[]} */
		const autoMergedFields = [];
		/** @type {string[]} */
		const conflictingFields = [];
		/** @type {TextMergeResult | undefined} */
		let textMerge;

		for (let i = 0; i < keys.length; i++) {
			const k = keys[i];
			const bVal = baseObj[k];
			const lVal = localObj[k];
			const rVal = remoteObj[k];

			if (k === 'tags') {
				const tagRes = mergeTagsThreeWay(bVal, lVal, rVal);
				const serialized = stringifyTitleList(tagRes.merged);
				if (serialized.length > 0 || lVal !== undefined || rVal !== undefined) {
					mergedFields.tags = serialized;
				}
				if (tagRes.changed) {
					autoMergedFields.push('tags');
				}
				continue;
			}

			if (k === 'text') {
				const lEqR = valuesEqual(lVal, rVal);
				const lEqB = valuesEqual(lVal, bVal);
				const rEqB = valuesEqual(rVal, bVal);

				if (lEqR) {
					if (lVal !== undefined) {
						mergedFields.text = cloneValue(lVal);
					}
				} else if (lEqB) {
					if (rVal !== undefined) {
						mergedFields.text = cloneValue(rVal);
					}
					autoMergedFields.push('text');
				} else if (rEqB) {
					if (lVal !== undefined) {
						mergedFields.text = cloneValue(lVal);
					}
					autoMergedFields.push('text');
				} else {
					const bText = typeof bVal === 'string' ? bVal : '';
					const lText = typeof lVal === 'string' ? lVal : '';
					const rText = typeof rVal === 'string' ? rVal : '';
					const hunks = computeLineDiff(lText, rText, bText);
					let hasConflict = false;
					for (let j = 0; j < hunks.length; j++) {
						if (hunks[j].type === 'conflict') {
							hasConflict = true;
							break;
						}
					}
					const rendered = renderTextFromHunks(hunks);
					textMerge = {
						status: hasConflict ? 'conflict' : 'clean',
						text: rendered,
						hunks,
					};
					mergedFields.text = rendered;
					if (hasConflict) {
						conflictingFields.push('text');
					} else {
						autoMergedFields.push('text');
					}
				}
				continue;
			}

			const lEqR = valuesEqual(lVal, rVal);
			const lEqB = valuesEqual(lVal, bVal);
			const rEqB = valuesEqual(rVal, bVal);

			if (lEqR) {
				if (lVal !== undefined) {
					mergedFields[k] = cloneValue(lVal);
				}
			} else if (lEqB) {
				if (rVal !== undefined) {
					mergedFields[k] = cloneValue(rVal);
				}
				autoMergedFields.push(k);
			} else if (rEqB) {
				if (lVal !== undefined) {
					mergedFields[k] = cloneValue(lVal);
				}
				autoMergedFields.push(k);
			} else {
				conflictingFields.push(k);
				if (lVal !== undefined) {
					mergedFields[k] = cloneValue(lVal);
				}
			}
		}

		applyResolvedMetadata(mergedFields, localObj, remoteObj);

		/** @type {MergeResult} */
		const result = {
			status: conflictingFields.length === 0 ? 'clean' : 'conflict',
			kind: conflictingFields.length === 0 ? 'merged' : 'field-conflict',
			mergedFields,
			autoMergedFields,
			conflictingFields,
		};
		if (textMerge) {
			result.textMerge = textMerge;
		}
		return result;
	}

	const api = {
		mergeTiddler,
		computeLineDiff,
		parseTitleList,
		stringifyTitleList,
		isBinaryOrStructuredTiddler,
	};

	if (typeof module !== 'undefined' && module.exports) {
		module.exports = api;
	}
})();
