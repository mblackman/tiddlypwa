import { el } from './utils.ts';

interface DocumentWithAriaNotify extends Document {
	ariaNotify?: (announcement: string, options?: { priority?: 'normal' | 'high' }) => void;
}

interface NodeWithOptionalMoveBefore {
	moveBefore?: (node: Node, child: Node | null) => void;
}

interface CommandEvent extends Event {
	command?: string;
	source?: HTMLElement;
}

export function announce(message: string, priority: 'normal' | 'high' = 'normal'): void {
	const doc = document as DocumentWithAriaNotify;
	if (typeof doc.ariaNotify === 'function') {
		try {
			doc.ariaNotify(message, { priority });
			return;
		} catch (_e) {
			// fall back to live region
		}
	}
	const announcer = document.getElementById('sr-announcer');
	if (announcer) {
		announcer.textContent = '';
		announcer.textContent = message;
	}
}

export function clearModalStatuses(): void {
	for (const elStatus of document.querySelectorAll<HTMLElement>('.modal-status')) {
		elStatus.textContent = '';
		elStatus.className = elStatus.classList.contains('drawer-status')
			? 'status-banner modal-status drawer-status'
			: 'status-banner modal-status';
		elStatus.hidden = true;
	}
}

export function showToast(message: string, kind: 'ok' | 'error' | 'info' = 'info'): void {
	// If a modal <dialog> is open, surface feedback directly inside the modal so it is never hidden behind the inert top layer
	const openModal = document.querySelector<HTMLDialogElement>('dialog:modal');
	if (openModal) {
		const modalStatus = openModal.querySelector<HTMLElement>('.modal-status');
		if (modalStatus) {
			const baseClass = modalStatus.classList.contains('drawer-status')
				? 'status-banner modal-status drawer-status'
				: 'status-banner modal-status';
			modalStatus.textContent = message;
			modalStatus.className = `${baseClass} status-${kind === 'error' ? 'error' : 'ok'}`;
			modalStatus.hidden = false;
		}
		announce(message, kind === 'error' ? 'high' : 'normal');
		return;
	}

	const region = document.getElementById('toast-region');
	if (!region) {
		announce(message, kind === 'error' ? 'high' : 'normal');
		return;
	}

	const toast = el('div', {
		className: `toast toast-${kind}`,
	});
	const textSpan = el('span', { className: 'toast-text' }, [message]);
	const closeBtn = el('button', {
		type: 'button',
		className: 'toast-close',
		'aria-label': 'Dismiss notification',
	}, ['\u00d7']);

	let timer: number | undefined;
	const dismiss = () => {
		if (timer !== undefined) globalThis.clearTimeout(timer);
		toast.remove();
		if (region.childElementCount === 0) {
			try {
				if (typeof region.hidePopover === 'function' && region.matches(':popover-open')) {
					region.hidePopover();
				}
			} catch (_e) {
				// ignore
			}
		}
	};

	closeBtn.addEventListener('click', dismiss);
	toast.append(textSpan, closeBtn);
	region.append(toast);

	try {
		if (typeof region.showPopover === 'function' && !region.matches(':popover-open')) {
			region.showPopover();
		}
	} catch (_e) {
		// fallback renders fixed region
	}

	announce(message, kind === 'error' ? 'high' : 'normal');

	const scheduleDismiss = () => {
		if (kind === 'error') return;
		timer = globalThis.setTimeout(() => {
			if (toast.contains(document.activeElement)) {
				toast.addEventListener('focusout', scheduleDismiss, { once: true });
				return;
			}
			dismiss();
		}, 4500);
	};

	toast.addEventListener('pointerenter', () => {
		if (timer !== undefined) globalThis.clearTimeout(timer);
	});
	toast.addEventListener('pointerleave', scheduleDismiss);
	scheduleDismiss();
}

export interface ConfirmOptions {
	title: string;
	message: string;
	confirmLabel?: string;
	destructive?: boolean;
	checkboxLabel?: string;
}

export function confirmAction(opts: ConfirmOptions): Promise<{ confirmed: boolean; checked: boolean }> {
	const dialog = document.getElementById('confirm-dialog') as HTMLDialogElement | null;
	if (!dialog) {
		return Promise.resolve({ confirmed: false, checked: false });
	}
	const titleEl = document.getElementById('confirm-dialog-title');
	const msgEl = document.getElementById('confirm-dialog-msg');
	const submitBtn = document.getElementById('confirm-submit-btn') as HTMLButtonElement | null;
	const cbWrap = document.getElementById('confirm-checkbox-wrap');
	const cbInput = document.getElementById('confirm-checkbox') as HTMLInputElement | null;
	const cbLabel = document.getElementById('confirm-checkbox-label');

	if (titleEl) titleEl.textContent = opts.title;
	if (msgEl) msgEl.textContent = opts.message;
	if (submitBtn) {
		submitBtn.textContent = opts.confirmLabel || 'Confirm';
		submitBtn.className = opts.destructive === false ? 'btn btn-primary' : 'btn btn-danger';
	}
	if (cbWrap && cbInput && cbLabel) {
		if (opts.checkboxLabel) {
			cbLabel.textContent = opts.checkboxLabel;
			cbInput.checked = false;
			cbWrap.hidden = false;
		} else {
			cbInput.checked = false;
			cbWrap.hidden = true;
		}
	}

	dialog.returnValue = '';
	return new Promise((resolve) => {
		const onClose = () => {
			const confirmed = dialog.returnValue === 'confirm';
			const checked = Boolean(cbInput?.checked);
			dialog.returnValue = '';
			resolve({ confirmed, checked });
		};
		dialog.addEventListener('close', onClose, { once: true });
		dialog.showModal();
	});
}

