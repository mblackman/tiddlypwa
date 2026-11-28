import { ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_REPO_ROOT, ensureDefaultAppBuilt } from './build.ts';

// Deterministic Argon2id credentials generated with server/hash-admin-password.ts (argon2ian)
export const TEST_ADMIN_PASSWORD = 'tiddlypwa-e2e-admin-password';
export const TEST_ADMIN_SALT = 'dGlkZGx5cHdhLWUyZS1hZG1pbi1zYWx0LTAxMjM0NTY';
export const TEST_ADMIN_HASH = '3Baw0uplpPBQDIFmBYTVbsuVYuboLKVUlnf0wP-63PQ';

export interface ProvisionedWiki {
	token: string;
	halftoken: string;
	/** Base wiki URL without query token, e.g. http://127.0.0.1:<port>/<halftoken>/app.html */
	url: string;
	/** Wiki URL with ?token=<token> pre-filled for initial unlock */
	urlWithToken: string;
	/** Service Worker scope URL, e.g. http://127.0.0.1:<port>/<halftoken>/ */
	scopeUrl: string;
	/** Sync API endpoint URL, e.g. http://127.0.0.1:<port>/tid.dly */
	syncEndpointUrl: string;
}

export interface TestServerOptions {
	repoRoot?: string;
	adminPassword?: string;
	adminPasswordSalt?: string;
	adminPasswordHash?: string;
	allowCustomAppUpload?: boolean;
	schedulerIntervalMs?: number;
	startupTimeoutMs?: number;
	ensureBuild?: boolean;
	env?: Record<string, string>;
}

export interface TestServer {
	readonly baseUrl: string;
	readonly port: number;
	readonly dbPath: string;
	readonly tempDir: string;
	readonly adminPassword: string;
	adminApi<T = Record<string, unknown>>(
		op: string,
		payload?: Record<string, unknown>,
	): Promise<{ status: number; body: T }>;
	createWiki(note?: string): Promise<ProvisionedWiki>;
	reauthWiki(token: string): Promise<void>;
	deleteWiki(token: string): Promise<void>;
	listWikis(): Promise<Array<{ token: string; note?: string; salt?: string; authcode?: string }>>;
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
	const port = await findFreePort('127.0.0.1');
	const baseUrl = `http://127.0.0.1:${port}`;

	const logLines: string[] = [];
	const pushLog = (prefix: string, chunk: Buffer) => {
		const text = chunk.toString('utf8');
		for (const line of text.split(/\r?\n/)) {
			if (!line) continue;
			logLines.push(`${prefix}${line}`);
			if (logLines.length > 200) logLines.shift();
		}
	};
	const getLogs = () => logLines.join('\n');

	const child = spawn('deno', ['run', '-A', 'server/run.ts'], {
		cwd: repoRoot,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			HOST: '127.0.0.1',
			PORT: String(port),
			DB_PATH: dbPath,
			ADMIN_PASSWORD_SALT: adminPasswordSalt,
			ADMIN_PASSWORD_HASH: adminPasswordHash,
			SCHEDULER_INTERVAL_MS: String(options.schedulerIntervalMs ?? 60_000),
			ALLOW_CUSTOM_APP_UPLOAD: options.allowCustomAppUpload ? 'true' : 'false',
			...options.env,
		},
	});

	child.stdout?.on('data', (chunk: Buffer) => pushLog('[stdout] ', chunk));
	child.stderr?.on('data', (chunk: Buffer) => pushLog('[stderr] ', chunk));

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

	try {
		await waitForHealthz(baseUrl, child, startupTimeoutMs, getLogs);
	} catch (err) {
		await stop();
		throw err;
	}

	const adminApi = async <T = Record<string, unknown>>(
		op: string,
		payload: Record<string, unknown> = {},
	): Promise<{ status: number; body: T }> => {
		const resp = await fetch(`${baseUrl}/tid.dly`, {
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
		return {
			token,
			halftoken,
			url,
			urlWithToken,
			scopeUrl,
			syncEndpointUrl: `${baseUrl}/tid.dly`,
		};
	};

	const reauthWiki = async (token: string): Promise<void> => {
		const { status, body } = await adminApi<{ error?: string }>('reauth', { token });
		if (status !== 200) {
			throw new Error(`Failed to reauth wiki: status=${status}, body=${JSON.stringify(body)}`);
		}
	};

	const deleteWiki = async (token: string): Promise<void> => {
		const { status, body } = await adminApi<{ error?: string }>('delete', { token });
		if (status !== 200) {
			throw new Error(`Failed to delete wiki: status=${status}, body=${JSON.stringify(body)}`);
		}
	};

	const listWikis = async (): Promise<
		Array<{ token: string; note?: string; salt?: string; authcode?: string }>
	> => {
		const { status, body } = await adminApi<{
			wikis?: Array<{ token: string; note?: string; salt?: string; authcode?: string }>;
			error?: string;
		}>('list');
		if (status !== 200 || !Array.isArray(body.wikis)) {
			throw new Error(`Failed to list wikis: status=${status}, body=${JSON.stringify(body)}`);
		}
		return body.wikis;
	};

	return {
		baseUrl,
		port,
		dbPath,
		tempDir,
		adminPassword,
		adminApi,
		createWiki,
		reauthWiki,
		deleteWiki,
		listWikis,
		stop,
		getLogs,
	};
}
