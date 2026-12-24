import { ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import type { Page } from '@playwright/test';
import { DEFAULT_REPO_ROOT, ensureDefaultAppBuilt } from './build.ts';

// Deterministic Argon2id credentials generated with server/hash-admin-password.ts (argon2ian)
export const TEST_ADMIN_PASSWORD = 'tiddlypwa-e2e-admin-password';
export const TEST_ADMIN_SALT = 'dGlkZGx5cHdhLWUyZS1hZG1pbi1zYWx0LTAxMjM0NTY';
export const TEST_ADMIN_HASH = '3Baw0uplpPBQDIFmBYTVbsuVYuboLKVUlnf0wP-63PQ';

export interface ProvisionedWiki {
	token: string;
	halftoken: string;
	/** Base wiki URL without query token, e.g. http://localhost:<port>/<halftoken>/app.html */
	url: string;
	/** Wiki URL with ?token=<token> pre-filled for initial unlock */
	urlWithToken: string;
	/** Service Worker scope URL, e.g. http://localhost:<port>/<halftoken>/ */
	scopeUrl: string;
	/** Sync API endpoint URL, e.g. http://localhost:<port>/tid.dly */
	syncEndpointUrl: string;
	/** Explicit 127.0.0.1 URL for loopback IP regression tests */
	loopbackIpUrl: string;
	/** Explicit 127.0.0.1 URL with ?token=<token> */
	loopbackIpUrlWithToken: string;
	/** Mints a single-use pairing ticket for enrolling an additional device on this wiki. */
	mintPairingTicket(): Promise<string>;
}

export interface TestServerOptions {
	repoRoot?: string;
	adminPassword?: string;
	adminPasswordSalt?: string;
	adminPasswordHash?: string;
	/**
	 * When true, interposes a lightweight Node TCP proxy in front of the Deno server
	 * supporting `setNetworkCut(true/false)` (which breaks even WebKit SW fetches & SSE)
	 * and HTTP request counting.
	 */
	enableFaultProxy?: boolean;
	schedulerIntervalMs?: number;
	startupTimeoutMs?: number;
	ensureBuild?: boolean;
	env?: Record<string, string>;
}

export interface WikiListEntry {
	token: string;
	note?: string;
	salt?: string;
	hasAuthcode?: number;
}

export interface DeployCustomAppOptions {
	appHtmlTransform?: (html: string) => string;
	swJsTransform?: (swJs: string) => string;
}

export interface TestServer {
	readonly baseUrl: string;
	readonly loopbackIpUrl: string;
	readonly port: number;
	readonly dbPath: string;
	readonly tempDir: string;
	readonly adminPassword: string;
	adminApi<T = Record<string, unknown>>(
		op: string,
		payload?: Record<string, unknown>,
	): Promise<{ status: number; body: T }>;
	createWiki(note?: string): Promise<ProvisionedWiki>;
	createPairingTicket(token: string): Promise<string>;
	reauthWiki(token: string): Promise<void>;
	reauthWikiWithTicket(token: string): Promise<string>;
	deleteWiki(token: string): Promise<void>;
	listWikis(): Promise<WikiListEntry[]>;
	/** Cuts or restores all TCP traffic through the fault proxy (requires `enableFaultProxy: true`). */
	setNetworkCut(cut: boolean): void;
	/** Total HTTP request lines observed by the fault proxy. */
	getRequestCount(): number;
	/** HTTP GET requests for `app.html` observed by the fault proxy. */
	getAppHtmlRequestCount(): number;
	resetRequestCounters(): void;
	/**
	 * Restarts the test server with a modified `default_app` bundle (`app.html` and/or `sw.js`)
	 * to simulate a server shell or Service Worker update.
	 */
	deployCustomAppUpdate(
		page: Page,
		wiki: ProvisionedWiki,
		options: DeployCustomAppOptions,
	): Promise<void>;
	stop(): Promise<void>;
	getLogs(): string;
}

function findFreePort(host = '127.0.0.1'): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.unref();
		srv.on('error', reject);
		srv.listen(0, host, () => {
			const addr = srv.address();
			if (!addr || typeof addr === 'string') {
				srv.close();
				reject(new Error('Failed to allocate ephemeral port'));
				return;
			}
			const { port } = addr;
			srv.close((err) => {
				if (err) reject(err);
				else resolve(port);
			});
		});
	});
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve(true);
	}
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			child.off('exit', onExit);
			resolve(false);
		}, timeoutMs);
		const onExit = () => {
			clearTimeout(timer);
			resolve(true);
		};
		child.once('exit', onExit);
	});
}

