/**
 * Binary Blob Manager, LRU Cache Orchestration, Lazy Hydration, Export Hydration,
 * and Storage Telemetry (`src/client/blobs/blob-manager.ts`).
 */

import {
	DEFAULT_LAZY_BLOB_THRESHOLD,
	estimateTiddlerByteSize,
	isBinaryMimeType,
	isLazyBlobCandidate,
	processInChunks,
} from '../shared/blob_cache.ts';
import { b64dec, b64enc, b64encSync, decodeDataToBytes } from '../shared/encoding.ts';
import {
	FetchError,
	formatBytes,
	getTw,
	isDraftTiddler,
	isSkinnyFields,
	KNOWN_ERRORS,
	type PwaStorageHost,
	utfenc,
} from '../shared/runtime.ts';
import { wrapSaverHandlerForDownloadHydration } from '../tw5/tw5-bridge.ts';

export const SKINNY_IMAGE_PLACEHOLDER_URI =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export function isBinaryContentType(type: unknown): boolean {
	const $tw = getTw();
	return Boolean(typeof type === 'string' && $tw.config?.contentTypeInfo?.[type]?.encoding === 'base64');
}

export function isLazyBlobEnabled(host: PwaStorageHost): boolean {
	const raw = host.wiki.getTiddlerText('$:/config/TiddlyPWA/LazyBlobEnabled', 'yes');
	const val = typeof raw === 'string' ? raw.trim().toLowerCase() : 'yes';
	return val !== 'no' && val !== 'false' && val !== '0';
}

export function getLazyBlobThresholdBytes(host: PwaStorageHost): number {
	const raw = host.wiki.getTiddlerText('$:/config/TiddlyPWA/LazyBlobThresholdKB', '64');
	const kb = typeof raw === 'string' ? Number(raw.trim()) : NaN;
	if (Number.isFinite(kb) && kb >= 0) {
		return Math.round(kb * 1024);
	}
	return DEFAULT_LAZY_BLOB_THRESHOLD;
}

export function estimateRecordBodyBytes(
	tid: Record<string, unknown>,
	record?: { sbct?: { byteLength?: number } | null; blobSize?: number } | null,
): number {
	if (tid && typeof tid._blob_size === 'number' && Number.isFinite(tid._blob_size) && tid._blob_size >= 0) {
		return tid._blob_size;
	}
	if (tid && typeof tid._blob_size === 'string' && tid._blob_size.trim() !== '') {
		const parsed = Number(tid._blob_size);
		if (Number.isFinite(parsed) && parsed >= 0) return parsed;
	}
	if (record && typeof record.blobSize === 'number' && Number.isFinite(record.blobSize) && record.blobSize > 0) {
		return Math.max(0, record.blobSize - 21);
	}
	if (record && record.sbct && typeof record.sbct.byteLength === 'number') {
		return Math.max(0, record.sbct.byteLength - 21);
	}
	return estimateTiddlerByteSize(tid);
}

export function shouldLazyLoadRecord(
	host: PwaStorageHost,
	tid: Record<string, unknown>,
	record?: { hasBlob?: boolean; sbiv?: unknown; sbct?: { byteLength?: number } | null; blobSize?: number } | null,
): boolean {
	if (!tid || !record) return false;
	const hasSeparateBlob = Boolean(record.hasBlob || (record.sbiv && record.sbct));
	if (!hasSeparateBlob) return false;
	if (!isLazyBlobEnabled(host)) return false;
	const estBytes = estimateRecordBodyBytes(tid, record);
	return isLazyBlobCandidate(
		{ ...tid, _blob_size: estBytes },
		getLazyBlobThresholdBytes(host),
	);
}

