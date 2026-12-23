import * as dotenv from '@std/dotenv';
import { parseArgs } from '@std/cli/parse-args';
import { decodeBase64Url } from '@std/encoding/base64url';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
import { clampProxyHops, normalizeAdminHost } from './proxy.ts';
import { startSchedulerLoop } from './scheduler.ts';
import { isOpsSubcommand, runCliOps } from './cli_ops.ts';

export interface ListenArgs {
	dotenv?: boolean;
	adminpwhash?: string;
	adminpwsalt?: string;
	basepath?: string;
	vapidsubject?: string;
	db?: string;
	corsorigin?: string;
	schedulerinterval?: string | number;
	socket?: string;
	port?: string | number;
	host?: string;
	basetemplate?: string;
	trustproxy?: boolean | string;
	'no-trustproxy'?: boolean;
	trustproxyhops?: string | number;
	adminhost?: string;
	maxbodybytes?: string | number;
	maxsseperwiki?: string | number;
	maxssetotal?: string | number;
	defaultappdir?: string;
}

export interface ResolvedListenConfig {
	basepath: string;
	vapidSubject: string;
	dbPath: string;
	trustProxy: boolean;
	trustProxyHops: number;
	adminHost: string | null;
	maxBodyBytes: number | undefined;
	maxSsePerWiki: number | undefined;
	maxSseTotal: number | undefined;
	corsOrigin: string | undefined;
	defaultAppDir: string;
	baseTemplatePath: string | undefined;
	schedulerIntervalMs: number;
	socketPath: string | undefined;
	port: number;
	hostname: string | undefined;
}

function parseBoolOption(
	argVal: boolean | string | undefined,
	negatedFlag: boolean | undefined,
	envVal: string | undefined,
): boolean {
	if (negatedFlag === true) return false;
	if (typeof argVal === 'boolean') return argVal;
	if (typeof argVal === 'string') {
		const v = argVal.trim().toLowerCase();
		return v === 'true' || v === '1';
	}
	if (typeof envVal === 'string') {
		const v = envVal.trim().toLowerCase();
		return v === 'true' || v === '1';
	}
	return false;
}

