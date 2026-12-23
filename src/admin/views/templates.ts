import type { AdminApiClient } from '../api.ts';
import type { AdminTemplateItem, AdminTemplateListResponse, AdminTemplateUploadResponse } from '../types.ts';
import { confirmAction, showToast } from '../ui.ts';
import { createTimeEl, el, formatBytes } from '../utils.ts';

export interface TemplateOption {
	id: string;
	label: string;
	hint: string;
	isDefault: boolean;
}

function summarizeTemplateCounts(item: AdminTemplateItem): string {
	const parts: string[] = [
		`${item.tiddlerCount.toLocaleString()} ${item.tiddlerCount === 1 ? 'tiddler' : 'tiddlers'}`,
	];
	if (item.pluginCount > 0) {
		parts.push(`${item.pluginCount} ${item.pluginCount === 1 ? 'plugin' : 'plugins'}`);
	}
	if (item.themeCount > 0) {
		parts.push(`${item.themeCount} ${item.themeCount === 1 ? 'theme' : 'themes'}`);
	}
	return parts.join(' - ');
}

export class TemplatesView {
	#api: AdminApiClient;
	#onChanged: () => void;
	#effectiveDefaultId = 'empty';
	#envTemplate: AdminTemplateItem | null = null;
	#templates: AdminTemplateItem[] = [];

	constructor(api: AdminApiClient, onChanged: () => void = () => {}) {
		this.#api = api;
		this.#onChanged = onChanged;
		this.#wireEvents();
	}

	getOptions(): { defaultId: string; options: TemplateOption[] } {
		const options: TemplateOption[] = [
			{
				id: 'empty',
				label: this.#effectiveDefaultId === 'empty'
					? 'Default Empty (TiddlyWiki 5) - Instance Default'
					: 'Default Empty (TiddlyWiki 5)',
				hint: 'Starts with a clean, unopinionated TiddlyWiki 5 empty wiki (vanilla/snowwhite themes + TiddlyPWA).',
				isDefault: this.#effectiveDefaultId === 'empty',
			},
		];
		if (this.#envTemplate) {
			const isDef = this.#effectiveDefaultId === this.#envTemplate.templateId;
			options.push({
				id: this.#envTemplate.templateId,
				label: isDef ? `${this.#envTemplate.name} - Instance Default` : this.#envTemplate.name,
				hint: `Seeds ${summarizeTemplateCounts(this.#envTemplate)} from BASE_TEMPLATE_PATH on first unlock.`,
				isDefault: isDef,
			});
		}
		for (const tpl of this.#templates) {
			const isDef = this.#effectiveDefaultId === tpl.templateId;
			options.push({
				id: tpl.templateId,
				label: isDef ? `${tpl.name} - Instance Default` : tpl.name,
				hint: `Seeds ${summarizeTemplateCounts(tpl)} on first unlock.`,
				isDefault: isDef,
			});
		}
		return { defaultId: this.#effectiveDefaultId, options };
	}

	#wireEvents(): void {
		const uploadBtn = document.getElementById('templates-upload-btn');
		const uploadDialog = document.getElementById('template-upload-dialog') as HTMLDialogElement | null;
		const uploadForm = document.getElementById('template-upload-form') as HTMLFormElement | null;
		const fileInput = document.getElementById('template-upload-file') as HTMLInputElement | null;
		const nameInput = document.getElementById('template-upload-name') as HTMLInputElement | null;
		const descInput = document.getElementById('template-upload-desc') as HTMLInputElement | null;
		const defaultCheck = document.getElementById('template-upload-default') as HTMLInputElement | null;
		const idInput = document.getElementById('template-upload-id') as HTMLInputElement | null;
		const statusEl = document.getElementById('template-upload-status');
		const submitBtn = document.getElementById('template-upload-submit') as HTMLButtonElement | null;

		uploadBtn?.addEventListener('click', () => {
			this.#openUploadDialog();
		});

		fileInput?.addEventListener('change', () => {
			const f = fileInput.files?.[0];
			if (f && nameInput && !nameInput.value.trim()) {
				nameInput.value = f.name.replace(/\.(html|htm|json)$/i, '').slice(0, 120);
			}
		});

		uploadForm?.addEventListener('submit', async (e) => {
			e.preventDefault();
			const file = fileInput?.files?.[0];
			if (!file) return;
			if (statusEl) {
				statusEl.hidden = true;
				statusEl.textContent = '';
			}
			if (submitBtn) submitBtn.disabled = true;
			try {
				const fd = new FormData();
				fd.set('file', file);
				fd.set('name', nameInput?.value.trim() || '');
				fd.set('description', descInput?.value.trim() || '');
				if (defaultCheck?.checked) fd.set('setDefault', 'true');
				if (idInput?.value.trim()) fd.set('templateId', idInput.value.trim());

				const res = await this.#api.uploadTemplate<AdminTemplateUploadResponse>(fd);
				if (res?.ok && res.template) {
					uploadDialog?.close();
					const strippedNote = res.strippedCount > 0 ? ` (${res.strippedCount} core/runtime tiddlers stripped)` : '';
					showToast(
						`Saved template "${res.template.name}": ${summarizeTemplateCounts(res.template)}${strippedNote}.`,
						'ok',
					);
					await this.refresh();
				}
			} finally {
				if (submitBtn) submitBtn.disabled = false;
			}
		});
	}

