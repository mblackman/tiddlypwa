import type { AdminApiClient } from './api.ts';
import { KNOWN_ERRORS } from './api.ts';
import { b64urlToBuf, bufToB64url, isIpHost, isValidBase64Url } from './utils.ts';

interface PublicKeyCredentialStaticExt {
	parseCreationOptionsFromJSON?: (options: Record<string, unknown>) => PublicKeyCredentialCreationOptions;
	parseRequestOptionsFromJSON?: (options: Record<string, unknown>) => PublicKeyCredentialRequestOptions;
	getClientCapabilities?: () => Promise<Record<string, boolean>>;
	signalAllAcceptedCredentials?: (opts: {
		rpId: string;
		userId: string;
		allAcceptedCredentialIds: string[];
	}) => Promise<void>;
	signalUnknownCredential?: (opts: {
		rpId: string;
		credentialId: string;
	}) => Promise<void>;
}

function getPkStatic(): PublicKeyCredentialStaticExt | null {
	if (typeof globalThis.PublicKeyCredential === 'undefined') return null;
	return globalThis.PublicKeyCredential as unknown as PublicKeyCredentialStaticExt;
}

export function isWebAuthnBlocked(): { blocked: boolean; reason: string } {
	if (isIpHost()) {
		return {
			blocked: true,
			reason:
				'Passkeys require a hostname (localhost or HTTPS domain). You are accessing via an IP address; use your Admin Token here.',
		};
	}
	if (!globalThis.isSecureContext) {
		return {
			blocked: true,
			reason:
				'Passkeys require HTTPS (or localhost). Access this console over HTTPS to register or sign in with a Passkey.',
		};
	}
	if (typeof globalThis.PublicKeyCredential === 'undefined' || !navigator.credentials) {
		return {
			blocked: true,
			reason: 'WebAuthn Passkeys are not supported in this browser; use your Admin Token instead.',
		};
	}
	return { blocked: false, reason: '' };
}

function decodeCreationOptions(options: Record<string, unknown>): PublicKeyCredentialCreationOptions {
	const pk = getPkStatic();
	if (pk && typeof pk.parseCreationOptionsFromJSON === 'function') {
		try {
			return pk.parseCreationOptionsFromJSON(options);
		} catch (_e) {
			// Fall back to manual Base64URL conversion
		}
	}
	const user = options.user as Record<string, unknown>;
	const exclude = Array.isArray(options.excludeCredentials)
		? (options.excludeCredentials as Array<Record<string, unknown>>).map((c) => ({
			...c,
			id: b64urlToBuf(String(c.id)),
		}))
		: [];
	return {
		...options,
		challenge: b64urlToBuf(String(options.challenge)),
		user: { ...user, id: b64urlToBuf(String(user.id)) },
		excludeCredentials: exclude,
	} as unknown as PublicKeyCredentialCreationOptions;
}

function decodeRequestOptions(options: Record<string, unknown>): PublicKeyCredentialRequestOptions {
	const pk = getPkStatic();
	if (pk && typeof pk.parseRequestOptionsFromJSON === 'function') {
		try {
			return pk.parseRequestOptionsFromJSON(options);
		} catch (_e) {
			// Fall back to manual Base64URL conversion
		}
	}
	const allow = Array.isArray(options.allowCredentials)
		? (options.allowCredentials as Array<Record<string, unknown>>).map((c) => ({
			...c,
			id: b64urlToBuf(String(c.id)),
		}))
		: [];
	return {
		...options,
		challenge: b64urlToBuf(String(options.challenge)),
		allowCredentials: allow,
	} as unknown as PublicKeyCredentialRequestOptions;
}

function encodeRegistrationCredential(cred: PublicKeyCredential): Record<string, unknown> {
	if (typeof cred.toJSON === 'function') {
		try {
			return cred.toJSON() as unknown as Record<string, unknown>;
		} catch (_e) {
			// Fall back to manual encoding
		}
	}
	const resp = cred.response as AuthenticatorAttestationResponse;
	return {
		id: cred.id,
		rawId: bufToB64url(cred.rawId),
		type: cred.type,
		authenticatorAttachment: cred.authenticatorAttachment || undefined,
		clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
		response: {
			clientDataJSON: bufToB64url(resp.clientDataJSON),
			attestationObject: bufToB64url(resp.attestationObject),
			transports: typeof resp.getTransports === 'function' ? resp.getTransports() : undefined,
		},
	};
}

function encodeAuthCredential(cred: PublicKeyCredential): Record<string, unknown> {
	if (typeof cred.toJSON === 'function') {
		try {
			return cred.toJSON() as unknown as Record<string, unknown>;
		} catch (_e) {
			// Fall back to manual encoding
		}
	}
	const resp = cred.response as AuthenticatorAssertionResponse;
	return {
		id: cred.id,
		rawId: bufToB64url(cred.rawId),
		type: cred.type,
		authenticatorAttachment: cred.authenticatorAttachment || undefined,
		clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
		response: {
			clientDataJSON: bufToB64url(resp.clientDataJSON),
			authenticatorData: bufToB64url(resp.authenticatorData),
			signature: bufToB64url(resp.signature),
			userHandle: resp.userHandle ? bufToB64url(resp.userHandle) : undefined,
		},
	};
}

