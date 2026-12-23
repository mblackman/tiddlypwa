// deno-lint-ignore-file no-var
// Ambient TiddlyWiki 5.4.1 runtime declarations for authored plugin JS modules.

declare var exports: Record<string, unknown>;
declare var module: { exports: Record<string, unknown> };
declare function require(id: string): Record<string, unknown>;

declare namespace $tw {
	interface TiddlerFields {
		title: string;
		text?: string;
		type?: string;
		tags?: string[] | string;
		created?: Date | string;
		modified?: Date | string;
		[key: string]: unknown;
	}

	interface Tiddler {
		fields: TiddlerFields;
		getFieldString(field: string, defaultValue?: string): string;
		isDraft(): boolean;
	}

	interface TiddlerConstructor {
		new (...fields: Array<Record<string, unknown> | Tiddler | null | undefined>): Tiddler;
	}

	interface WikiChangeRecord {
		modified?: boolean;
		deleted?: boolean;
	}

	interface Wiki {
		getTiddler(title: string): Tiddler | undefined;
		getTiddlerText(title: string, defaultText: string): string;
		getTiddlerText(title: string, defaultText?: string): string | undefined;
		addTiddler(tiddler: Tiddler | Record<string, unknown>): void;
		deleteTiddler(title: string): void;
		setText(
			title: string,
			field?: string,
			index?: string,
			value?: string,
			options?: Record<string, unknown>,
		): void;
		tiddlerExists(title: string): boolean;
		isBinaryTiddler(title: string): boolean;
		generateNewTitle(baseTitle: string, options?: Record<string, unknown>): string;
		filterTiddlers(filterString: string, widget?: unknown, source?: unknown): string[];
		getTiddlersWithTag(tag: string): string[];
		renderTiddler(outputType: string, title: string, options?: Record<string, unknown>): string;
		deserializeTiddlers(
			type: string,
			text: string,
			srcFields?: Record<string, unknown>,
			options?: Record<string, unknown>,
		): Array<Record<string, unknown>>;
		each(callback: (tiddler: Tiddler, title: string) => void): void;
		addEventListener(type: string, listener: (changes: Record<string, WikiChangeRecord>) => void): void;
	}

	interface Story {
		navigateTiddler(toTitle: string, fromTitle?: string, navigateFromClientRect?: unknown, options?: unknown): void;
	}

	interface StoryConstructor {
		new (options?: { wiki?: Wiki }): Story;
	}

	interface WidgetEvent {
		type: string;
		param?: string;
		paramObject?: Record<string, unknown>;
		tiddlerTitle?: string;
		navigateTo?: string;
		navigateFromTitle?: string;
		navigateFromNode?: unknown;
		event?: Event;
		[key: string]: unknown;
	}

	class Widget {
		constructor(parseTreeNode?: unknown, options?: unknown);
		wiki: Wiki;
		document: Document;
		parentDomNode: HTMLElement | null;
		domNodes: Node[];
		initialise(parseTreeNode: unknown, options: unknown): void;
		computeAttributes(): Record<string, boolean>;
		getAttribute(name: string, defaultText: string): string;
		getAttribute(name: string, defaultText?: string): string | undefined;
		getVariable(name: string, options?: Record<string, unknown>): string | undefined;
		dispatchEvent(event: WidgetEvent): boolean;
		addEventListener(type: string, listener: (event: WidgetEvent) => unknown): void;
		refresh(changedTiddlers: Record<string, unknown>): boolean;
		refreshSelf(): void;
		removeChildDomNodes(): void;
		render(parent: HTMLElement, nextSibling: Node | null): void;
		execute(): void;
	}

	type WidgetConstructor = typeof Widget;

	interface DomMakerEventListener {
		name: string;
		handlerObject?: unknown;
		handlerMethod?: string;
		handlerFunction?: (evt: Event & KeyboardEvent) => void;
	}

	interface DomMakerOptions {
		class?: string;
		text?: string;
		innerHTML?: string;
		style?: Record<string, string | number>;
		attributes?: Record<string, string>;
		children?: Node[];
		eventListeners?: DomMakerEventListener[];
		document?: Document;
	}

