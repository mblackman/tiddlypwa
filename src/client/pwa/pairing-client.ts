/**
 * Client-side E2EE Ephemeral ECDH P-256 Device-to-Device Pairing (`src/client/pwa/pairing-client.ts`).
 * Supports:
 * - Flow A: Trusted Device A initiates zero-secret link (#pair=<sessionId>.<qrSec>) & QR code,
 *   receives claim via SSE (with 2s polling fallback), verifies 6-digit SAS, optionally edits device name,
 *   and approves with DEK (step-up) or device-only.
 * - Flow B: New Device B initiates pull-only 8-char code -> Trusted Device A enters code in
 *   Control Panel -> Storage and Sync -> Devices -> Approve by Code.
 * - In-wiki recovery: Already-unlocked unregistered browser generates a Flow B code or submits
 *   an Admin Pair Link / ticket to resume syncing without losing local notes.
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
import {
	getDeviceRevokedStorageKey,
	getTw,
	LOCKED_REASON_SESSION_KEY,
	type PwaStorageHost,
} from '../shared/runtime.ts';
import {
	clearDeviceReenrollBlock,
	detectDefaultDevicePlatform,
	encryptDeviceMeta,
	ensureLocalDeviceIdentity,
	rotateLocalDeviceIdentity,
	updateServerClockOffset,
} from './devices-sharing.ts';

interface ActivePairingSession {
	sessionId: string;
	flowType: 'trusted_init' | 'new_device_init';
	ephKeyPair: CryptoKeyPair;
	ephPubA: string;
	qrSec: string | null;
	shortCode: string;
	expiresAt: number;
	pollTimer?: ReturnType<typeof setInterval>;
	countdownTimer?: ReturnType<typeof setInterval>;
	claimed?: {
		deviceIdB: string;
		devicePubB: string;
		ephPubB: string;
		deviceHint: string;
		aesKey: CryptoKey;
		sasCode: string;
	};
}

interface ActiveSelfPairingSession {
	abortController: AbortController;
	countdownTimer?: ReturnType<typeof setInterval>;
}

export type PairingFlowState =
	| { phase: 'claiming' }
	| { phase: 'waiting_sas'; sasCode: string; expiresAt: number }
	| { phase: 'waiting_code'; shortCode: string; expiresAt: number }
	| { phase: 'approved'; hasDek: boolean }
	| { phase: 'expired' }
	| { phase: 'cancelled' };

export type ParsedPairingInput =
	| { kind: 'pair_url'; sessionId: string; qrSec: string | null }
	| { kind: 'ticket'; ticket: string; token?: string | null }
	| { kind: 'short_code'; code: string };

const activeSessions = new WeakMap<PwaStorageHost, ActivePairingSession>();
const activeSelfSessions = new WeakMap<PwaStorageHost, ActiveSelfPairingSession>();
const copyStatusTimers = new WeakMap<PwaStorageHost, Map<string, ReturnType<typeof setTimeout>>>();
let lastCopyAnnouncement = '';

export function formatPairingCountdown(expiresAt: number, nowMs = Date.now()): string {
	const remainingSec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
	const mins = Math.floor(remainingSec / 60);
	const secs = remainingSec % 60;
	return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function parsePairingInput(raw: string): ParsedPairingInput | null {
	const trimmed = String(raw || '').trim();
	if (!trimmed) return null;

	// Check for full URL or fragment containing #pair=... or #token=...&ticket=...
	const hashIdx = trimmed.indexOf('#');
	const candidateFragment = hashIdx >= 0
		? trimmed.slice(hashIdx + 1)
		: (trimmed.includes('pair=') || trimmed.includes('ticket=') ? trimmed : '');
	if (candidateFragment) {
		try {
			const params = new URLSearchParams(candidateFragment);
			const rawPair = params.get('pair');
			if (rawPair) {
				const dotIdx = rawPair.indexOf('.');
				const sessionId = dotIdx > 0 ? rawPair.slice(0, dotIdx) : rawPair;
				const qrSec = dotIdx > 0 ? (rawPair.slice(dotIdx + 1) || null) : null;
				if (sessionId.length >= 8) {
					return { kind: 'pair_url', sessionId, qrSec };
				}
			}
			const rawTicket = params.get('ticket');
			if (rawTicket && rawTicket.length >= 16 && rawTicket.length <= 128) {
				return { kind: 'ticket', ticket: rawTicket, token: params.get('token') };
			}
		} catch (_e) {
			// Fall through to raw code/ticket checks
		}
	}

	// Check for 8-character short code (with or without hyphen/spaces)
	const cleanCode = trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '');
	if (cleanCode.length === 8 && /^[A-Z0-9]{8}$/.test(cleanCode)) {
		return { kind: 'short_code', code: `${cleanCode.slice(0, 4)}-${cleanCode.slice(4)}` };
	}

	// Check for raw single-use pairing ticket (base64url, 16..128 chars)
	if (/^[A-Za-z0-9_-]{16,128}$/.test(trimmed)) {
		return { kind: 'ticket', ticket: trimmed, token: null };
	}

	return null;
}

function legacyCopyText(text: string): boolean {
	if (typeof document === 'undefined' || !document.body) return false;
	const previousFocus = document.activeElement as HTMLElement | null;
	const field = Object.assign(document.createElement('textarea'), { value: text });
	field.setAttribute('readonly', '');
	field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;';
	document.body.append(field);
	field.select();
	try {
		return typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
	} catch (_e) {
		return false;
	} finally {
		field.remove();
		previousFocus?.focus?.({ preventScroll: true });
	}
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
	if (!text) return false;
	try {
		if (
			typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
		) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch (_e) {
		// Fall through to legacyCopyText
	}
	return legacyCopyText(text);
}

function reportCopyStatusToTiddler(host: PwaStorageHost, tiddlerTitle: string, ok: boolean): void {
	let map = copyStatusTimers.get(host);
	if (!map) {
		map = new Map();
		copyStatusTimers.set(host, map);
	}
	const prevTimer = map.get(tiddlerTitle);
	if (prevTimer) clearTimeout(prevTimer);

	let message = ok ? 'Copied' : 'Copy failed';
	if (message === lastCopyAnnouncement) {
		message += '\u00A0';
	}
	lastCopyAnnouncement = message;
	host.wiki.addTiddler({ title: tiddlerTitle, text: message });

	const timer = setTimeout(() => {
		host.wiki.deleteTiddler(tiddlerTitle);
		map?.delete(tiddlerTitle);
	}, 2000);
	map.set(tiddlerTitle, timer);
}

export function openDevicesView(host: PwaStorageHost): void {
	const $tw = getTw();
	host.wiki.addTiddler({ title: '$:/state/tab-1749438307', text: '$:/plugins/mblackman/tiddlypwa/config' });
	host.wiki.addTiddler({
		title: '$:/state/tab--84302341',
		text: '$:/plugins/mblackman/tiddlypwa/config-devices',
	});
	try {
		if ($tw?.Story) {
			const story = new $tw.Story({ wiki: host.wiki });
			if (host.wiki.tiddlerExists('$:/ControlPanel') || host.wiki.isShadowTiddler?.('$:/ControlPanel')) {
				story.navigateTiddler('$:/ControlPanel');
			} else {
				story.navigateTiddler('$:/plugins/mblackman/tiddlypwa/config-devices');
			}
			return;
		}
	} catch (e) {
		console.warn('Could not open Devices view via Story:', e);
	}
	if ($tw?.rootWidget?.dispatchEvent) {
		$tw.rootWidget.dispatchEvent({ type: 'tm-navigate', navigateTo: '$:/ControlPanel' });
	}
}

export function cancelActivePairing(host: PwaStorageHost): void {
	const cur = activeSessions.get(host);
	if (cur?.pollTimer) clearInterval(cur.pollTimer);
	if (cur?.countdownTimer) clearInterval(cur.countdownTimer);
	activeSessions.delete(host);
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPairStatus', text: 'idle' });
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairShortCode');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairClaimDevice');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairDeviceName');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairMatchedCode');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairSasCode');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairUrl');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairCountdown');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairCopyStatus');
}

function startSessionCountdown(host: PwaStorageHost, session: ActivePairingSession): void {
	if (session.countdownTimer) clearInterval(session.countdownTimer);
	const update = () => {
		const cur = activeSessions.get(host);
		if (cur !== session) {
			if (session.countdownTimer) clearInterval(session.countdownTimer);
			return;
		}
		if (Date.now() >= session.expiresAt) {
			cancelActivePairing(host);
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWADevicesNotice',
				text: 'Pairing link expired. Create a new pairing link to try again.',
			});
			return;
		}
		host.wiki.addTiddler({
			title: '$:/temp/TiddlyPWAPairCountdown',
			text: formatPairingCountdown(session.expiresAt),
		});
	};
	update();
	session.countdownTimer = setInterval(update, 1000);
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
			host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairDeviceName', text: hint });
			host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairSasCode', text: sasCode });
			host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairMatchedCode');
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
		startSessionCountdown(host, session);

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

export async function copyActivePairingLink(host: PwaStorageHost): Promise<boolean> {
	const url = (host.wiki.getTiddlerText('$:/temp/TiddlyPWAPairUrl', '') || '').trim();
	const ok = await copyTextToClipboard(url);
	reportCopyStatusToTiddler(host, '$:/temp/TiddlyPWAPairCopyStatus', ok);
	return ok;
}

export async function lookupPairingCodeForApproval(host: PwaStorageHost): Promise<void> {
	const rawInput = (host.wiki.getTiddlerText('$:/temp/TiddlyPWAPairApproveCode', '') || '').trim();
	if (!rawInput) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'Enter the 8-character pairing code shown on your new device.',
		});
		return;
	}
	const parsed = parsePairingInput(rawInput);
	if (parsed?.kind === 'pair_url') {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text:
				'That looks like a pairing link. Open it in your new browser address bar instead, or enter the 8-character code shown on the new browser here.',
		});
		return;
	}
	const lookupCode = parsed?.kind === 'short_code' ? parsed.code.replace(/-/g, '') : rawInput;
	const server = await host.getPrimarySyncServer();
	if (!server) return;
	cancelActivePairing(host);
	try {
		const res = await host.rpcToServer(server, {
			op: 'pairing_status',
			shortCode: lookupCode,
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
		const formattedCode = String(res.shortCode || lookupCode);
		const session: ActivePairingSession = {
			sessionId: res.sessionId,
			flowType: 'new_device_init',
			ephKeyPair: keyPair,
			ephPubA: publicKeySpkiB64,
			qrSec: null,
			shortCode: formattedCode,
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
		startSessionCountdown(host, session);
		host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairApproveCode');
		host.wiki.deleteTiddler('$:/temp/TiddlyPWAPairSasCode');
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAPairStatus', text: 'claimed' });
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairClaimDevice', text: hint });
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairDeviceName', text: hint });
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairMatchedCode', text: formattedCode });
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
	const customName = (host.wiki.getTiddlerText('$:/temp/TiddlyPWAPairDeviceName', '') || '').trim();
	const approvedName = customName || deviceHint;
	const aadStr = `${cur.sessionId}:${deviceIdB}:${devicePubB}`;
	const { encMetaIv, encMetaCt } = await encryptDeviceMeta(host, approvedName, deviceHint);

	const runApprove = async (dek?: Uint8Array<ArrayBuffer> | null) => {
		const payload: Record<string, unknown> = {
			wikiToken: server.token,
			salt: host.salt ? await b64enc(host.salt) : null,
			keyEnvelope: host.keyEnvelope || null,
			keyEnvelopeVersion: host.keyEnvelopeVersion || 0,
			approvedDeviceName: approvedName,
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
				? `Approved "${approvedName}" with Instant Unlock. Your new browser will finish syncing automatically.`
				: `Approved "${approvedName}". Enter your master passphrase or passkey on the new browser to unlock.`,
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
				`approve "${approvedName}" with Instant Unlock`,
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
		const err = e as { code?: string; message?: string } | null;
		if (err?.code === 'ETARGETDEVICEREVOKED') {
			cancelActivePairing(host);
		}
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Failed to approve pairing: ${err?.message || String(e)}`,
		});
	}
}

export async function persistApprovedDeviceName(
	host: PwaStorageHost,
	approvedName?: string | null,
): Promise<void> {
	const clean = typeof approvedName === 'string' ? approvedName.trim() : '';
	if (!clean) return;
	const id = await ensureLocalDeviceIdentity(host);
	if (id.deviceName === clean) return;
	id.deviceName = clean;
	try {
		await host.store?.putDevice?.({
			deviceId: id.deviceId,
			keyPair: id.keyPair,
			publicKeySpkiB64: id.publicKeySpkiB64,
			deviceName: id.deviceName,
			platform: id.platform,
			createdAt: typeof id.createdAt === 'number' ? id.createdAt : Date.now(),
		});
	} catch (_e) {
		// ignore IDB update errors
	}
	if (host.wiki) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADeviceName', text: clean });
	}
}

export function cancelInWikiSelfPairing(host: PwaStorageHost): void {
	const cur = activeSelfSessions.get(host);
	if (cur) {
		cur.abortController.abort();
		if (cur.countdownTimer) clearInterval(cur.countdownTimer);
		activeSelfSessions.delete(host);
	}
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWASelfPairStatus', text: 'idle' });
	host.wiki.deleteTiddler('$:/temp/TiddlyPWASelfPairCode');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWASelfPairCountdown');
	host.wiki.deleteTiddler('$:/temp/TiddlyPWASelfPairCopyStatus');
}

export async function copySelfPairingCode(host: PwaStorageHost): Promise<boolean> {
	const code = (host.wiki.getTiddlerText('$:/temp/TiddlyPWASelfPairCode', '') || '').trim();
	const ok = await copyTextToClipboard(code);
	reportCopyStatusToTiddler(host, '$:/temp/TiddlyPWASelfPairCopyStatus', ok);
	return ok;
}

export async function startInWikiSelfPairing(host: PwaStorageHost): Promise<void> {
	cancelInWikiSelfPairing(host);
	const server = await host.getPrimarySyncServer();
	if (!server) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: 'Connect a sync server first.' });
		return;
	}
	const halftoken =
		(typeof server.token === 'string' && server.token.length >= 42
			? server.token.slice(0, Math.floor(server.token.length / 2))
			: null) || extractHalftokenFromPathname(location.pathname);
	if (!halftoken) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'Could not determine wiki identifier. Paste an Admin Pair Link or ticket below instead.',
		});
		return;
	}
	const ac = new AbortController();
	const session: ActiveSelfPairingSession = { abortController: ac };
	activeSelfSessions.set(host, session);
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWASelfPairStatus', text: 'starting' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWADevicesNotice', text: '' });

	try {
		const completed = await runNewDevicePairingFlow(host, {
			mode: 'new_device_init',
			serverUrl: server.url,
			halftoken,
			signal: ac.signal,
			onStatus: () => {},
			onStateChange: (state) => {
				if (state.phase === 'waiting_code') {
					host.wiki.addTiddler({ title: '$:/status/TiddlyPWASelfPairStatus', text: 'waiting' });
					host.wiki.addTiddler({ title: '$:/temp/TiddlyPWASelfPairCode', text: state.shortCode });
					const tick = () => {
						if (ac.signal.aborted) {
							if (session.countdownTimer) clearInterval(session.countdownTimer);
							return;
						}
						host.wiki.addTiddler({
							title: '$:/temp/TiddlyPWASelfPairCountdown',
							text: formatPairingCountdown(state.expiresAt),
						});
					};
					tick();
					session.countdownTimer = setInterval(tick, 1000);
				}
			},
		});
		if (session.countdownTimer) clearInterval(session.countdownTimer);
		activeSelfSessions.delete(host);
		if (ac.signal.aborted) return;
		if (!completed) {
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWASelfPairStatus', text: 'expired' });
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWADevicesNotice',
				text: 'Approval code expired. Generate a new code to try again.',
			});
			return;
		}
		if (completed.approvedDeviceName) {
			await persistApprovedDeviceName(host, completed.approvedDeviceName);
		}
		clearDeviceReenrollBlock(host, server, { markRegistered: true });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWASelfPairStatus', text: 'idle' });
		host.wiki.deleteTiddler('$:/temp/TiddlyPWASelfPairCode');
		host.wiki.deleteTiddler('$:/temp/TiddlyPWASelfPairCountdown');
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'This browser is now paired and syncing.',
		});
		host.updateSyncUiStatus?.({ error: '' });
		host.startRealtimeMonitor?.();
		host.backgroundSync();
	} catch (e) {
		if (session.countdownTimer) clearInterval(session.countdownTimer);
		activeSelfSessions.delete(host);
		if (ac.signal.aborted) return;
		const err = e as { message?: string } | null;
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWASelfPairStatus', text: 'idle' });
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Pairing failed: ${err?.message || String(e)}`,
		});
	}
}

export async function submitManualPairingTicket(host: PwaStorageHost, rawInput?: string): Promise<boolean> {
	const text = (rawInput ?? host.wiki.getTiddlerText('$:/temp/TiddlyPWASelfPairTicket', '') ?? '').trim();
	if (!text) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'Paste a one-time pairing ticket or Admin Pair Link first.',
		});
		return false;
	}
	const parsed = parsePairingInput(text);
	if (!parsed || parsed.kind !== 'ticket') {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'Could not find a valid one-time pairing ticket in that input.',
		});
		return false;
	}
	const server = await host.getPrimarySyncServer();
	if (!server) return false;
	cancelInWikiSelfPairing(host);
	if (host.deviceRevoked || hasLocalRevokedFlag(host)) {
		await rotateLocalDeviceIdentity(host);
		host.deviceRevoked = false;
	}
	host._pendingPairingTicket = parsed.ticket;
	try {
		await host.ensureDeviceRegistered(server);
		clearDeviceReenrollBlock(host, server, { markRegistered: true });
		host.wiki.deleteTiddler('$:/temp/TiddlyPWASelfPairTicket');
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: 'Pairing ticket accepted. This browser is now paired and syncing.',
		});
		host.updateSyncUiStatus?.({ error: '' });
		host.startRealtimeMonitor?.();
		host.backgroundSync();
		return true;
	} catch (e) {
		host._pendingPairingTicket = null;
		const err = e as { message?: string } | null;
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWADevicesNotice',
			text: `Could not apply pairing ticket: ${err?.message || String(e)}`,
		});
		return false;
	}
}

export interface CompletedPairingResult {
	wikiToken: string;
	serverUrl: string;
	salt?: Uint8Array<ArrayBuffer> | null;
	keyEnvelope?: KeyEnvelopeV2 | null;
	keyEnvelopeVersion?: number;
	dek?: Uint8Array<ArrayBuffer> | null;
	approvedDeviceName?: string | null;
}

export function extractHalftokenFromPathname(pathname: string): string | null {
	const parts = pathname.split('/').filter(Boolean);
	for (const seg of parts) {
		if (/^[A-Za-z0-9_-]{21,64}$/.test(seg)) return seg;
	}
	return null;
}

function hasLocalRevokedFlag(host: PwaStorageHost): boolean {
	const scopePath = host.getScopePath?.() || (typeof location !== 'undefined' ? location.pathname : '/');
	try {
		if (globalThis.localStorage?.getItem(getDeviceRevokedStorageKey(scopePath)) === '1') {
			return true;
		}
	} catch (_e) {
		// ignore localStorage errors
	}
	try {
		if (globalThis.sessionStorage?.getItem(`${LOCKED_REASON_SESSION_KEY}:${scopePath || '/'}`) === 'revoked') {
			return true;
		}
	} catch (_e) {
		// ignore sessionStorage errors
	}
	return false;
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
		onStateChange?: (state: PairingFlowState) => void;
		signal?: AbortSignal;
	},
): Promise<CompletedPairingResult | null> {
	let id = (host.deviceRevoked || hasLocalRevokedFlag(host))
		? await rotateLocalDeviceIdentity(host)
		: await ensureLocalDeviceIdentity(host);
	const { keyPair: ephKeyPair, publicKeySpkiB64: ephPubB } = await generateEphemeralEcdhKeyPair();
	let deviceHint = id.deviceName || detectDefaultDevicePlatform();

	let sessionId = params.sessionId || '';
	let ephPubA: string | null = null;
	let expiresAt = Date.now() + (host._serverClockOffsetMs || 0) + 180_000;

	params.onStateChange?.({ phase: 'claiming' });

	for (let attempt = 0; attempt < 2; attempt++) {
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
			updateServerClockOffset(host, claimResp);
			const claimJson = (await claimResp.json().catch(() => ({}))) as Record<string, unknown>;
			if (!claimResp.ok || typeof claimJson.ephPubA !== 'string') {
				const errCode = String(claimJson.error || `HTTP_${claimResp.status}`);
				if (attempt === 0 && (errCode === 'ETARGETDEVICEREVOKED' || errCode === 'EDEVICEREVOKED')) {
					id = await rotateLocalDeviceIdentity(host);
					deviceHint = id.deviceName || detectDefaultDevicePlatform();
					continue;
				}
				throw new Error(errCode);
			}
			sessionId = String(claimJson.sessionId || sessionId);
			ephPubA = claimJson.ephPubA;
			if (typeof claimJson.expiresAt === 'number') expiresAt = claimJson.expiresAt;
			const localExpiresAt = expiresAt - (host._serverClockOffsetMs || 0);
			const { sasCode } = await derivePairingKeyAndSas({
				myPrivateKey: ephKeyPair.privateKey,
				peerPublicKeySpkiB64: ephPubA,
				sessionId,
				qrSecretB64: params.qrSec,
			});
			params.onStateChange?.({ phase: 'waiting_sas', sasCode, expiresAt: localExpiresAt });
			params.onStatus(
				`<p><strong>Waiting for approval on your signed-in browser…</strong></p><p>Verification code: <code style="font-size:1.25rem;font-weight:bold;">${sasCode}</code></p>`,
			);
			break;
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
			updateServerClockOffset(host, reqResp);
			const reqJson = (await reqResp.json().catch(() => ({}))) as Record<string, unknown>;
			if (!reqResp.ok || typeof reqJson.sessionId !== 'string' || typeof reqJson.shortCode !== 'string') {
				const errCode = String(reqJson.error || `HTTP_${reqResp.status}`);
				if (attempt === 0 && (errCode === 'ETARGETDEVICEREVOKED' || errCode === 'EDEVICEREVOKED')) {
					id = await rotateLocalDeviceIdentity(host);
					deviceHint = id.deviceName || detectDefaultDevicePlatform();
					continue;
				}
				throw new Error(errCode);
			}
			sessionId = reqJson.sessionId;
			if (typeof reqJson.expiresAt === 'number') expiresAt = reqJson.expiresAt;
			const localExpiresAt = expiresAt - (host._serverClockOffsetMs || 0);
			params.onStateChange?.({ phase: 'waiting_code', shortCode: reqJson.shortCode, expiresAt: localExpiresAt });
			params.onStatus(
				`<p><strong>Pair with an existing browser</strong></p><p>On your signed-in browser, open <strong>Control Panel &rarr; Storage and Sync &rarr; Devices</strong> and enter:</p><p style="text-align:center;"><code style="font-size:1.4rem;font-weight:bold;letter-spacing:0.08em;">${reqJson.shortCode}</code></p><p style="font-size:0.85rem;opacity:0.8;">Waiting for approval…</p>`,
			);
			break;
		}
	}

	const completePathname = new URL(
		params.serverUrl,
		typeof location !== 'undefined' ? location.href : 'https://localhost',
	).pathname;
	while ((Date.now() + (host._serverClockOffsetMs || 0)) < expiresAt) {
		if (params.signal?.aborted) {
			params.onStateChange?.({ phase: 'cancelled' });
			return null;
		}
		await new Promise((r) => setTimeout(r, 2000));
		if (params.signal?.aborted) {
			params.onStateChange?.({ phase: 'cancelled' });
			return null;
		}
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
		updateServerClockOffset(host, pollResp);
		const pollJson = (await pollResp.json().catch(() => ({}))) as Record<string, unknown>;
		if (!pollResp.ok) {
			if (pollResp.status === 404) {
				params.onStateChange?.({ phase: 'expired' });
				return null;
			}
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
			const dek = typeof decrypted.dek === 'string' ? b64dec(decrypted.dek) : null;
			params.onStateChange?.({ phase: 'approved', hasDek: Boolean(dek) });
			return {
				wikiToken: decrypted.wikiToken,
				serverUrl: params.serverUrl,
				salt: typeof decrypted.salt === 'string' ? b64dec(decrypted.salt) : null,
				keyEnvelope: (decrypted.keyEnvelope as KeyEnvelopeV2 | null) || null,
				keyEnvelopeVersion: typeof decrypted.keyEnvelopeVersion === 'number' ? decrypted.keyEnvelopeVersion : 0,
				dek,
				approvedDeviceName: typeof decrypted.approvedDeviceName === 'string' ? decrypted.approvedDeviceName : null,
			};
		}
	}
	params.onStateChange?.({ phase: 'expired' });
	return null;
}
