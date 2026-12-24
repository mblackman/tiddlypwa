/**
 * Cryptographic Session Management, Master DEK Subkey Derivation, WebAuthn PRF Slots,
 * Passphrase Rotation, Recovery Keys, and Vault Auto-Lock (`src/client/crypto/session.ts`).
 */

import { clearLocalDeviceIdentity, updateServerClockOffset } from '../pwa/devices-sharing.ts';
import * as cryptoEnvelope from '../shared/crypto_envelope.ts';
import type { KeyEnvelopeV2, PrfKeySlot } from '../shared/crypto_envelope.ts';
import { b64dec, b64enc, b64urlEnc } from '../shared/encoding.ts';
import {
	adb,
	arrayEq,
	type BiometricSessionRecord,
	getManualLockStorageKey,
	getTw,
	isDraftTiddler,
	LOCKED_REASON_SESSION_KEY,
	PRESERVE_DRAFTS_SESSION_KEY,
	type PwaStorageHost,
	toBufferSource,
	utfenc,
	type VaultLockControllerLike,
} from '../shared/runtime.ts';
import { clearTwUnloadTasks, suppressSyncerBeforeUnload } from '../tw5/tw5-bridge.ts';

interface ShareLinkModLike {
	deriveShareMetaKey?: (basekey: CryptoKey) => Promise<CryptoKey>;
}

interface VaultLockModLike {
	VaultLockController?: new (opts: Record<string, unknown>) => VaultLockControllerLike;
	parseAutoLockConfig?: (raw: Record<string, unknown>) => Record<string, unknown>;
}

interface ArgonWorkerLike {
	new (): {
		ready: Promise<unknown>;
		hash: (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) => Promise<Uint8Array<ArrayBuffer>>;
		terminate: () => void;
	};
	hashOnce?: (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) => Promise<Uint8Array<ArrayBuffer>>;
}

interface PrfClientExtResults {
	prf?: {
		enabled?: boolean;
		results?: {
			first?: ArrayBuffer;
		};
	};
}

export async function deriveKeysFromBasebits(
	host: PwaStorageHost,
	basebits: Uint8Array | ArrayBuffer,
	shareLinkMod?: ShareLinkModLike | null,
): Promise<void> {
	const dekBytes = toBufferSource(basebits);
	const basekey = await crypto.subtle.importKey('raw', dekBytes, 'HKDF', false, ['deriveKey', 'deriveBits']);
	host.enckeys = await cryptoEnvelope.deriveTiddlerEncKeysFromBasebits(dekBytes);
	host.mackey = await crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.titles'), info: new Uint8Array() },
		basekey,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	host.pushKey = await crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.push'), info: new Uint8Array() },
		basekey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	);
	host.deviceMetaKey = await crypto.subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.devices'), info: new Uint8Array() },
		basekey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	);
	host.shareMetaKey = shareLinkMod && typeof shareLinkMod.deriveShareMetaKey === 'function'
		? await shareLinkMod.deriveShareMetaKey(basekey)
		: await crypto.subtle.deriveKey(
			{ name: 'HKDF', hash: 'SHA-256', salt: utfenc.encode('tiddly.pwa.shares'), info: new Uint8Array() },
			basekey,
			{ name: 'AES-GCM', length: 256 },
			false,
			['encrypt', 'decrypt'],
		);
	try {
		const edSeed = new Uint8Array(
			await crypto.subtle.deriveBits(
				{
					name: 'HKDF',
					hash: 'SHA-256',
					salt: utfenc.encode('tiddly.pwa.watchers.ed25519'),
					info: new Uint8Array(),
				},
				basekey,
				256,
			),
		);
		const pkcs8Prefix = new Uint8Array([
			0x30,
			0x2e,
			0x02,
			0x01,
			0x00,
			0x30,
			0x05,
			0x06,
			0x03,
			0x2b,
			0x65,
			0x70,
			0x04,
			0x22,
			0x04,
			0x20,
		]);
		const pkcs8 = new Uint8Array(48);
		pkcs8.set(pkcs8Prefix, 0);
		pkcs8.set(edSeed, 16);
		const tempKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
		const jwk = await crypto.subtle.exportKey('jwk', tempKey);
		host.watcherPubKeyB64 = jwk.x ?? null;
		host.watcherSignKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
	} catch (e) {
		console.warn('Ed25519 WebCrypto key derivation unavailable in this browser:', e);
		host.watcherPubKeyB64 = null;
		host.watcherSignKey = null;
	}
}

export async function probeBiometricCapabilities(host: PwaStorageHost): Promise<'yes' | 'unknown' | 'no'> {
	const pkc = typeof globalThis !== 'undefined'
		? (globalThis as unknown as {
			PublicKeyCredential?: { getClientCapabilities?: () => Promise<Record<string, boolean>> };
			isSecureContext?: boolean;
		})
		: null;
	const available = Boolean(pkc?.PublicKeyCredential && pkc?.isSecureContext);
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWABiometricAvailable',
		text: available ? 'yes' : 'no',
	});
	let prfSupported: 'yes' | 'unknown' | 'no' = 'unknown';
	if (!available) {
		prfSupported = 'no';
	} else if (typeof pkc?.PublicKeyCredential?.getClientCapabilities === 'function') {
		try {
			const caps = await pkc.PublicKeyCredential.getClientCapabilities();
			if (caps && typeof caps === 'object' && 'extension:prf' in caps) {
				prfSupported = caps['extension:prf'] ? 'yes' : 'no';
			}
		} catch (_e) {
			prfSupported = 'unknown';
		}
	}
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWABiometricPrfSupported',
		text: prfSupported,
	});
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWABiometricPendingStep2',
		text: host.pendingBiometricStep2 ? 'yes' : 'no',
	});
	return prfSupported;
}

export async function reflectPrfSlots(host: PwaStorageHost): Promise<void> {
	const existingSlotTids = host.wiki.getTiddlersWithTag('$:/temp/TiddlyPWAPrfSlot');
	for (const t of existingSlotTids) {
		host.wiki.deleteTiddler(t);
	}
	const syncedSlots = Array.isArray(host.keyEnvelope?.prfSlots) ? host.keyEnvelope!.prfSlots! : [];
	const seenSlotIds = new Set<string>();
	const entries: Array<{ slotId: string; label: string; synced: boolean; createdAt: number }> = [];
	for (const slot of syncedSlots) {
		if (!slot || typeof slot.slotId !== 'string') continue;
		seenSlotIds.add(slot.slotId);
		let label = 'Synced Passkey';
		if (host.basebits && slot.labelIv && slot.labelCt) {
			try {
				const dec = await cryptoEnvelope.decryptPrfSlotLabel({ dek: host.basebits, slot });
				if (dec) label = dec;
			} catch (_e) {
				label = 'Synced Passkey';
			}
		}
		const createdAt = typeof slot.createdAt === 'number' ? slot.createdAt : 0;
		entries.push({
			slotId: slot.slotId,
			label,
			synced: slot.synced !== false,
			createdAt,
		});
	}
	if (host.biometricSession) {
		const localId = host.biometricSession.slotId || 'local-legacy';
		if (!seenSlotIds.has(localId)) {
			let label = 'This Device';
			if (host.basebits && host.biometricSession.slot?.labelIv && host.biometricSession.slot?.labelCt) {
				try {
					const dec = await cryptoEnvelope.decryptPrfSlotLabel({
						dek: host.basebits,
						slot: host.biometricSession.slot,
					});
					if (dec) label = dec;
				} catch (_e) {
					label = 'This Device';
				}
			}
			const createdAt = host.biometricSession.createdAt instanceof Date
				? host.biometricSession.createdAt.getTime()
				: (typeof host.biometricSession.createdAt === 'number' ? host.biometricSession.createdAt : 0);
			entries.push({
				slotId: localId,
				label,
				synced: false,
				createdAt,
			});
		}
	}
	for (const entry of entries) {
		const createdDisplay = entry.createdAt > 0 ? new Date(entry.createdAt).toLocaleDateString() : 'Unknown';
		host.wiki.addTiddler({
			title: `$:/temp/TiddlyPWAPrfSlot/${entry.slotId}`,
			tags: '$:/temp/TiddlyPWAPrfSlot',
			'slot-id': entry.slotId,
			label: entry.label,
			synced: entry.synced ? 'yes' : 'no',
			'created-at': String(entry.createdAt || 0).padStart(15, '0'),
			'created-display': createdDisplay,
		});
	}
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWABiometricConfigured',
		text: (host.biometricSession || syncedSlots.length > 0) ? 'yes' : 'no',
	});
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWALocalBiometric',
		text: host.biometricSession ? 'yes' : 'no',
	});
}

