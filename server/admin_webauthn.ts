import { createHash } from 'node:crypto';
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
import {
	hostMatchesConfigured,
	isIpHostname as isIpHostnameProxy,
	normalizeAdminHost,
	normalizeRateLimitIp,
	type ProxyConfig,
	resolveClientIpFromHeaders,
	resolveRequestMeta,
} from './proxy.ts';

export const ADMIN_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
export const ADMIN_SESSION_MAX_LIFETIME_MS = 8 * 60 * 60 * 1000;
const ADMIN_SESSION_MAX = 64;
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
export const CHALLENGE_MAX = 256;
export const CHALLENGE_MAX_PER_IP = 8;
const MAX_PASSKEY_LABEL_LEN = 80;
const ADMIN_USER_ID_CONFIG_KEY = 'admin_webauthn_user_id';

function hashSessionToken(token: string): string {
	return createHash('sha256').update(token, 'utf8').digest('hex');
}

type ChallengeEntry = {
	challenge: string;
	kind: 'reg' | 'auth';
	rpID: string;
	expectedOrigin: string;
	clientIpKey: string;
	expiresAt: number;
};

type SessionEntry = {
	credId: string;
	expiresAt: number;
	absoluteExpiresAt: number;
};

export function isIpHostname(hostname: string): boolean {
	return isIpHostnameProxy(hostname);
}

export type WebAuthnContextError = 'EWEBAUTHNIP' | 'EWEBAUTHNINSECURE' | 'EPROTO';