export async function writeIdbInChunks<T>(
	host: PwaStorageHost,
	items: readonly T[],
	writeItemFn: (store: IDBObjectStore, item: T) => void,
	chunkSize = 50,
): Promise<number> {
	if (!host.db || !Array.isArray(items) || items.length === 0) return 0;
	const size = Math.max(1, Math.floor(chunkSize));
	let txCount = 0;
	for (let i = 0; i < items.length; i += size) {
		const slice = items.slice(i, i + size);
		const txn = host.db.transaction('tiddlers', 'readwrite');
		const store = txn.objectStore('tiddlers');
		for (const item of slice) {
			writeItemFn(store, item);
		}
		await new Promise<void>((resolve, reject) => {
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
		txCount += 1;
		if (i + size < items.length) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	}
	return txCount;
}

export async function getStorageStats(host: PwaStorageHost): Promise<Record<string, unknown>> {
	let usage: number | null = null;
	let quota: number | null = null;
	let percent: number | null = null;
	let persisted: 'yes' | 'no' | 'unavail' = 'unavail';
	try {
		if (navigator.storage?.persisted) {
			persisted = (await navigator.storage.persisted()) ? 'yes' : 'no';
		}
	} catch (_e) {
		persisted = 'unavail';
	}
	try {
		if (navigator.storage?.estimate) {
			const est = await navigator.storage.estimate();
			if (typeof est?.usage === 'number' && Number.isFinite(est.usage)) usage = est.usage;
			if (typeof est?.quota === 'number' && Number.isFinite(est.quota)) quota = est.quota;
			if (usage !== null && quota !== null && quota > 0) {
				percent = Math.round((usage / quota) * 10000) / 100;
			}
		}
	} catch (_e) {
		usage = null;
		quota = null;
		percent = null;
	}
	const overWarningThreshold = percent !== null && percent > 80;

	const categories = {
		text: { count: 0, bytes: 0 },
		binary: { count: 0, bytes: 0, lazyCount: 0, hydratedCount: 0 },
		trash: { count: 0, bytes: 0 },
	};
	try {
		const trashStats = await host.updateTrashCount();
		categories.trash.count = trashStats.count;
		categories.trash.bytes = trashStats.bytes;
	} catch (_e) {
		// Ignore trash stats error if DB not ready
	}
	const allEntries: Array<{ title: string; type: string; bytes: number; isBinary: boolean; isSkinny: boolean }> = [];
	for (const title of host.wiki.allTitles()) {
		if (
			title.startsWith('$:/temp/') ||
			title.startsWith('$:/state/') ||
			title.startsWith('$:/status/')
		) {
			continue;
		}
		const tid = host.wiki.getTiddler(title);
		if (!tid || !tid.fields || tid.fields['plugin-type']) continue;
		const type = typeof tid.fields.type === 'string' && tid.fields.type ? tid.fields.type : 'text/vnd.tiddlywiki';
		const isBinary = isBinaryContentType(type) || isBinaryMimeType(type);
		const isSkinny = isSkinnyFields(tid.fields) || tid.fields._canonical_uri === SKINNY_IMAGE_PLACEHOLDER_URI;
		let bytes = 0;
		if (isBinary) {
			const uri = tid.fields._canonical_uri;
			if (typeof uri === 'string' && host.blobRegistry.has(uri)) {
				bytes = host.blobRegistry.get(uri)!.rawBytes.byteLength;
			} else if (host.binaryByteSizes.has(title)) {
				bytes = host.binaryByteSizes.get(title)!;
			} else {
				bytes = estimateTiddlerByteSize(tid.fields);
			}
			categories.binary.count += 1;
			categories.binary.bytes += bytes;
			if (isSkinny) {
				categories.binary.lazyCount += 1;
			} else {
				categories.binary.hydratedCount += 1;
			}
		} else {
			bytes = typeof tid.fields.text === 'string' ? utfenc.encode(tid.fields.text).byteLength : 0;
			categories.text.count += 1;
			categories.text.bytes += bytes;
		}
		allEntries.push({ title, type, bytes, isBinary, isSkinny });
	}
	allEntries.sort((a, b) => b.bytes - a.bytes);
	const largestTiddlers = allEntries.slice(0, 10);

	return {
		quota: { usage, quota, percent, persisted, overWarningThreshold },
		categories,
		blobCache: host.blobCache.getStats(),
		largestTiddlers,
		lazyConfig: {
			enabled: isLazyBlobEnabled(host),
			thresholdBytes: getLazyBlobThresholdBytes(host),
		},
	};
}

export async function reflectStorageInfoNow(host: PwaStorageHost): Promise<void> {
	if (navigator.storage?.persisted) {
		host.wiki.addTiddler({
			title: '$:/status/TiddlyPWAStoragePersisted',
			text: (await navigator.storage.persisted()) ? 'yes' : 'no',
		});
	} else {
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAStoragePersisted', text: 'unavail' });
	}
	if (navigator.storage?.estimate) {
		const est = await navigator.storage.estimate();
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAStorageUsage', text: formatBytes(est.usage) });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWAStorageQuota', text: formatBytes(est.quota) });
	}
	host.wiki.addTiddler({ title: '$:/status/TiddlyPWAStorageStatsUpdated', text: String(Date.now()) });
}

