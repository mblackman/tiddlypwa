import { assertEquals, assertRejects } from '@std/assert';
import * as encodingMod from '../../src/client/shared/encoding.ts';

interface MockBlobInstance {
	parts: Uint8Array[];
	options: { type: string };
}

function loadEncoding() {
	return encodingMod;
}

Deno.test('decodeDataToBlob returns correct Blob for binary data', async () => {
	const origBlob = globalThis.Blob;
	globalThis.Blob = class Blob {
		parts: unknown[];
		options: unknown;
		constructor(parts: unknown[], options: unknown) {
			this.parts = parts;
			this.options = options;
		}
	} as unknown as typeof Blob;
	try {
		const mod = loadEncoding();

		// Create a mock binary buffer
		// Flags: 1 (isBin)
		// Body length: 3
		// Body: [10, 20, 30]
		const buffer = new ArrayBuffer(5 + 3);
		const dw = new DataView(buffer);
		dw.setUint8(0, 1);
		dw.setUint32(1, 3);
		const ui8 = new Uint8Array(buffer);
		ui8.set([10, 20, 30], 5);

		const blob = (await mod.decodeDataToBlob(buffer, 'image/png')) as unknown as MockBlobInstance;
		assertEquals(blob.options.type, 'image/png');
		assertEquals(blob.parts[0].length, 3);
		assertEquals(blob.parts[0][0], 10);
	} finally {
		globalThis.Blob = origBlob;
	}
});

Deno.test('decodeDataToBlob rejects gzipped data', async () => {
	const mod = loadEncoding();

	// Flags: 2 (isGzipped)
	const buffer = new ArrayBuffer(5);
	const dw = new DataView(buffer);
	dw.setUint8(0, 2);

	await assertRejects(
		() => mod.decodeDataToBlob(buffer, 'text/plain'),
		Error,
		'unsupported binary encoding',
	);
});

Deno.test('decodeDataToBytes and encodeBinaryBytes round-trip Uint8Array and sliced views', async () => {
	const mod = loadEncoding();
	const rawBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 255]);
	const encoded = await mod.encodeBinaryBytes(rawBytes, 256);
	assertEquals(encoded.byteLength % 256, 0);

	// Wrap inside a larger ArrayBuffer with non-zero byteOffset to verify ArrayBufferView support
	const outer = new Uint8Array(encoded.byteLength + 16);
	outer.set(encoded, 7);
	const slicedView = outer.subarray(7, 7 + encoded.byteLength);

	const decodedBytes = await mod.decodeDataToBytes(slicedView);
	assertEquals(decodedBytes, rawBytes);

	const blob = await mod.decodeDataToBlob(slicedView, 'image/png');
	assertEquals(blob.type, 'image/png');
	assertEquals(new Uint8Array(await blob.arrayBuffer()), rawBytes);
});

Deno.test('decodeData handles concurrent multi-chunk gzipped UTF-8 payloads without corruption', async () => {
	const mod = loadEncoding();
	const alphabet = Array.from('日日本語のテストαβγ🚀✨🔧📦🧩🎨⚡🔥💡🎉ÄÖÜéèêë');
	const makePayload = (seed: number, len: number): string => {
		let s = seed >>> 0;
		let out = 'a'.repeat(seed % 4);
		for (let i = 0; i < len; i++) {
			s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
			out += alphabet[s % alphabet.length];
		}
		return out;
	};
	const payloads = Array.from({ length: 8 }, (_, i) => makePayload(i + 1, 20000));
	const encoded = await Promise.all(payloads.map((p) => mod.encodeData(p, false, 256)));

	// Simulate browser Blob.stream() chunking (Chromium/Firefox/WebKit emit multiple chunks
	// for large gzipped plugins, splitting multi-byte UTF-8 sequences across chunk boundaries).
	const origStream = Blob.prototype.stream;
	Blob.prototype.stream = function () {
		const bufPromise = this.arrayBuffer();
		return new ReadableStream<Uint8Array<ArrayBuffer>>({
			async start(controller) {
				const buf = new Uint8Array(await bufPromise);
				const step = 4096;
				for (let off = 0; off < buf.byteLength; off += step) {
					controller.enqueue(buf.slice(off, Math.min(off + step, buf.byteLength)));
					await new Promise((r) => setTimeout(r, 0));
				}
				controller.close();
			},
		});
	};
	try {
		const decoded = await Promise.all(encoded.map((buf) => mod.decodeData(buf)));
		for (let i = 0; i < payloads.length; i++) {
			assertEquals(
				decoded[i],
				payloads[i],
				`Payload ${i} was corrupted during concurrent gzip decompression`,
			);
		}
	} finally {
		Blob.prototype.stream = origStream;
	}
});

Deno.test('decodeData isolates decoder state when a concurrent gzip stream fails mid-stream', async () => {
	const mod = loadEncoding();
	const validPayload = '日本語プラグイン: ' + '🚀αβγ'.repeat(400);
	const validEncoded = await mod.encodeData(validPayload, false, 256);

	// Truncate a valid gzipped payload mid-stream so DecompressionStream rejects after emitting partial UTF-8 bytes
	const brokenEncoded = validEncoded.slice();
	const dw = new DataView(brokenEncoded.buffer);
	const origLen = dw.getUint32(1);
	dw.setUint32(1, Math.max(10, Math.floor(origLen / 2)));

	await assertRejects(() => mod.decodeData(brokenEncoded));
	const decodedValid = await mod.decodeData(validEncoded);
	assertEquals(decodedValid, validPayload);
});

Deno.test('decodeData and decodeDataToBytes reject truncated <5 byte headers consistently', async () => {
	const mod = loadEncoding();
	const shortBuf = new Uint8Array([1, 2, 3]);
	await assertRejects(() => mod.decodeData(shortBuf), Error, 'corrupt encoded payload');
	await assertRejects(() => mod.decodeDataToBytes(shortBuf), Error, 'corrupt binary encoding');
});
