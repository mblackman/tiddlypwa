import * as dotenv from '@std/dotenv';
import { parseArgs } from '@std/cli/parse-args';
import { decodeBase64Url } from '@std/encoding/base64url';
import { SQLiteDatastore } from './sqlite.ts';
import { TiddlyPWASyncApp } from './app.ts';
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
	const basepath = args.basepath ?? envvar('BASE_PATH') ?? '';
	const vapidSubject = args.vapidsubject ?? envvar('VAPID_SUBJECT') ?? 'mailto:noreply@example.com';
	const dbPath = args.db ?? envvar('DB_PATH') ?? '.data/tiddly.db';
	const lastSlash = dbPath.lastIndexOf('/');
	if (lastSlash > 0) {
		try {
			Deno.mkdirSync(dbPath.slice(0, lastSlash), { recursive: true });
		} catch (_e) {
			// directory may already exist or cannot be created
		}
	}
	const trustProxy = envvar('TRUST_PROXY') === 'true';
	const maxBodyEnv = envvar('MAX_BODY_BYTES');
	const maxBodyBytes = maxBodyEnv !== undefined && Number.isFinite(Number(maxBodyEnv)) && Number(maxBodyEnv) > 0
		? Number(maxBodyEnv)
		: undefined;
	const maxSsePerWikiEnv = envvar('MAX_SSE_PER_WIKI');
	const maxSsePerWiki =
		maxSsePerWikiEnv !== undefined && Number.isFinite(Number(maxSsePerWikiEnv)) && Number(maxSsePerWikiEnv) > 0
			? Math.floor(Number(maxSsePerWikiEnv))
			: undefined;
	const maxSseTotalEnv = envvar('MAX_SSE_TOTAL');
	const maxSseTotal =
		maxSseTotalEnv !== undefined && Number.isFinite(Number(maxSseTotalEnv)) && Number(maxSseTotalEnv) > 0
			? Math.floor(Number(maxSseTotalEnv))
			: undefined;
	const corsOrigin = args.corsorigin ?? envvar('CORS_ORIGIN');
	const db = new SQLiteDatastore(dbPath);
	const app = new TiddlyPWASyncApp(db, adminpwsalt, adminpwhash, basepath, vapidSubject, {
		trustProxy,
		maxBodyBytes,
		corsOrigin,
		maxSsePerWiki,
		maxSseTotal,
	});
	await app.ensureVapidKeys();
	await app.loadDefaultApp(envvar('DEFAULT_APP_DIR') || 'server/default_app');
	const baseTemplatePath = (args.basetemplate ?? envvar('BASE_TEMPLATE_PATH'))?.trim();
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
	const schedulerIntervalMs = Number(args.schedulerinterval ?? envvar('SCHEDULER_INTERVAL_MS') ?? 30_000);
	const scheduler = startSchedulerLoop(app, schedulerIntervalMs);

	const socketPath = args.socket ?? envvar('SOCKET');
	const port = Number(args.port ?? envvar('PORT') ?? 8000);
	const hostname = args.host ?? envvar('HOST');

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
	await listen(parseArgs(Deno.args));
}
