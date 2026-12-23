// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from '@std/assert';

const diffWidgetSource = Deno.readTextFileSync('./plugins/tiddlypwa/diff_widget.js');
const trashWidgetSource = Deno.readTextFileSync('./plugins/tiddlypwa/trash_widget.js');
const storageStatsWidgetSource = Deno.readTextFileSync('./plugins/tiddlypwa/storage_stats_widget.js');
const bootGateSource = Deno.readTextFileSync('./plugins/tiddlypwa/boot-gate.js');
const saverSource = Deno.readTextFileSync('./plugins/tiddlypwa/saver.js');
const killPutSaverSource = Deno.readTextFileSync('./plugins/tiddlypwa/kill-put-saver.js');
const filtersSource = Deno.readTextFileSync('./plugins/tiddlypwa/filters.js');
const mergeEngineSource = Deno.readTextFileSync('./plugins/tiddlypwa/merge_engine.js');

function loadRealMergeEngine(): any {
	const mod: any = { exports: {} };
	new Function('module', 'exports', mergeEngineSource)(mod, mod.exports);
	return mod.exports;
}

// ============================================================================
// Lightweight DOM + TW5 Widget Harness for Plugin Widget Unit Tests
// ============================================================================

class MockClassList {
	private _el: MockElement;
	constructor(el: MockElement) {
		this._el = el;
	}
	private _tokens(): string[] {
		return this._el.className.trim() ? this._el.className.trim().split(/\s+/) : [];
	}
	private _setTokens(tokens: string[]): void {
		this._el.className = tokens.join(' ');
	}
	add(...names: string[]): void {
		const set = new Set(this._tokens());
		for (const n of names) {
			if (n) set.add(n);
		}
		this._setTokens([...set]);
	}
	remove(...names: string[]): void {
		const removeSet = new Set(names);
		this._setTokens(this._tokens().filter((t) => !removeSet.has(t)));
	}
	toggle(name: string, force?: boolean): boolean {
		const has = this.contains(name);
		const want = force === undefined ? !has : Boolean(force);
		if (want) this.add(name);
		else this.remove(name);
		return want;
	}
	contains(name: string): boolean {
		return this._tokens().includes(name);
	}
}

class MockTextNode {
	readonly nodeType = 3;
	data: string;
	parentNode: MockElement | null = null;
	constructor(text: string) {
		this.data = String(text);
	}
	get textContent(): string {
		return this.data;
	}
	set textContent(v: string) {
		this.data = String(v);
	}
}

class MockElement {
	readonly nodeType = 1;
	readonly tagName: string;
	readonly ownerDocument: MockDocument;
	parentNode: MockElement | null = null;
	childNodes: Array<MockElement | MockTextNode> = [];
	attributes = new Map<string, string>();
	style: Record<string, string> & { setProperty: (k: string, v: string) => void };
	classList: MockClassList;
	listeners = new Map<string, Array<(evt: any) => void>>();

	id = '';
	className = '';
	type = '';
	value = '';
	checked = false;
	disabled = false;
	min = '';
	max = '';
	step = '';
	placeholder = '';
	rows = 0;
	src = '';
	alt = '';
	href = '';

	constructor(tag: string, doc: MockDocument) {
		this.tagName = tag.toUpperCase();
		this.ownerDocument = doc;
		this.classList = new MockClassList(this);
		const styleObj: any = {
			setProperty(k: string, v: string) {
				styleObj[k] = v;
			},
		};
		this.style = styleObj;
	}

	get children(): MockElement[] {
		return this.childNodes.filter((n): n is MockElement => n instanceof MockElement);
	}

	get textContent(): string {
		return this.childNodes.map((c) => c.textContent).join('');
	}

	set textContent(val: string) {
		for (const c of this.childNodes) {
			c.parentNode = null;
		}
		this.childNodes = [];
		const s = val === null || val === undefined ? '' : String(val);
		if (s.length > 0) {
			const tn = new MockTextNode(s);
			tn.parentNode = this;
			this.childNodes.push(tn);
		}
	}

	setAttribute(name: string, value: string): void {
		const s = String(value);
		this.attributes.set(name, s);
		if (name === 'id') this.id = s;
		else if (name === 'class') this.className = s;
		else if (name === 'type') this.type = s;
		else if (name === 'href') this.href = s;
		else if (name === 'src') this.src = s;
		else if (name === 'alt') this.alt = s;
	}

	getAttribute(name: string): string | null {
		if (name === 'id' && this.id) return this.id;
		if (name === 'class' && this.className) return this.className;
		if (name === 'type' && this.type) return this.type;
		return this.attributes.has(name) ? this.attributes.get(name)! : null;
	}

	removeAttribute(name: string): void {
		this.attributes.delete(name);
		if (name === 'id') this.id = '';
		else if (name === 'class') this.className = '';
	}

	hasAttribute(name: string): boolean {
		return this.getAttribute(name) !== null;
	}

	appendChild<T extends MockElement | MockTextNode>(child: T): T {
		if (child.parentNode) {
			child.parentNode.removeChild(child);
		}
		child.parentNode = this;
		this.childNodes.push(child);
		this.ownerDocument._notifyMutation();
		return child;
	}

	insertBefore<T extends MockElement | MockTextNode>(
		child: T,
		ref: MockElement | MockTextNode | null,
	): T {
		if (child.parentNode) {
			child.parentNode.removeChild(child);
		}
		child.parentNode = this;
		if (!ref) {
			this.childNodes.push(child);
		} else {
			const idx = this.childNodes.indexOf(ref);
			if (idx >= 0) this.childNodes.splice(idx, 0, child);
			else this.childNodes.push(child);
		}
		this.ownerDocument._notifyMutation();
		return child;
	}

	removeChild<T extends MockElement | MockTextNode>(child: T): T {
		const idx = this.childNodes.indexOf(child);
		if (idx >= 0) {
			this.childNodes.splice(idx, 1);
			child.parentNode = null;
			this.ownerDocument._notifyMutation();
		}
		return child;
	}

	addEventListener(type: string, fn: (evt: any) => void): void {
		const list = this.listeners.get(type) || [];
		list.push(fn);
		this.listeners.set(type, list);
	}

