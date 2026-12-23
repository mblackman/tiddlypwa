/**
 * Client-side E2EE Ephemeral ECDH P-256 Device-to-Device Pairing (`src/client/pwa/pairing-client.ts`).
 * Supports:
 * - Flow A: Trusted Device A initiates zero-secret QR (#pair=<sessionId>.<qrSec>) + 8-char code,
 *   receives claim via SSE (with 2s polling fallback), verifies 6-digit SAS, approves with DEK (step-up) or device-only.
 * - Flow B: New Device B initiates pull-only 8-char code -> Trusted Device A enters code in Devices -> Approve a Device.
 */

import {
	buildDeviceProofHeader,
	decryptPairingPayload,
	derivePairingKeyAndSas,
	encryptPairingPayload,
	generateEphemeralEcdhKeyPair,
} from '../crypto/device-proof.ts';
import type { KeyEnvelopeV2 } from '../shared/crypto_envelope.ts';
import { b64dec, b64enc, b64urlEnc } from '../shared/encoding.ts';
import type { PwaStorageHost } from '../shared/runtime.ts';
import { detectDefaultDevicePlatform, encryptDeviceMeta, ensureLocalDeviceIdentity } from './devices-sharing.ts';

interface ActivePairingSession {
	sessionId: string;
	flowType: 'trusted_init' | 'new_device_init';
	ephKeyPair: CryptoKeyPair;
	ephPubA: string;
	qrSec: string | null;
	shortCode: string;
	expiresAt: number;
	pollTimer?: ReturnType<typeof setInterval>;
	claimed?: {
		deviceIdB: string;
		devicePubB: string;
		ephPubB: string;
		deviceHint: string;
		aesKey: CryptoKey;
		sasCode: string;
	};
}

const activeSessions = new WeakMap<PwaStorageHost, ActivePairingSession>();

export function cancelActivePairing(host: PwaStorageHost): void {
	const cur = activeSessions.get(host);
	if (cur?.pollTimer) clearInterval(cur.pollTimer);
	activeSessions.delete(host);
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPairStatus', text: 'idle' });
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairShortCode');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairClaimDevice');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairSasCode');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairUrl');
}

async function pollActivePairingOnce(host: PwaStorageHost): Promise<void> {
	const cur = activeSessions.get(host);
	if (!cur || cur.claimed) return;
	if (Date.now() >= cur.expiresAt) {
		cancelActivePairing(host);
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'Pairing code expired. Generate a new pairing code to try again.',
		});
		return;
	}
	const server = await host.getPrimarySyncServer();
	if (!server) return;
	try {
		const res = await host.rpcToServer(server, {
			op: 'pairing_status',
			sessionId: cur.sessionId,
		});
		if (
			res.status === 'claimed' &&
			typeof res.ephPubB === 'string' &&
			typeof res.deviceIdB === 'string' &&
			typeof res.devicePubB === 'string'
		) {
			if (cur.pollTimer) {
				clearInterval(cur.pollTimer);
				cur.pollTimer = undefined;
			}
			const { aesKey, sasCode } = await derivePairingKeyAndSas({
				myPrivateKey: cur.ephKeyPair.privateKey,
				peerPublicKeySpkiB64: res.ephPubB,
				sessionId: cur.sessionId,
				qrSecretB64: cur.qrSec,
			});
			const hint = typeof res.deviceHint === 'string' && res.deviceHint ? res.deviceHint : res.deviceIdB;
			cur.claimed = {
				deviceIdB: res.deviceIdB,
				devicePubB: res.devicePubB,
				ephPubB: res.ephPubB,
				deviceHint: hint,
				aesKey,
				sasCode,
			};
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPairStatus', text: 'claimed' });
			host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairClaimDevice', text: hint });
			host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairSasCode', text: sasCode });
		}
	} catch (_e) {
		// Transient network error; keep polling until expiresAt
	}
}

export function onPairingRequestEvent(host: PwaStorageHost, sessionId: string): void {
	const cur = activeSessions.get(host);
	if (cur && cur.sessionId === sessionId && !cur.claimed) {
		void pollActivePairingOnce(host);
	}
}