export async function unwrapBasebitsWithPassphrase(
	host: PwaStorageHost,
	passphrase: string,
	getArgonWorker: () => ArgonWorkerLike,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!host.keyEnvelope || host.keyEnvelope.version !== 2) {
		throw new Error('Key envelope v2 is required for step-up verification.');
	}
	const kdf = host.keyEnvelope.kdf || cryptoEnvelope.DEFAULT_KDF_PARAMS;
	const slotSalt = b64dec(host.keyEnvelope.passphraseSlot.salt);
	const AW = getArgonWorker();
	const argon = new AW();
	let kekBytes: Uint8Array<ArrayBuffer>;
	try {
		await argon.ready;
		kekBytes = await argon.hash(utfenc.encode(passphrase), slotSalt, {
			m: kdf.m,
			t: kdf.t,
			p: kdf.p,
		});
	} finally {
		argon.terminate();
	}
	return await cryptoEnvelope.unwrapDekWithKek({
		envelope: host.keyEnvelope,
		kekBytes,
	});
}

async function buildPrfAssertionInputs(prfSlots: PrfKeySlot[]): Promise<{
	allowCredentials: PublicKeyCredentialDescriptor[];
	prfExt: Record<string, unknown>;
	slotByB64Url: Map<string, PrfKeySlot>;
}> {
	const allowCredentials: PublicKeyCredentialDescriptor[] = [];
	const evalByCredential: Record<string, { first: Uint8Array<ArrayBuffer> }> = {};
	const slotByB64Url = new Map<string, PrfKeySlot>();
	for (const slot of prfSlots) {
		const credBytes = b64dec(slot.credId);
		const credIdUrl = await b64urlEnc(credBytes);
		allowCredentials.push({
			id: credBytes,
			type: 'public-key',
			...(Array.isArray(slot.transports) && slot.transports.length > 0
				? { transports: slot.transports as AuthenticatorTransport[] }
				: {}),
		});
		evalByCredential[credIdUrl] = { first: b64dec(slot.prfSalt) };
		slotByB64Url.set(credIdUrl, slot);
	}
	const prfExt = prfSlots.length === 1
		? { eval: { first: b64dec(prfSlots[0].prfSalt) }, evalByCredential }
		: { evalByCredential };
	return { allowCredentials, prfExt, slotByB64Url };
}

interface PendingBiometricStep2State {
	credId: Uint8Array<ArrayBuffer>;
	prfSalt: Uint8Array<ArrayBuffer>;
	transports: string[];
	label: string;
	synced: boolean;
	stepUpDek?: Uint8Array<ArrayBuffer> | null;
	stepUpTimer?: ReturnType<typeof setTimeout> | null;
	[key: string]: unknown;
}

function clearPendingBiometricStep2(host: PwaStorageHost): void {
	const pending = host.pendingBiometricStep2 as PendingBiometricStep2State | null | undefined;
	if (pending) {
		if (pending.stepUpTimer) {
			clearTimeout(pending.stepUpTimer);
			pending.stepUpTimer = null;
		}
		if (pending.stepUpDek instanceof Uint8Array) {
			pending.stepUpDek.fill(0);
			pending.stepUpDek = null;
		}
	}
	host.pendingBiometricStep2 = null;
}

let activeStepUpModal = false;

export async function unwrapBasebitsWithPrfForStepUp(host: PwaStorageHost): Promise<Uint8Array<ArrayBuffer>> {
	if (!globalThis.PublicKeyCredential || !globalThis.isSecureContext) {
		throw new Error('Passkeys are unavailable in this context.');
	}
	const rpId = globalThis.location.hostname;
	if (host.biometricSession) {
		const credId = host.biometricSession.credId instanceof ArrayBuffer
			? new Uint8Array(host.biometricSession.credId)
			: new Uint8Array(host.biometricSession.credId);
		const prfSalt = host.biometricSession.prfSalt instanceof Uint8Array
			? host.biometricSession.prfSalt
			: new Uint8Array(host.biometricSession.prfSalt);
		const assertion = (await navigator.credentials.get({
			publicKey: {
				challenge: crypto.getRandomValues(new Uint8Array(32)),
				rpId,
				allowCredentials: [{ id: credId, type: 'public-key' }],
				userVerification: 'required',
				extensions: { prf: { eval: { first: prfSalt } } } as AuthenticationExtensionsClientInputs,
			},
		})) as PublicKeyCredential | null;
		const extResults = assertion?.getClientExtensionResults
			? (assertion.getClientExtensionResults() as unknown as PrfClientExtResults)
			: null;
		const prfOutput = extResults?.prf?.results?.first;
		if (!prfOutput) throw new Error('Authenticator did not return PRF output.');
		if (host.biometricSession.slot) {
			return await cryptoEnvelope.unwrapDekWithPrfSlot({
				slot: host.biometricSession.slot,
				prfOutput: new Uint8Array(prfOutput),
				rpId: host.biometricSession.rpId || rpId,
			});
		}
		const kek = await cryptoEnvelope.derivePrfKek(new Uint8Array(prfOutput), prfSalt);
		const iv = host.biometricSession.iv instanceof Uint8Array
			? host.biometricSession.iv
			: new Uint8Array(host.biometricSession.iv);
		const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, kek, host.biometricSession.ciphertext);
		return new Uint8Array(plain);
	}
	const prfSlots = host.keyEnvelope?.prfSlots || [];
	if (prfSlots.length === 0) throw new Error('No passkey slots available for step-up.');
	const { allowCredentials, prfExt, slotByB64Url } = await buildPrfAssertionInputs(prfSlots);
	const assertion = (await navigator.credentials.get({
		publicKey: {
			challenge: crypto.getRandomValues(new Uint8Array(32)),
			rpId,
			allowCredentials,
			userVerification: 'required',
			extensions: { prf: prfExt } as AuthenticationExtensionsClientInputs,
		},
	})) as PublicKeyCredential | null;
	if (!assertion || !assertion.rawId) throw new Error('Passkey assertion failed.');
	const matched = slotByB64Url.get(await b64urlEnc(new Uint8Array(assertion.rawId))) ||
		(prfSlots.length === 1 ? prfSlots[0] : undefined);
	const extResults = assertion.getClientExtensionResults
		? (assertion.getClientExtensionResults() as unknown as PrfClientExtResults)
		: null;
	const prfOutput = extResults?.prf?.results?.first;
	if (!matched || !prfOutput) throw new Error('Passkey did not return matching PRF output.');
	return await cryptoEnvelope.unwrapDekWithPrfSlot({
		slot: matched,
		prfOutput: new Uint8Array(prfOutput),
		rpId,
	});
}