	removeEventListener(type: string, fn: (evt: any) => void): void {
		const list = this.listeners.get(type) || [];
		this.listeners.set(type, list.filter((x) => x !== fn));
	}

	dispatchEvent(evt: any): boolean {
		const eventObj = {
			target: this,
			currentTarget: this,
			defaultPrevented: false,
			preventDefault() {
				this.defaultPrevented = true;
			},
			...evt,
		};
		for (const fn of [...(this.listeners.get(eventObj.type) || [])]) {
			fn(eventObj);
		}
		return !eventObj.defaultPrevented;
	}

	click(): void {
		if (this.disabled) return;
		this.dispatchEvent({ type: 'click' });
	}

	focus(): void {
		this.ownerDocument.activeElement = this;
	}

	matchesSimpleSelector(sel: string): boolean {
		const s = sel.trim();
		if (!s) return false;
		// Parse tag, #id, .class, [attr] or [attr="val"]
		let rest = s;
		const attrMatches: Array<{ name: string; val?: string }> = [];
		rest = rest.replace(/\[([^\]=]+)(?:="([^"]*)"|='([^']*)'|=([^\]]*))?\]/g, (_m, n, v1, v2, v3) => {
			attrMatches.push({ name: n.trim(), val: v1 ?? v2 ?? v3 });
			return '';
		});
		const idMatch = rest.match(/#([A-Za-z0-9_-]+)/);
		if (idMatch) {
			if (this.id !== idMatch[1]) return false;
			rest = rest.replace(idMatch[0], '');
		}
		const classes: string[] = [];
		rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_m, cls) => {
			classes.push(cls);
			return '';
		});
		if (rest.trim() && this.tagName !== rest.trim().toUpperCase()) {
			return false;
		}
		for (const cls of classes) {
			if (!this.classList.contains(cls)) return false;
		}
		for (const am of attrMatches) {
			const actual = this.getAttribute(am.name);
			if (actual === null) return false;
			if (am.val !== undefined && actual !== am.val) return false;
		}
		return true;
	}

	querySelectorAll(selector: string): MockElement[] {
		const parts = selector.trim().split(/\s+/);
		const results: MockElement[] = [];
		const walk = (el: MockElement) => {
			for (const child of el.children) {
				if (parts.length === 1) {
					if (child.matchesSimpleSelector(parts[0])) {
						results.push(child);
					}
				} else {
					const last = parts[parts.length - 1];
					if (child.matchesSimpleSelector(last)) {
						// Check ancestor chain for remaining parts
						let cur: MockElement | null = child.parentNode;
						let idx = parts.length - 2;
						while (cur && idx >= 0) {
							if (cur.matchesSimpleSelector(parts[idx])) {
								idx--;
							}
							cur = cur.parentNode;
						}
						if (idx < 0) results.push(child);
					}
				}
				walk(child);
			}
		};
		walk(this);
		return results;
	}

	querySelector(selector: string): MockElement | null {
		return this.querySelectorAll(selector)[0] ?? null;
	}
}

class MockDocument {
	body: MockElement;
	documentElement: MockElement;
	activeElement: MockElement | null = null;
	private _mutationCallbacks: Array<() => void> = [];

	constructor() {
		this.documentElement = new MockElement('html', this);
		this.body = new MockElement('body', this);
		this.documentElement.appendChild(this.body);
	}

	createElement(tag: string): MockElement {
		return new MockElement(tag, this);
	}

	createTextNode(text: string): MockTextNode {
		return new MockTextNode(text);
	}

	getElementById(id: string): MockElement | null {
		return this.documentElement.querySelector(`#${id}`);
	}

	querySelector(selector: string): MockElement | null {
		return this.documentElement.querySelector(selector);
	}

	querySelectorAll(selector: string): MockElement[] {
		return this.documentElement.querySelectorAll(selector);
	}

	_subscribeMutation(cb: () => void): () => void {
		this._mutationCallbacks.push(cb);
		return () => {
			this._mutationCallbacks = this._mutationCallbacks.filter((x) => x !== cb);
		};
	}

	_notifyMutation(): void {
		for (const cb of [...this._mutationCallbacks]) {
			cb();
		}
	}
}

class BaseWidget {
	parseTreeNode: any;
	wiki: any;
	document: MockDocument;
	parentDomNode: MockElement | null = null;
	domNodes: MockElement[] = [];
	variables: Record<string, string>;
	dispatchedEvents: any[] = [];
	private _onDispatch?: (evt: any) => void;

	constructor(parseTreeNode: any, options: any = {}) {
		this.parseTreeNode = parseTreeNode || { attributes: {} };
		this.wiki = options.wiki;
		this.document = options.document;
		this.variables = options.variables || {};
		this._onDispatch = options.onDispatch;
	}

	computeAttributes(): Record<string, boolean> {
		return {};
	}

	getAttribute(name: string, defaultValue?: string): string {
		const attrs = this.parseTreeNode?.attributes || {};
		const entry = attrs[name];
		if (entry && typeof entry === 'object' && 'value' in entry) {
			return String(entry.value);
		}
		if (typeof entry === 'string') return entry;
		return defaultValue ?? '';
	}

	getVariable(name: string): string {
		return this.variables[name] ?? '';
	}

	dispatchEvent(evt: any): boolean {
		this.dispatchedEvents.push(evt);
		this._onDispatch?.(evt);
		return true;
	}

	refreshSelf(): void {
		const parent = this.parentDomNode;
		if (!parent) return;
		for (const node of this.domNodes) {
			if (node.parentNode) node.parentNode.removeChild(node);
		}
		this.domNodes = [];
		(this as any).render(parent, null);
	}
}

