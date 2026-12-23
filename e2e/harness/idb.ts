import type { Page } from '@playwright/test';

export interface IndexedDbStoreSummary {
	name: string;
	count: number;
}

export interface IndexedDbInspection {
	dbName: string;
	exists: boolean;
	version: number;
	stores: IndexedDbStoreSummary[];
	tiddlerCount: number;
	syncServerCount: number;
	hasSession: boolean;
	hasSalt: boolean;
	bootRecordCount: number;
}

export interface TiddlerIdbCommitment {
	exists: boolean;
	deleted: boolean;
	hasCiphertext: boolean;
	hasIv: boolean;
	hasSeparateBody: boolean;
	hasPlaintextTitle: boolean;
	hasPlaintextText: boolean;
	inBootRecords: boolean;
}

/**
 * Inspects an IndexedDB database without ever creating a 0-store ghost database.
 * Uses `indexedDB.databases()` first and aborts any unexpected `onupgradeneeded`.
 */
export async function inspectIndexedDb(
	page: Page,
	dbName?: string,
): Promise<IndexedDbInspection> {
	return await page.evaluate(async (explicitName?: string) => {
		const scopePath = new URL('.', location.href).pathname;
		const targetName = explicitName || `tiddlypwa:${scopePath}`;
		const emptyResult = {
			dbName: targetName,
			exists: false,
			version: 0,
			stores: [] as Array<{ name: string; count: number }>,
			tiddlerCount: 0,
			syncServerCount: 0,
			hasSession: false,
			hasSalt: false,
			bootRecordCount: 0,
		};

		if (typeof indexedDB === 'undefined') return emptyResult;

		if (typeof indexedDB.databases === 'function') {
			try {
				const dbs = await indexedDB.databases();
				const found = dbs.some((d) => d.name === targetName);
				if (!found) return emptyResult;
			} catch {
				// Fall through to abort-on-upgrade open
			}
		}

		let abortedNew = false;
		const db = await new Promise<IDBDatabase | null>((resolve, reject) => {
			const req = indexedDB.open(targetName);
			req.onupgradeneeded = () => {
				abortedNew = true;
				try {
					req.transaction?.abort();
				} catch {
					// ignore
				}
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => {
				if (abortedNew) resolve(null);
				else reject(req.error);
			};
		});

		if (!db) return emptyResult;

		try {
			const storeNames = Array.from(db.objectStoreNames);
			const stores: Array<{ name: string; count: number }> = [];
			for (const name of storeNames) {
				const count = await new Promise<number>((resolve, reject) => {
					const req = db.transaction(name, 'readonly').objectStore(name).count();
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => reject(req.error);
				});
				stores.push({ name, count });
			}
			const countOf = (name: string) => stores.find((s) => s.name === name)?.count ?? 0;
			return {
				dbName: targetName,
				exists: true,
				version: db.version,
				stores,
				tiddlerCount: countOf('tiddlers'),
				syncServerCount: countOf('syncserver') || countOf('syncservers'),
				hasSession: countOf('session') > 0,
				hasSalt: countOf('metadata') > 0,
				bootRecordCount: countOf('boot_records'),
			};
		} finally {
			db.close();
		}
	}, dbName);
}

/**
 * Ghost-safe inspection of all TiddlyPWA IndexedDB databases on the current origin.
 */
export async function inspectAllOriginIndexedDbs(page: Page): Promise<IndexedDbInspection[]> {
	const dbNames = await page.evaluate(async () => {
		const scopePath = new URL('.', location.href).pathname;
		const fallback = [
			`tiddlypwa:${scopePath}`,
			`tiddlypwa-plugins:${scopePath}`,
		];
		if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
			return fallback;
		}
		try {
			const dbs = await indexedDB.databases();
			const names = dbs
				.map((d) => d.name)
				.filter((n): n is string => typeof n === 'string' && n.length > 0);
			return names.length > 0 ? names : fallback;
		} catch {
			return fallback;
		}
	});

	const results: IndexedDbInspection[] = [];
	for (const name of dbNames) {
		try {
			results.push(await inspectIndexedDb(page, name));
		} catch {
			// Skip DBs that cannot be inspected during teardown
		}
	}
	return results;
}

/**
 * Verifies directly in IndexedDB that a tiddler's encrypted record (or tombstone)
 * has committed to `tiddlypwa:<path>` (and optionally `tiddlypwa-plugins:<path>`).
 */
export async function verifyTiddlerCommittedInIdb(
	page: Page,
	title: string,
	options: { checkBootRecords?: boolean } = {},
): Promise<TiddlerIdbCommitment> {
	return await page.evaluate(
		async ({ t, checkBoot }: { t: string; checkBoot: boolean }) => {
			const adaptor = (window as any).$tw?.syncadaptor;
			if (!adaptor || typeof adaptor.titlehash !== 'function') {
				throw new Error('Cannot verify IDB commitment: $tw.syncadaptor.titlehash unavailable');
			}
			const thash: Uint8Array = await adaptor.titlehash(t);

			const openExisting = (dbName: string) =>
				new Promise<IDBDatabase | null>((resolve) => {
					let aborted = false;
					const req = indexedDB.open(dbName);
					req.onupgradeneeded = () => {
						aborted = true;
						try {
							req.transaction?.abort();
						} catch {
							// ignore
						}
					};
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => resolve(aborted ? null : null);
				});

			let rec: Record<string, unknown> | undefined;
			let blobRec: Record<string, unknown> | undefined;
			const scopePath = new URL('.', location.href).pathname;
			const mainDb = await openExisting(`tiddlypwa:${scopePath}`);
			if (mainDb) {
				try {
					if (mainDb.objectStoreNames.contains('tiddlers')) {
						rec = await new Promise((resolve, reject) => {
							const req = mainDb.transaction('tiddlers', 'readonly').objectStore('tiddlers').get(thash as BufferSource);
							req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
							req.onerror = () => reject(req.error);
						});
					}
					if (mainDb.objectStoreNames.contains('blobs')) {
						blobRec = await new Promise((resolve, reject) => {
							const req = mainDb.transaction('blobs', 'readonly').objectStore('blobs').get(thash as BufferSource);
							req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
							req.onerror = () => reject(req.error);
						});
					}
				} finally {
					mainDb.close();
				}
			}

			let inBootRecords = false;
			if (checkBoot) {
				const pluginsDb = await openExisting(`tiddlypwa-plugins:${scopePath}`);
				if (pluginsDb) {
					try {
						if (pluginsDb.objectStoreNames.contains('boot_records')) {
							const bootRec = await new Promise((resolve, reject) => {
								const req = pluginsDb
									.transaction('boot_records', 'readonly')
									.objectStore('boot_records')
									.get(thash as BufferSource);
								req.onsuccess = () => resolve(req.result);
								req.onerror = () => reject(req.error);
							});
							inBootRecords = Boolean(bootRec);
						}
					} finally {
						pluginsDb.close();
					}
				}
			}

			return {
				exists: Boolean(rec),
				deleted: Boolean(rec?.deleted),
				hasCiphertext: Boolean(rec?.ct),
				hasIv: Boolean(rec?.iv),
				hasSeparateBody: Boolean((blobRec?.sbct && blobRec?.sbiv) || (rec?.sbct && rec?.sbiv)),
				hasPlaintextTitle: Boolean(rec && 'title' in rec),
				hasPlaintextText: Boolean(rec && 'text' in rec),
				inBootRecords,
			};
		},
		{ t: title, checkBoot: Boolean(options.checkBootRecords) },
	);
}
