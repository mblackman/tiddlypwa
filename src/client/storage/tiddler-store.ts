/**
 * Encrypted Tiddler Storage CRUD, Initial Read, Soft-Delete Trash Lifecycle,
 * IndexedDB Store Helpers, and Local Database Reset (`src/client/storage/tiddler-store.ts`).
 */

import { estimateTiddlerByteSize, processInChunks } from '../shared/blob_cache.ts';
import { b64dec, b64enc, decodeData, encodeBinaryBytes, encodeData } from '../shared/encoding.ts';
import { classifyPluginTiddler, DEFAULT_BUNDLED_PLUGIN_TITLES } from '../shared/plugin_manager.ts';
import {
	adb,
	arrayEq,
	DEFAULT_TRASH_RETENTION_DAYS,
	FetchError,
	getTw,
	isDraftTiddler,
	isEphemeralTitleForTrash,
	isSkinnyFields,
	MAX_TRASH_RETENTION_DAYS,
	PRESERVE_DRAFTS_SESSION_KEY,
	PROTECTED_APP_PLUGIN_TITLES,
	type PwaStorageHost,
	toBufferSource,
	TRASH_BINARY_MAX_BYTES,
	TRASH_DAY_MS,
	utfenc,
} from '../shared/runtime.ts';
import { suppressSyncerBeforeUnload } from '../tw5/tw5-bridge.ts';
import type { Tw5Tiddler } from '../tw5/tw5-bridge.ts';
import { SKINNY_IMAGE_PLACEHOLDER_URI } from '../blobs/blob-manager.ts';
import { type PrimarySyncServerRecord, upgradeWikiDb } from './idb-store.ts';

export async function getPrimarySyncServer(host: PwaStorageHost): Promise<PrimarySyncServerRecord | null> {
	if (!host.db) return null;
	if (host.store && host.store.db === host.db) {
		return await host.store.getPrimaryServer().catch(() => null);
	}
	try {
		if (host.db.objectStoreNames?.contains?.('syncserver')) {
			const val = await adb(host.db.transaction('syncserver').objectStore('syncserver').get('primary'));
			return (val as PrimarySyncServerRecord | undefined) || null;
		}
		const all = await adb(host.db.transaction('syncserver').objectStore('syncserver').getAll());
		return Array.isArray(all) && all.length > 0 ? (all[0] as PrimarySyncServerRecord) : null;
	} catch (_e) {
		return null;
	}
}

export async function getSyncServers(host: PwaStorageHost): Promise<PrimarySyncServerRecord[]> {
	const primary = await getPrimarySyncServer(host);
	return primary ? [primary] : [];
}

export async function putPrimarySyncServer(host: PwaStorageHost, server: PrimarySyncServerRecord): Promise<void> {
	if (!host.db) return;
	const normalized: PrimarySyncServerRecord = {
		...server,
		lastSeq: typeof server.lastSeq === 'number' && Number.isInteger(server.lastSeq) && server.lastSeq >= 0
			? server.lastSeq
			: 0,
	};
	if (host.store && host.store.db === host.db) {
		await host.store.putPrimaryServer(normalized);
		return;
	}
	await adb(host.db.transaction('syncserver', 'readwrite').objectStore('syncserver').put(normalized, 'primary'));
}

export async function deletePrimarySyncServer(host: PwaStorageHost): Promise<void> {
	if (!host.db) return;
	if (host.store && host.store.db === host.db) {
		await host.store.deletePrimaryServer();
		return;
	}
	await adb(host.db.transaction('syncserver', 'readwrite').objectStore('syncserver').delete('primary'));
}

export async function getSessionRecord(host: PwaStorageHost): Promise<Record<string, unknown> | null> {
	if (!host.db) return null;
	if (host.store && host.store.db === host.db) {
		return ((await host.store.getSession().catch(() => null)) as Record<string, unknown> | null) ?? null;
	}
	try {
		const direct = await adb(host.db.transaction('session').objectStore('session').get('current'));
		if (direct) return direct as Record<string, unknown>;
		const all = await adb(host.db.transaction('session').objectStore('session').getAll());
		return Array.isArray(all) && all.length > 0 ? (all[all.length - 1] as Record<string, unknown>) : null;
	} catch (_e) {
		return null;
	}
}

export async function putSessionRecord(host: PwaStorageHost, record: Record<string, unknown>): Promise<void> {
	if (!host.db) return;
	if (host.store && host.store.db === host.db) {
		await host.store.putSession(record);
		return;
	}
	const store = host.db.transaction('session', 'readwrite').objectStore('session');
	store.clear?.();
	await adb(store.put(record, 'current'));
}

export async function clearSessionRecord(host: PwaStorageHost): Promise<void> {
	if (!host.db) return;
	if (host.store && host.store.db === host.db) {
		await host.store.clearSession();
		return;
	}
	const store = host.db.transaction('session', 'readwrite').objectStore('session');
	if (typeof store.clear === 'function') {
		await adb(store.clear());
	}
}

export async function getBlobRecord(
	host: PwaStorageHost,
	thash: ArrayBuffer | ArrayBufferView,
): Promise<{ sbiv: ArrayBuffer | Uint8Array; sbct: ArrayBuffer | Uint8Array } | null> {
	if (!host.db) return null;
	const key = toBufferSource(thash);
	if (host.store && host.store.db === host.db) {
		return await host.store.getBlob(key).catch(() => null);
	}
	try {
		if (host.db.objectStoreNames && !host.db.objectStoreNames.contains('blobs')) return null;
		return ((await adb(host.db.transaction('blobs').objectStore('blobs').get(key))) as
			| { sbiv: ArrayBuffer | Uint8Array; sbct: ArrayBuffer | Uint8Array }
			| undefined) || null;
	} catch (_e) {
		return null;
	}
}

export async function putBlobRecord(
	host: PwaStorageHost,
	thash: ArrayBuffer | ArrayBufferView,
	sbiv: ArrayBuffer | Uint8Array,
	sbct: ArrayBuffer | Uint8Array,
): Promise<void> {
	if (!host.db) return;
	const key = toBufferSource(thash);
	if (host.store && host.store.db === host.db) {
		await host.store.putBlob(key, sbiv, sbct);
		return;
	}
	await adb(
		host.db.transaction('blobs', 'readwrite').objectStore('blobs').put({
			thash: key,
			sbiv,
			sbct,
			size: sbct.byteLength,
		}),
	);
}

async function encodeSeparateTiddlerBody(
	host: PwaStorageHost,
	title: string,
	textVal: string,
	isBin: boolean,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!isBin) {
		return await encodeData(textVal, false, 256);
	}
	try {
		return await encodeData(textVal, true, 256);
	} catch (_firstErr) {
		// Normalize ASCII whitespace and Base64URL alphabet before retrying atob().
		const stripped = textVal.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
		const padded = stripped + '='.repeat((4 - (stripped.length % 4)) % 4);
		try {
			return await encodeData(padded, true, 256);
		} catch (_secondErr) {
			// Preserve malformed binary tiddler text as raw UTF-8 bytes so TW5's serial
			// syncer never wedges retrying an un-decodable base64 string forever.
			host.logger?.log?.(`Invalid Base64 in binary tiddler "${title}", storing raw UTF-8 bytes`);
			return await encodeBinaryBytes(utfenc.encode(textVal), 256);
		}
	}
}

export async function encryptTiddlerFields(
	host: PwaStorageHost,
	fields: Record<string, unknown> | Tw5Tiddler,
	thash: ArrayBuffer,
): Promise<{
	iv: Uint8Array<ArrayBuffer>;
	ct: ArrayBuffer;
	sbiv?: Uint8Array<ArrayBuffer>;
	sbct?: ArrayBuffer;
}> {
	const $tw = getTw();
	const tiddler = fields instanceof $tw.Tiddler ? fields : new $tw.Tiddler(fields as Record<string, unknown>);
	const key = host.enckey(thash);
	const titleStr = typeof tiddler.fields.title === 'string' ? tiddler.fields.title : '';
	const isBin = host.isBinaryContentType(tiddler.fields.type) ||
		(titleStr ? host.wiki.isBinaryTiddler(titleStr) : false);
	const textVal = typeof tiddler.fields.text === 'string' ? tiddler.fields.text : '';
	const isSepBody = Boolean(textVal) && (isBin || textVal.length > 256);
	const uri = tiddler.fields._canonical_uri;
	const isBlobUrl = typeof uri === 'string' && uri.startsWith('blob:');
	const isPlaceholderUri = uri === SKINNY_IMAGE_PLACEHOLDER_URI;
	const blobEntry = isBlobUrl ? host.blobRegistry.get(uri) : null;
	const fieldObj = Object.create(null) as Record<string, string>;
	for (const k of Object.keys(tiddler.fields)) {
		if (tiddler.fields[k] === undefined || tiddler.fields[k] === null) continue;
		if (k === '_is_skinny' || k === '_blob_size') continue;
		if (k === 'text' && isSepBody) continue;
		if (k === '_canonical_uri' && (isBlobUrl || isPlaceholderUri)) continue;
		fieldObj[k] = typeof tiddler.getFieldString === 'function' ? tiddler.getFieldString(k) : String(tiddler.fields[k]);
	}
	const json = JSON.stringify(fieldObj);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv },
		key,
		await encodeData(json, false, 256),
	);
	let sbiv: Uint8Array<ArrayBuffer> | undefined;
	let sbct: ArrayBuffer | undefined;
	if (isSepBody) {
		sbiv = crypto.getRandomValues(new Uint8Array(12));
		sbct = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: sbiv },
			key,
			await encodeSeparateTiddlerBody(host, titleStr, textVal, isBin),
		);
	} else if (blobEntry) {
		sbiv = crypto.getRandomValues(new Uint8Array(12));
		sbct = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: sbiv },
			key,
			await encodeBinaryBytes(blobEntry.rawBytes, 256),
		);
	}
	return { iv, ct, sbiv, sbct };
}