function createMiniWiki(initial: Record<string, Record<string, unknown>> = {}) {
	const store = new Map<string, { fields: Record<string, unknown> }>();
	for (const [title, fields] of Object.entries(initial)) {
		store.set(title, { fields: { title, ...fields } });
	}
	return {
		store,
		getTiddler(title: string) {
			return store.get(title);
		},
		getTiddlerText(title: string, defaultText = ''): string {
			const t = store.get(title);
			if (!t) return defaultText;
			return typeof t.fields.text === 'string' ? t.fields.text : defaultText;
		},
		addTiddler(fields: Record<string, unknown>) {
			const title = String(fields.title || '');
			store.set(title, { fields: { ...fields, title } });
		},
		deleteTiddler(title: string) {
			store.delete(title);
		},
		each(cb: (tiddler: { fields: Record<string, unknown> }, title: string) => void) {
			for (const [title, tid] of store.entries()) {
				cb(tid, title);
			}
		},
	};
}

async function flushMicrotasks(turns = 6): Promise<void> {
	for (let i = 0; i < turns; i++) {
		await Promise.resolve();
	}
}

// ============================================================================
// 1. plugins/tiddlypwa/diff_widget.js
// ============================================================================

Deno.test('diff_widget.js: device-accurate side labels (QA-14) on origin vs non-origin device', () => {
	const mergeEngine = loadRealMergeEngine();
	const $tw: any = {
		utils: {
			parseStringArray: (val: any) => Array.isArray(val) ? val : String(val || '').trim().split(/\s+/).filter(Boolean),
		},
	};
	const mod: any = { exports: {} };
	const mockRequire = (id: string) => {
		if (id.endsWith('/widget.js')) return { widget: BaseWidget };
		if (id.endsWith('/merge_engine.js')) return mergeEngine;
		return {};
	};
	new Function('$tw', 'require', 'module', 'exports', diffWidgetSource)($tw, mockRequire, mod, mod.exports);
	const DiffWidget = mod.exports['tiddlypwa-conflict-resolver'];
	assertEquals(typeof DiffWidget, 'function');

	const payload = JSON.stringify({
		kind: 'field-conflict',
		conflictingFields: ['text', 'priority'],
		autoMergedFields: ['tags'],
		deleteSide: null,
		originDeviceId: 'dev-alpha',
		originDeviceLabel: 'Pixel 9',
		canonicalSeq: 7,
		base: { title: 'Note A', text: 'Line 1\nBase line', priority: 'low' },
		local: { title: 'Note A', text: 'Line 1\nLocal edit', priority: 'high' },
		remote: { title: 'Note A', text: 'Line 1\nRemote edit', priority: 'medium' },
	});

	// Case A: Viewing on the ORIGIN device (`dev-alpha`)
	const wikiOrigin = createMiniWiki({
		'$:/status/TiddlyPWADeviceId': { text: 'dev-alpha' },
		'Note A': { text: 'Line 1\nRemote edit', priority: 'medium' },
		'Note A (Conflict 1)': {
			'tiddlypwa-conflict-of': 'Note A',
			'tiddlypwa-conflict-source': 'local',
			'tiddlypwa-conflict-kind': 'field-conflict',
			'tiddlypwa-conflict-date': '2026-12-20T10:00:00Z',
			'tiddlypwa-conflict-payload': payload,
		},
	});
	const docOrigin = new MockDocument();
	const wOrigin = new DiffWidget(
		{ attributes: { conflictTitle: { value: 'Note A (Conflict 1)' } } },
		{ wiki: wikiOrigin, document: docOrigin },
	);
	wOrigin.render(docOrigin.body, null);

	const originKeepLocal = docOrigin.querySelector('.tiddlypwa-btn-keep-local')!;
	const originKeepRemote = docOrigin.querySelector('.tiddlypwa-btn-keep-remote')!;
	assertEquals(originKeepLocal.textContent, 'Keep This device');
	assertEquals(originKeepRemote.textContent, 'Keep Other device');
	assertEquals(docOrigin.querySelector('[data-testid="conflict-diverged-notice"]'), null);
	assert(docOrigin.querySelector('.tiddlypwa-conflict-meta')!.textContent.includes('Origin: This device'));

	originKeepLocal.click();
	originKeepRemote.click();
	assertEquals(wOrigin.dispatchedEvents.map((e: any) => e.paramObject.action), ['keep-local', 'keep-remote']);

	// Case B: Viewing on a DIFFERENT device (`dev-beta`)
	const wikiOther = createMiniWiki({
		'$:/status/TiddlyPWADeviceId': { text: 'dev-beta' },
		'Note A': { text: 'Line 1\nRemote edit', priority: 'medium' },
		'Note A (Conflict 1)': {
			'tiddlypwa-conflict-of': 'Note A',
			'tiddlypwa-conflict-source': 'local',
			'tiddlypwa-conflict-kind': 'field-conflict',
			'tiddlypwa-conflict-date': '2026-12-20T10:00:00Z',
			'tiddlypwa-conflict-payload': payload,
		},
	});
	const docOther = new MockDocument();
	const wOther = new DiffWidget(
		{ attributes: { conflictTitle: { value: 'Note A (Conflict 1)' } } },
		{ wiki: wikiOther, document: docOther },
	);
	wOther.render(docOther.body, null);

	assertEquals(docOther.querySelector('.tiddlypwa-btn-keep-local')!.textContent, 'Keep Pixel 9');
	assertEquals(docOther.querySelector('.tiddlypwa-btn-keep-remote')!.textContent, 'Keep Synced version');
	assert(docOther.querySelector('.tiddlypwa-conflict-meta')!.textContent.includes('Origin: Pixel 9'));
});

