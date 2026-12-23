export function isIpHost(hostname?: string): boolean {
	const raw = hostname !== undefined ? hostname : (typeof location !== 'undefined' ? location.hostname : '');
	const h = (raw || '').trim();
	return !h || h.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h);
}

export function isValidBase64Url(value: unknown): value is string {
	return typeof value === 'string' &&
		value.length > 0 &&
		value.length % 4 !== 1 &&
		/^[A-Za-z0-9_-]+$/.test(value);
}

export function b64urlToBuf(str: string): Uint8Array<ArrayBuffer> {
	const pad = '='.repeat((4 - (str.length % 4)) % 4);
	const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
	const bin = atob(b64);
	const out = new Uint8Array(new ArrayBuffer(bin.length));
	for (let i = 0; i < bin.length; i++) {
		out[i] = bin.charCodeAt(i);
	}
	return out;
}

export function bufToB64url(buf: ArrayBuffer | ArrayBufferView): string {
	const bytes = buf instanceof Uint8Array
		? buf
		: (ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf));
	let bin = '';
	for (let i = 0; i < bytes.length; i++) {
		bin += String.fromCharCode(bytes[i]);
	}
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function formatBytes(bytes: number | null | undefined): string {
	if (!bytes) return '0 B';
	const sizes = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
	const i = Math.floor(Math.log(bytes) / Math.log(1024));
	if (i <= 0) return `${Math.round(bytes)} B`;
	if (i >= sizes.length) return 'too much';
	return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${sizes[i]}`;
}

export function formatDate(ts: number | null | undefined): string {
	if (!ts) return '-';
	try {
		return new Date(ts).toLocaleString();
	} catch (_e) {
		return String(ts);
	}
}

const rtf = typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function'
	? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' })
	: null;

export function formatRelativeTime(ts: number | null | undefined, nowMs = Date.now()): string {
	if (!ts) return 'Never';
	const diffSec = Math.round((ts - nowMs) / 1000);
	const absSec = Math.abs(diffSec);
	if (absSec < 45) return diffSec <= 0 ? 'just now' : 'in a few sec';
	if (!rtf) return formatDate(ts);
	if (absSec < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
	if (absSec < 86_400) return rtf.format(Math.round(diffSec / 3600), 'hour');
	if (absSec < 86_400 * 30) return rtf.format(Math.round(diffSec / 86_400), 'day');
	if (absSec < 86_400 * 365) return rtf.format(Math.round(diffSec / (86_400 * 30)), 'month');
	return rtf.format(Math.round(diffSec / (86_400 * 365)), 'year');
}

export function formatDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const days = Math.floor(totalSec / 86_400);
	const hours = Math.floor((totalSec % 86_400) / 3600);
	const mins = Math.floor((totalSec % 3600) / 60);
	const secs = totalSec % 60;
	if (days > 0) return `${days}d ${hours}h ${mins}m`;
	if (hours > 0) return `${hours}h ${mins}m`;
	if (mins > 0) return `${mins}m ${secs}s`;
	return `${secs}s`;
}

export function maskToken(token: string): string {
	if (token.length <= 14) return token;
	return `${token.slice(0, 8)}...${token.slice(-4)}`;
}

export function normalizeBasePath(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, '');
	if (!trimmed) return '';
	return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function wikiLaunchUrl(
	origin: string,
	basePath: string,
	token: string,
	opts?: { ticket?: string; safe?: boolean },
): string {
	const bp = normalizeBasePath(basePath);
	const halftoken = token.slice(0, Math.floor(token.length / 2));
	const query = opts?.safe ? '?safe=1' : '';
	const ticketPart = opts?.ticket ? `&ticket=${encodeURIComponent(opts.ticket)}` : '';
	return `${origin.replace(/\/+$/, '')}${bp}/${halftoken}/app.html${query}#token=${token}${ticketPart}`;
}

export function endpointUrl(origin: string, basePath: string): string {
	const bp = normalizeBasePath(basePath);
	return `${origin.replace(/\/+$/, '')}${bp}/tid.dly`;
}