export async function parseEncryptedTiddler(
	host: PwaStorageHost,
	rec: { thash: ArrayBuffer | ArrayBufferView; iv: Uint8Array | ArrayBuffer; ct: ArrayBuffer | Uint8Array },
): Promise<Record<string, unknown>> {
	const ivBuf = toBufferSource(rec.iv);
	const ctBuf = toBufferSource(rec.ct);
	const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivBuf }, host.enckey(rec.thash), ctBuf);
	const decoded = await decodeData(plain);
	return JSON.parse(decoded || '{}') as Record<string, unknown>;
}

export async function decryptRawTiddler(
	host: PwaStorageHost,
	record: Record<string, unknown> | null | undefined,
	{ registerForTitle = false } = {},
): Promise<Record<string, unknown> | null> {
	if (!record || record.deleted || !record.ct || !record.iv || !record.thash) return null;
	try {
		const thash = record.thash as ArrayBuffer | ArrayBufferView;
		const tid = await parseEncryptedTiddler(host, {
			thash,
			iv: record.iv as Uint8Array | ArrayBuffer,
			ct: record.ct as ArrayBuffer | Uint8Array,
		});
		let sbiv = record.sbiv as ArrayBuffer | Uint8Array | undefined;
		let sbct = record.sbct as ArrayBuffer | Uint8Array | undefined;
		if ((!sbiv || !sbct) && record.hasBlob) {
			const blobRec = await getBlobRecord(host, thash);
			if (blobRec) {
				sbiv = blobRec.sbiv;
				sbct = blobRec.sbct;
			}
		}
		if (sbiv && sbct) {
			const decryptedBuf = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: toBufferSource(sbiv) },
				host.enckey(thash),
				toBufferSource(sbct),
			);
			if (host.isBinaryContentType(tid.type)) {
				tid._canonical_uri = await host.registerBinaryBlob(
					registerForTitle && typeof tid.title === 'string' ? tid.title : null,
					decryptedBuf,
					typeof tid.type === 'string' ? tid.type : undefined,
				);
			} else {
				tid.text = await decodeData(decryptedBuf);
			}
		}
		return tid;
	} catch (e) {
		host.logger.alert('Failed to decrypt conflicting tiddler payload', e);
		return null;
	}
}