Deno.test('diff_widget.js: canonical divergence warning (QA-02), keep-current, field-picker & apply-merged', () => {
	const mergeEngine = loadRealMergeEngine();
	const $tw: any = {
		utils: {
			parseStringArray: (val: any) => Array.isArray(val) ? val : String(val || '').trim().split(/\s+/).filter(Boolean),
		},
	};
	const mod: any = { exports: {} };
	const mockRequire = (id: string) => {
		if (id.endsWith('/widget.js')) return { widget: BaseWidget };
		if (id.endsWith('/merge_engine.js')) return mergeEngine;
		return {};
	};
	new Function('$tw', 'require', 'module', 'exports', diffWidgetSource)($tw, mockRequire, mod, mod.exports);
	const DiffWidget = mod.exports['tiddlypwa-conflict-resolver'];

	const payload = JSON.stringify({
		kind: 'field-conflict',
		conflictingFields: ['text', 'priority'],
		autoMergedFields: [],
		deleteSide: null,
		originDeviceId: 'dev-alpha',
		originDeviceLabel: 'Laptop',
		base: { title: 'Roadmap', text: 'v0', priority: 'low' },
		local: { title: 'Roadmap', text: 'v1-local', priority: 'high' },
		remote: { title: 'Roadmap', text: 'v1-remote', priority: 'urgent' },
	});

	// Canonical tiddler has moved ahead to v2 (differs from both local and remote)
	const wiki = createMiniWiki({
		'$:/status/TiddlyPWADeviceId': { text: 'dev-alpha' },
		Roadmap: { text: 'v2-live-canonical', priority: 'critical' },
		'Roadmap (Conflict 1)': {
			'tiddlypwa-conflict-of': 'Roadmap',
			'tiddlypwa-conflict-source': 'local',
			'tiddlypwa-conflict-kind': 'field-conflict',
			'tiddlypwa-conflict-date': '2026-12-20T12:00:00Z',
			'tiddlypwa-conflict-payload': payload,
		},
	});
	const doc = new MockDocument();
	const widget = new DiffWidget(
		{ attributes: { conflictTitle: { value: 'Roadmap (Conflict 1)' } } },
		{ wiki, document: doc },
	);
	widget.render(doc.body, null);

	const card = doc.querySelector('.tiddlypwa-conflict-card')!;
	assertEquals(card.getAttribute('data-conflict-diverged'), 'true');
	const divergedNotice = doc.querySelector('[data-testid="conflict-diverged-notice"]');
	assert(divergedNotice, 'Expected canonical divergence warning notice');
	assert(divergedNotice.textContent.includes('Keep Current'));

	// Clicking Keep Current dispatches keep-current
	const keepCurrentBtn = doc.querySelector('.tiddlypwa-btn-keep-remote')!;
	assertEquals(keepCurrentBtn.textContent, 'Keep Current');
	assertEquals(keepCurrentBtn.getAttribute('data-canonical-diverged'), 'true');
	keepCurrentBtn.click();
	assertEquals(widget.dispatchedEvents[0].type, 'tiddlypwa-resolve-conflict');
	assertEquals(widget.dispatchedEvents[0].paramObject.action, 'keep-current');

	// Field picker: pick remote value ('urgent') for priority, pick remote hunk, and save merged
	const remoteFieldBtn = doc.querySelector(
		'.tiddlypwa-field-picker-row[data-field="priority"] button[data-side="remote"]',
	)!;
	remoteFieldBtn.click();
	assertEquals(remoteFieldBtn.getAttribute('aria-pressed'), 'true');

	// Toggle split diff mode and pick remote hunk chip
	const toggleBtn = doc.querySelector('.tiddlypwa-diff-mode-toggle')!;
	toggleBtn.click();
	assertEquals(doc.querySelector('.tiddlypwa-diff-view')!.getAttribute('data-diff-mode'), 'split');
	const hunkRemoteBtn = doc.querySelector('.tiddlypwa-hunk-pick-remote')!;
	hunkRemoteBtn.click();
	const textarea = doc.querySelector('textarea.tiddlypwa-merged-text')!;
	assertEquals(textarea.value, 'v1-remote');

	// Edit merged text and click Save Merged Resolution
	textarea.value = 'v1-combined-custom';
	textarea.dispatchEvent({ type: 'input' });
	doc.querySelector('.tiddlypwa-btn-save-merged')!.click();

	const mergeEvt = widget.dispatchedEvents[widget.dispatchedEvents.length - 1];
	assertEquals(mergeEvt.paramObject.action, 'apply-merged');
	const mergedFields = JSON.parse(mergeEvt.paramObject.mergedFields);
	assertEquals(mergedFields.title, 'Roadmap');
	assertEquals(mergedFields.text, 'v1-combined-custom');
	assertEquals(mergedFields.priority, 'urgent');
	assertEquals(mergedFields['tiddlypwa-conflict-of'], undefined);
});

// ============================================================================
// 2. plugins/tiddlypwa/trash_widget.js
// ============================================================================