function promptStepUpForBasebits(
	host: PwaStorageHost,
	getArgonWorker: () => ArgonWorkerLike,
	reason: string,
	opts?: { confirmGestureLabel?: string },
): Promise<Uint8Array<ArrayBuffer> | null> {
	if (typeof document === 'undefined' || !document.body || activeStepUpModal) {
		return Promise.resolve(null);
	}
	activeStepUpModal = true;
	const hasPrf = Boolean(
		globalThis.PublicKeyCredential &&
			globalThis.isSecureContext &&
			(host.biometricSession || (host.keyEnvelope?.prfSlots && host.keyEnvelope.prfSlots.length > 0)),
	);
	return new Promise((resolve) => {
		let settled = false;
		let pendingGestureDek: Uint8Array<ArrayBuffer> | null = null;

		const dialog = document.createElement('dialog');
		dialog.className = 'tiddlypwa-stepup-dialog';
		dialog.setAttribute('data-testid', 'stepup-modal');
		dialog.setAttribute('aria-labelledby', 'tiddlypwa-stepup-title');

		const title = document.createElement('h3');
		title.id = 'tiddlypwa-stepup-title';
		title.className = 'tiddlypwa-stepup-title';
		title.textContent = 'Confirm Vault Access';
		dialog.appendChild(title);

		const desc = document.createElement('p');
		desc.className = 'tiddlypwa-stepup-desc';
		desc.textContent = `Verify your identity to ${reason}.`;
		dialog.appendChild(desc);

		const form = document.createElement('form');
		form.className = 'tiddlypwa-stepup-form';

		const passLabel = document.createElement('label');
		passLabel.className = 'tiddlypwa-field-label';
		passLabel.setAttribute('for', 'tiddlypwa-stepup-passphrase');
		passLabel.textContent = 'Master passphrase';
		form.appendChild(passLabel);

		const input = document.createElement('input');
		input.id = 'tiddlypwa-stepup-passphrase';
		input.className = 'tiddlypwa-input tiddlypwa-stepup-input';
		input.type = 'password';
		input.autocomplete = 'current-password';
		input.placeholder = 'Master passphrase';
		input.autofocus = true;
		input.setAttribute('data-testid', 'stepup-passphrase-input');
		form.appendChild(input);

		const feedback = document.createElement('div');
		feedback.className = 'tiddlypwa-stepup-feedback';
		feedback.setAttribute('role', 'alert');
		feedback.setAttribute('data-testid', 'stepup-feedback');
		form.appendChild(feedback);

		const actions = document.createElement('div');
		actions.className = 'tiddlypwa-stepup-actions';

		const cancelBtn = document.createElement('button');
		cancelBtn.type = 'button';
		cancelBtn.className = 'tiddlypwa-btn tiddlypwa-btn-secondary';
		cancelBtn.setAttribute('data-testid', 'stepup-cancel-btn');
		cancelBtn.textContent = 'Cancel';

		const submitBtn = document.createElement('button');
		submitBtn.type = 'submit';
		submitBtn.className = 'tiddlypwa-btn tiddlypwa-btn-primary';
		submitBtn.setAttribute('data-testid', 'stepup-submit-btn');
		submitBtn.textContent = 'Confirm';

		let bioBtn: HTMLButtonElement | null = null;

		const setBusy = (busy: boolean) => {
			input.disabled = busy;
			submitBtn.disabled = busy;
			if (bioBtn) bioBtn.disabled = busy;
		};

		const cleanup = (val: Uint8Array<ArrayBuffer> | null) => {
			if (settled) {
				if (val instanceof Uint8Array) val.fill(0);
				return;
			}
			settled = true;
			activeStepUpModal = false;
			if (pendingGestureDek && pendingGestureDek !== val) {
				pendingGestureDek.fill(0);
			}
			pendingGestureDek = null;
			try {
				dialog.returnValue = '';
				if (dialog.open) dialog.close();
				dialog.remove();
			} catch (_e) {
				// ignore DOM cleanup error
			}
			resolve(val);
		};

		const finishWithDek = (dek: Uint8Array<ArrayBuffer>) => {
			if (settled) {
				dek.fill(0);
				return;
			}
			if (opts?.confirmGestureLabel) {
				pendingGestureDek = dek;
				passLabel.hidden = true;
				input.hidden = true;
				input.value = '';
				if (bioBtn) bioBtn.hidden = true;
				submitBtn.hidden = true;
				feedback.textContent = '';
				desc.textContent = 'Identity confirmed. Click below to continue.';
				const continueBtn = document.createElement('button');
				continueBtn.type = 'button';
				continueBtn.className = 'tiddlypwa-btn tiddlypwa-btn-primary';
				continueBtn.setAttribute('data-testid', 'stepup-continue-btn');
				continueBtn.textContent = opts.confirmGestureLabel;
				continueBtn.addEventListener('click', () => {
					const ready = pendingGestureDek;
					pendingGestureDek = null;
					cleanup(ready);
				});
				actions.appendChild(continueBtn);
				continueBtn.focus();
				return;
			}
			cleanup(dek);
		};

		dialog.addEventListener('cancel', (evt) => {
			evt.preventDefault();
			cleanup(null);
		});
		dialog.addEventListener('close', () => {
			dialog.returnValue = '';
			if (!settled) cleanup(null);
		});
		cancelBtn.addEventListener('click', () => cleanup(null));

		if (hasPrf) {
			bioBtn = document.createElement('button');
			bioBtn.type = 'button';
			bioBtn.className = 'tiddlypwa-btn tiddlypwa-btn-secondary';
			bioBtn.setAttribute('data-testid', 'stepup-biometric-btn');
			bioBtn.textContent = 'Use Passkey';
			bioBtn.addEventListener('click', async () => {
				setBusy(true);
				feedback.textContent = 'Waiting for passkey…';
				try {
					const dek = await unwrapBasebitsWithPrfForStepUp(host);
					finishWithDek(dek);
				} catch (e) {
					if (settled) return;
					const err = e as { message?: string } | null;
					feedback.textContent = err?.message || 'Passkey verification failed.';
					setBusy(false);
				}
			});
			actions.appendChild(bioBtn);
		}

		actions.appendChild(cancelBtn);
		actions.appendChild(submitBtn);
		form.appendChild(actions);

		form.addEventListener('submit', async (evt) => {
			evt.preventDefault();
			const pass = input.value;
			if (!pass) {
				feedback.textContent = 'Please enter your master passphrase.';
				input.focus();
				return;
			}
			setBusy(true);
			feedback.textContent = 'Verifying…';
			try {
				const dek = await unwrapBasebitsWithPassphrase(host, pass, getArgonWorker);
				finishWithDek(dek);
			} catch (e) {
				if (settled) return;
				const err = e as { name?: string; message?: string } | null;
				feedback.textContent = err?.name === 'OperationError'
					? 'Wrong passphrase. Please try again.'
					: (err?.message || 'Passphrase verification failed.');
				setBusy(false);
				input.value = '';
				input.focus();
			}
		});

		dialog.appendChild(form);
		document.body.appendChild(dialog);
		if (typeof dialog.showModal === 'function') {
			dialog.showModal();
		} else {
			dialog.setAttribute('open', '');
		}
		input.focus();
	});
}

export async function withStepUpBasebits<T>(
	host: PwaStorageHost,
	getArgonWorker: () => ArgonWorkerLike,
	reason: string,
	fn: (basebits: Uint8Array<ArrayBuffer>) => Promise<T>,
	opts?: { confirmGestureLabel?: string },
): Promise<T | null> {
	if (host.basebits) {
		return await fn(host.basebits);
	}
	const transient = await promptStepUpForBasebits(host, getArgonWorker, reason, opts);
	if (!transient) return null;
	try {
		return await fn(transient);
	} finally {
		transient.fill(0);
	}
}

