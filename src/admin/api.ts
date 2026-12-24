import { normalizeBasePath } from './utils.ts';

export const KNOWN_ERRORS: Record<string, string> = {
	EAUTH: 'Wrong token or expired admin session.',
	ERATELIMIT: 'Too many failed attempts. Wait a moment and try again.',
	EWEBAUTHNIP: 'Passkeys require a hostname (localhost or HTTPS domain), not a raw IP address.',
	EWEBAUTHNINSECURE: 'Passkeys require HTTPS (or localhost). Configure TLS or TRUST_PROXY=true behind a reverse proxy.',
	ECHALLENGEEXPIRED: 'Passkey challenge expired. Please try again.',
	EWEBAUTHNVERIFY: 'Passkey verification failed.',
	ENOPASSKEYS: 'No admin passkeys are registered yet.',
	ELIMIT: 'Maximum number of admin passkeys reached (32). Remove an older passkey first.',
	EEXIST: 'Requested item no longer exists or is already registered.',
	EBUSY: 'Another operation is currently in progress. Please retry in a moment.',
	ETIMEOUT: 'Request timed out. Please try again.',
	EPROTO: 'Invalid request parameters.',
	ETEMPLATEENCRYPTED:
		'Encrypted TiddlyWiki HTML cannot be used as a template. Remove the single-file password and re-export.',
	ETEMPLATEINVALID: 'Unrecognized or corrupt TiddlyWiki HTML/JSON file.',
	ETEMPLATETOOLARGE: 'Template file exceeds the maximum allowed size (32 MiB upload / 25 MiB extracted).',
	ETEMPLATEEMPTY: 'Uploaded template file is empty or contains no tiddlers.',
	EINVALIDDOMAIN: 'Invalid custom domain. Enter a valid hostname (e.g. notes.example.com) without paths or wildcards.',
	EDOMAINCONFLICT: 'That custom domain is already assigned to another wiki.',
	EADMINHOSTCONFLICT: 'That hostname is used by the Admin UI and cannot be assigned to a notebook.',
};

export interface AdminAuthState {
	bearerToken: string | null;
	adminToken: string | null;
	passkeyLabel: string | null;
	sessionExpiresAt: number | null;
}

export class AdminApiClient {
	readonly basePath: string;
	auth: AdminAuthState = {
		bearerToken: null,
		adminToken: null,
		passkeyLabel: null,
		sessionExpiresAt: null,
	};
	onSessionExpired?: (message: string) => void;
	onError?: (message: string) => void;

	constructor(basePath: string) {
		this.basePath = normalizeBasePath(basePath);
	}

	get apiUrl(): string {
		return `${this.basePath}/api/admin/rpc`;
	}

	get backupUrl(): string {
		return `${this.basePath}/api/admin/backup`;
	}

	get templatesUrl(): string {
		return `${this.basePath}/api/admin/templates`;
	}

	clearAuth(): void {
		this.auth = {
			bearerToken: null,
			adminToken: null,
			passkeyLabel: null,
			sessionExpiresAt: null,
		};
	}

	setAdminToken(token: string): void {
		this.auth = {
			bearerToken: null,
			adminToken: token,
			passkeyLabel: null,
			sessionExpiresAt: null,
		};
	}

	setBearerSession(bearerToken: string, label: string | null, expiresAt: number | null): void {
		this.auth = {
			bearerToken,
			adminToken: null,
			passkeyLabel: label,
			sessionExpiresAt: expiresAt,
		};
	}

	async publicReq(data: Record<string, unknown>): Promise<Response> {
		return await fetch(this.apiUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ tiddlypwa: 1, ...data }),
		});
	}

	async rpc<T = Record<string, unknown>>(
		op: string,
		params: Record<string, unknown> = {},
	): Promise<T | null> {
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		const payload: Record<string, unknown> = { tiddlypwa: 1, op, ...params };
		if (this.auth.bearerToken) {
			headers['Authorization'] = `Bearer ${this.auth.bearerToken}`;
		} else {
			payload.atoken = this.auth.adminToken ?? '';
		}

		let resp: Response;
		try {
			resp = await fetch(this.apiUrl, {
				method: 'POST',
				headers,
				body: JSON.stringify(payload),
			});
		} catch (_e) {
			this.onError?.('Network error contacting sync server.');
			return null;
		}

		if (!resp.ok) {
			const errCode = await resp.json().then((j) => (j && typeof j.error === 'string' ? j.error : null)).catch(() =>
				null
			);
			const msg = (errCode && KNOWN_ERRORS[errCode]) || errCode || `Server returned error ${resp.status}.`;
			if (resp.status === 401 && this.auth.bearerToken) {
				this.clearAuth();
				this.onSessionExpired?.('Admin session expired. Sign in again.');
				return null;
			}
			this.onError?.(msg);
			return null;
		}

		return (await resp.json()) as T;
	}

	async downloadBackup(): Promise<{ blob: Blob; filename: string; sha256: string; sizeBytes: number } | null> {
		const headers: Record<string, string> = {};
		let body: string | undefined;
		if (this.auth.bearerToken) {
			headers['Authorization'] = `Bearer ${this.auth.bearerToken}`;
		} else {
			headers['Content-Type'] = 'application/json';
			body = JSON.stringify({ atoken: this.auth.adminToken ?? '' });
		}

		let resp: Response;
		try {
			resp = await fetch(this.backupUrl, { method: 'POST', headers, body });
		} catch (_e) {
			this.onError?.('Network error downloading backup.');
			return null;
		}

		if (!resp.ok) {
			const errCode = await resp.json().then((j) => (j && typeof j.error === 'string' ? j.error : null)).catch(() =>
				null
			);
			const msg = (errCode && KNOWN_ERRORS[errCode]) || errCode || `Backup failed with status ${resp.status}.`;
			if (resp.status === 401 && this.auth.bearerToken) {
				this.clearAuth();
				this.onSessionExpired?.('Admin session expired. Sign in again.');
				return null;
			}
			this.onError?.(msg);
			return null;
		}

		const blob = await resp.blob();
		const sha256 = resp.headers.get('x-backup-sha256') || '';
		const disp = resp.headers.get('content-disposition') || '';
		const match = disp.match(/filename="([^"]+)"/);
		const filename = match?.[1] || 'tiddlypwa-backup.db';
		return { blob, filename, sha256, sizeBytes: blob.size };
	}

	async uploadTemplate<T = Record<string, unknown>>(formData: FormData): Promise<T | null> {
		const headers: Record<string, string> = {};
		if (this.auth.bearerToken) {
			headers['Authorization'] = `Bearer ${this.auth.bearerToken}`;
		} else {
			headers['X-Admin-Token'] = this.auth.adminToken ?? '';
		}

		let resp: Response;
		try {
			resp = await fetch(this.templatesUrl, {
				method: 'POST',
				headers,
				body: formData,
			});
		} catch (_e) {
			this.onError?.('Network error uploading template.');
			return null;
		}

		if (!resp.ok) {
			const errPayload = await resp.json().catch(() => null) as { error?: string; message?: string } | null;
			const errCode = typeof errPayload?.error === 'string' ? errPayload.error : null;
			const msg = (typeof errPayload?.message === 'string' && errPayload.message) ||
				(errCode && KNOWN_ERRORS[errCode]) ||
				errCode ||
				`Upload failed with status ${resp.status}.`;
			if (resp.status === 401 && this.auth.bearerToken) {
				this.clearAuth();
				this.onSessionExpired?.('Admin session expired. Sign in again.');
				return null;
			}
			this.onError?.(msg);
			return null;
		}

		return (await resp.json()) as T;
	}
}