	interface Utils {
		domMaker<K extends keyof HTMLElementTagNameMap>(tag: K, options?: DomMakerOptions): HTMLElementTagNameMap[K];
		domMaker(tag: string, options?: DomMakerOptions): HTMLElement;
		addClass(el: Element, className: string): void;
		removeClass(el: Element, className: string): void;
		htmlEncode(s: string): string;
		parseStringArray(value: string, allowDuplicate?: boolean): string[] | null;
		formatDateString(value: Date, template: string): string;
		[key: string]: unknown;
	}

	interface Hooks {
		addHook<T>(hookName: string, handler: (event: T) => T): void;
	}

	interface Modal {
		display(title: string, options?: Record<string, unknown>): void;
	}

	interface SyncAdaptor {
		bootGate?: Promise<void>;
		releaseBoot?: () => void;
		isReady?: () => boolean;
		tiddlersInFile?: Set<string>;
		registerBinaryBlob?: (title: string, bytes: Uint8Array, mimeType: string) => Promise<string>;
		drainStagedCaptures?: () => Promise<unknown>;
		flushLocalWrites?: () => Promise<void>;
		[key: string]: unknown;
	}

	interface Syncer {
		syncadaptor?: SyncAdaptor;
		[key: string]: unknown;
	}

	const browser: Record<string, unknown> | boolean | undefined;
	const wiki: Wiki;
	const utils: Utils;
	const hooks: Hooks;
	const modal: Modal;
	const rootWidget: Widget;
	const syncadaptor: SyncAdaptor;
	const syncer: Syncer;
	const Tiddler: TiddlerConstructor;
	const Story: StoryConstructor;
	let __tiddlypwa_manifest__: string;
	let __update_tiddlypwa_manifest__: () => void;
}

interface PrebootState {
	status?: string;
	crashCount?: number;
	lastChangedTitles?: string[];
	lastError?: string;
}

interface PrebootHelpers {
	readBootState?: () => PrebootState | null;
	writeBootState?: (state: PrebootState) => void;
}

interface CaptureStoreAdapter {
	stageCaptureItem: (record: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
	listCaptureItems?: (options?: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>;
	deleteCaptureItem?: (id: string, options?: Record<string, unknown>) => Promise<void>;
	getCaptureStats?: () => Promise<{ count?: number }>;
	[key: string]: unknown;
}

interface LaunchParams {
	targetURL?: string;
	files?: Array<{ getFile?: () => Promise<File>; name?: string } | File>;
}

interface LaunchQueue {
	setConsumer: (consumer: (launchParams: LaunchParams) => void | Promise<void>) => void;
}

declare var __tiddlypwaPrebootHelpers: PrebootHelpers | undefined;
declare var __tiddlypwaMarkBootHealthy: (() => void) | undefined;
declare var TiddlyPWACaptureStore: CaptureStoreAdapter | undefined;
declare var TiddlyPWAShareTarget: Record<string, unknown> | undefined;
declare var TiddlyPWAShareLink: Record<string, unknown> | undefined;
declare var TiddlyPWABadge: Record<string, unknown> | undefined;
declare var TiddlyPWAOsLaunch: Record<string, unknown> | undefined;
declare var TiddlyPWAWakeLock: Record<string, unknown> | undefined;
declare var __tiddlypwa_storage__: { isReady?: () => boolean; [key: string]: unknown } | undefined;
declare var launchQueue: LaunchQueue | undefined;

declare module '$:/core/modules/widgets/widget.js' {
	export const widget: $tw.WidgetConstructor;
}

declare module '$:/plugins/mblackman/tiddlypwa/qrcode.js' {
	export function generateQRCodeSvg(text: string, options?: { margin?: number; ecLevel?: string }): string;
}

declare module '$:/plugins/mblackman/tiddlypwa/capture_store.js' {
	const mod: CaptureStoreAdapter;
	export = mod;
}

declare module '$:/plugins/mblackman/tiddlypwa/argon2ian.js' {
	export const ArgonWorker: {
		prewarm?: () => void;
		disposePrewarmed?: () => void;
		[key: string]: unknown;
	} | undefined;
}

declare module '$:/plugins/mblackman/tiddlypwa/bootstrap.js' {
	export function dismissSplash(options?: { immediate?: boolean; force?: boolean }): void;
}

declare module '$:/plugins/mblackman/tiddlypwa/merge_engine.js' {
	const mod: Record<string, unknown>;
	export = mod;
}

declare module '$:/*' {
	const mod: Record<string, unknown>;
	export = mod;
}
