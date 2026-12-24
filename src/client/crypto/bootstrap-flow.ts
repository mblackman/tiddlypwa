/**
 * Unlock Bootstrap Flow (`_getStatus` + `afterUnlock`):
 * URL pairing/clip scrubbing, IDB v2 opening, preboot session handoff,
 * biometric/PRF unlock, bootstrap.json discovery, Argon2id/Recovery Key unlock,
 * and post-unlock initialization (`src/client/crypto/bootstrap-flow.ts`).
 */

import { migrateLegacyServerPlugins } from '../plugins/plugin-lifecycle.ts';
import { applyPendingWikiSeed } from '../plugins/template-seeder.ts';
import { clearDeviceRevokedFlags, clearLocalDeviceIdentity, updateServerClockOffset } from '../pwa/devices-sharing.ts';
import {
	type CompletedPairingResult,
	extractHalftokenFromPathname,
	parsePairingInput,
	persistApprovedDeviceName,
	runNewDevicePairingFlow,
} from '../pwa/pairing-client.ts';
import * as cryptoEnvelope from '../shared/crypto_envelope.ts';
import type { KeyEnvelopeV2 } from '../shared/crypto_envelope.ts';
import { b64dec, b64enc } from '../shared/encoding.ts';
import {
	adb,
	type BiometricSessionRecord,
	getDeviceRevokedStorageKey,
	getManualLockStorageKey,
	getTw,
	LOCKED_REASON_SESSION_KEY,
	type PwaStorageHost,
	utfenc,
} from '../shared/runtime.ts';
import { IdbStore } from '../storage/idb-store.ts';
import { clearTwLocationHash, isSafariNonStandalone, suppressSyncerBeforeUnload } from '../tw5/tw5-bridge.ts';
import { buildDeviceProofHeader } from './device-proof.ts';
import { pushKeyEnvelopeToServers } from './session.ts';

const V1_ARGON2_PARAMS = { m: 1 << 17, t: 2, p: 1 } as const;

interface ArgonWorkerClass {
	hashOnce: (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) => Promise<Uint8Array<ArrayBuffer>>;
	disposePrewarmed?: () => void;
}

interface PrebootSessionGlobal {
	__TIDDLYPWA_PREBOOT_SESSION__?: {
		basebits?: Uint8Array<ArrayBuffer>;
		enckeys?: CryptoKey[];
		mackey?: CryptoKey;
		pushKey?: CryptoKey | null;
		deviceMetaKey?: CryptoKey | null;
		shareMetaKey?: CryptoKey | null;
		watcherSignKey?: CryptoKey | null;
		watcherPubKeyB64?: string | null;
	};
	__TIDDLYPWA_PREBOOT_URL_SECRETS__?: {
		searchToken?: string | null;
		hashToken?: string | null;
		hashTicket?: string | null;
	};
}

function clearManualLockFlag(host: PwaStorageHost): void {
	const manualLockKey = getManualLockStorageKey(host.getScopePath());
	try {
		globalThis.sessionStorage?.removeItem(manualLockKey);
	} catch (_e) {
		// ignore sessionStorage errors
	}
	try {
		globalThis.localStorage?.removeItem(manualLockKey);
	} catch (_e) {
		// ignore localStorage errors
	}
}