export function reflectStorageInfo(host: PwaStorageHost, immediate = false): void {
	if (host.storageInfoTimer) {
		clearTimeout(host.storageInfoTimer);
		host.storageInfoTimer = null;
	}
	if (immediate) {
		reflectStorageInfoNow(host).catch(() => {});
		return;
	}
	host.storageInfoTimer = setTimeout(() => {
		host.storageInfoTimer = null;
		reflectStorageInfoNow(host).catch(() => {});
	}, 2000);
}

export function purgeBlobCache(host: PwaStorageHost): { clearedEntries: number; freedBytes: number } {
	const $tw = getTw();
	const protectedTitles = new Set<string>();
	for (const title of host.wiki.allTitles()) {
		const tid = host.wiki.getTiddler(title);
		if (isDraftTiddler(tid)) {
			protectedTitles.add(title);
			const draftOf = tid?.fields?.['draft.of'];
			if (typeof draftOf === 'string' && draftOf) {
				protectedTitles.add(draftOf);
			}
		}
	}

	const cacheCleared = host.blobCache.clear();
	const thresholdBytes = getLazyBlobThresholdBytes(host);
	let revertedEntries = 0;
	let revertedBytes = 0;

	for (const title of host.wiki.allTitles()) {
		if (protectedTitles.has(title)) continue;
		const tid = host.wiki.getTiddler(title);
		if (!tid || !tid.fields || isSkinnyFields(tid.fields)) continue;
		const uri = tid.fields._canonical_uri;
		const hasBlobUrl = typeof uri === 'string' && uri.startsWith('blob:');
		const isBackedByStorage = hasBlobUrl || host.titleToHashBuf.has(title) || host.titleToHashB64.has(title);
		if (!isBackedByStorage) continue;

		const regEntry = hasBlobUrl ? host.blobRegistry.get(uri) : null;
		const byteSize = regEntry
			? regEntry.rawBytes.byteLength
			: (host.binaryByteSizes.get(title) ?? estimateTiddlerByteSize(tid.fields));
		if (!isLazyBlobCandidate({ ...tid.fields, _blob_size: byteSize }, thresholdBytes)) {
			continue;
		}

		const skinnyFields: Record<string, unknown> = { ...tid.fields };
		delete skinnyFields.text;
		delete skinnyFields._canonical_uri;
		skinnyFields._is_skinny = '';
		skinnyFields._blob_size = String(byteSize);
		if (typeof skinnyFields.type === 'string' && skinnyFields.type.toLowerCase().startsWith('image/')) {
			skinnyFields._canonical_uri = SKINNY_IMAGE_PLACEHOLDER_URI;
		}
		host.binaryByteSizes.set(title, byteSize);
		releaseBlobForTitle(host, title);
		if ($tw.syncer?.titlesHaveBeenLazyLoaded) {
			delete $tw.syncer.titlesHaveBeenLazyLoaded[title];
		}
		if ($tw.syncer?.storeTiddler) {
			$tw.syncer.storeTiddler(skinnyFields);
		} else {
			host.wiki.addTiddler(new $tw.Tiddler(skinnyFields));
		}
		revertedEntries += 1;
		revertedBytes += byteSize;
	}

	for (const blobUrl of [...host.blobRegistry.keys()]) {
		revokeBlobUrlIfUnreferenced(host, blobUrl);
	}

	return {
		clearedEntries: Math.max(cacheCleared.clearedEntries, revertedEntries),
		freedBytes: Math.max(cacheCleared.freedBytes, revertedBytes),
	};
}

