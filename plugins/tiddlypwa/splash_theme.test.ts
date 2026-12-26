/// <reference lib="dom" />
// deno-lint-ignore-file no-explicit-any
import { assert, assertEquals } from '@std/assert';
import { reflectSplashCache } from '../../src/client/sync/sync-orchestrator.ts';

const bootstrapSource = Deno.readTextFileSync('./plugins/tiddlypwa/bootstrap.js');
const splashSource = Deno.readTextFileSync('./plugins/tiddlypwa/splash.tid');

function withMockBrowserEnv(
	opts: {
		pathname?: string;
		pageContainerStyles?: Record<string, string> | null;
	},
	fn: (storage: Map<string, string>) => void,
) {
	const storage = new Map<string, string>();
	const origLocalStorage = (globalThis as any).localStorage;
	const origLocation = (globalThis as any).location;
	const origDocument = (globalThis as any).document;
	const origGetComputedStyle = (globalThis as any).getComputedStyle;

	const pageContainer = opts.pageContainerStyles ? { __styles: opts.pageContainerStyles } : null;

	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		value: {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, String(v)),
			removeItem: (k: string) => storage.delete(k),
		},
	});
	Object.defineProperty(globalThis, 'location', {
		configurable: true,
		value: { pathname: opts.pathname ?? '/wiki/' },
	});
	Object.defineProperty(globalThis, 'document', {
		configurable: true,
		value: {
			querySelector: (sel: string) => (sel === '.tc-page-container' ? pageContainer : null),
		},
	});
	Object.defineProperty(globalThis, 'getComputedStyle', {
		configurable: true,
		value: (el: any) => ({
			colorScheme: el?.__styles?.['color-scheme'] ?? '',
			getPropertyValue: (prop: string) => el?.__styles?.[prop] ?? '',
		}),
	});

	try {
		fn(storage);
	} finally {
		Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocalStorage });
		Object.defineProperty(globalThis, 'location', { configurable: true, value: origLocation });
		Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
		Object.defineProperty(globalThis, 'getComputedStyle', { configurable: true, value: origGetComputedStyle });
	}
}

Deno.test('reflectSplashCache: resolves <<colour ...>> indirection in dark TW5 palettes', () => {
	withMockBrowserEnv({ pageContainerStyles: null }, (storage) => {
		const paletteName = '$:/palettes/SlipstreamDark';
		const paletteData: Record<string, string> = {
			background: '#11141a',
			'page-background': '<<colour background>>',
			'tiddler-background': '<<colour background>>',
			foreground: '#e6edf3',
			'muted-foreground': '<<colour subtle-fg>>',
			'subtle-fg': '#8b949e',
			primary: '#58a6ff',
		};
		const host: any = {
			biometricSession: null,
			wiki: {
				getTiddlerText: (title: string, def = '') => {
					if (title === '$:/palette') return paletteName;
					if (title === '$:/SiteTitle') return 'My Vault';
					return def;
				},
				getTiddler: (title: string) => title === paletteName ? { fields: { 'color-scheme': 'dark' } } : null,
				getTiddlerData: (title: string, def = {}) => (title === paletteName ? paletteData : def),
			},
		};

		reflectSplashCache(host);
		const cached = JSON.parse(storage.get('tiddlypwa-splash:/wiki/') ?? '{}');
		assertEquals(cached.bg, '#11141a');
		assertEquals(cached.surface, '#11141a');
		assertEquals(cached.fg, '#e6edf3');
		assertEquals(cached.muted, '#8b949e');
		assertEquals(cached.accent, '#58a6ff');
		assertEquals(cached.colorScheme, 'dark');
	});
});

