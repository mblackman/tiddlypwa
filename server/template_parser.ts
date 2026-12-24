import { brotliCompress, brotliDecompress, constants as zlibConstants } from 'node:zlib';

export const MAX_TEMPLATE_UPLOAD_BYTES = 32 * 1024 * 1024;
export const MAX_TEMPLATE_EXTRACTED_BYTES = 25 * 1024 * 1024;
export const MAX_TEMPLATE_TIDDLERS = 10_000;
export const MAX_TEMPLATES_PER_SERVER = 64;
export const MAX_TEMPLATE_NAME_LEN = 120;
export const MAX_TEMPLATE_DESC_LEN = 512;
export const MAX_TEMPLATE_FILENAME_LEN = 255;

export const EMPTY_TEMPLATE_ID = 'empty';
export const ENV_DEFAULT_TEMPLATE_ID = 'env:default';

export type TemplateParseErrorCode =
	| 'ETEMPLATEENCRYPTED'
	| 'ETEMPLATEINVALID'
	| 'ETEMPLATETOOLARGE'
	| 'ETEMPLATEEMPTY';

export class TemplateParseError extends Error {
	readonly code: TemplateParseErrorCode;
	readonly status: number;

	constructor(code: TemplateParseErrorCode, message: string, status = 400) {
		super(message);
		this.name = 'TemplateParseError';
		this.code = code;
		this.status = status;
	}
}

export interface TemplatePluginSummary {
	title: string;
	name?: string;
	version?: string;
	description?: string;
}

export interface WikiTemplateSummaryDetails {
	plugins: TemplatePluginSummary[];
	themes: TemplatePluginSummary[];
	languages: TemplatePluginSummary[];
	sampleTitles: string[];
	strippedCount: number;
	sourceFormat: 'html' | 'json';
	sourceTwVersion?: string;
}

export type TemplateTiddler = Record<string, string>;

export interface ParsedWikiTemplate {
	sourceFilename: string;
	sha256: string;
	seedBr: Uint8Array;
	rawSize: number;
	tiddlerCount: number;
	pluginCount: number;
	themeCount: number;
	strippedCount: number;
	summary: WikiTemplateSummaryDetails;
	summaryJson: string;
	tiddlers: TemplateTiddler[];
}

const PROTECTED_AND_BUILT_IN_TITLES = new Set([
	'$:/core',
	'$:/plugins/mblackman/tiddlypwa',
	'$:/plugins/mblackman/web-app-manifest',
	'$:/plugins/valpackett/tiddlypwa',
	'$:/plugins/valpackett/web-app-manifest',
	'$:/library/sjcl.js',
	'$:/themes/tiddlywiki/vanilla',
	'$:/themes/tiddlywiki/snowwhite',
]);

const EPHEMERAL_EXACT_TITLES = new Set([
	'$:/isEncrypted',
	'$:/Import',
	'$:/StoryList',
	'$:/HistoryList',
]);

const EPHEMERAL_PREFIXES = [
	'$:/boot/',
	'$:/temp/',
	'$:/status/',
];

const FORBIDDEN_FIELD_KEYS = new Set([
	'__proto__',
	'constructor',
	'prototype',
]);

const utfenc = new TextEncoder();
const utfdec = new TextDecoder();

function brotliCompressAsync(input: Uint8Array, quality = 8): Promise<Uint8Array> {
	return new Promise<Uint8Array>((resolve, reject) => {
		brotliCompress(
			input,
			{ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality } },
			(err, out) => {
				if (err) reject(err);
				else resolve(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
			},
		);
	});
}

function brotliDecompressAsync(input: Uint8Array, maxOutputLength: number): Promise<Uint8Array> {
	return new Promise<Uint8Array>((resolve, reject) => {
		brotliDecompress(
			input,
			{ maxOutputLength },
			(err, out) => {
				if (err) reject(err);
				else resolve(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
			},
		);
	});
}

function decodeHtmlEntities(input: string): string {
	return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|quot|apos|amp|lt|gt);/g, (_match, entity: string) => {
		if (entity === 'quot') return '"';
		if (entity === 'apos') return "'";
		if (entity === 'amp') return '&';
		if (entity === 'lt') return '<';
		if (entity === 'gt') return '>';
		if (entity.startsWith('#x') || entity.startsWith('#X')) {
			const code = Number.parseInt(entity.slice(2), 16);
			return Number.isFinite(code) ? String.fromCodePoint(code) : _match;
		}
		if (entity.startsWith('#')) {
			const code = Number.parseInt(entity.slice(1), 10);
			return Number.isFinite(code) ? String.fromCodePoint(code) : _match;
		}
		return _match;
	});
}