export async function finishPrfEnrollment(
	host: PwaStorageHost,
	params: {
		credId: Uint8Array<ArrayBuffer>;
		prfSalt: Uint8Array<ArrayBuffer>;
		prfOutput: Uint8Array<ArrayBuffer>;
		transports?: string[];
		label?: string;
		synced?: boolean;
		dekOverride?: Uint8Array<ArrayBuffer>;
	},
): Promise<void> {
	const { credId, prfSalt, prfOutput, transports = [], label = 'This Device', synced = false, dekOverride } = params;
	const dek = dekOverride || host.basebits;
	if (!dek) throw new Error('Vault must be unlocked with basebits to enroll PRF');
	const rpId = globalThis.location.hostname;
	const slot = await cryptoEnvelope.createPrfSlot({
		dek,
		credId,
		prfSalt,
		prfOutput,
		rpId,
		label,
		transports,
		synced,
	});
	const sessionRecord: BiometricSessionRecord = {
		mode: 'biometric_prf',
		version: 2,
		slotId: slot.slotId,
		credId: credId.buffer.slice(credId.byteOffset, credId.byteOffset + credId.byteLength),
		prfSalt,
		iv: b64dec(slot.iv),
		ciphertext: b64dec(slot.wrappedDek).buffer,
		slot,
		rpId,
		createdAt: new Date(slot.createdAt),
	};
	if (synced && host.keyEnvelope && host.keyEnvelope.version === 2) {
		const updatedEnvelope = await cryptoEnvelope.addPrfSlot({
			envelope: host.keyEnvelope,
			dek,
			credId,
			prfSalt,
			prfOutput,
			rpId,
			label,
			transports,
			synced: true,
			slotId: slot.slotId,
			createdAt: slot.createdAt,
		});
		const confirmedVersion = await pushKeyEnvelopeToServers(host, updatedEnvelope, dek);
		host.keyEnvelope = updatedEnvelope;
		host.keyEnvelopeVersion = confirmedVersion;
		await saveMetadata(host);
	}
	await host.putSessionRecord(sessionRecord as unknown as Record<string, unknown>);
	host.biometricSession = sessionRecord;
	host.pendingBiometricStep2 = null;
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'yes' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: 'yes' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'no' });
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrustedDevice', text: 'no' });
	host.initVaultLock();
	host.wiki.deleteTiddler('$:/temp/TiddlyPWAPrfSlotLabel');
	host.broadcastTabEvent({ type: 'session-updated', remembered: false, biometric: true });
	await reflectPrfSlots(host);
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWABiometricNotice',
		text: synced
			? 'Synced Passkey Unlock is now enabled and saved to your encrypted key envelope.'
			: 'Biometric Unlock is now enabled on this device.',
	});
}

export async function handleEnableBiometrics(
	host: PwaStorageHost,
	getArgonWorker?: () => ArgonWorkerLike,
): Promise<void> {
	if (!globalThis.PublicKeyCredential || !globalThis.isSecureContext) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWABiometricNotice',
			text: 'WebAuthn biometrics is not supported in this browser or context (HTTPS is required).',
		});
		return;
	}
	const runWithDek = async (dek: Uint8Array<ArrayBuffer>): Promise<void> => {
		const label = (host.wiki.getTiddlerText('$:/temp/TiddlyPWAPrfSlotLabel', '') || '').trim() || 'This Device';
		const wantSynced = host.wiki.getTiddlerText('$:/temp/TiddlyPWAPrfSlotSynced', 'no').trim() === 'yes' &&
			Boolean(host.keyEnvelope && host.keyEnvelope.version === 2);
		const siteTitle = (host.wiki.getTiddlerText('$:/SiteTitle', '') || '').trim();
		const scopeHint = (host.getScopePath?.() || '/').replace(/^\/+|\/+$/g, '').slice(0, 12);
		const passkeyDisplayName = siteTitle
			? `${siteTitle} (TiddlyPWA)`
			: (scopeHint ? `TiddlyPWA (${scopeHint})` : 'TiddlyPWA Wiki');
		const passkeyUserName = scopeHint ? `tiddlypwa-${scopeHint}` : 'tiddlypwa-user';
		try {
			const prfSalt = crypto.getRandomValues(new Uint8Array(32));
			const authenticatorSelection: AuthenticatorSelectionCriteria = wantSynced
				? { userVerification: 'required', residentKey: 'required' }
				: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' };
			const credential = (await navigator.credentials.create({
				publicKey: {
					challenge: crypto.getRandomValues(new Uint8Array(32)),
					rp: { name: 'TiddlyPWA', id: globalThis.location.hostname },
					user: {
						id: crypto.getRandomValues(new Uint8Array(16)),
						name: passkeyUserName,
						displayName: passkeyDisplayName,
					},
					pubKeyCredParams: [
						{ alg: -7, type: 'public-key' },
						{ alg: -257, type: 'public-key' },
					],
					authenticatorSelection,
					extensions: {
						prf: {
							eval: { first: prfSalt },
						},
					} as AuthenticationExtensionsClientInputs,
				},
			})) as PublicKeyCredential | null;
			if (!credential || !credential.rawId) {
				throw new Error('Credential creation returned no rawId');
			}
			const credId = new Uint8Array(credential.rawId);
			const respWithTransports = credential.response as AuthenticatorAttestationResponse & {
				getTransports?: () => string[];
			};
			const transports = typeof respWithTransports?.getTransports === 'function'
				? respWithTransports.getTransports()
				: [];
			const extResults = credential.getClientExtensionResults
				? (credential.getClientExtensionResults() as unknown as PrfClientExtResults)
				: null;
			const prfOutput = extResults?.prf?.results?.first;
			if (prfOutput) {
				await finishPrfEnrollment(host, {
					credId,
					prfSalt,
					prfOutput: new Uint8Array(prfOutput),
					transports,
					label,
					synced: wantSynced,
					dekOverride: dek,
				});
				return;
			}
			if (extResults?.prf?.enabled === true) {
				clearPendingBiometricStep2(host);
				let stepUpDek: Uint8Array<ArrayBuffer> | null = null;
				let stepUpTimer: ReturnType<typeof setTimeout> | null = null;
				if (!host.basebits) {
					stepUpDek = new Uint8Array(new ArrayBuffer(dek.byteLength));
					stepUpDek.set(dek);
					stepUpTimer = setTimeout(() => {
						clearPendingBiometricStep2(host);
						host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
					}, 120_000);
				}
				host.pendingBiometricStep2 = {
					credId,
					prfSalt,
					transports,
					label,
					synced: wantSynced,
					stepUpDek,
					stepUpTimer,
				} as PendingBiometricStep2State;
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'yes' });
				host.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricNotice',
					text: 'Passkey created. Tap "Tap Again to Finish Activation" to derive the encryption key.',
				});
				return;
			}
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricNotice',
				text: 'Your device or authenticator does not support the WebAuthn PRF extension for hardware encryption.',
			});
		} catch (e) {
			const err = e as { message?: string } | null;
			console.error('Failed to enable biometrics:', e);
			clearPendingBiometricStep2(host);
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricNotice',
				text: 'Failed to enable biometrics: ' + (err?.message || String(e)),
			});
		}
	};
	if (host.basebits) {
		await runWithDek(host.basebits);
		return;
	}
	if (!getArgonWorker) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWABiometricNotice',
			text: 'Please verify your master password before enabling biometrics.',
		});
		return;
	}
	const ran = await withStepUpBasebits(
		host,
		getArgonWorker,
		'add a passkey or biometric unlock',
		runWithDek,
		{ confirmGestureLabel: 'Continue to Passkey' },
	);
	if (ran === null) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWABiometricNotice',
			text: 'Passkey enrollment cancelled.',
		});
	}
}

export async function handleConfirmBiometricsStep2(
	host: PwaStorageHost,
	getArgonWorker?: () => ArgonWorkerLike,
): Promise<void> {
	const pending = host.pendingBiometricStep2 as PendingBiometricStep2State | null;
	if (!pending) {
		clearPendingBiometricStep2(host);
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
		return;
	}
	const runWithDek = async (dek: Uint8Array<ArrayBuffer>): Promise<void> => {
		try {
			const assertion = (await navigator.credentials.get({
				publicKey: {
					challenge: crypto.getRandomValues(new Uint8Array(32)),
					rpId: globalThis.location.hostname,
					allowCredentials: [{ id: pending.credId, type: 'public-key' }],
					userVerification: 'required',
					extensions: {
						prf: { eval: { first: pending.prfSalt } },
					} as AuthenticationExtensionsClientInputs,
				},
			})) as PublicKeyCredential | null;
			const extResults = assertion?.getClientExtensionResults
				? (assertion.getClientExtensionResults() as unknown as PrfClientExtResults)
				: null;
			const prfOutput = extResults?.prf?.results?.first;
			if (!prfOutput) {
				clearPendingBiometricStep2(host);
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
				host.wiki.addTiddler({
					title: '$:/status/TiddlyPWABiometricNotice',
					text: 'Authenticator did not return PRF output on confirmation.',
				});
				return;
			}
			await finishPrfEnrollment(host, {
				credId: pending.credId,
				prfSalt: pending.prfSalt,
				prfOutput: new Uint8Array(prfOutput),
				transports: pending.transports,
				label: pending.label,
				synced: pending.synced,
				dekOverride: dek,
			});
		} catch (e) {
			const err = e as { message?: string } | null;
			console.error('Failed to confirm biometrics step 2:', e);
			clearPendingBiometricStep2(host);
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricNotice',
				text: 'Biometric confirmation failed: ' + (err?.message || String(e)),
			});
		}
	};
	const immediateDek = host.basebits || pending.stepUpDek || null;
	if (immediateDek) {
		try {
			await runWithDek(immediateDek);
		} finally {
			clearPendingBiometricStep2(host);
		}
		return;
	}
	if (!getArgonWorker) {
		clearPendingBiometricStep2(host);
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
		return;
	}
	await withStepUpBasebits(
		host,
		getArgonWorker,
		'finish passkey enrollment',
		runWithDek,
		{ confirmGestureLabel: 'Continue to Passkey' },
	);
}

