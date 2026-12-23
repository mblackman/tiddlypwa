import { AdminApiClient } from './api.ts';
import { initThemeControls } from './theme.ts';
import type { AdminNavView } from './types.ts';
import { showToast, wireDialogHelpers } from './ui.ts';
import { SecurityView } from './views/security.ts';
import { ServerView } from './views/server.ts';
import { TemplatesView } from './views/templates.ts';
import { WikisView } from './views/wikis.ts';
import { authenticateWithPasskey, isWebAuthnBlocked } from './webauthn.ts';

function setLoginStatus(msg: string, kind: 'ok' | 'error' = 'error'): void {
	const el = document.getElementById('statusmsg');
	if (!el) return;
	el.textContent = msg || '';
	el.className = msg ? `status-banner status-${kind}` : 'status-banner';
}

function bootAdminApp(): void {
	const basePath = document.body.dataset.basepath || '';
	const api = new AdminApiClient(basePath);

	initThemeControls();
	wireDialogHelpers();

	let currentView: AdminNavView = 'wikis';

	const wikisView = new WikisView(api);
	const templatesView = new TemplatesView(api, () => {
		wikisView.setTemplateOptions(templatesView.getOptions());
	});
	const serverView = new ServerView(api);
	const securityView = new SecurityView(api, () => {
		showLoggedOut('All passkey sessions revoked. Sign in again.', 'ok');
	});

	const loginShell = document.getElementById('login-shell');
	const appShell = document.getElementById('loggedin');
	const loginForm = document.getElementById('login') as HTMLFormElement | null;
	const atokenInput = document.getElementById('atoken') as HTMLInputElement | null;
	const sessionBadge = document.getElementById('sessionbadge');
	const pkLoginBox = document.getElementById('passkeylogin');
	const pkLoginBtn = document.getElementById('passkeyloginbtn') as HTMLButtonElement | null;

	const checkPasskeyAvailability = async () => {
		securityView.updateAvailabilityNotice();
		const guard = isWebAuthnBlocked();
		if (guard.blocked) {
			if (pkLoginBox) pkLoginBox.hidden = true;
			return;
		}
		try {
			const resp = await api.publicReq({ op: 'admin_passkey_status' });
			if (resp.ok) {
				const { passkeyCount } = (await resp.json()) as { passkeyCount: number };
				if (pkLoginBox) pkLoginBox.hidden = !(passkeyCount > 0);
			}
		} catch (_e) {
			if (pkLoginBox) pkLoginBox.hidden = true;
		}
	};

	const setActiveView = (view: AdminNavView, skipRefresh = false) => {
		currentView = view;
		const sections: Record<AdminNavView, string> = {
			wikis: 'view-wikis',
			templates: 'view-templates',
			security: 'view-security',
			server: 'view-server',
		};
		for (const [key, id] of Object.entries(sections) as Array<[AdminNavView, string]>) {
			const sec = document.getElementById(id);
			if (sec) sec.hidden = key !== view;
		}
		for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-nav]')) {
			if (btn.dataset.nav === view) {
				btn.setAttribute('aria-current', 'page');
			} else {
				btn.removeAttribute('aria-current');
			}
		}
		const titles: Record<AdminNavView, string> = {
			wikis: 'Wikis | TiddlyPWA Admin',
			templates: 'Wiki Templates | TiddlyPWA Admin',
			security: 'Security & Passkeys | TiddlyPWA Admin',
			server: 'Server & Maintenance | TiddlyPWA Admin',
		};
		document.title = titles[view];

		if (!skipRefresh) {
			if (view === 'wikis') void wikisView.refresh();
			else if (view === 'templates') void templatesView.refresh();
			else if (view === 'security') void securityView.refresh();
			else if (view === 'server') void serverView.refresh();
		}
	};

	const showLoggedOut = (msg?: string, kind: 'ok' | 'error' = 'error') => {
		api.clearAuth();
		for (const dlg of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) {
			dlg.returnValue = '';
			dlg.close();
		}
		wikisView.resetSessionState();
		if (atokenInput) atokenInput.value = '';
		if (appShell) appShell.hidden = true;
		if (loginShell) loginShell.hidden = false;
		if (loginForm) {
			const fs = loginForm.querySelector('fieldset');
			if (fs) fs.disabled = false;
		}
		document.title = 'TiddlyPWA Admin Console';
		setLoginStatus(msg || '', kind);
		checkPasskeyAvailability().finally(() => {
			if (pkLoginBox && !pkLoginBox.hidden && pkLoginBtn) {
				pkLoginBtn.focus();
			} else {
				atokenInput?.focus();
			}
		});
	};

	const showLoggedIn = (badgeText: string) => {
		if (sessionBadge) sessionBadge.textContent = badgeText;
		if (loginShell) loginShell.hidden = true;
		if (appShell) appShell.hidden = false;
		setLoginStatus('');
		setActiveView('wikis', true);
		void templatesView.refresh();
	};

	api.onSessionExpired = (msg) => {
		showLoggedOut(msg, 'error');
	};
	api.onError = (msg) => {
		if (appShell && !appShell.hidden) {
			showToast(msg, 'error');
		} else {
			setLoginStatus(msg, 'error');
		}
	};

	// Primary navigation
	for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-nav]')) {
		btn.addEventListener('click', () => {
			const target = btn.dataset.nav as AdminNavView | undefined;
			if (target) setActiveView(target);
		});
	}

	// Admin token sign-in
	loginForm?.addEventListener('submit', async (e) => {
		e.preventDefault();
		const token = atokenInput?.value ?? '';
		const fs = loginForm.querySelector('fieldset');
		if (fs) fs.disabled = true;
		setLoginStatus('');
		api.setAdminToken(token);
		try {
			const ok = await wikisView.refresh();
			if (ok) {
				showLoggedIn('Signed in via Admin Token');
			} else if (fs) {
				fs.disabled = false;
			}
		} catch (_e) {
			setLoginStatus('Unexpected error contacting server.', 'error');
			if (fs) fs.disabled = false;
		}
	});

	// Passkey sign-in
	pkLoginBtn?.addEventListener('click', async () => {
		setLoginStatus('');
		pkLoginBtn.disabled = true;
		try {
			const res = await authenticateWithPasskey(api, (msg, kind) => setLoginStatus(msg, kind));
			if (!res) return;
			api.setBearerSession(res.bearerToken, res.label, res.expiresAt);
			const ok = await wikisView.refresh();
			if (ok) {
				showLoggedIn(`Signed in via Passkey (${res.label || 'Admin Passkey'}) - 30m idle session`);
			}
		} finally {
			pkLoginBtn.disabled = false;
		}
	});

	// Sign out
	document.getElementById('logout')?.addEventListener('click', async () => {
		if (api.auth.bearerToken) {
			await api.rpc('admin_logout').catch(() => {});
		}
		showLoggedOut('Signed out.', 'ok');
	});

	// Global refresh
	const refreshBtn = document.getElementById('refresh') as HTMLButtonElement | null;
	refreshBtn?.addEventListener('click', async () => {
		refreshBtn.disabled = true;
		try {
			if (currentView === 'wikis') await Promise.all([wikisView.refresh(), templatesView.refresh()]);
			else if (currentView === 'templates') await templatesView.refresh();
			else if (currentView === 'security') await securityView.refresh();
			else if (currentView === 'server') await serverView.refresh();
		} finally {
			refreshBtn.disabled = false;
		}
	});

	void checkPasskeyAvailability();
}

globalThis.addEventListener('DOMContentLoaded', bootAdminApp);
