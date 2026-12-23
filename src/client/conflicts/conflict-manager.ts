/**
 * 3-Way Merge Ancestor Management, Conflict Tiddler Creation, Draft Collision Detection,
 * and Conflict Resolution Actions (`src/client/conflicts/conflict-manager.ts`).
 */

import {
	type ConflictMeta,
	getTw,
	isSkinnyFields,
	type MergeEngineLike,
	type PwaStorageHost,
} from '../shared/runtime.ts';
import type { Tw5Tiddler } from '../tw5/tw5-bridge.ts';

export function updateConflictCount(host: PwaStorageHost, broadcast = true): void {
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWAConflictsCount',
		text: String(host.wiki.filterTiddlers('[tag[$:/tags/TiddlyPWA/Conflict]]').length),
	});
	host.syncAppBadge();
	if (broadcast) {
		host.broadcastTabEvent({ type: 'conflicts-updated' });
	}
}

export function openConflictsView(host: PwaStorageHost): void {
	const $tw = getTw();
	host.wiki.addTiddler({ title: '$:/state/tab-1749438307', text: '$:/plugins/mblackman/tiddlypwa/config' });
	host.wiki.addTiddler({
		title: '$:/state/tab--84302341',
		text: '$:/plugins/mblackman/tiddlypwa/config-sync',
	});
	try {
		if ($tw.Story) {
			const story = new $tw.Story({ wiki: host.wiki });
			if (host.wiki.tiddlerExists('$:/ControlPanel') || host.wiki.isShadowTiddler?.('$:/ControlPanel')) {
				story.navigateTiddler('$:/ControlPanel');
			} else {
				story.navigateTiddler('$:/plugins/mblackman/tiddlypwa/config-conflicts');
			}
			return;
		}
	} catch (_e) {
		// Fallback to updating StoryList directly
	}
	host.wiki.addTiddler({
		title: '$:/StoryList',
		text: '',
		list: ['$:/ControlPanel'],
	});
}

export function getMergeEngine(
	host: PwaStorageHost,
	defaultMergeEngine: MergeEngineLike | null,
): MergeEngineLike | null {
	if (host.mergeEngine && typeof host.mergeEngine.mergeTiddler === 'function') {
		return host.mergeEngine;
	}
	return defaultMergeEngine;
}

export function isRecordCleanlySynced(existing: Record<string, unknown> | null | undefined): boolean {
	if (!existing || existing.deleted || !existing.iv || !existing.ct) return false;
	if (existing.dirty === 0) return true;
	if (existing.dirty === 1) return false;
	const mtimeMs = existing.mtime instanceof Date ? existing.mtime.getTime() : 0;
	if (!mtimeMs) return false;
	return existing.baseMtime instanceof Date && existing.baseMtime.getTime() === mtimeMs;
}

export function captureBaseEnc(
	existing: Record<string, unknown> | null | undefined,
	existingBlob: { sbiv?: ArrayBuffer | Uint8Array; sbct?: ArrayBuffer | Uint8Array } | null = null,
): {
	iv: Uint8Array | ArrayBuffer;
	ct: ArrayBuffer | Uint8Array;
	sbiv?: Uint8Array | ArrayBuffer;
	sbct?: ArrayBuffer | Uint8Array;
} | undefined {
	if (!existing) return undefined;
	const prevBase = existing.baseEnc as
		| {
			iv?: Uint8Array | ArrayBuffer;
			ct?: ArrayBuffer | Uint8Array;
			sbiv?: Uint8Array | ArrayBuffer;
			sbct?: ArrayBuffer | Uint8Array;
		}
		| undefined;
	if (prevBase && prevBase.iv && prevBase.ct) {
		return {
			iv: prevBase.iv,
			ct: prevBase.ct,
			...(prevBase.sbiv && prevBase.sbct ? { sbiv: prevBase.sbiv, sbct: prevBase.sbct } : {}),
		};
	}
	if (isRecordCleanlySynced(existing)) {
		const sbiv = existingBlob?.sbiv || (existing.sbiv as Uint8Array | ArrayBuffer | undefined);
		const sbct = existingBlob?.sbct || (existing.sbct as ArrayBuffer | Uint8Array | undefined);
		return {
			iv: existing.iv as Uint8Array | ArrayBuffer,
			ct: existing.ct as ArrayBuffer | Uint8Array,
			...(sbiv && sbct ? { sbiv, sbct } : {}),
		};
	}
	return undefined;
}

