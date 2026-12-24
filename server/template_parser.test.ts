import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { assert, assertEquals, assertRejects } from '@std/assert';
import {
	decompressTemplateSeed,
	MAX_TEMPLATE_EXTRACTED_BYTES,
	MAX_TEMPLATE_UPLOAD_BYTES,
	parseBaseWikiTemplate,
	TemplateParseError,
} from './template_parser.ts';

const utfenc = new TextEncoder();

function buildModernTwHtml(tiddlers: Array<Record<string, unknown>>): Uint8Array {
	const json = JSON.stringify(tiddlers).replace(/</g, '\\u003c');
	const html = `<!doctype html><html><head><title>Test TW</title></head><body>` +
		`<script class="tiddlywiki-tiddler-store" type="application/json">${json}</script>` +
		`</body></html>`;
	return utfenc.encode(html);
}

Deno.test('parseBaseWikiTemplate parses modern TW5 HTML, strips core/ephemeral tiddlers, and keeps user plugins/themes/tiddlers', async () => {
	const raw = buildModernTwHtml([
		{ title: '$:/core', type: 'application/json', 'plugin-type': 'plugin', version: '5.4.1', text: '{"tiddlers":{}}' },
		{ title: '$:/plugins/mblackman/tiddlypwa', type: 'application/json', 'plugin-type': 'plugin', text: '{}' },
		{ title: '$:/plugins/mblackman/web-app-manifest', type: 'application/json', 'plugin-type': 'plugin', text: '{}' },
		{ title: '$:/themes/tiddlywiki/vanilla', type: 'application/json', 'plugin-type': 'theme', text: '{}' },
		{ title: '$:/themes/tiddlywiki/snowwhite', type: 'application/json', 'plugin-type': 'theme', text: '{}' },
		{ title: '$:/isEncrypted', text: 'no' },
		{ title: '$:/StoryList', list: 'Welcome' },
		{ title: '$:/HistoryList', text: '[]' },
		{ title: '$:/temp/search', text: 'foo' },
		{ title: '$:/status/UserName', text: 'Alice' },
		{ title: "Draft of 'Welcome'", 'draft.of': 'Welcome', text: 'unsaved' },
		{ title: '$:/SiteTitle', text: 'My Custom Base' },
		{ title: '$:/DefaultTiddlers', text: 'Welcome' },
		{ title: '$:/theme', text: '$:/themes/acme/clean' },
		{
			title: '$:/themes/acme/clean',
			type: 'application/json',
			'plugin-type': 'theme',
			name: 'Clean Theme',
			version: '1.2.0',
			text: JSON.stringify({
				tiddlers: { '$:/themes/acme/clean/style.css': { tags: '$:/tags/Stylesheet', text: '' } },
			}),
		},
		{
			title: '$:/plugins/acme/helper',
			type: 'application/json',
			'plugin-type': 'plugin',
			name: 'Acme Helper',
			version: '0.5.0',
			text: JSON.stringify({ tiddlers: { '$:/plugins/acme/helper/macro': { text: 'ok' } } }),
		},
		{ title: 'Welcome', tags: 'Start', text: 'Hello <world>!' },
	]);

	const parsed = await parseBaseWikiTemplate(raw, 'my-starter.html');
	assertEquals(parsed.sourceFilename, 'my-starter.html');
	assertEquals(parsed.strippedCount, 11);
	assertEquals(parsed.tiddlerCount, 6);
	assertEquals(parsed.pluginCount, 1);
	assertEquals(parsed.themeCount, 1);
	assertEquals(parsed.summary.sourceFormat, 'html');
	assertEquals(parsed.summary.sourceTwVersion, '5.4.1');
	assertEquals(parsed.summary.plugins[0].title, '$:/plugins/acme/helper');
	assertEquals(parsed.summary.themes[0].title, '$:/themes/acme/clean');
	assert(parsed.summary.sampleTitles.includes('Welcome'));
	assert(parsed.summary.sampleTitles.includes('$:/SiteTitle'));

	const decompressed = await decompressTemplateSeed(parsed.seedBr);
	assertEquals(decompressed.length, 6);
	const welcome = decompressed.find((t) => t.title === 'Welcome');
	assertEquals(welcome?.text, 'Hello <world>!');
});

Deno.test('parseBaseWikiTemplate supports legacy TW5.1 <div id="storeArea"> HTML', async () => {
	const html =
		`<!doctype html><html><head><meta name="tiddlywiki-version" content="5.1.23"></head><body><div id="storeArea">` +
		`<div title="$:/core" type="application/json" plugin-type="plugin"><pre>{}</pre></div>` +
		`<div title="LegacyNote" tags="Foo &amp; Bar"><pre>Line 1 &lt;b&gt;bold&lt;/b&gt;</pre></div>` +
		`</div></body></html>`;
	const parsed = await parseBaseWikiTemplate(utfenc.encode(html), 'legacy.html');
	assertEquals(parsed.tiddlerCount, 1);
	assertEquals(parsed.strippedCount, 1);
	assertEquals(parsed.summary.sourceTwVersion, '5.1.23');
	assertEquals(parsed.tiddlers[0].title, 'LegacyNote');
	assertEquals(parsed.tiddlers[0].tags, 'Foo & Bar');
	assertEquals(parsed.tiddlers[0].text, 'Line 1 <b>bold</b>');
});

