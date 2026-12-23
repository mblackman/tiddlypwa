export * from './pure.ts';
import { formatDate, formatRelativeTime } from './pure.ts';

export async function copyText(text: string): Promise<boolean> {
	try {
		if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch (_e) {
		// fall through
	}
	try {
		const ta = document.createElement('textarea');
		ta.value = text;
		ta.setAttribute('readonly', '');
		ta.className = 'visually-hidden';
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand('copy');
		ta.remove();
		return ok;
	} catch (_e) {
		return false;
	}
}

export function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	attrs?: Record<string, string | boolean | null | undefined>,
	children?: Array<Node | string | null | undefined>,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (attrs) {
		for (const [k, v] of Object.entries(attrs)) {
			if (v === undefined || v === null || v === false) continue;
			if (v === true) {
				node.setAttribute(k, '');
			} else if (k === 'className') {
				node.className = v;
			} else {
				node.setAttribute(k, v);
			}
		}
	}
	if (children) {
		for (const child of children) {
			if (child === null || child === undefined) continue;
			node.append(typeof child === 'string' ? document.createTextNode(child) : child);
		}
	}
	return node;
}

export function createTimeEl(ts: number | null | undefined, relative = true): HTMLElement {
	if (!ts) return el('span', { className: 'muted' }, ['Never']);
	const iso = new Date(ts).toISOString();
	const full = formatDate(ts);
	const label = relative ? formatRelativeTime(ts) : full;
	return el('time', { datetime: iso, title: full }, [label]);
}
