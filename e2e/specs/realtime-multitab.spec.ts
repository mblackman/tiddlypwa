import type { Browser, BrowserContext, Page, Request, Response } from '@playwright/test';
import {
	expect,
	getTiddler,
	type ProvisionedWiki,
	putTiddler,
	test,
	unlockExistingWiki,
	unlockFreshWiki,
	unlockPrompt,
	waitForServiceWorkerControlled,
	waitForSyncIdle,
} from '../harness/index.ts';

const PASSPHRASE = 'realtime-multitab-e2e-passphrase-2026!';

interface DeviceSession {
	context: BrowserContext;
	page: Page;
}

interface CapturedSseRequest {
	url: string;
	headers: Record<string, string>;
}

interface CapturedSseResponse {
	url: string;
	status: number;
	headers: Record<string, string>;
}

interface ParsedSseFrame {
	event: string;
	data: string;
}

async function openPairedDevices(
	browser: Browser,
	wiki: ProvisionedWiki,
	passphrase: string = PASSPHRASE,
): Promise<{ deviceA: DeviceSession; deviceB: DeviceSession; closeAll: () => Promise<void> }> {
	const contextA = await browser.newContext({ serviceWorkers: 'allow' });
	const contextB = await browser.newContext({ serviceWorkers: 'allow' });
	const closeAll = async () => {
		await Promise.allSettled([contextA.close(), contextB.close()]);
	};

	try {
		const pageA = await contextA.newPage();
		await unlockFreshWiki(pageA, wiki, passphrase);
		const swA = await waitForServiceWorkerControlled(pageA);
		expect(swA).toBe(`${wiki.scopeUrl}sw.js`);
		expect(await waitForSyncIdle(pageA)).toBe('synced');

		const pageB = await contextB.newPage();
		await unlockExistingWiki(pageB, wiki, passphrase);
		const swB = await waitForServiceWorkerControlled(pageB);
		expect(swB).toBe(`${wiki.scopeUrl}sw.js`);
		expect(await waitForSyncIdle(pageB)).toBe('synced');

		return {
			deviceA: { context: contextA, page: pageA },
			deviceB: { context: contextB, page: pageB },
			closeAll,
		};
	} catch (err) {
		await closeAll();
		throw err;
	}
}

async function waitForRealtimeState(
	page: Page,
	allowedStates: string[] = ['connected'],
	timeout: number = 15_000,
): Promise<string> {
	const handle = await page.waitForFunction(
		(states: string[]) => {
			const tw = window.$tw;
			if (!tw?.wiki) return null;
			const state = tw.wiki.getTiddlerText('$:/status/TiddlyPWARealtimeState') || '';
			return states.includes(state) ? state : null;
		},
		allowedStates,
		{ timeout },
	);
	return String(await handle.jsonValue());
}

async function waitForTiddlerText(
	page: Page,
	title: string,
	expectedText: string,
	timeout: number = 15_000,
): Promise<void> {
	await expect
		.poll(async () => (await getTiddler(page, title))?.text ?? null, { timeout })
		.toBe(expectedText);
}

function parseSseBuffer(buffer: string): { frames: ParsedSseFrame[]; remainder: string } {
	const normalized = buffer.replace(/\r\n/g, '\n');
	const blocks = normalized.split('\n\n');
	const remainder = blocks.pop() ?? '';
	const frames: ParsedSseFrame[] = [];

	for (const block of blocks) {
		if (!block.trim()) continue;
		let eventName = 'message';
		const dataLines: string[] = [];
		for (const line of block.split('\n')) {
			if (!line || line.startsWith(':')) continue;
			if (line.startsWith('event:')) {
				eventName = line.slice('event:'.length).trim();
			} else if (line.startsWith('data:')) {
				dataLines.push(line.slice('data:'.length).trimStart());
			}
		}
		if (dataLines.length > 0) {
			frames.push({ event: eventName, data: dataLines.join('\n') });
		}
	}

	return { frames, remainder };
}