export async function initialRead(host: PwaStorageHost): Promise<boolean> {
	if (!host.db) return false;
	const $tw = getTw();
	host.storyListHash = await host.titlehash('$:/StoryList');
	let preserveDrafts = false;
	try {
		preserveDrafts = globalThis.sessionStorage?.getItem(PRESERVE_DRAFTS_SESSION_KEY) === '1';
	} catch (_e) {
		preserveDrafts = false;
	}
	let records: Array<Record<string, unknown>> = [];
	let deletedRecords: Array<Record<string, unknown>> = [];
	if (host.store && host.store.db === host.db) {
		const streamed = await host.store.streamTiddlersAndHydrateCounters();
		records = streamed.live as unknown as Array<Record<string, unknown>>;
		deletedRecords = streamed.deleted as unknown as Array<Record<string, unknown>>;
	} else {
		const toDecrypt = (await adb(host.db.transaction('tiddlers').objectStore('tiddlers').getAll())) as Array<
			Record<string, unknown>
		>;
		records = toDecrypt.filter((r) => !r.deleted);
		deletedRecords = toDecrypt.filter((r) => r.deleted);
	}
	host.logger.log('Titles to read: ', records.length + deletedRecords.length);
	console.time('initial decrypt');
	interface DecryptedInitialEntry {
		tid: Record<string, unknown>;
		tier: 'tier1-live' | 'tier2-boot' | 'none';
		bootRecord?: {
			title: string;
			b64thash: string;
			record: {
				thash: ArrayBuffer | Uint8Array;
				iv: Uint8Array | ArrayBuffer;
				ct: ArrayBuffer | Uint8Array;
				sbiv?: ArrayBuffer | Uint8Array;
				sbct?: ArrayBuffer | Uint8Array;
			};
		};
	}
	const decryptOne = async (record: Record<string, unknown>): Promise<DecryptedInitialEntry | null> => {
		const thash = record.thash as ArrayBuffer | Uint8Array;
		const iv = record.iv as Uint8Array | ArrayBuffer;
		const ct = record.ct as ArrayBuffer | Uint8Array;
		const tid = await parseEncryptedTiddler(host, { thash, ct, iv });
		if (isDraftTiddler(tid)) {
			if (host.store && host.store.db === host.db) {
				await host.store.deleteTiddlerRecord(toBufferSource(thash));
			} else {
				host.db!.transaction('tiddlers', 'readwrite').objectStore('tiddlers').delete(toBufferSource(thash));
			}
			if (!preserveDrafts) {
				return null;
			}
		}
		const b64thash = await b64enc(thash);
		if (typeof tid?.title === 'string' && tid.title) {
			const thashBuf = thash instanceof ArrayBuffer ? thash : toBufferSource(thash).buffer;
			host.registerTitleHash(tid.title, thashBuf, b64thash);
		}
		const hasSeparateBody = Boolean(record.hasBlob || (record.sbiv && record.sbct));
		let resolvedSbiv: ArrayBuffer | Uint8Array | undefined;
		let resolvedSbct: ArrayBuffer | Uint8Array | undefined;
		if (hasSeparateBody) {
			const lazyProbe = record.sbct
				? record
				: { ...record, sbct: { byteLength: typeof record.blobSize === 'number' ? record.blobSize : 0 } };
			if (host.shouldLazyLoadRecord(tid, lazyProbe as Record<string, unknown>)) {
				const estBytes = (typeof record.blobSize === 'number' && record.blobSize > 0)
					? record.blobSize
					: host.estimateRecordBodyBytes(tid, lazyProbe as Record<string, unknown>);
				tid._is_skinny = '';
				tid._blob_size = String(estBytes);
				if (typeof tid.type === 'string' && tid.type.toLowerCase().startsWith('image/') && !tid._canonical_uri) {
					tid._canonical_uri = SKINNY_IMAGE_PLACEHOLDER_URI;
				}
				if (typeof tid.title === 'string' && tid.title) {
					host.binaryByteSizes.set(tid.title, estBytes);
				}
			} else {
				let sbiv = record.sbiv as ArrayBuffer | Uint8Array | undefined;
				let sbct = record.sbct as ArrayBuffer | Uint8Array | undefined;
				if ((!sbiv || !sbct) && record.hasBlob) {
					const blobRec = await getBlobRecord(host, thash);
					if (blobRec) {
						sbiv = blobRec.sbiv;
						sbct = blobRec.sbct;
					}
				}
				if (sbiv && sbct) {
					resolvedSbiv = sbiv;
					resolvedSbct = sbct;
					const decryptedBuf = await crypto.subtle.decrypt(
						{ name: 'AES-GCM', iv: toBufferSource(sbiv) },
						host.enckey(thash),
						toBufferSource(sbct),
					);
					if (host.isBinaryContentType(tid.type)) {
						const blobUrl = await host.registerBinaryBlob(
							typeof tid.title === 'string' ? tid.title : null,
							decryptedBuf,
							typeof tid.type === 'string' ? tid.type : undefined,
							b64thash,
						);
						tid._canonical_uri = blobUrl;
						const entry = host.blobRegistry.get(blobUrl);
						if (entry) host.savedBlobSha.set(b64thash, entry.sha256B64);
					} else {
						tid.text = await decodeData(decryptedBuf);
					}
				}
			}
		}
		const tier = classifyPluginTiddler(tid);
		const tidTitle = typeof tid.title === 'string' ? tid.title : '';
		const bootRecord = tier === 'tier2-boot' && tidTitle && (!hasSeparateBody || (resolvedSbiv && resolvedSbct))
			? {
				title: tidTitle,
				b64thash,
				record: {
					thash,
					iv,
					ct,
					...(resolvedSbiv && resolvedSbct ? { sbiv: resolvedSbiv, sbct: resolvedSbct } : {}),
				},
			}
			: undefined;
		return { tid, tier, bootRecord };
	};
	if (records.length > 0) {
		host.modal?.setProgress?.(
			0,
			`Decrypting ${records.length.toLocaleString()} ${records.length === 1 ? 'tiddler' : 'tiddlers'}…`,
		);
	} else {
		host.modal?.setProgress?.(100, 'Preparing workspace…');
	}
	const toAdd: DecryptedInitialEntry[] = [];
	if (records.length > 0) {
		try {
			const firstEntry = await decryptOne(records[0]);
			if (firstEntry) toAdd.push(firstEntry);
			host.modal?.setProgress?.(Math.round(100 / records.length), 'Decrypting tiddlers…');
		} catch (e) {
			host.logger.log(
				'Title decryption failed for first record:',
				await b64enc(records[0].thash as ArrayBuffer | Uint8Array),
			);
			console.error(e);
			return false;
		}
	}
	if (records.length > 1) {
		try {
			const restEntries = await processInChunks(records.slice(1), decryptOne, {
				chunkSize: 32,
				concurrency: 8,
				yieldToEventLoop: true,
				onChunkProgress: (completed) => {
					const pct = Math.round((100 * (completed + 1)) / records.length);
					host.modal?.setProgress?.(pct, 'Decrypting tiddlers…');
				},
			});
			for (const entry of restEntries) {
				if (entry) toAdd.push(entry);
			}
		} catch (e) {
			host.logger.log('Title decryption failed during chunked initialRead');
			console.error(e);
			return false;
		}
	}
	console.timeEnd('initial decrypt');
	console.time('initial add');
	host.modal?.setProgress?.(100, 'Loading tiddlers…');
	const themHandlers = toAdd.length > 0 ? host.firstChange() : Promise.resolve();
	const prebootGlobals = globalThis as unknown as {
		__TIDDLYPWA_PREBOOT_LOADED_TITLES__?: string[];
		__TIDDLYPWA_PREBOOT_REMOVED_BASE__?: string[];
		__TIDDLYPWA_SAFE_MODE__?: boolean;
	};
	const prebootLoaded = new Set<string>(
		Array.isArray(prebootGlobals.__TIDDLYPWA_PREBOOT_LOADED_TITLES__)
			? prebootGlobals.__TIDDLYPWA_PREBOOT_LOADED_TITLES__
			: [],
	);
	const tier1LoadedTitles: string[] = [];
	const liveBootRecords: Array<NonNullable<DecryptedInitialEntry['bootRecord']>> = [];
	let hasUnloadedTier2 = false;
	for (const entry of toAdd) {
		const { tid, tier, bootRecord } = entry;
		$tw.syncer?.storeTiddler?.(tid);
		const tidTitle = typeof tid.title === 'string' ? tid.title : '';
		if (tier === 'tier1-live' && tidTitle) {
			tier1LoadedTitles.push(tidTitle);
		} else if (tier === 'tier2-boot' && tidTitle) {
			if (bootRecord) {
				liveBootRecords.push(bootRecord);
			}
			if (!prebootLoaded.has(tidTitle)) {
				hasUnloadedTier2 = true;
			}
		}
	}
	if (tier1LoadedTitles.length > 0) {
		try {
			host.wiki.readPluginInfo?.(tier1LoadedTitles);
			host.wiki.registerPluginTiddlers?.('plugin', tier1LoadedTitles);
			host.wiki.unpackPluginTiddlers?.();
		} catch (e) {
			console.warn('Failed to unpack Tier 1 live plugins during initialRead:', e);
		}
	}
	let removedBaseOutOfSync = false;
	let reconciledRemovedBase: string[] | null = null;
	if (!prebootGlobals.__TIDDLYPWA_SAFE_MODE__ && typeof host.syncRemovedBaseToPluginsDb === 'function') {
		const rawRemoved = host.wiki.getTiddlerText('$:/config/TiddlyPWA/RemovedBundledPlugins', '').trim();
		const fromTiddler = rawRemoved
			? Array.from(new Set(rawRemoved.split('\n').map((s) => s.trim()).filter(Boolean)))
				.filter((t) => !PROTECTED_APP_PLUGIN_TITLES.has(t))
				.sort()
			: [];
		const fromPreboot = Array.isArray(prebootGlobals.__TIDDLYPWA_PREBOOT_REMOVED_BASE__)
			? Array.from(
				new Set(
					prebootGlobals.__TIDDLYPWA_PREBOOT_REMOVED_BASE__.filter((t) =>
						typeof t === 'string' && !PROTECTED_APP_PLUGIN_TITLES.has(t)
					),
				),
			).sort()
			: [];
		if (fromTiddler.length !== fromPreboot.length || fromTiddler.some((t, i) => t !== fromPreboot[i])) {
			removedBaseOutOfSync = true;
			reconciledRemovedBase = fromTiddler;
			hasUnloadedTier2 = true;
		}
	}
	if (preserveDrafts) {
		try {
			globalThis.sessionStorage?.removeItem(PRESERVE_DRAFTS_SESSION_KEY);
		} catch (_e) {
			// ignore
		}
	}
	if (deletedRecords.length > 0 && host.tiddlersInFile.size > 0) {
		const deletedHashes = new Set(
			await Promise.all(deletedRecords.map((r) => b64enc(r.thash as ArrayBuffer | Uint8Array))),
		);
		const syncerWithInfo = $tw.syncer as unknown as { tiddlerInfo?: Record<string, unknown> } | undefined;
		for (const fileTitle of host.tiddlersInFile) {
			const fileTid = host.wiki.getTiddler(fileTitle);
			if (host.isBundledRuntimeTiddler(fileTitle, fileTid)) continue;
			if (deletedHashes.has(await b64enc(await host.titlehash(fileTitle)))) {
				if (syncerWithInfo?.tiddlerInfo) {
					delete syncerWithInfo.tiddlerInfo[fileTitle];
				}
				host.wiki.deleteTiddler(fileTitle);
			}
		}
	}
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWAConflictsCount',
		text: String(host.wiki.filterTiddlers('[tag[$:/tags/TiddlyPWA/Conflict]]').length),
	});
	if (host.bootReleased) host.openStartupStory();
	await themHandlers;
	if (!prebootGlobals.__TIDDLYPWA_SAFE_MODE__) {
		if (hasUnloadedTier2) {
			host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
		} else {
			host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'no' });
		}
	}
	console.timeEnd('initial add');
	let reconcilePromise: Promise<void> = Promise.resolve();
	if (typeof host.reconcileBootPluginRecords === 'function') {
		reconcilePromise = host.reconcileBootPluginRecords(liveBootRecords).then((reconcileResult) => {
			if (reconcileResult.repairedTitles.length > 0 || reconcileResult.prunedCount > 0) {
				host.logger.log(
					'Reconciled boot plugin records:',
					reconcileResult.repairedTitles.length,
					'repaired,',
					reconcileResult.prunedCount,
					'pruned',
				);
				if (
					!prebootGlobals.__TIDDLYPWA_SAFE_MODE__ &&
					(reconcileResult.repairedTitles.length > 0 ||
						(reconcileResult.prunedCount > 0 && prebootLoaded.size > 0))
				) {
					host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
					host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
				}
			}
		}).catch((e) => {
			console.warn('Failed to reconcile boot plugin records during initialRead:', e);
		});
		host.trackIdbWrite(reconcilePromise);
	}
	host.ready = true;
	host.releaseBoot();
	if (removedBaseOutOfSync && reconciledRemovedBase !== null && typeof host.syncRemovedBaseToPluginsDb === 'function') {
		host.trackIdbWrite(
			host.syncRemovedBaseToPluginsDb(reconciledRemovedBase).catch((e) =>
				console.warn('Failed to reconcile removed bundled plugins list:', e)
			),
		);
	}
	setTimeout(() => {
		try {
			const updateManifest = ($tw as unknown as { __update_tiddlypwa_manifest__?: () => void })
				.__update_tiddlypwa_manifest__;
			updateManifest?.();
		} catch (e) {
			console.error(e);
		}
	}, 300);
	host.persistPushKeyForServiceWorker()
		.then(() => host.drainPendingPushClicks())
		.then(() => host.drainPendingPushSnoozes())
		.catch((e) => console.error(e));
	host.scheduleNotificationRuleSync();
	host.scheduleWatcherSync();
	host.reflectPluginStatus().catch(() => {});
	reconcilePromise.then(() => host.applyPendingPrebootRecovery()).catch((e) => console.error(e));
	host.backgroundSync();
	return true;
}

