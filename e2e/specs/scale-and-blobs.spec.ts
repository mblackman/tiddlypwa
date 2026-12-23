import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import {
	expect,
	getTiddler,
	putTiddler,
	test,
	unlockExistingWiki,
	unlockFreshWiki,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const PASSPHRASE = 'scale-and-blobs-e2e-passphrase-2026!';

/**
 * Standard IEEE 802.3 CRC-32 table for constructing valid PNG chunks so
 * Chromium renders synthetic test images with real naturalWidth > 0.
 */
const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		}
		table[i] = c >>> 0;
	}
	return table;
})();

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) {
		crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
	const chunk = new Uint8Array(12 + data.length);
	const view = new DataView(chunk.buffer);
	view.setUint32(0, data.length, false);
	for (let i = 0; i < 4; i++) {
		chunk[4 + i] = type.charCodeAt(i);
	}
	chunk.set(data, 8);
	const checksum = crc32(chunk.subarray(4, 8 + data.length));
	view.setUint32(8 + data.length, checksum, false);
	return chunk;
}

/**
 * Builds a valid 1x1 PNG image padded via an ancillary tEXt chunk so its raw
 * byte length exceeds targetBytes (above the 64 KiB lazy-blob threshold).
 */
function createSyntheticPngBase64(targetBytes: number, seed: number): string {
	const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdrData = new Uint8Array([
		0x00,
		0x00,
		0x00,
		0x01, // width = 1
		0x00,
		0x00,
		0x00,
		0x01, // height = 1
		0x08, // bit depth = 8
		0x02, // color type = RGB
		0x00, // compression
		0x00, // filter
		0x00, // interlace
	]);
	// Valid zlib-compressed scanline for a 1x1 RGB pixel (filter 0, R=0x2a, G=0x7c, B=0xe1)
	const idatData = new Uint8Array([
		0x78,
		0x01,
		0x63,
		0xd0,
		0xa8,
		0xb9,
		0x03,
		0x00,
		0x01,
		0x99,
		0x01,
		0x88,
	]);

	const headerPrefix = new TextEncoder().encode(`Comment\0seed-${seed}-`);
	const padLen = Math.max(64, targetBytes - 100);
	const textPayload = new Uint8Array(headerPrefix.length + padLen);
	textPayload.set(headerPrefix, 0);
	for (let i = 0; i < padLen; i++) {
		// Printable ASCII deterministic pattern derived from seed
		textPayload[headerPrefix.length + i] = 0x41 + ((seed * 31 + i * 17) % 26);
	}

	const chunks = [
		signature,
		makePngChunk('IHDR', ihdrData),
		makePngChunk('tEXt', textPayload),
		makePngChunk('IDAT', idatData),
		makePngChunk('IEND', new Uint8Array(0)),
	];
	const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
	const png = new Uint8Array(totalLen);
	let offset = 0;
	for (const c of chunks) {
		png.set(c, offset);
		offset += c.length;
	}
	return Buffer.from(png).toString('base64');
}

function createSyntheticBinaryBase64(targetBytes: number, seed: number): string {
	const bytes = new Uint8Array(targetBytes);
	for (let i = 0; i < targetBytes; i++) {
		bytes[i] = (seed * 53 + i * 29 + (i >>> 8)) & 0xff;
	}
	return Buffer.from(bytes).toString('base64');
}

async function navigateToTiddler(page: Page, title: string): Promise<void> {
	await page.evaluate((t: string) => {
		const tw = globalThis.$tw!;
		const story = new tw.Story({ wiki: tw.wiki });
		story.navigateTiddler(t);
	}, title);
}

async function closeStoryTiddler(page: Page, title: string): Promise<void> {
	await page.evaluate((t: string) => {
		const tw = globalThis.$tw!;
		const story = new tw.Story({ wiki: tw.wiki });
		const list = story.getStoryList().filter((item: string) => item !== t);
		story.saveStoryList(list);
	}, title);
}