export function wireDialogHelpers(): void {
	// Wire explicit close buttons inside all dialogs
	for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-dialog-close]')) {
		btn.addEventListener('click', () => {
			const dlg = btn.closest('dialog');
			if (dlg && dlg.open) {
				dlg.returnValue = 'cancel';
				dlg.close();
			}
		});
	}

	// Fallback for <dialog closedby="any"> on browsers without closedBy support (e.g., Safari)
	if (!('closedBy' in HTMLDialogElement.prototype)) {
		const isOutside = (e: PointerEvent, dlg: HTMLDialogElement) => {
			const r = dlg.getBoundingClientRect();
			return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
		};
		for (const dlg of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
			let pressedOutside = false;
			dlg.addEventListener('pointerdown', (e) => {
				pressedOutside = isOutside(e, dlg);
			});
			dlg.addEventListener('pointerup', (e) => {
				if (pressedOutside && isOutside(e, dlg)) {
					dlg.returnValue = '';
					dlg.close();
				}
				pressedOutside = false;
			});
		}
	}
}

export function setupSortableTable(table: HTMLTableElement, statusEl: HTMLElement | null): () => void {
	const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
	const tbody = table.tBodies[0];

	const applySort = (th: HTMLTableCellElement, direction: 'ascending' | 'descending', announceResult: boolean) => {
		if (!tbody || !table.tHead) return;
		const index = th.cellIndex;
		const type = th.dataset.type || 'string';
		const factor = direction === 'ascending' ? 1 : -1;

		for (const header of Array.from(table.tHead.rows[0].cells)) {
			header.removeAttribute('aria-sort');
		}
		th.setAttribute('aria-sort', direction);

		const rows = Array.from(tbody.rows);
		const keyed = rows.map((row) => {
			const cell = row.cells[index];
			const raw = cell?.dataset.value ?? cell?.textContent?.trim() ?? '';
			return { row, num: type === 'number' ? Number(raw) : 0, str: raw };
		});

		keyed.sort((a, b) => {
			if (type === 'number') {
				return factor * (a.num - b.num);
			}
			return factor * collator.compare(a.str, b.str);
		});

		const moveTarget = tbody as unknown as NodeWithOptionalMoveBefore;
		const canMoveBefore = typeof moveTarget.moveBefore === 'function';
		for (const item of keyed) {
			if (canMoveBefore && moveTarget.moveBefore) {
				moveTarget.moveBefore(item.row, null);
			} else {
				tbody.appendChild(item.row);
			}
		}

		if (announceResult && statusEl) {
			const btn = th.querySelector('button');
			const label = btn?.textContent?.trim() || th.textContent?.trim() || 'column';
			statusEl.textContent = `Sorted by ${label}, ${direction}, ${rows.length} rows`;
		}
	};

	const sortByButton = (btn: HTMLElement) => {
		const th = btn.closest('th');
		if (!th) return;
		const nextDir: 'ascending' | 'descending' = th.getAttribute('aria-sort') === 'ascending'
			? 'descending'
			: 'ascending';
		applySort(th, nextDir, true);
	};

	table.addEventListener('command', (evt) => {
		const ce = evt as CommandEvent;
		if (ce.command === '--sort' && ce.source) {
			sortByButton(ce.source);
		}
	});

	if (!('commandForElement' in HTMLButtonElement.prototype)) {
		for (const btn of table.querySelectorAll<HTMLButtonElement>('thead button[command="--sort"]')) {
			btn.addEventListener('click', () => sortByButton(btn));
		}
	}

	return () => {
		const activeTh = table.tHead?.querySelector<HTMLTableCellElement>('th[aria-sort]');
		if (activeTh) {
			const dir = activeTh.getAttribute('aria-sort') === 'ascending' ? 'ascending' : 'descending';
			applySort(activeTh, dir, false);
		}
	};
}

export function setupTabs(container: HTMLElement): { selectTabById: (id: string) => void } {
	const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
	const panels = Array.from(container.querySelectorAll<HTMLElement>('[role="tabpanel"]'));

	const activate = (targetTab: HTMLButtonElement, moveFocus = false) => {
		for (const tab of tabs) {
			const selected = tab === targetTab;
			tab.setAttribute('aria-selected', String(selected));
			tab.tabIndex = selected ? 0 : -1;
		}
		for (const panel of panels) {
			const isMatch = panel.getAttribute('aria-labelledby') === targetTab.id;
			if (isMatch) {
				panel.removeAttribute('hidden');
			} else {
				panel.setAttribute('hidden', 'until-found');
			}
		}
		if (moveFocus) {
			targetTab.focus();
		}
	};

	for (const tab of tabs) {
		tab.addEventListener('click', () => activate(tab, false));
		tab.addEventListener('keydown', (e) => {
			const idx = tabs.indexOf(tab);
			let nextIdx = -1;
			if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
			else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
			else if (e.key === 'Home') nextIdx = 0;
			else if (e.key === 'End') nextIdx = tabs.length - 1;
			if (nextIdx >= 0) {
				e.preventDefault();
				activate(tabs[nextIdx], true);
			}
		});
	}

	// Sync tab selection if browser find-in-page reveals a hidden="until-found" panel
	for (const panel of panels) {
		panel.addEventListener('beforematch', () => {
			const tabId = panel.getAttribute('aria-labelledby');
			const matching = tabs.find((t) => t.id === tabId);
			if (matching) activate(matching, false);
		});
	}

	return {
		selectTabById(id: string) {
			const matching = tabs.find((t) => t.id === id);
			if (matching) activate(matching, false);
		},
	};
}