export function initDb(db: IDBDatabase, tx: IDBTransaction | null = null, oldVersion = 0): void {
	if (tx) {
		upgradeWikiDb(db, tx, oldVersion);
		return;
	}
	if (!db.objectStoreNames.contains('metadata')) db.createObjectStore('metadata');
	if (!db.objectStoreNames.contains('session')) db.createObjectStore('session');
	if (!db.objectStoreNames.contains('syncserver')) db.createObjectStore('syncserver');
	if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'thash' });
	if (!db.objectStoreNames.contains('tiddlers')) {
		const tiddlers = db.createObjectStore('tiddlers', { keyPath: 'thash' });
		tiddlers.createIndex('by_dirty', 'dirty');
		tiddlers.createIndex('by_deleted', 'deleted');
		tiddlers.createIndex('by_mtime', 'mtime');
	}
}

export function deleteDatabaseSafe(name: string, blockedTimeoutMs = 3000): Promise<void> {
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve();
		};
		try {
			const req = indexedDB.deleteDatabase(name);
			req.onsuccess = finish;
			req.onerror = finish;
			req.onblocked = () => {
				if (!timer) {
					timer = setTimeout(finish, blockedTimeoutMs);
				}
			};
		} catch (_e) {
			finish();
		}
	});
}

export function dropDb(host: PwaStorageHost): void {
	const $tw = getTw();
	const instdesc = `(origin: ${location.origin}; path: ${location.pathname})`;
	if (!confirm(`Are you sure you want to DELETE the local data for this instance ${instdesc} of TiddlyPWA?`)) {
		return;
	}
	if (host.store) {
		host.store.close();
		host.store = null;
	}
	if (host.db) {
		host.db.close();
		host.db = undefined;
	}
	host.cancelPendingPluginSnapshot?.();
	host.broadcastTabEvent({ type: 'close-db' });
	host.broadcastTabEvent({ type: 'vault-locked' });
	host.stopRealtimeMonitor('disabled');
	suppressSyncerBeforeUnload($tw);
	const scopePath = host.getScopePath();
	const dbNamesToDelete = new Set([
		`tiddlypwa:${scopePath}`,
		`tiddlypwa:${location.pathname}`,
		`tiddlypwa-plugins:${scopePath}`,
		`tiddlypwa-plugins:${location.pathname}`,
		host.getPushDbName(),
		`tiddlypwa-capture:${scopePath}`,
	]);
	Promise.all([
		...Array.from(dbNamesToDelete).map((name) => deleteDatabaseSafe(name)),
		typeof caches !== 'undefined' ? caches.delete(host.getScopedCacheName()).catch(() => {}) : Promise.resolve(),
	]).then(() => {
		try {
			for (const p of new Set([scopePath, location.pathname])) {
				globalThis.localStorage?.removeItem(`tiddlypwa:bootState:${p}`);
				globalThis.localStorage?.removeItem(`tiddlypwa-splash:${p}`);
				globalThis.localStorage?.removeItem(`tiddlypwa-allow-locked-capture:${p}`);
				globalThis.localStorage?.removeItem(`tiddlypwa-device:${p}`);
				globalThis.localStorage?.removeItem(`tiddlypwa:manual-lock-required:${p}`);
			}
		} catch (_e) {
			// ignore
		}
		location.reload();
	}).catch((e) => host.logger.alert('Failed to delete database!', e));
}

export async function saveTiddlerImpl(
	host: PwaStorageHost,
	tiddler: Tw5Tiddler,
): Promise<Record<string, unknown> | null> {
	if (!host.db) return null;
	const title = String(tiddler.fields.title || '');
	const thash = await host.titlehash(title);
	const b64thash = await b64enc(thash);
	const key = host.enckey(thash);
	const isBin = host.isBinaryContentType(tiddler.fields.type) || host.wiki.isBinaryTiddler(title);
	const textVal = typeof tiddler.fields.text === 'string' ? tiddler.fields.text : '';
	const isSepBody = Boolean(textVal) && (isBin || textVal.length > 256);
	const uri = tiddler.fields._canonical_uri;
	const isBlobUrl = typeof uri === 'string' && uri.startsWith('blob:');
	const isPlaceholderUri = uri === SKINNY_IMAGE_PLACEHOLDER_URI;
	const blobEntry = isBlobUrl ? host.blobRegistry.get(uri) : null;
	const fieldObj = Object.create(null) as Record<string, string>;
	for (const k of Object.keys(tiddler.fields)) {
		if (k === '_is_skinny' || k === '_blob_size') continue;
		if (k === 'text' && isSepBody) continue;
		if (k === '_canonical_uri' && (isBlobUrl || isPlaceholderUri)) continue;
		fieldObj[k] = typeof tiddler.getFieldString === 'function' ? tiddler.getFieldString(k) : String(tiddler.fields[k]);
	}
	const json = JSON.stringify(fieldObj);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv },
		key,
		await encodeData(json, false, 256),
	);
	let sbiv: Uint8Array<ArrayBuffer> | ArrayBuffer | undefined;
	let sbct: ArrayBuffer | Uint8Array | undefined;
	let newBlobSha: string | undefined;
	host.blobCache.delete(b64thash);
	if (isSepBody) {
		sbiv = crypto.getRandomValues(new Uint8Array(12));
		sbct = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: sbiv },
			key,
			await encodeSeparateTiddlerBody(host, title, textVal, isBin),
		);
		host.savedBlobSha.delete(b64thash);
		if (isBin) {
			host.binaryByteSizes.set(title, estimateTiddlerByteSize(tiddler.fields));
		}
		if (!isBlobUrl) {
			host.releaseBlobForTitle(title);
		}
	} else if (blobEntry && host.savedBlobSha.get(b64thash) !== blobEntry.sha256B64) {
		sbiv = crypto.getRandomValues(new Uint8Array(12));
		sbct = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: sbiv },
			key,
			await encodeBinaryBytes(blobEntry.rawBytes, 256),
		);
		newBlobSha = blobEntry.sha256B64;
		host.binaryByteSizes.set(title, blobEntry.rawBytes.byteLength);
	}
	let savedRecord: Record<string, unknown> | null = null;
	const hasBlobsStore = Boolean(host.db.objectStoreNames?.contains?.('blobs'));
	const txStores = hasBlobsStore ? ['tiddlers', 'blobs'] : ['tiddlers'];
	let prevRecord: Record<string, unknown> | null = null;
	await new Promise<void>((resolve, reject) => {
		const txn = host.db!.transaction(txStores, 'readwrite');
		const store = txn.objectStore('tiddlers');
		const blobStore = hasBlobsStore ? txn.objectStore('blobs') : null;
		const getReq = store.get(thash);
		const blobGetReq = blobStore ? blobStore.get(thash) : null;
		let existing: Record<string, unknown> | undefined;
		let existingBlob:
			| { sbiv?: ArrayBuffer | Uint8Array<ArrayBuffer>; sbct?: ArrayBuffer | Uint8Array<ArrayBuffer> }
			| undefined;
		let gotTid = false;
		let gotBlob = !blobGetReq;
		const finishWrite = () => {
			if (!gotTid || !gotBlob) return;
			prevRecord = existing || null;
			let finalSbiv = sbiv;
			let finalSbct = sbct;
			let keptExistingBlob = false;
			if (!isSepBody && !finalSbiv && (isBlobUrl || isPlaceholderUri) && existing) {
				if (existingBlob && existingBlob.sbiv && existingBlob.sbct) {
					finalSbiv = existingBlob.sbiv;
					finalSbct = existingBlob.sbct;
					keptExistingBlob = true;
				} else if (existing.sbiv && existing.sbct) {
					finalSbiv = existing.sbiv as ArrayBuffer | Uint8Array<ArrayBuffer>;
					finalSbct = existing.sbct as ArrayBuffer | Uint8Array<ArrayBuffer>;
					keptExistingBlob = true;
				}
			}
			const hasBlob = Boolean(finalSbiv && finalSbct);
			const blobSize = hasBlob && finalSbct ? finalSbct.byteLength : 0;
			const baseMtime = existing ? (existing.baseMtime !== undefined ? existing.baseMtime : existing.mtime) : null;
			const baseEnc = host.captureBaseEnc(existing, existingBlob || null);
			const syncedSeq = typeof existing?.syncedSeq === 'number' ? existing.syncedSeq : 0;
			let minTime = Date.now();
			if (baseMtime instanceof Date && baseMtime.getTime() >= minTime) {
				minTime = baseMtime.getTime() + 1;
			}
			if (existing?.mtime instanceof Date && existing.mtime.getTime() >= minTime) {
				minTime = existing.mtime.getTime() + 1;
			}
			const isStoryList = Boolean(host.storyListHash && arrayEq(thash, host.storyListHash));
			// Editing/saving a previously quarantined tiddler clears oversizedError by omitting it.
			const tidRecord: Record<string, unknown> = {
				thash,
				iv,
				ct,
				...(hasBlob ? { hasBlob: true, blobSize } : {}),
				mtime: new Date(minTime),
				deleted: 0,
				dirty: isStoryList ? 0 : 1,
				syncedSeq,
				baseMtime,
				...(baseEnc ? { baseEnc } : {}),
				...(!hasBlobsStore && hasBlob ? { sbiv: finalSbiv, sbct: finalSbct } : {}),
			};
			store.put(tidRecord);
			if (blobStore) {
				if (hasBlob && !keptExistingBlob) {
					blobStore.put({ thash, sbiv: finalSbiv, sbct: finalSbct, size: blobSize });
				} else if (!hasBlob) {
					blobStore.delete(thash);
				}
			}
			savedRecord = hasBlob ? { ...tidRecord, sbiv: finalSbiv, sbct: finalSbct } : tidRecord;
		};
		getReq.onsuccess = () => {
			existing = getReq.result as Record<string, unknown> | undefined;
			gotTid = true;
			finishWrite();
		};
		if (blobGetReq) {
			blobGetReq.onsuccess = () => {
				existingBlob = blobGetReq.result as
					| { sbiv?: ArrayBuffer | Uint8Array<ArrayBuffer>; sbct?: ArrayBuffer | Uint8Array<ArrayBuffer> }
					| undefined;
				gotBlob = true;
				finishWrite();
			};
		}
		txn.oncomplete = () => resolve();
		txn.onerror = () => reject(txn.error);
	});
	if (host.store && host.store.countersHydrated && savedRecord) {
		const prevRec = prevRecord as Record<string, unknown> | null;
		const savedRec = savedRecord as Record<string, unknown>;
		const prevDirty = prevRec?.dirty === 1 ? 1 : 0;
		const nextDirty = savedRec.dirty === 1 ? 1 : 0;
		host.store.dirtyCount = Math.max(0, host.store.dirtyCount + (nextDirty - prevDirty));
		if (prevRec?.dirty === 1 && prevRec?.oversizedError === true) {
			host.store.oversizedCount = Math.max(0, host.store.oversizedCount - 1);
		}
		if (prevRec && prevRec.deleted === 1 && prevRec.iv && prevRec.ct) {
			host.store.trashCount = Math.max(0, host.store.trashCount - 1);
			const prevCt = prevRec.ct as { byteLength?: number } | undefined;
			const prevBytes = (prevCt?.byteLength || 0) +
				(prevRec.hasBlob ? (typeof prevRec.blobSize === 'number' ? prevRec.blobSize : 0) : 0);
			host.store.trashBytes = Math.max(0, host.store.trashBytes - prevBytes);
		}
	}
	if (newBlobSha) {
		host.savedBlobSha.set(b64thash, newBlobSha);
	}
	host.registerTitleHash(title, thash, b64thash);
	host.reflectStorageInfo();
	if (typeof host.scheduleRefreshUnsyncedCount === 'function') {
		host.scheduleRefreshUnsyncedCount();
	} else {
		await host.refreshUnsyncedCount();
	}
	return savedRecord;
}