export async function startPairingSession(host: PwaStorageHost): Promise<void> {
	cancelActivePairing(host);
	const server = await host.getPrimarySyncServer();
	if (!server) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: 'Connect a sync server first.' });
		return;
	}
	try {
		const { keyPair, publicKeySpkiB64 } = await generateEphemeralEcdhKeyPair();
		const qrSec = await b64urlEnc(crypto.getRandomValues(new Uint8Array(16)));
		const res = await host.rpcToServer(server, {
			op: 'pairing_init',
			ephPubA: publicKeySpkiB64,
		});
		const sessionId = String(res.sessionId || '');
		const shortCode = String(res.shortCode || '');
		const expiresAt = typeof res.expiresAt === 'number' ? res.expiresAt : Date.now() + 180_000;
		const appUrl = new URL(location.pathname, location.origin).href;
		const pairUrl = `${appUrl}#pair=${encodeURIComponent(sessionId)}.${encodeURIComponent(qrSec)}`;

		const session: ActivePairingSession = {
			sessionId,
			flowType: 'trusted_init',
			ephKeyPair: keyPair,
			ephPubA: publicKeySpkiB64,
			qrSec,
			shortCode,
			expiresAt,
		};
		session.pollTimer = setInterval(() => {
			void pollActivePairingOnce(host);
		}, 2000);
		activeSessions.set(host, session);

		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairUrl', text: pairUrl });
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairShortCode', text: shortCode });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPairStatus', text: 'waiting' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: '' });
	} catch (e) {
		const err = e as { message?: string } | null;
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Failed to start pairing session: ${err?.message || String(e)}`,
		});
	}
}

export async function lookupPairingCodeForApproval(host: PwaStorageHost): Promise<void> {
	const rawCode = (host.wiki.getTiddlerText('$:/temp/TiddlyPWAPairApproveCode', '') || '').trim();
	if (!rawCode) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'Enter the 8-character pairing code shown on your new device.',
		});
		return;
	}
	const server = await host.getPrimarySyncServer();
	if (!server) return;
	cancelActivePairing(host);
	try {
		const res = await host.rpcToServer(server, {
			op: 'pairing_status',
			shortCode: rawCode,
		});
		if (
			res.status !== 'claimed' ||
			typeof res.sessionId !== 'string' ||
			typeof res.ephPubB !== 'string' ||
			typeof res.deviceIdB !== 'string' ||
			typeof res.devicePubB !== 'string'
		) {
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWADevicesNotice',
				text: 'No active pairing request found for that code.',
			});
			return;
		}
		const { keyPair, publicKeySpkiB64 } = await generateEphemeralEcdhKeyPair();
		const { aesKey, sasCode } = await derivePairingKeyAndSas({
			myPrivateKey: keyPair.privateKey,
			peerPublicKeySpkiB64: res.ephPubB,
			sessionId: res.sessionId,
			qrSecretB64: null,
		});
		const hint = typeof res.deviceHint === 'string' && res.deviceHint ? res.deviceHint : res.deviceIdB;
		const session: ActivePairingSession = {
			sessionId: res.sessionId,
			flowType: 'new_device_init',
			ephKeyPair: keyPair,
			ephPubA: publicKeySpkiB64,
			qrSec: null,
			shortCode: String(res.shortCode || rawCode),
			expiresAt: typeof res.expiresAt === 'number' ? res.expiresAt : Date.now() + 180_000,
			claimed: {
				deviceIdB: res.deviceIdB,
				devicePubB: res.devicePubB,
				ephPubB: res.ephPubB,
				deviceHint: hint,
				aesKey,
				sasCode,
			},
		};
		activeSessions.set(host, session);
		host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairApproveCode');
		host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairSasCode');
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPairStatus', text: 'claimed' });
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairClaimDevice', text: hint });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: '' });
	} catch (e) {
		const err = e as { message?: string } | null;
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Could not look up pairing code: ${err?.message || String(e)}`,
		});
	}
}

