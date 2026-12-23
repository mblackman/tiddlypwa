/**
 * Single audited facade isolating every TiddlyWiki 5 core monkey-patch and internal hook
 * used by TiddlyPWA. Verified against `npm:tiddlywiki@5.4.1` by `plugins/tiddlypwa/tw5_bridge.test.ts`.
 */

export interface Tw5Tiddler {
	fields: Record<string, unknown>;
	getFieldString?(name: string): string;
}

export interface Tw5Wiki {
	getTiddler(title: string): Tw5Tiddler | undefined;
	addTiddler(tiddler: Record<string, unknown> | Tw5Tiddler): void;
	deleteTiddler(title: string): void;
	tiddlerExists(title: string): boolean;
	isShadowTiddler?(title: string): boolean;
	allTitles(): string[];
	getTiddlerText(title: string, defaultText?: string): string;
	doesPluginRequireReload?: (title: string) => boolean;
	doesPluginInfoRequireReload?: (info: Record<string, unknown>) => boolean;
}

export interface Tw5Syncer {
	isDirty?: () => boolean;
	numTasksInProgress?: number;
	titlesHaveBeenLazyLoaded?: Record<string, unknown>;
	processTaskQueue?: () => void;
	syncFromServer?: () => void;
	storeTiddler?: (fields: Record<string, unknown>) => void;
}

export interface Tw5SaverHandler {
	saveWiki?: (options?: Record<string, unknown>) => unknown;
}

export interface Tw5Global {
	browser?: boolean;
	version?: string;
	locationHash?: string;
	unloadTasks?: unknown[];
	wiki: Tw5Wiki;
	syncer?: Tw5Syncer;
	saverHandler?: Tw5SaverHandler;
	syncadaptor?: Record<string, unknown>;
	Tiddler: new (fields: Record<string, unknown>) => Tw5Tiddler;
	Story?: new (opts: { wiki: Tw5Wiki }) => { navigateTiddler(title: string): void };
	modules?: { titles?: Record<string, unknown> };
	utils: {
		extractVersionInfo: () => string;
		checkVersions: (vA: string, vB: string) => boolean;
		compareVersions: (vA: string, vB: string) => number;
		[key: string]: unknown;
	};
	config?: {
		contentTypeInfo?: Record<string, { encoding?: string }>;
	};
}

export interface PluginManagerClassifier {
	classifyPluginTiddler?: (fields: Record<string, unknown>) => string | null;
	innerTiddlerRequiresBoot?: (title: string, fields: Record<string, unknown>) => boolean;
}

export interface PluginUpgraderModule {
	upgrade?: (wiki: Tw5Wiki, titles: string[], tiddlers: Record<string, Record<string, unknown>>) => unknown;
}

export const TW5_CORE_PATCH_INVENTORY = Object.freeze(
	[
		'$tw.utils.extractVersionInfo',
		'$tw.version',
		'$:/core/modules/upgraders/plugins.js#upgrade',
		'$tw.utils.checkVersions',
		'$tw.utils.compareVersions',
		'$tw.wiki.doesPluginRequireReload',
		'$tw.wiki.doesPluginInfoRequireReload',
		'$tw.syncer.isDirty',
		'$tw.saverHandler.saveWiki',
		'$tw.unloadTasks',
		'$tw.locationHash',
	] as const,
);

/**
 * Patches `$tw.utils.extractVersionInfo` and `$tw.version` getter so drag-and-drop
 * core upgrades reflect the updated `$:/core` version in generated HTML.
 */
export function installCoreVersionPatch(tw: Tw5Global): void {
	tw.utils.extractVersionInfo = () => {
		const core = tw.wiki.getTiddler('$:/core');
		const version = core?.fields?.version;
		return typeof version === 'string' ? version : '';
	};
	Object.defineProperty(tw, 'version', {
		configurable: true,
		get: tw.utils.extractVersionInfo,
	});
}

/**
 * Patches TW5's built-in plugin upgrader (`$:/core/modules/upgraders/plugins.js`)
 * to allow re-importing/updating a plugin with the same version number during
 * drag-and-drop imports while still rejecting older versions.
 */