export function saveTiddler(
	host: PwaStorageHost,
	tiddler: Tw5Tiddler,
	cb: (err: unknown, adaptorInfo?: string, revision?: number) => void,
): void {
	if (isDraftTiddler(tiddler)) {
		return cb(null, '', 1);
	}
	if (isSkinnyFields(tiddler.fields)) {
		return cb(null, '', 1);
	}
	const title = String(tiddler.fields.title || '');
	if (title === '$:/Import') {
		return cb(null, '', 1);
	}
	const pluginTier = classifyPluginTiddler(tiddler.fields);
	const savePromise = host._saveTiddler(tiddler).then(async (savedRecord) => {
		if (pluginTier === 'tier2-boot' && savedRecord && typeof savedRecord === 'object') {
			await host.mirrorBootPluginRecord(savedRecord as Record<string, unknown>, title, { skipSnapshot: true });
			if (host.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange', '') !== 'yes') {
				host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
			}
			if (host.wiki.getTiddlerText('$:/status/TiddlyPWALocalPluginReloadPending', '') !== 'yes') {
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
			}
			if (typeof host.schedulePluginSnapshot === 'function') {
				host.schedulePluginSnapshot(`Saved ${title}`, title);
			} else {
				await host.capturePluginSnapshot(`Saved ${title}`);
				host.broadcastTabEvent({ type: 'plugins-updated', titles: [title] });
				await host.reflectPluginStatus();
			}
		} else if (title === '$:/config/TiddlyPWA/RemovedBundledPlugins') {
			await host.syncRemovedBaseToPluginsDb();
		}
	});
	host.trackIdbWrite(savePromise);
	savePromise.then(() => {
		cb(null, '', 1);
		if (title !== '$:/StoryList') {
			if (typeof host.queueTabBroadcast === 'function') {
				host.queueTabBroadcast(title, false);
			} else {
				host.broadcastTabEvent({ type: 'tiddlers-updated', titles: [title], deletedTitles: [] });
			}
			host.backgroundSync();
		}
	}).catch((e) => {
		console.error(e);
		cb(e);
	});
}

export async function loadTiddlerImpl(
	host: PwaStorageHost,
	title: string,
): Promise<Record<string, unknown> | null> {
	if (!host.db) return null;
	const thash = await host.titlehash(title);
	const b64thash = await b64enc(thash);
	let obj: Record<string, unknown> | null = null;
	let blobRec: { sbiv?: ArrayBuffer | Uint8Array; sbct?: ArrayBuffer | Uint8Array } | null = null;
	if (host.store && host.store.db === host.db) {
		obj = (await host.store.getTiddlerWithBlob(toBufferSource(thash))) as Record<string, unknown> | null;
	} else if (host.db.objectStoreNames?.contains?.('blobs')) {
		const txn = host.db.transaction(['tiddlers', 'blobs'], 'readonly');
		const [t, b] = await Promise.all([
			adb(txn.objectStore('tiddlers').get(thash)),
			adb(txn.objectStore('blobs').get(thash)),
		]);
		obj = (t as Record<string, unknown> | undefined) || null;
		blobRec = (b as { sbiv?: ArrayBuffer | Uint8Array; sbct?: ArrayBuffer | Uint8Array } | undefined) || null;
	} else {
		obj = ((await adb(host.db.transaction('tiddlers').objectStore('tiddlers').get(thash))) as
			| Record<string, unknown>
			| undefined) || null;
	}
	if (!obj || obj.deleted) return null;
	const tid = await parseEncryptedTiddler(host, {
		thash: obj.thash as ArrayBuffer | Uint8Array,
		iv: obj.iv as Uint8Array | ArrayBuffer,
		ct: obj.ct as ArrayBuffer | Uint8Array,
	});
	host.registerTitleHash(title, thash, b64thash);
	let sbiv = blobRec?.sbiv || (obj.sbiv as ArrayBuffer | Uint8Array | undefined);
	let sbct = blobRec?.sbct || (obj.sbct as ArrayBuffer | Uint8Array | undefined);
	const isBinary = host.isBinaryContentType(tid.type);

	if (isBinary) {
		const cached = host.blobCache.get(b64thash);
		if (cached && cached.rawBytes) {
			let blobUrl = cached.blobUrl;
			if (!blobUrl || !host.blobRegistry.has(blobUrl)) {
				blobUrl = URL.createObjectURL(new Blob([cached.rawBytes], { type: cached.mimeType }));
				host.blobRegistry.set(blobUrl, {
					rawBytes: cached.rawBytes,
					mimeType: cached.mimeType,
					sha256B64: cached.sha256B64,
				});
				cached.blobUrl = blobUrl;
			}
			const tidTitle = typeof tid.title === 'string' ? tid.title : title;
			host.bindBlobTitle(tidTitle, blobUrl);
			host.binaryByteSizes.set(tidTitle, cached.rawBytes.byteLength);
			host.savedBlobSha.set(b64thash, cached.sha256B64);
			tid._canonical_uri = blobUrl;
			delete tid._is_skinny;
			delete tid._blob_size;
			return tid;
		}
	}

	const hasRealCanonicalUri = Boolean(tid._canonical_uri && tid._canonical_uri !== SKINNY_IMAGE_PLACEHOLDER_URI);
	const needsSeparateBody = Boolean(obj.hasBlob || (isBinary && !tid.text && !hasRealCanonicalUri));
	if ((!sbiv || !sbct) && needsSeparateBody) {
		const fetched = await host._fetchMissingBodyFromServer(thash, b64thash);
		if (fetched) {
			sbiv = fetched.sbiv;
			sbct = fetched.sbct;
		}
	}

	if (needsSeparateBody && (!sbiv || !sbct)) {
		// Preserve skinny state by failing load so TW5 does not mark this title lazy-loaded
		// or render an unhydrated binary placeholder without a body.
		throw new FetchError(new Error(`Encrypted body unavailable for "${title}"`));
	}

	if (sbiv && sbct) {
		const decryptedBuf = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: toBufferSource(sbiv) },
			host.enckey(thash),
			toBufferSource(sbct),
		);
		if (isBinary) {
			const blobUrl = await host.registerBinaryBlob(
				typeof tid.title === 'string' ? tid.title : title,
				decryptedBuf,
				typeof tid.type === 'string' ? tid.type : undefined,
				b64thash,
			);
			tid._canonical_uri = blobUrl;
			const entry = host.blobRegistry.get(blobUrl);
			if (entry) host.savedBlobSha.set(b64thash, entry.sha256B64);
		} else {
			tid.text = await decodeData(decryptedBuf);
		}
	}
	delete tid._is_skinny;
	delete tid._blob_size;
	return tid;
}