function parseLegacyHtmlStoreArea(html: string): Array<Record<string, unknown>> | null {
	const storeStartMatch = html.match(/<div\b[^>]*\bid\s*=\s*["']storeArea["'][^>]*>/i);
	if (!storeStartMatch || storeStartMatch.index === undefined) return null;
	const afterStart = html.slice(storeStartMatch.index + storeStartMatch[0].length);
	const tiddlers: Array<Record<string, unknown>> = [];
	const entryRe = /<div\b([^>]*\btitle\s*=\s*["'][^"']+["'][^>]*)>\s*<pre\b[^>]*>([\s\S]*?)<\/pre>\s*<\/div>/gi;
	let m: RegExpExecArray | null;
	while ((m = entryRe.exec(afterStart)) !== null) {
		const attrStr = m[1];
		const rawText = m[2];
		const fields: Record<string, unknown> = Object.create(null);
		const attrRe = /([A-Za-z0-9_.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
		let am: RegExpExecArray | null;
		while ((am = attrRe.exec(attrStr)) !== null) {
			const key = am[1];
			if (FORBIDDEN_FIELD_KEYS.has(key)) continue;
			fields[key] = decodeHtmlEntities(am[2] ?? am[3] ?? '');
		}
		if (typeof fields.title === 'string' && fields.title) {
			fields.text = decodeHtmlEntities(rawText);
			tiddlers.push(fields);
		}
	}
	return tiddlers.length > 0 ? tiddlers : null;
}

function hasEncryptedStoreArea(html: string): boolean {
	const match = html.match(/<pre\b[^>]*\bid\s*=\s*["']encryptedStoreArea["'][^>]*>([\s\S]*?)<\/pre>/i);
	if (!match) return false;
	return match[1].trim().length > 0;
}

function extractMetaTwVersion(html: string): string | undefined {
	const match =
		html.match(/<meta\b[^>]*\bname\s*=\s*["']tiddlywiki-version["'][^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*>/i) ||
		html.match(/<meta\b[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']tiddlywiki-version["'][^>]*>/i);
	const raw = match?.[1]?.trim();
	return raw ? raw.slice(0, 32) : undefined;
}

function extractTiddlersFromHtml(html: string): Array<Record<string, unknown>> {
	if (hasEncryptedStoreArea(html)) {
		throw new TemplateParseError(
			'ETEMPLATEENCRYPTED',
			'Encrypted single-file TiddlyWiki HTML cannot be used as a template. Disable single-file encryption and re-export.',
		);
	}

	const extracted: Array<Record<string, unknown>> = [];
	const scriptRe =
		/<script\b[^>]*\bclass\s*=\s*(?:"[^"]*\btiddlywiki-tiddler-store\b[^"]*"|'[^']*\btiddlywiki-tiddler-store\b[^']*')[^>]*>([\s\S]*?)<\/script>/gi;
	let match: RegExpExecArray | null;
	let foundJsonStore = false;
	while ((match = scriptRe.exec(html)) !== null) {
		foundJsonStore = true;
		const jsonText = match[1].trim();
		if (!jsonText) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(jsonText);
		} catch (_e) {
			throw new TemplateParseError(
				'ETEMPLATEINVALID',
				'Could not parse TiddlyWiki JSON tiddler store inside HTML file.',
			);
		}
		if (!Array.isArray(parsed)) {
			throw new TemplateParseError(
				'ETEMPLATEINVALID',
				'TiddlyWiki JSON tiddler store must contain a JSON array of tiddlers.',
			);
		}
		for (const item of parsed) {
			if (item && typeof item === 'object' && !Array.isArray(item)) {
				extracted.push(item as Record<string, unknown>);
			}
		}
	}

	if (!foundJsonStore) {
		const legacy = parseLegacyHtmlStoreArea(html);
		if (!legacy) {
			throw new TemplateParseError(
				'ETEMPLATEINVALID',
				'HTML file does not contain a recognized TiddlyWiki 5 tiddler store.',
			);
		}
		return legacy;
	}

	return extracted;
}

function extractTiddlersFromJson(text: string): Array<Record<string, unknown>> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (_e) {
		throw new TemplateParseError('ETEMPLATEINVALID', 'Invalid JSON tiddler file.');
	}
	if (Array.isArray(parsed)) {
		const out: Array<Record<string, unknown>> = [];
		for (const item of parsed) {
			if (item && typeof item === 'object' && !Array.isArray(item)) {
				out.push(item as Record<string, unknown>);
			}
		}
		if (out.length === 0) {
			throw new TemplateParseError('ETEMPLATEEMPTY', 'JSON file contains no tiddler objects.');
		}
		return out;
	}
	if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).title === 'string') {
		return [parsed as Record<string, unknown>];
	}
	throw new TemplateParseError(
		'ETEMPLATEINVALID',
		'JSON template must be an array of tiddlers or a single tiddler object with a title.',
	);
}

function shouldStripTiddler(title: string, fields: Record<string, unknown>): boolean {
	if (PROTECTED_AND_BUILT_IN_TITLES.has(title)) return true;
	if (EPHEMERAL_EXACT_TITLES.has(title)) return true;
	for (const prefix of EPHEMERAL_PREFIXES) {
		if (title.startsWith(prefix)) return true;
	}
	if (title.startsWith("Draft of '") || Boolean(fields['draft.of'])) return true;
	return false;
}

function sanitizeFields(raw: Record<string, unknown>): Record<string, string> | null {
	const titleVal = raw.title;
	if (typeof titleVal !== 'string') return null;
	const title = titleVal.trim();
	if (!title) return null;

	const clean: Record<string, string> = Object.create(null);
	for (const [key, val] of Object.entries(raw)) {
		if (FORBIDDEN_FIELD_KEYS.has(key) || !key) continue;
		if (val === undefined || val === null) continue;
		if (typeof val === 'string') {
			clean[key] = val;
		} else if (Array.isArray(val)) {
			clean[key] = val.map((v) => String(v)).join(' ');
		} else if (typeof val === 'number' || typeof val === 'boolean') {
			clean[key] = String(val);
		}
	}
	clean.title = title;
	return clean;
}

export function sanitizeTemplateFilename(raw: string | undefined | null): string {
	const base = String(raw || '').trim().split(/[\\/]/).pop() || '';
	const clean = base.replace(/[\r\n\t\0]/g, '').slice(0, MAX_TEMPLATE_FILENAME_LEN);
	return clean || 'template.html';
}

export async function parseBaseWikiTemplate(
	rawBytes: Uint8Array,
	sourceFilename?: string,
): Promise<ParsedWikiTemplate> {
	if (!rawBytes || rawBytes.byteLength === 0) {
		throw new TemplateParseError('ETEMPLATEEMPTY', 'Uploaded template file is empty.');
	}
	if (rawBytes.byteLength > MAX_TEMPLATE_UPLOAD_BYTES) {
		throw new TemplateParseError(
			'ETEMPLATETOOLARGE',
			`Template file exceeds the maximum upload size of ${Math.round(MAX_TEMPLATE_UPLOAD_BYTES / (1024 * 1024))} MiB.`,
			413,
		);
	}

	const cleanFilename = sanitizeTemplateFilename(sourceFilename);
	const text = utfdec.decode(rawBytes);
	const trimmed = text.trimStart();
	const looksJson = trimmed.startsWith('[') || trimmed.startsWith('{') ||
		cleanFilename.toLowerCase().endsWith('.json');
	const sourceFormat: 'html' | 'json' = looksJson ? 'json' : 'html';

	const rawTiddlers = sourceFormat === 'json' ? extractTiddlersFromJson(text) : extractTiddlersFromHtml(text);

	let encryptedFlagYes = false;
	let strippedCount = 0;
	let sourceTwVersion: string | undefined;
	const deduped = new Map<string, Record<string, string>>();

	for (const raw of rawTiddlers) {
		const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
		if (rawTitle === '$:/core' && typeof raw.version === 'string' && raw.version.trim()) {
			sourceTwVersion = raw.version.trim().slice(0, 32);
		}
		if (rawTitle === '$:/isEncrypted' && String(raw.text ?? '').trim().toLowerCase() === 'yes') {
			encryptedFlagYes = true;
		}
		if (!rawTitle) {
			strippedCount++;
			continue;
		}
		if (shouldStripTiddler(rawTitle, raw)) {
			strippedCount++;
			continue;
		}
		const clean = sanitizeFields(raw);
		if (!clean) {
			strippedCount++;
			continue;
		}
		deduped.set(clean.title, clean);
		if (deduped.size > MAX_TEMPLATE_TIDDLERS) {
			throw new TemplateParseError(
				'ETEMPLATETOOLARGE',
				`Template contains more than ${MAX_TEMPLATE_TIDDLERS.toLocaleString()} tiddlers.`,
				413,
			);
		}
	}

	if (encryptedFlagYes && deduped.size === 0) {
		throw new TemplateParseError(
			'ETEMPLATEENCRYPTED',
			'Encrypted single-file TiddlyWiki HTML cannot be used as a template. Disable single-file encryption and re-export.',
		);
	}

	const tiddlers = Array.from(deduped.values()).sort((a, b) => a.title.localeCompare(b.title));
	const canonicalJson = JSON.stringify(tiddlers);
	const canonicalBytes = utfenc.encode(canonicalJson);
	if (canonicalBytes.byteLength > MAX_TEMPLATE_EXTRACTED_BYTES) {
		throw new TemplateParseError(
			'ETEMPLATETOOLARGE',
			`Extracted template data exceeds the ${Math.round(MAX_TEMPLATE_EXTRACTED_BYTES / (1024 * 1024))} MiB limit.`,
			413,
		);
	}

	const plugins: TemplatePluginSummary[] = [];
	const themes: TemplatePluginSummary[] = [];
	const languages: TemplatePluginSummary[] = [];
	const sampleTitles: string[] = [];

	for (const tid of tiddlers) {
		const pluginType = tid['plugin-type'];
		const isJsonPlugin = tid.type === 'application/json' && typeof pluginType === 'string' && pluginType.length > 0;
		if (isJsonPlugin && pluginType === 'plugin') {
			plugins.push({
				title: tid.title,
				...(tid.name ? { name: tid.name } : {}),
				...(tid.version ? { version: tid.version } : {}),
				...(tid.description ? { description: tid.description } : {}),
			});
		} else if (isJsonPlugin && pluginType === 'theme') {
			themes.push({
				title: tid.title,
				...(tid.name ? { name: tid.name } : {}),
				...(tid.version ? { version: tid.version } : {}),
			});
		} else if (isJsonPlugin && pluginType === 'language') {
			languages.push({
				title: tid.title,
				...(tid.name ? { name: tid.name } : {}),
			});
		} else if (sampleTitles.length < 50) {
			sampleTitles.push(tid.title);
		}
	}

	if (!sourceTwVersion && sourceFormat === 'html') {
		sourceTwVersion = extractMetaTwVersion(text);
	}

	const summary: WikiTemplateSummaryDetails = {
		plugins,
		themes,
		languages,
		sampleTitles,
		strippedCount,
		sourceFormat,
		...(sourceTwVersion ? { sourceTwVersion } : {}),
	};
	const summaryJson = JSON.stringify(summary);

	const digest = await crypto.subtle.digest('SHA-256', canonicalBytes);
	const sha256 = Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');

	const seedBr = await brotliCompressAsync(canonicalBytes, 8);

	return {
		sourceFilename: cleanFilename,
		sha256,
		seedBr,
		rawSize: canonicalBytes.byteLength,
		tiddlerCount: tiddlers.length,
		pluginCount: plugins.length,
		themeCount: themes.length,
		strippedCount,
		summary,
		summaryJson,
		tiddlers,
	};
}

export async function decompressTemplateSeed(seedBr: Uint8Array): Promise<TemplateTiddler[]> {
	const raw = await brotliDecompressAsync(seedBr, MAX_TEMPLATE_EXTRACTED_BYTES);
	const parsed = JSON.parse(utfdec.decode(raw)) as unknown;
	if (!Array.isArray(parsed)) return [];
	return parsed.filter((item): item is TemplateTiddler =>
		Boolean(
			item && typeof item === 'object' && !Array.isArray(item) &&
				typeof (item as Record<string, unknown>).title === 'string',
		)
	);
}