export async function hydrateAllSkinnyBlobs(
	host: PwaStorageHost,
	titles?: string[],
): Promise<{ hydratedTitles: string[]; count: number }> {
	const $tw = getTw();
	const candidateTitles = Array.isArray(titles) ? titles : host.wiki.allTitles();
	const skinnyTitles: string[] = [];
	for (const title of candidateTitles) {
		const tid = host.wiki.getTiddler(title);
		if (tid && (isSkinnyFields(tid.fields) || tid.fields._canonical_uri === SKINNY_IMAGE_PLACEHOLDER_URI)) {
			skinnyTitles.push(title);
		}
	}
	if (skinnyTitles.length === 0) {
		return { hydratedTitles: [], count: 0 };
	}
	const hydratedTitles: string[] = [];
	await processInChunks(
		skinnyTitles,
		async (title) => {
			const hydrated = await host._loadTiddler(title);
			if (hydrated) {
				delete hydrated._is_skinny;
				delete hydrated._blob_size;
				if ($tw.syncer?.storeTiddler) {
					$tw.syncer.storeTiddler(hydrated);
				} else {
					host.wiki.addTiddler(new $tw.Tiddler(hydrated));
				}
				hydratedTitles.push(title);
			}
		},
		{ chunkSize: 16, concurrency: 4, yieldToEventLoop: true },
	);
	return { hydratedTitles, count: hydratedTitles.length };
}

export function revokeBlobUrlIfUnreferenced(host: PwaStorageHost, blobUrl: string): void {
	if (!blobUrl || !blobUrl.startsWith('blob:')) return;
	for (const activeUrl of host.titleBlobUrls.values()) {
		if (activeUrl === blobUrl) return;
	}
	host.blobRegistry.delete(blobUrl);
	try {
		URL.revokeObjectURL(blobUrl);
	} catch (_e) {
		// Ignore revoke failures in restricted environments
	}
}

export function bindBlobTitle(host: PwaStorageHost, title: string, blobUrl: string): void {
	if (!title || !blobUrl || !blobUrl.startsWith('blob:')) return;
	const prevUrl = host.titleBlobUrls.get(title);
	host.titleBlobUrls.set(title, blobUrl);
	if (prevUrl && prevUrl !== blobUrl) {
		revokeBlobUrlIfUnreferenced(host, prevUrl);
	}
}

export function releaseBlobForTitle(host: PwaStorageHost, title: string): void {
	if (!title) return;
	const prevUrl = host.titleBlobUrls.get(title);
	if (prevUrl) {
		host.titleBlobUrls.delete(title);
		revokeBlobUrlIfUnreferenced(host, prevUrl);
	}
}

export function revokeTempBlob(host: PwaStorageHost, tid: Record<string, unknown> | null | undefined): void {
	if (!tid) return;
	const fields = tid.fields as Record<string, unknown> | undefined;
	const uri = tid._canonical_uri || fields?._canonical_uri;
	if (typeof uri === 'string' && uri.startsWith('blob:')) {
		revokeBlobUrlIfUnreferenced(host, uri);
	}
}