export function loadTiddler(
	host: PwaStorageHost,
	title: string,
	cb: (err: unknown, tid?: Record<string, unknown> | null) => void,
): void {
	const $tw = getTw();
	loadTiddlerImpl(host, title).then((tid) => {
		cb(null, tid);
		const syncerExt = $tw.syncer as unknown as { titleSyncFilter?: string; filterFn?: unknown } | undefined;
		if (syncerExt && title === syncerExt.titleSyncFilter && tid && tid.text) {
			syncerExt.filterFn = host.wiki.compileFilter?.(String(tid.text));
		}
	}).catch((e) => {
		const syncerExt = $tw.syncer as unknown as { titlesHaveBeenLazyLoaded?: Record<string, boolean> } | undefined;
		if (syncerExt?.titlesHaveBeenLazyLoaded) {
			delete syncerExt.titlesHaveBeenLazyLoaded[title];
		}
		console.error(e);
		cb(e);
	});
}

export function getTrashRetentionDays(host: PwaStorageHost): number {
	const raw = host.wiki.getTiddlerText(
		'$:/config/TiddlyPWA/TrashRetentionDays',
		String(DEFAULT_TRASH_RETENTION_DAYS),
	).trim();
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) return DEFAULT_TRASH_RETENTION_DAYS;
	return Math.min(MAX_TRASH_RETENTION_DAYS, Math.max(0, Math.round(parsed)));
}

export async function getDeletedTiddlersIndexed(host: PwaStorageHost): Promise<Array<Record<string, unknown>>> {
	if (!host.db) return [];
	if (host.store && host.store.db === host.db) {
		return (await host.store.getDeletedTiddlers()) as unknown as Array<Record<string, unknown>>;
	}
	const store = host.db.transaction('tiddlers').objectStore('tiddlers');
	if (typeof store.index === 'function') {
		try {
			return (await adb(store.index('by_deleted').getAll(1))) as Array<Record<string, unknown>>;
		} catch (_e) {
			// Fallback for mock IDB stores without index()
		}
	}
	const all = (await adb(store.getAll())) as Array<Record<string, unknown>>;
	return all.filter((r) => r && r.deleted);
}

export async function updateTrashCount(
	host: PwaStorageHost,
	forceRecompute = false,
): Promise<{ count: number; bytes: number }> {
	if (!host.db) return { count: 0, bytes: 0 };
	let count = 0;
	let bytes = 0;
	if (!forceRecompute && host.store && host.store.db === host.db && host.store.countersHydrated) {
		count = host.store.trashCount;
		bytes = host.store.trashBytes;
	} else {
		const deleted = await getDeletedTiddlersIndexed(host);
		for (const rec of deleted) {
			if (rec && rec.deleted && rec.iv && rec.ct) {
				count += 1;
				const ctLen = (rec.ct as { byteLength?: number }).byteLength || 0;
				const sbctLen = (rec.sbct as { byteLength?: number } | undefined)?.byteLength || 0;
				bytes += ctLen + (rec.hasBlob ? (typeof rec.blobSize === 'number' ? rec.blobSize : 0) : sbctLen);
			}
		}
		if (host.store && host.store.db === host.db) {
			host.store.trashCount = count;
			host.store.trashBytes = bytes;
		}
	}
	const nextText = String(count);
	if (host.wiki.getTiddlerText('$:/status/TiddlyPWATrashCount', '') !== nextText) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrashCount', text: nextText });
	}
	return { count, bytes };
}

export async function stripExpiredLocalTrashPayloads(host: PwaStorageHost): Promise<number> {
	if (!host.db) return 0;
	const retentionDays = getTrashRetentionDays(host);
	const cutoffMs = retentionDays <= 0 ? Date.now() : Date.now() - retentionDays * TRASH_DAY_MS;
	const deleted = await getDeletedTiddlersIndexed(host);
	const expired = deleted.filter((rec) => {
		if (!rec || !rec.deleted || (!rec.ct && !rec.hasBlob && !rec.sbct)) return false;
		const mtimeMs = rec.mtime instanceof Date ? rec.mtime.getTime() : new Date(rec.mtime as string | number).getTime();
		return Number.isFinite(mtimeMs) && mtimeMs < cutoffMs;
	});
	if (expired.length === 0) return 0;
	const hasBlobsStore = Boolean(host.db.objectStoreNames?.contains?.('blobs'));
	await host.writeIdbInChunks(expired, (store, rec) => {
		store.put({
			...rec,
			iv: undefined,
			ct: undefined,
			sbiv: undefined,
			sbct: undefined,
			hasBlob: false,
			blobSize: 0,
		});
	});
	if (hasBlobsStore) {
		const tx = host.db.transaction('blobs', 'readwrite');
		const bStore = tx.objectStore('blobs');
		for (const rec of expired) bStore.delete(toBufferSource(rec.thash as ArrayBuffer | Uint8Array));
		await new Promise<void>((resolve, reject) => {
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
	}
	await updateTrashCount(host, true);
	return expired.length;
}

export async function listTrashItems(host: PwaStorageHost): Promise<Array<Record<string, unknown>>> {
	if (!host.db || !host.enckeys) return [];
	const $tw = getTw();
	const retentionDays = getTrashRetentionDays(host);
	const retentionMs = (retentionDays > 0 ? retentionDays : DEFAULT_TRASH_RETENTION_DAYS) * TRASH_DAY_MS;
	const deleted = await getDeletedTiddlersIndexed(host);
	const trashRecords = deleted.filter((rec) => rec && rec.deleted && rec.iv && rec.ct);
	if (trashRecords.length === 0) {
		if (host.wiki.getTiddlerText('$:/status/TiddlyPWATrashCount', '') !== '0') {
			host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrashCount', text: '0' });
		}
		return [];
	}
	const decryptMeta = async (rec: Record<string, unknown>) => {
		try {
			const thash = rec.thash as ArrayBuffer | Uint8Array;
			const tid = await parseEncryptedTiddler(host, {
				thash,
				iv: rec.iv as Uint8Array | ArrayBuffer,
				ct: rec.ct as ArrayBuffer | Uint8Array,
			});
			const b64thash = await b64enc(thash);
			const deletedAt = rec.mtime instanceof Date
				? rec.mtime.getTime()
				: new Date(rec.mtime as string | number).getTime();
			const tags = Array.isArray(tid.tags)
				? (tid.tags as unknown[]).filter((t): t is string => typeof t === 'string' && t.length > 0)
				: (typeof tid.tags === 'string' && tid.tags.trim() ? $tw.utils.parseStringArray(tid.tags) || [] : []);
			const type = typeof tid.type === 'string' && tid.type ? tid.type : 'text/vnd.tiddlywiki';
			const blobLen = rec.hasBlob
				? (typeof rec.blobSize === 'number' ? rec.blobSize : 0)
				: ((rec.sbct as { byteLength?: number } | undefined)?.byteLength || 0);
			const byteSize = ((rec.ct as { byteLength?: number }).byteLength || 0) + blobLen;
			const hasSeparate = Boolean(rec.hasBlob || (rec.sbiv && rec.sbct));
			const hasBody = hasSeparate || (typeof tid.text === 'string' && tid.text.length > 0);
			const bodyStripped = Boolean(host.isBinaryContentType(type) && !hasSeparate && !tid.text);
			return {
				thash: toBufferSource(thash),
				b64thash,
				title: typeof tid.title === 'string' && tid.title ? tid.title : '(Untitled)',
				tags,
				type,
				deletedAt: Number.isFinite(deletedAt) ? deletedAt : 0,
				expiresAt: Number.isFinite(deletedAt) ? deletedAt + retentionMs : 0,
				byteSize,
				hasBody,
				bodyStripped,
			};
		} catch (_e) {
			return null;
		}
	};
	const results = await processInChunks(trashRecords, decryptMeta, {
		chunkSize: 24,
		concurrency: 6,
		yieldToEventLoop: true,
	});
	const items = results.filter((x): x is NonNullable<typeof x> => x !== null);
	items.sort((a, b) => b.deletedAt - a.deletedAt);
	const nextCountText = String(items.length);
	if (host.wiki.getTiddlerText('$:/status/TiddlyPWATrashCount', '') !== nextCountText) {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWATrashCount', text: nextCountText });
	}
	return items;
}

export async function previewTrashItem(
	host: PwaStorageHost,
	b64thash: string,
): Promise<Record<string, unknown> | null> {
	if (!host.db || !host.enckeys || !b64thash) return null;
	const $tw = getTw();
	const thashBytes = b64dec(b64thash);
	if (!thashBytes) return null;
	const rec = (await adb(host.db.transaction('tiddlers').objectStore('tiddlers').get(thashBytes))) as
		| Record<string, unknown>
		| undefined;
	if (!rec || !rec.deleted || !rec.iv || !rec.ct) return null;
	const thash = rec.thash as ArrayBuffer | Uint8Array;
	const tid = await parseEncryptedTiddler(host, {
		thash,
		iv: rec.iv as Uint8Array | ArrayBuffer,
		ct: rec.ct as ArrayBuffer | Uint8Array,
	});
	const type = typeof tid.type === 'string' && tid.type ? tid.type : 'text/vnd.tiddlywiki';
	let text = typeof tid.text === 'string' ? tid.text : '';
	let bodyTruncated = false;
	const blobRec = rec.hasBlob ? await getBlobRecord(host, thash) : null;
	const sbiv = blobRec?.sbiv || (rec.sbiv as ArrayBuffer | Uint8Array | undefined);
	const sbct = blobRec?.sbct || (rec.sbct as ArrayBuffer | Uint8Array | undefined);
	if (sbiv && sbct) {
		const decryptedBuf = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: toBufferSource(sbiv) },
			host.enckey(thash),
			toBufferSource(sbct),
		);
		if (host.isBinaryContentType(type)) {
			text = await b64enc(decryptedBuf);
		} else {
			text = (await decodeData(decryptedBuf)) ?? '';
		}
	} else if (host.isBinaryContentType(type) && !text) {
		bodyTruncated = true;
	}
	const tags = Array.isArray(tid.tags)
		? (tid.tags as unknown[]).filter((t): t is string => typeof t === 'string' && t.length > 0)
		: (typeof tid.tags === 'string' && tid.tags.trim() ? $tw.utils.parseStringArray(tid.tags) || [] : []);
	return {
		b64thash,
		title: typeof tid.title === 'string' && tid.title ? tid.title : '(Untitled)',
		type,
		tags,
		text,
		fields: { ...tid, text },
		bodyTruncated,
	};
}