test.describe('Real-time SSE cross-device sync, multi-tab coordination & zero-knowledge audit', () => {
	test('pushes live cross-device updates automatically without manual sync or reload', async ({ browser, server }) => {
		const wiki = await server.createWiki('realtime-cross-device');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			await waitForRealtimeState(deviceA.page, ['connected']);
			await waitForRealtimeState(deviceB.page, ['connected']);

			const title = 'LiveCrossDeviceNote';
			const text = 'Delivered automatically over SSE from Device A to Device B.';

			await putTiddler(deviceA.page, { title, text, tags: 'realtime-e2e' });
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			// Assert Device B receives the tiddler automatically with NO triggerSync() and NO reload
			await waitForTiddlerText(deviceB.page, title, text, 15_000);

			// Reverse direction: edit on Device B and assert automatic arrival on Device A
			const updatedText = 'Updated live from Device B back to Device A.';
			await putTiddler(deviceB.page, { title, text: updatedText });
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			await waitForTiddlerText(deviceA.page, title, updatedText, 15_000);
		} finally {
			await closeAll();
		}
	});

	test('syncs sibling tabs via BroadcastChannel and fails over SSE leadership on leader close', async ({ browser, server }) => {
		const wiki = await server.createWiki('realtime-multitab-failover');
		const { deviceA, deviceB, closeAll } = await openPairedDevices(browser, wiki);

		try {
			await waitForRealtimeState(deviceA.page, ['connected']);
			await waitForRealtimeState(deviceB.page, ['connected']);

			// Open Tab 2 in Device A's same browser context and unlock
			const tab2 = await deviceA.context.newPage();
			await tab2.goto(wiki.url, { waitUntil: 'domcontentloaded' });
			await unlockPrompt(tab2, PASSPHRASE);
			expect(await waitForServiceWorkerControlled(tab2)).toBe(`${wiki.scopeUrl}sw.js`);
			expect(await waitForSyncIdle(tab2)).toBe('synced');

			// Tab 2 should become a follower while Tab 1 holds the leader Web Lock
			await waitForRealtimeState(tab2, ['follower']);

			// Edit a tiddler in Tab 1 and verify Tab 2 receives it immediately via BroadcastChannel
			const tab1Title = 'SameContextBroadcastNote';
			const tab1Text = 'Authoring in Tab 1 propagates to Tab 2 without reload.';
			await putTiddler(deviceA.page, { title: tab1Title, text: tab1Text });
			await waitForTiddlerText(tab2, tab1Title, tab1Text, 10_000);
			expect(await waitForSyncIdle(deviceA.page)).toBe('synced');

			// Close Tab 1 to trigger Web Lock release and leader failover to Tab 2
			await deviceA.page.close();
			await waitForRealtimeState(tab2, ['connected'], 15_000);

			// Edit a new tiddler on Device B and verify Tab 2 (new leader) receives it live
			const failoverTitle = 'PostLeaderFailoverNote';
			const failoverText = 'Received by Tab 2 after assuming SSE leadership from closed Tab 1.';
			await putTiddler(deviceB.page, { title: failoverTitle, text: failoverText });
			expect(await waitForSyncIdle(deviceB.page)).toBe('synced');

			await waitForTiddlerText(tab2, failoverTitle, failoverText, 15_000);
		} finally {
			await closeAll();
		}
	});

	test('enforces header-only SSE auth, reverse-proxy headers, and zero-knowledge frames', async ({ browser, server }) => {
		const wiki = await server.createWiki('realtime-zk-network-audit');
		const contextA = await browser.newContext({ serviceWorkers: 'allow' });
		const contextB = await browser.newContext({ serviceWorkers: 'allow' });

		const sseRequests: CapturedSseRequest[] = [];
		const sseResponses: CapturedSseResponse[] = [];
		const legacyMonitorUrls: string[] = [];

		const isSseUrl = (rawUrl: string): boolean => {
			try {
				return new URL(rawUrl).pathname.endsWith('/api/events');
			} catch {
				return false;
			}
		};

		const isLegacyMonitorUrl = (rawUrl: string): boolean => {
			try {
				const parsed = new URL(rawUrl);
				return parsed.pathname.endsWith('/tid.dly') && parsed.searchParams.get('op') === 'monitor';
			} catch {
				return false;
			}
		};

		const onRequest = (req: Request) => {
			const reqUrl = req.url();
			if (isSseUrl(reqUrl)) {
				sseRequests.push({ url: reqUrl, headers: req.headers() });
			} else if (isLegacyMonitorUrl(reqUrl)) {
				legacyMonitorUrls.push(reqUrl);
			}
		};

		const onResponse = (resp: Response) => {
			const respUrl = resp.url();
			if (isSseUrl(respUrl)) {
				sseResponses.push({
					url: respUrl,
					status: resp.status(),
					headers: resp.headers(),
				});
			}
		};

		contextA.on('request', onRequest);
		contextA.on('response', onResponse);

		const auditAbort = new AbortController();

		try {
			const pageA = await contextA.newPage();
			await unlockFreshWiki(pageA, wiki, PASSPHRASE);
			expect(await waitForServiceWorkerControlled(pageA)).toBe(`${wiki.scopeUrl}sw.js`);
			expect(await waitForSyncIdle(pageA)).toBe('synced');
			await waitForRealtimeState(pageA, ['connected']);

			const pageB = await contextB.newPage();
			await unlockExistingWiki(pageB, wiki, PASSPHRASE);
			expect(await waitForServiceWorkerControlled(pageB)).toBe(`${wiki.scopeUrl}sw.js`);
			expect(await waitForSyncIdle(pageB)).toBe('synced');
			await waitForRealtimeState(pageB, ['connected']);

			// Create a tiddler with distinctive secret plaintext on Device A
			const localSecretTitle = 'TopSecretAuditTitle991';
			const localSecretBody = 'SuperSecretPlaintextBody991';
			await putTiddler(pageA, { title: localSecretTitle, text: localSecretBody });
			expect(await waitForSyncIdle(pageA)).toBe('synced');

			// 1. Assert at least one /api/events SSE request and response were observed
			await expect.poll(() => sseRequests.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
			await expect.poll(() => sseResponses.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
			expect(legacyMonitorUrls).toHaveLength(0);

			// 2. Assert zero auth credentials appear anywhere in SSE request URLs or query strings
			for (const req of sseRequests) {
				const parsed = new URL(req.url);
				expect(parsed.pathname.endsWith('/api/events')).toBe(true);
				expect(parsed.search).toBe('');
				expect(parsed.searchParams.has('token')).toBe(false);
				expect(parsed.searchParams.has('halftoken')).toBe(false);
				expect(parsed.searchParams.has('authcode')).toBe(false);
				expect(parsed.searchParams.has('ticket')).toBe(false);
				expect(req.url).not.toContain(wiki.token);
				expect(req.url).not.toContain(wiki.halftoken);

				const authcodeHeader = req.headers['x-tiddlypwa-authcode'];
				if (authcodeHeader) {
					expect(req.url).not.toContain(authcodeHeader);
				}
			}

			// 3. Assert reverse-proxy SSE response headers
			const okResponse = sseResponses.find((r) => r.status === 200);
			expect(okResponse).toBeDefined();
			expect(okResponse?.headers['content-type']).toContain('text/event-stream');
			expect(okResponse?.headers['cache-control']).toContain('no-cache');
			expect(okResponse?.headers['x-accel-buffering']).toBe('no');

			// 4. Open a direct audit stream with the same header-only credentials to inspect raw SSE frames
			const latestReq = sseRequests[sseRequests.length - 1];
			const auditHeaders: Record<string, string> = {
				accept: 'text/event-stream',
				'x-client-id': 'e2e-zk-audit-observer',
			};
			if (latestReq.headers['x-tiddlypwa-token']) {
				auditHeaders['x-tiddlypwa-token'] = latestReq.headers['x-tiddlypwa-token'];
			}
			if (latestReq.headers['x-tiddlypwa-halftoken']) {
				auditHeaders['x-tiddlypwa-halftoken'] = latestReq.headers['x-tiddlypwa-halftoken'];
			}
			if (latestReq.headers['x-tiddlypwa-authcode']) {
				auditHeaders['x-tiddlypwa-authcode'] = latestReq.headers['x-tiddlypwa-authcode'];
			}
			if (latestReq.headers['x-tiddlypwa-device-id']) {
				auditHeaders['x-tiddlypwa-device-id'] = latestReq.headers['x-tiddlypwa-device-id'];
			}
			if (latestReq.headers['x-tiddlypwa-device-secret']) {
				auditHeaders['x-tiddlypwa-device-secret'] = latestReq.headers['x-tiddlypwa-device-secret'];
			}

			const directResp = await fetch(`${server.baseUrl}/api/events`, {
				method: 'GET',
				headers: auditHeaders,
				signal: auditAbort.signal,
			});
			expect(directResp.status).toBe(200);
			expect(directResp.headers.get('content-type')).toContain('text/event-stream');
			expect(directResp.headers.get('cache-control')).toContain('no-cache');
			expect(directResp.headers.get('x-accel-buffering')).toBe('no');
			expect(directResp.body).not.toBeNull();

			const reader = directResp.body!.getReader();
			const decoder = new TextDecoder();
			let rawStreamText = '';
			let parseRemainder = '';
			const receivedFrames: ParsedSseFrame[] = [];

			const readUntil = async (predicate: () => boolean, timeoutMs: number): Promise<void> => {
				const deadline = Date.now() + timeoutMs;
				while (!predicate()) {
					const remaining = deadline - Date.now();
					if (remaining <= 0) {
						throw new Error(`Timed out waiting for SSE frame. Captured:\n${rawStreamText}`);
					}
					const readPromise = reader.read();
					const timeoutPromise = new Promise<never>((_, reject) =>
						setTimeout(() => reject(new Error('SSE read timeout')), remaining)
					);
					const { value, done } = await Promise.race([readPromise, timeoutPromise]);
					if (done) break;
					const chunk = decoder.decode(value, { stream: true });
					rawStreamText += chunk;
					const parsed = parseSseBuffer(parseRemainder + chunk);
					receivedFrames.push(...parsed.frames);
					parseRemainder = parsed.remainder;
				}
			};

			// Wait for initial connected frame
			await readUntil(() => receivedFrames.some((f) => f.event === 'connected'), 10_000);

			// Push a secret edit from Device B and capture the resulting live sync frame
			const remoteSecretTitle = 'RemoteSecretTitle882';
			const remoteSecretBody = 'RemoteSecretBody882';
			await putTiddler(pageB, { title: remoteSecretTitle, text: remoteSecretBody });
			expect(await waitForSyncIdle(pageB)).toBe('synced');

			await readUntil(() => receivedFrames.some((f) => f.event === 'sync'), 10_000);
			auditAbort.abort();

			// Device A should also have received the remote secret tiddler automatically via SSE
			await waitForTiddlerText(pageA, remoteSecretTitle, remoteSecretBody, 15_000);

			// Verify zero plaintext or credential leakage anywhere in captured SSE stream
			const forbiddenSecrets = [
				localSecretTitle,
				localSecretBody,
				remoteSecretTitle,
				remoteSecretBody,
				wiki.token,
				wiki.halftoken,
				...(auditHeaders['x-tiddlypwa-authcode'] ? [auditHeaders['x-tiddlypwa-authcode']] : []),
			];
			for (const secret of forbiddenSecrets) {
				expect(rawStreamText).not.toContain(secret);
			}

			// Verify strict schema of connected and sync frames (opaque rev/origin only)
			const connectedFrame = receivedFrames.find((f) => f.event === 'connected');
			expect(connectedFrame).toBeDefined();
			const connectedPayload = JSON.parse(connectedFrame!.data) as Record<string, unknown>;
			expect(Object.keys(connectedPayload).sort()).toEqual(['rev']);
			expect(typeof connectedPayload.rev).toBe('number');

			const syncFrame = receivedFrames.find((f) => f.event === 'sync');
			expect(syncFrame).toBeDefined();
			const syncPayload = JSON.parse(syncFrame!.data) as Record<string, unknown>;
			expect(Object.keys(syncPayload).sort()).toEqual(['origin', 'rev']);
			expect(typeof syncPayload.rev).toBe('number');
			expect(typeof syncPayload.origin).toBe('string');
		} finally {
			auditAbort.abort();
			contextA.off('request', onRequest);
			contextA.off('response', onResponse);
			await Promise.allSettled([contextA.close(), contextB.close()]);
		}
	});
});