async function openControlPanelBrowserStorage(page: Page): Promise<void> {
	await navigateToTiddler(page, '$:/ControlPanel');
	const cpFrame = page.locator('[data-tiddler-title="$:/ControlPanel"]');
	await expect(cpFrame).toBeVisible();

	const storageAndSyncTab = cpFrame.getByRole('tab', { name: 'Storage and Sync', exact: true });
	await expect(storageAndSyncTab).toBeVisible();
	await storageAndSyncTab.click();

	const browserStorageTab = cpFrame.getByRole('tab', { name: 'Storage & Trash', exact: true });
	await expect(browserStorageTab).toBeVisible();
	await browserStorageTab.click();
}

async function waitForOnlineStatus(page: Page, expectedOnline: boolean): Promise<void> {
	await page.waitForFunction(
		(wantOnline: boolean) => {
			const tw = globalThis.$tw;
			if (!tw?.wiki) return false;
			const onlineText = tw.wiki.getTiddlerText('$:/status/TiddlyPWAOnline');
			const syncState = tw.wiki.getTiddlerText('$:/status/TiddlyPWASyncState');
			if (wantOnline) {
				return onlineText === 'yes' && syncState !== 'offline';
			}
			return onlineText === 'no' && syncState === 'offline';
		},
		expectedOnline,
		{ timeout: 15_000 },
	);
}

function isSkinnyFields(fields: Record<string, unknown> | null): boolean {
	return fields !== null && Object.prototype.hasOwnProperty.call(fields, '_is_skinny');
}

/**
 * Returns the hydrated base64 payload of a binary tiddler once `_is_skinny` is
 * cleared. Supports both `blob:` URLs stored in `_canonical_uri` and inline
 * base64 stored in `text`. Returns '' while still skinny or unavailable.
 */
async function getHydratedTiddlerBase64(page: Page, title: string): Promise<string> {
	return await page.evaluate(async (t: string) => {
		const tid = globalThis.$tw?.wiki?.getTiddler(t);
		if (!tid || Object.prototype.hasOwnProperty.call(tid.fields, '_is_skinny')) {
			return '';
		}
		if (typeof tid.fields.text === 'string' && tid.fields.text.length > 0) {
			return tid.fields.text;
		}
		const uri = tid.fields._canonical_uri;
		if (typeof uri === 'string' && uri.startsWith('blob:')) {
			try {
				const resp = await fetch(uri);
				if (!resp.ok) return '';
				const bytes = new Uint8Array(await resp.arrayBuffer());
				let binary = '';
				const chunkSize = 0x8000;
				for (let i = 0; i < bytes.length; i += chunkSize) {
					const slice = bytes.subarray(i, i + chunkSize);
					binary += String.fromCharCode(...slice);
				}
				return btoa(binary);
			} catch {
				return '';
			}
		}
		return '';
	}, title);
}