function isDeviceMarkedRevoked(host: PwaStorageHost): boolean {
	const scopePath = host.getScopePath();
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

interface BootstrapJsonResponse {
	state?: string;
	endpoint?: string;
	halftoken?: string;
	salt?: string;
	keyEnvelope?: KeyEnvelopeV2;
	keyEnvelopeVersion?: number;
	pairingRequired?: boolean;
	hasPendingSeed?: boolean;
	pendingSeedMeta?: {
		templateName?: string;
		tiddlerCount?: number;
		pluginCount?: number;
		themeCount?: number;
	} | null;
	deviceStatus?: 'active' | 'revoked' | 'timesync';
	deviceWipeRequested?: boolean;
}

async function fetchBootstrapWithDeviceStatus(
	host: PwaStorageHost,
	opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<BootstrapJsonResponse | null> {
	let storedDevice: { deviceId: string; keyPair: CryptoKeyPair } | null = null;
	try {
		const rec = await host.store?.getDevice?.();
		if (rec && typeof rec.deviceId === 'string' && rec.deviceId.length >= 16 && rec.keyPair?.privateKey) {
			storedDevice = { deviceId: rec.deviceId, keyPair: rec.keyPair };
		}
	} catch (_e) {
		storedDevice = null;
	}

	const doOnce = async (): Promise<BootstrapJsonResponse | null> => {
		const headers: Record<string, string> = {};
		if (storedDevice) {
			try {
				const bootUrl = new URL('bootstrap.json', document.location.href);
				const { header } = await buildDeviceProofHeader(storedDevice, {
					method: 'GET',
					pathname: bootUrl.pathname,
					op: 'bootstrap',
					clockOffsetMs: host._serverClockOffsetMs || 0,
				});
				headers['X-TiddlyPWA-Device-Proof'] = header;
			} catch (_e) {
				// Proceed without proof header if WebCrypto fails
			}
		}
		const ctrl = !opts.signal && opts.timeoutMs ? new AbortController() : null;
		const timer = ctrl && opts.timeoutMs ? setTimeout(() => ctrl.abort(), opts.timeoutMs) : null;
		try {
			const resp = await fetch('bootstrap.json', {
				cache: 'no-store',
				headers,
				...(opts.signal ? { signal: opts.signal } : ctrl ? { signal: ctrl.signal } : {}),
			});
			updateServerClockOffset(host, resp);
			if (!resp.ok) return null;
			return (await resp.json()) as BootstrapJsonResponse;
		} finally {
			if (timer) clearTimeout(timer);
		}
	};

	const first = await doOnce();
	if (first?.deviceStatus === 'timesync' && storedDevice) {
		return await doOnce();
	}
	return first;
}

async function applyOfflineRevocationFromBootstrap(
	host: PwaStorageHost,
	opts: { wipeRequested?: boolean } = {},
): Promise<{ wiped: boolean }> {
	const wipeRequested = Boolean(opts.wipeRequested);
	const scopePath = host.getScopePath();
	await clearLocalDeviceIdentity(host);
	try {
		await host.clearSessionRecord?.();
	} catch (_e) {
		// ignore session clear errors
	}
	if (host.basebits instanceof Uint8Array) {
		host.basebits.fill(0);
	}
	host.basebits = undefined;
	host.enckeys = undefined;
	host.mackey = undefined;
	host.pushKey = null;
	host.deviceMetaKey = null;
	host.shareMetaKey = null;
	host.watcherSignKey = null;
	host.watcherPubKeyB64 = null;
	host.biometricSession = null;
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'no' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrustedDevice', text: 'no' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'no' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: 'no' });
	try {
		globalThis.localStorage?.setItem(getDeviceRevokedStorageKey(scopePath), '1');
	} catch (_e) {
		// ignore localStorage errors
	}
	try {
		globalThis.sessionStorage?.setItem(`${LOCKED_REASON_SESSION_KEY}:${scopePath || '/'}`, 'revoked');
	} catch (_e) {
		// ignore sessionStorage errors
	}
	try {
		const pushDb = await host.openPushDb?.();
		if (pushDb) {
			try {
				await new Promise<void>((resolve) => {
					const tx = pushDb.transaction('state', 'readwrite');
					tx.objectStore('state').delete('pushKey');
					tx.oncomplete = () => resolve();
					tx.onerror = () => resolve();
				});
			} finally {
				pushDb.close();
			}
		}
	} catch (_e) {
		// ignore push DB clear errors
	}
	try {
		if (typeof navigator !== 'undefined' && navigator.serviceWorker?.getRegistration) {
			const reg = await navigator.serviceWorker.getRegistration();
			const sub = await reg?.pushManager?.getSubscription?.();
			if (sub) await sub.unsubscribe().catch(() => {});
		}
	} catch (_e) {
		// ignore PushManager unsubscribe errors
	}
	if (wipeRequested) {
		try {
			if (host.db) {
				const stores = ['tiddlers', 'blobs', 'syncserver', 'metadata'].filter((s) =>
					host.db!.objectStoreNames.contains(s)
				);
				if (stores.length > 0) {
					await new Promise<void>((resolve) => {
						const tx = host.db!.transaction(stores, 'readwrite');
						for (const s of stores) tx.objectStore(s).clear();
						tx.oncomplete = () => resolve();
						tx.onerror = () => resolve();
					});
				}
			}
		} catch (_e) {
			// ignore local cache wipe error
		}
		if (host.store) {
			host.store.dirtyCount = 0;
			host.store.oversizedCount = 0;
			host.store.trashCount = 0;
			host.store.trashBytes = 0;
			host.store.countersHydrated = false;
		}
		await Promise.all([
			host.deleteDatabaseSafe?.(`tiddlypwa-plugins:${scopePath}`),
			host.deleteDatabaseSafe?.(`tiddlypwa-capture:${scopePath}`),
		]).catch(() => {});
		host.salt = undefined;
		host.keyEnvelope = null;
		host.keyEnvelopeVersion = 0;
		return { wiped: true };
	}
	return { wiped: false };
}

export async function runGetStatus(
	host: PwaStorageHost,
	getArgonWorker: () => ArgonWorkerClass,
): Promise<void> {
	const $tw = getTw();
	if (!host.browserToken) {
		host.browserToken = await b64enc(crypto.getRandomValues(new Uint8Array(12)));
	}
	host.ensureTabCoordinator();
	let pairToken: string | null = null;
	let pairSalt: string | null = null;
	let pairSessionParam: { sessionId: string; qrSec: string | null } | null = null;
	let searchToken: string | null = null;
	let isPaired = false;
	let deviceApprovedViaPairing = false;

	const gPre = globalThis as unknown as PrebootSessionGlobal;
	if (typeof globalThis !== 'undefined' && gPre.__TIDDLYPWA_PREBOOT_URL_SECRETS__) {
		const preSecrets = gPre.__TIDDLYPWA_PREBOOT_URL_SECRETS__;
		delete gPre.__TIDDLYPWA_PREBOOT_URL_SECRETS__;
		if (preSecrets.searchToken) searchToken = preSecrets.searchToken;
		if (preSecrets.hashToken) {
			pairToken = preSecrets.hashToken;
			isPaired = true;
		}
		if (preSecrets.hashTicket) {
			host._pendingPairingTicket = preSecrets.hashTicket;
			isPaired = true;
		}
	}

	if (location.search && location.search.length > 1) {
		try {
			const searchParams = new URLSearchParams(location.search);
			if (searchParams.has('token')) {
				searchToken = searchParams.get('token');
				searchParams.delete('token');
				const remaining = searchParams.toString();
				history.replaceState(
					null,
					'',
					location.pathname + (remaining ? '?' + remaining : '') + location.hash,
				);
			}
		} catch (e) {
			console.error('Failed to scrub URL search token param', e);
		}
	}
	if (location.hash.startsWith('#') && location.hash.length > 1) {
		try {
			const hashParams = new URLSearchParams(location.hash.slice(1));
			if (hashParams.has('token')) pairToken = hashParams.get('token');
			if (hashParams.has('salt')) pairSalt = hashParams.get('salt');
			const rawPair = hashParams.get('pair');
			if (rawPair) {
				const dotIdx = rawPair.indexOf('.');
				pairSessionParam = dotIdx > 0
					? { sessionId: rawPair.slice(0, dotIdx), qrSec: rawPair.slice(dotIdx + 1) || null }
					: { sessionId: rawPair, qrSec: null };
			}
			const pairTicket = hashParams.get('ticket');
			if (pairTicket) host._pendingPairingTicket = pairTicket;
			if (pairToken || pairSalt || pairSessionParam || pairTicket) {
				isPaired = true;
				history.replaceState(null, '', location.pathname + location.search);
				clearTwLocationHash($tw);
			}
			const rawClipz = hashParams.get('clipz');
			const rawClip = hashParams.get('clip');
			if (rawClipz || rawClip) {
				history.replaceState(null, '', location.pathname + location.search);
				clearTwLocationHash($tw);
				try {
					await host.stageWebClipFromHashParam((rawClipz || rawClip)!, Boolean(rawClipz));
				} catch (clipErr) {
					console.error('Failed to decode/stage #clipz=/#clip= fragment:', clipErr);
				}
			}
		} catch (e) {
			console.error('Failed to parse URL hash pairing params', e);
		}
	}
	try {
		const osLaunch = host.getOsLaunch();
		if (osLaunch && typeof osLaunch.parseActionFromUrl === 'function') {
			const earlyAction = osLaunch.parseActionFromUrl(location.search);
			if (earlyAction && earlyAction !== 'quick-capture') {
				osLaunch.captureActionFromLocation?.(globalThis);
			}
		}
	} catch (e) {
		console.warn('Failed to capture early OS launch action:', e);
	}
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWABiometricAvailable',
		text: (typeof globalThis !== 'undefined' && globalThis.PublicKeyCredential && globalThis.isSecureContext)
			? 'yes'
			: 'no',
	});
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWASafariInstallRecommended',
		text: isSafariNonStandalone() ? 'yes' : 'no',
	});

	if (!host.db) {
		try {
			host.store = new IdbStore({
				scopePath: host.getScopePath(),
				legacyPath: location.pathname,
				onVersionChange: () => {
					host.db = null;
				},
			});
			host.db = await host.store.open();
		} catch (e) {
			console.error(e);
		}
	}
	let freshDb = !host.db || (
		host.store && host.store.db === host.db
			? !(await host.store.hasAnyTiddlers())
			: await new Promise<boolean>((resolve) => {
				host.db!.transaction('tiddlers').objectStore('tiddlers').openCursor().onsuccess = (evt) =>
					resolve(!(evt.target as IDBRequest).result);
			})
	);
	if (host.db) {
		interface LocalMetaRecord {
			salt?: Uint8Array<ArrayBuffer>;
			keyEnvelope?: KeyEnvelopeV2 | null;
			keyEnvelopeVersion?: number;
		}
		let lastMeta: LocalMetaRecord | null = null;
		if (host.store && host.store.db === host.db) {
			lastMeta = (await host.store.getMetadata()) as LocalMetaRecord | null;
		} else {
			const meta = (await adb(host.db.transaction('metadata').objectStore('metadata').getAll())) as LocalMetaRecord[];
			if (meta.length > 0) lastMeta = meta[meta.length - 1];
		}
		if (lastMeta) {
			if (!host.salt && lastMeta.salt) {
				host.salt = lastMeta.salt;
			}
			if (!host.keyEnvelope && lastMeta.keyEnvelope) {
				host.keyEnvelope = lastMeta.keyEnvelope;
				host.keyEnvelopeVersion = lastMeta.keyEnvelopeVersion || 0;
			}
		}
	}

	let manualLockRequired = false;
	try {
		const manualLockKey = getManualLockStorageKey(host.getScopePath());
		manualLockRequired = globalThis.localStorage?.getItem(manualLockKey) === '1' ||
			globalThis.sessionStorage?.getItem(manualLockKey) === '1';
	} catch (_e) {
		manualLockRequired = false;
	}

	if (!host.enckeys && typeof globalThis !== 'undefined' && gPre.__TIDDLYPWA_PREBOOT_SESSION__) {
		const preSession = gPre.__TIDDLYPWA_PREBOOT_SESSION__;
		delete gPre.__TIDDLYPWA_PREBOOT_SESSION__;
		try {
			if (preSession.basebits) {
				host.basebits = preSession.basebits;
				await host.deriveKeysFromBasebits(host.basebits);
				clearManualLockFlag(host);
			} else if (preSession.enckeys && preSession.mackey && !manualLockRequired) {
				host.enckeys = preSession.enckeys;
				host.mackey = preSession.mackey;
				host.pushKey = preSession.pushKey || null;
				host.deviceMetaKey = preSession.deviceMetaKey || null;
				host.shareMetaKey = preSession.shareMetaKey || null;
				host.watcherSignKey = preSession.watcherSignKey || null;
				host.watcherPubKeyB64 = preSession.watcherPubKeyB64 || null;
			}
		} catch (e) {
			console.warn('Failed to consume pre-boot session keys:', e);
		}
	}

	let hasTrustedSession = false;
	if (host.db) {
		const lastSession = await host.getSessionRecord();
		if (lastSession) {
			if (lastSession.mode === 'biometric_prf') {
				host.biometricSession = lastSession as unknown as BiometricSessionRecord;
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'yes' });
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: 'yes' });
			} else if (lastSession.enckeys && lastSession.mackey) {
				hasTrustedSession = true;
				if (!host.enckeys && !manualLockRequired) {
					host.enckeys = lastSession.enckeys as CryptoKey[];
					host.mackey = lastSession.mackey as CryptoKey;
					host.pushKey = (lastSession.pushKey as CryptoKey | null) || null;
					host.deviceMetaKey = (lastSession.deviceMetaKey as CryptoKey | null) || null;
					host.shareMetaKey = (lastSession.shareMetaKey as CryptoKey | null) || null;
					host.watcherSignKey = (lastSession.watcherSignKey as CryptoKey | null) || null;
					host.watcherPubKeyB64 = (lastSession.watcherPubKeyB64 as string | null) || null;
				} else if (host.enckeys) {
					if (!host.pushKey && lastSession.pushKey) host.pushKey = lastSession.pushKey as CryptoKey;
					if (!host.deviceMetaKey && lastSession.deviceMetaKey) {
						host.deviceMetaKey = lastSession.deviceMetaKey as CryptoKey;
					}
					if (!host.shareMetaKey && lastSession.shareMetaKey) {
						host.shareMetaKey = lastSession.shareMetaKey as CryptoKey;
					}
					if (!host.watcherSignKey && lastSession.watcherSignKey) {
						host.watcherSignKey = lastSession.watcherSignKey as CryptoKey;
					}
					if (!host.watcherPubKeyB64 && lastSession.watcherPubKeyB64) {
						host.watcherPubKeyB64 = lastSession.watcherPubKeyB64 as string;
					}
				}
			}
		}
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: hasTrustedSession ? 'yes' : 'no' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrustedDevice', text: hasTrustedSession ? 'yes' : 'no' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: host.biometricSession ? 'yes' : 'no' });
	}

	const completeInstantUnlockFromPairing = async (
		completed: CompletedPairingResult,
	): Promise<boolean> => {
		if (completed.approvedDeviceName) {
			await persistApprovedDeviceName(host, completed.approvedDeviceName);
		}
		if (completed.salt) host.salt = completed.salt;
		if (completed.keyEnvelope && cryptoEnvelope.validateEnvelopeStructure(completed.keyEnvelope).valid) {
			host.keyEnvelope = completed.keyEnvelope;
			host.keyEnvelopeVersion = completed.keyEnvelopeVersion || 0;
		}
		if (completed.dek && completed.dek.byteLength === 32) {
			host.basebits = completed.dek;
			await host.deriveKeysFromBasebits(host.basebits);
			const ok = await host.initialRead();
			if (ok) {
				clearManualLockFlag(host);
				clearDeviceRevokedFlags(host);
				host.modal?.close();
				delete host.modal;
				if ((freshDb || Boolean(completed.keyEnvelope)) && host.salt) await host.saveMetadata();
				if (!host.biometricSession && host.persistTrustedDeviceSession) {
					await host.persistTrustedDeviceSession({ silent: true });
				}
				await host.putPrimarySyncServer({
					url: completed.serverUrl,
					token: completed.wikiToken,
					lastSeq: 0,
					lastSync: new Date(0),
				});
				host.backgroundSync();
				afterUnlock(host, freshDb);
				return true;
			}
		}
		return false;
	};

	const runModalPairingFlow = async (opts: {
		mode: 'qr_claim' | 'new_device_init';
		sessionId?: string;
		qrSec?: string | null;
		serverUrl: string;
		halftoken: string;
	}): Promise<
		| { status: 'completed'; result: CompletedPairingResult }
		| { status: 'cancelled' }
		| { status: 'expired' }
		| { status: 'error'; message: string }
	> => {
		const ac = new AbortController();
		const cancel = () => ac.abort();
		try {
			const completed = await runNewDevicePairingFlow(host, {
				mode: opts.mode,
				sessionId: opts.sessionId,
				qrSec: opts.qrSec,
				serverUrl: opts.serverUrl,
				halftoken: opts.halftoken,
				signal: ac.signal,
				onStatus: (html) => {
					if (!host.modal?.showPairingPanel) host.modal?.setBody(html);
				},
				onStateChange: (state) => {
					if (!host.modal?.showPairingPanel) return;
					if (state.phase === 'claiming') {
						host.modal.showPairingPanel({
							view: 'claiming',
							title: opts.mode === 'qr_claim' ? 'Connecting to pairing link…' : 'Creating pairing code…',
							onCancel: cancel,
						});
					} else if (state.phase === 'waiting_sas') {
						host.modal.showPairingPanel({
							view: 'waiting_sas',
							title: 'Confirm verification code',
							sasCode: state.sasCode,
							expiresAt: state.expiresAt,
							onCancel: cancel,
						});
					} else if (state.phase === 'waiting_code') {
						host.modal.showPairingPanel({
							view: 'waiting_code',
							title: 'Approve this browser',
							shortCode: state.shortCode,
							expiresAt: state.expiresAt,
							onCancel: cancel,
						});
					}
				},
			});
			if (ac.signal.aborted) return { status: 'cancelled' };
			if (!completed) return { status: 'expired' };
			return { status: 'completed', result: completed };
		} catch (e) {
			if (ac.signal.aborted) return { status: 'cancelled' };
			return { status: 'error', message: (e as Error)?.message || String(e) };
		}
	};

	let prefetchedBootstrap: BootstrapJsonResponse | null = null;
	if (
		(!host.enckeys || Boolean(pairSessionParam)) &&
		(typeof navigator === 'undefined' || navigator.onLine !== false)
	) {
		let hasStoredDevice = false;
		try {
			const rec = await host.store?.getDevice?.();
			hasStoredDevice = Boolean(rec?.deviceId && rec?.keyPair?.privateKey);
		} catch (_e) {
			hasStoredDevice = false;
		}
		if (hasStoredDevice) {
			try {
				prefetchedBootstrap = await fetchBootstrapWithDeviceStatus(host, { timeoutMs: 2500 });
				if (prefetchedBootstrap?.deviceStatus === 'revoked') {
					const { wiped } = await applyOfflineRevocationFromBootstrap(host, {
						wipeRequested: Boolean(prefetchedBootstrap.deviceWipeRequested),
					});
					hasTrustedSession = false;
					if (wiped) {
						freshDb = true;
					}
				}
			} catch (_e) {
				prefetchedBootstrap = null;
			}
		}
	}

	if (pairSessionParam && !host.enckeys) {
		let pairServerUrl = new URL('/tid.dly', document.location.href).href;
		let bootstrapHalftokenForPair: string | null = null;
		try {
			const bData = prefetchedBootstrap || (await fetchBootstrapWithDeviceStatus(host, { timeoutMs: 2500 }));
			if (bData) {
				prefetchedBootstrap = bData;
				if (typeof bData.endpoint === 'string' && bData.endpoint) {
					pairServerUrl = new URL(bData.endpoint, document.location.href).href;
				}
				if (typeof bData.halftoken === 'string' && bData.halftoken) {
					bootstrapHalftokenForPair = bData.halftoken;
				}
			}
		} catch (_e) {
			// Fallback to /tid.dly and pathname halftoken
		}
		const halftoken = bootstrapHalftokenForPair || extractHalftokenFromPathname(location.pathname);
		if (halftoken) {
			host.releaseBoot();
			host.modal?.showModal();
			const outcome = await runModalPairingFlow({
				mode: 'qr_claim',
				sessionId: pairSessionParam.sessionId,
				qrSec: pairSessionParam.qrSec,
				serverUrl: pairServerUrl,
				halftoken,
			});
			if (outcome.status === 'completed') {
				const unlocked = await completeInstantUnlockFromPairing(outcome.result);
				if (unlocked) return;
				clearDeviceRevokedFlags(host);
				pairToken = outcome.result.wikiToken;
				isPaired = true;
				deviceApprovedViaPairing = true;
				host.modal?.hidePairingPanel?.({ showForm: false });
			} else if (outcome.status === 'cancelled') {
				host.modal?.hidePairingPanel?.({ showForm: false });
			} else {
				host.modal?.hidePairingPanel?.({ showForm: false });
				const msg = outcome.status === 'expired'
					? 'Pairing link expired. Create a new pairing link on your signed-in browser or request an 8-character code below.'
					: `Pairing link could not be claimed (${$tw.utils.htmlEncode(outcome.message)}).`;
				host.modal?.setFeedback(`<p class="tiddlypwa-form-error">${msg}</p>`);
			}
		}
	}

	const runBiometricPrompt = async (
		useSyncedSlots: boolean,
		{ keepModalOpen = false } = {},
	): Promise<boolean> => {
		let bioUnlocked = false;
		host.releaseBoot();
		await new Promise<void>((resolve) => {
			const doBiometric = async () => {
				host.modal?.setProgress(null, 'Authenticating with biometrics…');
				try {
					if (!useSyncedSlots && host.biometricSession) {
						await host.unlockWithBiometrics(host.biometricSession);
					} else if (host.keyEnvelope?.prfSlots) {
						await host.unlockWithSyncedPrfSlots(host.keyEnvelope.prfSlots);
					}
					bioUnlocked = true;
					if (!keepModalOpen) {
						host.modal?.close();
						delete host.modal;
					}
					resolve();
				} catch (e) {
					const err = e as { name?: string; message?: string } | null;
					console.warn('Biometric unlock failed or cancelled:', e);
					const isCancel = err?.name === 'NotAllowedError' || err?.name === 'AbortError';
					const msg = isCancel
						? 'Biometric unlock was cancelled. Please use password.'
						: `Biometric unlock failed (${
							$tw.utils.htmlEncode(err?.message || 'hardware error')
						}). Please use password.`;
					host.modal?.setFeedback(`<p class="tiddlypwa-form-error">${msg}</p>`);
					host.modal?.clearBiometricPrompt();
					host.modal?.showForm();
					resolve();
				}
			};
			host.modal?.showBiometricPrompt(doBiometric, () => {
				host.modal?.showForm();
				resolve();
			});
		});
		return bioUnlocked;
	};

	if (host.biometricSession && !host.enckeys) {
		const bioUnlocked = await runBiometricPrompt(false);
		if (bioUnlocked) {
			clearManualLockFlag(host);
			afterUnlock(host, false);
			return;
		}
	}

	if (!host.enckeys) {
		let bootstrapEndpoint: { url?: string; token?: string } | undefined;
		let bootstrapHalftoken: string | null = null;
		let serverState: string | null = null;
		let hasPendingSeed = false;
		let envelopeUpdatedFromBootstrap = false;
		const [weAreScrewed, missingWarning] = host.missingFeaturesWarning();
		const seemsLikeDocs = $tw.wiki.getTiddlersWithTag('TiddlyPWA Docs').length > 0;

		let formAlreadyShown = false;
		if (isSafariNonStandalone()) {
			host.modal?.setIosInstallNotice?.(
				'<strong>Using Safari on iOS?</strong> Add this app to your <strong>Home Screen</strong> first, then open the installed app to trust or pair so iOS does not isolate or evict your wiki.',
			);
		}
		host.modal?.setTrustDeviceDefault?.(!host.biometricSession);
		host.modal?.setTrustDeviceVisible?.(!host.biometricSession);

		if (freshDb) {
			host.modal?.setProgress(null, 'Checking sync server…');
			const giveUp = new AbortController();
			host.modal?.showGiveUpButtonDelayed(6900, () => giveUp.abort());
			if (seemsLikeDocs) {
				host.modal?.showModalDelayed(6900);
			}
			try {
				const bootData = prefetchedBootstrap || (await fetchBootstrapWithDeviceStatus(host, { signal: giveUp.signal }));
				if (!bootData) {
					throw new Error('Failed to load bootstrap.json');
				}
				prefetchedBootstrap = bootData;
				const {
					state,
					endpoint,
					halftoken: rawBootstrapHalftoken,
					salt,
					keyEnvelope,
					keyEnvelopeVersion,
					pairingRequired,
					hasPendingSeed: serverHasPendingSeed,
					pendingSeedMeta,
				} = bootData;
				if (typeof rawBootstrapHalftoken === 'string' && rawBootstrapHalftoken) {
					bootstrapHalftoken = rawBootstrapHalftoken;
				}
				serverState = state || null;
				hasPendingSeed = Boolean(serverHasPendingSeed);
				if (
					(endpoint && typeof endpoint !== 'string') || (state && typeof state !== 'string') ||
					(salt && typeof salt !== 'string')
				) {
					host.modal?.setFeedback(
						'<p class="tiddlypwa-form-error">Server returned unexpected types in bootstrap.json.</p>',
					);
				}
				if (keyEnvelope && cryptoEnvelope.validateEnvelopeStructure(keyEnvelope).valid) {
					host.keyEnvelope = keyEnvelope;
					host.keyEnvelopeVersion = typeof keyEnvelopeVersion === 'number' ? keyEnvelopeVersion : 0;
					envelopeUpdatedFromBootstrap = true;
				}
				bootstrapEndpoint = endpoint ? { url: endpoint } : undefined;
				host.modal?.abortGiveUpButton();
				host.modal?.setFeedback('');
				let askToken = true;
				let askSalt = true;

				if (state === 'docs') {
					host.modal?.close();
					delete host.modal;
					if (host.db) {
						host.db.close();
						await adb(indexedDB.deleteDatabase(`tiddlypwa:${location.pathname}`));
					}
					host.db = undefined;
					suppressSyncerBeforeUnload($tw);
					host.wiki.addTiddler({ title: '$:/status/TiddlyPWADocsMode', text: 'yes' });
					return;
				}
				if (weAreScrewed) {
					host.modal?.setBody('<p>Oops…</p>');
					host.modal?.setFeedback(missingWarning);
					host.modal?.showForm(true);
					return;
				}
				const safeEndpointHtml = $tw.utils.htmlEncode(endpoint || '');
				if (state === 'localonly') {
					host.modal?.setBody(`
						<p>Choose a strong password to encrypt this local wiki. You can add a sync server later in Settings.</p>
					`);
					askToken = false;
					host.modal?.setFresh();
				} else if (state === 'fresh') {
					let seedNoteHtml = '';
					if (hasPendingSeed && pendingSeedMeta?.templateName) {
						const parts: string[] = [];
						if (typeof pendingSeedMeta.tiddlerCount === 'number') {
							parts.push(
								`${pendingSeedMeta.tiddlerCount} ${pendingSeedMeta.tiddlerCount === 1 ? 'tiddler' : 'tiddlers'}`,
							);
						}
						if (typeof pendingSeedMeta.pluginCount === 'number' && pendingSeedMeta.pluginCount > 0) {
							parts.push(
								`${pendingSeedMeta.pluginCount} ${pendingSeedMeta.pluginCount === 1 ? 'plugin' : 'plugins'}`,
							);
						}
						if (typeof pendingSeedMeta.themeCount === 'number' && pendingSeedMeta.themeCount > 0) {
							parts.push(
								`${pendingSeedMeta.themeCount} ${pendingSeedMeta.themeCount === 1 ? 'theme' : 'themes'}`,
							);
						}
						const summaryStr = parts.length > 0 ? ` (${parts.join(', ')})` : '';
						seedNoteHtml = `<p class="tiddlypwa-seed-note">Base template: <strong>${
							$tw.utils.htmlEncode(pendingSeedMeta.templateName)
						}</strong>${$tw.utils.htmlEncode(summaryStr)}.</p>`;
					}
					host.modal?.setBody(`
						<p>Choose a strong password to end-to-end encrypt this wiki before syncing to <code>${safeEndpointHtml}</code>.</p>
						${seedNoteHtml}
					`);
					host.modal?.setFresh();
				} else if (state === 'existing') {
					host.modal?.setBody(`
						<p>Unlock your encrypted wiki synced with <code>${safeEndpointHtml}</code>.</p>
					`);
					askSalt = false;
					if (host.keyEnvelope?.passphraseSlot?.salt) {
						host.salt = b64dec(host.keyEnvelope.passphraseSlot.salt);
					} else if (salt) {
						host.salt = b64dec(salt);
					}
					if (host.keyEnvelope?.recoverySlot) {
						host.modal?.enableRecoveryKeyOption();
					}
					const ht = bootstrapHalftoken || extractHalftokenFromPathname(location.pathname);
					const flowBEndpoint = endpoint ? new URL(endpoint, document.location.href).href : null;
					const startFlowBFromModal = async (): Promise<boolean> => {
						if (!ht || !flowBEndpoint) return false;
						const outcome = await runModalPairingFlow({
							mode: 'new_device_init',
							serverUrl: flowBEndpoint,
							halftoken: ht,
						});
						if (outcome.status === 'completed') {
							clearDeviceRevokedFlags(host);
							const unlocked = await completeInstantUnlockFromPairing(outcome.result);
							if (unlocked) return true;
							if (!bootstrapEndpoint) bootstrapEndpoint = {};
							bootstrapEndpoint.token = outcome.result.wikiToken;
							bootstrapEndpoint.url = outcome.result.serverUrl;
							pairToken = outcome.result.wikiToken;
							isPaired = true;
							deviceApprovedViaPairing = true;
							host.modal?.hidePairingPanel?.({ showForm: true });
							host.modal?.updateTokenValue?.(outcome.result.wikiToken, true);
							host.modal?.setPairedNotice(
								'<strong>Browser Approved</strong>: Enter your master password or passkey below to unlock.',
							);
							return false;
						}
						if (outcome.status === 'expired' && host.modal?.showPairingPanel) {
							return await new Promise<boolean>((resolve) => {
								host.modal?.showPairingPanel?.({
									view: 'expired',
									title: 'Pairing code expired',
									description: 'Codes expire after 3 minutes for security. Generate a new code or go back.',
									onRetry: () => {
										void startFlowBFromModal().then(resolve);
									},
									onCancel: () => {
										host.modal?.hidePairingPanel?.({ showForm: true });
										resolve(false);
									},
								});
							});
						}
						host.modal?.hidePairingPanel?.({ showForm: true });
						if (outcome.status === 'error') {
							host.modal?.setFeedback(
								`<p class="tiddlypwa-form-error">Pairing failed: ${$tw.utils.htmlEncode(outcome.message)}</p>`,
							);
						}
						return false;
					};

					if (ht && flowBEndpoint && host.modal?.enablePairWithExistingDevice) {
						host.modal.enablePairWithExistingDevice(() => {
							void startFlowBFromModal();
						});
					}

					// Pairing-first screen on fresh browsers when active devices already exist and no #ticket=/#pair= was supplied
					const wasRevokedFresh = isDeviceMarkedRevoked(host);
					if (
						pairingRequired &&
						ht &&
						flowBEndpoint &&
						!host._pendingPairingTicket &&
						!deviceApprovedViaPairing &&
						host.modal?.showPairingPanel
					) {
						host.releaseBoot();
						const unlockedViaPairingFirst = await new Promise<boolean>((resolve) => {
							const startLandingCode = () => {
								void (async () => {
									const outcome = await runModalPairingFlow({
										mode: 'new_device_init',
										serverUrl: flowBEndpoint,
										halftoken: ht,
									});
									if (outcome.status === 'completed') {
										clearDeviceRevokedFlags(host);
										const unlocked = await completeInstantUnlockFromPairing(outcome.result);
										if (unlocked) {
											resolve(true);
											return;
										}
										if (!bootstrapEndpoint) bootstrapEndpoint = {};
										bootstrapEndpoint.token = outcome.result.wikiToken;
										bootstrapEndpoint.url = outcome.result.serverUrl;
										pairToken = outcome.result.wikiToken;
										isPaired = true;
										deviceApprovedViaPairing = true;
										host.modal?.hidePairingPanel?.({ showForm: false });
										resolve(false);
										return;
									}
									if (outcome.status === 'expired') {
										host.modal?.showPairingPanel?.({
											view: 'expired',
											title: 'Pairing code expired',
											description: 'Codes expire after 3 minutes for security.',
											onRetry: () => startLandingCode(),
											onCancel: () => showLanding(),
										});
										return;
									}
									if (outcome.status === 'error') {
										showLanding(`Pairing failed: ${outcome.message}`);
										return;
									}
									showLanding();
								})();
							};
							const showLanding = (errorMessage?: string) => {
								host.modal?.showPairingPanel?.({
									view: 'landing',
									title: wasRevokedFresh ? 'This browser was revoked' : 'Pair this browser',
									description: wasRevokedFresh
										? 'Access for this browser was revoked and its local cached notes were wiped. Re-pair from a signed-in browser or open a one-time Pair Link to reconnect.'
										: 'For security, new browsers must be approved by an already signed-in browser or opened with a one-time Pair Link.',
									primaryLabel: wasRevokedFresh ? 'Re-Pair with 8-Character Code' : 'Get 8-Character Pairing Code',
									errorMessage,
									onStartCode: () => startLandingCode(),
									onSubmitPaste: (raw: string, showErr: (msg: string) => void) => {
										const parsed = parsePairingInput(raw);
										if (!parsed) {
											showErr('Could not recognize a pairing link or one-time ticket in that text.');
											return;
										}
										if (parsed.kind === 'pair_url') {
											void (async () => {
												const outcome = await runModalPairingFlow({
													mode: 'qr_claim',
													sessionId: parsed.sessionId,
													qrSec: parsed.qrSec,
													serverUrl: flowBEndpoint,
													halftoken: ht,
												});
												if (outcome.status === 'completed') {
													clearDeviceRevokedFlags(host);
													const unlocked = await completeInstantUnlockFromPairing(outcome.result);
													if (unlocked) {
														resolve(true);
														return;
													}
													if (!bootstrapEndpoint) bootstrapEndpoint = {};
													bootstrapEndpoint.token = outcome.result.wikiToken;
													bootstrapEndpoint.url = outcome.result.serverUrl;
													pairToken = outcome.result.wikiToken;
													isPaired = true;
													deviceApprovedViaPairing = true;
													host.modal?.hidePairingPanel?.({ showForm: false });
													resolve(false);
													return;
												}
												if (outcome.status === 'error') {
													showLanding(`Pairing link failed: ${outcome.message}`);
													return;
												}
												showLanding(
													outcome.status === 'expired'
														? 'That pairing link expired. Create a new one on your signed-in browser.'
														: undefined,
												);
											})();
											return;
										}
										if (parsed.kind === 'ticket') {
											host._pendingPairingTicket = parsed.ticket;
											if (parsed.token) {
												pairToken = parsed.token;
												if (!bootstrapEndpoint) bootstrapEndpoint = {};
												bootstrapEndpoint.token = parsed.token;
											}
											isPaired = true;
											host.modal?.hidePairingPanel?.({ showForm: false });
											resolve(false);
											return;
										}
										showErr(
											'That looks like an 8-character approval code. Enter it on your already signed-in browser instead, or paste a pairing link here.',
										);
									},
									onManualSignIn: () => {
										host.modal?.hidePairingPanel?.({ showForm: false });
										resolve(false);
									},
								});
							};
							showLanding();
						});
						if (unlockedViaPairingFirst) return;
					} else if (wasRevokedFresh && !pairingRequired && !isPaired) {
						host.modal?.setPairedNotice(
							'<strong>This browser was revoked and wiped.</strong> No other active devices remain on the server. Enter your sync token and master password below, or open a one-time <strong>Pair</strong> link from your Server Admin Panel.',
						);
					}
					host.afterSyncOnceHook = async () => {
						await host.firstChange();
						host.openStartupStory();
					};
				} else {
					host.modal?.setBody(`
						<p>We are not quite sure what happened on the sync server...</p>
						<p>Try to log in using your credentials below anyway?</p>
					`);
				}
				if (isPaired) {
					host.modal?.setPairedNotice(
						'📱 <strong>Device Paired</strong>: Sync server and token configured from pairing link. Enter your master password below.',
					);
				}
				if (pairToken) {
					if (!bootstrapEndpoint) bootstrapEndpoint = {};
					bootstrapEndpoint.token = pairToken;
				}
				if (pairSalt) {
					try {
						host.salt = b64dec(pairSalt);
						askSalt = false;
					} catch (e) {
						console.error('Failed to decode pairSalt', e);
					}
				}
				if (askToken) {
					if (!bootstrapEndpoint) {
						host.modal?.setFeedback(
							`<p class="tiddlypwa-form-error">Server is misconfigured: missing endpoint for state '${
								$tw.utils.htmlEncode(state || '')
							}'.</p>`,
						);
					}
					let initialToken = bootstrapEndpoint?.token;
					if (!initialToken) {
						initialToken = searchToken || undefined;
					}
					if (initialToken && bootstrapEndpoint) {
						bootstrapEndpoint.token = initialToken;
					}
					host.modal?.addTokenInput(
						(e) => {
							if (!bootstrapEndpoint) bootstrapEndpoint = {};
							bootstrapEndpoint.token = e.target.value.trim();
						},
						initialToken,
						isPaired && Boolean(pairToken),
					);
				}
				if (askSalt) {
					const validateSaltText = (rawSalt: string) => {
						const saltText = String(rawSalt || '').trim();
						if (saltText.length === 0) return '';
						if (saltText.length < 16) return 'The salt is too short';
						try {
							b64dec(saltText);
							return '';
						} catch (_e) {
							return 'Could not decode the salt';
						}
					};
					host.modal?.setSaltValidator(validateSaltText);
					host.modal?.addSaltInput((e) => {
						const saltText = e.target.value.trim();
						const errMsg = validateSaltText(saltText);
						if (saltText.length === 0) {
							host.salt = undefined;
							host.modal?.setFeedback('');
						} else if (errMsg) {
							host.salt = undefined;
							host.modal?.setFeedback(`<p class="tiddlypwa-form-error">${$tw.utils.htmlEncode(errMsg)}</p>`);
						} else {
							host.salt = b64dec(saltText);
							host.modal?.setFeedback('');
						}
					});
				}
				const canPromptSyncedPrf = !host.biometricSession &&
					Array.isArray(host.keyEnvelope?.prfSlots) &&
					host.keyEnvelope!.prfSlots!.length > 0 &&
					(!askToken || Boolean(bootstrapEndpoint?.token));
				if (!canPromptSyncedPrf) {
					host.modal?.showForm();
					formAlreadyShown = true;
				}
			} catch (e) {
				console.error(e);
				host.modal?.abortGiveUpButton();
				host.modal?.setBody(`
					<p>Oops, looks like there is no information about the current server to be found!</p>
					<p>Oh well, synchronization can be set up later in the settings.</p>
				`);
				host.modal?.showForm();
				formAlreadyShown = true;
			}
		} else {
			let returningEndpoint: string | undefined;
			let returningPairingRequired: boolean | undefined;
			try {
				const bData = prefetchedBootstrap || (await fetchBootstrapWithDeviceStatus(host, { timeoutMs: 2500 }));
				if (bData) {
					prefetchedBootstrap = bData;
					if (typeof bData.endpoint === 'string' && bData.endpoint) {
						returningEndpoint = bData.endpoint;
					}
					if (typeof bData.halftoken === 'string' && bData.halftoken) {
						bootstrapHalftoken = bData.halftoken;
					}
					if (typeof bData.pairingRequired === 'boolean') {
						returningPairingRequired = bData.pairingRequired;
					}
					if (
						bData.keyEnvelope &&
						cryptoEnvelope.validateEnvelopeStructure(bData.keyEnvelope).valid &&
						(!host.keyEnvelope ||
							(typeof bData.keyEnvelopeVersion === 'number' &&
								bData.keyEnvelopeVersion >= (host.keyEnvelopeVersion || 0)))
					) {
						host.keyEnvelope = bData.keyEnvelope;
						host.keyEnvelopeVersion = typeof bData.keyEnvelopeVersion === 'number' ? bData.keyEnvelopeVersion : 0;
						host.salt = b64dec(bData.keyEnvelope.passphraseSlot.salt);
						envelopeUpdatedFromBootstrap = true;
					}
				}
			} catch (_e) {
				// Offline or local-only wiki: fall back cleanly to local IndexedDB metadata
			}
			const wasRevoked = isDeviceMarkedRevoked(host);
			if (wasRevoked && !host._pendingPairingTicket && !deviceApprovedViaPairing && host.modal?.showPairingPanel) {
				const primaryServer = await host.getPrimarySyncServer().catch(() => null);
				const ht = bootstrapHalftoken ||
					(primaryServer?.token && primaryServer.token.length >= 42
						? primaryServer.token.slice(0, Math.floor(primaryServer.token.length / 2))
						: null) ||
					extractHalftokenFromPathname(location.pathname);
				const repairEndpoint = returningEndpoint
					? new URL(returningEndpoint, document.location.href).href
					: (primaryServer?.url || new URL('/tid.dly', document.location.href).href);
				if (returningPairingRequired === false) {
					host.modal?.setPairedNotice(
						'<strong>This browser was revoked.</strong> No other active devices remain on the server. Enter your master password or passkey below to unlock and re-enroll this browser.',
					);
				} else if (ht && repairEndpoint) {
					host.releaseBoot();
					const startReturningFlowB = async (): Promise<boolean> => {
						const outcome = await runModalPairingFlow({
							mode: 'new_device_init',
							serverUrl: repairEndpoint,
							halftoken: ht,
						});
						if (outcome.status === 'completed') {
							clearDeviceRevokedFlags(host);
							const unlocked = await completeInstantUnlockFromPairing(outcome.result);
							if (unlocked) return true;
							deviceApprovedViaPairing = true;
							host.modal?.hidePairingPanel?.({ showForm: true });
							host.modal?.setPairedNotice(
								'<strong>Browser Re-Paired</strong>: Enter your master password or passkey below to unlock.',
							);
							return false;
						}
						if (outcome.status === 'expired' && host.modal?.showPairingPanel) {
							return await new Promise<boolean>((resolve) => {
								host.modal?.showPairingPanel?.({
									view: 'expired',
									title: 'Pairing code expired',
									description: 'Codes expire after 3 minutes for security.',
									onRetry: () => {
										void startReturningFlowB().then(resolve);
									},
									onCancel: () => {
										host.modal?.hidePairingPanel?.({ showForm: true });
										resolve(false);
									},
								});
							});
						}
						host.modal?.hidePairingPanel?.({ showForm: true });
						if (outcome.status === 'error') {
							host.modal?.setFeedback(
								`<p class="tiddlypwa-form-error">Pairing failed: ${$tw.utils.htmlEncode(outcome.message)}</p>`,
							);
						}
						return false;
					};
					const unlockedViaRepair = await new Promise<boolean>((resolve) => {
						const startRevokedCode = () => {
							void (async () => {
								const outcome = await runModalPairingFlow({
									mode: 'new_device_init',
									serverUrl: repairEndpoint,
									halftoken: ht,
								});
								if (outcome.status === 'completed') {
									clearDeviceRevokedFlags(host);
									const unlocked = await completeInstantUnlockFromPairing(outcome.result);
									if (unlocked) {
										resolve(true);
										return;
									}
									deviceApprovedViaPairing = true;
									host.modal?.hidePairingPanel?.({ showForm: false });
									host.modal?.setPairedNotice(
										'<strong>Browser Re-Paired</strong>: Enter your master password or passkey below to unlock.',
									);
									resolve(false);
									return;
								}
								if (outcome.status === 'expired') {
									host.modal?.showPairingPanel?.({
										view: 'expired',
										title: 'Pairing code expired',
										description: 'Codes expire after 3 minutes for security.',
										onRetry: () => startRevokedCode(),
										onCancel: () => showRevokedLanding(),
									});
									return;
								}
								if (outcome.status === 'error') {
									showRevokedLanding(`Pairing failed: ${outcome.message}`);
									return;
								}
								showRevokedLanding();
							})();
						};
						const showRevokedLanding = (errorMessage?: string) => {
							host.modal?.showPairingPanel?.({
								view: 'landing',
								title: 'This browser was revoked',
								description:
									'Access for this browser was revoked from another device. Your local encrypted notes are still saved here. Re-pair this browser to resume syncing, or unlock with your password for offline access.',
								primaryLabel: 'Re-Pair with 8-Character Code',
								manualLabel: 'Unlock local notes offline (Password)',
								errorMessage,
								onStartCode: () => startRevokedCode(),
								onSubmitPaste: (raw: string, showErr: (msg: string) => void) => {
									const parsed = parsePairingInput(raw);
									if (!parsed) {
										showErr('Could not recognize a pairing link or one-time ticket in that text.');
										return;
									}
									if (parsed.kind === 'pair_url') {
										void (async () => {
											const outcome = await runModalPairingFlow({
												mode: 'qr_claim',
												sessionId: parsed.sessionId,
												qrSec: parsed.qrSec,
												serverUrl: repairEndpoint,
												halftoken: ht,
											});
											if (outcome.status === 'completed') {
												clearDeviceRevokedFlags(host);
												const unlocked = await completeInstantUnlockFromPairing(outcome.result);
												if (unlocked) {
													resolve(true);
													return;
												}
												deviceApprovedViaPairing = true;
												host.modal?.hidePairingPanel?.({ showForm: false });
												host.modal?.setPairedNotice(
													'<strong>Browser Re-Paired</strong>: Enter your master password or passkey below to unlock.',
												);
												resolve(false);
												return;
											}
											if (outcome.status === 'error') {
												showRevokedLanding(`Pairing link failed: ${outcome.message}`);
												return;
											}
											showRevokedLanding(
												outcome.status === 'expired'
													? 'That pairing link expired. Create a new one on your signed-in browser.'
													: undefined,
											);
										})();
										return;
									}
									if (parsed.kind === 'ticket') {
										host._pendingPairingTicket = parsed.ticket;
										host.modal?.hidePairingPanel?.({ showForm: false });
										host.modal?.setPairedNotice(
											'<strong>One-Time Pairing Ticket Applied</strong>: Enter your master password or passkey below to unlock.',
										);
										resolve(false);
										return;
									}
									showErr(
										'That looks like an 8-character approval code. Enter it on your already signed-in browser instead, or paste a pairing link here.',
									);
								},
								onManualSignIn: () => {
									host.modal?.hidePairingPanel?.({ showForm: false });
									resolve(false);
								},
							});
						};
						showRevokedLanding();
					});
					if (unlockedViaRepair) return;
					if (!deviceApprovedViaPairing && !host._pendingPairingTicket && host.modal?.enablePairWithExistingDevice) {
						host.modal.enablePairWithExistingDevice(() => {
							void startReturningFlowB();
						});
					}
				}
			} else if (deviceApprovedViaPairing) {
				host.modal?.setPairedNotice(
					'<strong>Browser Re-Paired</strong>: Enter your master password or passkey below to unlock.',
				);
			}
			if (host.keyEnvelope?.recoverySlot) {
				host.modal?.enableRecoveryKeyOption();
			}
			host.modal?.setBody('<p>Welcome back! Please enter your password.</p>');
			const hasSyncedPrfSlots = !host.biometricSession &&
				Array.isArray(host.keyEnvelope?.prfSlots) &&
				host.keyEnvelope!.prfSlots!.length > 0;
			if (!hasSyncedPrfSlots) {
				host.modal?.showForm();
				formAlreadyShown = true;
			}
		}

		const ensurePostAuthPairingApproved = async (
			endpointUrl: string,
			endpointToken: string,
		): Promise<boolean> => {
			if (host._pendingPairingTicket || deviceApprovedViaPairing) return true;
			const ht = (endpointToken.length >= 42 ? endpointToken.slice(0, Math.floor(endpointToken.length / 2)) : null) ||
				bootstrapHalftoken ||
				extractHalftokenFromPathname(location.pathname);
			const fullEndpointUrl = new URL(endpointUrl, document.location.href).href;
			if (!ht || !host.modal?.showPairingPanel) return false;

			return await new Promise<boolean>((resolve) => {
				const showApproveGate = (errorMessage?: string) => {
					host.modal?.showPairingPanel?.({
						view: 'post_auth_approve',
						title: 'One more step: approve this browser',
						description:
							'Your password is verified, but this browser is not paired with your sync server yet. Approve it from a signed-in browser or paste a one-time Pair Link / ticket from the Server Admin Panel.',
						primaryLabel: 'Get 8-Character Approval Code',
						manualLabel: 'Back to Sign In',
						errorMessage,
						onStartCode: () => {
							void (async () => {
								const outcome = await runModalPairingFlow({
									mode: 'new_device_init',
									serverUrl: fullEndpointUrl,
									halftoken: ht,
								});
								if (outcome.status === 'completed') {
									clearDeviceRevokedFlags(host);
									if (outcome.result.approvedDeviceName) {
										await persistApprovedDeviceName(host, outcome.result.approvedDeviceName);
									}
									deviceApprovedViaPairing = true;
									host.modal?.hidePairingPanel?.({ showForm: false });
									resolve(true);
									return;
								}
								if (outcome.status === 'expired') {
									showApproveGate('Approval code expired. Generate a new code or paste an Admin Pair Link.');
									return;
								}
								if (outcome.status === 'error') {
									showApproveGate(`Pairing failed: ${outcome.message}`);
									return;
								}
								showApproveGate();
							})();
						},
						onSubmitPaste: (raw: string, showErr: (msg: string) => void) => {
							const parsed = parsePairingInput(raw);
							if (!parsed) {
								showErr(
									'Paste a pairing link (#pair=...), an Admin Pair Link (#token=...&ticket=...), or a raw pairing ticket.',
								);
								return;
							}
							if (parsed.kind === 'pair_url') {
								void (async () => {
									const outcome = await runModalPairingFlow({
										mode: 'qr_claim',
										sessionId: parsed.sessionId,
										qrSec: parsed.qrSec,
										serverUrl: fullEndpointUrl,
										halftoken: ht,
									});
									if (outcome.status === 'completed') {
										clearDeviceRevokedFlags(host);
										if (outcome.result.approvedDeviceName) {
											await persistApprovedDeviceName(host, outcome.result.approvedDeviceName);
										}
										deviceApprovedViaPairing = true;
										host.modal?.hidePairingPanel?.({ showForm: false });
										resolve(true);
										return;
									}
									if (outcome.status === 'expired') {
										showApproveGate('That pairing link expired. Create a new link on your signed-in browser.');
										return;
									}
									if (outcome.status === 'error') {
										showApproveGate(`Pairing link failed: ${outcome.message}`);
										return;
									}
									showApproveGate();
								})();
								return;
							}
							if (parsed.kind === 'ticket') {
								host._pendingPairingTicket = parsed.ticket;
								host.modal?.hidePairingPanel?.({ showForm: false });
								resolve(true);
								return;
							}
							showErr(
								'Paste a pairing link (#pair=...), an Admin Pair Link (#token=...&ticket=...), or a raw pairing ticket.',
							);
						},
						onManualSignIn: () => {
							host.modal?.hidePairingPanel?.({ showForm: true });
							resolve(false);
						},
					});
				};
				showApproveGate();
			});
		};

		if (
			!formAlreadyShown && !host.enckeys && Array.isArray(host.keyEnvelope?.prfSlots) &&
			host.keyEnvelope!.prfSlots!.length > 0
		) {
			const syncedBioUnlocked = await runBiometricPrompt(true, { keepModalOpen: true });
			if (syncedBioUnlocked) {
				let authOk = true;
				let authFailureReason: string | undefined;
				const liveTokenPrf = host.modal?.getTokenValue?.();
				if (liveTokenPrf && bootstrapEndpoint) {
					bootstrapEndpoint.token = liveTokenPrf;
				}
				if (freshDb && bootstrapEndpoint?.url && bootstrapEndpoint?.token && serverState === 'existing') {
					host.modal?.setProgress(null, 'Verifying credentials with sync server…');
					const authRes = await host.verifyAuthWithServer(bootstrapEndpoint.url, bootstrapEndpoint.token);
					if (!authRes.ok) {
						authOk = false;
						authFailureReason = authRes.reason;
					} else if (
						authRes.pairingRequired &&
						!authRes.deviceRegistered &&
						!host._pendingPairingTicket &&
						!deviceApprovedViaPairing
					) {
						const approved = await ensurePostAuthPairingApproved(bootstrapEndpoint.url, bootstrapEndpoint.token);
						if (!approved) {
							authOk = false;
							authFailureReason = 'EPAIRINGREQUIRED';
						}
					}
					if (!authOk) {
						host.enckeys = undefined;
						host.mackey = undefined;
						host.basebits = undefined;
						host.biometricSession = null;
						host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: 'no' });
						try {
							await host.clearSessionRecord();
						} catch (_e) {
							// ignore cleanup failure
						}
					}
				}
				if (authOk) {
					clearManualLockFlag(host);
					if (
						deviceApprovedViaPairing ||
						host._pendingPairingTicket ||
						(freshDb && bootstrapEndpoint?.token) ||
						prefetchedBootstrap?.pairingRequired === false
					) {
						clearDeviceRevokedFlags(host);
					}
					host.modal?.close();
					delete host.modal;
					if (freshDb || envelopeUpdatedFromBootstrap) {
						await host.saveMetadata();
					}
					if (bootstrapEndpoint?.url && bootstrapEndpoint?.token) {
						await host.putPrimarySyncServer({
							url: bootstrapEndpoint.url,
							token: bootstrapEndpoint.token,
							lastSeq: 0,
							lastSync: new Date(0),
						});
						host.backgroundSync();
					}
					afterUnlock(host, freshDb);
					return;
				}
				const errMsg = authFailureReason === 'EAUTH'
					? 'Passkey unlocked local key, but sync server rejected the token. Please verify credentials.'
					: authFailureReason === 'EPAIRINGREQUIRED'
					? 'Browser approval is required before syncing this wiki. Pair with an existing browser or use a one-time Admin Pair Link.'
					: `Passkey unlocked local key, but could not verify with sync server (${
						$tw.utils.htmlEncode(authFailureReason || '')
					}). Check your connection and try again.`;
				host.modal?.clearBiometricPrompt();
				host.modal?.showForm();
				host.modal?.setFeedback(`<p class="tiddlypwa-form-error">${errMsg}</p>`);
			}
		}

		host.releaseBoot();
		const AW = getArgonWorker();
		let checked = false;
		let upgradedLegacyV1 = false;
		try {
			let createdNewV2 = false;
			let unlockedFromLegacyV1 = false;
			let legacyV1Secret: string | null = null;
			while (!checked && host.modal) {
				const secret = await host.modal.formSubmitted();
				if (!host.modal) break;
				const liveTokenVal = host.modal.getTokenValue?.();
				if (liveTokenVal && bootstrapEndpoint) {
					bootstrapEndpoint.token = liveTokenVal;
				}
				unlockedFromLegacyV1 = false;
				legacyV1Secret = null;
				const usingRecovery = typeof host.modal.isRecoveryMode === 'function' && host.modal.isRecoveryMode();
				host.modal.setProgress(null, usingRecovery ? 'Unwrapping recovery key…' : 'Deriving encryption keys…');
				if (!host.salt) {
					if (host.keyEnvelope?.passphraseSlot?.salt) {
						host.salt = b64dec(host.keyEnvelope.passphraseSlot.salt);
					} else {
						host.salt = crypto.getRandomValues(new Uint8Array(32));
						if (freshDb && !host.keyEnvelope && serverState !== 'existing') {
							createdNewV2 = true;
						}
					}
				}
				try {
					let basebits: Uint8Array<ArrayBuffer>;
					if (host.keyEnvelope) {
						if (usingRecovery) {
							basebits = await cryptoEnvelope.unwrapDekWithRecoveryKey({
								envelope: host.keyEnvelope,
								recoveryKey: secret,
							});
						} else {
							const kdf = host.keyEnvelope.kdf || cryptoEnvelope.DEFAULT_KDF_PARAMS;
							const slotSalt = b64dec(host.keyEnvelope.passphraseSlot.salt);
							host.salt = slotSalt;
							console.time('hash');
							const kekBytes = await AW.hashOnce(utfenc.encode(secret), slotSalt, {
								m: kdf.m,
								t: kdf.t,
								p: kdf.p,
							});
							console.timeEnd('hash');
							basebits = await cryptoEnvelope.unwrapDekWithKek({
								envelope: host.keyEnvelope,
								kekBytes,
							});
						}
					} else if (createdNewV2 && host.salt) {
						const kdf = cryptoEnvelope.DEFAULT_KDF_PARAMS;
						basebits = crypto.getRandomValues(new Uint8Array(32));
						console.time('hash');
						const kekBytes = await AW.hashOnce(utfenc.encode(secret), host.salt, {
							m: kdf.m,
							t: kdf.t,
							p: kdf.p,
						});
						console.timeEnd('hash');
						host.keyEnvelope = await cryptoEnvelope.createV2Envelope({
							dek: basebits,
							kekBytes,
							passphraseSalt: host.salt,
							kdfParams: kdf,
						});
						host.keyEnvelopeVersion = 0;
					} else if (!usingRecovery && host.salt) {
						// Legacy v1 wiki (salt without keyEnvelope): derive basebits using v0.8.0 Argon2id params
						console.time('hash');
						basebits = await AW.hashOnce(utfenc.encode(secret), host.salt, {
							m: V1_ARGON2_PARAMS.m,
							t: V1_ARGON2_PARAMS.t,
							p: V1_ARGON2_PARAMS.p,
						});
						console.timeEnd('hash');
						unlockedFromLegacyV1 = true;
						legacyV1Secret = secret;
					} else if (usingRecovery) {
						throw new Error('Recovery keys are not supported for legacy v1 wikis.');
					} else {
						throw new Error('Missing wiki salt for key derivation.');
					}
					host.basebits = basebits;
					await host.deriveKeysFromBasebits(host.basebits);
					if (freshDb && bootstrapEndpoint?.url && bootstrapEndpoint?.token && serverState === 'existing') {
						host.modal.setProgress(null, 'Verifying credentials with sync server…');
						const authRes = await host.verifyAuthWithServer(bootstrapEndpoint.url, bootstrapEndpoint.token);
						if (!authRes.ok) {
							host.enckeys = undefined;
							host.mackey = undefined;
							host.basebits = undefined;
							unlockedFromLegacyV1 = false;
							legacyV1Secret = null;
							if (createdNewV2) {
								host.keyEnvelope = null;
								host.keyEnvelopeVersion = 0;
								host.salt = undefined;
								createdNewV2 = false;
							}
							const errMsg = authRes.reason === 'EAUTH'
								? (usingRecovery ? 'Wrong recovery key or sync token!' : 'Wrong password or sync token!')
								: `Could not verify password with sync server (${
									$tw.utils.htmlEncode(authRes.reason || '')
								}). Check your connection and try again.`;
							host.modal.setFeedback(`<p class="tiddlypwa-form-error">${errMsg}</p>`);
							checked = false;
							continue;
						}
						if (
							authRes.pairingRequired &&
							!authRes.deviceRegistered &&
							!host._pendingPairingTicket &&
							!deviceApprovedViaPairing
						) {
							const approved = await ensurePostAuthPairingApproved(bootstrapEndpoint.url, bootstrapEndpoint.token);
							if (!approved) {
								host.enckeys = undefined;
								host.mackey = undefined;
								host.basebits = undefined;
								unlockedFromLegacyV1 = false;
								legacyV1Secret = null;
								host.modal.setFeedback(
									'<p class="tiddlypwa-form-error">Browser approval is required before syncing. Pair with an existing browser or apply a one-time Admin Pair Link.</p>',
								);
								checked = false;
								continue;
							}
						}
					}
					checked = await host.initialRead();
					if (!checked) {
						host.enckeys = undefined;
						host.mackey = undefined;
						host.basebits = undefined;
						unlockedFromLegacyV1 = false;
						legacyV1Secret = null;
						if (createdNewV2) {
							host.keyEnvelope = null;
							host.keyEnvelopeVersion = 0;
							host.salt = undefined;
							createdNewV2 = false;
						}
						host.modal.setFeedback(
							`<p class="tiddlypwa-form-error">${usingRecovery ? 'Wrong recovery key!' : 'Wrong password!'}</p>`,
						);
					}
				} catch (e) {
					const err = e as { name?: string; message?: string } | null;
					console.error('Unlock failed:', e);
					host.enckeys = undefined;
					host.mackey = undefined;
					host.basebits = undefined;
					unlockedFromLegacyV1 = false;
					legacyV1Secret = null;
					if (createdNewV2) {
						host.keyEnvelope = null;
						host.keyEnvelopeVersion = 0;
						host.salt = undefined;
						createdNewV2 = false;
					}
					let errMsg: string;
					if (usingRecovery) {
						errMsg = 'Invalid or wrong recovery key!';
					} else if (host.keyEnvelope && err?.name === 'OperationError') {
						errMsg = 'Wrong password!';
					} else {
						errMsg = `Unlock failed: ${$tw.utils.htmlEncode(err?.message || String(e))}`;
					}
					host.modal.setFeedback(`<p class="tiddlypwa-form-error">${errMsg}</p>`);
					checked = false;
				}
			}
			if (checked && unlockedFromLegacyV1 && legacyV1Secret && host.basebits && !host.keyEnvelope) {
				try {
					host.modal?.setProgress(null, 'Upgrading encryption envelope…');
					const kdf = cryptoEnvelope.DEFAULT_KDF_PARAMS;
					const v2Salt = crypto.getRandomValues(new Uint8Array(32));
					const kekBytes = await AW.hashOnce(utfenc.encode(legacyV1Secret), v2Salt, {
						m: kdf.m,
						t: kdf.t,
						p: kdf.p,
					});
					host.keyEnvelope = await cryptoEnvelope.createV2Envelope({
						dek: host.basebits,
						kekBytes,
						passphraseSalt: v2Salt,
						kdfParams: kdf,
					});
					host.keyEnvelopeVersion = 0;
					host.salt = v2Salt;
					upgradedLegacyV1 = true;
				} catch (upgradeErr) {
					console.warn('Auto-upgrade from legacy v1 to v2 key envelope failed:', upgradeErr);
				} finally {
					legacyV1Secret = null;
				}
			}
		} finally {
			AW.disposePrewarmed?.();
		}
		if (!checked) return;
		clearManualLockFlag(host);
		if (
			deviceApprovedViaPairing ||
			host._pendingPairingTicket ||
			(freshDb && bootstrapEndpoint?.token) ||
			prefetchedBootstrap?.pairingRequired === false
		) {
			clearDeviceRevokedFlags(host);
		}
		const wantTrustDevice = Boolean(host.modal?.isTrustDeviceChecked?.());
		if (freshDb || envelopeUpdatedFromBootstrap || upgradedLegacyV1) {
			await host.saveMetadata();
		}
		if (wantTrustDevice && !host.biometricSession && host.persistTrustedDeviceSession) {
			await host.persistTrustedDeviceSession({ silent: true });
		} else if (hasTrustedSession && !wantTrustDevice && !host.biometricSession) {
			await host.clearSessionRecord();
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'no' });
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrustedDevice', text: 'no' });
			host.broadcastTabEvent({ type: 'session-updated', remembered: false, biometric: false });
		}
		if (bootstrapEndpoint?.url && bootstrapEndpoint?.token) {
			const primaryServer = {
				url: bootstrapEndpoint.url,
				token: bootstrapEndpoint.token,
				lastSeq: 0,
				lastSync: new Date(0),
			};
			await host.putPrimarySyncServer(primaryServer);
			if (freshDb && serverState === 'fresh' && hasPendingSeed) {
				await applyPendingWikiSeed(host, primaryServer);
			}
			host.backgroundSync();
		}
		afterUnlock(host, freshDb, { upgradedLegacyV1 });
		return;
	} else {
		host.modal?.setProgress(0, 'Unlocking your wiki…');
		await host.initialRead();
	}
	afterUnlock(host, freshDb);
}