Deno.test('trash_widget.js: disables Restore for bodyStripped (>512 KiB) entries (QA-23) while enabling Preview, Copy Metadata, Delete Forever, and normal Restore', async () => {
	const restoreCalls: Array<{ hash: string; opts: any }> = [];
	const purgeCalls: Array<string[] | undefined> = [];
	const clipboardWrites: string[] = [];

	const strippedItem = {
		b64thash: 'stripped-hash-1',
		title: 'LargeMovie.mp4',
		type: 'video/mp4',
		tags: ['Media'],
		deletedAt: Date.now() - 3600_000,
		expiresAt: Date.now() + 29 * 86_400_000,
		byteSize: 2048,
		hasBody: false,
		bodyStripped: true,
	};
	const normalItem = {
		b64thash: 'normal-hash-2',
		title: 'SmallNote',
		type: 'text/vnd.tiddlywiki',
		tags: ['Notes'],
		deletedAt: Date.now() - 1800_000,
		expiresAt: Date.now() + 29 * 86_400_000,
		byteSize: 512,
		hasBody: true,
		bodyStripped: false,
	};
	let currentItems = [strippedItem, normalItem];

	const $tw: any = {
		syncadaptor: {
			listTrashItems: () => Promise.resolve([...currentItems]),
			previewTrashItem: (hash: string) =>
				Promise.resolve(
					hash === strippedItem.b64thash
						? {
							b64thash: hash,
							title: 'LargeMovie.mp4',
							type: 'video/mp4',
							tags: ['Media'],
							text: '',
							fields: { title: 'LargeMovie.mp4', type: 'video/mp4', tags: ['Media'], caption: 'Demo clip' },
							bodyTruncated: true,
						}
						: {
							b64thash: hash,
							title: 'SmallNote',
							type: 'text/vnd.tiddlywiki',
							tags: ['Notes'],
							text: 'Hello from trash',
							bodyTruncated: false,
						},
				),
			restoreTrashItem: (hash: string, opts: any) => {
				restoreCalls.push({ hash, opts });
				currentItems = currentItems.filter((i) => i.b64thash !== hash);
				return Promise.resolve({ ok: true, restoredTitle: 'SmallNote' });
			},
			purgeTrashItems: (hashes?: string[]) => {
				purgeCalls.push(hashes);
				if (hashes) {
					currentItems = currentItems.filter((i) => !hashes.includes(i.b64thash));
				} else {
					currentItems = [];
				}
				return Promise.resolve({ purgedCount: hashes ? hashes.length : 1, freedBytes: 2048 });
			},
		},
	};
	const mockNavigator = {
		clipboard: {
			writeText: (txt: string) => {
				clipboardWrites.push(txt);
				return Promise.resolve();
			},
		},
	};
	const mod: any = { exports: {} };
	const mockRequire = (id: string) => {
		if (id.endsWith('/widget.js')) return { widget: BaseWidget };
		return {};
	};
	new Function('$tw', 'require', 'module', 'exports', 'navigator', trashWidgetSource)(
		$tw,
		mockRequire,
		mod,
		mod.exports,
		mockNavigator,
	);
	const TrashWidget = mod.exports['tiddlypwa-trash'];
	const wiki = createMiniWiki({ '$:/config/TiddlyPWA/TrashRetentionDays': { text: '30' } });
	const doc = new MockDocument();
	const widget = new TrashWidget({}, { wiki, document: doc });
	widget.render(doc.body, null);
	await flushMicrotasks();

	const cards = doc.querySelectorAll('[data-testid="trash-item"]');
	assertEquals(cards.length, 2);

	const strippedCard = cards.find((c) => c.getAttribute('data-b64thash') === strippedItem.b64thash)!;
	const normalCard = cards.find((c) => c.getAttribute('data-b64thash') === normalItem.b64thash)!;

	// QA-23 assertions on bodyStripped entry
	const strippedRestoreBtn = strippedCard.querySelector('[data-testid="trash-restore-btn"]')!;
	const strippedCopyBtn = strippedCard.querySelector('[data-testid="trash-restore-copy-btn"]')!;
	const strippedPreviewBtn = strippedCard.querySelector('[data-testid="trash-preview-btn"]')!;
	const strippedDeleteBtn = strippedCard.querySelector('[data-testid="trash-delete-btn"]')!;
	const strippedNote = strippedCard.querySelector('[data-testid="trash-body-stripped-note"]');

	assertEquals(strippedRestoreBtn.disabled, true, 'Restore must be disabled for bodyStripped entry');
	assertEquals(strippedCopyBtn.disabled, true, 'Restore as Copy must be disabled for bodyStripped entry');
	assertEquals(strippedPreviewBtn.disabled, false, 'Preview must remain enabled for bodyStripped entry');
	assertEquals(strippedDeleteBtn.disabled, false, 'Delete Forever must remain enabled for bodyStripped entry');
	assert(strippedNote, 'Metadata-only notice must render for bodyStripped entry');
	assert(strippedNote.textContent.includes('512 KiB'));

	// Direct guard: calling handleRestore on bodyStripped item must NOT call restoreTrashItem
	await widget.handleRestore(strippedItem, false);
	assertEquals(restoreCalls.length, 0);
	assert(widget.feedbackMessage.includes('512 KiB'));

	// Normal entry has Restore and Restore as Copy enabled
	const normalRestoreBtn = normalCard.querySelector('[data-testid="trash-restore-btn"]')!;
	const normalCopyBtn = normalCard.querySelector('[data-testid="trash-restore-copy-btn"]')!;
	assertEquals(normalRestoreBtn.disabled, false);
	assertEquals(normalCopyBtn.disabled, false);

	// Preview + Copy Metadata on bodyStripped entry
	strippedPreviewBtn.click();
	await flushMicrotasks();
	const previewMeta = doc.querySelector('[data-testid="trash-preview-metadata"]');
	assert(previewMeta, 'Preview drawer must show retained metadata JSON');
	assert(previewMeta.textContent.includes('Demo clip'));
	const copyMetaBtn = doc.querySelector('[data-testid="trash-copy-metadata-btn"]')!;
	copyMetaBtn.click();
	await flushMicrotasks();
	assertEquals(clipboardWrites.length, 1);
	assert(clipboardWrites[0].includes('"caption": "Demo clip"'));

	// Restore normal entry cleanly
	const refreshedNormalCard = doc.querySelector(`[data-b64thash="${normalItem.b64thash}"]`)!;
	refreshedNormalCard.querySelector('[data-testid="trash-restore-btn"]')!.click();
	await flushMicrotasks();
	assertEquals(restoreCalls, [{ hash: normalItem.b64thash, opts: { asCopy: false } }]);
	assert(doc.querySelector('[data-testid="trash-feedback"]')!.textContent.includes('Restored "SmallNote"'));

	// Delete Forever on bodyStripped entry
	const refreshedStrippedCard = doc.querySelector(`[data-b64thash="${strippedItem.b64thash}"]`)!;
	refreshedStrippedCard.querySelector('[data-testid="trash-delete-btn"]')!.click();
	doc.querySelector('[data-testid="trash-item-confirm-btn"]')!.click();
	await flushMicrotasks();
	assertEquals(purgeCalls, [[strippedItem.b64thash]]);
});

// ============================================================================
// 3. plugins/tiddlypwa/storage_stats_widget.js
// ============================================================================

