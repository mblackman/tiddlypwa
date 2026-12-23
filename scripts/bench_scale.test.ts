import { join } from 'node:path';
import { assert, assertEquals, assertNotEquals, assertStringIncludes, assertThrows } from '@std/assert';
import { SQLiteDatastore } from '../server/sqlite.ts';
import { decryptBackup } from './decrypt_backup.ts';
import { encodeData } from '../src/client/shared/encoding.ts';
import {
	BENCH_PROFILES,
	decodeFramedPayload,
	formatJsonReport,
	formatMarkdownReport,
	parseCliArgs,
	percentile,
	runScaleBenchmark,
	SeededPrng,
	seedSyntheticWiki,
} from './bench_scale.ts';

Deno.test('SeededPrng produces identical sequences for identical seeds', () => {
	const a = new SeededPrng(12345);
	const b = new SeededPrng(12345);
	const c = new SeededPrng(54321);

	const seqA = Array.from({ length: 16 }, () => a.nextUint32());
	const seqB = Array.from({ length: 16 }, () => b.nextUint32());
	const seqC = Array.from({ length: 16 }, () => c.nextUint32());

	assertEquals(seqA, seqB);
	assertNotEquals(seqA, seqC);
});

Deno.test('seedSyntheticWiki is deterministic across runs with identical seed (ci-fast)', async () => {
	const db1 = new SQLiteDatastore(':memory:');
	const db2 = new SQLiteDatastore(':memory:');
	const dbOther = new SQLiteDatastore(':memory:');
	try {
		const res1 = await seedSyntheticWiki(db1, { profile: 'ci-fast', seed: 42, envelope: 'v2' });
		const res2 = await seedSyntheticWiki(db2, { profile: 'ci-fast', seed: 42, envelope: 'v2' });
		const resOther = await seedSyntheticWiki(dbOther, { profile: 'ci-fast', seed: 99, envelope: 'v2' });

		assertEquals(res1.summary.wikiToken, res2.summary.wikiToken);
		assertEquals(res1.summary.authcode, res2.summary.authcode);
		assertEquals(res1.summary.textTiddlerCount, BENCH_PROFILES['ci-fast'].textTiddlers);
		assertEquals(res1.summary.binaryTiddlerCount, BENCH_PROFILES['ci-fast'].binaryTiddlers);
		assertEquals(res1.summary.totalTiddlerCount, res2.summary.totalTiddlerCount);
		assertEquals(res1.summary.rawTextBytes, res2.summary.rawTextBytes);
		assertEquals(res1.summary.rawBinaryBytes, res2.summary.rawBinaryBytes);
		assertEquals(res1.summary.datasetDigestHex, res2.summary.datasetDigestHex);

		assertNotEquals(res1.summary.wikiToken, resOther.summary.wikiToken);
		assertNotEquals(res1.summary.datasetDigestHex, resOther.summary.datasetDigestHex);
	} finally {
		db1.close();
		db2.close();
		dbOther.close();
	}
});

Deno.test('seeded encrypted pwa.db is 100% compatible with decrypt_backup.ts (v2 envelope)', async () => {
	const tempDir = await Deno.makeTempDir({ prefix: 'bench-scale-decrypt-test-' });
	const dbPath = join(tempDir, 'pwa.db');
	const outJson = join(tempDir, 'export.json');
	const db = new SQLiteDatastore(dbPath);
	try {
		const seeded = await seedSyntheticWiki(db, { profile: 'ci-fast', seed: 7, envelope: 'v2', dbPath });
		db.checkpointAndClose();

		const decrypted = await decryptBackup({
			dbPath,
			format: 'json',
			outPath: outJson,
			secret: seeded.summary.passphrase,
			secretMode: 'passphrase',
		});

		assertEquals(decrypted.wikiToken, seeded.summary.wikiToken);
		assertEquals(decrypted.envelopeVersion, 2);
		assertEquals(decrypted.tiddlerCount, seeded.summary.totalTiddlerCount);
		assertEquals(decrypted.binaryCount, seeded.summary.binaryTiddlerCount);
		assertEquals(decrypted.tombstoneCount, 0);
	} finally {
		db.close();
		await Deno.remove(tempDir, { recursive: true }).catch(() => {});
	}
});

