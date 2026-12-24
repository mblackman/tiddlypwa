import { buildDeviceProofHeader } from '../crypto/device-proof.ts';
import {
	DEFAULT_KDF_PARAMS,
	deriveTiddlerEncKeysFromBasebits,
	type KeyEnvelopeV2,
	type PrfKeySlot,
	unwrapDekWithKek,
	unwrapDekWithPrfSlot,
	unwrapLegacyBiometricPrf,
} from '../shared/crypto_envelope.ts';
import { b64dec, decodeData } from '../shared/encoding.ts';
import { extractBootArtifacts, PROTECTED_PLUGIN_TITLES } from '../shared/plugin_manager.ts';
import { getPluginsDbName, getScopePathname, getWikiDbName } from '../storage/idb-store.ts';

interface BootState {
	status: 'booting' | 'healthy';
	crashCount: number;
	lastChangedTitles: string[];
	lastError: string;
}

interface EncryptedBootRecord {
	thash: Uint8Array;
	iv: Uint8Array<ArrayBuffer>;
	ct: ArrayBuffer | Uint8Array<ArrayBuffer>;
	sbiv?: Uint8Array<ArrayBuffer>;
	sbct?: ArrayBuffer | Uint8Array<ArrayBuffer>;
}

interface RemovedBaseMeta {
	iv: Uint8Array<ArrayBuffer>;
	ct: ArrayBuffer | Uint8Array<ArrayBuffer>;
}

interface BiometricPrfSessionRecord {
	mode: 'biometric_prf';
	version?: number;
	credId: ArrayBuffer | Uint8Array;
	prfSalt: ArrayBuffer | Uint8Array;
	iv?: ArrayBuffer | Uint8Array;
	ciphertext?: ArrayBuffer | Uint8Array;
	slot?: PrfKeySlot;
	rpId?: string;
}

interface StoredSessionRecord {
	mode?: string;
	enckeys?: CryptoKey[];
	version?: number;
	credId?: ArrayBuffer | Uint8Array;
	prfSalt?: ArrayBuffer | Uint8Array;
	iv?: ArrayBuffer | Uint8Array;
	ciphertext?: ArrayBuffer | Uint8Array;
	slot?: PrfKeySlot;
	rpId?: string;
}

interface StoredMetadataRecord {
	keyEnvelope?: KeyEnvelopeV2;
}

interface PrfExtensionResults {
	prf?: {
		results?: {
			first?: ArrayBuffer;
		};
	};
}

interface PrebootWindow {
	localStorage?: Storage;
	sessionStorage?: Storage;
	history?: History;
	addEventListener?: Window['addEventListener'];
	removeEventListener?: Window['removeEventListener'];
	$tw?: {
		boot?: { suppressBoot?: boolean; boot?: () => void };
		preloadTiddlers?: Array<Record<string, string>>;
	};
	__TIDDLYPWA_SAFE_MODE__?: boolean;
	__TIDDLYPWA_PREBOOT_MANUAL__?: boolean;
	__TIDDLYPWA_PREBOOT_SESSION__?: { basebits: Uint8Array<ArrayBuffer>; enckeys: CryptoKey[] };
	__TIDDLYPWA_PREBOOT_URL_SECRETS__?: {
		searchToken?: string | null;
		hashToken?: string | null;
		hashTicket?: string | null;
	};
	__TIDDLYPWA_PREBOOT_LOADED_TITLES__?: string[];
	__TIDDLYPWA_PREBOOT_REMOVED_BASE__?: string[];
	__TIDDLYPWA_PENDING_RECOVERY__?: { action: 'rollback' | 'disable-recent'; titles: string[] };
	__tiddlypwaMarkBootHealthy?: () => void;
	__tiddlypwaPreboot?: () => Promise<void>;
	__tiddlypwaPrebootHelpers?: Record<string, unknown>;
}

function toArrayBufferView(input: ArrayBuffer | Uint8Array): Uint8Array<ArrayBuffer> {
	if (input instanceof Uint8Array) {
		const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
		copy.set(input);
		return copy;
	}
	return new Uint8Array(input);
}