test.describe('Scale, lazy binary hydration, storage telemetry, and hydrated export', () => {
	test('cold-boot loads text eagerly for search, keeps large binaries skinny, and hydrates online and offline from IndexedDB', async ({ browser, server }) => {
		const wiki = await server.createWiki('scale-lazy-blobs');

		const alphaPng = createSyntheticPngBase64(88 * 1024, 1);
		const betaPng = createSyntheticPngBase64(104 * 1024, 2);
		const archiveBin = createSyntheticBinaryBase64(92 * 1024, 3);

		// Seed wiki in Context A and sync to server
		const seedCtx = await browser.newContext({ serviceWorkers: 'allow' });
		try {
			const seedPage = await seedCtx.newPage();
			await unlockFreshWiki(seedPage, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(seedPage);
			expect(await waitForSyncIdle(seedPage)).toBe('synced');

			for (let i = 1; i <= 5; i++) {
				await putTiddler(seedPage, {
					title: `ScaleTextNote-${i}`,
					text: `Indexed searchable content token QuantumLatticeItem${i} for eager search verification.`,
					tags: 'ScaleNote SearchCheck',
				});
			}

			await putTiddler(seedPage, {
				title: 'LargePhotoAlpha.png',
				type: 'image/png',
				text: alphaPng,
			});
			await putTiddler(seedPage, {
				title: 'LargePhotoBeta.png',
				type: 'image/png',
				text: betaPng,
			});
			await putTiddler(seedPage, {
				title: 'LargeArchiveBlob.bin',
				type: 'application/octet-stream',
				text: archiveBin,
			});

			expect(await waitForSyncIdle(seedPage)).toBe('synced');
		} finally {
			await seedCtx.close();
		}

		// Cold-boot in a completely fresh browser context (Context B)
		const coldCtx = await browser.newContext({ serviceWorkers: 'allow' });
		try {
			const page = await coldCtx.newPage();
			await unlockExistingWiki(page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(page);
			expect(await waitForSyncIdle(page)).toBe('synced');

			// 1. Text tiddlers must be eagerly loaded and immediately searchable
			const searchHits = await page.evaluate(() => {
				return globalThis.$tw!.wiki.filterTiddlers('[search[QuantumLatticeItem3]]');
			});
			expect(searchHits).toContain('ScaleTextNote-3');

			const textTiddler = await getTiddler(page, 'ScaleTextNote-3');
			expect(isSkinnyFields(textTiddler)).toBe(false);
			expect(textTiddler?.text).toContain('QuantumLatticeItem3');

			// 2. Large binary tiddlers (> 64 KiB threshold) must be loaded lazily (_is_skinny present)
			const alphaInitial = await getTiddler(page, 'LargePhotoAlpha.png');
			const betaInitial = await getTiddler(page, 'LargePhotoBeta.png');
			const archiveInitial = await getTiddler(page, 'LargeArchiveBlob.bin');

			expect(isSkinnyFields(alphaInitial)).toBe(true);
			expect(isSkinnyFields(betaInitial)).toBe(true);
			expect(isSkinnyFields(archiveInitial)).toBe(true);

			// 3. Opening a large binary tiddler online hydrates it intact and renders it
			await navigateToTiddler(page, 'LargePhotoAlpha.png');
			await expect
				.poll(() => getHydratedTiddlerBase64(page, 'LargePhotoAlpha.png'), { timeout: 15_000 })
				.toBe(alphaPng);

			const alphaFrame = page.locator('[data-tiddler-title="LargePhotoAlpha.png"]');
			await expect(alphaFrame).toBeVisible();
			const alphaImg = alphaFrame.locator('img').first();
			await expect(alphaImg).toBeVisible();
			expect(await alphaImg.evaluate((el) => (el as HTMLImageElement).complete)).toBe(true);

			// Beta must still be skinny before going offline
			expect(isSkinnyFields(await getTiddler(page, 'LargePhotoBeta.png'))).toBe(true);

			// 4. Go offline and verify another skinny binary tiddler hydrates intact from IndexedDB
			await coldCtx.setOffline(true);
			await waitForOnlineStatus(page, false);

			await navigateToTiddler(page, 'LargePhotoBeta.png');
			await expect
				.poll(() => getHydratedTiddlerBase64(page, 'LargePhotoBeta.png'), { timeout: 15_000 })
				.toBe(betaPng);

			const betaFrame = page.locator('[data-tiddler-title="LargePhotoBeta.png"]');
			await expect(betaFrame).toBeVisible();
			const betaImg = betaFrame.locator('img').first();
			await expect(betaImg).toBeVisible();
			expect(await betaImg.evaluate((el) => (el as HTMLImageElement).complete)).toBe(true);

			await coldCtx.setOffline(false);
			await waitForOnlineStatus(page, true);
		} finally {
			await coldCtx.close();
		}
	});

	test('Browser Storage telemetry renders quota, categories, largest tiddlers, and clears in-memory LRU cache without data loss', async ({ browser, server }) => {
		const wiki = await server.createWiki('storage-telemetry-ui');

		const imageOne = createSyntheticPngBase64(96 * 1024, 11);
		const imageTwo = createSyntheticPngBase64(132 * 1024, 12);

		// Seed wiki in Context A
		const seedCtx = await browser.newContext({ serviceWorkers: 'allow' });
		try {
			const seedPage = await seedCtx.newPage();
			await unlockFreshWiki(seedPage, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(seedPage);
			expect(await waitForSyncIdle(seedPage)).toBe('synced');

			await putTiddler(seedPage, {
				title: 'TelemetryTextNote',
				text: 'Storage telemetry verification note with text payload.',
			});
			await putTiddler(seedPage, {
				title: 'TelemetryLargeImage1.png',
				type: 'image/png',
				text: imageOne,
			});
			await putTiddler(seedPage, {
				title: 'TelemetryLargeImage2.png',
				type: 'image/png',
				text: imageTwo,
			});
			expect(await waitForSyncIdle(seedPage)).toBe('synced');
		} finally {
			await seedCtx.close();
		}

		// Cold-boot in Context B, hydrate one blob, inspect Browser Storage UI, and purge cache
		const viewCtx = await browser.newContext({ serviceWorkers: 'allow' });
		try {
			const page = await viewCtx.newPage();
			await unlockExistingWiki(page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(page);
			expect(await waitForSyncIdle(page)).toBe('synced');

			// Hydrate TelemetryLargeImage1.png so the LRU cache has at least one entry
			await navigateToTiddler(page, 'TelemetryLargeImage1.png');
			await expect
				.poll(() => getHydratedTiddlerBase64(page, 'TelemetryLargeImage1.png'), { timeout: 15_000 })
				.toBe(imageOne);

			// Close the hydrated tiddler from story river so purging cache keeps it skinny
			await closeStoryTiddler(page, 'TelemetryLargeImage1.png');

			// Open ControlPanel -> Storage and Sync -> Browser Storage
			await openControlPanelBrowserStorage(page);

			const statsRoot = page.locator('[data-testid="storage-stats-root"]');
			await expect(statsRoot).toBeVisible();

			const textCategory = statsRoot.locator('[data-testid="storage-category-text"]');
			const binaryCategory = statsRoot.locator('[data-testid="storage-category-binary"]');
			const lruCache = statsRoot.locator('[data-testid="storage-lru-cache"]');
			const largestTable = statsRoot.locator('[data-testid="storage-largest-tiddlers"]');

			await expect(textCategory).toBeVisible();
			await expect(binaryCategory).toBeVisible();
			await expect(lruCache).toBeVisible();
			await expect(largestTable).toBeVisible();

			// Top 10 Largest Tiddlers must list both large binary tiddlers
			await expect(largestTable).toContainText('TelemetryLargeImage2.png');
			await expect(largestTable).toContainText('TelemetryLargeImage1.png');

			// Verify live getStorageStats() contract reports binary blobs and cached entry
			const statsBefore = await page.evaluate(async () => {
				return await globalThis.$tw!.syncadaptor.getStorageStats();
			});
			expect(statsBefore.categories.text.count).toBeGreaterThan(0);
			expect(statsBefore.categories.binary.count).toBeGreaterThanOrEqual(2);
			expect(statsBefore.blobCache.entries).toBeGreaterThanOrEqual(1);
			expect(statsBefore.blobCache.totalBytes).toBeGreaterThan(0);

			// Click "Clear In-Memory Blob Cache"
			const purgeBtn = statsRoot.locator('[data-testid="storage-purge-blob-cache-btn"]');
			await expect(purgeBtn).toBeVisible();
			await purgeBtn.click();

			// Cache must be emptied without deleting synced data
			await expect
				.poll(async () => {
					const stats = await page.evaluate(async () => {
						return await globalThis.$tw!.syncadaptor.getStorageStats();
					});
					return { entries: stats.blobCache.entries, totalBytes: stats.blobCache.totalBytes };
				}, { timeout: 15_000 })
				.toEqual({ entries: 0, totalBytes: 0 });

			// Previously hydrated binary tiddler is reverted to skinny in $tw.wiki
			expect(isSkinnyFields(await getTiddler(page, 'TelemetryLargeImage1.png'))).toBe(true);

			// Re-opening the tiddler must re-hydrate the exact original payload intact
			await navigateToTiddler(page, 'TelemetryLargeImage1.png');
			await expect
				.poll(() => getHydratedTiddlerBase64(page, 'TelemetryLargeImage1.png'), { timeout: 15_000 })
				.toBe(imageOne);
		} finally {
			await viewCtx.close();
		}
	});

	test('single-file export hydrates skinny binary blobs so exported HTML contains full payloads', async ({ browser, server }) => {
		const wiki = await server.createWiki('export-hydrated-blobs');

		const exportPng = createSyntheticPngBase64(94 * 1024, 21);

		// Seed wiki in Context A
		const seedCtx = await browser.newContext({ serviceWorkers: 'allow' });
		try {
			const seedPage = await seedCtx.newPage();
			await unlockFreshWiki(seedPage, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(seedPage);
			expect(await waitForSyncIdle(seedPage)).toBe('synced');

			await putTiddler(seedPage, {
				title: 'ExportBlobTextNote',
				text: 'Text companion for single-file binary export verification.',
			});
			await putTiddler(seedPage, {
				title: 'ExportLargeImage.png',
				type: 'image/png',
				text: exportPng,
			});
			expect(await waitForSyncIdle(seedPage)).toBe('synced');
		} finally {
			await seedCtx.close();
		}

		// Cold-boot in Context B and export WITHOUT opening the binary tiddler first
		const exportCtx = await browser.newContext({ serviceWorkers: 'allow' });
		try {
			const page = await exportCtx.newPage();
			await unlockExistingWiki(page, wiki, PASSPHRASE);
			await waitForServiceWorkerControlled(page);
			expect(await waitForSyncIdle(page)).toBe('synced');

			// Confirm the binary tiddler is still skinny prior to export
			const preExport = await getTiddler(page, 'ExportLargeImage.png');
			expect(isSkinnyFields(preExport)).toBe(true);

			// Open TiddlyPWA Save Dialog -> Export Single-File -> save without TiddlyPWA
			const saveWikiBtn = page.getByRole('button', { name: 'save changes', exact: true }).first();
			await expect(saveWikiBtn).toBeVisible();
			await saveWikiBtn.click();

			const saveModal = page.locator('.tc-modal-wrapper .tc-modal');
			await expect(saveModal).toBeVisible();

			const exportTab = saveModal.getByRole('tab', { name: 'Export Single-File', exact: true });
			await expect(exportTab).toBeVisible();
			await exportTab.click();

			const exportBtn = saveModal.getByRole('button', {
				name: 'save this wiki without TiddlyPWA',
				exact: true,
			});
			await expect(exportBtn).toBeVisible();

			const [download] = await Promise.all([
				page.waitForEvent('download'),
				exportBtn.click(),
			]);

			expect(download.suggestedFilename()).toMatch(/\.html$/i);
			const filePath = await download.path();
			expect(filePath).toBeTruthy();

			const html = await readFile(filePath!, 'utf8');
			expect(html.toLowerCase()).toContain('<!doctype html>');
			expect(html).toContain('</html>');
			expect(html).toContain('ExportBlobTextNote');
			expect(html).not.toContain('$:/plugins/mblackman/tiddlypwa/main.js');

			// Extract the embedded TiddlyWiki JSON tiddler store and verify the binary tiddler is fully hydrated
			const storeMatch = html.match(
				/<script\s+class="tiddlywiki-tiddler-store"\s+type="application\/json">([\s\S]*?)<\/script>/,
			);
			expect(storeMatch).toBeTruthy();

			const storedTiddlers = JSON.parse(storeMatch![1]) as Array<Record<string, unknown>>;
			const exportedBlob = storedTiddlers.find((t) => t.title === 'ExportLargeImage.png');
			expect(exportedBlob).toBeTruthy();
			expect(exportedBlob?.type).toBe('image/png');
			expect(Object.prototype.hasOwnProperty.call(exportedBlob ?? {}, '_is_skinny')).toBe(false);
			expect(exportedBlob?.text).toBe(exportPng);
		} finally {
			await exportCtx.close();
		}
	});
});
