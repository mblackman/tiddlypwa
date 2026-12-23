import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { encodeBase64Url } from '@std/encoding/base64url';

const MAX_APP_HTML_BR_BYTES = 750_000;
const MAX_SW_JS_BR_BYTES = 13_200;
const MAX_ADMIN_JS_BR_BYTES = 48_000;
const MAX_ADMIN_CSS_BR_BYTES = 16_000;

function extractCoreVersion(appHtml: string): string {
	const match = appHtml.match(/"title"\s*:\s*"\$:\/core"[^}]*"version"\s*:\s*"([^"]+)"/) ||
		appHtml.match(/"version"\s*:\s*"([0-9]+\.[0-9]+\.[0-9]+[^"]*)"[^}]*"title"\s*:\s*"\$:\/core"/);
	return match?.[1] || '5.4.1';
}

const files = [
	{
		src: 'output/app/app.html',
		name: 'app.html',
		ctype: 'text/html; charset=utf-8',
		maxBrBytes: MAX_APP_HTML_BR_BYTES,
	},
	{
		src: 'output/app/sw.js',
		name: 'sw.js',
		ctype: 'application/javascript; charset=utf-8',
		maxBrBytes: MAX_SW_JS_BR_BYTES,
	},
	{
		src: 'output/admin/admin.js',
		name: 'admin.js',
		ctype: 'application/javascript; charset=utf-8',
		maxBrBytes: MAX_ADMIN_JS_BR_BYTES,
	},
	{
		src: 'output/admin/admin.css',
		name: 'admin.css',
		ctype: 'text/css; charset=utf-8',
		maxBrBytes: MAX_ADMIN_CSS_BR_BYTES,
	},
];

await Deno.mkdir('server/default_app', { recursive: true });

const budgetFailures: string[] = [];

for (const f of files) {
	const raw = await Deno.readFile(f.src);
	const etag = encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-1', raw)));
	const compressedBuf = brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 8 } });
	const compressed = new Uint8Array(compressedBuf.buffer, compressedBuf.byteOffset, compressedBuf.byteLength);
	const meta: Record<string, unknown> = {
		etag,
		rawsize: raw.length,
		ctype: f.ctype,
	};
	if (f.name === 'app.html') {
		meta.version = extractCoreVersion(new TextDecoder().decode(raw));
	}
	await Deno.writeFile(`server/default_app/${f.name}.br`, compressed);
	await Deno.writeTextFile(
		`server/default_app/${f.name}.meta.json`,
		JSON.stringify(meta),
	);
	const pct = ((compressed.length / f.maxBrBytes) * 100).toFixed(1);
	console.log(
		`${f.name}: ${raw.length} bytes -> ${compressed.length} bytes (br) (${compressed.length} / ${f.maxBrBytes} bytes, ${pct}%), etag=${etag}`,
	);
	if (compressed.length > f.maxBrBytes) {
		const overBy = compressed.length - f.maxBrBytes;
		budgetFailures.push(
			`server/default_app/${f.name}.br exceeded brotli size budget: ${compressed.length} > ${f.maxBrBytes} bytes (+${overBy} bytes, ${pct}%)`,
		);
	}
}

if (budgetFailures.length > 0) {
	for (const msg of budgetFailures) {
		console.error(`ERROR: ${msg}`);
	}
	throw new Error(`Bundle size budget exceeded (${budgetFailures.length} file(s)).`);
}