export function afterUnlock(
	host: PwaStorageHost,
	freshDb: boolean,
	opts: { upgradedLegacyV1?: boolean } = {},
): void {
	const $tw = getTw();
	host.reflectSplashCache();
	if (host.modal) {
		host.modal.close();
		delete host.modal;
	}
	host.releaseBoot();
	host.initVaultLock();
	host.syncWakeLockPin();
	host.syncAppBadge({ clearUnreadPush: true });
	(async () => {
		// Pre-warm non-extractable ECDSA P-256 device identity in RAM for keepalive teardown syncs
		await host.ensureLocalDeviceIdentity().catch((e) => console.warn('Failed to pre-warm device identity:', e));
		await host.drainStagedCaptures();
		try {
			const osLaunch = host.getOsLaunch();
			if (osLaunch && typeof osLaunch.flushPending === 'function') {
				await osLaunch.flushPending($tw);
			}
		} catch (e) {
			console.warn('Failed to flush pending OS launch actions:', e);
		}
		await host.stripExpiredLocalTrashPayloads();
		await host.updateTrashCount();
		await host.reflectSyncServers();
		if (
			opts.upgradedLegacyV1 &&
			host.keyEnvelope &&
			!host.keyEnvelopeVersion &&
			host.basebits &&
			!host.deviceRevoked
		) {
			try {
				const servers = host.db ? await host.getSyncServers() : [];
				const online = typeof navigator === 'undefined' || navigator.onLine !== false;
				if (servers.length > 0 && online) {
					const confirmedVersion = await pushKeyEnvelopeToServers(host, host.keyEnvelope, host.basebits);
					host.keyEnvelopeVersion = confirmedVersion;
					await host.saveMetadata();
					host.reflectCryptoStatus();
				}
			} catch (e) {
				console.warn('Failed to upload auto-upgraded v2 key envelope:', e);
			}
		}
		await migrateLegacyServerPlugins(host).catch((e) => console.warn('Legacy server plugin migration failed:', e));
		host.reflectStorageInfo();
		if (host.salt) {
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWASalt',
				text: await b64enc(host.salt),
			});
		}
		await host.probeBiometricCapabilities();
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAMasterKeyInMemory',
			text: host.basebits ? 'yes' : 'no',
		});
		host.reflectCryptoStatus();
		await host.reflectPrfSlots();
		await host.updatePairUrl({ mintTicket: true });
	})().catch((e) => console.error(e));
	host.ensureSaverHydrationWrapper();
	void host.initServiceWorker();
	if (freshDb && navigator.storage?.persist) {
		navigator.storage.persist().then(() => host.reflectStorageInfo()).catch(() => {});
	}
}