export async function decryptBaseAncestor(
	host: PwaStorageHost,
	record: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
	const baseEnc = record?.baseEnc as
		| {
			iv?: Uint8Array | ArrayBuffer;
			ct?: ArrayBuffer | Uint8Array;
			sbiv?: Uint8Array | ArrayBuffer;
			sbct?: ArrayBuffer | Uint8Array;
		}
		| undefined;
	if (!record || !baseEnc || !baseEnc.iv || !baseEnc.ct) return null;
	return await host.decryptRawTiddler({
		thash: record.thash,
		iv: baseEnc.iv,
		ct: baseEnc.ct,
		sbiv: baseEnc.sbiv,
		sbct: baseEnc.sbct,
		deleted: false,
	});
}

export async function pruneBaseAncestor(host: PwaStorageHost, title: string): Promise<void> {
	if (!title || !host.db || !host.mackey) return;
	try {
		const thash = await host.titlehash(title);
		await new Promise<void>((resolve, reject) => {
			const txn = host.db!.transaction('tiddlers', 'readwrite');
			const store = txn.objectStore('tiddlers');
			const getReq = store.get(thash);
			getReq.onsuccess = () => {
				const current = getReq.result as Record<string, unknown> | undefined;
				if (current && current.baseEnc !== undefined) {
					delete current.baseEnc;
					store.put(current);
				}
			};
			txn.oncomplete = () => resolve();
			txn.onerror = () => reject(txn.error);
		});
	} catch (e) {
		console.warn('Failed to prune base ancestor for', title, e);
	}
}

export function recordAutoMerge(host: PwaStorageHost, title: string): void {
	const prevCount = parseInt(host.wiki.getTiddlerText('$:/status/TiddlyPWAAutoMergeCount', '0'), 10) || 0;
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWAAutoMergeCount',
		text: String(prevCount + 1),
	});
	host.wiki.addTiddler({
		title: '$:/status/TiddlyPWALastAutoMerge',
		text: String(title || ''),
	});
}

export function tiddlersAreEqual(
	host: PwaStorageHost,
	a: Record<string, unknown>,
	b: Record<string, unknown>,
	{ checkDraftTitle = false } = {},
): boolean {
	if (!a || !b) return false;
	const $tw = getTw();
	if (checkDraftTitle && a['draft.title'] && b.title && a['draft.title'] !== b.title) {
		return false;
	}
	const uriA = a._canonical_uri;
	const uriB = b._canonical_uri;
	const bothBlobs = typeof uriA === 'string' && uriA.startsWith('blob:') &&
		typeof uriB === 'string' && uriB.startsWith('blob:');
	if (bothBlobs) {
		const entryA = host.blobRegistry.get(uriA);
		const entryB = host.blobRegistry.get(uriB);
		if (entryA && entryB) {
			if (entryA.sha256B64 !== entryB.sha256B64) return false;
		} else if (uriA !== uriB) {
			return false;
		}
	}
	if ((a.text || '') !== (b.text || '')) return false;
	const ignored = new Set([
		'modified',
		'created',
		'revision',
		'revision-tag',
		'text',
		'title',
		'draft.of',
		'draft.title',
	]);
	if (bothBlobs) ignored.add('_canonical_uri');
	const normVal = (k: string, v: unknown): string => {
		if (k === 'tags') return Array.isArray(v) ? $tw.utils.stringifyList(v as string[]) : String(v ?? '');
		if (v instanceof Date) return v.toISOString();
		return String(v ?? '');
	};
	const keysA = Object.keys(a).filter((k) => !ignored.has(k) && a[k] !== undefined && a[k] !== '');
	const keysB = Object.keys(b).filter((k) => !ignored.has(k) && b[k] !== undefined && b[k] !== '');
	if (keysA.length !== keysB.length) return false;
	return keysA.every((k) => normVal(k, a[k]) === normVal(k, b[k]));
}