export async function restoreTrashItem(
	host: PwaStorageHost,
	b64thash: string,
	options: { asCopy?: boolean } = {},
): Promise<{ ok: boolean; restoredTitle?: string; conflict?: boolean; existingTitle?: string; error?: string }> {
	if (!host.db || !host.enckeys || !b64thash) {
		return { ok: false, error: 'Storage is not ready.' };
	}
	const $tw = getTw();
	const thashBytes = b64dec(b64thash);
	if (!thashBytes) return { ok: false, error: 'Invalid trash item identifier.' };
	const rec = (await adb(host.db.transaction('tiddlers').objectStore('tiddlers').get(thashBytes))) as
		| Record<string, unknown>
		| undefined;
	if (!rec || !rec.deleted || !rec.iv || !rec.ct) {
		return { ok: false, error: 'Trash item not found or payload already purged.' };
	}
	const thash = rec.thash as ArrayBuffer | Uint8Array;
	const tid = await parseEncryptedTiddler(host, {
		thash,
		iv: rec.iv as Uint8Array | ArrayBuffer,
		ct: rec.ct as ArrayBuffer | Uint8Array,
	});
	const blobRec = rec.hasBlob ? await getBlobRecord(host, thash) : null;
	const sbiv = blobRec?.sbiv || (rec.sbiv as ArrayBuffer | Uint8Array | undefined);
	const sbct = blobRec?.sbct || (rec.sbct as ArrayBuffer | Uint8Array | undefined);
	const tidType = typeof tid.type === 'string' && tid.type ? tid.type : 'text/vnd.tiddlywiki';
	const hasSeparateBody = Boolean(sbiv && sbct);
	const hasInlineText = typeof tid.text === 'string' && tid.text.length > 0;
	if (host.isBinaryContentType(tidType) && !hasSeparateBody && !hasInlineText) {
		return { ok: false, error: 'EBODYSTRIPPED' };
	}
	const origTitle = typeof tid.title === 'string' && tid.title ? tid.title : 'Restored Tiddler';
	if (host.wiki.tiddlerExists(origTitle) && !options.asCopy) {
		return { ok: false, conflict: true, existingTitle: origTitle };
	}
	let targetTitle = origTitle;
	if (options.asCopy) {
		let candidate = `${origTitle} (Restored)`;
		let suffix = 2;
		while (host.wiki.tiddlerExists(candidate)) {
			candidate = `${origTitle} (Restored ${suffix++})`;
		}
		targetTitle = candidate;
	}
	const restoredFields: Record<string, unknown> = { ...tid, title: targetTitle };
	delete restoredFields._is_skinny;
	delete restoredFields._blob_size;
	if (sbiv && sbct) {
		const decryptedBuf = await crypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: toBufferSource(sbiv) },
			host.enckey(thash),
			toBufferSource(sbct),
		);
		if (host.isBinaryContentType(restoredFields.type)) {
			const targetThash = await host.titlehash(targetTitle);
			const targetB64 = await b64enc(targetThash);
			const blobUrl = await host.registerBinaryBlob(
				targetTitle,
				decryptedBuf,
				typeof restoredFields.type === 'string' ? restoredFields.type : undefined,
				targetB64,
			);
			restoredFields._canonical_uri = blobUrl;
			delete restoredFields.text;
		} else {
			restoredFields.text = await decodeData(decryptedBuf);
		}
	}
	const newTiddler = new $tw.Tiddler(restoredFields);
	host.wiki.addTiddler(newTiddler);
	await host._saveTiddler(newTiddler);
	await updateTrashCount(host);
	host.broadcastTabEvent({ type: 'tiddlers-updated', titles: [targetTitle], deletedTitles: [] });
	host.backgroundSync();
	return { ok: true, restoredTitle: targetTitle };
}