Deno.test('reflectSplashCache: captures computed --suite-* dark theme tokens when .tc-page-container is mounted', () => {
	withMockBrowserEnv(
		{
			pageContainerStyles: {
				'--suite-bg-canvas': '#0f1117',
				'--suite-surface-primary': '#161b22',
				'--suite-surface-card': '#1c2128',
				'--suite-surface-subtle': '#21262d',
				'--suite-fg-primary': '#e6edf3',
				'--suite-fg-muted': '#8b949e',
				'--suite-accent': '#38bdf8',
				'--suite-border-subtle': 'rgba(240, 246, 252, 0.1)',
				'--suite-border-strong': 'rgba(240, 246, 252, 0.2)',
				'color-scheme': 'dark',
			},
		},
		(storage) => {
			const host: any = {
				biometricSession: null,
				wiki: {
					getTiddlerText: (title: string, def = '') => (title === '$:/palette' ? '$:/palettes/Vanilla' : def),
					getTiddler: () => ({ fields: { 'color-scheme': 'light' } }),
					getTiddlerData: () => ({
						'page-background': '#f4f4f4',
						'tiddler-background': '#ffffff',
						foreground: '#333333',
					}),
				},
			};

			reflectSplashCache(host);
			const cached = JSON.parse(storage.get('tiddlypwa-splash:/wiki/') ?? '{}');
			assertEquals(cached.bg, '#0f1117');
			assertEquals(cached.surface, '#161b22');
			assertEquals(cached.cardBg, '#1c2128');
			assertEquals(cached.subtleBg, '#21262d');
			assertEquals(cached.fg, '#e6edf3');
			assertEquals(cached.muted, '#8b949e');
			assertEquals(cached.accent, '#38bdf8');
			assertEquals(cached.border, 'rgba(240, 246, 252, 0.1)');
			assertEquals(cached.borderStrong, 'rgba(240, 246, 252, 0.2)');
			assertEquals(cached.colorScheme, 'dark');
		},
	);
});

Deno.test('BootstrapModal.applySplashPersonalization: sets derived card/subtle/muted/border tokens so light :root tokens cannot bleed through', () => {
	const styleProps = new Map<string, string>();
	const makeEl = (tag: string, opts: any = {}) => ({
		tagName: tag.toUpperCase(),
		className: opts.class || '',
		attributes: { ...(opts.attributes || {}) },
		children: [] as any[],
		style: {
			setProperty: (k: string, v: string) => styleProps.set(k, v),
		},
		appendChild(child: any) {
			this.children.push(child);
			return child;
		},
		setAttribute(k: string, v: string) {
			this.attributes[k] = v;
		},
		querySelector: () => null,
	});

	const doc: any = {
		body: makeEl('body'),
		head: makeEl('head'),
		getElementById: () => null,
		querySelector: () => ({}), // pretend rendered so constructor does not try to insert splash
	};
	const cached = {
		bg: '#0f1117',
		surface: '#161b22',
		cardBg: '#1c2128',
		subtleBg: '#21262d',
		fg: '#e6edf3',
		muted: '#8b949e',
		accent: '#38bdf8',
		border: 'rgba(240, 246, 252, 0.1)',
		borderStrong: 'rgba(240, 246, 252, 0.2)',
		colorScheme: 'dark',
	};
	const storage = new Map<string, string>([['tiddlypwa-splash:/wiki/', JSON.stringify(cached)]]);
	const $tw: any = {
		browser: true,
		utils: {
			domMaker: (tag: string, opts: any) => makeEl(tag, opts),
			addClass() {},
			removeClass() {},
		},
		wiki: { renderTiddler: () => '' },
	};
	const bootMod: any = { exports: {} };
	new Function('$tw', 'module', 'document', 'location', 'localStorage', bootstrapSource)(
		$tw,
		bootMod,
		doc,
		{ pathname: '/wiki/', origin: 'https://wiki.example.com' },
		{ getItem: (k: string) => storage.get(k) ?? null },
	);

	const modal = new bootMod.exports.BootstrapModal();
	const target = makeEl('div');
	modal.applySplashPersonalization(target);

	assertEquals(styleProps.get('--tpwa-bg'), '#0f1117');
	assertEquals(styleProps.get('--tpwa-surface'), '#161b22');
	assertEquals(styleProps.get('--tpwa-card-bg'), '#1c2128');
	assertEquals(styleProps.get('--tpwa-subtle-bg'), '#21262d');
	assertEquals(styleProps.get('--tpwa-fg'), '#e6edf3');
	assertEquals(styleProps.get('--tpwa-muted'), '#8b949e');
	assertEquals(styleProps.get('--tpwa-accent'), '#38bdf8');
	assertEquals(styleProps.get('--tpwa-border'), 'rgba(240, 246, 252, 0.1)');
	assertEquals(styleProps.get('--tpwa-border-strong'), 'rgba(240, 246, 252, 0.2)');
	assertEquals(styleProps.get('color-scheme'), 'dark');
});

Deno.test('splash.tid inline script applies derived card/subtle/muted/border tokens', () => {
	assert(splashSource.includes('--tpwa-card-bg'), 'splash.tid should apply --tpwa-card-bg');
	assert(splashSource.includes('data.cardBg'), 'splash.tid inline script should apply cached cardBg');
	assert(splashSource.includes('data.subtleBg'), 'splash.tid inline script should apply cached subtleBg');
	assert(splashSource.includes('"--tpwa-muted"'), 'splash.tid inline script should apply --tpwa-muted');
});
