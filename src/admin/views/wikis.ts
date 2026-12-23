import type { AdminApiClient } from '../api.ts';
import { renderQrSvgElement } from '../qr.ts';
import type { AdminWikiSummary, WikiFilterMode } from '../types.ts';
import { clearModalStatuses, confirmAction, setupSortableTable, showToast } from '../ui.ts';
import { copyText, createTimeEl, el, formatBytes, formatDate, maskToken, wikiLaunchUrl } from '../utils.ts';
import { WikiInspector } from './inspector.ts';
import type { TemplateOption } from './templates.ts';

export class WikisView {
	#api: AdminApiClient;
	#wikis: AdminWikiSummary[] = [];
	#filterMode: WikiFilterMode = 'all';
	#searchQuery = '';
	#revealedTokens = new Set<string>();
	#inspector: WikiInspector;
	#reapplySort: () => void = () => {};
	#templateOptions: { defaultId: string; options: TemplateOption[] } = {
		defaultId: 'empty',
		options: [
			{
				id: 'empty',
				label: 'Default Empty (TiddlyWiki 5) - Instance Default',
				hint: 'Starts with a clean, unopinionated TiddlyWiki 5 empty wiki (vanilla/snowwhite themes + TiddlyPWA).',
				isDefault: true,
			},
		],
	};

	constructor(api: AdminApiClient) {
		this.#api = api;
		this.#inspector = new WikiInspector(api, {
			onWikiMutated: async () => {
				await this.refresh();
			},
			onShowTicket: (token, ticket, expiresAt, heading) => {
				this.showTicketModal(token, ticket, expiresAt, heading);
			},
		});
		this.#wireEvents();
	}

	setTemplateOptions(next: { defaultId: string; options: TemplateOption[] }): void {
		this.#templateOptions = next;
		this.#populateCreateTemplateSelect();
	}

	#populateCreateTemplateSelect(): void {
		const select = document.getElementById('create-template') as HTMLSelectElement | null;
		const hint = document.getElementById('create-template-hint');
		if (!select) return;
		const prevVal = select.value;
		select.replaceChildren();
		for (const opt of this.#templateOptions.options) {
			const optionEl = document.createElement('option');
			optionEl.value = opt.id;
			optionEl.textContent = opt.label;
			select.append(optionEl);
		}
		const targetVal = this.#templateOptions.options.some((o) => o.id === prevVal)
			? prevVal
			: this.#templateOptions.defaultId;
		select.value = targetVal;
		const activeOpt = this.#templateOptions.options.find((o) => o.id === select.value);
		if (hint && activeOpt) hint.textContent = activeOpt.hint;
	}

	#wireEvents(): void {
		const table = document.getElementById('wiki-table') as HTMLTableElement | null;
		const sortStatus = document.getElementById('wiki-sort-status');
		if (table) {
			this.#reapplySort = setupSortableTable(table, sortStatus);
		}

		const searchInput = document.getElementById('wiki-search') as HTMLInputElement | null;
		searchInput?.addEventListener('input', () => {
			this.#searchQuery = searchInput.value.trim().toLowerCase();
			this.#renderTable();
		});

		const filterGroup = document.getElementById('wiki-filter-pills');
		filterGroup?.addEventListener('click', (e) => {
			const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-filter]');
			if (!btn) return;
			const mode = btn.dataset.filter as WikiFilterMode;
			this.#filterMode = mode;
			for (const b of filterGroup.querySelectorAll<HTMLButtonElement>('[data-filter]')) {
				b.setAttribute('aria-pressed', String(b === btn));
			}
			this.#renderTable();
		});

		const createBtn = document.getElementById('create');
		const createDialog = document.getElementById('create-dialog') as HTMLDialogElement | null;
		const createForm = document.getElementById('createform') as HTMLFormElement | null;
		const newNoteInput = document.getElementById('newnote') as HTMLInputElement | null;
		const newDomainInput = document.getElementById('newdomain') as HTMLInputElement | null;
		const templateSelect = document.getElementById('create-template') as HTMLSelectElement | null;
		const templateHint = document.getElementById('create-template-hint');
		const openTabCheck = document.getElementById('create-open-tab') as HTMLInputElement | null;

		this.#populateCreateTemplateSelect();

		templateSelect?.addEventListener('change', () => {
			const activeOpt = this.#templateOptions.options.find((o) => o.id === templateSelect.value);
			if (templateHint && activeOpt) templateHint.textContent = activeOpt.hint;
		});

		createBtn?.addEventListener('click', () => {
			if (!createDialog) return;
			clearModalStatuses();
			if (newNoteInput) newNoteInput.value = '';
			if (newDomainInput) newDomainInput.value = '';
			this.#populateCreateTemplateSelect();
			if (templateSelect) {
				templateSelect.value = this.#templateOptions.defaultId;
				const activeOpt = this.#templateOptions.options.find((o) => o.id === templateSelect.value);
				if (templateHint && activeOpt) templateHint.textContent = activeOpt.hint;
			}
			createDialog.showModal();
			newNoteInput?.focus();
		});

		createForm?.addEventListener('submit', async (e) => {
			e.preventDefault();
			const note = newNoteInput?.value ?? '';
			const customDomain = newDomainInput?.value.trim() || '';
			const templateId = templateSelect?.value || undefined;
			const shouldOpen = openTabCheck ? openTabCheck.checked : true;
			const submitBtn = createForm.querySelector<HTMLButtonElement>('button[type="submit"]');
			if (submitBtn) submitBtn.disabled = true;
			try {
				const res = await this.#api.rpc<{ token?: string; customDomain?: string | null }>('create', {
					note,
					...(customDomain ? { customDomain } : {}),
					...(templateId ? { templateId } : {}),
				});
				if (res?.token) {
					createDialog?.close();
					showToast('New wiki created.', 'ok');
					await this.refresh();
					if (shouldOpen) {
						globalThis.open(
							wikiLaunchUrl(location.origin, this.#api.basePath, res.token, {
								customDomain: res.customDomain,
							}),
							'_blank',
							'noopener,noreferrer',
						);
					}
				}
			} finally {
				if (submitBtn) submitBtn.disabled = false;
			}
		});
	}

	resetSessionState(): void {
		this.#revealedTokens.clear();
		this.#inspector.clear();
		this.hideTicketModal();
		clearModalStatuses();
	}

	hideTicketModal(): void {
		const dlg = document.getElementById('ticketbox') as HTMLDialogElement | null;
		if (dlg?.open) dlg.close();
		const codeEl = document.getElementById('ticketboxcode');
		const urlEl = document.getElementById('ticketboxurl');
		const qrWrap = document.getElementById('ticket-qr-wrap');
		if (codeEl) codeEl.textContent = '';
		if (urlEl) urlEl.textContent = '';
		if (qrWrap) qrWrap.replaceChildren();
	}

	showTicketModal(
		token: string,
		ticket: string,
		expiresAt: number,
		heading: string,
		customDomain?: string | null,
	): void {
		const dlg = document.getElementById('ticketbox') as HTMLDialogElement | null;
		if (!dlg) return;

		const resolvedDomain = customDomain !== undefined
			? customDomain
			: (this.#wikis.find((w) => w.token === token)?.customDomain ?? null);
		const url = wikiLaunchUrl(location.origin, this.#api.basePath, token, {
			ticket,
			customDomain: resolvedDomain,
		});
		const titleEl = document.getElementById('ticketboxtitle');
		const metaEl = document.getElementById('ticketboxmeta');
		const codeEl = document.getElementById('ticketboxcode');
		const urlEl = document.getElementById('ticketboxurl');
		const openLink = document.getElementById('ticketopenlink') as HTMLAnchorElement | null;
		const copyTicketBtn = document.getElementById('ticketcopybtn') as HTMLButtonElement | null;
		const copyTicketStatus = document.getElementById('ticketcopystatus');
		const copyLinkBtn = document.getElementById('ticketlinkcopybtn') as HTMLButtonElement | null;
		const copyLinkStatus = document.getElementById('ticketlinkcopystatus');
		const qrWrap = document.getElementById('ticket-qr-wrap');

		if (titleEl) titleEl.textContent = heading || 'One-time Re-enrollment Ticket';
		if (metaEl) {
			metaEl.textContent = `Single-use link for wiki ${token.slice(0, 12)}... - expires ${
				formatDate(expiresAt)
			}. Scan the QR code or open this link in your new browser to pair and sign in.`;
		}
		if (codeEl) codeEl.textContent = ticket;
		if (urlEl) urlEl.textContent = url;
		if (openLink) openLink.href = url;
		if (copyTicketStatus) copyTicketStatus.textContent = '';
		if (copyLinkStatus) copyLinkStatus.textContent = '';

		if (qrWrap) {
			try {
				qrWrap.replaceChildren(renderQrSvgElement(url));
			} catch (_e) {
				qrWrap.replaceChildren(el('p', { className: 'muted' }, ['QR preview unavailable.']));
			}
		}

		if (copyTicketBtn) {
			copyTicketBtn.onclick = async () => {
				const ok = await copyText(ticket);
				if (copyTicketStatus) copyTicketStatus.textContent = ok ? 'Copied' : 'Copy failed';
			};
		}
		if (copyLinkBtn) {
			copyLinkBtn.onclick = async () => {
				const ok = await copyText(url);
				if (copyLinkStatus) copyLinkStatus.textContent = ok ? 'Copied' : 'Copy failed';
			};
		}

		if (!dlg.open) {
			dlg.showModal();
		}
		copyText(url).catch(() => {});
	}

	async refresh(): Promise<boolean> {
		const data = await this.#api.rpc<{ wikis: AdminWikiSummary[] }>('list');
		if (!data) return false;
		this.#wikis = Array.isArray(data.wikis) ? data.wikis : [];
		this.#renderKpis();
		this.#renderTable();
		return true;
	}

	#renderKpis(): void {
		const strip = document.getElementById('kpi-strip');
		if (!strip) return;
		const totalWikis = this.#wikis.length;
		const totalSse = this.#wikis.reduce((acc, w) => acc + (w.sseConnectionCount || 0), 0);
		const totalBytes = this.#wikis.reduce((acc, w) => acc + (w.tidsize || 0), 0);
		const totalTiddlers = this.#wikis.reduce((acc, w) => acc + (w.activeTiddlers || 0), 0);
		const alerts = this.#wikis.filter((w) => w.reauthRequired || w.watcherErrorCount > 0).length;

		const makeKpi = (label: string, value: string, sub: string, tone = 'neutral') =>
			el('div', { className: `kpi-card kpi-${tone}` }, [
				el('span', { className: 'kpi-label' }, [label]),
				el('strong', { className: 'kpi-value' }, [value]),
				el('span', { className: 'kpi-sub muted' }, [sub]),
			]);

		strip.replaceChildren(
			makeKpi('Wikis', String(totalWikis), `${totalTiddlers.toLocaleString()} active tiddlers`),
			makeKpi(
				'Live SSE',
				String(totalSse),
				`${this.#wikis.filter((w) => w.sseConnectionCount > 0).length} wiki(s) streaming`,
				totalSse > 0 ? 'ok' : 'neutral',
			),
			makeKpi('Encrypted Storage', formatBytes(totalBytes), 'Across all managed wikis'),
			makeKpi(
				'Alerts',
				String(alerts),
				alerts > 0 ? 'Re-enrollment or watcher errors' : 'All wikis healthy',
				alerts > 0 ? 'warn' : 'ok',
			),
		);
	}

	#matchesFilter(w: AdminWikiSummary): boolean {
		if (this.#filterMode === 'online' && w.sseConnectionCount <= 0) return false;
		if (this.#filterMode === 'reauth' && !w.reauthRequired) return false;
		if (this.#filterMode === 'fresh' && w.encryptionVersion !== 0) return false;
		if (this.#filterMode === 'errors' && w.watcherErrorCount <= 0) return false;
		if (this.#searchQuery) {
			const hay = `${w.note || ''} ${w.customDomain || ''} ${w.token}`.toLowerCase();
			if (!hay.includes(this.#searchQuery)) return false;
		}
		return true;
	}

	#renderTable(): void {
		const tbody = document.getElementById('wikirows');
		const emptyEl = document.getElementById('wikis-empty');
		if (!tbody) return;
		tbody.replaceChildren();

		const filtered = this.#wikis.filter((w) => this.#matchesFilter(w));
		if (emptyEl) emptyEl.hidden = filtered.length > 0;

		for (const w of filtered) {
			tbody.append(this.#buildWikiRow(w));
		}
		this.#reapplySort();
	}

	#buildWikiRow(w: AdminWikiSummary): HTMLTableRowElement {
		const tr = document.createElement('tr');
		tr.dataset.token = w.token;
		const displayName = w.note?.trim() || 'Untitled Wiki';

		// Column 1: Wiki Note (row header) + Status badges + inline edit trigger
		const badges = el('div', { className: 'badge-row' });
		if (w.customDomain) {
			badges.append(el('span', { className: 'badge badge-info mono', title: `Custom domain: ${w.customDomain}` }, [
				w.customDomain,
			]));
		}
		if (w.sseConnectionCount > 0) {
			badges.append(el('span', { className: 'badge badge-ok' }, [`Online (${w.sseConnectionCount})`]));
		}
		if (w.reauthRequired) {
			badges.append(el('span', { className: 'badge badge-warn reauth-badge' }, ['Re-enrollment required']));
		}
		if (w.watcherErrorCount > 0) {
			badges.append(el('span', { className: 'badge badge-danger' }, [`${w.watcherErrorCount} watcher err`]));
		}
		if (w.encryptionVersion === 2) {
			badges.append(el('span', { className: 'badge badge-info' }, ['v2']));
		} else if (w.encryptionVersion === 1) {
			badges.append(el('span', { className: 'badge badge-neutral' }, ['v1']));
		} else {
			badges.append(el('span', { className: 'badge badge-neutral' }, ['Fresh']));
		}
		if (w.pendingSeed) {
			badges.append(
				el('span', { className: 'badge badge-info' }, [`Seed: ${w.pendingSeed.templateName || 'Template'}`]),
			);
		}

		const noteBtn = el('button', {
			type: 'button',
			className: 'wiki-title-btn',
			'aria-label': `Inspect wiki ${displayName}`,
		}, [displayName]);
		noteBtn.addEventListener('click', () => {
			void this.#inspector.open(w.token);
		});

		const editNoteBtn = el('button', {
			type: 'button',
			className: 'btn btn-ghost btn-xs',
			'aria-label': `Edit note for ${displayName}`,
		}, ['Edit']);

		const titleLine = el('div', { className: 'wiki-title-line' }, [noteBtn, editNoteBtn]);
		const noteTh = el('th', { scope: 'row', 'data-value': displayName.toLowerCase(), className: 'wiki-name-cell' }, [
			titleLine,
			badges,
		]);

		editNoteBtn.addEventListener('click', () => {
			const input = el('input', {
				type: 'text',
				className: 'inline-edit-input',
				value: w.note ?? '',
				maxlength: '1024',
				'aria-label': 'Wiki note',
			});
			const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary btn-xs' }, ['Save']);
			const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, ['Cancel']);
			const form = el('form', { className: 'inline-edit-form' }, [input, saveBtn, cancelBtn]);
			cancelBtn.addEventListener('click', () => {
				titleLine.replaceChildren(noteBtn, editNoteBtn);
			});
			form.addEventListener('submit', async (evt) => {
				evt.preventDefault();
				saveBtn.disabled = true;
				const res = await this.#api.rpc<{ ok: boolean }>('admin_update_note', {
					token: w.token,
					note: input.value,
				});
				if (res) {
					showToast('Wiki note saved.', 'ok');
					await this.refresh();
				} else {
					saveBtn.disabled = false;
				}
			});
			titleLine.replaceChildren(form);
			input.focus();
			input.select();
		});
		tr.append(noteTh);

		// Column 2: Token (masked by default + reveal + copy)
		const isRevealed = this.#revealedTokens.has(w.token);
		const tokenCode = el('code', { className: 'mono token-text', 'data-full-token': w.token }, [
			isRevealed ? w.token : maskToken(w.token),
		]);
		const copyBtn = el('button', {
			type: 'button',
			className: 'btn btn-ghost btn-xs',
			'aria-label': `Copy token for ${displayName}`,
		}, ['Copy']);
		copyBtn.addEventListener('click', async () => {
			const ok = await copyText(w.token);
			showToast(ok ? 'Token copied to clipboard.' : 'Copy failed.', ok ? 'ok' : 'error');
		});
		const revealBtn = el('button', {
			type: 'button',
			className: 'btn btn-ghost btn-xs',
			'aria-label': isRevealed ? `Hide token for ${displayName}` : `Reveal token for ${displayName}`,
		}, [isRevealed ? 'Hide' : 'Show']);
		revealBtn.addEventListener('click', () => {
			if (this.#revealedTokens.has(w.token)) {
				this.#revealedTokens.delete(w.token);
				tokenCode.textContent = maskToken(w.token);
				revealBtn.textContent = 'Show';
				revealBtn.setAttribute('aria-label', `Reveal token for ${displayName}`);
			} else {
				this.#revealedTokens.add(w.token);
				tokenCode.textContent = w.token;
				revealBtn.textContent = 'Hide';
				revealBtn.setAttribute('aria-label', `Hide token for ${displayName}`);
			}
		});
		tr.append(
			el('td', { className: 'token-cell' }, [
				el('div', { className: 'token-wrap' }, [tokenCode, copyBtn, revealBtn]),
			]),
		);

		// Column 3: Devices
		const devCount = Number(w.activeDeviceCount) || 0;
		const devSubParts: string[] = [];
		if (w.onlineDeviceCount > 0) devSubParts.push(`${w.onlineDeviceCount} online`);
		if (w.activeShareCount > 0) devSubParts.push(`${w.activeShareCount} share${w.activeShareCount === 1 ? '' : 's'}`);
		if (w.watcherCount > 0) devSubParts.push(`${w.watcherCount} watcher${w.watcherCount === 1 ? '' : 's'}`);
		tr.append(
			el('td', { 'data-value': String(devCount) }, [
				el('div', { className: 'cell-primary' }, [devCount === 1 ? '1 paired' : `${devCount} paired`]),
				...(devSubParts.length > 0 ? [el('div', { className: 'cell-sub muted' }, [devSubParts.join(' - ')])] : []),
			]),
		);

		// Column 4: Content
		const contentSub: string[] = [`${w.activeTiddlers.toLocaleString()} tiddlers`];
		if (w.separateBodyBlobs > 0) contentSub.push(`${w.separateBodyBlobs} blobs`);
		if (w.tombstones > 0) contentSub.push(`${w.tombstones} trash`);
		tr.append(
			el('td', { 'data-value': String(w.tidsize || 0) }, [
				el('div', { className: 'cell-primary' }, [w.tidsize > 0 ? formatBytes(w.tidsize) : '0 B']),
				el('div', { className: 'cell-sub muted' }, [contentSub.join(' - ')]),
			]),
		);

		// Column 5: Last Activity
		tr.append(
			el('td', { 'data-value': String(w.lastMtime || 0) }, [
				createTimeEl(w.lastMtime, true),
			]),
		);

		// Column 6: Actions (primary buttons + viewport-aware popover overflow panel)
		const actionsWrap = el('div', { className: 'actions-wrap' });
		const actionsTd = el('td', { className: 'actions-cell' }, [actionsWrap]);
		const openBtn = el('button', {
			type: 'button',
			className: 'btn btn-secondary btn-xs',
		}, ['Open App']);
		openBtn.addEventListener('click', () => {
			globalThis.open(
				wikiLaunchUrl(location.origin, this.#api.basePath, w.token, { customDomain: w.customDomain }),
				'_blank',
				'noopener,noreferrer',
			);
		});

		const pairBtn = el('button', {
			type: 'button',
			className: 'btn btn-secondary btn-xs',
		}, ['Pair']);
		pairBtn.addEventListener('click', async () => {
			const res = await this.#api.rpc<{ ticket?: string; expiresAt?: number }>('admin_pairing_ticket', {
				token: w.token,
			});
			if (res?.ticket && res.expiresAt) {
				this.showTicketModal(w.token, res.ticket, res.expiresAt, 'One-time Pairing Link');
			}
		});

		actionsWrap.append(openBtn, pairBtn);

		if (w.reauthRequired) {
			const mintBtn = el('button', {
				type: 'button',
				className: 'btn btn-warn btn-xs',
			}, ['Mint Re-enrollment Ticket']);
			mintBtn.addEventListener('click', async () => {
				const res = await this.#api.rpc<{ ticket?: string; expiresAt?: number }>('admin_pairing_ticket', {
					token: w.token,
				});
				if (res?.ticket && res.expiresAt) {
					this.showTicketModal(w.token, res.ticket, res.expiresAt, 'New re-enrollment ticket minted');
				}
			});
			actionsWrap.append(mintBtn);
		}

		// Overflow popover panel (plain button group, NOT ARIA menu)
		const menuId = `wiki-actions-${w.token.slice(0, 12)}`;
		const moreBtn = el('button', {
			type: 'button',
			className: 'btn btn-ghost btn-xs',
			popovertarget: menuId,
			'aria-label': `More actions for ${displayName}`,
		}, ['More']);

		const popPanel = el('div', {
			id: menuId,
			popover: 'auto',
			className: 'action-popover',
		});

		const closePopover = () => {
			try {
				if (typeof popPanel.hidePopover === 'function' && popPanel.matches(':popover-open')) {
					popPanel.hidePopover();
				}
			} catch (_e) {
				// ignore
			}
		};

		const addPopBtn = (label: string, onClick: () => void, cls = 'popover-item') => {
			const b = el('button', { type: 'button', className: cls }, [label]);
			b.addEventListener('click', () => {
				closePopover();
				onClick();
			});
			popPanel.append(b);
		};

		addPopBtn('Inspect Wiki', () => {
			void this.#inspector.open(w.token);
		});
		addPopBtn('Copy Launch URL', async () => {
			const ok = await copyText(
				wikiLaunchUrl(location.origin, this.#api.basePath, w.token, { customDomain: w.customDomain }),
			);
			showToast(ok ? 'Launch URL copied.' : 'Copy failed.', ok ? 'ok' : 'error');
		});
		addPopBtn('Open Safe Mode', () => {
			globalThis.open(
				wikiLaunchUrl(location.origin, this.#api.basePath, w.token, {
					safe: true,
					customDomain: w.customDomain,
				}),
				'_blank',
				'noopener,noreferrer',
			);
		});
		addPopBtn('Clear Auth', async () => {
			const { confirmed } = await confirmAction({
				title: 'Clear Wiki Authentication',
				message: `Clear authentication checks and disconnect all devices for "${displayName}"?`,
				confirmLabel: 'Clear Auth',
				destructive: true,
			});
			if (!confirmed) return;
			const res = await this.#api.rpc<{ ticket?: string; expiresAt?: number }>('reauth', { token: w.token });
			if (!res) return;
			await this.refresh();
			if (res.ticket && res.expiresAt) {
				this.showTicketModal(w.token, res.ticket, res.expiresAt, 'Auth cleared - one-time re-enrollment ticket');
			}
		}, 'popover-item popover-item-warn');
		addPopBtn('Delete Wiki', async () => {
			const { confirmed } = await confirmAction({
				title: 'Delete Wiki',
				message: `Permanently delete "${displayName}" (${maskToken(w.token)}) and all encrypted server data?`,
				confirmLabel: 'Delete Wiki',
				destructive: true,
			});
			if (!confirmed) return;
			const res = await this.#api.rpc('delete', { token: w.token });
			if (res) {
				showToast('Wiki deleted.', 'ok');
				await this.refresh();
			}
		}, 'popover-item popover-item-danger');

		actionsWrap.append(moreBtn, popPanel);
		tr.append(actionsTd);
		return tr;
	}
}