export async function approveActivePairing(
	host: PwaStorageHost,
	{ includeDek = true } = {},
): Promise<void> {
	const cur = activeSessions.get(host);
	if (!cur || !cur.claimed) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'No claimed pairing request is ready to approve.',
		});
		return;
	}
	const server = await host.getPrimarySyncServer();
	if (!server) return;
	const { deviceIdB, devicePubB, deviceHint, aesKey } = cur.claimed;
	const aadStr = `${cur.sessionId}:${deviceIdB}:${devicePubB}`;
	const { encMetaIv, encMetaCt } = await encryptDeviceMeta(host, deviceHint, deviceHint);

	const runApprove = async (dek?: Uint8Array<ArrayBuffer> | null) => {
		const payload: Record<string, unknown> = {
			wikiToken: server.token,
			salt: host.salt ? await b64enc(host.salt) : null,
			keyEnvelope: host.keyEnvelope || null,
			keyEnvelopeVersion: host.keyEnvelopeVersion || 0,
			...(includeDek && dek ? { dek: await b64enc(dek) } : {}),
		};
		const encPayload = await encryptPairingPayload(aesKey, aadStr, payload);
		await host.rpcToServer(
			server,
			{
				op: 'pairing_approve',
				sessionId: cur.sessionId,
				encPayload,
				hasDekPayload: Boolean(includeDek && dek),
				...(cur.flowType === 'new_device_init' ? { ephPubA: cur.ephPubA } : {}),
				...(encMetaIv && encMetaCt ? { encMetaIv, encMetaCt } : {}),
			},
			includeDek && dek ? { stepUpDek: dek } : {},
		);
		cancelActivePairing(host);
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPairStatus', text: 'approved' });
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: includeDek
				? `Approved "${deviceHint}" with Instant Unlock. Your new device will finish syncing automatically.`
				: `Approved "${deviceHint}". Enter your master passphrase or passkey on the new device to unlock.`,
		});
	};

	try {
		if (includeDek) {
			if (!host.withStepUpBasebits) {
				host.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text: 'Step-up verification is required for Approve & Unlock.',
				});
				return;
			}
			const ran = await host.withStepUpBasebits(
				`approve "${deviceHint}" with Instant Unlock`,
				async (dek) => await runApprove(dek),
			);
			if (ran === null) {
				host.wiki.addTiddler({
					title: '$:/status/TiddlyPWADevicesNotice',
					text: 'Pairing approval cancelled.',
				});
			}
			return;
		}
		await runApprove(null);
	} catch (e) {
		const err = e as { message?: string } | null;
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Failed to approve pairing: ${err?.message || String(e)}`,
		});
	}
}

export interface CompletedPairingResult {
	wikiToken: string;
	serverUrl: string;
	salt?: Uint8Array<ArrayBuffer> | null;
	keyEnvelope?: KeyEnvelopeV2 | null;
	keyEnvelopeVersion?: number;
	dek?: Uint8Array<ArrayBuffer> | null;
}

export function extractHalftokenFromPathname(pathname: string): string | null {
	const parts = pathname.split('/').filter(Boolean);
	for (const seg of parts) {
		if (/^[A-Za-z0-9_-]{21,64}$/.test(seg)) return seg;
	}
	return null;
}

export async function runNewDevicePairingFlow(
	host: PwaStorageHost,
	params: {
		mode: 'qr_claim' | 'new_device_init';
		sessionId?: string;
		qrSec?: string | null;
		serverUrl: string;
		halftoken: string;
		onStatus: (html: string) => void;
		signal?: AbortSignal;
	},
): Promise<CompletedPairingResult | null> {
	const id = await ensureLocalDeviceIdentity(host);
	const { keyPair: ephKeyPair, publicKeySpkiB64: ephPubB } = await generateEphemeralEcdhKeyPair();
	const deviceHint = id.deviceName || detectDefaultDevicePlatform();

	let sessionId = params.sessionId || '';
	let ephPubA: string | null = null;
	let expiresAt = Date.now() + 180_000;

	if (params.mode === 'qr_claim') {
		const claimResp = await fetch(params.serverUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'pairing_claim',
				halftoken: params.halftoken,
				sessionId,
				deviceIdB: id.deviceId,
				devicePubB: id.publicKeySpkiB64,
				ephPubB,
				deviceHint,
			}),
		});
		const claimJson = (await claimResp.json().catch(() => ({}))) as Record<string, unknown>;
		if (!claimResp.ok || typeof claimJson.ephPubA !== 'string') {
			throw new Error(String(claimJson.error || `HTTP_${claimResp.status}`));
		}
		sessionId = String(claimJson.sessionId || sessionId);
		ephPubA = claimJson.ephPubA;
		if (typeof claimJson.expiresAt === 'number') expiresAt = claimJson.expiresAt;
		const { sasCode } = await derivePairingKeyAndSas({
			myPrivateKey: ephKeyPair.privateKey,
			peerPublicKeySpkiB64: ephPubA,
			sessionId,
			qrSecretB64: params.qrSec,
		});
		params.onStatus(
			`<p><strong>Waiting for approval on your trusted device…</strong></p><p>Verification code: <code style="font-size:1.25rem;font-weight:bold;">${sasCode}</code></p>`,
		);
	} else {
		const reqResp = await fetch(params.serverUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op: 'pairing_request_create',
				halftoken: params.halftoken,
				deviceIdB: id.deviceId,
				devicePubB: id.publicKeySpkiB64,
				ephPubB,
				deviceHint,
			}),
		});
		const reqJson = (await reqResp.json().catch(() => ({}))) as Record<string, unknown>;
		if (!reqResp.ok || typeof reqJson.sessionId !== 'string' || typeof reqJson.shortCode !== 'string') {
			throw new Error(String(reqJson.error || `HTTP_${reqResp.status}`));
		}
		sessionId = reqJson.sessionId;
		if (typeof reqJson.expiresAt === 'number') expiresAt = reqJson.expiresAt;
		params.onStatus(
			`<p><strong>Pair with an existing device</strong></p><p>On your trusted device, open <strong>Settings &rarr; TiddlyPWA &rarr; Devices &rarr; Approve a Device</strong> and enter:</p><p style="text-align:center;"><code style="font-size:1.4rem;font-weight:bold;letter-spacing:0.08em;">${reqJson.shortCode}</code></p><p style="font-size:0.85rem;opacity:0.8;">Waiting for approval…</p>`,
		);
	}

	const completePathname = new URL(
		params.serverUrl,
		typeof location !== 'undefined' ? location.href : 'https://localhost',
	).pathname;
	while (Date.now() < expiresAt) {
		if (params.signal?.aborted) return null;
		await new Promise((r) => setTimeout(r, 2000));
		if (params.signal?.aborted) return null;
		const bodyStr = JSON.stringify({
			tiddlypwa: 1,
			op: 'pairing_complete',
			halftoken: params.halftoken,
			sessionId,
			deviceIdB: id.deviceId,
		});
		const { header: proofHeader } = await buildDeviceProofHeader(id, {
			method: 'POST',
			pathname: completePathname,
			op: 'pairing_complete',
			bodyStr,
			clockOffsetMs: host._serverClockOffsetMs || 0,
		});
		const pollResp = await fetch(params.serverUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-TiddlyPWA-Device-Id': id.deviceId,
				'X-TiddlyPWA-Device-Proof': proofHeader,
			},
			body: bodyStr,
		});
		const pollJson = (await pollResp.json().catch(() => ({}))) as Record<string, unknown>;
		if (!pollResp.ok) {
			if (pollResp.status === 404) return null;
			continue;
		}
		if (pollJson.status === 'approved' && typeof pollJson.encPayload === 'string') {
			const finalEphPubA = typeof pollJson.ephPubA === 'string' ? pollJson.ephPubA : ephPubA;
			if (!finalEphPubA) throw new Error('Missing peer ephemeral key');
			const { aesKey } = await derivePairingKeyAndSas({
				myPrivateKey: ephKeyPair.privateKey,
				peerPublicKeySpkiB64: finalEphPubA,
				sessionId,
				qrSecretB64: params.qrSec,
			});
			const aadStr = `${sessionId}:${id.deviceId}:${id.publicKeySpkiB64}`;
			const decrypted = await decryptPairingPayload(aesKey, aadStr, pollJson.encPayload);
			if (typeof decrypted.wikiToken !== 'string' || !decrypted.wikiToken) {
				throw new Error('Missing wikiToken in pairing payload');
			}
			return {
				wikiToken: decrypted.wikiToken,
				serverUrl: params.serverUrl,
				salt: typeof decrypted.salt === 'string' ? b64dec(decrypted.salt) : null,
				keyEnvelope: (decrypted.keyEnvelope as KeyEnvelopeV2 | null) || null,
				keyEnvelopeVersion: typeof decrypted.keyEnvelopeVersion === 'number' ? decrypted.keyEnvelopeVersion : 0,
				dek: typeof decrypted.dek === 'string' ? b64dec(decrypted.dek) : null,
			};
		}
	}
	return null;
}