export async function handleDisableBiometrics(host: PwaStorageHost): Promise<void> {
	await host.clearSessionRecord();
	host.biometricSession = null;
	clearPendingBiometricStep2(host);
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricPendingStep2', text: 'no' });
	host.broadcastTabEvent({ type: 'session-updated', remembered: false, biometric: false });
	host.broadcastTabEvent({ type: 'vault-locked' });
	await reflectPrfSlots(host);
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWABiometricNotice',
		text: 'Local Biometric Unlock has been disabled.',
	});
}

export async function handleRemovePrfSlot(
	host: PwaStorageHost,
	slotId: string,
	getArgonWorker?: () => ArgonWorkerLike,
): Promise<void> {
	if (!slotId) return;
	const isSyncedSlot = Boolean(host.keyEnvelope?.prfSlots?.some((s) => s.slotId === slotId));
	const doRemove = async (stepUpDek?: Uint8Array<ArrayBuffer> | null): Promise<void> => {
		try {
			let removedSynced = false;
			if (isSyncedSlot && host.keyEnvelope) {
				const updated = cryptoEnvelope.removePrfSlot({ envelope: host.keyEnvelope, slotId });
				const confirmedVersion = await pushKeyEnvelopeToServers(host, updated, stepUpDek || host.basebits);
				host.keyEnvelope = updated;
				host.keyEnvelopeVersion = confirmedVersion;
				await saveMetadata(host);
				removedSynced = true;
			}
			if (
				host.biometricSession &&
				(host.biometricSession.slotId === slotId || (!host.biometricSession.slotId && slotId === 'local-legacy'))
			) {
				await host.clearSessionRecord();
				host.biometricSession = null;
				host.broadcastTabEvent({ type: 'session-updated', remembered: false, biometric: false });
			}
			await reflectPrfSlots(host);
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricNotice',
				text: removedSynced ? 'Passkey slot removed and synced.' : 'Local biometric slot removed.',
			});
		} catch (e) {
			const err = e as { message?: string } | null;
			console.error('Failed to remove PRF slot:', e);
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricNotice',
				text: 'Failed to remove passkey slot: ' + (err?.message || String(e)),
			});
		}
	};
	if (isSyncedSlot && !host.basebits) {
		if (!getArgonWorker) {
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricNotice',
				text: 'Step-up verification is required before removing a synced passkey slot.',
			});
			return;
		}
		const ran = await withStepUpBasebits(host, getArgonWorker, 'remove a synced passkey slot', async (dek) => {
			await doRemove(dek);
		});
		if (ran === null) {
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWABiometricNotice',
				text: 'Passkey removal cancelled.',
			});
		}
		return;
	}
	await doRemove(host.basebits);
}

export async function unlockWithBiometrics(
	host: PwaStorageHost,
	sessionRecord: BiometricSessionRecord,
): Promise<boolean> {
	const rpId = sessionRecord.rpId || globalThis.location.hostname;
	const credIdBuf = toBufferSource(sessionRecord.credId);
	const prfSaltBuf = toBufferSource(sessionRecord.prfSalt);
	const assertion = (await navigator.credentials.get({
		publicKey: {
			challenge: crypto.getRandomValues(new Uint8Array(32)),
			rpId,
			allowCredentials: [{ id: credIdBuf, type: 'public-key' }],
			userVerification: 'required',
			extensions: {
				prf: { eval: { first: prfSaltBuf } },
			} as AuthenticationExtensionsClientInputs,
		},
	})) as PublicKeyCredential | null;
	const extResults = assertion?.getClientExtensionResults
		? (assertion.getClientExtensionResults() as unknown as PrfClientExtResults)
		: null;
	const prfOutput = extResults?.prf?.results?.first;
	if (!prfOutput) {
		throw new Error('Authenticator did not return PRF key material');
	}
	const prfBytes = new Uint8Array(prfOutput);
	let basebits: Uint8Array<ArrayBuffer>;
	let isLegacy = false;
	if (sessionRecord.version === 2 && sessionRecord.slot) {
		basebits = await cryptoEnvelope.unwrapDekWithPrfSlot({
			slot: sessionRecord.slot,
			prfOutput: prfBytes,
			rpId,
		});
	} else {
		isLegacy = true;
		basebits = await cryptoEnvelope.unwrapLegacyBiometricPrf({
			prfOutput: prfBytes,
			prfSalt: prfSaltBuf,
			iv: sessionRecord.iv,
			ciphertext: sessionRecord.ciphertext,
		});
	}
	host.basebits = basebits;
	await host.deriveKeysFromBasebits(basebits);
	const verified = await host.initialRead();
	if (!verified) {
		throw new Error('Biometric key verification failed');
	}
	if (isLegacy) {
		try {
			const upgradedSlot = await cryptoEnvelope.createPrfSlot({
				dek: basebits,
				credId: credIdBuf,
				prfSalt: prfSaltBuf,
				prfOutput: prfBytes,
				rpId,
				label: 'This Device',
				synced: false,
			});
			const upgradedRecord: BiometricSessionRecord = {
				mode: 'biometric_prf',
				version: 2,
				slotId: upgradedSlot.slotId,
				credId: sessionRecord.credId,
				prfSalt: prfSaltBuf,
				iv: b64dec(upgradedSlot.iv),
				ciphertext: b64dec(upgradedSlot.wrappedDek).buffer,
				slot: upgradedSlot,
				rpId,
				createdAt: sessionRecord.createdAt || new Date(),
			};
			await host.putSessionRecord(upgradedRecord as unknown as Record<string, unknown>);
			host.biometricSession = upgradedRecord;
		} catch (_e) {
			// Keep legacy session if silent upgrade fails
		}
	}
	return true;
}

export async function unlockWithSyncedPrfSlots(
	host: PwaStorageHost,
	prfSlots: PrfKeySlot[],
): Promise<boolean> {
	if (!Array.isArray(prfSlots) || prfSlots.length === 0) {
		throw new Error('No synced passkey slots configured');
	}
	const rpId = globalThis.location.hostname;
	const { allowCredentials, prfExt, slotByB64Url } = await buildPrfAssertionInputs(prfSlots);
	const assertion = (await navigator.credentials.get({
		publicKey: {
			challenge: crypto.getRandomValues(new Uint8Array(32)),
			rpId,
			allowCredentials,
			userVerification: 'required',
			extensions: { prf: prfExt } as AuthenticationExtensionsClientInputs,
		},
	})) as PublicKeyCredential | null;
	const extResults = assertion?.getClientExtensionResults
		? (assertion.getClientExtensionResults() as unknown as PrfClientExtResults)
		: null;
	const prfOutput = extResults?.prf?.results?.first;
	if (!prfOutput) {
		throw new Error('Authenticator did not return PRF key material');
	}
	const matchedUrl = assertion?.rawId ? await b64urlEnc(new Uint8Array(assertion.rawId)) : '';
	const matchedSlot = slotByB64Url.get(matchedUrl) || prfSlots[0];
	const basebits = await cryptoEnvelope.unwrapDekWithPrfSlot({
		slot: matchedSlot,
		prfOutput: new Uint8Array(prfOutput),
		rpId,
	});
	host.basebits = basebits;
	await host.deriveKeysFromBasebits(basebits);
	const verified = await host.initialRead();
	if (!verified) {
		throw new Error('Synced passkey verification failed');
	}
	try {
		const credBytes = b64dec(matchedSlot.credId);
		const cachedRecord: BiometricSessionRecord = {
			mode: 'biometric_prf',
			version: 2,
			slotId: matchedSlot.slotId,
			credId: credBytes.buffer.slice(credBytes.byteOffset, credBytes.byteOffset + credBytes.byteLength),
			prfSalt: b64dec(matchedSlot.prfSalt),
			iv: b64dec(matchedSlot.iv),
			ciphertext: b64dec(matchedSlot.wrappedDek).buffer,
			slot: matchedSlot,
			rpId,
			createdAt: new Date(matchedSlot.createdAt || Date.now()),
		};
		await host.putSessionRecord(cachedRecord as unknown as Record<string, unknown>);
		host.biometricSession = cachedRecord;
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: 'yes' });
	} catch (_e) {
		// Non-fatal if local cache write fails
	}
	return true;
}

