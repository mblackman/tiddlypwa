import {
	type AuthenticationResponseJSON,
	type AuthenticatorTransportFuture,
	generateAuthenticationOptions,
	generateRegistrationOptions,
	type RegistrationResponseJSON,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { decodeBase64Url, encodeBase64Url } from '@std/encoding/base64url';
import type { Datastore } from './data.d.ts';

export const ADMIN_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
export const ADMIN_SESSION_MAX_LIFETIME_MS = 8 * 60 * 60 * 1000;
const ADMIN_SESSION_MAX = 64;
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const CHALLENGE_MAX = 64;
const MAX_PASSKEY_LABEL_LEN = 80;
const ADMIN_USER_ID_CONFIG_KEY = 'admin_webauthn_user_id';

type ChallengeEntry = {
	challenge: string;
	kind: 'reg' | 'auth';
	rpID: string;
	expectedOrigin: string;
	expiresAt: number;
};

type SessionEntry = {
	credId: string;
	expiresAt: number;
	absoluteExpiresAt: number;
};

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const UNSAFE_HOST_CHARS_RE = /[\s@/?#\\]/;

export function isIpHostname(hostname: string): boolean {
	const h = hostname.trim();
	if (!h) return true;
	if (h.startsWith('[') || h.includes(':')) return true;
	if (IPV4_RE.test(h)) return true;
	return false;
}

export type WebAuthnContextError = 'EWEBAUTHNIP' | 'EWEBAUTHNINSECURE' | 'EPROTO';

function rightmostHeaderToken(raw: string | null): string | null {
	if (!raw) return null;
	const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
	return parts.length > 0 ? parts[parts.length - 1] : null;
}

export function resolveWebAuthnContext(
	req: Request,
	trustProxy: boolean,
): { ok: true; rpID: string; expectedOrigin: string } | { ok: false; error: WebAuthnContextError } {
	let url: URL;
	try {
		url = new URL(req.url);
	} catch (_e) {
		return { ok: false, error: 'EPROTO' };
	}

	let hostHeader = req.headers.get('host')?.trim() || url.host;
	let proto = url.protocol.replace(/:$/, '').toLowerCase();
	if (trustProxy) {
		const xfHost = rightmostHeaderToken(req.headers.get('x-forwarded-host'));
		if (xfHost) hostHeader = xfHost;
		const xfProto = rightmostHeaderToken(req.headers.get('x-forwarded-proto'))?.toLowerCase();
		if (xfProto === 'https' || xfProto === 'http') proto = xfProto;
	}

	if (!hostHeader || UNSAFE_HOST_CHARS_RE.test(hostHeader) || (proto !== 'https' && proto !== 'http')) {
		return { ok: false, error: 'EPROTO' };
	}

	let effectiveUrl: URL;
	try {
		effectiveUrl = new URL(`${proto}://${hostHeader}`);
	} catch (_e) {
		return { ok: false, error: 'EPROTO' };
	}

	if (
		effectiveUrl.username !== '' ||
		effectiveUrl.password !== '' ||
		effectiveUrl.pathname !== '/' ||
		effectiveUrl.search !== '' ||
		effectiveUrl.hash !== ''
	) {
		return { ok: false, error: 'EPROTO' };
	}

	const hostname = effectiveUrl.hostname.toLowerCase();
	if (isIpHostname(hostname)) {
		return { ok: false, error: 'EWEBAUTHNIP' };
	}
	if (proto !== 'https' && hostname !== 'localhost' && !hostname.endsWith('.localhost')) {
		return { ok: false, error: 'EWEBAUTHNINSECURE' };
	}

	return {
		ok: true,
		rpID: hostname,
		expectedOrigin: effectiveUrl.origin,
	};
}

export function parseBearerToken(headers: Headers): string | null {
	const auth = headers.get('authorization')?.trim();
	if (!auth) return null;
	if (!auth.toLowerCase().startsWith('bearer ')) return null;
	const token = auth.slice(7).trim();
	if (!token || token.length > 256) return null;
	return token;
}

export function parseTransports(raw?: string | null): AuthenticatorTransportFuture[] | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return undefined;
		const list = parsed.filter((x): x is AuthenticatorTransportFuture => typeof x === 'string' && x.length > 0);
		return list.length > 0 ? list : undefined;
	} catch (_e) {
		return undefined;
	}
}

