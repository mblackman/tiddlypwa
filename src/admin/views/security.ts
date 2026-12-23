import type { AdminApiClient } from '../api.ts';
import type { AdminPasskeyListResponse } from '../types.ts';
import { confirmAction, showToast } from '../ui.ts';
import { copyText, createTimeEl, el, endpointUrl, formatDuration } from '../utils.ts';
import { isWebAuthnBlocked, registerAdminPasskey, syncAcceptedCredentials } from '../webauthn.ts';

export class SecurityView {
	#api: AdminApiClient;
	#onSessionRevokedAll: () => void;

	constructor(api: AdminApiClient, onSessionRevokedAll: () => void) {
		this.#api = api;
		this.#onSessionRevokedAll = onSessionRevokedAll;
		this.#wireEvents();
	}

	#wireEvents(): void {
		const copyBtn = document.getElementById('copy-endpoint-btn');
		copyBtn?.addEventListener('click', async () => {
			const url = endpointUrl(location.origin, this.#api.basePath);
			const ok = await copyText(url);
			showToast(ok ? 'Sync endpoint copied.' : 'Failed to copy endpoint.', ok ? 'ok' : 'error');
		});

		const pkForm = document.getElementById('passkeyform') as HTMLFormElement | null;
		pkForm?.addEventListener('submit', async (e) => {
			e.preventDefault();
			const input = document.getElementById('passkeylabel') as HTMLInputElement | null;
			const btn = document.getElementById('registerpasskey') as HTMLButtonElement | null;
			const label = input?.value.trim() || '';
			if (btn) btn.disabled = true;
			try {
				const ok = await registerAdminPasskey(this.#api, label, (msg, kind) => {
					showToast(msg, kind === 'ok' ? 'ok' : 'error');
				});
				if (ok) {
					if (input) input.value = '';
					await this.refresh();
					showToast('Passkey registered.', 'ok');
				}
			} finally {
				if (btn) btn.disabled = false;
			}
		});