	#openUploadDialog(replaceTarget?: AdminTemplateItem): void {
		const dialog = document.getElementById('template-upload-dialog') as HTMLDialogElement | null;
		if (!dialog) return;
		const titleEl = document.getElementById('template-upload-title');
		const idInput = document.getElementById('template-upload-id') as HTMLInputElement | null;
		const fileInput = document.getElementById('template-upload-file') as HTMLInputElement | null;
		const nameInput = document.getElementById('template-upload-name') as HTMLInputElement | null;
		const descInput = document.getElementById('template-upload-desc') as HTMLInputElement | null;
		const defaultCheck = document.getElementById('template-upload-default') as HTMLInputElement | null;
		const statusEl = document.getElementById('template-upload-status');
		const submitBtn = document.getElementById('template-upload-submit');

		if (statusEl) {
			statusEl.hidden = true;
			statusEl.textContent = '';
		}
		if (fileInput) fileInput.value = '';
		if (replaceTarget) {
			if (titleEl) titleEl.textContent = `Replace File for "${replaceTarget.name}"`;
			if (idInput) idInput.value = replaceTarget.templateId;
			if (nameInput) nameInput.value = replaceTarget.name;
			if (descInput) descInput.value = replaceTarget.description;
			if (defaultCheck) defaultCheck.checked = this.#effectiveDefaultId === replaceTarget.templateId;
			if (submitBtn) submitBtn.textContent = 'Replace Template';
		} else {
			if (titleEl) titleEl.textContent = 'Upload Base TiddlyWiki Template';
			if (idInput) idInput.value = '';
			if (nameInput) nameInput.value = '';
			if (descInput) descInput.value = '';
			if (defaultCheck) defaultCheck.checked = false;
			if (submitBtn) submitBtn.textContent = 'Save Template';
		}
		dialog.showModal();
		fileInput?.focus();
	}

	#openInspectDialog(item: AdminTemplateItem): void {
		const dialog = document.getElementById('template-inspect-dialog') as HTMLDialogElement | null;
		const titleEl = document.getElementById('template-inspect-title');
		const bodyEl = document.getElementById('template-inspect-body');
		if (!dialog || !bodyEl) return;
		if (titleEl) titleEl.textContent = item.name;

		const summary = item.summary;
		const serverVersion = document.body.dataset.defaultVersion || '5.4.1';
		const sourceVersionLabel = summary.sourceTwVersion
			? (summary.sourceTwVersion !== serverVersion
				? `v${summary.sourceTwVersion} (runs on server TW v${serverVersion})`
				: `v${summary.sourceTwVersion}`)
			: `Not present (runs on server TW v${serverVersion})`;
		const dl = el('dl', { className: 'kv-list' }, [
			el('dt', {}, ['Source File']),
			el('dd', { className: 'mono' }, [item.sourceFilename || '-']),
			el('dt', {}, ['Format']),
			el('dd', {}, [summary.sourceFormat === 'json' ? 'JSON Tiddler Bundle' : 'Single-File TiddlyWiki HTML']),
			el('dt', {}, ['Source TiddlyWiki']),
			el('dd', {}, [sourceVersionLabel]),
			el('dt', {}, ['Stored Size']),
			el('dd', {}, [`${formatBytes(item.compressedSize)} br (${formatBytes(item.rawSize)} raw)`]),
			el('dt', {}, ['SHA-256']),
			el('dd', { className: 'mono break-all' }, [item.sha256]),
			el('dt', {}, ['Core/Runtime Stripped']),
			el('dd', {}, [String(summary.strippedCount)]),
		]);

		const sections: Node[] = [dl];

		if (summary.plugins.length > 0) {
			const ul = el('ul', { className: 'template-item-list' });
			for (const p of summary.plugins) {
				const label = p.version ? `${p.title} (${p.version})` : p.title;
				ul.append(el('li', {}, [el('code', { className: 'mono' }, [label])]));
			}
			sections.push(
				el('section', { className: 'subcard' }, [
					el('h2', {}, [`Plugins (${summary.plugins.length})`]),
					ul,
				]),
			);
		}

		if (summary.themes.length > 0) {
			const ul = el('ul', { className: 'template-item-list' });
			for (const t of summary.themes) {
				const label = t.version ? `${t.title} (${t.version})` : t.title;
				ul.append(el('li', {}, [el('code', { className: 'mono' }, [label])]));
			}
			sections.push(
				el('section', { className: 'subcard' }, [
					el('h2', {}, [`Themes (${summary.themes.length})`]),
					ul,
				]),
			);
		}

		if (summary.sampleTitles.length > 0) {
			const ul = el('ul', { className: 'template-item-list' });
			for (const title of summary.sampleTitles) {
				ul.append(el('li', {}, [el('code', { className: 'mono' }, [title])]));
			}
			const nonPluginCount = Math.max(
				0,
				item.tiddlerCount - item.pluginCount - item.themeCount - summary.languages.length,
			);
			const heading = nonPluginCount > summary.sampleTitles.length
				? `Starter & Config Tiddlers (showing ${summary.sampleTitles.length} of ${nonPluginCount})`
				: `Starter & Config Tiddlers (${summary.sampleTitles.length})`;
			sections.push(
				el('section', { className: 'subcard' }, [
					el('h2', {}, [heading]),
					ul,
				]),
			);
		}

		bodyEl.replaceChildren(...sections);
		dialog.showModal();
	}

	async #setDefault(templateId: string, label: string): Promise<void> {
		const res = await this.#api.rpc<{ ok: boolean }>('admin_template_set_default', { templateId });
		if (res?.ok) {
			showToast(`Default template set to "${label}".`, 'ok');
			await this.refresh();
		}
	}

	async refresh(): Promise<boolean> {
		const data = await this.#api.rpc<AdminTemplateListResponse>('admin_template_list');
		if (!data) return false;
		this.#effectiveDefaultId = data.effectiveDefaultTemplateId || 'empty';
		this.#envTemplate = data.envTemplate ?? null;
		this.#templates = Array.isArray(data.templates) ? data.templates : [];
		this.#renderBanner();
		this.#renderTable();
		this.#onChanged();
		return true;
	}

	#renderBanner(): void {
		const banner = document.getElementById('template-default-banner');
		if (!banner) return;

		let activeName = 'Default Empty (TiddlyWiki 5)';
		let activeSub = 'New wikis start with clean TiddlyWiki 5 empty defaults (vanilla/snowwhite themes + TiddlyPWA).';
		if (this.#effectiveDefaultId === 'env:default' && this.#envTemplate) {
			activeName = this.#envTemplate.name;
			activeSub = `Configured via BASE_TEMPLATE_PATH - seeds ${summarizeTemplateCounts(this.#envTemplate)}.`;
		} else if (this.#effectiveDefaultId !== 'empty') {
			const match = this.#templates.find((t) => t.templateId === this.#effectiveDefaultId);
			if (match) {
				activeName = match.name;
				activeSub = `Uploaded template - seeds ${summarizeTemplateCounts(match)} on first unlock.`;
			}
		}

		const left = el('div', {}, [
			el('span', { className: 'kpi-label' }, ['Active Default for New Wikis']),
			el('div', { className: 'template-default-title' }, [
				el('strong', {}, [activeName]),
				el('span', { className: 'badge badge-ok' }, ['Default']),
			]),
			el('p', { className: 'muted' }, [activeSub]),
		]);

		const actions: Node[] = [];
		if (this.#effectiveDefaultId !== 'empty') {
			const resetBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm' }, [
				'Reset Default to Empty',
			]);
			resetBtn.addEventListener('click', () => {
				void this.#setDefault('empty', 'Default Empty (TiddlyWiki 5)');
			});
			actions.push(resetBtn);
		}

		banner.replaceChildren(left, el('div', { className: 'btn-row' }, actions));
	}

	#renderTable(): void {
		const tbody = document.getElementById('templaterows');
		if (!tbody) return;
		tbody.replaceChildren();

		// 1. Built-in Default Empty row
		const emptyIsDefault = this.#effectiveDefaultId === 'empty';
		const serverVersion = document.body.dataset.defaultVersion || '5.4.1';
		const emptyBadges = el('div', { className: 'badge-row' }, [
			el('span', { className: 'badge badge-neutral' }, ['Built-in']),
			el('span', { className: 'badge badge-neutral' }, [`TW v${serverVersion}`]),
			...(emptyIsDefault ? [el('span', { className: 'badge badge-ok' }, ['Default'])] : []),
		]);
		const emptyActions = el('td', { className: 'actions-cell' });
		if (!emptyIsDefault) {
			const setBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-xs' }, ['Set as Default']);
			setBtn.addEventListener('click', () => {
				void this.#setDefault('empty', 'Default Empty (TiddlyWiki 5)');
			});
			emptyActions.append(setBtn);
		} else {
			emptyActions.append(el('span', { className: 'muted' }, ['Active default']));
		}
		tbody.append(
			el('tr', { 'data-template-id': 'empty' }, [
				el('th', { scope: 'row', className: 'wiki-name-cell' }, [
					el('div', { className: 'cell-primary' }, ['Default Empty (TiddlyWiki 5)']),
					el('div', { className: 'cell-sub muted' }, ['Standard TiddlyWiki 5 empty edition with TiddlyPWA']),
					emptyBadges,
				]),
				el('td', {}, ['0 custom tiddlers']),
				el('td', {}, ['-']),
				el('td', {}, ['-']),
				emptyActions,
			]),
		);

		// 2. Optional Environment Base Template row (BASE_TEMPLATE_PATH)
		if (this.#envTemplate) {
			tbody.append(this.#buildTemplateRow(this.#envTemplate));
		}

		// 3. Uploaded SQLite templates
		for (const item of this.#templates) {
			tbody.append(this.#buildTemplateRow(item));
		}
	}

	#buildTemplateRow(item: AdminTemplateItem): HTMLTableRowElement {
		const isDefault = this.#effectiveDefaultId === item.templateId;
		const isEnv = item.source === 'env';

		const badges = el('div', { className: 'badge-row' });
		if (isEnv) {
			badges.append(el('span', { className: 'badge badge-info' }, ['Env (Read-only)']));
		}
		if (isDefault) {
			badges.append(el('span', { className: 'badge badge-ok' }, ['Default']));
		}
		badges.append(
			el('span', { className: 'badge badge-neutral' }, [
				item.summary.sourceFormat === 'json' ? 'JSON' : 'HTML',
			]),
		);
		if (item.summary.sourceTwVersion) {
			badges.append(
				el('span', { className: 'badge badge-neutral' }, [`TW v${item.summary.sourceTwVersion}`]),
			);
		}

		const titleBtn = el('button', {
			type: 'button',
			className: 'wiki-title-btn',
			'aria-label': `Inspect template ${item.name}`,
		}, [item.name]);
		titleBtn.addEventListener('click', () => this.#openInspectDialog(item));

		const titleLine = el('div', { className: 'wiki-title-line' }, [titleBtn]);
		const nameCell = el('th', { scope: 'row', className: 'wiki-name-cell' }, [titleLine]);
		if (item.description) {
			nameCell.append(el('div', { className: 'cell-sub muted' }, [item.description]));
		}
		if (item.sourceFilename) {
			nameCell.append(el('div', { className: 'cell-sub mono muted' }, [item.sourceFilename]));
		}
		nameCell.append(badges);

		if (!isEnv) {
			const editBtn = el('button', {
				type: 'button',
				className: 'btn btn-ghost btn-xs',
				'aria-label': `Rename template ${item.name}`,
			}, ['Edit']);
			editBtn.addEventListener('click', () => {
				const nameIn = el('input', {
					type: 'text',
					className: 'inline-edit-input',
					value: item.name,
					maxlength: '120',
					required: 'true',
					'aria-label': 'Template name',
				});
				const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary btn-xs' }, ['Save']);
				const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, ['Cancel']);
				const form = el('form', { className: 'inline-edit-form' }, [nameIn, saveBtn, cancelBtn]);
				cancelBtn.addEventListener('click', () => titleLine.replaceChildren(titleBtn, editBtn));
				form.addEventListener('submit', async (evt) => {
					evt.preventDefault();
					const nextName = nameIn.value.trim();
					if (!nextName) return;
					saveBtn.disabled = true;
					const res = await this.#api.rpc<{ ok: boolean }>('admin_template_update', {
						templateId: item.templateId,
						name: nextName,
						description: item.description,
					});
					if (res?.ok) {
						showToast('Template updated.', 'ok');
						await this.refresh();
					} else {
						saveBtn.disabled = false;
					}
				});
				titleLine.replaceChildren(form);
				nameIn.focus();
				nameIn.select();
			});
			titleLine.append(editBtn);
		}

		const actionsTd = el('td', { className: 'actions-cell' });
		if (!isDefault) {
			const setDefBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-xs' }, ['Set as Default']);
			setDefBtn.addEventListener('click', () => {
				void this.#setDefault(item.templateId, item.name);
			});
			actionsTd.append(setDefBtn);
		}
		const inspectBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-xs' }, ['Inspect']);
		inspectBtn.addEventListener('click', () => this.#openInspectDialog(item));
		actionsTd.append(inspectBtn);

		if (!isEnv) {
			const replaceBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, ['Replace']);
			replaceBtn.addEventListener('click', () => this.#openUploadDialog(item));
			actionsTd.append(replaceBtn);

			const delBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs btn-text-danger' }, ['Delete']);
			delBtn.addEventListener('click', async () => {
				const { confirmed } = await confirmAction({
					title: 'Delete Template',
					message:
						`Delete template "${item.name}"? Existing wikis and already-created fresh wikis keep their own snapshots.`,
					confirmLabel: 'Delete Template',
					destructive: true,
				});
				if (!confirmed) return;
				const res = await this.#api.rpc<{ ok: boolean }>('admin_template_delete', {
					templateId: item.templateId,
				});
				if (res?.ok) {
					showToast('Template deleted.', 'ok');
					await this.refresh();
				}
			});
			actionsTd.append(delBtn);
		}

		return el('tr', { 'data-template-id': item.templateId }, [
			nameCell,
			el('td', {}, [summarizeTemplateCounts(item)]),
			el('td', {}, [
				el('div', { className: 'cell-primary' }, [formatBytes(item.compressedSize)]),
				el('div', { className: 'cell-sub muted' }, [`${formatBytes(item.rawSize)} raw`]),
			]),
			el('td', {}, [createTimeEl(item.updatedAt, true)]),
			actionsTd,
		]);
	}
}