export async function purgeTrashItems(
	host: PwaStorageHost,
	b64thashes?: string[],
): Promise<{ purgedCount: number; freedBytes: number }> {
	if (!host.db) return { purgedCount: 0, freedBytes: 0 };
	const targetSet = Array.isArray(b64thashes) ? new Set(b64thashes) : null;
	const deleted = await getDeletedTiddlersIndexed(host);
	const toPurge: Array<Record<string, unknown>> = [];
	let freedBytes = 0;
	for (const rec of deleted) {
		if (!rec || !rec.deleted || (!rec.ct && !rec.iv && !rec.hasBlob && !rec.sbct && !rec.sbiv)) continue;
		if (targetSet) {
			const b64 = await b64enc(rec.thash as ArrayBuffer | Uint8Array);
			if (!targetSet.has(b64)) continue;
		}
		const ctLen = (rec.ct as { byteLength?: number } | undefined)?.byteLength || 0;
		const sbctLen = (rec.sbct as { byteLength?: number } | undefined)?.byteLength || 0;
		freedBytes += ctLen + (rec.hasBlob ? (typeof rec.blobSize === 'number' ? rec.blobSize : 0) : sbctLen);
		toPurge.push(rec);
	}
	if (toPurge.length === 0) {
		await updateTrashCount(host);
		return { purgedCount: 0, freedBytes: 0 };
	}
	const nowMs = Date.now();
	const hasBlobsStore = Boolean(host.db.objectStoreNames?.contains?.('blobs'));
	await host.writeIdbInChunks(toPurge, (store, rec) => {
		let minTime = nowMs;
		const prevMtime = rec.mtime instanceof Date
			? rec.mtime.getTime()
			: new Date(rec.mtime as string | number).getTime();
		if (Number.isFinite(prevMtime) && prevMtime >= minTime) {
			minTime = prevMtime + 1;
		}
		store.put({
			thash: rec.thash,
			iv: undefined,
			ct: undefined,
			hasBlob: false,
			blobSize: 0,
			mtime: new Date(minTime),
			deleted: 1,
			dirty: 1,
			syncedSeq: typeof rec.syncedSeq === 'number' ? rec.syncedSeq : 0,
			baseMtime: rec.baseMtime !== undefined ? rec.baseMtime : rec.mtime,
		});
	});
	if (hasBlobsStore) {
		const tx = host.db.transaction('blobs', 'readwrite');
		const bStore = tx.objectStore('blobs');
		for (const rec of toPurge) bStore.delete(toBufferSource(rec.thash as ArrayBuffer | Uint8Array));
		await new Promise<void>((resolve, reject) => {
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
	}
	if (host.store && host.store.countersHydrated) {
		for (const rec of toPurge) {
			if (rec.dirty !== 1) host.store.dirtyCount++;
			if (rec.dirty === 1 && rec.oversizedError === true) {
				host.store.oversizedCount = Math.max(0, host.store.oversizedCount - 1);
			}
		}
	}
	await updateTrashCount(host, true);
	host.reflectStorageInfo();
	await host.refreshUnsyncedCount();
	host.backgroundSync();
	return { purgedCount: toPurge.length, freedBytes };
}

export async function deleteTiddlerImpl(host: PwaStorageHost, title: string): Promise<void> {
	if (!host.db) return;
	const thash = await host.titlehash(title);
	const b64thash = await b64enc(thash);
	host.registerTitleHash(title, thash, b64thash);
	host.savedBlobSha.delete(b64thash);
	host.blobCache.delete(b64thash);
	host.binaryByteSizes.delete(title);
	host.releaseBlobForTitle(title);
	const retentionDays = getTrashRetentionDays(host);
	const allowSoftTrash = retentionDays > 0 && !isEphemeralTitleForTrash(title);
	const hasBlobsStore = Boolean(host.db.objectStoreNames?.contains?.('blobs'));
	const txStores = hasBlobsStore ? ['tiddlers', 'blobs'] : ['tiddlers'];
	let prevRec: Record<string, unknown> | null = null;
	let nextRec: Record<string, unknown> | null = null;
	await new Promise<void>((resolve, reject) => {
		const txn = host.db!.transaction(txStores, 'readwrite');
		const store = txn.objectStore('tiddlers');
		const blobStore = hasBlobsStore ? txn.objectStore('blobs') : null;
		const getReq = store.get(thash);
		const blobGetReq = blobStore ? blobStore.get(thash) : null;
		let existing: Record<string, unknown> | undefined;
		let existingBlob: { sbiv?: ArrayBuffer | Uint8Array; sbct?: ArrayBuffer | Uint8Array } | undefined;
		let gotTid = false;
		let gotBlob = !blobGetReq;
		const finishDelete = () => {
			if (!gotTid || !gotBlob) return;
			prevRec = existing || null;
			const baseMtime = existing ? (existing.baseMtime !== undefined ? existing.baseMtime : existing.mtime) : null;
			const baseEnc = host.captureBaseEnc(existing, existingBlob || null);
			const syncedSeq = typeof existing?.syncedSeq === 'number' ? existing.syncedSeq : 0;
			let minTime = Date.now();
			if (baseMtime instanceof Date && baseMtime.getTime() >= minTime) {
				minTime = baseMtime.getTime() + 1;
			}
			if (existing?.mtime instanceof Date && existing.mtime.getTime() >= minTime) {
				minTime = existing.mtime.getTime() + 1;
			}
			const retainSoft = allowSoftTrash && Boolean(existing && existing.iv && existing.ct);
			const existingSbiv = existingBlob?.sbiv || (existing?.sbiv as ArrayBuffer | Uint8Array | undefined);
			const existingSbct = existingBlob?.sbct || (existing?.sbct as ArrayBuffer | Uint8Array | undefined);
			const retainBody = retainSoft &&
				Boolean(existingSbiv && existingSbct) &&
				existingSbct!.byteLength <= TRASH_BINARY_MAX_BYTES;
			nextRec = {
				thash,
				iv: retainSoft ? existing?.iv : undefined,
				ct: retainSoft ? existing?.ct : undefined,
				...(retainBody && existingSbct
					? { hasBlob: true, blobSize: existingSbct.byteLength }
					: { hasBlob: false, blobSize: 0 }),
				mtime: new Date(minTime),
				deleted: 1,
				dirty: 1,
				syncedSeq,
				baseMtime,
				...(baseEnc ? { baseEnc } : {}),
				...(!hasBlobsStore && retainBody ? { sbiv: existingSbiv, sbct: existingSbct } : {}),
			};
			store.put(nextRec);
			if (blobStore && !retainBody) {
				blobStore.delete(thash);
			}
		};
		getReq.onsuccess = () => {
			existing = getReq.result as Record<string, unknown> | undefined;
			gotTid = true;
			finishDelete();
		};
		if (blobGetReq) {
			blobGetReq.onsuccess = () => {
				existingBlob = blobGetReq.result as
					| { sbiv?: ArrayBuffer | Uint8Array<ArrayBuffer>; sbct?: ArrayBuffer | Uint8Array<ArrayBuffer> }
					| undefined;
				gotBlob = true;
				finishDelete();
			};
		}
		txn.oncomplete = () => resolve();
		txn.onerror = () => reject(txn.error);
	});
	if (host.store && host.store.countersHydrated && nextRec) {
		const prevR = prevRec as Record<string, unknown> | null;
		const nextR = nextRec as Record<string, unknown>;
		const prevDirty = prevR?.dirty === 1 ? 1 : 0;
		host.store.dirtyCount = Math.max(0, host.store.dirtyCount + (1 - prevDirty));
		if (prevR?.dirty === 1 && prevR?.oversizedError === true) {
			host.store.oversizedCount = Math.max(0, host.store.oversizedCount - 1);
		}
		const wasTrash = Boolean(prevR && prevR.deleted === 1 && prevR.iv && prevR.ct);
		const nowTrash = Boolean(nextR.deleted === 1 && nextR.iv && nextR.ct);
		const prevB = wasTrash
			? (((prevR!.ct as { byteLength?: number }).byteLength || 0) +
				(prevR!.hasBlob ? (typeof prevR!.blobSize === 'number' ? prevR!.blobSize : 0) : 0))
			: 0;
		const nextB = nowTrash
			? (((nextR.ct as { byteLength?: number }).byteLength || 0) +
				(nextR.hasBlob ? (typeof nextR.blobSize === 'number' ? nextR.blobSize : 0) : 0))
			: 0;
		host.store.trashCount = Math.max(0, host.store.trashCount + ((nowTrash ? 1 : 0) - (wasTrash ? 1 : 0)));
		host.store.trashBytes = Math.max(0, host.store.trashBytes + (nextB - prevB));
	}
	await updateTrashCount(host);
	host.reflectStorageInfo();
	if (typeof host.scheduleRefreshUnsyncedCount === 'function') {
		host.scheduleRefreshUnsyncedCount();
	} else {
		await host.refreshUnsyncedCount();
	}
}

export function deleteTiddler(
	host: PwaStorageHost,
	title: string,
	cb: (err: unknown) => void,
): void {
	const $tw = getTw();
	if (typeof title === 'string' && title.startsWith("Draft of '")) {
		return cb(null);
	}
	const isBundledDefault = Boolean(
		DEFAULT_BUNDLED_PLUGIN_TITLES.has(title) || host.initialBundledPluginTitles?.has(title),
	);
	const deletePromise = host._deleteTiddler(title).then(async () => {
		if (host.mackey) {
			const thash = await host.titlehash(title);
			await host.removeBootPluginRecordByThash(thash);
		}
		if (isBundledDefault && !PROTECTED_APP_PLUGIN_TITLES.has(title)) {
			const nextRemoved = Array.from(new Set([...host.getRemovedBundledPluginTitles(), title]));
			host.wiki.addTiddler({ title: '$:/config/TiddlyPWA/RemovedBundledPlugins', text: nextRemoved.join('\n') });
			await host.syncRemovedBaseToPluginsDb(nextRemoved);
			if (host.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange', '') !== 'yes') {
				host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
			}
			if (host.wiki.getTiddlerText('$:/status/TiddlyPWALocalPluginReloadPending', '') !== 'yes') {
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
			}
			host.logger.alert(
				`Removed bundled default <code>${
					$tw.utils.htmlEncode(title)
				}</code>. Reload to apply (you can restore it anytime from TiddlyPWA Settings > Plugins).`,
			);
			if (typeof host.schedulePluginSnapshot === 'function') {
				host.schedulePluginSnapshot(`Removed ${title}`, title);
			} else {
				await host.capturePluginSnapshot(`Removed ${title}`);
				host.broadcastTabEvent({ type: 'plugins-updated', titles: [title] });
				await host.reflectPluginStatus();
			}
		} else if (
			typeof title === 'string' &&
			(title.startsWith('$:/plugins/') ||
				title.startsWith('$:/config/Plugins/Disabled/') ||
				title.startsWith('$:/config/WikiParserRules/'))
		) {
			if (host.wiki.getTiddlerText('$:/status/RequireReloadDueToPluginChange', '') !== 'yes') {
				host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
			}
			if (host.wiki.getTiddlerText('$:/status/TiddlyPWALocalPluginReloadPending', '') !== 'yes') {
				host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
			}
			if (typeof host.schedulePluginSnapshot === 'function') {
				host.schedulePluginSnapshot(`Deleted ${title}`, title);
			} else {
				await host.capturePluginSnapshot(`Deleted ${title}`);
				host.broadcastTabEvent({ type: 'plugins-updated', titles: [title] });
				await host.reflectPluginStatus();
			}
		}
	});
	host.trackIdbWrite(deletePromise);
	deletePromise.then(() => {
		cb(null);
		if (typeof host.queueTabBroadcast === 'function') {
			host.queueTabBroadcast(title, true);
		} else {
			host.broadcastTabEvent({ type: 'tiddlers-updated', titles: [], deletedTitles: [title] });
		}
		host.backgroundSync();
	}).catch((e) => {
		console.error(e);
		cb(e);
	});
}