export function formatConflictTitle(host: PwaStorageHost, baseTitle: string, date: Date | string | number): string {
	const cleanBase = baseTitle.replace(/\s*\(Conflict\s+[^)]+\)$/, '');
	const pad = (n: number) => String(n).padStart(2, '0');
	const d = date instanceof Date ? date : new Date(date);
	const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${
		pad(d.getMinutes())
	}:${pad(d.getSeconds())}`;
	let candidate = `${cleanBase} (Conflict ${dateStr})`;
	let counter = 2;
	while (host.wiki.tiddlerExists(candidate)) {
		candidate = `${cleanBase} (Conflict ${dateStr} ${counter++})`;
	}
	return candidate;
}

export interface ExtendedConflictMeta extends ConflictMeta {
	originDeviceId?: string | null;
	originDeviceLabel?: string | null;
	canonicalSeq?: number | null;
}

export function createConflictTiddler(
	host: PwaStorageHost,
	sourceTid: Record<string, unknown>,
	originalTitle: string,
	source: string,
	date: Date | string | number,
	conflictMeta: ExtendedConflictMeta | null = null,
): Tw5Tiddler {
	const $tw = getTw();
	const conflictTitle = formatConflictTitle(host, originalTitle, date);
	const originalTags = $tw.utils.parseStringArray(sourceTid.tags || '');
	const newTags = Array.from(new Set([...originalTags, '$:/tags/TiddlyPWA/Conflict']));
	const d = date instanceof Date ? date : new Date(date);

	const conflictFields: Record<string, unknown> = {
		...sourceTid,
		title: conflictTitle,
		tags: $tw.utils.stringifyList(newTags),
		'tiddlypwa-conflict-of': originalTitle,
		'tiddlypwa-conflict-source': source,
		'tiddlypwa-conflict-date': d.toISOString(),
	};
	if (conflictMeta && typeof conflictMeta === 'object') {
		const kind = conflictMeta.kind || 'field-conflict';
		const conflictingFields = Array.isArray(conflictMeta.conflictingFields) ? conflictMeta.conflictingFields : [];
		const autoMergedFields = Array.isArray(conflictMeta.autoMergedFields) ? conflictMeta.autoMergedFields : [];
		const deleteSide = conflictMeta.deleteSide || null;
		const fallbackDeviceId = host._localDeviceIdentity?.deviceId ||
			(host.wiki.getTiddlerText('$:/status/TiddlyPWADeviceId', '') || '').trim() ||
			null;
		const fallbackDeviceLabel = host._localDeviceIdentity?.deviceName ||
			host._localDeviceIdentity?.platform ||
			(host.wiki.getTiddlerText('$:/status/TiddlyPWADeviceName', '') || '').trim() ||
			null;
		const originDeviceId = conflictMeta.originDeviceId !== undefined ? conflictMeta.originDeviceId : fallbackDeviceId;
		const originDeviceLabel = conflictMeta.originDeviceLabel !== undefined
			? conflictMeta.originDeviceLabel
			: fallbackDeviceLabel;
		const canonicalSeq = typeof conflictMeta.canonicalSeq === 'number' && Number.isFinite(conflictMeta.canonicalSeq)
			? conflictMeta.canonicalSeq
			: null;
		conflictFields['tiddlypwa-conflict-kind'] = kind;
		if (kind === 'delete-conflict' || deleteSide) {
			conflictFields['tiddlypwa-conflict-delete-side'] = deleteSide || '';
		}
		conflictFields['tiddlypwa-conflict-fields'] = $tw.utils.stringifyList(conflictingFields);
		conflictFields['tiddlypwa-conflict-payload'] = JSON.stringify({
			kind,
			conflictingFields,
			autoMergedFields,
			deleteSide,
			originDeviceId,
			originDeviceLabel,
			canonicalSeq,
			base: conflictMeta.base || null,
			local: conflictMeta.local || null,
			remote: conflictMeta.remote || null,
		});
	}
	return new $tw.Tiddler(conflictFields);
}

export function resolveConflictSync(
	host: PwaStorageHost,
	params: {
		conflictTid: Tw5Tiddler;
		conflictTitle: string;
		action?: string;
		mergedFields?: string | Record<string, unknown>;
	},
): Promise<void> {
	const $tw = getTw();
	const { conflictTid, conflictTitle, action, mergedFields } = params;
	const origTitle = typeof conflictTid.fields['tiddlypwa-conflict-of'] === 'string'
		? conflictTid.fields['tiddlypwa-conflict-of']
		: '';
	let payload: { local?: Record<string, unknown> | null; remote?: Record<string, unknown> | null } | null = null;
	const rawPayload = conflictTid.fields['tiddlypwa-conflict-payload'];
	if (typeof rawPayload === 'string' && rawPayload.trim()) {
		try {
			payload = JSON.parse(rawPayload) as {
				local?: Record<string, unknown> | null;
				remote?: Record<string, unknown> | null;
			};
		} catch (_e) {
			payload = null;
		}
	}

	const stripConflictMetadata = (rawFields: Record<string, unknown>, targetTitle: string): Record<string, unknown> => {
		const nextFields = Object.create(null) as Record<string, unknown>;
		for (const [k, v] of Object.entries(rawFields || {})) {
			if (k === 'title' || k.startsWith('tiddlypwa-conflict-')) {
				continue;
			}
			nextFields[k] = v;
		}
		const cleanTags = $tw.utils.parseStringArray(rawFields?.tags || '').filter(
			(t) => t !== '$:/tags/TiddlyPWA/Conflict',
		);
		if (cleanTags.length > 0) {
			nextFields.tags = cleanTags;
		} else {
			delete nextFields.tags;
		}
		nextFields.title = targetTitle;
		nextFields.modified = new Date();
		return nextFields;
	};

	const applyResolvedFields = (targetTitle: string, nextFields: Record<string, unknown>) => {
		if (!targetTitle) return;
		const cachedHash = host.titleToHashB64.get(targetTitle);
		if (cachedHash) {
			host.blobCache.delete(cachedHash);
		}
		if (typeof nextFields._canonical_uri === 'string' && nextFields._canonical_uri.startsWith('blob:')) {
			if (host.blobRegistry.has(nextFields._canonical_uri)) {
				host.bindBlobTitle(targetTitle, nextFields._canonical_uri);
			} else {
				const existingTid = host.wiki.getTiddler(targetTitle);
				const existingUri = existingTid?.fields?._canonical_uri;
				if (
					typeof existingUri === 'string' && existingUri.startsWith('blob:') && host.blobRegistry.has(existingUri)
				) {
					nextFields._canonical_uri = existingUri;
				}
			}
		} else {
			host.releaseBlobForTitle(targetTitle);
		}
		host.wiki.addTiddler(new $tw.Tiddler(nextFields));
		const draftTitle = host.wiki.findDraft?.(targetTitle) || `Draft of '${targetTitle}'`;
		if (host.wiki.tiddlerExists(draftTitle)) {
			host.wiki.deleteTiddler(draftTitle);
		}
	};

	const deleteOriginalIfPresent = (targetTitle: string) => {
		if (!targetTitle) return;
		if (host.wiki.tiddlerExists(targetTitle)) {
			host.wiki.deleteTiddler(targetTitle);
		}
		host.releaseBlobForTitle(targetTitle);
		const draftTitle = host.wiki.findDraft?.(targetTitle) || `Draft of '${targetTitle}'`;
		if (host.wiki.tiddlerExists(draftTitle)) {
			host.wiki.deleteTiddler(draftTitle);
		}
	};

	if (action === 'keep-conflict') {
		if (origTitle) {
			applyResolvedFields(origTitle, stripConflictMetadata(conflictTid.fields, origTitle));
		}
	} else if (action === 'keep-local') {
		if (origTitle) {
			if (payload && payload.local && typeof payload.local === 'object') {
				applyResolvedFields(origTitle, stripConflictMetadata(payload.local, origTitle));
			} else if (payload && payload.local === null) {
				deleteOriginalIfPresent(origTitle);
			} else if (conflictTid.fields['tiddlypwa-conflict-source'] === 'local') {
				applyResolvedFields(origTitle, stripConflictMetadata(conflictTid.fields, origTitle));
			}
		}
	} else if (action === 'keep-current') {
		// Preserve live canonical tiddler as-is and discard the conflict tiddler cleanly.
	} else if (action === 'restore-snapshot') {
		if (origTitle) {
			if (payload && payload.remote && typeof payload.remote === 'object') {
				applyResolvedFields(origTitle, stripConflictMetadata(payload.remote, origTitle));
			} else if (payload && payload.remote === null) {
				deleteOriginalIfPresent(origTitle);
			} else if (conflictTid.fields['tiddlypwa-conflict-source'] === 'remote') {
				applyResolvedFields(origTitle, stripConflictMetadata(conflictTid.fields, origTitle));
			}
		}
	} else if (action === 'keep-remote') {
		if (origTitle) {
			const conflictSource = conflictTid.fields['tiddlypwa-conflict-source'];
			const liveCanonical = host.wiki.getTiddler(origTitle);
			if (payload && payload.remote && typeof payload.remote === 'object') {
				if (liveCanonical) {
					const matchesRemote = tiddlersAreEqual(host, liveCanonical.fields, payload.remote);
					const matchesLocal = Boolean(
						payload.local &&
							typeof payload.local === 'object' &&
							tiddlersAreEqual(host, liveCanonical.fields, payload.local),
					);
					if (matchesRemote || (conflictSource === 'local' && !matchesLocal)) {
						// Live canonical already matches payload.remote or has moved ahead (e.g. newer v2);
						// preserve live canonical instead of overwriting backwards with stale v1.
					} else {
						applyResolvedFields(origTitle, stripConflictMetadata(payload.remote, origTitle));
					}
				} else if (conflictSource !== 'local') {
					applyResolvedFields(origTitle, stripConflictMetadata(payload.remote, origTitle));
				}
			} else if (payload && payload.remote === null) {
				if (liveCanonical) {
					const matchesLocal = Boolean(
						payload.local &&
							typeof payload.local === 'object' &&
							tiddlersAreEqual(host, liveCanonical.fields, payload.local),
					);
					if (!(conflictSource === 'local' && !matchesLocal)) {
						deleteOriginalIfPresent(origTitle);
					}
				}
			} else if (conflictSource === 'remote') {
				applyResolvedFields(origTitle, stripConflictMetadata(conflictTid.fields, origTitle));
			}
		}
	} else if (action === 'keep-edited') {
		if (origTitle) {
			const editedSource = (payload && payload.local && typeof payload.local === 'object')
				? payload.local
				: (payload && payload.remote && typeof payload.remote === 'object')
				? payload.remote
				: conflictTid.fields;
			applyResolvedFields(origTitle, stripConflictMetadata(editedSource, origTitle));
		}
	} else if (action === 'confirm-delete') {
		if (origTitle) {
			deleteOriginalIfPresent(origTitle);
		}
	} else if (action === 'apply-merged') {
		let parsed: Record<string, unknown> | null = null;
		if (typeof mergedFields === 'string' && mergedFields.trim()) {
			try {
				parsed = JSON.parse(mergedFields) as Record<string, unknown>;
			} catch (e) {
				host.logger.alert('Invalid mergedFields JSON in apply-merged', e);
				return Promise.resolve();
			}
		} else if (mergedFields && typeof mergedFields === 'object') {
			parsed = mergedFields;
		}
		if (!parsed || typeof parsed !== 'object') {
			host.logger.alert('Missing mergedFields in apply-merged');
			return Promise.resolve();
		}
		const targetTitle = origTitle || (typeof parsed.title === 'string' ? parsed.title : '');
		if (targetTitle) {
			applyResolvedFields(targetTitle, stripConflictMetadata(parsed, targetTitle));
		}
	}
	host.wiki.deleteTiddler(conflictTitle);
	host.releaseBlobForTitle(conflictTitle);
	updateConflictCount(host);
	return origTitle ? pruneBaseAncestor(host, origTitle) : Promise.resolve();
}

export function resolveConflict(
	host: PwaStorageHost,
	params: { conflictTitle?: string; action?: string; mergedFields?: string | Record<string, unknown> } = {},
): Promise<void> {
	const { conflictTitle, action, mergedFields } = params;
	if (!conflictTitle) return Promise.resolve();
	const initialConflictTid = host.wiki.getTiddler(conflictTitle);
	if (!initialConflictTid) {
		updateConflictCount(host);
		return Promise.resolve();
	}
	const initialOrigTitle = typeof initialConflictTid.fields['tiddlypwa-conflict-of'] === 'string'
		? initialConflictTid.fields['tiddlypwa-conflict-of']
		: '';
	const skinnyToHydrate: string[] = [];
	if (isSkinnyFields(initialConflictTid.fields)) {
		skinnyToHydrate.push(conflictTitle);
	}
	if (initialOrigTitle) {
		const origTid = host.wiki.getTiddler(initialOrigTitle);
		if (origTid && isSkinnyFields(origTid.fields)) {
			skinnyToHydrate.push(initialOrigTitle);
		}
	}
	const runResolution = () => {
		const conflictTid = host.wiki.getTiddler(conflictTitle);
		if (!conflictTid) {
			updateConflictCount(host);
			return Promise.resolve();
		}
		return resolveConflictSync(host, { conflictTid, conflictTitle, action, mergedFields });
	};
	if (skinnyToHydrate.length > 0) {
		return host.hydrateAllSkinnyBlobs(skinnyToHydrate).then(() => runResolution());
	}
	return runResolution();
}

export function checkDraftCollision(
	host: PwaStorageHost,
	title: string,
	fullTid: Record<string, unknown>,
	mtime?: Date,
): boolean {
	if (!title || !fullTid) return false;
	const draftTitle = host.wiki.findDraft?.(title) || `Draft of '${title}'`;
	if (!host.wiki.tiddlerExists(draftTitle)) return false;
	const baseTid = host.wiki.getTiddler(title);
	const baseIsFull = Boolean(baseTid && !isSkinnyFields(baseTid.fields));
	const changedVsBase = !baseIsFull || !tiddlersAreEqual(host, baseTid!.fields, fullTid);
	const draftTid = host.wiki.getTiddler(draftTitle);
	const draftFields = draftTid?.fields || {};
	const changedVsDraft = !tiddlersAreEqual(host, draftFields, fullTid, { checkDraftTitle: true });
	if (changedVsBase && changedVsDraft) {
		const localDraftClean: Record<string, unknown> = { ...draftFields, title };
		delete localDraftClean['draft.of'];
		delete localDraftClean['draft.title'];
		const baseFields = baseIsFull ? { ...baseTid!.fields } : null;
		const engine = host.getMergeEngine();
		const mergeRes = engine ? engine.mergeTiddler(baseFields, localDraftClean, fullTid) : null;
		const conflictMeta: ConflictMeta = {
			kind: mergeRes?.kind && mergeRes.kind !== 'merged' ? mergeRes.kind : 'field-conflict',
			deleteSide: mergeRes?.deleteSide || null,
			conflictingFields: mergeRes?.conflictingFields?.length ? mergeRes.conflictingFields : ['text'],
			autoMergedFields: mergeRes?.autoMergedFields || [],
			base: baseFields,
			local: localDraftClean,
			remote: fullTid,
		};
		const conflictTid = createConflictTiddler(host, fullTid, title, 'remote', mtime || new Date(), conflictMeta);
		if (
			typeof conflictTid.fields._canonical_uri === 'string' && conflictTid.fields._canonical_uri.startsWith('blob:')
		) {
			host.bindBlobTitle(String(conflictTid.fields.title), conflictTid.fields._canonical_uri);
		}
		host.wiki.addTiddler(conflictTid);
		updateConflictCount(host);
		host.wiki.deleteTiddler('$:/temp/HideConflictBanner');
		host.logger.log(
			`Notice: "${title}" was updated on another device while you have a draft open! A remote conflict copy "${
				String(conflictTid.fields.title)
			}" has been preserved.`,
		);
		return true;
	}
	return false;
}
