const utfenc = typeof TextEncoder !== 'undefined' ? new TextEncoder() : (null as unknown as TextEncoder);
const utfdec = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : (null as unknown as TextDecoder);
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;

export type BinaryInput = ArrayBuffer | ArrayBufferView;

function toUint8(data: unknown): Uint8Array | null {
	if (data instanceof Uint8Array) return data;
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	return null;
}

export function b64encSync(data: BinaryInput): string;
export function b64encSync(data: null | undefined): null;
export function b64encSync(data: BinaryInput | null | undefined): string | null;
export function b64encSync(data: BinaryInput | null | undefined): string | null {
	if (!data) return null;
	const bytes = toUint8(data);
	if (!bytes) {
		throw new TypeError('Expected ArrayBuffer or ArrayBufferView');
	}
	const u8 = bytes as Uint8Array & { toBase64?: () => string };
	if (typeof u8.toBase64 === 'function') {
		return u8.toBase64();
	}
	const CHUNK = 0x8000;
	let bin = '';
	for (let i = 0; i < bytes.length; i += CHUNK) {
		bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
	}
	return btoa(bin);
}

export function b64enc(data: BinaryInput): Promise<string>;
export function b64enc(data: null | undefined): Promise<null>;
export function b64enc(data: BinaryInput | null | undefined): Promise<string | null>;
export function b64enc(data: BinaryInput | null | undefined): Promise<string | null> {
	try {
		return Promise.resolve(b64encSync(data));
	} catch (err) {
		return Promise.reject(err);
	}
}

export function b64urlEnc(data: BinaryInput): Promise<string>;
export function b64urlEnc(data: null | undefined): Promise<null>;
export function b64urlEnc(data: BinaryInput | null | undefined): Promise<string | null>;
export async function b64urlEnc(data: BinaryInput | null | undefined): Promise<string | null> {
	const b64 = await b64enc(data);
	if (!b64) return null;
	return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64dec(base64: string): Uint8Array<ArrayBuffer> {
	const norm = String(base64).replace(/-/g, '+').replace(/_/g, '/');
	const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
	const u8Ctor = Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> };
	if (typeof u8Ctor.fromBase64 === 'function') {
		return u8Ctor.fromBase64(padded);
	}
	return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export function encodeBinaryBytes(bytes: BinaryInput, padTo = 256): Promise<Uint8Array<ArrayBuffer>> {
	try {
		const u8 = toUint8(bytes);
		if (!u8) {
			throw new TypeError('Expected binary ArrayBuffer or ArrayBufferView');
		}
		const reslen = 5 + u8.byteLength;
		const rem = reslen % padTo;
		const totalLen = rem === 0 ? reslen : reslen + (padTo - rem);
		const result = new Uint8Array(totalLen);
		const dw = new DataView(result.buffer);
		dw.setUint8(0, 1); // flags: isBin = 1
		dw.setUint32(1, u8.byteLength);
		result.set(u8, 5);
		return Promise.resolve(result);
	} catch (err) {
		return Promise.reject(err);
	}
}

export async function encodeData(
	str: string | BinaryInput,
	unBase64: boolean,
	padTo = 256,
): Promise<Uint8Array<ArrayBuffer>> {
	if (unBase64 && (str instanceof Uint8Array || ArrayBuffer.isView(str) || str instanceof ArrayBuffer)) {
		return encodeBinaryBytes(str, padTo);
	}
	let flags = 0;
	let bodylen = 0;
	let chunks: Uint8Array[] | null = null;
	let rawBytes: Uint8Array | null = null;
	let binStr = typeof str === 'string' ? str : '';
	if (unBase64) {
		flags |= 1;
		binStr = atob(binStr);
		bodylen = binStr.length;
	} else if (binStr.length > 512) {
		flags |= 1 << 1;
		chunks = [];
		const rdr = new Blob([binStr]).stream().pipeThrough(new CompressionStream('gzip'));
		const reader = rdr.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				chunks.push(value);
				bodylen += value.length;
			}
		} finally {
			reader.releaseLock();
		}
	} else {
		rawBytes = utfenc.encode(binStr);
		bodylen = rawBytes.length;
	}
	const reslen = 5 + bodylen;
	const rem = reslen % padTo;
	const totalLen = rem === 0 ? reslen : reslen + (padTo - rem);
	const result = new Uint8Array(totalLen);
	if (chunks) {
		let ptr = 5;
		for (const chunk of chunks) {
			result.set(chunk, ptr);
			ptr += chunk.length;
		}
	} else if (unBase64) {
		for (let i = 0; i < binStr.length; i++) result[5 + i] = binStr.charCodeAt(i);
	} else if (rawBytes) {
		result.set(rawBytes, 5);
	}
	const dw = new DataView(result.buffer);
	dw.setUint8(0, flags);
	dw.setUint32(1, bodylen);
	return result;
}

export async function decodeData(bin: BinaryInput): Promise<string | null> {
	const buf = ArrayBuffer.isView(bin) ? bin.buffer : bin;
	const byteOffset = ArrayBuffer.isView(bin) ? bin.byteOffset : 0;
	const byteLength = bin.byteLength;
	if (byteLength < 5) {
		throw new Error('corrupt encoded payload');
	}
	const dw = new DataView(buf, byteOffset, byteLength);
	const flags = dw.getUint8(0);
	const isBin = flags & 1;
	const isGzipped = flags & (1 << 1);
	const bodylen = dw.getUint32(1);
	if (5 + bodylen > byteLength) {
		throw new Error('corrupt encoded payload');
	}
	const body = new Uint8Array(buf, byteOffset + 5, bodylen);
	if (isGzipped) {
		if (isBin) throw new Error('unsupported encoding');
		const decoder = new TextDecoder('utf-8');
		let str = '';
		let totalBytes = 0;
		const rdr = new Blob([body as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
		const reader = rdr.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				totalBytes += value.byteLength;
				if (totalBytes > MAX_DECOMPRESSED_BYTES) {
					await reader.cancel().catch(() => {});
					throw new Error('Compressed payload exceeds 128 MiB limit');
				}
				str += decoder.decode(value, { stream: true });
			}
			str += decoder.decode();
		} finally {
			reader.releaseLock();
		}
		return str;
	}
	return isBin ? b64enc(body) : utfdec.decode(body);
}

export function decodeDataToBytes(bin: BinaryInput): Promise<Uint8Array<ArrayBuffer>> {
	try {
		const buf = ArrayBuffer.isView(bin) ? bin.buffer : bin;
		const byteOffset = ArrayBuffer.isView(bin) ? bin.byteOffset : 0;
		const byteLength = bin.byteLength;
		if (byteLength < 5) {
			throw new Error('corrupt binary encoding');
		}
		const dw = new DataView(buf, byteOffset, byteLength);
		const flags = dw.getUint8(0);
		const isGzipped = flags & (1 << 1);
		if (isGzipped) {
			throw new Error('unsupported binary encoding');
		}
		const bodylen = dw.getUint32(1);
		if (5 + bodylen > byteLength) {
			throw new Error('corrupt binary encoding');
		}
		return Promise.resolve(new Uint8Array(buf, byteOffset + 5, bodylen).slice());
	} catch (err) {
		return Promise.reject(err);
	}
}

export async function decodeDataToBlob(bin: BinaryInput, mimeType: string): Promise<Blob> {
	const body = await decodeDataToBytes(bin);
	return new Blob([body], { type: mimeType });
}