export function isInstantOpenMode(host: PwaStorageHost): boolean {
	return host.wiki.getTiddlerText('$:/status/TiddlyPWARemembered') === 'yes' && !host.biometricSession;
}

export async function persistTrustedDeviceSession(
	host: PwaStorageHost,
	{ silent = false } = {},
): Promise<boolean> {
	if (!host.enckeys || !host.mackey) return false;
	const $tw = getTw();
	if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
		navigator.storage.persist().then(() => host.reflectStorageInfo()).catch(() => {});
	}
	try {
		await host.putSessionRecord({
			mode: 'trusted_device',
			trustedAt: Date.now(),
			enckeys: host.enckeys,
			mackey: host.mackey,
			pushKey: host.pushKey,
			deviceMetaKey: host.deviceMetaKey,
			shareMetaKey: host.shareMetaKey,
			watcherSignKey: host.watcherSignKey,
			watcherPubKeyB64: host.watcherPubKeyB64,
		});
		host.biometricSession = null;
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWARemembered', text: 'yes' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrustedDevice', text: 'yes' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWABiometricConfigured', text: 'no' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalBiometric', text: 'no' });
		host.initVaultLock();
		if (!silent) {
			$tw?.notifier?.display?.('$:/plugins/mblackman/tiddlypwa/notif-remembered');
		}
		host.broadcastTabEvent({ type: 'session-updated', remembered: true, biometric: false });
		return true;
	} catch (e) {
		const err = e as { name?: string; message?: string } | null;
		console.warn('Could not persist trusted device session:', e);
		const isCloneErr = err?.name === 'DataCloneError';
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWACryptoNotice',
			text: isCloneErr
				? 'This browser context (such as Private Browsing or Lockdown Mode) blocked saving persistent unlock keys. Continuing in Temporary mode.'
				: 'Could not save trusted device session: ' + (err?.message || String(e)),
		});
		return false;
	}
}

export function readAutoLockConfig(
	host: PwaStorageHost,
	vaultLockMod?: VaultLockModLike | null,
): Record<string, unknown> {
	const instantOpen = isInstantOpenMode(host);
	const idleMinutes = instantOpen ? '0' : host.wiki.getTiddlerText('$:/config/TiddlyPWA/AutoLockIdleMinutes', '0');
	const backgroundSeconds = instantOpen
		? 'off'
		: host.wiki.getTiddlerText('$:/config/TiddlyPWA/AutoLockOnBackgroundSeconds', 'off');
	const privacyVeilEnabled = host.wiki.getTiddlerText('$:/config/TiddlyPWA/PrivacyVeilEnabled', 'no');
	const privacyVeilOnBlur = host.wiki.getTiddlerText('$:/config/TiddlyPWA/PrivacyVeilOnBlur', 'no');
	if (vaultLockMod?.parseAutoLockConfig) {
		return vaultLockMod.parseAutoLockConfig({
			idleMinutes,
			backgroundSeconds,
			privacyVeilEnabled,
			privacyVeilOnBlur,
		});
	}
	return {
		idleTimeoutMs: 0,
		backgroundGraceMs: null,
		privacyVeilEnabled: false,
		veilOnBlur: false,
	};
}

function getLockedReasonStorageKey(scopePath: string): string {
	return `${LOCKED_REASON_SESSION_KEY}:${scopePath || '/'}`;
}

export function initVaultLock(
	host: PwaStorageHost,
	vaultLockMod?: VaultLockModLike | null,
): void {
	if (!vaultLockMod || typeof vaultLockMod.VaultLockController !== 'function') return;
	if (host.vaultLock) {
		host.vaultLock.stop();
		host.vaultLock = null;
	}
	const cfg = readAutoLockConfig(host, vaultLockMod);
	host.vaultLock = new vaultLockMod.VaultLockController({
		...cfg,
		onLock: (reason: string) => {
			host.lockVault({ reason });
		},
		onActivity: (at: number) => {
			host.broadcastTabEvent({ type: 'vault-activity', at });
		},
		isBusy: () => Boolean(host.isSyncing),
	});
	host.vaultLock.start();
	try {
		const lockedReasonKey = getLockedReasonStorageKey(host.getScopePath());
		const prevReason = globalThis.sessionStorage?.getItem(lockedReasonKey);
		if (prevReason) {
			globalThis.sessionStorage.removeItem(lockedReasonKey);
			host.wiki.addTiddler({
				title: '$:/status/TiddlyPWALockNotice',
				text: prevReason === 'manual' ? 'Wiki was locked manually.' : `Wiki was auto-locked (${prevReason}).`,
			});
		}
	} catch (_e) {
		// ignore sessionStorage errors
	}
}

export function syncVaultLockConfig(
	host: PwaStorageHost,
	vaultLockMod?: VaultLockModLike | null,
): void {
	if (!host.vaultLock) return;
	const cfg = readAutoLockConfig(host, vaultLockMod);
	if (typeof host.vaultLock.configure === 'function') {
		host.vaultLock.configure(cfg);
	} else if (typeof host.vaultLock.updateConfig === 'function') {
		host.vaultLock.updateConfig(cfg);
	}
}

export async function lockVault(
	host: PwaStorageHost,
	{ reason = 'manual', fromBroadcast = false } = {},
): Promise<void> {
	if (host._isLockingVault) return;
	host._isLockingVault = true;
	const $tw = getTw();
	try {
		if (host.vaultLock) {
			host.vaultLock.stop();
		}
		if (typeof document !== 'undefined' && document.documentElement?.classList) {
			document.documentElement.classList.add('tiddlypwa-veiled');
		}
		try {
			$tw.syncer?.processTaskQueue?.();
		} catch (_e) {
			// ignore syncer flush errors
		}
		if (host.db && host.mackey && host.enckeys) {
			const draftTitles: string[] = [];
			for (const title of host.wiki.allTitles()) {
				const tid = host.wiki.getTiddler(title);
				if (tid && isDraftTiddler(tid)) {
					draftTitles.push(title);
				}
			}
			for (const draftTitle of draftTitles) {
				const draftTid = host.wiki.getTiddler(draftTitle);
				if (draftTid) {
					try {
						await host._saveTiddler(draftTid);
					} catch (e) {
						console.warn('Could not persist draft before lock:', draftTitle, e);
					}
				}
			}
			const storyListTid = host.wiki.getTiddler('$:/StoryList');
			if (storyListTid) {
				try {
					await host._saveTiddler(storyListTid);
				} catch (_e) {
					// ignore storylist save error
				}
			}
		}
		try {
			const scopePath = host.getScopePath();
			const manualLockKey = getManualLockStorageKey(scopePath);
			const lockedReasonKey = getLockedReasonStorageKey(scopePath);
			globalThis.sessionStorage?.setItem(PRESERVE_DRAFTS_SESSION_KEY, '1');
			globalThis.sessionStorage?.setItem(lockedReasonKey, String(reason));
			if (reason === 'manual' && isInstantOpenMode(host)) {
				globalThis.sessionStorage?.setItem(manualLockKey, '1');
				try {
					globalThis.localStorage?.setItem(manualLockKey, '1');
				} catch (_lsErr) {
					// ignore localStorage errors
				}
			}
		} catch (_e) {
			// ignore sessionStorage errors
		}
		clearPendingBiometricStep2(host);
		host.stopRealtimeMonitor('paused');
		if (host.syncAbort) {
			try {
				host.syncAbort.abort();
			} catch (_e) {
				// ignore abort errors
			}
		}
		if (!fromBroadcast) {
			host.broadcastTabEvent({ type: 'vault-locked', reason });
		}
		host.cancelPendingPluginSnapshot?.();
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
		if (host.blobRegistry) {
			for (const uri of Array.from(host.blobRegistry.keys())) {
				try {
					URL.revokeObjectURL(uri);
				} catch (_e) {
					// ignore revoke errors
				}
			}
			host.blobRegistry.clear();
		}
		host.blobCache?.clear?.();
		suppressSyncerBeforeUnload($tw);
		if ($tw.saverHandler) {
			($tw.saverHandler as unknown as { isDirty?: () => boolean }).isDirty = () => false;
		}
		clearTwUnloadTasks($tw);
		globalThis.onbeforeunload = null;
		globalThis.location.reload();
	} catch (e) {
		host._isLockingVault = false;
		console.error('Failed to lock vault:', e);
	}
}

