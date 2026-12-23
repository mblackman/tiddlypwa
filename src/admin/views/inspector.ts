import type { AdminApiClient } from '../api.ts';
import type { AdminWikiDetail } from '../types.ts';
import { clearModalStatuses, confirmAction, setupTabs, showToast } from '../ui.ts';
import {
	buildProxySnippets,
	copyText,
	createTimeEl,
	el,
	endpointUrl,
	formatBytes,
	formatDate,
	maskToken,
	wikiLaunchUrl,
} from '../utils.ts';

export interface InspectorCallbacks {
	onWikiMutated: () => Promise<void>;
	onShowTicket: (token: string, ticket: string, expiresAt: number, heading: string) => void;
}

function kvList(rows: Array<[string, string | Node]>): HTMLElement {
	const dl = el('dl', { className: 'kv-list' });
	for (const [k, v] of rows) {
		dl.append(
			el('dt', {}, [k]),
			el('dd', {}, [typeof v === 'string' ? v : v]),
		);
	}
	return dl;
}

export class WikiInspector {
	#api: AdminApiClient;
	#callbacks: InspectorCallbacks;
	#dialog: HTMLDialogElement | null;
	#tabs: { selectTabById: (id: string) => void } | null = null;
	#currentToken: string | null = null;
	#tokenRevealed = false;