export function resolveWebAuthnContext(
	req: Request,
	trustProxyOrConfig: boolean | ProxyConfig,
	trustProxyHops = 1,
	info?: { remoteAddr?: { hostname?: string } },
	adminHost?: string | null,
): { ok: true; rpID: string; expectedOrigin: string } | { ok: false; error: WebAuthnContextError } {
	try {
		new URL(req.url);
	} catch (_e) {
		return { ok: false, error: 'EPROTO' };
	}

	const config: ProxyConfig = typeof trustProxyOrConfig === 'boolean'
		? { trustProxy: trustProxyOrConfig, trustProxyHops }
		: trustProxyOrConfig;
	const meta = resolveRequestMeta(req, config, info);
	if (meta.hostInvalid || meta.protoInvalid || !meta.hostname || !meta.origin) {
		return { ok: false, error: 'EPROTO' };
	}

	const rawAdminHost = typeof adminHost === 'string' ? adminHost.trim() : '';
	if (rawAdminHost) {
		const normalizedAdminHost = normalizeAdminHost(rawAdminHost);
		if (!normalizedAdminHost) {
			return { ok: false, error: 'EPROTO' };
		}
		if (!hostMatchesConfigured(meta, normalizedAdminHost)) {
			return { ok: false, error: 'EPROTO' };
		}
		const adminHostHostname = new URL(`https://${normalizedAdminHost}`).hostname.toLowerCase();
		if (isIpHostname(adminHostHostname)) {
			return { ok: false, error: 'EWEBAUTHNIP' };
		}
		if (
			meta.proto !== 'https' &&
			adminHostHostname !== 'localhost' &&
			!adminHostHostname.endsWith('.localhost')
		) {
			return { ok: false, error: 'EWEBAUTHNINSECURE' };
		}
		return {
			ok: true,
			rpID: adminHostHostname,
			expectedOrigin: `${meta.proto}://${normalizedAdminHost}`,
		};
	}

	const hostname = meta.hostname;
	if (isIpHostname(hostname)) {
		return { ok: false, error: 'EWEBAUTHNIP' };
	}
	if (meta.proto !== 'https' && hostname !== 'localhost' && !hostname.endsWith('.localhost')) {
		return { ok: false, error: 'EWEBAUTHNINSECURE' };
	}

	return {
		ok: true,
		rpID: hostname,
		expectedOrigin: meta.origin,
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
		const tokenHash = hashSessionToken(bearerToken);
		const absoluteExpiresAt = nowMs + this.#maxLifetimeMs;
		const expiresAt = Math.min(nowMs + this.#idleTtlMs, absoluteExpiresAt);
		this.#sessions.set(tokenHash, { credId, expiresAt, absoluteExpiresAt });
		return { bearerToken, expiresAt };
	}

	verifyAndTouch(token: string, nowMs = Date.now()): boolean {
		const tokenHash = hashSessionToken(token);
		const entry = this.#sessions.get(tokenHash);
		if (!entry) return false;
		if (entry.expiresAt <= nowMs || entry.absoluteExpiresAt <= nowMs) {
			this.#sessions.delete(tokenHash);
			return false;
		}
		entry.expiresAt = Math.min(nowMs + this.#idleTtlMs, entry.absoluteExpiresAt);
		return true;
	}

	revokeSession(token: string): boolean {
		return this.#sessions.delete(hashSessionToken(token));
	}

	revokeByCredId(credId: string): number {
		let count = 0;
		for (const [tokenHash, entry] of this.#sessions) {
			if (entry.credId === credId) {
				this.#sessions.delete(tokenHash);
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
		const tokenHash = hashSessionToken(token);
		const entry = this.#sessions.get(tokenHash);
		if (!entry) return null;
		if (entry.expiresAt <= nowMs || entry.absoluteExpiresAt <= nowMs) {
			this.#sessions.delete(tokenHash);
			return null;
		}
		return { expiresAt: entry.expiresAt, absoluteExpiresAt: entry.absoluteExpiresAt };
	}

	revokeAllSessions(exceptToken?: string | null): number {
		const exceptHash = exceptToken ? hashSessionToken(exceptToken) : null;
		let count = 0;
		for (const tokenHash of [...this.#sessions.keys()]) {
			if (exceptHash && tokenHash === exceptHash) continue;
			this.#sessions.delete(tokenHash);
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

	#resolveChallengeIpKey(
		req: Request,
		trustProxyOrConfig: boolean | ProxyConfig,
		trustProxyHops: number,
		info?: { remoteAddr?: { hostname?: string } },
		clientIp?: string,
	): string {
		let rawIp = typeof clientIp === 'string' ? clientIp.trim() : '';
		if (!rawIp) {
			const config: ProxyConfig = typeof trustProxyOrConfig === 'boolean'
				? { trustProxy: trustProxyOrConfig, trustProxyHops }
				: trustProxyOrConfig;
			rawIp = resolveClientIpFromHeaders(
				req.headers,
				Boolean(config.trustProxy),
				info,
				config.trustProxyHops ?? trustProxyHops,
				{ proxyMode: config.proxyMode, trustedProxyIps: config.trustedProxyIps },
			).ip;
		}
		return normalizeRateLimitIp(rawIp) || (rawIp === 'local' ? 'local' : 'invalid');
	}

	#hasChallengeCapacity(kind: 'reg' | 'auth', clientIpKey: string, nowMs = Date.now()): boolean {
		const map = this.#challengeMap(kind);
		this.#pruneChallenges(map, nowMs);
		if (map.size >= CHALLENGE_MAX) return false;
		let ipCount = 0;
		for (const existing of map.values()) {
			if (existing.clientIpKey === clientIpKey) {
				ipCount++;
				if (ipCount >= CHALLENGE_MAX_PER_IP) return false;
			}
		}
		return true;
	}

	#storeChallenge(entry: Omit<ChallengeEntry, 'expiresAt'>, nowMs = Date.now()): string | null {
		const map = this.#challengeMap(entry.kind);
		if (!this.#hasChallengeCapacity(entry.kind, entry.clientIpKey, nowMs)) {
			return null;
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
		trustProxyOrConfig: boolean | ProxyConfig,
		trustProxyHops = 1,
		info?: { remoteAddr?: { hostname?: string } },
		adminHost?: string | null,
		clientIp?: string,
	): Promise<
		| { ok: true; challengeId: string; options: Awaited<ReturnType<typeof generateRegistrationOptions>> }
		| { ok: false; error: WebAuthnContextError | 'ERATELIMIT'; status: number }
	> {
		const webauthnCtx = resolveWebAuthnContext(req, trustProxyOrConfig, trustProxyHops, info, adminHost);
		if (!webauthnCtx.ok) {
			return { ok: false, error: webauthnCtx.error, status: 400 };
		}
		const clientIpKey = this.#resolveChallengeIpKey(req, trustProxyOrConfig, trustProxyHops, info, clientIp);
		if (!this.#hasChallengeCapacity('reg', clientIpKey)) {
			return { ok: false, error: 'ERATELIMIT', status: 429 };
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
			clientIpKey,
		});
		if (!challengeId) {
			return { ok: false, error: 'ERATELIMIT', status: 429 };
		}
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
		trustProxyOrConfig: boolean | ProxyConfig,
		trustProxyHops = 1,
		info?: { remoteAddr?: { hostname?: string } },
		adminHost?: string | null,
		clientIp?: string,
	): Promise<
		| { ok: true; challengeId: string; options: Awaited<ReturnType<typeof generateAuthenticationOptions>> }
		| { ok: false; error: WebAuthnContextError | 'ENOPASSKEYS' | 'ERATELIMIT'; status: number }
	> {
		const webauthnCtx = resolveWebAuthnContext(req, trustProxyOrConfig, trustProxyHops, info, adminHost);
		if (!webauthnCtx.ok) {
			return { ok: false, error: webauthnCtx.error, status: 400 };
		}
		const passkeys = db.listAdminPasskeys();
		if (passkeys.length === 0) {
			return { ok: false, error: 'ENOPASSKEYS', status: 404 };
		}
		const clientIpKey = this.#resolveChallengeIpKey(req, trustProxyOrConfig, trustProxyHops, info, clientIp);
		if (!this.#hasChallengeCapacity('auth', clientIpKey)) {
			return { ok: false, error: 'ERATELIMIT', status: 429 };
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
			clientIpKey,
		});
		if (!challengeId) {
			return { ok: false, error: 'ERATELIMIT', status: 429 };
		}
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