Deno.test('storage_stats_widget.js: renders quota/blob stats and triggers purge/refresh messages cleanly', async () => {
	let statsCalls = 0;
	let purgeCacheCalls = 0;
	let purgeTrashCalls = 0;

	const $tw: any = {
		syncadaptor: {
			getStorageStats: () => {
				statsCalls++;
				return Promise.resolve({
					quota: {
						usage: 85 * 1024 * 1024,
						quota: 100 * 1024 * 1024,
						percent: 85,
						persisted: 'yes',
						overWarningThreshold: true,
					},
					categories: {
						text: { count: 42, bytes: 120 * 1024 },
						binary: { count: 5, bytes: 20 * 1024 * 1024, lazyCount: 3, hydratedCount: 2 },
						trash: { count: 2, bytes: 4 * 1024 * 1024 },
					},
					blobCache: {
						entries: 2,
						totalBytes: 2 * 1024 * 1024,
						maxBytes: 32 * 1024 * 1024,
						hits: 9,
						misses: 1,
					},
					largestTiddlers: [
						{ title: 'HeroBanner.png', type: 'image/png', bytes: 8 * 1024 * 1024, isBinary: true, isSkinny: true },
					],
					lazyConfig: { enabled: true, thresholdBytes: 64 * 1024 },
				});
			},
			purgeBlobCache: () => {
				purgeCacheCalls++;
				return Promise.resolve({ clearedEntries: 2, freedBytes: 2 * 1024 * 1024 });
			},
			purgeTrashItems: () => {
				purgeTrashCalls++;
				return Promise.resolve({ purgedCount: 2, freedBytes: 4 * 1024 * 1024 });
			},
		},
	};

	const mod: any = { exports: {} };
	const mockRequire = (id: string) => {
		if (id.endsWith('/widget.js')) return { widget: BaseWidget };
		return {};
	};
	new Function('$tw', 'require', 'module', 'exports', storageStatsWidgetSource)($tw, mockRequire, mod, mod.exports);
	const StorageStatsWidget = mod.exports['tiddlypwa-storage-stats'];

	const wiki = createMiniWiki({
		'$:/config/TiddlyPWA/LazyBlobEnabled': { text: 'yes' },
		'$:/config/TiddlyPWA/LazyBlobThresholdKB': { text: '64' },
		'$:/config/TiddlyPWA/TrashRetentionDays': { text: '30' },
	});
	const doc = new MockDocument();
	const widget = new StorageStatsWidget({}, { wiki, document: doc });
	widget.render(doc.body, null);
	await flushMicrotasks();

	assertEquals(statsCalls, 1);
	assert(doc.querySelector('[data-testid="storage-quota-warning"]'), 'Quota >80% warning must render');
	assertEquals(doc.querySelector('[data-testid="storage-persisted-badge"]')!.textContent, 'Persisted: yes');
	assert(doc.querySelector('[data-testid="storage-category-text"]')!.textContent.includes('42 tiddlers'));
	assert(doc.querySelector('[data-testid="storage-category-binary"]')!.textContent.includes('3 lazy, 2 hydrated'));
	assert(doc.querySelector('[data-testid="storage-lru-cache"]')!.textContent.includes('90% hit rate'));
	assert(doc.querySelector('[data-testid="storage-largest-tiddlers"]')!.textContent.includes('HeroBanner.png'));

	// Click Refresh Stats -> dispatches tiddlypwa-refresh-storage-stats and re-queries stats
	doc.querySelector('[data-testid="storage-refresh-btn"]')!.click();
	await flushMicrotasks();
	assertEquals(statsCalls, 2);
	assertEquals(widget.dispatchedEvents[0].type, 'tiddlypwa-refresh-storage-stats');

	// Click Clear In-Memory Blob Cache -> calls adaptor.purgeBlobCache() and shows feedback
	doc.querySelector('[data-testid="storage-purge-blob-cache-btn"]')!.click();
	await flushMicrotasks();
	assertEquals(purgeCacheCalls, 1);
	assert(doc.querySelector('[data-testid="storage-feedback"]')!.textContent.includes('Cleared 2 cached blob'));

	// Click Empty Trash inside warning banner (two-step confirm)
	doc.querySelector('[data-testid="storage-warning-empty-trash-btn"]')!.click();
	doc.querySelector('[data-testid="storage-warning-empty-trash-confirm-btn"]')!.click();
	await flushMicrotasks();
	assertEquals(purgeTrashCalls, 1);

	// Fallback message dispatch when syncadaptor lacks purgeBlobCache
	delete $tw.syncadaptor.purgeBlobCache;
	doc.querySelector('[data-testid="storage-purge-blob-cache-btn"]')!.click();
	await flushMicrotasks();
	assert(widget.dispatchedEvents.some((e: any) => e.type === 'tiddlypwa-purge-blob-cache'));
});

// ============================================================================
// 4. plugins/tiddlypwa/boot-gate.js
// ============================================================================

function createFakeTimerEnv() {
	let nextId = 1;
	const timers = new Map<number, { fn: () => void; ms: number; repeat: boolean }>();
	return {
		timers,
		setTimeout(fn: () => void, ms = 0): number {
			const id = nextId++;
			timers.set(id, { fn, ms, repeat: false });
			return id;
		},
		clearTimeout(id: number): void {
			timers.delete(id);
		},
		setInterval(fn: () => void, ms = 0): number {
			const id = nextId++;
			timers.set(id, { fn, ms, repeat: true });
			return id;
		},
		clearInterval(id: number): void {
			timers.delete(id);
		},
		fireAll(predicate?: (entry: { ms: number; repeat: boolean }) => boolean): void {
			for (const [id, entry] of [...timers.entries()]) {
				if (predicate && !predicate(entry)) continue;
				if (!entry.repeat) timers.delete(id);
				entry.fn();
			}
		},
	};
}