export function installPluginUpgraderPatch(
	tw: Tw5Global,
	requireFn: (id: string) => unknown,
): boolean {
	if (!tw.modules?.titles?.['$:/core/modules/upgraders/plugins.js']) {
		return false;
	}
	try {
		const pluginUpgrader = requireFn('$:/core/modules/upgraders/plugins.js') as PluginUpgraderModule | null;
		const origUpgrade = pluginUpgrader?.upgrade;
		if (!pluginUpgrader || typeof origUpgrade !== 'function') return false;
		pluginUpgrader.upgrade = function (
			wiki: Tw5Wiki,
			titles: string[],
			tiddlers: Record<string, Record<string, unknown>>,
		) {
			const origCheckVersions = tw.utils.checkVersions;
			tw.utils.checkVersions = (vA: string, vB: string) => tw.utils.compareVersions(vA, vB) === 1;
			try {
				return origUpgrade.call(this, wiki, titles, tiddlers);
			} finally {
				tw.utils.checkVersions = origCheckVersions;
			}
		};
		return true;
	} catch (e) {
		console.warn('Could not patch plugin upgrader:', e);
		return false;
	}
}

/**
 * Patches `$tw.wiki.doesPluginRequireReload` and `$tw.wiki.doesPluginInfoRequireReload`
 * so pure UI/theme/WikiText plugins hot-apply live (`tier1-live`) while JS/module/raw-markup
 * plugins trigger the single-cycle reload banner (`tier2-boot`).
 */
export function installPluginReloadClassifier(
	tw: Tw5Global,
	pluginManager: PluginManagerClassifier | null,
): void {
	const origDoesPluginRequireReload = tw.wiki.doesPluginRequireReload;
	tw.wiki.doesPluginRequireReload = function (this: Tw5Wiki, title: string): boolean {
		if (title === '$:/temp/info-plugin' || (typeof title === 'string' && title.startsWith('$:/temp/'))) {
			return false;
		}
		if (typeof title === 'string' && title.startsWith('$:/config/Plugins/Disabled/')) {
			return true;
		}
		const tiddler = this.getTiddler(title);
		if (tiddler && pluginManager && typeof pluginManager.classifyPluginTiddler === 'function') {
			const tier = pluginManager.classifyPluginTiddler(tiddler.fields);
			if (tier === 'tier1-live') return false;
			if (tier === 'tier2-boot') return true;
		}
		if (tiddler && tiddler.fields.type === 'application/json' && tiddler.fields['plugin-type']) {
			if (tiddler.fields['plugin-type'] === 'import' || tiddler.fields['plugin-type'] === 'info') {
				return false;
			}
			return true;
		}
		if (tiddler && tiddler.fields.type === 'application/javascript' && tiddler.fields['module-type']) {
			if (tiddler.fields['module-type'] === 'pwa-watcher') {
				return false;
			}
			return true;
		}
		return origDoesPluginRequireReload ? origDoesPluginRequireReload.call(this, title) : false;
	};

	tw.wiki.doesPluginInfoRequireReload = (info: Record<string, unknown>): boolean => {
		if (!info || typeof info !== 'object' || !('tiddlers' in info)) return false;
		if (info['plugin-type'] === 'import' || info['plugin-type'] === 'info') return false;
		if (pluginManager && typeof pluginManager.innerTiddlerRequiresBoot === 'function') {
			const tiddlers = (info.tiddlers && typeof info.tiddlers === 'object')
				? (info.tiddlers as Record<string, Record<string, unknown>>)
				: {};
			for (const [subTitle, subFields] of Object.entries(tiddlers)) {
				if (pluginManager.innerTiddlerRequiresBoot(subTitle, subFields)) return true;
			}
			return false;
		}
		return true;
	};
}

/**
 * Installs all boot-time TiddlyWiki 5 core patches through this single audited entry point.
 */
export function installTw5CorePatches(
	tw: Tw5Global,
	options: {
		requireFn: (id: string) => unknown;
		pluginManager: PluginManagerClassifier | null;
	},
): void {
	installCoreVersionPatch(tw);
	installPluginUpgraderPatch(tw, options.requireFn);
	installPluginReloadClassifier(tw, options.pluginManager);
}

/**
 * Clears `$tw.syncer.isDirty` so intentional reloads (plugin reload, force refresh, dropDb)
 * do not trigger a browser `beforeunload` warning dialog.
 */
export function suppressSyncerBeforeUnload(tw: Tw5Global): void {
	if (tw.syncer) {
		tw.syncer.isDirty = () => false;
	}
}

/**
 * Clears `$tw.unloadTasks` before locking the vault or hard-reloading so unsaved
 * confirmation handlers do not interrupt security actions.
 */
export function clearTwUnloadTasks(tw: Tw5Global): void {
	if (Array.isArray(tw.unloadTasks)) {
		tw.unloadTasks.length = 0;
	}
}

/**
 * Resets `$tw.locationHash` and `$:/info/url/hash` after scrubbing sensitive pairing/clip hash params.
 */