export async function registerBinaryBlob(
	host: PwaStorageHost,
	title: string | null,
	decryptedBuf: ArrayBuffer | Uint8Array,
	mimeType?: string,
	cacheKey: string | null = null,
): Promise<string> {
	const rawBytes = await decodeDataToBytes(decryptedBuf);
	const sha256B64 = await b64enc(await crypto.subtle.digest('SHA-256', rawBytes));
	const effectiveMime = mimeType || 'application/octet-stream';
	if (title) {
		host.binaryByteSizes.set(title, rawBytes.byteLength);
		const prevUrl = host.titleBlobUrls.get(title);
		const prevEntry = prevUrl ? host.blobRegistry.get(prevUrl) : null;
		if (prevUrl && prevEntry && prevEntry.sha256B64 === sha256B64 && prevEntry.mimeType === effectiveMime) {
			const keyForCache = cacheKey || host.titleToHashB64.get(title);
			if (keyForCache) {
				host.blobCache.set(
					keyForCache,
					{ blobUrl: prevUrl, rawBytes: prevEntry.rawBytes, mimeType: effectiveMime, sha256B64, title },
					prevEntry.rawBytes.byteLength,
				);
			}
			return prevUrl;
		}
	}
	const blobUrl = URL.createObjectURL(new Blob([rawBytes], { type: effectiveMime }));
	host.blobRegistry.set(blobUrl, { rawBytes, mimeType: effectiveMime, sha256B64 });
	if (title) {
		bindBlobTitle(host, title, blobUrl);
	}
	const keyForCache = cacheKey || (title ? host.titleToHashB64.get(title) : null);
	if (keyForCache) {
		host.blobCache.set(
			keyForCache,
			{ blobUrl, rawBytes, mimeType: effectiveMime, sha256B64, title: title || '' },
			rawBytes.byteLength,
		);
	}
	return blobUrl;
}

export function hydrateWikiBlobsTemporarily<T>(host: PwaStorageHost, fn: () => T): T {
	const $tw = getTw();
	const origGetTiddler = host.wiki.getTiddler;
	const hydrated = new Map<string, ReturnType<typeof origGetTiddler>>();
	for (const title of host.wiki.allTitles()) {
		const tid = origGetTiddler.call(host.wiki, title);
		const uri = tid?.fields?._canonical_uri;
		if (typeof uri === 'string' && uri.startsWith('blob:') && host.blobRegistry.has(uri)) {
			const entry = host.blobRegistry.get(uri)!;
			const nextFields: Record<string, unknown> = { ...tid!.fields, text: b64encSync(entry.rawBytes) };
			delete nextFields._canonical_uri;
			delete nextFields._is_skinny;
			delete nextFields._blob_size;
			hydrated.set(title, new $tw.Tiddler(nextFields));
		}
	}
	host.wiki.getTiddler = function (title: string) {
		return hydrated.get(title) || origGetTiddler.call(this, title);
	};
	try {
		return fn();
	} finally {
		host.wiki.getTiddler = origGetTiddler;
	}
}

export async function exportSingleFile(
	host: PwaStorageHost,
	wakeLockReasons: { EXPORT: string } | null,
	variables: Record<string, unknown> = {},
): Promise<void> {
	const $tw = getTw();
	if (!$tw.saverHandler?.saveWiki) return;
	const runExport = async () => {
		await hydrateAllSkinnyBlobs(host);
		hydrateWikiBlobsTemporarily(host, () => {
			$tw.saverHandler!.saveWiki!({
				wiki: host.wiki,
				method: 'download',
				downloadType: 'text/plain',
				variables,
			});
		});
	};
	if (host.wakeLock?.withWakeLock && wakeLockReasons) {
		await host.wakeLock.withWakeLock(wakeLockReasons.EXPORT, runExport);
	} else {
		await runExport();
	}
}

export function ensureSaverHydrationWrapper(host: PwaStorageHost): void {
	if (host.wrappedSaverHandler) return;
	const $tw = getTw();
	if (
		wrapSaverHandlerForDownloadHydration($tw, host.wiki, {
			isSkinny: isSkinnyFields,
			hydrateAllSkinnyBlobs: () => hydrateAllSkinnyBlobs(host),
			hydrateWikiBlobsTemporarily: (fn) => hydrateWikiBlobsTemporarily(host, fn),
		})
	) {
		host.wrappedSaverHandler = true;
	}
}

/**
 * Targeted single-tiddler blob fetch via Sync v2 `op: "get_tiddlers"` when a binary
 * body is absent from local IndexedDB `blobs`.
 */