export async function updatePairUrl(
	host: PwaStorageHost,
	_opts: { mintTicket?: boolean } = {},
): Promise<void> {
	if (!host.db) return;
	// Active E2EE pairing sessions own `$:/temp/TiddlyPWAPairUrl` (#pair=<sessionId>.<qrSec>).
	// Never clobber an active session or write raw sync tokens into `$:/temp/TiddlyPWAPairUrl`.
	const pairStatus = host.wiki?.getTiddlerText?.('$:/status/TiddlyPWAPairStatus', 'idle');
	if (pairStatus === 'waiting' || pairStatus === 'claimed') {
		return;
	}
	let servers = [];
	try {
		servers = await host.getSyncServers();
	} catch (e) {
		console.warn('Could not read syncserver for pairing url', e);
		return;
	}
	if (servers.length === 0) {
		host.wiki.addTiddler({ title: '$:/temp/TiddlyPWAPairUrl', text: '' });
	}
}

export async function saveMetadata(host: PwaStorageHost): Promise<void> {
	if (!host.db) return;
	const metaRecord = {
		salt: host.salt,
		keyEnvelope: host.keyEnvelope || null,
		keyEnvelopeVersion: host.keyEnvelopeVersion || 0,
	};
	if (host.store && host.store.db === host.db) {
		await host.store.putMetadata(metaRecord);
		return;
	}
	await adb(host.db.transaction('metadata', 'readwrite').objectStore('metadata').put(metaRecord, 'meta'));
}

export function reflectCryptoStatus(host: PwaStorageHost): void {
	const isV2 = Boolean(host.keyEnvelope && host.keyEnvelope.version === 2);
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWAEncryptionVersion',
		text: isV2 ? 'v2' : 'v1',
	});
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWARecoveryKeyConfigured',
		text: isV2 && host.keyEnvelope?.recoverySlot ? 'yes' : 'no',
	});
}

export async function verifyCurrentPassphrase(
	host: PwaStorageHost,
	currentPassword: string,
	getArgonWorker: () => ArgonWorkerLike,
): Promise<boolean> {
	if (!host.basebits || !currentPassword) return false;
	const AW = getArgonWorker();
	const argon = new AW();
	try {
		await argon.ready;
		if (host.keyEnvelope) {
			const kdf = host.keyEnvelope.kdf || cryptoEnvelope.DEFAULT_KDF_PARAMS;
			const slotSalt = b64dec(host.keyEnvelope.passphraseSlot.salt);
			const kekBytes = await argon.hash(utfenc.encode(currentPassword), slotSalt, {
				m: kdf.m,
				t: kdf.t,
				p: kdf.p,
			});
			const unwrapped = await cryptoEnvelope.unwrapDekWithKek({
				envelope: host.keyEnvelope,
				kekBytes,
			});
			return arrayEq(unwrapped, host.basebits);
		}
		if (!host.salt) return false;
		const derived = await argon.hash(utfenc.encode(currentPassword), host.salt, { m: 1 << 17, t: 2 });
		return arrayEq(derived, host.basebits);
	} catch (_e) {
		return false;
	} finally {
		argon.terminate();
	}
}

export async function pushKeyEnvelopeToServers(
	host: PwaStorageHost,
	newEnvelope: KeyEnvelopeV2,
	stepUpDek?: Uint8Array<ArrayBuffer> | null,
): Promise<number> {
	const servers = host.db ? await host.getSyncServers() : [];
	const expectedVersion = host.keyEnvelopeVersion || 0;
	if (servers.length === 0) {
		return expectedVersion + 1;
	}
	let confirmedVersion = expectedVersion + 1;
	for (const server of servers) {
		try {
			const okJson = await host.rpcToServer(
				server,
				{
					op: 'update_key_envelope',
					keyEnvelope: newEnvelope,
					expectedVersion,
				},
				{ stepUpDek: stepUpDek || host.basebits },
			);
			if (typeof okJson.keyEnvelopeVersion === 'number') {
				confirmedVersion = okJson.keyEnvelopeVersion;
			}
		} catch (e) {
			const rpcErr = e as
				| { status?: number; data?: { keyEnvelope?: KeyEnvelopeV2; keyEnvelopeVersion?: number } }
				| null;
			if (rpcErr?.status === 409) {
				const conflictData = rpcErr.data || {};
				if (
					conflictData.keyEnvelope &&
					cryptoEnvelope.validateEnvelopeStructure(conflictData.keyEnvelope).valid &&
					typeof conflictData.keyEnvelopeVersion === 'number'
				) {
					host.keyEnvelope = conflictData.keyEnvelope;
					host.keyEnvelopeVersion = conflictData.keyEnvelopeVersion;
					host.salt = b64dec(conflictData.keyEnvelope.passphraseSlot.salt);
					await saveMetadata(host);
					reflectCryptoStatus(host);
				}
				throw new Error('Another device updated the encryption key envelope. Please try again.');
			}
			throw e;
		}
	}
	return confirmedVersion;
}

export async function handleRotatePassphrase(
	host: PwaStorageHost,
	getArgonWorker: () => ArgonWorkerLike,
): Promise<void> {
	const setNotice = (text: string) => host.wiki.addTiddler({ title: '$:/status/TiddlyPWACryptoNotice', text });
	const currentPass = host.wiki.getTiddlerText('$:/temp/TiddlyPWACurrentPassphrase') || '';
	const newPass = host.wiki.getTiddlerText('$:/temp/TiddlyPWANewPassphrase') || '';
	const confirmPass = host.wiki.getTiddlerText('$:/temp/TiddlyPWAConfirmPassphrase') || '';
	if (!currentPass) {
		setNotice('Please enter your current passphrase.');
		return;
	}
	if (!newPass) {
		setNotice('Please enter a new passphrase.');
		return;
	}
	if (newPass !== confirmPass) {
		setNotice('New passphrase and confirmation do not match.');
		return;
	}
	setNotice('Verifying current passphrase and rotating encryption key envelope…');
	let transientDek: Uint8Array<ArrayBuffer> | null = null;
	try {
		let dek = host.basebits || null;
		if (dek) {
			const valid = await verifyCurrentPassphrase(host, currentPass, getArgonWorker);
			if (!valid) {
				setNotice('Current passphrase is incorrect.');
				return;
			}
		} else {
			try {
				transientDek = await unwrapBasebitsWithPassphrase(host, currentPass, getArgonWorker);
				dek = transientDek;
			} catch (e) {
				const err = e as { name?: string; message?: string } | null;
				setNotice(
					err?.name === 'OperationError'
						? 'Current passphrase is incorrect.'
						: 'Failed to verify current passphrase: ' + (err?.message || String(e)),
				);
				return;
			}
		}
		const newSalt = crypto.getRandomValues(new Uint8Array(32));
		const kdfParams = cryptoEnvelope.DEFAULT_KDF_PARAMS;
		const AW = getArgonWorker();
		const argon = new AW();
		let newKekBytes: Uint8Array<ArrayBuffer>;
		try {
			await argon.ready;
			newKekBytes = await argon.hash(utfenc.encode(newPass), newSalt, {
				m: kdfParams.m,
				t: kdfParams.t,
				p: kdfParams.p,
			});
		} finally {
			argon.terminate();
		}
		const newEnvelope = host.keyEnvelope
			? await cryptoEnvelope.rotatePassphraseSlot({
				envelope: host.keyEnvelope,
				dek,
				newKekBytes,
				newPassphraseSalt: newSalt,
				kdfParams,
			})
			: await cryptoEnvelope.createV2Envelope({
				dek,
				kekBytes: newKekBytes,
				passphraseSalt: newSalt,
				kdfParams,
			});
		const newVersion = await pushKeyEnvelopeToServers(host, newEnvelope, dek);
		host.keyEnvelope = newEnvelope;
		host.keyEnvelopeVersion = newVersion;
		host.salt = newSalt;
		await saveMetadata(host);
		host.wiki.deleteTiddler('$:/temp/TiddlyPWACurrentPassphrase');
		host.wiki.deleteTiddler('$:/temp/TiddlyPWANewPassphrase');
		host.wiki.deleteTiddler('$:/temp/TiddlyPWAConfirmPassphrase');
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWASalt', text: await b64enc(host.salt) });
		reflectCryptoStatus(host);
		await updatePairUrl(host);
		setNotice('Passphrase changed successfully.');
	} catch (e) {
		const err = e as { message?: string } | null;
		console.error('Passphrase rotation failed:', e);
		setNotice('Failed to rotate passphrase: ' + (err?.message || String(e)));
	} finally {
		if (transientDek) transientDek.fill(0);
	}
}