Deno.test('parseBaseWikiTemplate supports JSON arrays and single plugin JSON objects', async () => {
	const arrRaw = utfenc.encode(JSON.stringify([
		{ title: '$:/core', text: 'strip me' },
		{ title: 'StarterA', text: 'Alpha' },
		{ title: 'StarterB', text: 'Beta' },
	]));
	const parsedArr = await parseBaseWikiTemplate(arrRaw, 'bundle.json');
	assertEquals(parsedArr.summary.sourceFormat, 'json');
	assertEquals(parsedArr.tiddlerCount, 2);
	assertEquals(parsedArr.strippedCount, 1);

	const singleRaw = utfenc.encode(JSON.stringify({
		title: '$:/plugins/acme/solo',
		type: 'application/json',
		'plugin-type': 'plugin',
		text: '{"tiddlers":{}}',
	}));
	const parsedSingle = await parseBaseWikiTemplate(singleRaw, 'solo.json');
	assertEquals(parsedSingle.tiddlerCount, 1);
	assertEquals(parsedSingle.pluginCount, 1);
});

Deno.test('parseBaseWikiTemplate rejects encrypted single-file TiddlyWiki HTML', async () => {
	const encryptedHtml = utfenc.encode(
		`<!doctype html><html><body><pre id="encryptedStoreArea">{"iv":"abc","ct":"def"}</pre></body></html>`,
	);
	const err = await assertRejects(
		() => parseBaseWikiTemplate(encryptedHtml, 'secret.html'),
		TemplateParseError,
	);
	assertEquals(err.code, 'ETEMPLATEENCRYPTED');

	const flagEncryptedHtml = buildModernTwHtml([
		{ title: '$:/core', type: 'application/json', 'plugin-type': 'plugin', text: '{}' },
		{ title: '$:/isEncrypted', text: 'yes' },
	]);
	const err2 = await assertRejects(
		() => parseBaseWikiTemplate(flagEncryptedHtml, 'secret2.html'),
		TemplateParseError,
	);
	assertEquals(err2.code, 'ETEMPLATEENCRYPTED');
});

Deno.test('parseBaseWikiTemplate rejects empty and unrecognized HTML files', async () => {
	const errEmpty = await assertRejects(
		() => parseBaseWikiTemplate(new Uint8Array(0), 'empty.html'),
		TemplateParseError,
	);
	assertEquals(errEmpty.code, 'ETEMPLATEEMPTY');

	const errInvalid = await assertRejects(
		() => parseBaseWikiTemplate(utfenc.encode('<html><body>Not a TiddlyWiki</body></html>'), 'nope.html'),
		TemplateParseError,
	);
	assertEquals(errInvalid.code, 'ETEMPLATEINVALID');
});

Deno.test('M4: async parseBaseWikiTemplate + decompressTemplateSeed round-trip cleanly and reject oversized/corrupt payloads', async () => {
	const raw = buildModernTwHtml([
		{ title: '$:/core', type: 'application/json', 'plugin-type': 'plugin', version: '5.4.1', text: '{}' },
		{ title: 'UnicodeNote', tags: 'Journal', text: 'Cafe \u2615 and Japanese \u65e5\u672c\u8a9e' },
		{ title: 'Alpha', text: 'First tiddler' },
	]);
	const parsed = await parseBaseWikiTemplate(raw, 'unicode-starter.html');
	const roundTripped = await decompressTemplateSeed(parsed.seedBr);
	assertEquals(roundTripped.length, 2);
	assertEquals(roundTripped[0].title, 'Alpha');
	assertEquals(roundTripped[1].title, 'UnicodeNote');
	assertEquals(roundTripped[1].text, 'Cafe \u2615 and Japanese \u65e5\u672c\u8a9e');

	// Corrupt brotli stream must reject asynchronously
	await assertRejects(
		() => decompressTemplateSeed(new Uint8Array([0xff, 0x00, 0xde, 0xad, 0xbe, 0xef])),
		Error,
	);

	// Oversized brotli-compressed payload (> MAX_TEMPLATE_EXTRACTED_BYTES) must be rejected by maxOutputLength
	const oversizedPlain = new Uint8Array(MAX_TEMPLATE_EXTRACTED_BYTES + 4096).fill(0x41);
	const oversizedBr = brotliCompressSync(oversizedPlain, {
		params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 1 },
	});
	await assertRejects(
		() => decompressTemplateSeed(new Uint8Array(oversizedBr.buffer, oversizedBr.byteOffset, oversizedBr.byteLength)),
		Error,
	);

	// Oversized raw upload (> MAX_TEMPLATE_UPLOAD_BYTES) must fail fast with ETEMPLATETOOLARGE
	const tooLargeUpload = new Uint8Array(MAX_TEMPLATE_UPLOAD_BYTES + 1);
	const errTooLarge = await assertRejects(
		() => parseBaseWikiTemplate(tooLargeUpload, 'huge.html'),
		TemplateParseError,
	);
	assertEquals(errTooLarge.code, 'ETEMPLATETOOLARGE');
});