Deno.test('boot-gate.js: defers __tiddlypwaMarkBootHealthy & splash exit until .tc-page-container mounts', async () => {
	const doc = new MockDocument();
	const splash = doc.createElement('div');
	splash.id = 'tiddlypwa-splash';
	splash.className = 'tiddlypwa-splash tc-remove-when-wiki-loaded';
	doc.body.appendChild(splash);

	let healthyCalls = 0;
	let dismissCalls = 0;
	let releaseBootCalls = 0;
	let startupCallbackCalls = 0;

	class MockMutationObserver {
		private _cb: () => void;
		private _unsub: (() => void) | null = null;
		constructor(cb: () => void) {
			this._cb = cb;
		}
		observe(): void {
			this._unsub = doc._subscribeMutation(this._cb);
		}
		disconnect(): void {
			this._unsub?.();
			this._unsub = null;
		}
	}

	let resolveGate!: () => void;
	const bootGate = new Promise<void>((r) => {
		resolveGate = r;
	});
	const $tw: any = {
		syncadaptor: {
			bootGate,
			releaseBoot: () => releaseBootCalls++,
		},
	};
	const fakeGlobal: any = {
		__tiddlypwaMarkBootHealthy: () => healthyCalls++,
	};
	const fakeTimers = createFakeTimerEnv();
	const mod: any = { exports: {} };
	const mockRequire = (id: string) => {
		if (id.endsWith('/bootstrap.js')) return { dismissSplash: () => dismissCalls++ };
		return {};
	};

	new Function(
		'$tw',
		'exports',
		'require',
		'document',
		'globalThis',
		'MutationObserver',
		'setTimeout',
		'clearTimeout',
		'setInterval',
		'clearInterval',
		bootGateSource,
	)(
		$tw,
		mod.exports,
		mockRequire,
		doc,
		fakeGlobal,
		MockMutationObserver,
		fakeTimers.setTimeout,
		fakeTimers.clearTimeout,
		fakeTimers.setInterval,
		fakeTimers.clearInterval,
	);

	mod.exports.startup(() => startupCallbackCalls++);
	await flushMicrotasks();

	// Still gated before bootGate resolves
	assertEquals(startupCallbackCalls, 0);
	assertEquals(healthyCalls, 0);
	assertEquals(dismissCalls, 0);

	// Resolve bootGate -> callback runs, sync removal class stripped, but NOT healthy until .tc-page-container mounts
	resolveGate();
	await flushMicrotasks();
	assertEquals(startupCallbackCalls, 1);
	assertEquals(releaseBootCalls, 1);
	assertEquals(splash.classList.contains('tc-remove-when-wiki-loaded'), false);
	assertEquals(healthyCalls, 0, 'Must NOT mark boot healthy before .tc-page-container mounts');
	assertEquals(dismissCalls, 0, 'Must NOT dismiss splash before .tc-page-container mounts');

	// Now mount .tc-page-container -> MutationObserver fires -> healthy + dismissSplash called
	const pageContainer = doc.createElement('div');
	pageContainer.className = 'tc-page-container';
	doc.body.appendChild(pageContainer);
	await flushMicrotasks();

	assertEquals(healthyCalls, 1);
	assertEquals(dismissCalls, 1);
	assertEquals(fakeTimers.timers.size, 0, 'All boot-gate timers must be cleared once mounted');
});

Deno.test('boot-gate.js: records boot-hang failure on render or gate timeout instead of marking healthy (QA-03)', async () => {
	// Subcase 1: bootGate resolves, but .tc-page-container never mounts -> RENDER_WAIT_MS timeout
	const doc1 = new MockDocument();
	let healthy1 = 0;
	const recordedStates1: any[] = [];
	const fakeGlobal1: any = {
		__tiddlypwaMarkBootHealthy: () => healthy1++,
		__tiddlypwaPrebootHelpers: {
			readBootState: () => ({ status: 'booting', crashCount: 0, lastChangedTitles: ['T1'] }),
			writeBootState: (st: any) => recordedStates1.push(st),
		},
	};
	const timers1 = createFakeTimerEnv();
	const mod1: any = { exports: {} };
	new Function(
		'$tw',
		'exports',
		'require',
		'document',
		'globalThis',
		'MutationObserver',
		'setTimeout',
		'clearTimeout',
		'setInterval',
		'clearInterval',
		bootGateSource,
	)(
		{ syncadaptor: { bootGate: Promise.resolve(), releaseBoot: () => {} } },
		mod1.exports,
		() => ({}),
		doc1,
		fakeGlobal1,
		undefined,
		timers1.setTimeout,
		timers1.clearTimeout,
		timers1.setInterval,
		timers1.clearInterval,
	);

	mod1.exports.startup(() => {});
	await flushMicrotasks();
	assertEquals(healthy1, 0);

	// Fire the 15000ms render timeout
	timers1.fireAll((t) => !t.repeat && t.ms === 15000);
	assertEquals(healthy1, 0, 'Timed-out render must NEVER mark boot healthy');
	assertEquals(recordedStates1.length, 1);
	assertEquals(recordedStates1[0].status, 'booting');
	assertEquals(recordedStates1[0].crashCount, 1);
	assert(recordedStates1[0].lastError.includes('.tc-page-container'));
	assertEquals(timers1.timers.size, 0, 'Poll interval must be cleaned up after render timeout');

	// Subcase 2: bootGate hangs past MAX_WAIT_MS -> records boot failure and keeps allowMarkHealthy=false even if DOM mounts later
	const doc2 = new MockDocument();
	let healthy2 = 0;
	let releaseCalls2 = 0;
	let cbCalls2 = 0;
	const recordedStates2: any[] = [];
	const fakeGlobal2: any = {
		__tiddlypwaMarkBootHealthy: () => healthy2++,
		__tiddlypwaPrebootHelpers: {
			readBootState: () => ({ status: 'booting', crashCount: 0, lastChangedTitles: [] }),
			writeBootState: (st: any) => recordedStates2.push(st),
		},
	};
	const timers2 = createFakeTimerEnv();
	const mod2: any = { exports: {} };
	const neverResolvingGate = new Promise<void>(() => {});
	new Function(
		'$tw',
		'exports',
		'require',
		'document',
		'globalThis',
		'MutationObserver',
		'setTimeout',
		'clearTimeout',
		'setInterval',
		'clearInterval',
		bootGateSource,
	)(
		{ syncadaptor: { bootGate: neverResolvingGate, releaseBoot: () => releaseCalls2++ } },
		mod2.exports,
		() => ({}),
		doc2,
		fakeGlobal2,
		undefined,
		timers2.setTimeout,
		timers2.clearTimeout,
		timers2.setInterval,
		timers2.clearInterval,
	);

	mod2.exports.startup(() => {
		cbCalls2++;
		const container = doc2.createElement('div');
		container.className = 'tc-page-container';
		doc2.body.appendChild(container);
	});
	timers2.fireAll((t) => !t.repeat && t.ms === 15000);
	assertEquals(releaseCalls2, 1);
	assertEquals(cbCalls2, 1);
	assertEquals(healthy2, 0, 'Gate timeout must NOT mark boot healthy even after .tc-page-container renders');
	assertEquals(recordedStates2.length, 1);
	assert(recordedStates2[0].lastError.includes('storage unlock'));
});