function toB64Url(bytes: Uint8Array): string {
	let bin = '';
	for (let i = 0; i < bytes.length; i++) {
		bin += String.fromCharCode(bytes[i]);
	}
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function runPreboot(): void {
	if (typeof globalThis === 'undefined' || typeof document === 'undefined') return;
	const win = globalThis as unknown as PrebootWindow;

	const SCOPE_PATH = getScopePathname(typeof location !== 'undefined' ? location : undefined);
	const BOOT_STATE_KEY = `tiddlypwa:bootState:${SCOPE_PATH}`;
	const PLUGINS_DB_NAME = getPluginsDbName(SCOPE_PATH);
	const WIKI_DB_NAME = getWikiDbName(SCOPE_PATH);
	const LEGACY_WIKI_DB_NAME = location.pathname !== SCOPE_PATH ? getWikiDbName(location.pathname) : null;
	const PLUGINS_DB_VERSION = 1;
	const RAW_MARKUP_SCRIPT_TIMEOUT_MS = 5000;

	function readBootState(): BootState {
		try {
			const raw = win.localStorage?.getItem(BOOT_STATE_KEY);
			if (!raw) return { status: 'healthy', crashCount: 0, lastChangedTitles: [], lastError: '' };
			const parsed = JSON.parse(raw) as Partial<BootState>;
			return {
				status: parsed?.status === 'booting' ? 'booting' : 'healthy',
				crashCount: typeof parsed?.crashCount === 'number' && Number.isFinite(parsed.crashCount)
					? parsed.crashCount
					: 0,
				lastChangedTitles: Array.isArray(parsed?.lastChangedTitles)
					? parsed.lastChangedTitles.filter((t): t is string => typeof t === 'string')
					: [],
				lastError: typeof parsed?.lastError === 'string' ? parsed.lastError : '',
			};
		} catch (_e) {
			return { status: 'healthy', crashCount: 0, lastChangedTitles: [], lastError: '' };
		}
	}

	function writeBootState(state: Partial<BootState>): void {
		try {
			win.localStorage?.setItem(
				BOOT_STATE_KEY,
				JSON.stringify({
					status: state.status === 'booting' ? 'booting' : 'healthy',
					crashCount: typeof state.crashCount === 'number' ? state.crashCount : 0,
					lastChangedTitles: Array.isArray(state.lastChangedTitles) ? state.lastChangedTitles : [],
					lastError: typeof state.lastError === 'string' ? state.lastError : '',
				}),
			);
		} catch (_e) {
			// Ignore storage quota / private mode restrictions
		}
	}

	function idbReq<T>(req: IDBRequest<T>): Promise<T> {
		return new Promise((resolve, reject) => {
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
	}

	async function openPluginsDb(): Promise<IDBDatabase | null> {
		if (typeof indexedDB === 'undefined') return null;
		const openOnce = () =>
			new Promise<IDBDatabase | null>((resolve) => {
				try {
					const req = indexedDB.open(PLUGINS_DB_NAME, PLUGINS_DB_VERSION);
					req.onupgradeneeded = (evt) => {
						const db = (evt.target as IDBOpenDBRequest).result;
						if (!db.objectStoreNames.contains('boot_records')) {
							db.createObjectStore('boot_records', { keyPath: 'thash' });
						}
						if (!db.objectStoreNames.contains('meta')) {
							db.createObjectStore('meta', { keyPath: 'key' });
						}
					};
					req.onsuccess = () => {
						const db = req.result;
						db.onversionchange = () => {
							try {
								db.close();
							} catch (_e) {
								// ignore
							}
						};
						resolve(db);
					};
					req.onerror = () => resolve(null);
					req.onblocked = () => resolve(null);
				} catch (_e) {
					resolve(null);
				}
			});
		let db = await openOnce();
		if (db && (!db.objectStoreNames.contains('boot_records') || !db.objectStoreNames.contains('meta'))) {
			db.close();
			await new Promise<void>((resolve) => {
				try {
					const delReq = indexedDB.deleteDatabase(PLUGINS_DB_NAME);
					delReq.onsuccess = () => resolve();
					delReq.onerror = () => resolve();
					delReq.onblocked = () => setTimeout(resolve, 1000);
				} catch (_e) {
					resolve();
				}
			});
			db = await openOnce();
		}
		return db;
	}

	function openExistingDbByName(dbName: string): Promise<IDBDatabase | null> {
		if (typeof indexedDB === 'undefined') return Promise.resolve(null);
		return new Promise((resolve) => {
			try {
				let createdEmpty = false;
				const req = indexedDB.open(dbName);
				req.onupgradeneeded = (evt) => {
					if (evt.oldVersion === 0) {
						createdEmpty = true;
						try {
							req.transaction?.abort();
						} catch (_e) {
							// ignore
						}
					}
				};
				req.onsuccess = () => {
					if (createdEmpty) {
						req.result.close();
						resolve(null);
					} else {
						const db = req.result;
						db.onversionchange = () => {
							try {
								db.close();
							} catch (_e) {
								// ignore
							}
						};
						resolve(db);
					}
				};
				req.onerror = () => resolve(null);
				req.onblocked = () => resolve(null);
			} catch (_e) {
				resolve(null);
			}
		});
	}

	async function openExistingWikiDb(): Promise<IDBDatabase | null> {
		const primary = await openExistingDbByName(WIKI_DB_NAME);
		if (primary) return primary;
		if (LEGACY_WIKI_DB_NAME) {
			return await openExistingDbByName(LEGACY_WIKI_DB_NAME);
		}
		return null;
	}

	function readPluginShadowSourcesFromDom(): Record<string, { text?: string }> | null {
		const storeEl = document.querySelector('script.tiddlywiki-tiddler-store');
		if (!storeEl || !storeEl.textContent) return null;
		try {
			const store = JSON.parse(storeEl.textContent) as Array<{ title?: string; text?: string }>;
			if (!Array.isArray(store)) return null;
			const pwaPlugin = store.find((t) => t && t.title === '$:/plugins/mblackman/tiddlypwa');
			if (!pwaPlugin || typeof pwaPlugin.text !== 'string') return null;
			const parsed = JSON.parse(pwaPlugin.text) as { tiddlers?: Record<string, { text?: string }> };
			return parsed && parsed.tiddlers && typeof parsed.tiddlers === 'object' ? parsed.tiddlers : null;
		} catch (_e) {
			return null;
		}
	}

	function loadArgonWorkerFromDom(): {
		hashOnce: (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) => Promise<Uint8Array>;
	} | null {
		const shadows = readPluginShadowSourcesFromDom();
		const entry = shadows?.['$:/plugins/mblackman/tiddlypwa/argon2ian.js'];
		if (!entry || typeof entry.text !== 'string') return null;
		const mod: { exports: { ArgonWorker?: { hashOnce?: unknown } } } = { exports: {} };
		new Function('$tw', 'module', 'exports', 'require', entry.text)({ browser: true }, mod, mod.exports, () => ({}));
		const worker = mod.exports.ArgonWorker;
		if (!worker || typeof worker.hashOnce !== 'function') return null;
		return worker as {
			hashOnce: (pw: Uint8Array, salt: Uint8Array, opts: Record<string, number>) => Promise<Uint8Array>;
		};
	}

	function stripRemovedBaseFromDomStore(removedTitles: string[]): void {
		if (!Array.isArray(removedTitles) || removedTitles.length === 0) return;
		const removeSet = new Set(removedTitles.filter((t) => typeof t === 'string' && !PROTECTED_PLUGIN_TITLES.has(t)));
		if (removeSet.size === 0) return;
		const storeEl = document.querySelector('script.tiddlywiki-tiddler-store');
		if (!storeEl || !storeEl.textContent) return;
		try {
			const store = JSON.parse(storeEl.textContent) as Array<{ title?: string }>;
			if (!Array.isArray(store)) return;
			const filtered = store.filter((t) => !(t && typeof t.title === 'string' && removeSet.has(t.title)));
			if (filtered.length !== store.length) {
				storeEl.textContent = JSON.stringify(filtered).replace(/</g, '\\u003c');
			}
		} catch (_e) {
			// Ignore malformed store
		}
	}

	function executeLibraryModules(libraryModules: Array<{ title: string; text: string }>): void {
		if (!Array.isArray(libraryModules) || libraryModules.length === 0) return;
		const container = document.getElementById('libraryModules') || document.body || document.head;
		if (!container) return;
		for (const mod of libraryModules) {
			if (!mod || typeof mod.text !== 'string') continue;
			const script = document.createElement('script');
			script.type = 'text/javascript';
			script.setAttribute('data-tiddler-library', 'yes');
			script.setAttribute('data-tiddler-title', mod.title);
			script.setAttribute('data-tiddler-type', 'application/javascript');
			script.textContent = mod.text;
			container.appendChild(script);
		}
	}

	async function injectRawMarkupItems(
		rawMarkupItems: Array<{ title: string; tag: string; text: string }>,
	): Promise<void> {
		if (!Array.isArray(rawMarkupItems) || rawMarkupItems.length === 0) return;
		for (const item of rawMarkupItems) {
			if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
			const target = item.tag && item.tag.includes('Body')
				? (document.body || document.head)
				: (document.head || document.body);
			if (!target) continue;
			const template = document.createElement('template');
			template.innerHTML = item.text;
			const nodes = Array.from(template.content.childNodes);
			for (const node of nodes) {
				if (node.nodeType === 1 && node.nodeName.toUpperCase() === 'SCRIPT') {
					const orig = node as HTMLScriptElement;
					const script = document.createElement('script');
					for (const attr of Array.from(orig.attributes)) {
						script.setAttribute(attr.name, attr.value);
					}
					if (orig.src) {
						await new Promise<void>((resolve) => {
							let done = false;
							const finish = () => {
								if (done) return;
								done = true;
								clearTimeout(timer);
								resolve();
							};
							const timer = setTimeout(finish, RAW_MARKUP_SCRIPT_TIMEOUT_MS);
							script.onload = finish;
							script.onerror = finish;
							target.appendChild(script);
						});
					} else {
						script.textContent = orig.textContent || '';
						target.appendChild(script);
					}
				} else {
					target.appendChild(node);
				}
			}
		}
	}

	function selectEncKey(enckeys: CryptoKey[], thash: ArrayBuffer | ArrayBufferView): CryptoKey {
		const byte0 = thash instanceof Uint8Array
			? thash[0]
			: ArrayBuffer.isView(thash)
			? new DataView(thash.buffer, thash.byteOffset, thash.byteLength).getUint8(0)
			: new DataView(thash).getUint8(0);
		return enckeys[byte0 % enckeys.length];
	}

	async function decryptBootRecords(
		enckeys: CryptoKey[],
		records: EncryptedBootRecord[],
		removedMeta: RemovedBaseMeta | null,
		encOverride?: { decodeData?: typeof decodeData },
	): Promise<{ bootTiddlers: Array<Record<string, string>>; removedBaseTitles: string[] }> {
		const decode = encOverride?.decodeData ?? decodeData;
		const bootTiddlers: Array<Record<string, string>> = [];
		for (const rec of records) {
			if (!rec || !rec.iv || !rec.ct || !rec.thash) continue;
			try {
				const key = selectEncKey(enckeys, rec.thash);
				const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, key, rec.ct);
				const jsonStr = await decode(plainBuf);
				if (!jsonStr) continue;
				const fields = JSON.parse(jsonStr) as Record<string, string>;
				if (rec.sbiv && rec.sbct) {
					const bodyBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.sbiv }, key, rec.sbct);
					fields.text = (await decode(bodyBuf)) ?? '';
				}
				if (fields && typeof fields.title === 'string' && !PROTECTED_PLUGIN_TITLES.has(fields.title)) {
					bootTiddlers.push(fields);
				}
			} catch (_e) {
				// Skip undecryptable record
			}
		}

		let removedBaseTitles: string[] = [];
		if (removedMeta && removedMeta.iv && removedMeta.ct) {
			try {
				const plainBuf = await crypto.subtle.decrypt(
					{ name: 'AES-GCM', iv: removedMeta.iv },
					enckeys[0],
					removedMeta.ct,
				);
				const jsonStr = await decode(plainBuf);
				const parsed = jsonStr ? (JSON.parse(jsonStr) as unknown) : [];
				if (Array.isArray(parsed)) {
					removedBaseTitles = parsed.filter((t): t is string =>
						typeof t === 'string' && !PROTECTED_PLUGIN_TITLES.has(t)
					);
				}
			} catch (_e) {
				removedBaseTitles = [];
			}
		}
		return { bootTiddlers, removedBaseTitles };
	}

	/**
	 * Native WebAuthn PRF preboot unlock supporting both local `biometric_prf` session records
	 * and synced `keyEnvelope.prfSlots[]`. Returns derived keys for zero-reload Tier 2 plugin boot.
	 */
	async function unlockPrebootWithPrf(params: {
		biometricSession?: BiometricPrfSessionRecord | null;
		prfSlots?: PrfKeySlot[];
	}): Promise<{ basebits: Uint8Array<ArrayBuffer>; enckeys: CryptoKey[] }> {
		if (typeof navigator === 'undefined' || !navigator.credentials || typeof navigator.credentials.get !== 'function') {
			throw new Error('WebAuthn credentials API is unavailable');
		}
		const bio = params.biometricSession;
		const syncedSlots = Array.isArray(params.prfSlots) ? params.prfSlots : [];

		if (bio && bio.credId && bio.prfSalt) {
			const rpId = bio.rpId || globalThis.location?.hostname || 'localhost';
			const credIdBytes = toArrayBufferView(bio.credId);
			const prfSaltBytes = toArrayBufferView(bio.prfSalt);
			const assertion = (await navigator.credentials.get({
				publicKey: {
					challenge: crypto.getRandomValues(new Uint8Array(32)),
					rpId,
					allowCredentials: [{ id: credIdBytes, type: 'public-key' }],
					userVerification: 'required',
					extensions: {
						prf: {
							eval: { first: prfSaltBytes },
						},
					} as AuthenticationExtensionsClientInputs,
				},
			})) as PublicKeyCredential | null;
			const extResults = assertion?.getClientExtensionResults
				? (assertion.getClientExtensionResults() as unknown as PrfExtensionResults)
				: null;
			const prfOutput = extResults?.prf?.results?.first;
			if (!prfOutput) {
				throw new Error('Authenticator did not return PRF key material');
			}
			const prfBytes = new Uint8Array(prfOutput);
			let basebits: Uint8Array<ArrayBuffer>;
			if (bio.version === 2 && bio.slot) {
				basebits = await unwrapDekWithPrfSlot({
					slot: bio.slot,
					prfOutput: prfBytes,
					rpId,
				});
			} else if (bio.iv && bio.ciphertext) {
				basebits = await unwrapLegacyBiometricPrf({
					prfOutput: prfBytes,
					prfSalt: prfSaltBytes,
					iv: bio.iv,
					ciphertext: bio.ciphertext,
				});
			} else {
				throw new Error('Incomplete biometric PRF session record');
			}
			const enckeys = await deriveTiddlerEncKeysFromBasebits(basebits);
			return { basebits, enckeys };
		}

		if (syncedSlots.length > 0) {
			const rpId = globalThis.location?.hostname || 'localhost';
			const allowCredentials: PublicKeyCredentialDescriptor[] = [];
			const evalByCredential: Record<string, { first: Uint8Array<ArrayBuffer> }> = {};
			const slotByB64Url = new Map<string, PrfKeySlot>();
			for (const slot of syncedSlots) {
				const credBytes = toArrayBufferView(b64dec(slot.credId));
				const credIdUrl = toB64Url(credBytes);
				allowCredentials.push({
					id: credBytes,
					type: 'public-key',
					...(Array.isArray(slot.transports) && slot.transports.length > 0
						? { transports: slot.transports as AuthenticatorTransport[] }
						: {}),
				});
				evalByCredential[credIdUrl] = { first: toArrayBufferView(b64dec(slot.prfSalt)) };
				slotByB64Url.set(credIdUrl, slot);
			}
			const prfExt = syncedSlots.length === 1
				? { eval: { first: toArrayBufferView(b64dec(syncedSlots[0].prfSalt)) }, evalByCredential }
				: { evalByCredential };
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
				? (assertion.getClientExtensionResults() as unknown as PrfExtensionResults)
				: null;
			const prfOutput = extResults?.prf?.results?.first;
			if (!prfOutput) {
				throw new Error('Authenticator did not return PRF key material');
			}
			const matchedUrl = assertion?.rawId ? toB64Url(new Uint8Array(assertion.rawId)) : '';
			const matchedSlot = slotByB64Url.get(matchedUrl) || syncedSlots[0];
			const basebits = await unwrapDekWithPrfSlot({
				slot: matchedSlot,
				prfOutput: new Uint8Array(prfOutput),
				rpId,
			});
			const enckeys = await deriveTiddlerEncKeysFromBasebits(basebits);
			return { basebits, enckeys };
		}

		throw new Error('No WebAuthn PRF credentials configured');
	}

	function showCrashRecoveryOverlay(state: BootState): Promise<'rollback' | 'disable-recent' | 'safe' | 'continue'> {
		return new Promise((resolve) => {
			const splashEl = document.getElementById('tiddlypwa-splash');
			const host = splashEl || document.body;
			if (!host) {
				resolve('continue');
				return;
			}
			if (splashEl) splashEl.setAttribute('data-tpwa-splash-hold', 'true');

			const card = document.createElement('div');
			card.className = 'tiddlypwa-preboot-recovery';
			card.setAttribute('role', 'alertdialog');
			card.setAttribute('aria-label', 'TiddlyPWA Boot Recovery');
			card.style.cssText = 'position:relative;z-index:2;max-width:440px;width:100%;padding:1.5rem;border-radius:14px;' +
				'background:var(--tpwa-card-bg,#fff);color:var(--tpwa-fg,#111);' +
				'border:1px solid var(--tpwa-border-strong,rgba(0,0,0,0.18));box-shadow:0 12px 32px rgba(0,0,0,0.18);' +
				'user-select:text;text-align:left;';

			const heading = document.createElement('h2');
			heading.textContent = 'Wiki boot did not finish';
			heading.style.cssText = 'margin:0 0 0.5rem 0;font-size:1.15rem;';
			card.appendChild(heading);

			const desc = document.createElement('p');
			desc.textContent = state.lastError
				? `A plugin error interrupted startup (${state.lastError}). Choose a recovery option:`
				: `Startup failed ${state.crashCount} times in a row. Choose a recovery option:`;
			desc.style.cssText = 'margin:0 0 1rem 0;font-size:0.9rem;opacity:0.85;line-height:1.45;';
			card.appendChild(desc);

			const btnRow = document.createElement('div');
			btnRow.style.cssText = 'display:flex;flex-direction:column;gap:0.5rem;';
			const makeBtn = (label: string, action: 'rollback' | 'disable-recent' | 'safe' | 'continue', primary = false) => {
				const btn = document.createElement('button');
				btn.type = 'button';
				btn.textContent = label;
				btn.setAttribute('data-recovery-action', action);
				btn.style.cssText = primary
					? 'padding:0.6rem 0.9rem;border-radius:8px;border:none;background:var(--tpwa-accent,#2a5a9e);color:#fff;font-weight:600;cursor:pointer;'
					: 'padding:0.55rem 0.9rem;border-radius:8px;border:1px solid var(--tpwa-border-strong,rgba(0,0,0,0.2));background:transparent;color:inherit;cursor:pointer;';
				btn.onclick = () => {
					card.remove();
					if (splashEl) splashEl.removeAttribute('data-tpwa-splash-hold');
					resolve(action);
				};
				return btn;
			};

			btnRow.appendChild(makeBtn('Roll Back Last Plugin Snapshot', 'rollback', true));
			if (state.lastChangedTitles.length > 0) {
				btnRow.appendChild(
					makeBtn(`Disable Recently Changed (${state.lastChangedTitles.length})`, 'disable-recent'),
				);
			}
			btnRow.appendChild(makeBtn('Open in Safe Mode (No User Plugins)', 'safe'));
			btnRow.appendChild(makeBtn('Continue Normally', 'continue'));
			card.appendChild(btnRow);
			host.appendChild(card);
		});
	}

	async function promptPrebootUnlock(
		meta: StoredMetadataRecord | null,
		biometricSession: BiometricPrfSessionRecord | null,
	): Promise<{ basebits: Uint8Array<ArrayBuffer>; enckeys: CryptoKey[] } | null> {
		const splashEl = document.getElementById('tiddlypwa-splash');
		if (!splashEl) return null;

		const envelope = meta?.keyEnvelope ?? null;
		const syncedPrfSlots = Array.isArray(envelope?.prfSlots) ? envelope.prfSlots : [];
		const canUsePrf = Boolean(
			typeof navigator !== 'undefined' &&
				navigator.credentials &&
				typeof navigator.credentials.get === 'function' &&
				(biometricSession || syncedPrfSlots.length > 0),
		);
		const argonWorker = envelope ? loadArgonWorkerFromDom() : null;
		if (!canUsePrf && !argonWorker) return null;

		splashEl.setAttribute('data-tpwa-splash-hold', 'true');
		const wrapper = document.createElement('div');
		wrapper.className = 'tiddlypwa-modal-wrapper tiddlypwa-preboot-unlock';
		wrapper.style.cssText =
			'position:relative;z-index:2;max-width:380px;width:100%;padding:1.5rem;border-radius:14px;' +
			'background:var(--tpwa-card-bg,#fff);color:var(--tpwa-fg,#111);' +
			'border:1px solid var(--tpwa-border-strong,rgba(0,0,0,0.18));box-shadow:0 12px 32px rgba(0,0,0,0.18);' +
			'user-select:text;';

		const form = document.createElement('form');
		form.className = 'tiddlypwa-form';
		const title = document.createElement('h2');
		title.textContent = 'Unlock Wiki';
		title.style.cssText = 'margin:0 0 0.75rem 0;font-size:1.1rem;';
		form.appendChild(title);

		const errEl = document.createElement('div');
		errEl.style.cssText = 'color:#c62828;font-size:0.85rem;margin-bottom:0.5rem;min-height:1.1em;';

		let prfBtn: HTMLButtonElement | null = null;
		if (canUsePrf) {
			prfBtn = document.createElement('button');
			prfBtn.type = 'button';
			prfBtn.id = 'tiddlypwa-preboot-prf';
			prfBtn.textContent = 'Unlock with Passkey / Biometrics';
			prfBtn.style.cssText = 'width:100%;margin-bottom:0.75rem;padding:0.65rem;border-radius:8px;border:none;' +
				'background:var(--tpwa-accent,#2a5a9e);color:#fff;font-weight:600;font-size:0.95rem;cursor:pointer;';
			form.appendChild(prfBtn);
		}

		const input = document.createElement('input');
		input.id = 'tiddlypwa-password';
		input.type = 'password';
		input.autocomplete = 'current-password';
		input.placeholder = 'Passphrase';
		input.required = true;
		input.style.cssText = 'width:100%;box-sizing:border-box;padding:0.6rem 0.75rem;border-radius:8px;' +
			'border:1px solid var(--tpwa-border-strong,rgba(0,0,0,0.22));margin-bottom:0.75rem;font-size:1rem;';

		const btn = document.createElement('button');
		btn.type = 'submit';
		btn.textContent = 'Unlock';
		btn.style.cssText = canUsePrf
			? 'width:100%;padding:0.6rem;border-radius:8px;border:1px solid var(--tpwa-border-strong,rgba(0,0,0,0.22));' +
				'background:transparent;color:inherit;font-weight:600;font-size:0.95rem;cursor:pointer;'
			: 'width:100%;padding:0.65rem;border-radius:8px;border:none;background:var(--tpwa-accent,#2a5a9e);' +
				'color:#fff;font-weight:600;font-size:0.95rem;cursor:pointer;';

		if (envelope && argonWorker) {
			form.appendChild(input);
			form.appendChild(errEl);
			form.appendChild(btn);
		} else {
			form.appendChild(errEl);
		}

		const skipBtn = document.createElement('button');
		skipBtn.type = 'button';
		skipBtn.id = 'tiddlypwa-preboot-skip';
		skipBtn.textContent = 'Skip to Vault Unlock (Recovery Key / Safe Mode)';
		skipBtn.style.cssText =
			'width:100%;margin-top:0.5rem;padding:0.5rem;border-radius:8px;border:1px solid var(--tpwa-border-strong,rgba(0,0,0,0.2));' +
			'background:transparent;color:inherit;font-size:0.85rem;cursor:pointer;';
		form.appendChild(skipBtn);

		wrapper.appendChild(form);
		splashEl.appendChild(wrapper);
		if (prfBtn) {
			prfBtn.focus();
		} else if (envelope && argonWorker) {
			input.focus();
		}

		return await new Promise((resolve) => {
			const cleanupAndResolve = (
				result: { basebits: Uint8Array<ArrayBuffer>; enckeys: CryptoKey[] } | null,
			) => {
				wrapper.remove();
				splashEl.removeAttribute('data-tpwa-splash-hold');
				resolve(result);
			};

			skipBtn.onclick = () => cleanupAndResolve(null);

			if (prfBtn) {
				prfBtn.onclick = async () => {
					prfBtn!.disabled = true;
					btn.disabled = true;
					errEl.textContent = '';
					try {
						const derived = await unlockPrebootWithPrf({
							biometricSession,
							prfSlots: syncedPrfSlots,
						});
						cleanupAndResolve(derived);
					} catch (e) {
						const errObj = e as { name?: string; message?: string } | null;
						const cancelled = errObj?.name === 'NotAllowedError' || errObj?.name === 'AbortError';
						errEl.textContent = cancelled
							? 'Passkey unlock cancelled. Try again or enter passphrase.'
							: `Passkey unlock failed (${errObj?.message || 'hardware error'}). Use passphrase below.`;
						prfBtn!.disabled = false;
						btn.disabled = false;
						if (envelope && argonWorker) input.focus();
					}
				};
			}

			form.onsubmit = async (evt) => {
				evt.preventDefault();
				if (!envelope || !argonWorker) return;
				const pass = input.value;
				if (!pass) return;
				btn.disabled = true;
				if (prfBtn) prfBtn.disabled = true;
				errEl.textContent = '';
				try {
					const utfenc = new TextEncoder();
					if (!envelope.passphraseSlot?.salt) {
						errEl.textContent = 'Unsupported legacy wiki format (v2 key envelope required).';
						btn.disabled = false;
						if (prfBtn) prfBtn.disabled = false;
						return;
					}
					const kdf = envelope.kdf || DEFAULT_KDF_PARAMS;
					const slotSalt = b64dec(envelope.passphraseSlot.salt);
					const kekBytes = await argonWorker.hashOnce(utfenc.encode(pass), slotSalt, {
						m: kdf.m,
						t: kdf.t,
						p: kdf.p,
					});
					const basebits = await unwrapDekWithKek({
						envelope,
						kekBytes,
					});
					const enckeys = await deriveTiddlerEncKeysFromBasebits(basebits);
					cleanupAndResolve({ basebits, enckeys });
				} catch (_e) {
					errEl.textContent = 'Incorrect passphrase. Please try again.';
					btn.disabled = false;
					if (prfBtn) prfBtn.disabled = false;
					input.select();
				}
			};
		});
	}

	let bootErrorListener: ((evt: ErrorEvent) => void) | null = null;
	let bootRejectionListener: ((evt: PromiseRejectionEvent) => void) | null = null;

	function recordBootError(err: unknown): void {
		const cur = readBootState();
		if (cur.status === 'booting') {
			const msg = err instanceof Error ? err.message : (err && typeof err === 'object' && 'message' in err &&
					typeof (err as { message?: unknown }).message === 'string')
				? (err as { message: string }).message
				: String(err || 'Startup error');
			writeBootState({
				status: 'booting',
				crashCount: Math.max(cur.crashCount, 1),
				lastChangedTitles: cur.lastChangedTitles,
				lastError: msg.slice(0, 200),
			});
		}
	}

	function scrubSensitiveUrlParamsEarly(): void {
		try {
			const rawSearch = typeof location !== 'undefined' && typeof location.search === 'string' ? location.search : '';
			const rawHash = typeof location !== 'undefined' && typeof location.hash === 'string' ? location.hash : '';
			const scrubbed: { searchToken?: string | null; hashToken?: string | null; hashTicket?: string | null } = {};
			let searchChanged = false;
			let hashChanged = false;
			let nextSearch = rawSearch;
			let nextHash = rawHash;

			if (rawSearch.length > 1) {
				const sp = new URLSearchParams(rawSearch);
				if (sp.has('token')) {
					scrubbed.searchToken = sp.get('token');
					sp.delete('token');
					const remaining = sp.toString();
					nextSearch = remaining ? '?' + remaining : '';
					searchChanged = true;
				}
			}
			if (rawHash.startsWith('#') && rawHash.length > 1) {
				const hp = new URLSearchParams(rawHash.slice(1));
				if (hp.has('token') || hp.has('ticket')) {
					if (hp.has('token')) {
						scrubbed.hashToken = hp.get('token');
						hp.delete('token');
					}
					if (hp.has('ticket')) {
						scrubbed.hashTicket = hp.get('ticket');
						hp.delete('ticket');
					}
					const remaining = hp.toString();
					nextHash = remaining ? '#' + remaining : '';
					hashChanged = true;
				}
			}
			if (searchChanged || hashChanged) {
				win.__TIDDLYPWA_PREBOOT_URL_SECRETS__ = scrubbed;
				const hist = win.history ?? (typeof history !== 'undefined' ? history : undefined);
				if (hist && typeof hist.replaceState === 'function') {
					hist.replaceState(null, '', (location.pathname || '') + nextSearch + nextHash);
				}
			}
		} catch (_e) {
			// Ignore malformed URL or restricted history environments
		}
	}

	win.__tiddlypwaMarkBootHealthy = function () {
		if (bootErrorListener) {
			win.removeEventListener?.('error', bootErrorListener);
			bootErrorListener = null;
		}
		if (bootRejectionListener) {
			win.removeEventListener?.('unhandledrejection', bootRejectionListener);
			bootRejectionListener = null;
		}
		const prev = readBootState();
		writeBootState({
			status: 'healthy',
			crashCount: 0,
			lastChangedTitles: prev.lastChangedTitles,
			lastError: '',
		});
	};

	async function startBoot(): Promise<void> {
		scrubSensitiveUrlParamsEarly();
		const params = new URLSearchParams(location.search);
		const urlSafeMode = params.get('safe') === '1';
		let safeMode = urlSafeMode;
		let skipUserPlugins = false;
		let extraDisabledTitles: string[] = [];

		let bootState = readBootState();

		if (!safeMode && bootState.status === 'booting' && (bootState.crashCount >= 2 || Boolean(bootState.lastError))) {
			const choice = await showCrashRecoveryOverlay(bootState);
			if (choice === 'safe') {
				safeMode = true;
			} else if (choice === 'rollback') {
				win.__TIDDLYPWA_PENDING_RECOVERY__ = { action: 'rollback', titles: [] };
				skipUserPlugins = true;
			} else if (choice === 'disable-recent') {
				extraDisabledTitles = bootState.lastChangedTitles.slice();
				win.__TIDDLYPWA_PENDING_RECOVERY__ = { action: 'disable-recent', titles: extraDisabledTitles };
			}
			bootState = {
				status: 'healthy',
				crashCount: 0,
				lastChangedTitles: bootState.lastChangedTitles,
				lastError: '',
			};
			writeBootState(bootState);
		}

		win.__TIDDLYPWA_SAFE_MODE__ = safeMode;

		if (!safeMode && !skipUserPlugins) {
			const nextCrashCount = bootState.status === 'booting' ? bootState.crashCount + 1 : 1;
			writeBootState({
				status: 'booting',
				crashCount: nextCrashCount,
				lastChangedTitles: bootState.lastChangedTitles,
				lastError: '',
			});
			bootErrorListener = (evt) => {
				recordBootError(evt?.error ?? evt?.message ?? 'Startup error');
			};
			bootRejectionListener = (evt) => {
				recordBootError(evt?.reason ?? 'Unhandled startup rejection');
			};
			win.addEventListener?.('error', bootErrorListener);
			win.addEventListener?.('unhandledrejection', bootRejectionListener);

			try {
				const pluginsDb = await openPluginsDb();
				if (pluginsDb) {
					let records: EncryptedBootRecord[] = [];
					let removedMeta: RemovedBaseMeta | null = null;
					try {
						const txn = pluginsDb.transaction(['boot_records', 'meta'], 'readonly');
						const [allRecs, rem] = await Promise.all([
							idbReq<EncryptedBootRecord[]>(txn.objectStore('boot_records').getAll()),
							idbReq<RemovedBaseMeta | undefined>(txn.objectStore('meta').get('removed_base')),
						]);
						records = Array.isArray(allRecs) ? allRecs : [];
						removedMeta = rem || null;
					} finally {
						pluginsDb.close();
					}

					if (records.length > 0 || removedMeta) {
						const scopeKey = SCOPE_PATH || '/';
						let isLocalRevoked = false;
						try {
							isLocalRevoked = win.localStorage?.getItem(`tiddlypwa:device-revoked:${scopeKey}`) === '1' ||
								win.sessionStorage?.getItem(`tiddlypwa:locked-reason:${scopeKey}`) === 'revoked';
						} catch (_e) {
							isLocalRevoked = false;
						}
						const rawHash = typeof location !== 'undefined' && typeof location.hash === 'string' ? location.hash : '';
						let hasPairParam = false;
						if (rawHash.startsWith('#') && rawHash.length > 1) {
							try {
								hasPairParam = new URLSearchParams(rawHash.slice(1)).has('pair');
							} catch (_e) {
								hasPairParam = false;
							}
						}
						const hasTicketParam = Boolean(win.__TIDDLYPWA_PREBOOT_URL_SECRETS__?.hashTicket);

						const wikiDb = !isLocalRevoked && !hasPairParam ? await openExistingWikiDb() : null;
						let enckeys: CryptoKey[] | null = null;
						let wikiMeta: StoredMetadataRecord | null = null;
						let biometricSession: BiometricPrfSessionRecord | null = null;
						let storedDevice: { deviceId?: string; keyPair?: CryptoKeyPair } | null = null;
						if (wikiDb) {
							try {
								const hasDeviceStore = wikiDb.objectStoreNames.contains('device');
								const txStores = hasDeviceStore ? ['session', 'metadata', 'device'] : ['session', 'metadata'];
								const wTxn = wikiDb.transaction(txStores, 'readonly');
								const [sessions, metas, devRec] = await Promise.all([
									idbReq<StoredSessionRecord[]>(wTxn.objectStore('session').getAll()),
									idbReq<StoredMetadataRecord[]>(wTxn.objectStore('metadata').getAll()),
									hasDeviceStore
										? idbReq<{ deviceId?: string; keyPair?: CryptoKeyPair } | undefined>(
											wTxn.objectStore('device').get('current'),
										)
										: Promise.resolve(undefined),
								]);
								const sess = Array.isArray(sessions) && sessions.length > 0 ? sessions[sessions.length - 1] : null;
								wikiMeta = Array.isArray(metas) && metas.length > 0 ? metas[metas.length - 1] : null;
								storedDevice = devRec || null;
								let manualLockRequired = false;
								try {
									const scopePath = getScopePathname();
									const manualLockKey = `tiddlypwa:manual-lock-required:${scopePath || '/'}`;
									manualLockRequired = globalThis.localStorage?.getItem(manualLockKey) === '1' ||
										globalThis.sessionStorage?.getItem(manualLockKey) === '1';
								} catch (_e) {
									manualLockRequired = false;
								}
								if (sess?.mode === 'biometric_prf' && sess.credId && sess.prfSalt) {
									biometricSession = sess as BiometricPrfSessionRecord;
								} else if (!manualLockRequired && sess && Array.isArray(sess.enckeys) && sess.enckeys.length > 0) {
									enckeys = sess.enckeys;
								}
							} finally {
								wikiDb.close();
							}
						}

						let serverReportsRevoked = false;
						if (
							!isLocalRevoked &&
							!hasPairParam &&
							!hasTicketParam &&
							!enckeys &&
							(biometricSession || wikiMeta?.keyEnvelope) &&
							storedDevice?.deviceId &&
							storedDevice?.keyPair?.privateKey &&
							typeof fetch === 'function' &&
							(typeof navigator === 'undefined' || navigator.onLine !== false)
						) {
							try {
								const bootUrl = new URL('bootstrap.json', location.href);
								let clockOffsetMs = 0;
								for (let probeAttempt = 0; probeAttempt < 2; probeAttempt++) {
									const { header } = await buildDeviceProofHeader(
										{ deviceId: storedDevice.deviceId, keyPair: storedDevice.keyPair },
										{
											method: 'GET',
											pathname: bootUrl.pathname,
											op: 'bootstrap',
											clockOffsetMs,
										},
									);
									const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
									const timer = ctrl ? setTimeout(() => ctrl.abort(), 2000) : null;
									try {
										const resp = await fetch('bootstrap.json', {
											cache: 'no-store',
											headers: { 'X-TiddlyPWA-Device-Proof': header },
											...(ctrl ? { signal: ctrl.signal } : {}),
										});
										const serverTimeRaw = resp.headers?.get?.('x-server-time');
										if (serverTimeRaw) {
											const serverMs = Number(serverTimeRaw);
											if (Number.isFinite(serverMs) && serverMs > 1_000_000_000_000) {
												clockOffsetMs = serverMs - Date.now();
											}
										}
										if (!resp.ok) break;
										const bData = (await resp.json()) as { deviceStatus?: string };
										if (bData?.deviceStatus === 'timesync' && probeAttempt === 0) {
											continue;
										}
										if (bData?.deviceStatus === 'revoked') {
											serverReportsRevoked = true;
										}
										break;
									} finally {
										if (timer) clearTimeout(timer);
									}
								}
							} catch (_e) {
								// Offline or timeout: fail open to preboot unlock for local notes
							}
						}

						if (
							!isLocalRevoked &&
							!hasPairParam &&
							!hasTicketParam &&
							!serverReportsRevoked &&
							!enckeys &&
							(biometricSession || wikiMeta?.keyEnvelope)
						) {
							const unlocked = await promptPrebootUnlock(wikiMeta, biometricSession);
							if (unlocked) {
								enckeys = unlocked.enckeys;
								win.__TIDDLYPWA_PREBOOT_SESSION__ = unlocked;
							}
						}

						if (enckeys) {
							const { bootTiddlers, removedBaseTitles } = await decryptBootRecords(
								enckeys,
								records,
								removedMeta,
							);
							for (const title of extraDisabledTitles) {
								bootTiddlers.push({
									title: `$:/config/Plugins/Disabled/${title}`,
									text: 'yes',
								});
							}
							stripRemovedBaseFromDomStore(removedBaseTitles);
							const { preloadTiddlers, libraryModules, rawMarkupItems } = extractBootArtifacts(bootTiddlers);
							if (preloadTiddlers.length > 0) {
								win.$tw = win.$tw || {};
								win.$tw.preloadTiddlers = (win.$tw.preloadTiddlers || []).concat(preloadTiddlers);
							}
							win.__TIDDLYPWA_PREBOOT_LOADED_TITLES__ = preloadTiddlers.map((t) => t.title);
							win.__TIDDLYPWA_PREBOOT_REMOVED_BASE__ = removedBaseTitles;
							executeLibraryModules(libraryModules);
							await injectRawMarkupItems(rawMarkupItems);
						}
					}
				}
			} catch (e) {
				console.warn('Pre-boot plugin loader failed (continuing with default boot):', e);
			}
		}

		if (win.$tw && win.$tw.boot && typeof win.$tw.boot.boot === 'function') {
			win.$tw.boot.suppressBoot = false;
			try {
				win.$tw.boot.boot();
			} catch (err) {
				recordBootError(err);
				throw err;
			}
		}
	}

	win.__tiddlypwaPreboot = startBoot;
	win.__tiddlypwaPrebootHelpers = {
		readBootState,
		writeBootState,
		stripRemovedBaseFromDomStore,
		decryptBootRecords,
		unlockPrebootWithPrf,
		startBoot,
	};

	if (!win.__TIDDLYPWA_PREBOOT_MANUAL__) {
		startBoot();
	}
}

runPreboot();