function parsePositiveNumber(raw: string | number | undefined): number | undefined {
	if (raw === undefined || raw === null) return undefined;
	const s = typeof raw === 'string' ? raw.trim() : raw;
	if (s === '') return undefined;
	const n = Number(s);
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parsePositiveInt(raw: string | number | undefined): number | undefined {
	const n = parsePositiveNumber(raw);
	return n !== undefined ? Math.floor(n) : undefined;
}

function asTrimmedString(val: unknown): string {
	if (val === undefined || val === null) return '';
	return String(val).trim();
}

export function resolveListenConfig(
	args: ListenArgs,
	envvar: (name: string) => string | undefined,
): ResolvedListenConfig {
	const basepath = args.basepath !== undefined ? String(args.basepath) : (envvar('BASE_PATH') ?? '');
	const vapidSubject = args.vapidsubject !== undefined
		? String(args.vapidsubject)
		: (envvar('VAPID_SUBJECT') ?? 'mailto:noreply@example.com');
	const dbPath = args.db !== undefined ? String(args.db) : (envvar('DB_PATH') ?? '.data/tiddly.db');
	const trustProxy = parseBoolOption(args.trustproxy, args['no-trustproxy'], envvar('TRUST_PROXY'));
	const rawHops = args.trustproxyhops ?? envvar('TRUST_PROXY_HOPS');
	const parsedHops = parsePositiveInt(rawHops);
	const trustProxyHops = clampProxyHops(parsedHops ?? 1);

	const rawAdminHost = asTrimmedString(args.adminhost ?? envvar('ADMIN_HOST'));
	let adminHost: string | null = null;
	if (rawAdminHost) {
		const normalized = normalizeAdminHost(rawAdminHost);
		if (!normalized) {
			throw new Error(
				`Invalid ADMIN_HOST (${rawAdminHost}). Must be a valid hostname (e.g. admin.example.com or localhost).`,
			);
		}
		adminHost = normalized;
	}

	const maxBodyBytes = parsePositiveNumber(args.maxbodybytes ?? envvar('MAX_BODY_BYTES'));
	const maxSsePerWiki = parsePositiveInt(args.maxsseperwiki ?? envvar('MAX_SSE_PER_WIKI'));
	const maxSseTotal = parsePositiveInt(args.maxssetotal ?? envvar('MAX_SSE_TOTAL'));
	const corsOrigin = args.corsorigin !== undefined ? String(args.corsorigin) : envvar('CORS_ORIGIN');
	const defaultAppDir = asTrimmedString(args.defaultappdir ?? envvar('DEFAULT_APP_DIR')) || 'server/default_app';
	const baseTemplatePath = asTrimmedString(args.basetemplate ?? envvar('BASE_TEMPLATE_PATH')) || undefined;
	const schedulerIntervalMs = Number(args.schedulerinterval ?? envvar('SCHEDULER_INTERVAL_MS') ?? 30_000);
	const socketPath = args.socket !== undefined ? String(args.socket) : envvar('SOCKET');
	const port = Number(args.port ?? envvar('PORT') ?? 8000);
	const hostname = args.host !== undefined ? String(args.host) : envvar('HOST');

	return {
		basepath,
		vapidSubject,
		dbPath,
		trustProxy,
		trustProxyHops,
		adminHost,
		maxBodyBytes,
		maxSsePerWiki,
		maxSseTotal,
		corsOrigin,
		defaultAppDir,
		baseTemplatePath,
		schedulerIntervalMs,
		socketPath,
		port,
		hostname,
	};
}

export async function listen(args: ListenArgs) {
	const denv = args.dotenv ? await dotenv.load() : {};
	const envvar = (name: string) => Deno.env.get(name) ?? denv[name];
	const adminpwhash = (args.adminpwhash ?? envvar('ADMIN_PASSWORD_HASH'))?.trim();
	const adminpwsalt = (args.adminpwsalt ?? envvar('ADMIN_PASSWORD_SALT'))?.trim();
	if (!adminpwhash || !adminpwsalt) {
		console.error('Error: ADMIN_PASSWORD_HASH and ADMIN_PASSWORD_SALT must be configured.');
		console.error('Generate them using: deno run --allow-env server/hash-admin-password.ts');
		Deno.exit(1);
	}
	let saltBytes: Uint8Array;
	let hashBytes: Uint8Array;
	try {
		saltBytes = decodeBase64Url(adminpwsalt);
		hashBytes = decodeBase64Url(adminpwhash);
	} catch (_e) {
		console.error('Error: ADMIN_PASSWORD_HASH and ADMIN_PASSWORD_SALT must be valid Base64URL.');
		Deno.exit(1);
	}
	if (saltBytes.byteLength < 16 || (hashBytes.byteLength !== 32 && hashBytes.byteLength !== 64)) {
		console.error(
			'Error: ADMIN_PASSWORD_SALT must decode to >= 16 bytes and ADMIN_PASSWORD_HASH to 32 or 64 bytes.',
		);
		Deno.exit(1);
	}
	let config: ResolvedListenConfig;
	try {
		config = resolveListenConfig(args, envvar);
	} catch (err) {
		console.error(`Error: ${(err as Error).message}`);
		Deno.exit(1);
	}
	const {
		basepath,
		vapidSubject,
		dbPath,
		trustProxy,
		trustProxyHops,
		adminHost,
		maxBodyBytes,
		maxSsePerWiki,
		maxSseTotal,
		corsOrigin,
		defaultAppDir,
		baseTemplatePath,
		schedulerIntervalMs,
		socketPath,
		port,
		hostname,
	} = config;
	const lastSlash = dbPath.lastIndexOf('/');
	if (lastSlash > 0) {
		try {
			Deno.mkdirSync(dbPath.slice(0, lastSlash), { recursive: true });
		} catch (_e) {
			// directory may already exist or cannot be created
		}
	}
	const db = new SQLiteDatastore(dbPath);
	const app = new TiddlyPWASyncApp(db, adminpwsalt, adminpwhash, basepath, vapidSubject, {
		trustProxy,
		trustProxyHops,
		adminHost,
		maxBodyBytes,
		corsOrigin,
		maxSsePerWiki,
		maxSseTotal,
	});
	await app.ensureVapidKeys();
	await app.loadDefaultApp(defaultAppDir);
	if (baseTemplatePath) {
		try {
			await app.loadEnvBaseTemplate(baseTemplatePath);
			console.log(
				`Loaded environment base template from ${baseTemplatePath} (${
					app.envBaseTemplate?.tiddler_count ?? 0
				} tiddlers, ${app.envBaseTemplate?.plugin_count ?? 0} plugins)`,
			);
		} catch (err) {
			console.error(`Error: Failed to load BASE_TEMPLATE_PATH (${baseTemplatePath}):`, err);
			Deno.exit(1);
		}
	}
	const scheduler = startSchedulerLoop(app, schedulerIntervalMs);

	if (socketPath) {
		try {
			await Deno.remove(socketPath);
		} catch (e) {
			if (!(e instanceof Deno.errors.NotFound)) throw e;
		}
		console.log('Listening on socket:', socketPath);
	} else {
		console.log(`Listening on http://${hostname ?? '0.0.0.0'}:${port}`);
	}

	const serveAbort = new AbortController();
	const server = socketPath
		? Deno.serve({ path: socketPath, signal: serveAbort.signal }, (req, info) => app.handle(req, info))
		: Deno.serve({ port, hostname, signal: serveAbort.signal }, (req, info) => app.handle(req, info));

	let shuttingDown = false;
	const onSignal = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		Deno.removeSignalListener('SIGTERM', onSignal);
		Deno.removeSignalListener('SIGINT', onSignal);
		scheduler.stop();
		app.shutdown();
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			server.shutdown().catch(() => {}),
			new Promise<void>((resolve) => {
				drainTimer = setTimeout(() => {
					serveAbort.abort();
					resolve();
				}, 5000);
			}),
		]);
		if (drainTimer !== undefined) clearTimeout(drainTimer);
		app.db.checkpointAndClose();
		if (socketPath) {
			try {
				await Deno.remove(socketPath);
			} catch (_e) {
				// ignore if already removed
			}
		}
		Deno.exit(0);
	};

	Deno.addSignalListener('SIGTERM', onSignal);
	Deno.addSignalListener('SIGINT', onSignal);
	try {
		await server.finished;
	} finally {
		Deno.removeSignalListener('SIGTERM', onSignal);
		Deno.removeSignalListener('SIGINT', onSignal);
		if (!shuttingDown) {
			scheduler.stop();
			app.shutdown();
			app.db.checkpointAndClose();
		}
	}
}

if (import.meta.main) {
	if (isOpsSubcommand(Deno.args[0])) {
		Deno.exit(await runCliOps(Deno.args));
	}
	await listen(
		parseArgs(Deno.args, {
			string: [
				'adminpwhash',
				'adminpwsalt',
				'basepath',
				'vapidsubject',
				'db',
				'corsorigin',
				'socket',
				'host',
				'basetemplate',
				'adminhost',
				'defaultappdir',
			],
		}),
	);
}