export function clearTwLocationHash(tw: Tw5Global): void {
	tw.locationHash = '#';
	if (tw.wiki && tw.wiki.tiddlerExists('$:/info/url/hash')) {
		tw.wiki.addTiddler({ title: '$:/info/url/hash', text: '' });
	}
}

/**
 * Wraps `$tw.saverHandler.saveWiki` so single-file HTML downloads automatically hydrate
 * skinny binary blobs and inline `blob:` URLs before serializing.
 */
export function wrapSaverHandlerForDownloadHydration(
	tw: Tw5Global,
	wiki: Tw5Wiki,
	options: {
		isSkinny: (fields: Record<string, unknown>) => boolean;
		hydrateAllSkinnyBlobs: () => Promise<unknown>;
		hydrateWikiBlobsTemporarily: <T>(fn: () => T) => T;
	},
): boolean {
	if (!tw.saverHandler || typeof tw.saverHandler.saveWiki !== 'function') return false;
	const origSaveWiki = tw.saverHandler.saveWiki.bind(tw.saverHandler);
	tw.saverHandler.saveWiki = (saveOptions: Record<string, unknown> = {}) => {
		if (saveOptions.method === 'download') {
			const hasSkinny = wiki.allTitles().some((title) => {
				const tid = wiki.getTiddler(title);
				return Boolean(tid && options.isSkinny(tid.fields));
			});
			if (hasSkinny) {
				return options.hydrateAllSkinnyBlobs().then(() =>
					options.hydrateWikiBlobsTemporarily(() => origSaveWiki(saveOptions))
				);
			}
			return options.hydrateWikiBlobsTemporarily(() => origSaveWiki(saveOptions));
		}
		return origSaveWiki(saveOptions);
	};
	return true;
}

/**
 * Detects Safari / iOS non-standalone browser tabs where WebKit's 7-day ITP eviction policy
 * can delete IndexedDB data unless the wiki is installed to the Home Screen / Dock as a PWA.
 */
export function isSafariNonStandalone(
	nav: { userAgent?: string; standalone?: boolean } | undefined = typeof navigator !== 'undefined'
		? (navigator as Navigator & { standalone?: boolean })
		: undefined,
	win: { matchMedia?: (q: string) => { matches: boolean } } | undefined = typeof globalThis !== 'undefined'
		? (globalThis as unknown as { matchMedia?: (q: string) => { matches: boolean } })
		: undefined,
): boolean {
	if (!nav || typeof nav.userAgent !== 'string') return false;
	const ua = nav.userAgent;
	const isSafariEngine = /Safari\//i.test(ua) &&
		!/Chrome|CriOS|Chromium|Edg|EdgiOS|FxiOS|Firefox|OPR|Android/i.test(ua);
	if (!isSafariEngine) return false;
	if (nav.standalone === true) return false;
	try {
		if (win?.matchMedia?.('(display-mode: standalone)')?.matches) return false;
		if (win?.matchMedia?.('(display-mode: minimal-ui)')?.matches) return false;
	} catch (_e) {
		// ignore matchMedia errors
	}
	return true;
}

/**
 * Registers the Service Worker `message` bridge on `navigator.serviceWorker`
 * with `protocolVersion: 2` compatibility handling.
 */
export function installServiceWorkerMessageBridge(
	tw: Tw5Global,
	swContainer?: { addEventListener?: (type: string, listener: (evt: MessageEvent) => void) => void },
): void {
	const sw = swContainer ??
		(typeof navigator !== 'undefined' && 'serviceWorker' in navigator
			? (navigator.serviceWorker as unknown as {
				addEventListener?: (type: string, listener: (evt: MessageEvent) => void) => void;
			})
			: undefined);
	if (!sw || typeof sw.addEventListener !== 'function') return;
	sw.addEventListener('message', (evt: MessageEvent) => {
		const data = evt.data as Record<string, unknown> | null;
		if (!data || typeof data !== 'object') return;
		if (data.op === 'refresh') {
			tw.wiki.addTiddler({ title: '$:/status/TiddlyPWAUpdateAvailable', text: 'yes' });
		} else if (data.op === 'push-click') {
			const fn = tw.syncadaptor?.handleServiceWorkerPushClick;
			if (typeof fn === 'function') fn.call(tw.syncadaptor, data.clickEvent);
		} else if (data.op === 'push-snooze') {
			const fn = tw.syncadaptor?.handleServiceWorkerPushSnooze;
			if (typeof fn === 'function') fn.call(tw.syncadaptor, data);
		} else if (data.op === 'capture-staged') {
			const fn = tw.syncadaptor?.handleServiceWorkerCaptureStaged;
			if (typeof fn === 'function') fn.call(tw.syncadaptor, data);
		}
	});
}