export async function syncAcceptedCredentials(
	rpId: string | null | undefined,
	userId: string | null | undefined,
	credentialIds: string[],
): Promise<void> {
	const pk = getPkStatic();
	if (!pk || typeof pk.signalAllAcceptedCredentials !== 'function') return;
	if (!rpId || !isValidBase64Url(userId) || !credentialIds.every((id) => isValidBase64Url(id))) {
		return;
	}
	try {
		await pk.signalAllAcceptedCredentials({
			rpId,
			userId,
			allAcceptedCredentialIds: credentialIds,
		});
	} catch (err) {
		console.warn('SignalAllAcceptedCredentials sync warning:', err);
	}
}

export async function signalUnknownCredential(
	rpId: string | null | undefined,
	credentialId: string | null | undefined,
): Promise<void> {
	const pk = getPkStatic();
	if (!pk || typeof pk.signalUnknownCredential !== 'function') return;
	if (!rpId || !isValidBase64Url(credentialId)) return;
	try {
		await pk.signalUnknownCredential({ rpId, credentialId });
	} catch (err) {
		console.warn('SignalUnknownCredential sync warning:', err);
	}
}

export async function registerAdminPasskey(
	api: AdminApiClient,
	label: string,
	onMessage: (msg: string, kind?: 'ok' | 'error') => void,
): Promise<boolean> {
	const guard = isWebAuthnBlocked();
	if (guard.blocked) {
		onMessage(guard.reason, 'error');
		return false;
	}

	const optData = await api.rpc<{ challengeId: string; options: Record<string, unknown> }>(
		'admin_passkey_register_options',
	);
	if (!optData) return false;

	const publicKey = decodeCreationOptions(optData.options);
	const serverRpId = typeof (optData.options.rp as Record<string, unknown> | undefined)?.id === 'string'
		? String((optData.options.rp as Record<string, unknown>).id)
		: null;

	let cred: PublicKeyCredential | null = null;
	try {
		cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
	} catch (err) {
		const e = err as Error;
		if (e && e.name === 'InvalidStateError') {
			onMessage('This passkey is already registered.', 'error');
		} else if (e && e.name === 'NotAllowedError') {
			onMessage('Passkey registration cancelled.', 'error');
		} else {
			onMessage(`Passkey error: ${e?.message || String(err)}`, 'error');
		}
		return false;
	}
	if (!cred) return false;

	const encoded = encodeRegistrationCredential(cred);
	const verData = await api.rpc<{ ok: boolean }>('admin_passkey_register_verify', {
		challengeId: optData.challengeId,
		label,
		response: encoded,
	});
	if (!verData) {
		await signalUnknownCredential(serverRpId, typeof encoded.id === 'string' ? encoded.id : null);
		return false;
	}
	return true;
}

export async function authenticateWithPasskey(
	api: AdminApiClient,
	onMessage: (msg: string, kind?: 'ok' | 'error') => void,
): Promise<{ bearerToken: string; expiresAt: number; label: string } | null> {
	const guard = isWebAuthnBlocked();
	if (guard.blocked) {
		onMessage(guard.reason, 'error');
		return null;
	}

	let optResp: Response;
	try {
		optResp = await api.publicReq({ op: 'admin_passkey_auth_options' });
	} catch (_e) {
		onMessage('Network error contacting sync server.', 'error');
		return null;
	}
	if (!optResp.ok) {
		const errCode = await optResp.json().then((j) => (j && typeof j.error === 'string' ? j.error : null)).catch(() =>
			null
		);
		onMessage((errCode && KNOWN_ERRORS[errCode]) || errCode || 'Could not start passkey sign-in.', 'error');
		return null;
	}

	const { challengeId, options } = (await optResp.json()) as {
		challengeId: string;
		options: Record<string, unknown>;
	};
	const publicKey = decodeRequestOptions(options);
	const serverRpId = typeof options.rpId === 'string' ? options.rpId : null;

	let cred: PublicKeyCredential | null = null;
	try {
		cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
	} catch (err) {
		const e = err as Error;
		if (e && e.name === 'NotAllowedError') {
			onMessage('Passkey sign-in cancelled.', 'error');
		} else {
			onMessage(`Passkey error: ${e?.message || String(err)}`, 'error');
		}
		return null;
	}
	if (!cred) return null;

	const encoded = encodeAuthCredential(cred);
	let verResp: Response;
	try {
		verResp = await api.publicReq({
			op: 'admin_passkey_auth_verify',
			challengeId,
			response: encoded,
		});
	} catch (_e) {
		onMessage('Network error verifying passkey.', 'error');
		return null;
	}
	if (!verResp.ok) {
		if (verResp.status === 404) {
			await signalUnknownCredential(serverRpId, typeof encoded.id === 'string' ? encoded.id : null);
		}
		const errCode = await verResp.json().then((j) => (j && typeof j.error === 'string' ? j.error : null)).catch(() =>
			null
		);
		onMessage((errCode && KNOWN_ERRORS[errCode]) || errCode || 'Passkey sign-in failed.', 'error');
		return null;
	}
	return (await verResp.json()) as { bearerToken: string; expiresAt: number; label: string };
}