	constructor(api: AdminApiClient, callbacks: InspectorCallbacks) {
		this.#api = api;
		this.#callbacks = callbacks;
		this.#dialog = document.getElementById('inspector-dialog') as HTMLDialogElement | null;
		const tabsEl = document.getElementById('inspector-tabs');
		if (tabsEl) {
			this.#tabs = setupTabs(tabsEl);
		}
		this.#dialog?.addEventListener('close', () => {
			this.clear();
		});
	}

	clear(): void {
		this.#currentToken = null;
		this.#tokenRevealed = false;
		clearModalStatuses();
		for (
			const id of [
				'inspector-badges',
				'inspector-quickbar',
				'panel-overview',
				'panel-devices',
				'panel-shares',
				'panel-watchers',
				'panel-danger',
			]
		) {
			document.getElementById(id)?.replaceChildren();
		}
	}

	async open(token: string, initialTabId = 'tab-overview'): Promise<void> {
		if (!this.#dialog) return;
		this.clear();
		this.#currentToken = token;
		const titleEl = document.getElementById('inspector-title');
		if (titleEl) titleEl.textContent = 'Loading wiki...';
		const overview = document.getElementById('panel-overview');
		if (overview) {
			overview.replaceChildren(
				el('div', { className: 'panel-inner' }, [el('p', { className: 'muted' }, ['Loading wiki details...'])]),
			);
		}
		this.#tabs?.selectTabById(initialTabId);
		if (!this.#dialog.open) {
			this.#dialog.showModal();
		}
		await this.reload();
	}

	close(): void {
		if (this.#dialog?.open) {
			this.#dialog.close();
		}
	}

	async reload(): Promise<void> {
		const targetToken = this.#currentToken;
		if (!targetToken) return;
		const detail = await this.#api.rpc<AdminWikiDetail>('admin_wiki_detail', { token: targetToken });
		if (!detail) return;
		if (this.#currentToken !== targetToken || !this.#dialog?.open) return;
		this.#render(detail);
	}

	#render(detail: AdminWikiDetail): void {
		const { summary } = detail;
		const titleEl = document.getElementById('inspector-title');
		if (titleEl) {
			titleEl.textContent = summary.note?.trim() || 'Untitled Wiki';
		}

		const badgesEl = document.getElementById('inspector-badges');
		if (badgesEl) {
			badgesEl.replaceChildren();
			if (summary.customDomain) {
				badgesEl.append(el('span', { className: 'badge badge-info mono' }, [summary.customDomain]));
			}
			if (summary.sseConnectionCount > 0) {
				badgesEl.append(
					el('span', { className: 'badge badge-ok' }, [
						`${summary.sseConnectionCount} live SSE`,
					]),
				);
			}
			if (summary.reauthRequired) {
				badgesEl.append(el('span', { className: 'badge badge-warn' }, ['Re-enrollment required']));
			}
			if (summary.encryptionVersion === 2) {
				badgesEl.append(el('span', { className: 'badge badge-info' }, ['v2 DEK/KEK']));
			} else if (summary.encryptionVersion === 1) {
				badgesEl.append(el('span', { className: 'badge badge-neutral' }, ['v1 Legacy']));
			} else {
				badgesEl.append(el('span', { className: 'badge badge-neutral' }, ['Fresh']));
			}
			if (summary.watcherErrorCount > 0) {
				badgesEl.append(
					el('span', { className: 'badge badge-danger' }, [`${summary.watcherErrorCount} watcher error(s)`]),
				);
			}
		}

		const quickbar = document.getElementById('inspector-quickbar');
		if (quickbar) {
			const launchUrl = wikiLaunchUrl(location.origin, this.#api.basePath, summary.token, {
				customDomain: summary.customDomain,
			});
			const safeUrl = wikiLaunchUrl(location.origin, this.#api.basePath, summary.token, {
				safe: true,
				customDomain: summary.customDomain,
			});

			const openBtn = el('a', {
				href: launchUrl,
				target: '_blank',
				rel: 'noopener noreferrer',
				className: 'btn btn-primary btn-sm',
			}, ['Open App']);

			const pairBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm' }, [
				'Pair New Browser / QR',
			]);
			pairBtn.addEventListener('click', async () => {
				const res = await this.#api.rpc<{ ticket: string; expiresAt: number }>('admin_pairing_ticket', {
					token: summary.token,
				});
				if (res?.ticket) {
					this.close();
					this.#callbacks.onShowTicket(summary.token, res.ticket, res.expiresAt, 'One-time Pairing Link');
				}
			});

			const safeLink = el('a', {
				href: safeUrl,
				target: '_blank',
				rel: 'noopener noreferrer',
				className: 'btn btn-ghost btn-sm',
			}, ['Safe Mode']);

			quickbar.replaceChildren(openBtn, pairBtn, safeLink);
		}

		// Update tab labels with counts
		const setTabCount = (id: string, label: string, count: number) => {
			const tab = document.getElementById(id);
			if (tab) tab.textContent = count > 0 ? `${label} (${count})` : label;
		};
		setTabCount('tab-devices', 'Devices', summary.activeDeviceCount);
		setTabCount('tab-shares', 'Shares', detail.shares.length);
		setTabCount('tab-watchers', 'Watchers & Push', detail.watchers.length + detail.pushSubscriptions.length);

		this.#renderOverview(detail);
		this.#renderDevices(detail);
		this.#renderShares(detail);
		this.#renderWatchersAndPush(detail);
		this.#renderDangerZone(detail);
	}

	#renderOverview(detail: AdminWikiDetail): void {
		const panel = document.getElementById('panel-overview');
		if (!panel) return;
		const { summary } = detail;

		// Inline note editor
		const noteInput = el('input', {
			type: 'text',
			id: 'inspector-note-input',
			value: summary.note ?? '',
			maxlength: '1024',
			placeholder: 'Add a note for this wiki...',
		});
		const saveNoteBtn = el('button', { type: 'submit', className: 'btn btn-primary btn-sm' }, ['Save Note']);
		const noteForm = el('form', { className: 'inline-form' }, [
			el('label', { for: 'inspector-note-input', className: 'visually-hidden' }, ['Wiki note']),
			noteInput,
			saveNoteBtn,
		]);
		noteForm.addEventListener('submit', async (e) => {
			e.preventDefault();
			saveNoteBtn.disabled = true;
			try {
				const res = await this.#api.rpc<{ ok: boolean }>('admin_update_note', {
					token: summary.token,
					note: noteInput.value,
				});
				if (res) {
					showToast('Wiki note updated.', 'ok');
					await this.#callbacks.onWikiMutated();
					await this.reload();
				}
			} finally {
				saveNoteBtn.disabled = false;
			}
		});

		// Masked token display + reveal/copy
		const tokenCode = el('code', { className: 'mono break-all' }, [
			this.#tokenRevealed ? summary.token : maskToken(summary.token),
		]);
		const revealBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, [
			this.#tokenRevealed ? 'Hide' : 'Reveal',
		]);
		revealBtn.addEventListener('click', () => {
			this.#tokenRevealed = !this.#tokenRevealed;
			tokenCode.textContent = this.#tokenRevealed ? summary.token : maskToken(summary.token);
			revealBtn.textContent = this.#tokenRevealed ? 'Hide' : 'Reveal';
		});
		const copyTokBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm' }, ['Copy']);
		copyTokBtn.addEventListener('click', async () => {
			const ok = await copyText(summary.token);
			showToast(ok ? 'Wiki token copied.' : 'Copy failed.', ok ? 'ok' : 'error');
		});

		const launchUrl = wikiLaunchUrl(location.origin, this.#api.basePath, summary.token, {
			customDomain: summary.customDomain,
		});
		const copyUrlBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm' }, ['Copy URL']);
		copyUrlBtn.addEventListener('click', async () => {
			const ok = await copyText(launchUrl);
			showToast(ok ? 'Launch URL copied.' : 'Copy failed.', ok ? 'ok' : 'error');
		});

		const fallbackLaunchUrl = summary.customDomain
			? wikiLaunchUrl(location.origin, this.#api.basePath, summary.token)
			: null;

		// Custom domain editor + copyable reverse proxy snippets
		const domainInput = el('input', {
			type: 'text',
			id: 'inspector-domain-input',
			value: summary.customDomain ?? '',
			maxlength: '255',
			placeholder: 'e.g. notes.example.com',
			className: 'mono',
		});
		const saveDomainBtn = el('button', { type: 'submit', className: 'btn btn-primary btn-sm' }, ['Save Domain']);
		const clearDomainBtn = el('button', {
			type: 'button',
			className: 'btn btn-ghost btn-sm',
			disabled: !summary.customDomain,
		}, ['Clear']);
		const domainForm = el('form', { className: 'inline-form' }, [
			el('label', { for: 'inspector-domain-input', className: 'visually-hidden' }, ['Custom domain']),
			domainInput,
			saveDomainBtn,
			clearDomainBtn,
		]);
		const submitDomain = async (nextDomain: string | null) => {
			saveDomainBtn.disabled = true;
			clearDomainBtn.disabled = true;
			try {
				const res = await this.#api.rpc<{ ok: boolean; customDomain: string | null }>('admin_update_domain', {
					token: summary.token,
					customDomain: nextDomain,
				});
				if (res) {
					showToast(
						res.customDomain ? `Custom domain set to ${res.customDomain}.` : 'Custom domain cleared.',
						'ok',
					);
					await this.#callbacks.onWikiMutated();
					await this.reload();
				}
			} finally {
				saveDomainBtn.disabled = false;
				clearDomainBtn.disabled = !summary.customDomain;
			}
		};
		domainForm.addEventListener('submit', async (e) => {
			e.preventDefault();
			await submitDomain(domainInput.value.trim() || null);
		});
		clearDomainBtn.addEventListener('click', async () => {
			await submitDomain(null);
		});

		const domainSectionChildren: Array<Node | string> = [
			el('h2', {}, ['Custom Notebook Domain']),
			el('p', { className: 'muted domain-help' }, [
				'Serve this notebook at root scope (/) on its own reverse-proxied hostname. Admin UI and other wikis are automatically blocked on this domain. Note: changing origins requires pairing or unlocking once on the new domain.',
			]),
			domainForm,
		];

		if (summary.customDomain) {
			const snippets = buildProxySnippets(summary.customDomain);
			let activeProxy: 'caddy' | 'nginx' | 'traefik' = 'caddy';
			const snippetPre = el('pre', { className: 'proxy-snippet-pre mono' }, [snippets.caddy]);
			const tabButtons: Record<'caddy' | 'nginx' | 'traefik', HTMLButtonElement> = {
				caddy: el('button', { type: 'button', className: 'btn btn-secondary btn-xs', 'aria-pressed': 'true' }, [
					'Caddy',
				]),
				nginx: el('button', { type: 'button', className: 'btn btn-ghost btn-xs', 'aria-pressed': 'false' }, [
					'Nginx',
				]),
				traefik: el('button', { type: 'button', className: 'btn btn-ghost btn-xs', 'aria-pressed': 'false' }, [
					'Traefik',
				]),
			};
			const selectProxy = (kind: 'caddy' | 'nginx' | 'traefik') => {
				activeProxy = kind;
				snippetPre.textContent = snippets[kind];
				for (
					const [k, btn] of Object.entries(tabButtons) as Array<['caddy' | 'nginx' | 'traefik', HTMLButtonElement]>
				) {
					const active = k === kind;
					btn.className = active ? 'btn btn-secondary btn-xs' : 'btn btn-ghost btn-xs';
					btn.setAttribute('aria-pressed', String(active));
				}
			};
			tabButtons.caddy.addEventListener('click', () => selectProxy('caddy'));
			tabButtons.nginx.addEventListener('click', () => selectProxy('nginx'));
			tabButtons.traefik.addEventListener('click', () => selectProxy('traefik'));

			const copySnippetBtn = el('button', { type: 'button', className: 'btn btn-primary btn-xs' }, ['Copy Config']);
			copySnippetBtn.addEventListener('click', async () => {
				const ok = await copyText(snippets[activeProxy]);
				showToast(ok ? `${activeProxy.toUpperCase()} snippet copied.` : 'Copy failed.', ok ? 'ok' : 'error');
			});

			const snippetDetails = el('details', { className: 'proxy-snippets-details' }, [
				el('summary', {}, ['Reverse Proxy Config Snippets (Caddy / Nginx / Traefik)']),
				el('div', { className: 'proxy-tabs-row' }, [
					el('div', { className: 'btn-row' }, [tabButtons.caddy, tabButtons.nginx, tabButtons.traefik]),
					copySnippetBtn,
				]),
				snippetPre,
			]);
			domainSectionChildren.push(snippetDetails);
		}

		const encLabel = summary.encryptionVersion === 2
			? `v2 DEK/KEK (envelope rev ${summary.keyEnvelopeVersion})`
			: summary.encryptionVersion === 1
			? 'v1 Legacy Passphrase'
			: 'Uninitialized (Fresh)';

		const endpointRows: Array<[string, string | Node]> = [
			['Wiki Token', el('div', { className: 'code-copy-row' }, [tokenCode, revealBtn, copyTokBtn])],
			[
				'Launch URL',
				el('div', { className: 'code-copy-row' }, [
					el('code', { className: 'mono truncate-code' }, [launchUrl]),
					copyUrlBtn,
				]),
			],
			[
				'Sync Endpoint',
				el('code', { className: 'mono' }, [endpointUrl(location.origin, this.#api.basePath, summary.customDomain)]),
			],
		];
		if (fallbackLaunchUrl) {
			const copyFallbackBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, ['Copy']);
			copyFallbackBtn.addEventListener('click', async () => {
				const ok = await copyText(fallbackLaunchUrl);
				showToast(ok ? 'Fallback URL copied.' : 'Copy failed.', ok ? 'ok' : 'error');
			});
			endpointRows.push([
				'Fallback Path URL',
				el('div', { className: 'code-copy-row' }, [
					el('code', { className: 'mono truncate-code' }, [fallbackLaunchUrl]),
					copyFallbackBtn,
				]),
			]);
		}
		if (summary.pendingSeed) {
			endpointRows.push([
				'Pending Base Seed',
				`${summary.pendingSeed.templateName} (${summary.pendingSeed.tiddlerCount} tiddlers, ${summary.pendingSeed.pluginCount} plugins)`,
			]);
		}

		panel.replaceChildren(
			el('div', { className: 'panel-inner' }, [
				el('section', { className: 'subcard' }, [
					el('h2', {}, ['Wiki Label']),
					noteForm,
				]),
				el('section', { className: 'subcard' }, domainSectionChildren),
				el('section', { className: 'subcard' }, [
					el('h2', {}, ['Identifiers & Endpoints']),
					kvList(endpointRows),
				]),
				el('section', { className: 'subcard' }, [
					el('h2', {}, ['Encryption & Security Posture']),
					kvList([
						['Vault Format', encLabel],
						['Recovery Key Slot', summary.hasRecoveryKey ? 'Configured' : 'Not configured'],
						['Biometric PRF Slots', String(summary.prfSlotCount)],
						['Vault Admin Key Bound', summary.hasVaultAdminKey ? 'Yes' : 'No'],
						['Watcher Signing Key', summary.hasWatcherPubKey ? 'Bound' : 'Not configured'],
						['Active Pairing Sessions', String(detail.activePairingSessions)],
					]),
				]),
				el('section', { className: 'subcard' }, [
					el('h2', {}, ['Encrypted Storage & Sync']),
					kvList([
						['Total Encrypted Size', formatBytes(summary.tidsize)],
						['Active Tiddlers', summary.activeTiddlers.toLocaleString()],
						['Tombstones / Trash', summary.tombstones.toLocaleString()],
						['Binary Blobs', summary.separateBodyBlobs.toLocaleString()],
						['Sync Sequence (next_seq)', summary.nextSeq.toLocaleString()],
						['Last Sync Activity', createTimeEl(summary.lastMtime, false)],
					]),
				]),
			]),
		);
	}

	#renderDevices(detail: AdminWikiDetail): void {
		const panel = document.getElementById('panel-devices');
		if (!panel) return;
		const { summary, devices } = detail;

		const headerActions: Node[] = [];
		if (summary.sseConnectionCount > 0) {
			const discAllBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm' }, [
				'Disconnect All SSE',
			]);
			discAllBtn.addEventListener('click', async () => {
				discAllBtn.disabled = true;
				try {
					const res = await this.#api.rpc<{ ok: boolean; disconnectedSse: number }>('admin_device_disconnect', {
						token: summary.token,
					});
					if (res) {
						showToast(`Disconnected ${res.disconnectedSse} SSE stream(s).`, 'ok');
						await this.#callbacks.onWikiMutated();
						await this.reload();
					}
				} finally {
					discAllBtn.disabled = false;
				}
			});
			headerActions.push(discAllBtn);
		}

		const listWrap = el('div', { className: 'stack-list' });
		if (devices.length === 0) {
			listWrap.append(el('p', { className: 'muted' }, ['No devices have paired with this wiki yet.']));
		} else {
			for (const dev of devices) {
				const isRevoked = dev.revokedAt !== null;
				const badges = el('div', { className: 'badge-row' });
				if (dev.isOnline) {
					badges.append(el('span', { className: 'badge badge-ok' }, ['Online']));
				} else if (isRevoked) {
					badges.append(el('span', { className: 'badge badge-danger' }, ['Revoked']));
				} else {
					badges.append(el('span', { className: 'badge badge-neutral' }, ['Offline']));
				}
				if (dev.hasPush) badges.append(el('span', { className: 'badge badge-info' }, ['Push']));
				if (dev.wipeRequested) badges.append(el('span', { className: 'badge badge-warn' }, ['Wipe Requested']));

				const actions = el('div', { className: 'btn-row' });
				if (dev.isOnline) {
					const discBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, ['Disconnect SSE']);
					discBtn.addEventListener('click', async () => {
						discBtn.disabled = true;
						try {
							const res = await this.#api.rpc<{ ok: boolean }>('admin_device_disconnect', {
								token: summary.token,
								deviceId: dev.deviceId,
							});
							if (res) {
								showToast('Device SSE disconnected.', 'ok');
								await this.#callbacks.onWikiMutated();
								await this.reload();
							}
						} finally {
							discBtn.disabled = false;
						}
					});
					actions.append(discBtn);
				}
				if (!isRevoked) {
					const revBtn = el('button', { type: 'button', className: 'btn btn-danger-ghost btn-sm' }, ['Revoke']);
					revBtn.addEventListener('click', async () => {
						const { confirmed, checked } = await confirmAction({
							title: 'Revoke Paired Device',
							message: `Revoke device ${dev.deviceId}? It will be disconnected and blocked from syncing.`,
							confirmLabel: 'Revoke Device',
							destructive: true,
							checkboxLabel: 'Also signal remote local cache wipe on next contact',
						});
						if (!confirmed) return;
						revBtn.disabled = true;
						try {
							const res = await this.#api.rpc<{ ok: boolean }>('admin_device_revoke', {
								token: summary.token,
								deviceId: dev.deviceId,
								wipeRequested: checked,
							});
							if (res) {
								showToast('Device revoked.', 'ok');
								await this.#callbacks.onWikiMutated();
								await this.reload();
							}
						} finally {
							revBtn.disabled = false;
						}
					});
					actions.append(revBtn);
				}

				const item = el('div', { className: 'item-card' }, [
					el('div', { className: 'item-card-head' }, [
						el('code', { className: 'mono' }, [dev.deviceId]),
						badges,
					]),
					el('div', { className: 'item-card-meta muted' }, [
						el('span', {}, ['Paired: ', createTimeEl(dev.createdAt, false)]),
						el('span', {}, ['Last seen: ', createTimeEl(dev.lastSeenAt, true)]),
						...(dev.revokedAt ? [el('span', {}, ['Revoked: ', createTimeEl(dev.revokedAt, false)])] : []),
					]),
					actions,
				]);
				listWrap.append(item);
			}
		}

		panel.replaceChildren(
			el('div', { className: 'panel-inner' }, [
				el('div', { className: 'panel-toolbar' }, [
					el('p', { className: 'muted' }, [
						'Device names are end-to-end encrypted by the client; only device IDs and connection telemetry are visible here.',
					]),
					...headerActions,
				]),
				listWrap,
			]),
		);
	}

	#renderShares(detail: AdminWikiDetail): void {
		const panel = document.getElementById('panel-shares');
		if (!panel) return;
		const { summary, shares } = detail;

		const listWrap = el('div', { className: 'stack-list' });
		if (shares.length === 0) {
			listWrap.append(el('p', { className: 'muted' }, ['No active zero-knowledge share links for this wiki.']));
		} else {
			for (const share of shares) {
				const viewsText = share.maxViews !== null
					? `${share.viewsUsed} / ${share.maxViews} views`
					: `${share.viewsUsed} views`;
				const revBtn = el('button', { type: 'button', className: 'btn btn-danger-ghost btn-sm' }, ['Revoke Share']);
				revBtn.addEventListener('click', async () => {
					const { confirmed } = await confirmAction({
						title: 'Revoke Share Link',
						message: `Revoke share ${share.shareId}? Anyone holding the link will immediately get 404.`,
						confirmLabel: 'Revoke Share',
						destructive: true,
					});
					if (!confirmed) return;
					revBtn.disabled = true;
					try {
						const res = await this.#api.rpc<{ ok: boolean }>('admin_share_revoke', {
							token: summary.token,
							shareId: share.shareId,
						});
						if (res) {
							showToast('Share link revoked.', 'ok');
							await this.#callbacks.onWikiMutated();
							await this.reload();
						}
					} finally {
						revBtn.disabled = false;
					}
				});

				listWrap.append(
					el('div', { className: 'item-card' }, [
						el('div', { className: 'item-card-head' }, [
							el('code', { className: 'mono' }, [share.shareId]),
							el('span', { className: 'badge badge-neutral' }, [viewsText]),
						]),
						el('div', { className: 'item-card-meta muted' }, [
							el('span', {}, [`Size: ${formatBytes(share.sizeBytes)}`]),
							el('span', {}, ['Created: ', createTimeEl(share.createdAt, true)]),
							el('span', {}, [`Expires: ${formatDate(share.expiresAt)}`]),
						]),
						el('div', { className: 'btn-row' }, [revBtn]),
					]),
				);
			}
		}

		panel.replaceChildren(
			el('div', { className: 'panel-inner' }, [
				el('p', { className: 'muted' }, [
					'Shared tiddlers are encrypted client-side with fragment-only keys. Only share IDs, view counts, and expiry are stored on the server.',
				]),
				listWrap,
			]),
		);
	}

	#renderWatchersAndPush(detail: AdminWikiDetail): void {
		const panel = document.getElementById('panel-watchers');
		if (!panel) return;
		const { summary, watchers, pushSubscriptions, scheduledNotifications } = detail;

		const watchersList = el('div', { className: 'stack-list' });
		if (watchers.length === 0) {
			watchersList.append(el('p', { className: 'muted' }, ['No server-side watchers registered.']));
		} else {
			for (const w of watchers) {
				const delBtn = el('button', { type: 'button', className: 'btn btn-danger-ghost btn-sm' }, ['Remove Watcher']);
				delBtn.addEventListener('click', async () => {
					const { confirmed } = await confirmAction({
						title: 'Remove Watcher Module',
						message: `Remove watcher "${w.watcherId}" and its ${w.pendingPatchCount} pending patch(es)?`,
						confirmLabel: 'Remove Watcher',
						destructive: true,
					});
					if (!confirmed) return;
					delBtn.disabled = true;
					try {
						const res = await this.#api.rpc<{ ok: boolean }>('admin_watcher_delete', {
							token: summary.token,
							watcherId: w.watcherId,
						});
						if (res) {
							showToast('Watcher removed.', 'ok');
							await this.#callbacks.onWikiMutated();
							await this.reload();
						}
					} finally {
						delBtn.disabled = false;
					}
				});

				const cardChildren: Node[] = [
					el('div', { className: 'item-card-head' }, [
						el('strong', {}, [w.watcherId]),
						el('div', { className: 'badge-row' }, [
							el('span', { className: 'badge badge-neutral mono' }, [`${w.scheduleCron} (${w.timezone})`]),
							...(w.lastError ? [el('span', { className: 'badge badge-danger' }, ['Error'])] : []),
						]),
					]),
					el('div', { className: 'item-card-meta muted' }, [
						el('span', {}, [`Allowed hosts: ${w.allowedHosts || '(none)'}`]),
						el('span', {}, ['Last run: ', createTimeEl(w.lastRunAt, true)]),
						el('span', {}, [`Pending patches: ${w.pendingPatchCount}`]),
					]),
				];
				if (w.lastError) {
					cardChildren.push(el('p', { className: 'callout callout-danger' }, [w.lastError]));
				}
				cardChildren.push(el('div', { className: 'btn-row' }, [delBtn]));
				watchersList.append(el('div', { className: 'item-card' }, cardChildren));
			}
		}

		const pushSectionChildren: Node[] = [
			el('div', { className: 'panel-toolbar' }, [
				el('h2', {}, [`Push Subscriptions (${pushSubscriptions.length})`]),
				...(pushSubscriptions.length > 0
					? [(() => {
						const btn = el('button', { type: 'button', className: 'btn btn-danger-ghost btn-sm' }, [
							'Clear All Push Subscriptions',
						]);
						btn.addEventListener('click', async () => {
							const { confirmed } = await confirmAction({
								title: 'Clear Push Subscriptions',
								message: `Remove all ${pushSubscriptions.length} push subscription(s) for this wiki?`,
								confirmLabel: 'Clear Subscriptions',
								destructive: true,
							});
							if (!confirmed) return;
							btn.disabled = true;
							try {
								const res = await this.#api.rpc<{ ok: boolean }>('admin_push_clear', { token: summary.token });
								if (res) {
									showToast('Push subscriptions cleared.', 'ok');
									await this.#callbacks.onWikiMutated();
									await this.reload();
								}
							} finally {
								btn.disabled = false;
							}
						});
						return btn;
					})()]
					: []),
			]),
		];
		if (pushSubscriptions.length === 0) {
			pushSectionChildren.push(el('p', { className: 'muted' }, ['No push subscriptions registered.']));
		} else {
			const ul = el('ul', { className: 'plain-list' });
			for (const p of pushSubscriptions) {
				ul.append(
					el('li', { className: 'plain-list-item' }, [
						el('span', { className: 'mono' }, [p.endpointHost]),
						el('span', { className: 'muted' }, [p.uaHint || 'Browser']),
						createTimeEl(p.createdAt, true),
					]),
				);
			}
			pushSectionChildren.push(ul);
		}

		const schedChildren: Node[] = [
			el('h2', {}, [`Scheduled Notifications (${scheduledNotifications.length})`]),
		];
		if (scheduledNotifications.length === 0) {
			schedChildren.push(el('p', { className: 'muted' }, ['No pending scheduled notifications.']));
		} else {
			const ul = el('ul', { className: 'plain-list' });
			for (const n of scheduledNotifications) {
				ul.append(
					el('li', { className: 'plain-list-item' }, [
						el('code', { className: 'mono' }, [n.scheduleId]),
						el('span', { className: 'muted' }, [`Triggers: ${formatDate(n.triggerAt)}`]),
					]),
				);
			}
			schedChildren.push(ul);
		}

		panel.replaceChildren(
			el('div', { className: 'panel-inner' }, [
				el('section', { className: 'subcard' }, [el('h2', {}, ['Server Watchers']), watchersList]),
				el('section', { className: 'subcard' }, pushSectionChildren),
				el('section', { className: 'subcard' }, schedChildren),
			]),
		);
	}

	#renderDangerZone(detail: AdminWikiDetail): void {
		const panel = document.getElementById('panel-danger');
		if (!panel) return;
		const { summary } = detail;

		const reauthBtn = el('button', { type: 'button', className: 'btn btn-warn' }, ['Clear Auth & Re-enroll']);
		reauthBtn.addEventListener('click', async () => {
			const { confirmed } = await confirmAction({
				title: 'Clear Wiki Authentication',
				message:
					`Clear authentication checks, disconnect all active devices, remove watchers/shares/push subscriptions, and require one-time ticket re-enrollment for "${
						summary.note || maskToken(summary.token)
					}"?`,
				confirmLabel: 'Clear Auth',
				destructive: true,
			});
			if (!confirmed) return;
			reauthBtn.disabled = true;
			const res = await this.#api.rpc<{ ticket?: string; expiresAt?: number }>('reauth', { token: summary.token });
			if (res) {
				await this.#callbacks.onWikiMutated();
				this.close();
				if (res.ticket && res.expiresAt) {
					this.#callbacks.onShowTicket(
						summary.token,
						res.ticket,
						res.expiresAt,
						'Auth cleared - one-time re-enrollment ticket',
					);
				}
			} else {
				reauthBtn.disabled = false;
			}
		});

		const delBtn = el('button', { type: 'button', className: 'btn btn-danger' }, ['Delete Wiki Permanently']);
		delBtn.addEventListener('click', async () => {
			const { confirmed } = await confirmAction({
				title: 'Delete Wiki Permanently',
				message: `Permanently delete "${
					summary.note || maskToken(summary.token)
				}" and all ${summary.activeTiddlers} encrypted tiddler(s), devices, shares, and watchers? This cannot be undone.`,
				confirmLabel: 'Delete Wiki',
				destructive: true,
			});
			if (!confirmed) return;
			delBtn.disabled = true;
			const res = await this.#api.rpc('delete', { token: summary.token });
			if (res) {
				this.close();
				showToast('Wiki deleted.', 'ok');
				await this.#callbacks.onWikiMutated();
			} else {
				delBtn.disabled = false;
			}
		});

		panel.replaceChildren(
			el('div', { className: 'panel-inner' }, [
				el('section', { className: 'subcard danger-card' }, [
					el('h2', {}, ['Clear Authentication (Strict Re-enrollment)']),
					el('p', { className: 'muted' }, [
						'Disconnects all paired devices, clears authcode/key envelope/watchers/shares, and mints a single-use 5-minute re-enrollment ticket.',
					]),
					el('div', { className: 'btn-row' }, [reauthBtn]),
				]),
				el('section', { className: 'subcard danger-card' }, [
					el('h2', {}, ['Delete Wiki']),
					el('p', { className: 'muted' }, [
						'Permanently removes this wiki and all encrypted server data. Download a backup from Server & Maintenance first if you may need recovery.',
					]),
					el('div', { className: 'btn-row' }, [delBtn]),
				]),
			]),
		);
	}
}