async function waitForHealthz(
	baseUrl: string,
	child: ChildProcess,
	timeoutMs: number,
	getLogs: () => string,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastErr = '';
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) {
			throw new Error(
				`Test server exited before becoming ready (code=${child.exitCode}, signal=${child.signalCode}).\nLogs:\n${getLogs()}`,
			);
		}
		try {
			const resp = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(1000) });
			if (resp.ok) {
				const data = (await resp.json()) as { ok?: boolean };
				if (data?.ok === true) return;
			}
			lastErr = `HTTP ${resp.status}`;
		} catch (e) {
			lastErr = e instanceof Error ? e.message : String(e);
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(
		`Test server did not become ready at ${baseUrl}/healthz within ${timeoutMs}ms (last error: ${lastErr}).\nLogs:\n${getLogs()}`,
	);
}

interface TcpFaultProxy {
	port: number;
	setNetworkCut(cut: boolean): void;
	getRequestCount(): number;
	getAppHtmlRequestCount(): number;
	resetCounters(): void;
	close(): Promise<void>;
}

async function startTcpFaultProxy(backendPort: number): Promise<TcpFaultProxy> {
	let networkCut = false;
	let requestCount = 0;
	let appHtmlRequestCount = 0;
	const sockets = new Set<net.Socket>();

	const server = net.createServer((clientSock) => {
		if (networkCut) {
			clientSock.destroy();
			return;
		}
		sockets.add(clientSock);
		const upstreamSock = net.connect(backendPort, '127.0.0.1');
		sockets.add(upstreamSock);

		const cleanup = () => {
			sockets.delete(clientSock);
			sockets.delete(upstreamSock);
			clientSock.destroy();
			upstreamSock.destroy();
		};

		clientSock.on('data', (chunk: Buffer) => {
			const text = chunk.toString('latin1');
			const matches = text.match(/(?:^|\r\n)(?:GET|POST|PUT|DELETE|HEAD|OPTIONS) ([^\s]+) HTTP\/1\.[01]/g);
			if (matches) {
				requestCount += matches.length;
				for (const m of matches) {
					if (/GET [^\s]*app\.html(?:\?[^\s]*)? HTTP\/1\.[01]/.test(m)) {
						appHtmlRequestCount += 1;
					}
				}
			}
		});

		clientSock.on('error', cleanup);
		upstreamSock.on('error', cleanup);
		clientSock.on('close', cleanup);
		upstreamSock.on('close', cleanup);

		clientSock.pipe(upstreamSock);
		upstreamSock.pipe(clientSock);
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});

	const addr = server.address();
	if (!addr || typeof addr === 'string') {
		server.close();
		throw new Error('Failed to bind TCP fault proxy');
	}

	return {
		port: addr.port,
		setNetworkCut(cut: boolean) {
			networkCut = cut;
			if (cut) {
				for (const sock of Array.from(sockets)) {
					sock.destroy();
				}
				sockets.clear();
			}
		},
		getRequestCount: () => requestCount,
		getAppHtmlRequestCount: () => appHtmlRequestCount,
		resetCounters() {
			requestCount = 0;
			appHtmlRequestCount = 0;
		},
		async close() {
			networkCut = true;
			for (const sock of Array.from(sockets)) {
				sock.destroy();
			}
			sockets.clear();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

type TestServerCreatedListener = (server: TestServer) => void;
const testServerCreatedListeners = new Set<TestServerCreatedListener>();

/**
 * Registers a listener invoked whenever `startTestServer()` finishes booting a server.
 * Returns an unsubscribe callback. Used by the `diagnostics` fixture so manually started
 * servers are also scanned for stderr errors on test teardown.
 */
export function onTestServerStarted(listener: TestServerCreatedListener): () => void {
	testServerCreatedListeners.add(listener);
	return () => {
		testServerCreatedListeners.delete(listener);
	};
}

/**
 * Spawns a live TiddlyPWA Deno server on an ephemeral 127.0.0.1 port with an isolated
 * temp SQLite DB and deterministic admin credentials. Always call `server.stop()` on teardown.
 */
export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
	const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
	if (options.ensureBuild !== false) {
		await ensureDefaultAppBuilt({ repoRoot });
	}

	const adminPassword = options.adminPassword ?? TEST_ADMIN_PASSWORD;
	const adminPasswordSalt = options.adminPasswordSalt ?? TEST_ADMIN_SALT;
	const adminPasswordHash = options.adminPasswordHash ?? TEST_ADMIN_HASH;
	const startupTimeoutMs = options.startupTimeoutMs ?? 15_000;

	const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tiddlypwa-e2e-'));
	const dbPath = path.join(tempDir, 'tiddly.db');
	const backendPort = await findFreePort('127.0.0.1');
	const backendBaseUrl = `http://127.0.0.1:${backendPort}`;

	const logLines: string[] = [];
	const pushLog = (prefix: string, chunk: Buffer) => {
		const text = chunk.toString('utf8');
		for (const line of text.split(/\r?\n/)) {
			if (!line) continue;
			logLines.push(`${prefix}${line}`);
			if (logLines.length > 1000) {
				// Evict oldest stdout line first so [stderr] errors are never lost to noisy stdout.
				const oldestStdoutIdx = logLines.findIndex((l) => !l.startsWith('[stderr] '));
				logLines.splice(oldestStdoutIdx >= 0 ? oldestStdoutIdx : 0, 1);
			}
		}
	};
	const getLogs = () => logLines.join('\n');

	const spawnBackend = (defaultAppDir?: string): ChildProcess => {
		const proc = spawn('deno', ['run', '-A', 'server/run.ts'], {
			cwd: repoRoot,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: {
				...process.env,
				HOST: '127.0.0.1',
				PORT: String(backendPort),
				DB_PATH: dbPath,
				ADMIN_PASSWORD_SALT: adminPasswordSalt,
				ADMIN_PASSWORD_HASH: adminPasswordHash,
				SCHEDULER_INTERVAL_MS: String(options.schedulerIntervalMs ?? 60_000),
				...(defaultAppDir ? { DEFAULT_APP_DIR: defaultAppDir } : {}),
				...options.env,
			},
		});
		proc.stdout?.on('data', (chunk: Buffer) => pushLog('[stdout] ', chunk));
		proc.stderr?.on('data', (chunk: Buffer) => pushLog('[stderr] ', chunk));
		return proc;
	};

	let child = spawnBackend();

	let proxy: TcpFaultProxy | null = null;
	let stopped = false;
	const onProcessExit = () => {
		if (!stopped && child.exitCode === null && child.signalCode === null) {
			try {
				child.kill('SIGKILL');
			} catch {
				// ignore
			}
		}
	};
	process.once('exit', onProcessExit);

	const stop = async (): Promise<void> => {
		if (stopped) return;
		stopped = true;
		process.off('exit', onProcessExit);
		try {
			if (proxy) {
				await proxy.close();
				proxy = null;
			}
			if (child.exitCode === null && child.signalCode === null) {
				child.kill('SIGTERM');
				const exitedGracefully = await waitForExit(child, 5000);
				if (!exitedGracefully && child.exitCode === null && child.signalCode === null) {
					child.kill('SIGKILL');
					await waitForExit(child, 2000);
				}
			}
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	};

	let publicPort = backendPort;
	try {
		await waitForHealthz(backendBaseUrl, child, startupTimeoutMs, getLogs);
		if (options.enableFaultProxy) {
			proxy = await startTcpFaultProxy(backendPort);
			publicPort = proxy.port;
		}
		// Verify `http://localhost:${publicPort}` resolves cleanly (fail fast on loopback quirks)
		await waitForHealthz(`http://localhost:${publicPort}`, child, 5_000, getLogs);
	} catch (err) {
		await stop();
		throw err;
	}

	const baseUrl = `http://localhost:${publicPort}`;
	const loopbackIpUrl = `http://127.0.0.1:${publicPort}`;

	const adminApi = async <T = Record<string, unknown>>(
		op: string,
		payload: Record<string, unknown> = {},
	): Promise<{ status: number; body: T }> => {
		const resp = await fetch(`${backendBaseUrl}/api/admin/rpc`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				tiddlypwa: 1,
				op,
				atoken: adminPassword,
				...payload,
			}),
		});
		const body = (await resp.json().catch(() => ({}))) as T;
		return { status: resp.status, body };
	};

	const createWiki = async (note?: string): Promise<ProvisionedWiki> => {
		const payload: Record<string, unknown> = {};
		if (note !== undefined) payload.note = note;
		const { status, body } = await adminApi<{ token?: string; error?: string }>('create', payload);
		if (status !== 201 || !body.token) {
			throw new Error(`Failed to create wiki: status=${status}, body=${JSON.stringify(body)}`);
		}
		const token = body.token;
		const halftoken = token.slice(0, Math.floor(token.length / 2));
		const scopeUrl = `${baseUrl}/${halftoken}/`;
		const url = `${scopeUrl}app.html`;
		const urlWithToken = `${url}?token=${encodeURIComponent(token)}`;
		const ipUrl = `${loopbackIpUrl}/${halftoken}/app.html`;
		return {
			token,
			halftoken,
			url,
			urlWithToken,
			scopeUrl,
			syncEndpointUrl: `${baseUrl}/tid.dly`,
			loopbackIpUrl: ipUrl,
			loopbackIpUrlWithToken: `${ipUrl}?token=${encodeURIComponent(token)}`,
			mintPairingTicket: () => createPairingTicket(token),
		};
	};

	const createPairingTicket = async (token: string): Promise<string> => {
		const { status, body } = await adminApi<{ ticket?: string; error?: string }>('admin_pairing_ticket', { token });
		if (status !== 200 || !body.ticket) {
			throw new Error(`Failed to mint pairing ticket: status=${status}, body=${JSON.stringify(body)}`);
		}
		return body.ticket;
	};

	const reauthWiki = async (token: string): Promise<void> => {
		const { status, body } = await adminApi<{ ticket?: string; expiresAt?: number; error?: string }>('reauth', {
			token,
		});
		if (status !== 200) {
			throw new Error(`Failed to reauth wiki: status=${status}, body=${JSON.stringify(body)}`);
		}
	};

	const reauthWikiWithTicket = async (token: string): Promise<string> => {
		const { status, body } = await adminApi<{ ticket?: string; expiresAt?: number; error?: string }>('reauth', {
			token,
		});
		if (status !== 200 || !body.ticket) {
			throw new Error(`Failed to reauth wiki with ticket: status=${status}, body=${JSON.stringify(body)}`);
		}
		return body.ticket;
	};

	const deleteWiki = async (token: string): Promise<void> => {
		const { status, body } = await adminApi<{ error?: string }>('delete', { token });
		if (status !== 200) {
			throw new Error(`Failed to delete wiki: status=${status}, body=${JSON.stringify(body)}`);
		}
	};

	const listWikis = async (): Promise<WikiListEntry[]> => {
		const { status, body } = await adminApi<{
			wikis?: WikiListEntry[];
			error?: string;
		}>('list');
		if (status !== 200 || !Array.isArray(body.wikis)) {
			throw new Error(`Failed to list wikis: status=${status}, body=${JSON.stringify(body)}`);
		}
		return body.wikis;
	};

	let customAppUpdateCounter = 0;
	const deployCustomAppUpdate = async (
		_page: Page,
		wiki: ProvisionedWiki,
		deployOptions: DeployCustomAppOptions,
	): Promise<void> => {
		if (!deployOptions.appHtmlTransform && !deployOptions.swJsTransform) {
			throw new Error('deployCustomAppUpdate requires at least appHtmlTransform or swJsTransform');
		}
		const srcDir = path.join(repoRoot, 'server', 'default_app');
		const nextDir = path.join(tempDir, `default_app_${++customAppUpdateCounter}`);
		await mkdir(nextDir, { recursive: true });
		for (const name of ['app.html', 'sw.js']) {
			await copyFile(path.join(srcDir, `${name}.br`), path.join(nextDir, `${name}.br`));
			await copyFile(path.join(srcDir, `${name}.meta.json`), path.join(nextDir, `${name}.meta.json`));
		}
		const rewriteAsset = async (name: 'app.html' | 'sw.js', transform: (s: string) => string) => {
			const resp = await fetch(`${backendBaseUrl}/${wiki.halftoken}/${name}`);
			if (!resp.ok) throw new Error(`Failed to fetch current ${name}: HTTP ${resp.status}`);
			const curText = await resp.text();
			const nextText = transform(curText);
			const nextBytes = Buffer.from(nextText, 'utf-8');
			const compressed = brotliCompressSync(nextBytes);
			const etag = createHash('sha1').update(nextBytes).digest('base64url');
			const metaPath = path.join(nextDir, `${name}.meta.json`);
			const meta = JSON.parse(await readFile(metaPath, 'utf-8')) as Record<string, unknown>;
			meta.etag = etag;
			meta.rawsize = nextBytes.byteLength;
			await writeFile(path.join(nextDir, `${name}.br`), compressed);
			await writeFile(metaPath, JSON.stringify(meta, null, 2));
		};
		if (deployOptions.appHtmlTransform) {
			await rewriteAsset('app.html', deployOptions.appHtmlTransform);
		}
		if (deployOptions.swJsTransform) {
			await rewriteAsset('sw.js', deployOptions.swJsTransform);
		}
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
			const exited = await waitForExit(child, 5000);
			if (!exited && child.exitCode === null && child.signalCode === null) {
				child.kill('SIGKILL');
				await waitForExit(child, 2000);
			}
		}
		child = spawnBackend(nextDir);
		await waitForHealthz(backendBaseUrl, child, startupTimeoutMs, getLogs);
	};

	const handle: TestServer = {
		baseUrl,
		loopbackIpUrl,
		port: publicPort,
		dbPath,
		tempDir,
		adminPassword,
		adminApi,
		createWiki,
		createPairingTicket,
		reauthWiki,
		reauthWikiWithTicket,
		deleteWiki,
		listWikis,
		setNetworkCut(cut: boolean) {
			if (!proxy) {
				throw new Error('setNetworkCut requires startTestServer({ enableFaultProxy: true })');
			}
			proxy.setNetworkCut(cut);
		},
		getRequestCount() {
			return proxy ? proxy.getRequestCount() : 0;
		},
		getAppHtmlRequestCount() {
			return proxy ? proxy.getAppHtmlRequestCount() : 0;
		},
		resetRequestCounters() {
			proxy?.resetCounters();
		},
		deployCustomAppUpdate,
		stop,
		getLogs,
	};

	for (const listener of Array.from(testServerCreatedListeners)) {
		listener(handle);
	}

	return handle;
}
