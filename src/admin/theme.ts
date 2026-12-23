import type { ThemePreference } from './types.ts';

const STORAGE_KEY = 'tiddlypwa-admin-theme';

function readStoredPreference(): ThemePreference {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (raw === 'light' || raw === 'dark') return raw;
	} catch (_e) {
		// ignore storage restrictions
	}
	return 'system';
}

function getSystemScheme(): 'light' | 'dark' {
	return globalThis.matchMedia && globalThis.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function getEffectiveScheme(pref: ThemePreference): 'light' | 'dark' {
	return pref === 'system' ? getSystemScheme() : pref;
}

function applyMetaColorScheme(pref: ThemePreference): void {
	const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
	if (!meta) return;
	meta.setAttribute('content', pref === 'system' ? 'light dark' : pref);
}

function persistPreference(pref: ThemePreference): void {
	try {
		if (pref === 'system') {
			localStorage.removeItem(STORAGE_KEY);
		} else {
			localStorage.setItem(STORAGE_KEY, pref);
		}
	} catch (_e) {
		// Still apply to page even if localStorage is blocked
	}
}

export function initThemeControls(): void {
	const updateControls = () => {
		const pref = readStoredPreference();
		const sys = getSystemScheme();
		const effective = getEffectiveScheme(pref);
		applyMetaColorScheme(pref);

		const nextLabel = effective === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
		for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-theme-toggle]')) {
			btn.setAttribute('aria-label', nextLabel);
			btn.title = nextLabel;
		}

		for (const btn of document.querySelectorAll<HTMLButtonElement>('#theme-segmented [data-theme-value]')) {
			const val = btn.dataset.themeValue as ThemePreference;
			btn.setAttribute('aria-pressed', String(val === pref));
			if (val === 'system') {
				btn.textContent = `System (${sys})`;
			}
		}
	};

	// Two-state quick toggle in top bar/login card: flips opposite of current rendered scheme;
	// reverts to system (removes stored override) when target matches current system preference.
	for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-theme-toggle]')) {
		btn.addEventListener('click', () => {
			const pref = readStoredPreference();
			const sys = getSystemScheme();
			const effective = getEffectiveScheme(pref);
			const target: 'light' | 'dark' = effective === 'dark' ? 'light' : 'dark';
			const nextPref: ThemePreference = target === sys ? 'system' : target;
			persistPreference(nextPref);
			updateControls();
		});
	}

	// Three-state selector in Security / Preferences panel
	for (const btn of document.querySelectorAll<HTMLButtonElement>('#theme-segmented [data-theme-value]')) {
		btn.addEventListener('click', () => {
			const val = btn.dataset.themeValue as ThemePreference;
			if (val === 'system' || val === 'light' || val === 'dark') {
				persistPreference(val);
				updateControls();
			}
		});
	}

	// Sync across tabs
	globalThis.addEventListener('storage', (evt) => {
		if (evt.key === STORAGE_KEY || evt.key === null) {
			updateControls();
		}
	});

	// Update labels when OS color scheme changes (never erase stored preference)
	const mq = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
	mq?.addEventListener?.('change', () => updateControls());

	updateControls();
}