// ============================================================================
// 5. plugins/tiddlypwa/saver.js
// ============================================================================

Deno.test('saver.js: canSave() checks secure context and PWASaver.save() guards $tw.syncadaptor?.isReady?.()', () => {
	const loadSaver = (opts: {
		browser?: boolean;
		isSecureContext?: boolean;
		location?: { protocol: string; hostname: string };
		syncadaptor?: any;
	}) => {
		const modalCalls: Array<{ title: string; params: any }> = [];
		const alertCalls: string[] = [];
		const $tw: any = {
			browser: opts.browser ?? true,
			syncadaptor: opts.syncadaptor,
			modal: {
				display: (title: string, params: any) => modalCalls.push({ title, params }),
			},
		};
		const fakeGlobal: any = opts.isSecureContext !== undefined ? { isSecureContext: opts.isSecureContext } : {};
		const exportsObj: any = {};
		new Function('$tw', 'exports', 'globalThis', 'location', 'alert', saverSource)(
			$tw,
			exportsObj,
			fakeGlobal,
			opts.location ?? { protocol: 'https:', hostname: 'wiki.example.com' },
			(msg: string) => alertCalls.push(msg),
		);
		return { exports: exportsObj, modalCalls, alertCalls };
	};

	// Non-browser mode skips registration cleanly
	const nonBrowser = loadSaver({ browser: false });
	assertEquals(nonBrowser.exports.canSave, undefined);
	assertEquals(nonBrowser.exports.create, undefined);

	// canSave with explicit isSecureContext
	assertEquals(loadSaver({ isSecureContext: true }).exports.canSave({}), true);
	assertEquals(loadSaver({ isSecureContext: false }).exports.canSave({}), false);

	// canSave fallback when isSecureContext is unavailable
	assertEquals(loadSaver({ location: { protocol: 'https:', hostname: 'app.example' } }).exports.canSave({}), true);
	assertEquals(loadSaver({ location: { protocol: 'http:', hostname: 'localhost' } }).exports.canSave({}), true);
	assertEquals(loadSaver({ location: { protocol: 'http:', hostname: '127.0.0.1' } }).exports.canSave({}), true);
	assertEquals(loadSaver({ location: { protocol: 'http:', hostname: '[::1]' } }).exports.canSave({}), true);
	assertEquals(loadSaver({ location: { protocol: 'http:', hostname: 'insecure.example' } }).exports.canSave({}), false);

	// save() when syncadaptor.isReady() is true -> opens TiddlyPWA save dialog
	const ready = loadSaver({ syncadaptor: { isReady: () => true } });
	const saverReady = ready.exports.create({});
	assertEquals(saverReady.info.name, 'TiddlyPWA');
	assertEquals(saverReady.save('html', 'save', () => {}, {}), true);
	assertEquals(ready.modalCalls, [{ title: '$:/plugins/mblackman/tiddlypwa/save-dialog', params: {} }]);
	assertEquals(ready.alertCalls.length, 0);

	// save() when syncadaptor.isReady() is false or missing -> alerts and does not open modal
	const notReady = loadSaver({ syncadaptor: { isReady: () => false } });
	assertEquals(notReady.exports.create({}).save('html', 'save', () => {}, {}), true);
	assertEquals(notReady.modalCalls.length, 0);
	assertEquals(notReady.alertCalls.length, 1);

	const noAdaptor = loadSaver({ syncadaptor: undefined });
	assertEquals(noAdaptor.exports.create({}).save('html', 'save', () => {}, {}), true);
	assertEquals(noAdaptor.modalCalls.length, 0);
	assertEquals(noAdaptor.alertCalls.length, 1);
});

// ============================================================================
// 6. plugins/tiddlypwa/kill-put-saver.js
// ============================================================================

Deno.test('kill-put-saver.js: disables built-in TW5 put saver without network calls or crashes', () => {
	const exportsObj: any = {};
	new Function('exports', killPutSaverSource)(exportsObj);

	assertEquals(exportsObj.canSave({}), false);
	const dummy = exportsObj.create({});
	assertEquals(dummy.info.name, 'nope');
	assertEquals(dummy.info.priority, 0);
	assertEquals(dummy.info.capabilities, []);
	assertEquals(dummy.save('serialized', 'save', () => {}), true);
});

// ============================================================================
// 7. plugins/tiddlypwa/filters.js
// ============================================================================

Deno.test('filters.js: exercises is[tiddlypwa] positive, negated, and unavailable adaptor paths', () => {
	const loadFilter = ($tw: any) => {
		const exportsObj: any = {};
		new Function('$tw', 'exports', filtersSource)($tw, exportsObj);
		return exportsObj;
	};

	const allTitles = ['AppReadme', 'UserNote1', '$:/core', 'UserNote2'];
	const source = (cb: (tiddler: unknown, title: string) => void) => {
		for (const title of allTitles) {
			cb({ fields: { title } }, title);
		}
	};

	// Available adaptor with tiddlersInFile Set
	const tiddlersInFile = new Set(['AppReadme', '$:/core']);
	const ops = loadFilter({ syncer: { syncadaptor: { tiddlersInFile } } });
	assertEquals(typeof ops.tiddlypwa, 'function');

	// Positive: tiddlers NOT in file (managed by TiddlyPWA storage)
	assertEquals(ops.tiddlypwa(source, '', {}), ['UserNote1', 'UserNote2']);
	// Negated: tiddlers IN file
	assertEquals(ops.tiddlypwa(source, '!', {}), ['AppReadme', '$:/core']);

	// Unavailable adaptor / missing tiddlersInFile
	const opsMissing = loadFilter({ syncer: { syncadaptor: null } });
	assertEquals(opsMissing.tiddlypwa(source, '', {}), ['Error: TiddlyPWA not available']);
});
