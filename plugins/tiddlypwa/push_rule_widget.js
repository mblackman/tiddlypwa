/*\
title: $:/plugins/mblackman/tiddlypwa/push_rule_widget.js
type: application/javascript
module-type: widget

Visual $:/tags/NotificationRule builder, live dry-run preview, and Push Diagnostics widget for TiddlyPWA.

Licensed under 0BSD, see license.tid.
Formatted with `deno fmt`.
\*/
(function () {
	'use strict';

	const Widget = typeof require === 'function'
		? require('$:/core/modules/widgets/widget.js').widget
		: /** @type {$tw.WidgetConstructor} */ (/** @type {unknown} */ (class MockWidget {}));

	const RULE_TAG = '$:/tags/NotificationRule';
	const DEFAULT_RULE_PREFIX = '$:/config/TiddlyPWA/NotificationRules/';
	const DEFAULT_FILTER = '[tag[Task]!tag[Done]has[due]]';
	const DEFAULT_DATE_FIELD = 'due';
	const DEFAULT_TIME = '09:00';
	const DEFAULT_TITLE_TEMPLATE = '{{!!title}}';
	const DEFAULT_BODY_TEMPLATE = 'Due: {{!!due}}';
	const DEFAULT_DRY_RUN_LIMIT = 5;

	const STATUS_PUSH_SUPPORTED = '$:/status/TiddlyPWAPushSupported';
	const STATUS_PUSH_SUBSCRIBED = '$:/status/TiddlyPWAPushSubscribed';
	const STATUS_PUSH_PERMISSION = '$:/status/TiddlyPWAPushPermission';
	const STATUS_PUSH_RESULT = '$:/status/TiddlyPWAPushResult';
	const STATUS_SERVER_COUNT = '$:/status/TiddlyPWAServerCount';

	const DEFAULT_ACTION_BUTTONS = [
		{ action: 'open', title: 'Open' },
		{ action: 'snooze', title: 'Snooze 1h' },
	];

	/**
	 * @typedef {Object} DryRunMatch
	 * @property {string} title
	 * @property {number} fireAtMs
	 * @property {string} fireAtIso
	 * @property {string} renderedTitle
	 * @property {string} renderedBody
	 */

	/**
	 * @typedef {Object} DryRunResult
	 * @property {boolean} valid
	 * @property {string[]} errors
	 * @property {string[]} warnings
	 * @property {DryRunMatch[]} matches
	 * @property {number} totalMatched
	 */

	/**
	 * @typedef {{
	 *   title?: string,
	 *   ruleId?: string,
	 *   'rule-id'?: string,
	 *   filter?: string,
	 *   dateField?: string,
	 *   'date-field'?: string,
	 *   defaultTime?: string,
	 *   'default-time'?: string,
	 *   offsetMinutes?: number | string,
	 *   'offset-minutes'?: number | string,
	 *   titleTemplate?: string,
	 *   'title-template'?: string,
	 *   'notify-title'?: string,
	 *   bodyTemplate?: string,
	 *   'body-template'?: string,
	 *   'notify-body'?: string,
	 *   actionableButtons?: boolean,
	 *   enableActions?: boolean,
	 *   enabled?: boolean | string,
	 *   tags?: string | string[],
	 * }} RuleFormState
	 */

	/**
	 * @typedef {Object} WikiLikeTiddler
	 * @property {Record<string, unknown>} fields
	 * @property {(fieldName: string) => string} [getFieldString]
	 */

	/**
	 * @typedef {Object} WikiLike
	 * @property {(filter: string) => string[]} filterTiddlers
	 * @property {(title: string) => WikiLikeTiddler | null | undefined} getTiddler
	 */

	/**
	 * Parses a 24-hour `HH:MM` time string into hours and minutes.
	 * @param {string | null | undefined} timeStr - Time string in HH:MM format.
	 * @returns {{ hours: number, minutes: number } | null}
	 */
	function parseTimeOfDay(timeStr) {
		const raw = String(timeStr ?? DEFAULT_TIME).trim();
		const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
		if (!m) return null;
		const hours = Number(m[1]);
		const minutes = Number(m[2]);
		if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
			return null;
		}
		return { hours, minutes };
	}

	/**
	 * Validates calendar date components (month 1-12, valid day for month/year).
	 * @param {number} year
	 * @param {number} month
	 * @param {number} day
	 * @returns {boolean}
	 */
	function isValidCalendarDate(year, month, day) {
		if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
			return false;
		}
		if (month < 1 || month > 12 || day < 1 || day > 31) {
			return false;
		}
		const probe = new Date(Date.UTC(year, month - 1, day));
		return (
			probe.getUTCFullYear() === year &&
			probe.getUTCMonth() === month - 1 &&
			probe.getUTCDate() === day
		);
	}

	/**
	 * Parses a notification rule date value into an epoch timestamp in milliseconds.
	 * Supports TiddlyWiki 14/17-digit UTC timestamps, `YYYY-MM-DD`, `YYYYMMDD`, epoch ms/sec, and ISO 8601.
	 * @param {unknown} rawValue - Raw tiddler field value.
	 * @param {string} [defaultTime='09:00'] - Default local time (`HH:MM`) applied to date-only values.
	 * @returns {number | null}
	 */
	function parseRuleDate(rawValue, defaultTime = DEFAULT_TIME) {
		if (rawValue === undefined || rawValue === null) return null;
		if (rawValue instanceof Date) {
			const ms = rawValue.getTime();
			return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
		}
		const str = String(rawValue).trim();
		if (!str) return null;

		const timeParts = parseTimeOfDay(defaultTime) || { hours: 9, minutes: 0 };

		// YYYY-MM-DD or YYYYMMDD date-only
		const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
		const twDateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(str);
		if (isoDateOnly || twDateOnly) {
			const match = /** @type {RegExpExecArray} */ (isoDateOnly || twDateOnly);
			const year = Number(match[1]);
			const month = Number(match[2]);
			const day = Number(match[3]);
			if (!isValidCalendarDate(year, month, day)) return null;
			const localDate = new Date(year, month - 1, day, timeParts.hours, timeParts.minutes, 0, 0);
			const ms = localDate.getTime();
			return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
		}

		// TiddlyWiki 14-digit or 17-digit UTC timestamp (YYYYMMDDHHmmss[SSS])
		if (/^\d{14,17}$/.test(str)) {
			const year = Number(str.slice(0, 4));
			const month = Number(str.slice(4, 6));
			const day = Number(str.slice(6, 8));
			const hh = Number(str.slice(8, 10));
			const mm = Number(str.slice(10, 12));
			const ss = Number(str.slice(12, 14));
			const frac = str.length > 14 ? Number(str.slice(14).padEnd(3, '0').slice(0, 3)) : 0;
			if (!isValidCalendarDate(year, month, day) || hh > 23 || mm > 59 || ss > 59) {
				return null;
			}
			const parsed = new Date(Date.UTC(year, month - 1, day, hh, mm, ss, frac));
			const ms = parsed.getTime();
			if (!Number.isFinite(ms) || ms <= 0) return null;

			// Projectify/TW end-of-day sentinel (local 23:59:59.999) uses defaultTime when not 23:59
			const isEndOfDaySentinel = parsed.getHours() === 23 &&
				parsed.getMinutes() === 59 &&
				parsed.getSeconds() === 59 &&
				parsed.getMilliseconds() === 999;
			if (isEndOfDaySentinel && String(defaultTime || '').trim() !== '23:59') {
				const localDate = new Date(
					parsed.getFullYear(),
					parsed.getMonth(),
					parsed.getDate(),
					timeParts.hours,
					timeParts.minutes,
					0,
					0,
				);
				return Math.floor(localDate.getTime());
			}
			return Math.floor(ms);
		}

		// 10-digit (seconds) or 13-digit (milliseconds) Unix epoch
		if (/^\d{10,13}$/.test(str)) {
			const num = Number(str);
			const ms = str.length === 10 ? num * 1000 : num;
			return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
		}

		// ISO 8601 full timestamp (require date/time separators so plain garbage numbers don't parse)
		if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(str)) {
			const datePart = str.slice(0, 10).split('-');
			if (!isValidCalendarDate(Number(datePart[0]), Number(datePart[1]), Number(datePart[2]))) {
				return null;
			}
			const parsed = new Date(str);
			const ms = parsed.getTime();
			return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null;
		}

		return null;
	}

	/**
	 * Renders a notification template containing `{{!!title}}` and `{{!!field}}` placeholders.
	 * @param {string | null | undefined} template - Template string.
	 * @param {Record<string, unknown> | null | undefined} fields - Tiddler fields map.
	 * @returns {string}
	 */
	function renderRuleTemplate(template, fields) {
		if (typeof template !== 'string' || template.length === 0) return '';
		const safeFields = fields && typeof fields === 'object' ? fields : {};
		return template.replace(/\{\{!!([^}\s]+)\}\}/g, (_match, fieldName) => {
			if (!Object.prototype.hasOwnProperty.call(safeFields, fieldName)) {
				return '';
			}
			const val = safeFields[fieldName];
			if (val === undefined || val === null) return '';
			if (Array.isArray(val)) return val.join(' ');
			if (val instanceof Date) return val.toISOString();
			return String(val);
		});
	}

	/**
	 * Checks whether square brackets in a TiddlyWiki filter expression are balanced.
	 * @param {string} filterStr - Filter expression.
	 * @returns {boolean}
	 */
	function hasBalancedFilterBrackets(filterStr) {
		let depth = 0;
		for (let i = 0; i < filterStr.length; i++) {
			const ch = filterStr[i];
			if (ch === '[') {
				depth++;
			} else if (ch === ']') {
				depth--;
				if (depth < 0) return false;
			}
		}
		return depth === 0;
	}

	/**
	 * Generates a clean slug for a rule ID from an arbitrary rule title.
	 * @param {string} text - Input text.
	 * @returns {string}
	 */
	function slugifyRuleId(text) {
		const slug = String(text || '')
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 48);
		return slug || 'rule';
	}

	/**
	 * Evaluates a notification rule against a wiki without syncing, returning upcoming trigger previews.
	 * @param {RuleFormState | null | undefined} rule - Rule configuration or form state.
	 * @param {WikiLike | null | undefined} wiki - TiddlyWiki store (or test double).
	 * @param {number} [nowMs=Date.now()] - Reference current time in epoch ms.
	 * @param {number} [limit=5] - Maximum number of upcoming matches to return.
	 * @returns {DryRunResult}
	 */
	function evaluateRuleDryRun(rule, wiki, nowMs = Date.now(), limit = DEFAULT_DRY_RUN_LIMIT) {
		/** @type {string[]} */
		const errors = [];
		/** @type {string[]} */
		const warnings = [];

		const cfg = rule && typeof rule === 'object' ? rule : {};
		const filter = typeof cfg.filter === 'string' ? cfg.filter.trim() : '';
		const dateField = String(cfg.dateField ?? cfg['date-field'] ?? DEFAULT_DATE_FIELD).trim();
		const defaultTime = String(cfg.defaultTime ?? cfg['default-time'] ?? DEFAULT_TIME).trim();
		const rawOffset = cfg.offsetMinutes ?? cfg['offset-minutes'] ?? 0;
		const offsetMinutes = rawOffset === '' || rawOffset === null || rawOffset === undefined ? 0 : Number(rawOffset);
		const titleTemplate = String(
			cfg.titleTemplate ?? cfg['title-template'] ?? cfg['notify-title'] ?? DEFAULT_TITLE_TEMPLATE,
		);
		const bodyTemplate = String(
			cfg.bodyTemplate ?? cfg['body-template'] ?? cfg['notify-body'] ?? '',
		);

		if (!filter) {
			errors.push('Filter expression is required.');
		} else if (!hasBalancedFilterBrackets(filter)) {
			errors.push('Filter expression has unbalanced brackets.');
		}

		if (!dateField) {
			errors.push('Date field is required.');
		}

		if (defaultTime && !parseTimeOfDay(defaultTime)) {
			errors.push('Default time must use 24-hour HH:MM format (e.g. 09:00).');
		}

		if (!Number.isFinite(offsetMinutes)) {
			errors.push('Lead time / offset minutes must be a valid number.');
		}

		if (!wiki || typeof wiki.filterTiddlers !== 'function' || typeof wiki.getTiddler !== 'function') {
			errors.push('Wiki store is unavailable for dry-run evaluation.');
		}

		if (errors.length > 0) {
			return { valid: false, errors, warnings, matches: [], totalMatched: 0 };
		}

		/** @type {string[]} */
		let matchedTitles = [];
		try {
			matchedTitles = /** @type {WikiLike} */ (wiki).filterTiddlers(filter);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			errors.push(`Invalid filter expression: ${msg}`);
			return { valid: false, errors, warnings, matches: [], totalMatched: 0 };
		}

		if (
			Array.isArray(matchedTitles) &&
			matchedTitles.length === 1 &&
			typeof matchedTitles[0] === 'string' &&
			matchedTitles[0].startsWith('Filter error:')
		) {
			errors.push(matchedTitles[0]);
			return { valid: false, errors, warnings, matches: [], totalMatched: 0 };
		}

		/** @type {DryRunMatch[]} */
		const upcoming = [];
		let pastCount = 0;

		for (const targetTitle of matchedTitles) {
			const tiddler = /** @type {WikiLike} */ (wiki).getTiddler(targetTitle);
			if (!tiddler || !tiddler.fields) continue;
			const fields = tiddler.fields;
			if (Object.prototype.hasOwnProperty.call(fields, 'draft.of') && fields['draft.of']) {
				continue;
			}

			const rawDate = typeof tiddler.getFieldString === 'function'
				? tiddler.getFieldString(dateField)
				: fields[dateField];
			if (rawDate === undefined || rawDate === null || String(rawDate).trim() === '') {
				warnings.push(`"${targetTitle}" is missing date field "${dateField}".`);
				continue;
			}

			const baseMs = parseRuleDate(rawDate, defaultTime || DEFAULT_TIME);
			if (baseMs === null) {
				warnings.push(`"${targetTitle}" has an unparseable "${dateField}" value ("${String(rawDate)}").`);
				continue;
			}

			const fireAtMs = Math.floor(baseMs + offsetMinutes * 60 * 1000);
			if (fireAtMs < nowMs) {
				pastCount++;
				continue;
			}

			const fieldMap = Object.assign({ title: targetTitle }, fields);
			const renderedTitle = renderRuleTemplate(titleTemplate, fieldMap).trim() || targetTitle;
			const renderedBody = renderRuleTemplate(bodyTemplate, fieldMap).trim();

			upcoming.push({
				title: targetTitle,
				fireAtMs,
				fireAtIso: new Date(fireAtMs).toISOString(),
				renderedTitle,
				renderedBody,
			});
		}

		upcoming.sort((a, b) => a.fireAtMs - b.fireAtMs || a.title.localeCompare(b.title));

		if (upcoming.length === 0 && pastCount > 0) {
			warnings.push(
				`${pastCount} matched tiddler${pastCount === 1 ? '' : 's'} have trigger times in the past.`,
			);
		}

		const safeLimit = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : DEFAULT_DRY_RUN_LIMIT;
		return {
			valid: true,
			errors,
			warnings,
			matches: upcoming.slice(0, safeLimit),
			totalMatched: upcoming.length,
		};
	}

	/**
	 * Builds the `$:/tags/NotificationRule` tiddler fields object from visual rule builder form state.
	 * @param {RuleFormState | null | undefined} formState - Rule builder form values.
	 * @returns {Record<string, string>}
	 */
	function buildRuleTiddlerFields(formState) {
		const state = formState && typeof formState === 'object' ? formState : {};
		const rawTitle = typeof state.title === 'string' ? state.title.trim() : '';
		const rawRuleId = String(state.ruleId ?? state['rule-id'] ?? '').trim();
		const ruleId = rawRuleId || slugifyRuleId(rawTitle || 'notification-rule');
		const title = rawTitle || `${DEFAULT_RULE_PREFIX}${ruleId}`;

		const filter = String(state.filter ?? DEFAULT_FILTER).trim() || DEFAULT_FILTER;
		const dateField = String(state.dateField ?? state['date-field'] ?? DEFAULT_DATE_FIELD).trim() ||
			DEFAULT_DATE_FIELD;
		const defaultTime = String(state.defaultTime ?? state['default-time'] ?? DEFAULT_TIME).trim() || DEFAULT_TIME;
		const parsedOffset = Number(state.offsetMinutes ?? state['offset-minutes'] ?? 0);
		const offsetMinutes = Number.isFinite(parsedOffset) ? String(Math.round(parsedOffset)) : '0';
		const titleTemplate = String(
			state.titleTemplate ?? state['title-template'] ?? DEFAULT_TITLE_TEMPLATE,
		);
		const bodyTemplate = String(
			state.bodyTemplate ?? state['body-template'] ?? DEFAULT_BODY_TEMPLATE,
		);

		const isDisabled = state.enabled === false ||
			(typeof state.enabled === 'string' && state.enabled.trim().toLowerCase() === 'no');
		const enabled = isDisabled ? 'no' : 'yes';

		// Preserve any extra tags while ensuring $:/tags/NotificationRule is present.
		let tags = RULE_TAG;
		if (Array.isArray(state.tags)) {
			const list = state.tags.map((t) => String(t).trim()).filter(Boolean);
			if (!list.includes(RULE_TAG)) list.unshift(RULE_TAG);
			tags = list.map((t) => (/\s/.test(t) ? `[[${t}]]` : t)).join(' ');
		} else if (typeof state.tags === 'string' && state.tags.trim()) {
			const trimmed = state.tags.trim();
			tags = trimmed.includes(RULE_TAG) ? trimmed : `${RULE_TAG} ${trimmed}`;
		}

		/** @type {Record<string, string>} */
		const fields = {
			title,
			tags,
			'rule-id': ruleId,
			filter,
			'date-field': dateField,
			'default-time': defaultTime,
			'offset-minutes': offsetMinutes,
			'title-template': titleTemplate,
			'body-template': bodyTemplate,
			enabled,
		};

		const includeActions = Boolean(state.actionableButtons ?? state.enableActions);
		if (includeActions) {
			fields['actions-json'] = JSON.stringify(DEFAULT_ACTION_BUTTONS);
		}

		return fields;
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
	 * Formats an epoch timestamp into a readable local date/time string.
	 * @param {number} ms - Epoch milliseconds.
	 * @returns {string}
	 */
	function formatLocalTimestamp(ms) {
		try {
			return new Date(ms).toLocaleString(undefined, {
				year: 'numeric',
				month: 'short',
				day: 'numeric',
				hour: '2-digit',
				minute: '2-digit',
			});
		} catch (_err) {
			return new Date(ms).toISOString();
		}
	}

	/**
	 * Returns a default blank form state for creating a new notification rule.
	 * @returns {{
	 *   title: string,
	 *   ruleId: string,
	 *   filter: string,
	 *   dateField: string,
	 *   defaultTime: string,
	 *   offsetMinutes: string,
	 *   titleTemplate: string,
	 *   bodyTemplate: string,
	 *   actionableButtons: boolean,
	 *   enabled: boolean
	 * }}
	 */
	function createDefaultFormState() {
		return {
			title: '',
			ruleId: '',
			filter: DEFAULT_FILTER,
			dateField: DEFAULT_DATE_FIELD,
			defaultTime: DEFAULT_TIME,
			offsetMinutes: '0',
			titleTemplate: DEFAULT_TITLE_TEMPLATE,
			bodyTemplate: DEFAULT_BODY_TEMPLATE,
			actionableButtons: true,
			enabled: true,
		};
	}

	/**
	 * Visual Notification Rule Builder and Push Diagnostics widget (`<$tiddlypwa-push-rules/>`).
	 */
	class PushRulesWidget extends Widget {
		/**
		 * @param {object} parseTreeNode - Widget parse tree node.
		 * @param {object} options - Widget initialization options.
		 */
		constructor(parseTreeNode, options) {
			super(parseTreeNode, options);
			/** @type {HTMLElement | null} */
			this.rootEl = null;
			/** @type {HTMLElement | null} */
			this.diagnosticsBodyEl = null;
			/** @type {HTMLElement | null} */
			this.diagnosticsFeedbackEl = null;
			/** @type {HTMLElement | null} */
			this.dryRunEl = null;
			/** @type {HTMLElement | null} */
			this.ruleListEl = null;
			/** @type {HTMLElement | null} */
			this.feedbackEl = null;
			/** @type {Record<string, HTMLInputElement>} */
			this.inputs = {};
			/** @type {ReturnType<typeof createDefaultFormState>} */
			this.formState = createDefaultFormState();
			/** @type {string | null} */
			this.editingTitle = null;
			/** @type {number} */
			this.diagGeneration = 0;
		}

		/**
		 * Computes widget attributes.
		 */
		execute() {
			// No required attributes; operates on live wiki state and browser Push/SW APIs.
		}

		/**
		 * Sets inline feedback message under the rule builder form.
		 * @param {string} message - Status text.
		 * @param {'success' | 'warning' | 'danger' | 'info'} [kind='info'] - Callout variant.
		 */
		setFormFeedback(message, kind = 'info') {
			if (!this.feedbackEl) return;
			if (!message) {
				this.feedbackEl.hidden = true;
				this.feedbackEl.textContent = '';
				return;
			}
			const variantClass = kind === 'success'
				? 'tiddlypwa-callout-success'
				: kind === 'danger'
				? 'tiddlypwa-callout-danger'
				: kind === 'warning'
				? 'tiddlypwa-callout-warning'
				: 'tiddlypwa-callout-info';
			this.feedbackEl.className = `${variantClass} tiddlypwa-push-feedback`;
			this.feedbackEl.textContent = message;
			this.feedbackEl.hidden = false;
		}

		/**
		 * Populates form inputs from `this.formState`.
		 */
		syncInputsFromState() {
			const s = this.formState;
			if (this.inputs.title) this.inputs.title.value = s.title;
			if (this.inputs.ruleId) this.inputs.ruleId.value = s.ruleId;
			if (this.inputs.filter) this.inputs.filter.value = s.filter;
			if (this.inputs.dateField) this.inputs.dateField.value = s.dateField;
			if (this.inputs.defaultTime) this.inputs.defaultTime.value = s.defaultTime;
			if (this.inputs.offsetMinutes) this.inputs.offsetMinutes.value = s.offsetMinutes;
			if (this.inputs.titleTemplate) this.inputs.titleTemplate.value = s.titleTemplate;
			if (this.inputs.bodyTemplate) this.inputs.bodyTemplate.value = s.bodyTemplate;
			if (this.inputs.actionableButtons) this.inputs.actionableButtons.checked = Boolean(s.actionableButtons);
		}

		/**
		 * Reads current form input values into `this.formState`.
		 */
		readStateFromInputs() {
			const inp = this.inputs;
			if (inp.title) this.formState.title = inp.title.value;
			if (inp.ruleId) this.formState.ruleId = inp.ruleId.value;
			if (inp.filter) this.formState.filter = inp.filter.value;
			if (inp.dateField) this.formState.dateField = inp.dateField.value;
			if (inp.defaultTime) this.formState.defaultTime = inp.defaultTime.value;
			if (inp.offsetMinutes) this.formState.offsetMinutes = inp.offsetMinutes.value;
			if (inp.titleTemplate) this.formState.titleTemplate = inp.titleTemplate.value;
			if (inp.bodyTemplate) this.formState.bodyTemplate = inp.bodyTemplate.value;
			if (inp.actionableButtons) this.formState.actionableButtons = inp.actionableButtons.checked;
		}

		/**
		 * Evaluates the current form state and updates the live dry-run preview DOM.
		 */
		updateDryRunPreview() {
			if (!this.dryRunEl) return;
			const doc = this.document;
			this.dryRunEl.textContent = '';

			const result = evaluateRuleDryRun(this.formState, this.wiki, Date.now(), DEFAULT_DRY_RUN_LIMIT);

			const headerRow = createEl(doc, 'div', 'tiddlypwa-push-preview-head');
			headerRow.appendChild(createEl(doc, 'strong', '', 'Live Dry-Run Preview (Next 5 Triggers)'));
			const countText = result.valid
				? `Showing ${result.matches.length} of ${result.totalMatched} upcoming trigger${
					result.totalMatched === 1 ? '' : 's'
				}`
				: 'Validation required';
			const countBadge = createEl(doc, 'span', 'tiddlypwa-push-count-badge', countText);
			countBadge.setAttribute('data-testid', 'push-rule-match-count');
			headerRow.appendChild(countBadge);
			this.dryRunEl.appendChild(headerRow);

			if (result.errors.length > 0) {
				const errBox = createEl(doc, 'div', 'tiddlypwa-callout-danger tiddlypwa-push-messages');
				errBox.setAttribute('data-testid', 'push-rule-errors');
				errBox.setAttribute('role', 'alert');
				for (const msg of result.errors) {
					errBox.appendChild(createEl(doc, 'div', '', msg));
				}
				this.dryRunEl.appendChild(errBox);
			}

			if (result.warnings.length > 0) {
				const warnBox = createEl(doc, 'div', 'tiddlypwa-callout-warning tiddlypwa-push-messages');
				warnBox.setAttribute('data-testid', 'push-rule-warnings');
				for (const msg of result.warnings.slice(0, 5)) {
					warnBox.appendChild(createEl(doc, 'div', '', msg));
				}
				if (result.warnings.length > 5) {
					warnBox.appendChild(
						createEl(doc, 'div', 'tiddlypwa-text-muted', `+ ${result.warnings.length - 5} more warning(s)`),
					);
				}
				this.dryRunEl.appendChild(warnBox);
			}

			const list = createEl(doc, 'ul', 'tiddlypwa-push-preview-list');
			list.setAttribute('data-testid', 'push-rule-preview-list');

			if (result.valid && result.matches.length === 0) {
				const emptyItem = createEl(
					doc,
					'li',
					'tiddlypwa-push-preview-empty',
					'No upcoming triggers matched. Check your filter, date field, or tiddler due dates.',
				);
				list.appendChild(emptyItem);
			} else {
				for (const item of result.matches) {
					const li = createEl(doc, 'li', 'tiddlypwa-push-preview-item');
					li.setAttribute('data-testid', 'push-rule-preview-item');
					li.setAttribute('data-fire-at-iso', item.fireAtIso);
					li.setAttribute('data-tiddler-title', item.title);

					const topRow = createEl(doc, 'div', 'tiddlypwa-push-preview-top');
					topRow.appendChild(createEl(doc, 'span', 'tiddlypwa-push-preview-title', item.renderedTitle));
					const timeEl = createEl(doc, 'time', 'tiddlypwa-push-preview-time', formatLocalTimestamp(item.fireAtMs));
					timeEl.setAttribute('datetime', item.fireAtIso);
					topRow.appendChild(timeEl);
					li.appendChild(topRow);

					if (item.renderedBody) {
						li.appendChild(createEl(doc, 'div', 'tiddlypwa-push-preview-body', item.renderedBody));
					}

					const metaEl = createEl(
						doc,
						'div',
						'tiddlypwa-push-preview-meta',
						`Tiddler: ${item.title} | UTC: ${item.fireAtIso}`,
					);
					li.appendChild(metaEl);

					list.appendChild(li);
				}
			}

			this.dryRunEl.appendChild(list);
		}

		/**
		 * Saves the current form state as a `$:/tags/NotificationRule` tiddler in `$tw.wiki`.
		 */
		handleSaveRule() {
			this.readStateFromInputs();
			const dryRun = evaluateRuleDryRun(this.formState, this.wiki, Date.now(), DEFAULT_DRY_RUN_LIMIT);
			if (!dryRun.valid) {
				this.setFormFeedback(dryRun.errors.join(' '), 'danger');
				this.updateDryRunPreview();
				return;
			}

			const existing = this.editingTitle ? this.wiki.getTiddler(this.editingTitle) : null;
			const builtFields = buildRuleTiddlerFields({
				...this.formState,
				tags: existing && existing.fields ? /** @type {string | string[]} */ (existing.fields.tags) : undefined,
			});

			/** @type {Record<string, unknown>} */
			const nextFields = existing && existing.fields ? Object.assign({}, existing.fields, builtFields) : builtFields;
			if (!this.formState.actionableButtons) {
				delete nextFields['actions-json'];
			}
			delete nextFields.disabled;

			this.wiki.addTiddler(nextFields);
			this.editingTitle = builtFields.title;
			this.formState.title = builtFields.title;
			this.formState.ruleId = builtFields['rule-id'];
			this.syncInputsFromState();

			this.setFormFeedback(
				`Saved rule "${builtFields.title}" (${dryRun.totalMatched} upcoming trigger${
					dryRun.totalMatched === 1 ? '' : 's'
				}).`,
				'success',
			);
			this.renderRuleList();
			this.updateDryRunPreview();
		}

		/**
		 * Loads an existing `$:/tags/NotificationRule` tiddler into the form for editing.
		 * @param {string} ruleTitle - Tiddler title to edit.
		 */
		loadRuleForEdit(ruleTitle) {
			const tiddler = this.wiki.getTiddler(ruleTitle);
			if (!tiddler || !tiddler.fields) return;
			const f = /** @type {Record<string, unknown>} */ (tiddler.fields);
			const rawActions = typeof f['actions-json'] === 'string' ? f['actions-json'].trim() : '';
			this.editingTitle = ruleTitle;
			this.formState = {
				title: ruleTitle,
				ruleId: String(f['rule-id'] || ''),
				filter: String(f.filter || DEFAULT_FILTER),
				dateField: String(f['date-field'] || DEFAULT_DATE_FIELD),
				defaultTime: String(f['default-time'] || DEFAULT_TIME),
				offsetMinutes: String(f['offset-minutes'] ?? '0'),
				titleTemplate: String(f['title-template'] || f['notify-title'] || DEFAULT_TITLE_TEMPLATE),
				bodyTemplate: String(f['body-template'] || f['notify-body'] || ''),
				actionableButtons: rawActions.length > 0,
				enabled: f.disabled !== 'yes' && f.enabled !== 'no',
			};
			this.syncInputsFromState();
			this.setFormFeedback(`Editing rule "${ruleTitle}".`, 'info');
			this.updateDryRunPreview();
		}

		/**
		 * Renders the list of existing `$:/tags/NotificationRule` tiddlers with edit/toggle/delete controls.
		 */
		renderRuleList() {
			if (!this.ruleListEl) return;
			const doc = this.document;
			this.ruleListEl.textContent = '';

			const ruleTitles = this.wiki.filterTiddlers(
				`[all[tiddlers+shadows]tag[${RULE_TAG}]!has[draft.of]sort[title]]`,
			);

			if (ruleTitles.length === 0) {
				this.ruleListEl.appendChild(
					createEl(doc, 'p', 'tiddlypwa-text-muted', 'No notification rules saved yet. Create one above.'),
				);
				return;
			}

			for (const ruleTitle of ruleTitles) {
				const tiddler = this.wiki.getTiddler(ruleTitle);
				if (!tiddler || !tiddler.fields) continue;
				const f = /** @type {Record<string, unknown>} */ (tiddler.fields);
				const isEnabled = f.disabled !== 'yes' && f.enabled !== 'no';

				const card = createEl(doc, 'div', 'tiddlypwa-push-rule-card');
				card.setAttribute('data-testid', 'push-rule-item');
				card.setAttribute('data-rule-title', ruleTitle);

				const head = createEl(doc, 'div', 'tiddlypwa-push-rule-head');
				const titleWrap = createEl(doc, 'div', 'tiddlypwa-push-rule-title-wrap');
				titleWrap.appendChild(createEl(doc, 'strong', 'tiddlypwa-push-rule-name', ruleTitle));

				const badge = createEl(
					doc,
					'span',
					`tiddlypwa-push-badge ${isEnabled ? 'tiddlypwa-push-badge-ok' : 'tiddlypwa-push-badge-muted'}`,
					isEnabled ? 'Enabled' : 'Disabled',
				);
				titleWrap.appendChild(badge);
				head.appendChild(titleWrap);

				const actions = createEl(doc, 'div', 'tiddlypwa-push-rule-actions');

				const editBtn = createEl(doc, 'button', 'tc-btn-small', 'Edit');
				editBtn.setAttribute('type', 'button');
				editBtn.setAttribute('data-testid', 'push-rule-edit-btn');
				editBtn.addEventListener('click', () => {
					this.loadRuleForEdit(ruleTitle);
				});
				actions.appendChild(editBtn);

				const toggleBtn = createEl(doc, 'button', 'tc-btn-small', isEnabled ? 'Disable' : 'Enable');
				toggleBtn.setAttribute('type', 'button');
				toggleBtn.setAttribute('data-testid', 'push-rule-toggle-btn');
				toggleBtn.addEventListener('click', () => {
					const updated = Object.assign({}, f, {
						title: ruleTitle,
						enabled: isEnabled ? 'no' : 'yes',
					});
					delete updated.disabled;
					this.wiki.addTiddler(updated);
					this.renderRuleList();
				});
				actions.appendChild(toggleBtn);

				const deleteBtn = createEl(doc, 'button', 'tc-btn-small tiddlypwa-btn-danger', 'Delete');
				deleteBtn.setAttribute('type', 'button');
				deleteBtn.setAttribute('data-testid', 'push-rule-delete-btn');
				deleteBtn.addEventListener('click', () => {
					this.wiki.deleteTiddler(ruleTitle);
					if (this.editingTitle === ruleTitle) {
						this.editingTitle = null;
					}
					this.setFormFeedback(`Deleted rule "${ruleTitle}".`, 'info');
					this.renderRuleList();
				});
				actions.appendChild(deleteBtn);

				head.appendChild(actions);
				card.appendChild(head);

				const meta = createEl(
					doc,
					'div',
					'tiddlypwa-push-rule-meta',
					`Filter: ${String(f.filter || '')} | Field: ${String(f['date-field'] || DEFAULT_DATE_FIELD)} | Time: ${
						String(f['default-time'] || DEFAULT_TIME)
					} | Offset: ${String(f['offset-minutes'] ?? '0')}m`,
				);
				card.appendChild(meta);

				this.ruleListEl.appendChild(card);
			}
		}

		/**
		 * Queries browser Service Worker, PushManager, and wiki status tiddlers to render Push Diagnostics.
		 */
		async refreshDiagnostics() {
			if (!this.diagnosticsBodyEl) return;
			const gen = ++this.diagGeneration;
			const doc = this.document;

			const serverCountRaw = Number(this.wiki.getTiddlerText(STATUS_SERVER_COUNT, '0').trim());
			const serverCount = Number.isFinite(serverCountRaw) ? serverCountRaw : 0;

			const browserPushSupported = typeof navigator !== 'undefined' &&
				'serviceWorker' in navigator &&
				typeof globalThis.PushManager !== 'undefined' &&
				typeof globalThis.Notification !== 'undefined' &&
				Boolean(globalThis.isSecureContext);

			const wikiSupported = this.wiki.getTiddlerText(STATUS_PUSH_SUPPORTED, '').trim();
			const pushSupported = wikiSupported ? wikiSupported === 'yes' : browserPushSupported;

			const wikiPerm = this.wiki.getTiddlerText(STATUS_PUSH_PERMISSION, '').trim();
			const permission = wikiPerm ||
				(typeof globalThis.Notification !== 'undefined' ? globalThis.Notification.permission : 'unsupported');

			const wikiSubscribed = this.wiki.getTiddlerText(STATUS_PUSH_SUBSCRIBED, '').trim();

			let swState = 'Unsupported';
			let subscribedState = wikiSubscribed === 'yes' ? 'Subscribed' : 'Not subscribed';
			let vapidState = 'Unavailable';

			if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker) {
				try {
					const reg = await navigator.serviceWorker.getRegistration();
					if (!reg) {
						swState = 'Not registered';
					} else if (reg.active) {
						swState = 'Active';
					} else if (reg.waiting) {
						swState = 'Waiting';
					} else if (reg.installing) {
						swState = 'Installing';
					} else {
						swState = 'Registered';
					}

					if (reg && reg.pushManager && typeof reg.pushManager.getSubscription === 'function') {
						const sub = await reg.pushManager.getSubscription();
						if (sub) {
							subscribedState = 'Subscribed';
							vapidState = sub.options && sub.options.applicationServerKey ? 'Configured (active key)' : 'Active';
						} else {
							subscribedState = wikiSubscribed === 'yes' ? 'Subscribed' : 'Not subscribed';
							vapidState = serverCount > 0 ? 'Ready on server (not subscribed)' : 'Requires sync server';
						}
					}
				} catch (_err) {
					swState = 'Unavailable';
				}
			}

			if (gen !== this.diagGeneration || !this.diagnosticsBodyEl) return;
			this.diagnosticsBodyEl.textContent = '';

			const grid = createEl(doc, 'div', 'tiddlypwa-push-diag-grid');

			/**
			 * Appends a single diagnostic metric card.
			 * @param {string} label
			 * @param {string} value
			 * @param {string} testId
			 * @param {'ok' | 'warn' | 'muted'} tone
			 */
			const addDiagCard = (label, value, testId, tone) => {
				const card = createEl(doc, 'div', 'tiddlypwa-push-diag-card');
				card.setAttribute('data-testid', testId);
				card.appendChild(createEl(doc, 'div', 'tiddlypwa-push-diag-label', label));
				const badgeClass = tone === 'ok'
					? 'tiddlypwa-push-badge tiddlypwa-push-badge-ok'
					: tone === 'warn'
					? 'tiddlypwa-push-badge tiddlypwa-push-badge-warn'
					: 'tiddlypwa-push-badge tiddlypwa-push-badge-muted';
				card.appendChild(createEl(doc, 'span', badgeClass, value));
				grid.appendChild(card);
			};

			addDiagCard(
				'Push Support',
				pushSupported ? 'Supported' : 'Not supported',
				'push-diag-supported',
				pushSupported ? 'ok' : 'warn',
			);
			addDiagCard(
				'Permission',
				permission,
				'push-diag-permission',
				permission === 'granted' ? 'ok' : permission === 'denied' ? 'warn' : 'muted',
			);
			addDiagCard(
				'Service Worker',
				swState,
				'push-diag-sw',
				swState === 'Active' ? 'ok' : swState === 'Not registered' ? 'muted' : 'warn',
			);
			addDiagCard(
				'Subscription',
				subscribedState,
				'push-diag-subscription',
				subscribedState === 'Subscribed' ? 'ok' : 'muted',
			);
			addDiagCard(
				'VAPID Key',
				vapidState,
				'push-diag-vapid',
				vapidState.startsWith('Configured') ? 'ok' : 'muted',
			);

			this.diagnosticsBodyEl.appendChild(grid);

			const pushResult = this.wiki.getTiddlerText(STATUS_PUSH_RESULT, '').trim();
			if (this.diagnosticsFeedbackEl && pushResult) {
				this.diagnosticsFeedbackEl.textContent = pushResult;
				this.diagnosticsFeedbackEl.hidden = false;
			}
		}

		/**
		 * Builds a labeled text/number/time field and registers the input in `this.inputs`.
		 * @param {Document} doc
		 * @param {string} key
		 * @param {string} labelText
		 * @param {string} testId
		 * @param {string} inputType
		 * @param {string} placeholder
		 * @returns {HTMLElement}
		 */
		createFormField(doc, key, labelText, testId, inputType, placeholder) {
			const wrap = createEl(doc, 'label', 'tiddlypwa-push-field');
			wrap.appendChild(createEl(doc, 'span', 'tiddlypwa-push-field-label', labelText));
			const input = doc.createElement('input');
			input.type = inputType;
			input.className = 'tiddlypwa-push-input';
			input.placeholder = placeholder;
			input.setAttribute('data-testid', testId);
			input.addEventListener('input', () => {
				this.readStateFromInputs();
				this.updateDryRunPreview();
			});
			input.addEventListener('change', () => {
				this.readStateFromInputs();
				this.updateDryRunPreview();
			});
			this.inputs[key] = input;
			wrap.appendChild(input);
			return wrap;
		}

		/**
		 * Renders the full Push Rule Builder, Live Dry-Run Preview, Existing Rules, and Diagnostics Panel.
		 * @param {HTMLElement} parent - Parent container element.
		 * @param {Node | null} nextSibling - Reference sibling node.
		 */
		render(parent, nextSibling) {
			this.parentDomNode = parent;
			this.computeAttributes();
			this.execute();

			const doc = this.document;
			const root = createEl(doc, 'div', 'tiddlypwa-push-rules-root');
			root.setAttribute('data-testid', 'push-rules-root');

			// 1. Visual Notification Rule Builder section
			const builderSection = createEl(doc, 'section', 'tiddlypwa-push-section');
			builderSection.setAttribute('data-testid', 'push-rule-builder');
			builderSection.appendChild(createEl(doc, 'h3', 'tiddlypwa-push-heading', 'Notification Rule Builder'));
			builderSection.appendChild(
				createEl(
					doc,
					'p',
					'tiddlypwa-text-muted',
					'Author $:/tags/NotificationRule tiddlers visually and preview the next 5 upcoming trigger timestamps before saving.',
				),
			);

			const formGrid = createEl(doc, 'div', 'tiddlypwa-push-form-grid');
			formGrid.appendChild(
				this.createFormField(
					doc,
					'title',
					'Rule Tiddler Title',
					'push-rule-title',
					'text',
					'$:/config/TiddlyPWA/NotificationRules/task-due',
				),
			);
			formGrid.appendChild(
				this.createFormField(doc, 'ruleId', 'Rule ID', 'push-rule-id', 'text', 'task-due'),
			);
			formGrid.appendChild(
				this.createFormField(
					doc,
					'filter',
					'TiddlyWiki Filter Expression',
					'push-rule-filter',
					'text',
					DEFAULT_FILTER,
				),
			);
			formGrid.appendChild(
				this.createFormField(doc, 'dateField', 'Date Field', 'push-rule-date-field', 'text', DEFAULT_DATE_FIELD),
			);
			formGrid.appendChild(
				this.createFormField(
					doc,
					'defaultTime',
					'Default Time (HH:MM)',
					'push-rule-default-time',
					'text',
					DEFAULT_TIME,
				),
			);
			formGrid.appendChild(
				this.createFormField(
					doc,
					'offsetMinutes',
					'Lead Time / Offset (minutes)',
					'push-rule-offset-minutes',
					'number',
					'-15',
				),
			);
			formGrid.appendChild(
				this.createFormField(
					doc,
					'titleTemplate',
					'Notification Title Template',
					'push-rule-title-template',
					'text',
					DEFAULT_TITLE_TEMPLATE,
				),
			);
			formGrid.appendChild(
				this.createFormField(
					doc,
					'bodyTemplate',
					'Notification Body Template',
					'push-rule-body-template',
					'text',
					DEFAULT_BODY_TEMPLATE,
				),
			);
			builderSection.appendChild(formGrid);

			const toggleRow = createEl(doc, 'label', 'tiddlypwa-push-checkbox-row');
			const actionsCheckbox = doc.createElement('input');
			actionsCheckbox.type = 'checkbox';
			actionsCheckbox.className = 'tiddlypwa-push-checkbox';
			actionsCheckbox.setAttribute('data-testid', 'push-rule-actions-toggle');
			actionsCheckbox.addEventListener('change', () => {
				this.readStateFromInputs();
			});
			this.inputs.actionableButtons = actionsCheckbox;
			toggleRow.appendChild(actionsCheckbox);
			toggleRow.appendChild(
				createEl(doc, 'span', '', 'Include actionable notification buttons (Open & Snooze 1h)'),
			);
			builderSection.appendChild(toggleRow);

			const actionBar = createEl(doc, 'div', 'tiddlypwa-push-actions');
			const saveBtn = createEl(doc, 'button', 'tiddlypwa-btn-primary tiddlypwa-push-btn-inline', 'Save Rule');
			saveBtn.setAttribute('type', 'button');
			saveBtn.setAttribute('data-testid', 'push-rule-save-btn');
			saveBtn.addEventListener('click', () => {
				this.handleSaveRule();
			});
			actionBar.appendChild(saveBtn);

			const resetBtn = createEl(doc, 'button', 'tiddlypwa-btn-secondary tiddlypwa-push-btn-inline', 'New Rule');
			resetBtn.setAttribute('type', 'button');
			resetBtn.setAttribute('data-testid', 'push-rule-reset-btn');
			resetBtn.addEventListener('click', () => {
				this.editingTitle = null;
				this.formState = createDefaultFormState();
				this.syncInputsFromState();
				this.setFormFeedback('', 'info');
				this.updateDryRunPreview();
			});
			actionBar.appendChild(resetBtn);
			builderSection.appendChild(actionBar);

			const feedbackEl = createEl(doc, 'div', 'tiddlypwa-callout-info tiddlypwa-push-feedback');
			feedbackEl.setAttribute('data-testid', 'push-rule-feedback');
			feedbackEl.setAttribute('role', 'status');
			feedbackEl.hidden = true;
			this.feedbackEl = feedbackEl;
			builderSection.appendChild(feedbackEl);

			// Live dry-run preview box
			const dryRunEl = createEl(doc, 'div', 'tiddlypwa-push-preview');
			dryRunEl.setAttribute('data-testid', 'push-rule-dry-run');
			this.dryRunEl = dryRunEl;
			builderSection.appendChild(dryRunEl);

			root.appendChild(builderSection);

			// 2. Existing saved rules list
			const listSection = createEl(doc, 'section', 'tiddlypwa-push-section');
			listSection.appendChild(createEl(doc, 'h4', 'tiddlypwa-push-subheading', 'Saved Notification Rules'));
			const ruleListEl = createEl(doc, 'div', 'tiddlypwa-push-rule-list');
			ruleListEl.setAttribute('data-testid', 'push-rule-list');
			this.ruleListEl = ruleListEl;
			listSection.appendChild(ruleListEl);
			root.appendChild(listSection);

			// 3. Push Diagnostics Panel
			const diagSection = createEl(doc, 'section', 'tiddlypwa-push-section');
			diagSection.setAttribute('data-testid', 'push-diagnostics-panel');

			const diagHead = createEl(doc, 'div', 'tiddlypwa-push-diag-head');
			diagHead.appendChild(createEl(doc, 'h3', 'tiddlypwa-push-heading', 'Push Diagnostics'));
			const diagActions = createEl(doc, 'div', 'tiddlypwa-push-rule-actions');

			const refreshDiagBtn = createEl(doc, 'button', 'tc-btn-small', 'Refresh');
			refreshDiagBtn.setAttribute('type', 'button');
			refreshDiagBtn.setAttribute('data-testid', 'push-diag-refresh-btn');
			refreshDiagBtn.addEventListener('click', () => {
				this.refreshDiagnostics();
			});
			diagActions.appendChild(refreshDiagBtn);

			const testPushBtn = createEl(
				doc,
				'button',
				'tiddlypwa-btn-secondary tiddlypwa-push-btn-inline',
				'Send Test Notification',
			);
			testPushBtn.setAttribute('type', 'button');
			testPushBtn.setAttribute('data-testid', 'push-diag-test-btn');
			testPushBtn.addEventListener('click', () => {
				const serverCount = Number(this.wiki.getTiddlerText(STATUS_SERVER_COUNT, '0').trim());
				if (!Number.isFinite(serverCount) || serverCount <= 0) {
					if (this.diagnosticsFeedbackEl) {
						this.diagnosticsFeedbackEl.textContent =
							'No sync server configured yet. Add a sync server in Synchronization to deliver remote Web Push test notifications.';
						this.diagnosticsFeedbackEl.hidden = false;
					}
					return;
				}
				this.dispatchEvent({ type: 'tiddlypwa-test-push' });
				if (this.diagnosticsFeedbackEl) {
					this.diagnosticsFeedbackEl.textContent = 'Test notification requested via TiddlyPWA sync server.';
					this.diagnosticsFeedbackEl.hidden = false;
				}
			});
			diagActions.appendChild(testPushBtn);
			diagHead.appendChild(diagActions);
			diagSection.appendChild(diagHead);

			const diagBody = createEl(doc, 'div', 'tiddlypwa-push-diag-body');
			this.diagnosticsBodyEl = diagBody;
			diagSection.appendChild(diagBody);

			const diagFeedback = createEl(doc, 'div', 'tiddlypwa-text-muted tiddlypwa-push-diag-feedback');
			diagFeedback.setAttribute('data-testid', 'push-diag-feedback');
			diagFeedback.setAttribute('role', 'status');
			diagFeedback.hidden = true;
			this.diagnosticsFeedbackEl = diagFeedback;
			diagSection.appendChild(diagFeedback);

			root.appendChild(diagSection);

			this.rootEl = root;
			parent.insertBefore(root, nextSibling);
			this.domNodes.push(root);

			this.syncInputsFromState();
			this.updateDryRunPreview();
			this.renderRuleList();
			this.refreshDiagnostics();
		}

		/**
		 * Selectively refreshes diagnostics, rule list, or dry-run preview without clobbering form inputs.
		 * @param {Record<string, unknown>} changedTiddlers - Map of changed tiddler titles.
		 * @returns {boolean}
		 */
		refresh(changedTiddlers) {
			if (!this.rootEl) return false;
			const keys = Object.keys(changedTiddlers || {});
			if (keys.length === 0) return false;

			let diagChanged = false;
			let contentChanged = false;

			for (const title of keys) {
				if (
					title === STATUS_PUSH_SUPPORTED ||
					title === STATUS_PUSH_SUBSCRIBED ||
					title === STATUS_PUSH_PERMISSION ||
					title === STATUS_PUSH_RESULT ||
					title === STATUS_SERVER_COUNT
				) {
					diagChanged = true;
				} else if (
					!title.startsWith('$:/temp/') &&
					!title.startsWith('$:/state/') &&
					!title.startsWith('$:/status/')
				) {
					contentChanged = true;
				}
			}

			if (diagChanged) {
				this.refreshDiagnostics();
			}
			if (contentChanged) {
				this.renderRuleList();
				this.updateDryRunPreview();
			}
			return diagChanged || contentChanged;
		}
	}

	exports['tiddlypwa-push-rules'] = PushRulesWidget;
	exports.parseRuleDate = parseRuleDate;
	exports.renderRuleTemplate = renderRuleTemplate;
	exports.evaluateRuleDryRun = evaluateRuleDryRun;
	exports.buildRuleTiddlerFields = buildRuleTiddlerFields;
})();