export async function handleGenerateRecoveryKey(
	host: PwaStorageHost,
	getArgonWorker: () => ArgonWorkerLike,
): Promise<void> {
	const setNotice = (text: string) => host.wiki.addTiddler({ title: '$:/status/TiddlyPWACryptoNotice', text });
	const runWithDek = async (dek: Uint8Array<ArrayBuffer>): Promise<void> => {
		const currentPass = host.wiki.getTiddlerText('$:/temp/TiddlyPWARecoveryCurrentPassphrase') || '';
		setNotice('Generating recovery key…');
		try {
			let baseEnvelope = host.keyEnvelope;
			let upgradedSalt: Uint8Array<ArrayBuffer> | null = null;
			if (!baseEnvelope) {
				if (!currentPass) {
					setNotice('Please enter your current passphrase to upgrade this v1 wiki to v2 and add a recovery key.');
					return;
				}
				const valid = await verifyCurrentPassphrase(host, currentPass, getArgonWorker);
				if (!valid) {
					setNotice('Current passphrase is incorrect.');
					return;
				}
				upgradedSalt = crypto.getRandomValues(new Uint8Array(32));
				const kdfParams = cryptoEnvelope.DEFAULT_KDF_PARAMS;
				const AW = getArgonWorker();
				const argon = new AW();
				let kekBytes: Uint8Array<ArrayBuffer>;
				try {
					await argon.ready;
					kekBytes = await argon.hash(utfenc.encode(currentPass), upgradedSalt, {
						m: kdfParams.m,
						t: kdfParams.t,
						p: kdfParams.p,
					});
				} finally {
					argon.terminate();
				}
				baseEnvelope = await cryptoEnvelope.createV2Envelope({
					dek,
					kekBytes,
					passphraseSalt: upgradedSalt,
					kdfParams,
				});
			} else if (currentPass) {
				const valid = await verifyCurrentPassphrase(host, currentPass, getArgonWorker);
				if (!valid) {
					setNotice('Current passphrase is incorrect.');
					return;
				}
			}
			const { bytes: recoveryKeyBytes, formatted } = cryptoEnvelope.generateRecoveryKey();
			const updatedEnvelope = await cryptoEnvelope.addRecoverySlot({
				envelope: baseEnvelope,
				dek,
				recoveryKeyBytes,
			});
			const newVersion = await pushKeyEnvelopeToServers(host, updatedEnvelope, dek);
			host.keyEnvelope = updatedEnvelope;
			host.keyEnvelopeVersion = newVersion;
			if (upgradedSalt) {
				host.salt = upgradedSalt;
			}
			await saveMetadata(host);
			host.wiki.deleteTiddler('$:/temp/TiddlyPWARecoveryCurrentPassphrase');
			host.wiki.addTiddler({ title: '$:/temp/TiddlyPWARecoveryKeyDisplay', text: formatted });
			if (host.salt) {
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWASalt', text: await b64enc(host.salt) });
			}
			reflectCryptoStatus(host);
			await updatePairUrl(host);
			setNotice('Recovery key generated and synced. Save it somewhere safe now; it will not be shown again.');
		} catch (e) {
			const err = e as { message?: string } | null;
			console.error('Recovery key generation failed:', e);
			setNotice('Failed to generate recovery key: ' + (err?.message || String(e)));
		}
	};
	const ran = await withStepUpBasebits(host, getArgonWorker, 'generate a recovery key', runWithDek);
	if (ran === null) {
		setNotice('Recovery key generation cancelled.');
	}
}

export async function verifyAuthWithServer(
	host: PwaStorageHost,
	url: string,
	token: string,
	opts: { retriedTimeSync?: boolean; retriedReplay?: boolean; retriedRevokedDevice?: boolean } = {},
): Promise<{
	ok: boolean;
	reason?: string;
	error?: unknown;
	deviceRegistered?: boolean;
	pairingRequired?: boolean;
	deviceRevoked?: boolean;
	wipeRequested?: boolean;
}> {
	if (!url || !token || !host.mackey) return { ok: true };
	try {
		const authcode = await b64enc(await host.titlehash(token));
		const bodyStr = JSON.stringify({
			tiddlypwa: 1,
			op: 'verify_auth',
			token,
			authcode,
		});
		const signedHeaders = await host.buildSignedDeviceHeaders({
			method: 'POST',
			url,
			op: 'verify_auth',
			bodyStr,
		});
		const resp = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...signedHeaders,
			},
			body: bodyStr,
		});
		updateServerClockOffset(host, resp);
		if (resp.status === 401) {
			const errJson = (await resp.json().catch(() => ({}))) as { error?: string };
			const errCode = typeof errJson?.error === 'string' ? errJson.error : 'EAUTH';
			if (errCode === 'ETIMESYNC' && !opts.retriedTimeSync) {
				return await verifyAuthWithServer(host, url, token, { ...opts, retriedTimeSync: true });
			}
			if (errCode === 'EREPLAY' && !opts.retriedReplay) {
				return await verifyAuthWithServer(host, url, token, { ...opts, retriedReplay: true });
			}
			return { ok: false, reason: errCode };
		}
		if (resp.status === 426) {
			host.handleUpgradeRequired?.();
			return { ok: false, reason: 'EUPGRADEREQUIRED' };
		}
		if (resp.status === 403) {
			const errJson = (await resp.json().catch(() => ({}))) as { error?: string };
			const errCode = errJson?.error || 'HTTP 403';
			if (errCode === 'EDEVICEREVOKED' && !opts.retriedRevokedDevice) {
				await clearLocalDeviceIdentity(host);
				return await verifyAuthWithServer(host, url, token, { ...opts, retriedRevokedDevice: true });
			}
			return { ok: false, reason: errCode };
		}
		if (!resp.ok) {
			return { ok: false, reason: `HTTP ${resp.status}` };
		}
		const okJson = (await resp.json().catch(() => ({}))) as {
			deviceRegistered?: boolean;
			pairingRequired?: boolean;
			deviceRevoked?: boolean;
			wipeRequested?: boolean;
		};
		if (okJson?.deviceRevoked === true) {
			await clearLocalDeviceIdentity(host);
			return {
				ok: true,
				deviceRegistered: false,
				pairingRequired: Boolean(okJson?.pairingRequired),
				deviceRevoked: true,
				wipeRequested: Boolean(okJson?.wipeRequested),
			};
		}
		return {
			ok: true,
			deviceRegistered: Boolean(okJson?.deviceRegistered),
			pairingRequired: Boolean(okJson?.pairingRequired),
			...(opts.retriedRevokedDevice ? { deviceRevoked: true } : {}),
		};
	} catch (e) {
		return { ok: false, reason: 'NETWORK', error: e };
	}
}