export class AdminSessionStore {
	#sessions: Map<string, SessionEntry> = new Map();
	#idleTtlMs: number;
	#maxLifetimeMs: number;

	constructor(idleTtlMs = ADMIN_SESSION_IDLE_TTL_MS, maxLifetimeMs = ADMIN_SESSION_MAX_LIFETIME_MS) {
		this.#idleTtlMs = idleTtlMs;
		this.#maxLifetimeMs = maxLifetimeMs;
	}

	#prune(nowMs: number): void {
		for (const [k, v] of this.#sessions) {
			if (v.expiresAt <= nowMs || v.absoluteExpiresAt <= nowMs) this.#sessions.delete(k);
		}
	}

	mintSession(credId: string, nowMs = Date.now()): { bearerToken: string; expiresAt: number } {
		this.#prune(nowMs);
		if (this.#sessions.size >= ADMIN_SESSION_MAX) {
			const oldest = this.#sessions.keys().next().value;
			if (oldest !== undefined) this.#sessions.delete(oldest);
		}
		const bearerToken = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
		const absoluteExpiresAt = nowMs + this.#maxLifetimeMs;
		const expiresAt = Math.min(nowMs + this.#idleTtlMs, absoluteExpiresAt);
		this.#sessions.set(bearerToken, { credId, expiresAt, absoluteExpiresAt });
		return { bearerToken, expiresAt };
	}

	verifyAndTouch(token: string, nowMs = Date.now()): boolean {
		const entry = this.#sessions.get(token);
		if (!entry) return false;
		if (entry.expiresAt <= nowMs || entry.absoluteExpiresAt <= nowMs) {
			this.#sessions.delete(token);
			return false;
		}
		entry.expiresAt = Math.min(nowMs + this.#idleTtlMs, entry.absoluteExpiresAt);
		return true;
	}

	revokeSession(token: string): boolean {
		return this.#sessions.delete(token);
	}

	revokeByCredId(credId: string): number {
		let count = 0;
		for (const [token, entry] of this.#sessions) {
			if (entry.credId === credId) {
				this.#sessions.delete(token);
				count++;
			}
		}
		return count;
	}

	getActiveSessionCount(nowMs = Date.now()): number {
		this.#prune(nowMs);
		return this.#sessions.size;
	}

	getSessionExpiry(token: string, nowMs = Date.now()): { expiresAt: number; absoluteExpiresAt: number } | null {
		const entry = this.#sessions.get(token);
		if (!entry) return null;
		if (entry.expiresAt <= nowMs || entry.absoluteExpiresAt <= nowMs) {
			this.#sessions.delete(token);
			return null;
		}
		return { expiresAt: entry.expiresAt, absoluteExpiresAt: entry.absoluteExpiresAt };
	}

	revokeAllSessions(exceptToken?: string | null): number {
		let count = 0;
		for (const token of [...this.#sessions.keys()]) {
			if (exceptToken && token === exceptToken) continue;
			this.#sessions.delete(token);
			count++;
		}
		return count;
	}

	clear(): void {
		this.#sessions.clear();
	}
}

export class AdminWebAuthnManager {
	#regChallenges: Map<string, ChallengeEntry> = new Map();
	#authChallenges: Map<string, ChallengeEntry> = new Map();
	#sessions: AdminSessionStore;

	constructor(sessionStore = new AdminSessionStore()) {
		this.#sessions = sessionStore;
	}

	get sessions(): AdminSessionStore {
		return this.#sessions;
	}

	#challengeMap(kind: 'reg' | 'auth'): Map<string, ChallengeEntry> {
		return kind === 'reg' ? this.#regChallenges : this.#authChallenges;
	}

	#pruneChallenges(map: Map<string, ChallengeEntry>, nowMs: number): void {
		for (const [k, v] of map) {
			if (v.expiresAt <= nowMs) map.delete(k);
		}
	}

	#storeChallenge(entry: Omit<ChallengeEntry, 'expiresAt'>, nowMs = Date.now()): string {
		const map = this.#challengeMap(entry.kind);
		this.#pruneChallenges(map, nowMs);
		if (map.size >= CHALLENGE_MAX) {
			const oldest = map.keys().next().value;
			if (oldest !== undefined) map.delete(oldest);
		}
		const challengeId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(18)));
		map.set(challengeId, {
			...entry,
			expiresAt: nowMs + CHALLENGE_TTL_MS,
		});
		return challengeId;
	}

	#consumeChallenge(challengeId: string, expectedKind: 'reg' | 'auth', nowMs = Date.now()): ChallengeEntry | null {
		const map = this.#challengeMap(expectedKind);
		const entry = map.get(challengeId);
		if (!entry) return null;
		map.delete(challengeId);
		if (entry.kind !== expectedKind || entry.expiresAt <= nowMs) return null;
		return entry;
	}

	getAdminUserIdB64Url(db: Datastore): string {
		return encodeBase64Url(this.#getOrCreateAdminUserId(db));
	}

	#getOrCreateAdminUserId(db: Datastore): Uint8Array<ArrayBuffer> {
		const stored = db.getServerConfig(ADMIN_USER_ID_CONFIG_KEY);
		if (stored) {
			try {
				const decoded = decodeBase64Url(stored);
				if (decoded.length >= 16) {
					const out = new Uint8Array(new ArrayBuffer(decoded.length));
					out.set(decoded);
					return out;
				}
			} catch (_e) {
				// Fall through to regenerate
			}
		}
		const fresh = new Uint8Array(new ArrayBuffer(32));
		crypto.getRandomValues(fresh);
		db.setServerConfig(ADMIN_USER_ID_CONFIG_KEY, encodeBase64Url(fresh));
		return fresh;
	}

	async createRegistrationOptions(
		db: Datastore,
		req: Request,
		trustProxy: boolean,
	): Promise<
		| { ok: true; challengeId: string; options: Awaited<ReturnType<typeof generateRegistrationOptions>> }
		| { ok: false; error: WebAuthnContextError; status: number }
	> {
		const webauthnCtx = resolveWebAuthnContext(req, trustProxy);
		if (!webauthnCtx.ok) {
			return { ok: false, error: webauthnCtx.error, status: 400 };
		}
		const existing = db.listAdminPasskeys();
		const options = await generateRegistrationOptions({
			rpName: 'TiddlyPWA Admin',
			rpID: webauthnCtx.rpID,
			userID: this.#getOrCreateAdminUserId(db),
			userName: 'admin',
			userDisplayName: 'TiddlyPWA Admin',
			attestationType: 'none',
			excludeCredentials: existing.map((p) => ({
				id: p.cred_id,
				transports: parseTransports(p.transports),
			})),
			authenticatorSelection: {
				residentKey: 'preferred',
				userVerification: 'required',
			},
		});
		const challengeId = this.#storeChallenge({
			challenge: options.challenge,
			kind: 'reg',
			rpID: webauthnCtx.rpID,
			expectedOrigin: webauthnCtx.expectedOrigin,
		});
		return { ok: true, challengeId, options };
	}

	async verifyAndSaveRegistration(
		db: Datastore,
		challengeId: string,
		response: RegistrationResponseJSON,
		rawLabel?: string,
	): Promise<
		| { ok: true; credId: string; label: string; createdAt: number }
		| { ok: false; error: string; status: number }
	> {
		const entry = this.#consumeChallenge(challengeId, 'reg');
		if (!entry) {
			return { ok: false, error: 'ECHALLENGEEXPIRED', status: 400 };
		}
		let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
		try {
			verification = await verifyRegistrationResponse({
				response,
				expectedChallenge: entry.challenge,
				expectedOrigin: entry.expectedOrigin,
				expectedRPID: entry.rpID,
				requireUserVerification: true,
			});
		} catch (_e) {
			return { ok: false, error: 'EWEBAUTHNVERIFY', status: 400 };
		}
		if (!verification.verified || !verification.registrationInfo) {
			return { ok: false, error: 'EWEBAUTHNVERIFY', status: 400 };
		}
		const { credential } = verification.registrationInfo;
		const label = (typeof rawLabel === 'string' ? rawLabel.trim() : '').slice(0, MAX_PASSKEY_LABEL_LEN) ||
			'Admin Passkey';
		const now = Date.now();
		const transportsJson = Array.isArray(credential.transports) && credential.transports.length > 0
			? JSON.stringify(credential.transports)
			: null;
		const added = db.addAdminPasskey({
			cred_id: credential.id,
			public_key: new Uint8Array(credential.publicKey),
			sign_count: credential.counter,
			transports: transportsJson,
			label,
			created_at: now,
			last_used_at: now,
		});
		if (!added.ok) {
			return {
				ok: false,
				error: added.reason === 'limit' ? 'ELIMIT' : 'EEXIST',
				status: added.reason === 'limit' ? 429 : 409,
			};
		}
		return { ok: true, credId: credential.id, label, createdAt: now };
	}

	async createAuthenticationOptions(
		db: Datastore,
		req: Request,
		trustProxy: boolean,
	): Promise<
		| { ok: true; challengeId: string; options: Awaited<ReturnType<typeof generateAuthenticationOptions>> }
		| { ok: false; error: WebAuthnContextError | 'ENOPASSKEYS'; status: number }
	> {
		const webauthnCtx = resolveWebAuthnContext(req, trustProxy);
		if (!webauthnCtx.ok) {
			return { ok: false, error: webauthnCtx.error, status: 400 };
		}
		const passkeys = db.listAdminPasskeys();
		if (passkeys.length === 0) {
			return { ok: false, error: 'ENOPASSKEYS', status: 404 };
		}
		const options = await generateAuthenticationOptions({
			rpID: webauthnCtx.rpID,
			userVerification: 'required',
			allowCredentials: passkeys.map((p) => ({
				id: p.cred_id,
				transports: parseTransports(p.transports),
			})),
		});
		const challengeId = this.#storeChallenge({
			challenge: options.challenge,
			kind: 'auth',
			rpID: webauthnCtx.rpID,
			expectedOrigin: webauthnCtx.expectedOrigin,
		});
		return { ok: true, challengeId, options };
	}

	async verifyAuthentication(
		db: Datastore,
		challengeId: string,
		response: AuthenticationResponseJSON,
		nowMs = Date.now(),
	): Promise<
		| { ok: true; bearerToken: string; expiresAt: number; label: string }
		| { ok: false; error: string; status: number }
	> {
		const entry = this.#consumeChallenge(challengeId, 'auth', nowMs);
		if (!entry) {
			return { ok: false, error: 'ECHALLENGEEXPIRED', status: 400 };
		}
		const credId = typeof response?.id === 'string' ? response.id : '';
		if (!credId) {
			return { ok: false, error: 'EAUTH', status: 401 };
		}
		const stored = db.getAdminPasskey(credId);
		if (!stored) {
			return { ok: false, error: 'EAUTH', status: 401 };
		}
		let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
		try {
			verification = await verifyAuthenticationResponse({
				response,
				expectedChallenge: entry.challenge,
				expectedOrigin: entry.expectedOrigin,
				expectedRPID: entry.rpID,
				requireUserVerification: true,
				credential: {
					id: stored.cred_id,
					publicKey: new Uint8Array(stored.public_key),
					counter: stored.sign_count,
					transports: parseTransports(stored.transports),
				},
			});
		} catch (_e) {
			return { ok: false, error: 'EAUTH', status: 401 };
		}
		if (!verification.verified) {
			return { ok: false, error: 'EAUTH', status: 401 };
		}
		const updated = db.updateAdminPasskeyUsage(stored.cred_id, verification.authenticationInfo.newCounter, nowMs);
		if (!updated) {
			return { ok: false, error: 'EAUTH', status: 401 };
		}
		const { bearerToken, expiresAt } = this.#sessions.mintSession(stored.cred_id, nowMs);
		return { ok: true, bearerToken, expiresAt, label: stored.label };
	}
}
