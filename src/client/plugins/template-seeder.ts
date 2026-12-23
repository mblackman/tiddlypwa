/**
 * Client-Side E2EE Wiki Template Seeder (`src/client/plugins/template-seeder.ts`):
 * Fetches the server's pending base-wiki seed on first unlock of a fresh wiki,
 * encrypts and persists all starter tiddlers and plugins into IndexedDB and
 * `tiddlypwa-plugins:<scope>`, unpacks Tier 1 themes/plugins live, and purges
 * the plaintext pending seed from the server.
 */

import { processInChunks } from '../shared/blob_cache.ts';
import { classifyPluginTiddler } from '../shared/plugin_manager.ts';
import { getTw, PROTECTED_APP_PLUGIN_TITLES, type PwaStorageHost } from '../shared/runtime.ts';
import type { PrimarySyncServerRecord } from '../storage/idb-store.ts';

export interface WikiSeedResult {
	applied: boolean;
	templateName: string;
	count: number;
	tier1Count: number;
	tier2Count: number;
	consumed: boolean;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeIncomingSeedTiddler(raw: unknown): Record<string, string> | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	const title = typeof rec.title === 'string' ? rec.title.trim() : '';
	if (!title || PROTECTED_APP_PLUGIN_TITLES.has(title)) return null;
	const clean: Record<string, string> = {};
	for (const [k, v] of Object.entries(rec)) {
		if (FORBIDDEN_KEYS.has(k) || !k) continue;
		if (v === undefined || v === null) continue;
		clean[k] = typeof v === 'string' ? v : String(v);
	}
	clean.title = title;
	return clean;
}

export async function applyPendingWikiSeed(
	host: PwaStorageHost,
	server: PrimarySyncServerRecord,
): Promise<WikiSeedResult> {
	const empty: WikiSeedResult = {
		applied: false,
		templateName: '',
		count: 0,
		tier1Count: 0,
		tier2Count: 0,
		consumed: false,
	};
	if (!host.db || !host.enckeys || !server?.url || !server?.token) return empty;

	host.modal?.setProgress?.(null, 'Downloading wiki template...');
	let resp: Record<string, unknown>;
	try {
		resp = await host.rpcToServer(server, { op: 'get_wiki_seed' });
	} catch (e) {
		console.warn('Failed to fetch pending wiki template seed:', e);
		return empty;
	}

	if (!resp || resp.hasSeed !== true || !Array.isArray(resp.tiddlers)) {
		return empty;
	}

	const templateName = typeof resp.templateName === 'string' ? resp.templateName : 'Base Template';
	const sha256 = typeof resp.sha256 === 'string' ? resp.sha256 : undefined;
	const cleanTiddlers: Array<Record<string, string>> = [];
	for (const item of resp.tiddlers) {
		const sanitized = sanitizeIncomingSeedTiddler(item);
		if (sanitized) cleanTiddlers.push(sanitized);
	}

	if (cleanTiddlers.length === 0) {
		let consumed = false;
		try {
			const cResp = await host.rpcToServer(server, { op: 'consume_wiki_seed', ...(sha256 ? { sha256 } : {}) });
			consumed = Boolean(cResp?.consumed);
		} catch (_e) {
			// best effort
		}
		return { ...empty, templateName, consumed };
	}

	const $tw = getTw();
	const total = cleanTiddlers.length;
	host.modal?.setProgress?.(0, `Applying template "${templateName}" (${total} tiddlers)...`);

	const tier1Titles: string[] = [];
	const tier2Titles: string[] = [];
	let processed = 0;

	await processInChunks(
		cleanTiddlers,
		async (fields) => {
			const twTid = new $tw.Tiddler(fields);
			const savedRecord = await host._saveTiddler(twTid);
			const tier = classifyPluginTiddler(fields);
			if (tier === 'tier1-live') {
				tier1Titles.push(fields.title);
			} else if (tier === 'tier2-boot') {
				tier2Titles.push(fields.title);
				if (savedRecord && typeof savedRecord === 'object') {
					await host.mirrorBootPluginRecord(savedRecord as Record<string, unknown>, fields.title, {
						skipSnapshot: true,
					});
				}
			}
			if ($tw.syncer?.storeTiddler) {
				$tw.syncer.storeTiddler(fields);
			} else {
				host.wiki.addTiddler(twTid);
			}
			processed += 1;
		},
		{
			chunkSize: 24,
			concurrency: 6,
			yieldToEventLoop: true,
			onChunkProgress: () => {
				const pct = Math.min(100, Math.round((processed * 100) / total));
				host.modal?.setProgress?.(pct, `Encrypting template "${templateName}" (${processed}/${total})...`);
			},
		},
	);

	if (tier1Titles.length > 0) {
		try {
			host.wiki.readPluginInfo?.(tier1Titles);
			host.wiki.registerPluginTiddlers?.(null, tier1Titles);
			host.wiki.unpackPluginTiddlers?.();
		} catch (e) {
			console.warn('Failed to unpack Tier 1 template plugins/themes:', e);
		}
	}

	if (tier2Titles.length > 0) {
		try {
			await host.capturePluginSnapshot(`Initialized from template: ${templateName}`);
		} catch (e) {
			console.warn('Failed to capture initial template plugin snapshot:', e);
		}
		host.wiki.addTiddler({ title: '$:/status/RequireReloadDueToPluginChange', text: 'yes' });
		host.wiki.addTiddler({ title: '$:/status/TiddlyPWALocalPluginReloadPending', text: 'yes' });
	}

	host.openStartupStory();
	host.reflectSplashCache();
	await host.reflectPluginStatus().catch(() => {});

	let consumed = false;
	try {
		const cResp = await host.rpcToServer(server, {
			op: 'consume_wiki_seed',
			...(sha256 ? { sha256 } : {}),
		});
		consumed = Boolean(cResp?.consumed);
	} catch (e) {
		console.warn('Failed to mark pending wiki seed as consumed:', e);
	}

	return {
		applied: true,
		templateName,
		count: cleanTiddlers.length,
		tier1Count: tier1Titles.length,
		tier2Count: tier2Titles.length,
		consumed,
	};
}