export async function fetchMissingBodyFromServer(
	host: PwaStorageHost,
	thash: ArrayBuffer,
	b64thash: string,
): Promise<{ sbiv: ArrayBuffer; sbct: ArrayBuffer } | null> {
	if (!host.db || !host.salt || typeof fetch !== 'function') return null;
	if (typeof navigator !== 'undefined' && navigator.onLine === false) {
		throw new FetchError(new Error('Offline: unable to fetch missing attachment body'));
	}
	const server = await host.getPrimarySyncServer();
	if (!server?.url || !server?.token) return null;
	try {
		await host.ensureDeviceRegistered(server);
		const authcode = await b64enc(await host.titlehash(server.token));
		const bodyStr = JSON.stringify({
			tiddlypwa: 1,
			op: 'get_tiddlers',
			token: server.token,
			authcode,
			thashes: [b64thash],
		});
		const doGet = async (retriedTimeSync = false, retriedReplay = false): Promise<Response> => {
			const signedHeaders = await host.buildSignedDeviceHeaders({
				method: 'POST',
				url: server.url,
				op: 'get_tiddlers',
				bodyStr,
			});
			const resp = await fetch(server.url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(host.browserToken ? { 'X-Client-Id': host.browserToken } : {}),
					...signedHeaders,
				},
				body: bodyStr,
			});
			const serverTimeRaw = resp.headers?.get?.('x-server-time');
			if (serverTimeRaw) {
				const serverMs = Number(serverTimeRaw);
				if (Number.isFinite(serverMs) && serverMs > 1_000_000_000_000) {
					host._serverClockOffsetMs = serverMs - Date.now();
				}
			}
			if (resp.status === 401) {
				const errJson = await resp
					.clone()
					.json()
					.then((d: Record<string, unknown>) => d)
					.catch(() => ({} as Record<string, unknown>));
				if (errJson?.error === 'ETIMESYNC' && !retriedTimeSync) {
					return await doGet(true, retriedReplay);
				}
				if (errJson?.error === 'EREPLAY' && !retriedReplay) {
					return await doGet(retriedTimeSync, true);
				}
			}
			return resp;
		};
		const resp = await doGet(false, false);
		if (!resp.ok) {
			if (resp.status === 426) {
				host.handleUpgradeRequired?.();
				throw new Error(KNOWN_ERRORS.EUPGRADEREQUIRED);
			}
			if (resp.status === 403) {
				const errJson = await resp
					.clone()
					.json()
					.then((d: Record<string, unknown>) => d)
					.catch(() => ({} as Record<string, unknown>));
				if (errJson?.error === 'EDEVICEREVOKED') {
					await host.handleDeviceRevoked({ wipeRequested: Boolean(errJson?.wipeRequested) });
					throw new Error(KNOWN_ERRORS.EDEVICEREVOKED);
				}
				if (errJson?.error === 'EDEVICEUNREGISTERED') {
					throw new Error(KNOWN_ERRORS.EDEVICEUNREGISTERED);
				}
			}
			throw new FetchError(new Error('Failed to fetch missing body: HTTP ' + resp.status));
		}
		const respJson = (await resp.json()) as {
			tiddlers?: Array<{ thash?: string; sbiv?: string; sbct?: string; deleted?: boolean }>;
		};
		const match = (respJson?.tiddlers || []).find(
			(chg) => chg && chg.thash === b64thash && chg.sbiv && chg.sbct && !chg.deleted,
		);
		if (match && match.sbiv && match.sbct) {
			const sbiv = b64dec(match.sbiv).buffer;
			const sbct = b64dec(match.sbct).buffer;
			await host.putBlobRecord(thash, sbiv, sbct);
			return { sbiv, sbct };
		}
		return null;
	} catch (e) {
		if (e instanceof FetchError) throw e;
		if (e instanceof Error && Object.values(KNOWN_ERRORS).includes(e.message)) throw e;
		throw new FetchError(e);
	}
}