Deno.test('runScaleBenchmark produces valid JSON and Markdown reports under ci-fast', async () => {
	const report = await runScaleBenchmark({ profile: 'ci-fast', seed: 42, envelope: 'v2' });

	assertEquals(report.version, 1);
	assertEquals(report.profile, 'ci-fast');
	assertEquals(report.seed, 42);
	assertEquals(report.envelopeVersion, 2);
	assertEquals(report.dataset.textTiddlerCount, 500);
	assertEquals(report.dataset.binaryTiddlerCount, 20);
	assertEquals(report.dataset.totalTiddlerCount, 520);
	assert(report.dataset.encryptedDbBytes > 100_000);

	assertEquals(report.serverSync.initialFullPull.tiddlerCount, 520);
	assertEquals(report.serverSync.incrementalPull.tiddlerCount, BENCH_PROFILES['ci-fast'].incrementalDeltaCount);
	assertEquals(report.serverSync.batchPush.tiddlerCount, BENCH_PROFILES['ci-fast'].batchPushCount);
	assert(report.serverSync.initialFullPull.tiddlersPerSec > 0);
	assert(report.serverSync.peakRssBytes > 0);

	assertEquals(report.clientCrypto.sampleCount, BENCH_PROFILES['ci-fast'].cryptoSampleLimit);
	assert(report.clientCrypto.encryptP95Ms >= report.clientCrypto.encryptP50Ms);
	assert(report.clientCrypto.decryptP95Ms >= report.clientCrypto.decryptP50Ms);
	assertEquals(report.browser, null);

	const jsonText = formatJsonReport(report);
	const parsed = JSON.parse(jsonText) as Record<string, unknown>;
	assertEquals(parsed.profile, 'ci-fast');
	assertEquals(parsed.seed, 42);

	const md = formatMarkdownReport(report);
	assertStringIncludes(md, '# TiddlyPWA Scale Benchmark Report (ci-fast)');
	assertStringIncludes(md, '## Server Streaming Sync Throughput');
	assertStringIncludes(md, '## Client Batch AES-GCM Crypto Latency');
	assertStringIncludes(md, 'Initial Full Pull');
	assertStringIncludes(md, 'Incremental Pull');
	assertStringIncludes(md, 'Batch Push');
	assertEquals(md.includes('\u2014'), false);
});

Deno.test('parseCliArgs parses flags and validates profile/seed/envelope', () => {
	const defaults = parseCliArgs([]);
	assertEquals(defaults.profile, 'ci-fast');
	assertEquals(defaults.seed, 42);
	assertEquals(defaults.envelope, 'v2');
	assertEquals(defaults.json, false);
	assertEquals(defaults.browser, false);

	const custom = parseCliArgs([
		'--profile',
		'media-heavy',
		'--seed',
		'99',
		'--envelope',
		'v1',
		'--json',
		'--browser',
		'--out',
		'report.json',
	]);
	assertEquals(custom.profile, 'media-heavy');
	assertEquals(custom.seed, 99);
	assertEquals(custom.envelope, 'v1');
	assertEquals(custom.json, true);
	assertEquals(custom.browser, true);
	assertEquals(custom.out, 'report.json');

	assertThrows(() => parseCliArgs(['--profile', 'invalid']), Error, 'Invalid --profile');
	assertThrows(() => parseCliArgs(['--seed=-5']), Error, 'Invalid --seed');
	assertThrows(() => parseCliArgs(['--seed', 'abc']), Error, 'Invalid --seed');
	assertThrows(() => parseCliArgs(['--envelope', 'v3']), Error, 'Invalid --envelope');
	assertThrows(() => parseCliArgs(['--bogus']), Error, 'Unknown option');
});

Deno.test('percentile computes p50 and p95 accurately', () => {
	const values = Array.from({ length: 100 }, (_, i) => i + 1);
	assertEquals(percentile(values, 50), 50);
	assertEquals(percentile(values, 95), 95);
	assertEquals(percentile([], 50), 0);
});

Deno.test('bench_scale decodeFramedPayload handles concurrent multi-chunk gzipped UTF-8 payloads', async () => {
	const alphabet = Array.from('日日本語のベンチマークαβγ🚀✨🔧📦🧩🎨ÄÖÜéèêë');
	const makePayload = (seed: number, len: number): string => {
		let s = seed >>> 0;
		let out = 'x'.repeat(seed % 4);
		for (let i = 0; i < len; i++) {
			s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
			out += alphabet[s % alphabet.length];
		}
		return out;
	};
	const payloads = Array.from({ length: 6 }, (_, i) => makePayload(i + 201, 14000));
	const encoded = await Promise.all(payloads.map((p) => encodeData(p, false, 256)));

	const origStream = Blob.prototype.stream;
	Blob.prototype.stream = function () {
		const bufPromise = this.arrayBuffer();
		return new ReadableStream<Uint8Array<ArrayBuffer>>({
			async start(controller) {
				const buf = new Uint8Array(await bufPromise);
				for (let off = 0; off < buf.byteLength; off += 4096) {
					controller.enqueue(buf.slice(off, Math.min(off + 4096, buf.byteLength)));
					await new Promise((r) => setTimeout(r, 0));
				}
				controller.close();
			},
		});
	};
	try {
		const decoded = await Promise.all(encoded.map((buf) => decodeFramedPayload(buf)));
		for (let i = 0; i < payloads.length; i++) {
			const res = decoded[i];
			assertEquals(res.isBinary, false);
			if (!res.isBinary) {
				assertEquals(res.text, payloads[i], `bench_scale payload ${i} corrupted during concurrent gzip decode`);
			}
		}
	} finally {
		Blob.prototype.stream = origStream;
	}
});