		const revokeAllBtn = document.getElementById('revoke-all-sessions') as HTMLButtonElement | null;
		revokeAllBtn?.addEventListener('click', async () => {
			const isBearer = Boolean(this.#api.auth.bearerToken);
			const { confirmed } = await confirmAction({
				title: 'Revoke All Passkey Sessions',
				message: isBearer
					? 'This will revoke every active passkey session across all browsers, including this one. You will need to sign in again.'
					: 'This will immediately revoke all active passkey sessions across all browsers.',
				confirmLabel: 'Revoke Sessions',
				destructive: true,
			});
			if (!confirmed) return;
			revokeAllBtn.disabled = true;
			try {
				const res = await this.#api.rpc<{ ok: boolean; revokedCount: number }>('admin_logout_all', {
					keepCurrent: false,
				});
				if (!res) return;
				if (isBearer) {
					this.#onSessionRevokedAll();
				} else {
					showToast(`Revoked ${res.revokedCount} passkey session(s).`, 'ok');
					await this.refresh();
				}
			} finally {
				revokeAllBtn.disabled = false;
			}
		});
	}

	updateAvailabilityNotice(): void {
		const ipNote = document.getElementById('passkeyipnote');
		const pkForm = document.getElementById('passkeyform');
		const guard = isWebAuthnBlocked();
		if (ipNote) {
			ipNote.textContent = guard.reason;
			ipNote.hidden = !guard.blocked;
		}
		if (pkForm) {
			pkForm.hidden = guard.blocked;
		}
	}

	async refresh(): Promise<void> {
		this.updateAvailabilityNotice();
		const epEl = document.getElementById('endpoint');
		if (epEl) {
			epEl.textContent = endpointUrl(location.origin, this.#api.basePath);
		}

		const data = await this.#api.rpc<AdminPasskeyListResponse>('admin_passkey_list');
		if (!data) return;

		const detailEl = document.getElementById('session-detail-text');
		if (detailEl) {
			const parts: string[] = [];
			if (this.#api.auth.bearerToken) {
				const remaining = data.currentSessionExpiresAt ? Math.max(0, data.currentSessionExpiresAt - Date.now()) : null;
				parts.push(
					`Current session: Passkey (${this.#api.auth.passkeyLabel || 'Admin Passkey'})${
						remaining !== null ? ` - idle expires in ${formatDuration(remaining)}` : ''
					}.`,
				);
			} else {
				parts.push('Current session: Admin Token (stateless).');
			}
			parts.push(`Active passkey sessions on server: ${data.activeSessionCount}.`);
			detailEl.textContent = parts.join(' ');
		}

		const tbody = document.getElementById('passkeyrows');
		if (!tbody) return;
		tbody.replaceChildren();

		if (data.passkeys.length === 0) {
			const emptyRow = el('tr', {}, [
				el('td', { colspan: '6', className: 'muted' }, ['No admin passkeys registered yet.']),
			]);
			tbody.append(emptyRow);
		} else {
			for (const pk of data.passkeys) {
				const label = pk.label || 'Admin Passkey';
				const transportsEl = pk.transports.length > 0
					? el(
						'div',
						{ className: 'badge-row' },
						pk.transports.map((t) => el('span', { className: 'badge badge-neutral' }, [t])),
					)
					: el('span', { className: 'muted' }, ['-']);

				const renameBtn = el('button', {
					type: 'button',
					className: 'btn btn-ghost btn-sm',
					'aria-label': `Rename passkey ${label}`,
				}, ['Rename']);

				const delBtn = el('button', {
					type: 'button',
					className: 'btn btn-danger-ghost btn-sm',
					'aria-label': `Remove passkey ${label}`,
				}, ['Remove']);

				const labelCell = el('td', { className: 'passkey-label-cell' }, [
					el('span', { className: 'passkey-label-text' }, [label]),
				]);

				renameBtn.addEventListener('click', () => {
					const input = el('input', {
						type: 'text',
						className: 'inline-edit-input',
						value: label,
						maxlength: '80',
						'aria-label': 'Passkey label',
					});
					const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary btn-sm' }, ['Save']);
					const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, ['Cancel']);
					const form = el('form', { className: 'inline-edit-form' }, [input, saveBtn, cancelBtn]);
					cancelBtn.addEventListener('click', () => {
						labelCell.replaceChildren(el('span', { className: 'passkey-label-text' }, [label]));
					});
					form.addEventListener('submit', async (evt) => {
						evt.preventDefault();
						const next = input.value.trim();
						if (!next) return;
						saveBtn.disabled = true;
						const res = await this.#api.rpc<{ ok: boolean }>('admin_passkey_rename', {
							credId: pk.credId,
							label: next,
						});
						if (res) {
							showToast('Passkey renamed.', 'ok');
							await this.refresh();
						} else {
							saveBtn.disabled = false;
						}
					});
					labelCell.replaceChildren(form);
					input.focus();
					input.select();
				});

				delBtn.addEventListener('click', async () => {
					const { confirmed } = await confirmAction({
						title: 'Remove Admin Passkey',
						message:
							`Remove passkey "${label}"? Any active admin sessions using this passkey will be revoked immediately.`,
						confirmLabel: 'Remove Passkey',
						destructive: true,
					});
					if (!confirmed) return;
					delBtn.disabled = true;
					try {
						const r = await this.#api.rpc<{ ok: boolean }>('admin_passkey_delete', { credId: pk.credId });
						if (r) {
							showToast('Passkey removed.', 'ok');
							await this.refresh();
						}
					} finally {
						delBtn.disabled = false;
					}
				});

				const tr = el('tr', {}, [
					labelCell,
					el('td', {}, [transportsEl]),
					el('td', { className: 'mono' }, [String(pk.signCount)]),
					el('td', {}, [createTimeEl(pk.createdAt, false)]),
					el('td', {}, [createTimeEl(pk.lastUsedAt, true)]),
					el('td', { className: 'actions-cell' }, [el('div', { className: 'actions-wrap' }, [renameBtn, delBtn])]),
				]);
				tbody.append(tr);
			}
		}

		// Sync accepted credentials with browser password manager when supported
		await syncAcceptedCredentials(
			data.rpId,
			data.userId,
			data.passkeys.map((p) => p.credId),
		);
	}
}
