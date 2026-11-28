import { parseArgs } from '@std/cli/parse-args';
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';

export type OpsSubcommand = 'backup' | 'verify' | 'gc' | 'restore';

export const OPS_SUBCOMMANDS: ReadonlySet<string> = new Set<OpsSubcommand>([
	'backup',
	'verify',
	'gc',
	'restore',
]);

export function isOpsSubcommand(arg: string | undefined): arg is OpsSubcommand {
	return arg !== undefined && OPS_SUBCOMMANDS.has(arg);
}

export interface BackupOptions {
	dbPath: string;
	outPath: string;
	force?: boolean;
}

export interface BackupResult {
	dbPath: string;
	outPath: string;
	sizeBytes: number;
	sha256: string;
}

export interface WikiVerifyStats {
	tokenPrefix: string;
	activeTiddlers: number;
	tombstones: number;
	separateBodyBlobs: number;
	appFiles: number;
}

export interface ForeignKeyViolation {
	table: string;
	rowid: number | null;
	parent: string;
	fkid: number;
}

export interface VerifyResult {
	ok: boolean;
	dbPath: string;
	schemaVersion: number;
	dbSizeBytes: number;
	walSizeBytes: number | null;
	integrityCheck: string[];
	foreignKeyViolations: ForeignKeyViolation[];
	wikis: WikiVerifyStats[];
	error?: string;
}

export interface GcOptions {
	dbPath: string;
	dryRun?: boolean;
	vacuum?: boolean;
}

export interface GcResult {
	dbPath: string;
	dryRun: boolean;
	vacuumed: boolean;
	orphanedFiles: number;
	orphanedChildRows: Record<string, number>;
	totalOrphanedChildRows: number;
}

export interface RestoreOptions {
	fromPath: string;
	toPath: string;
	force?: boolean;
}

export interface RestoreResult {
	fromPath: string;
	toPath: string;
	sizeBytes: number;
	sha256: string;
	removedSidecars: string[];
}

const WIKI_CHILD_TABLES = [
	'wikifiles',
	'tiddlers',
	'push_subscriptions',
	'watcher_modules',
	'pending_watcher_patches',
	'scheduled_notifications',
] as const;

function parentDirOf(filePath: string): string | null {
	const normalized = filePath.replaceAll('\\', '/');
	const idx = normalized.lastIndexOf('/');
	if (idx <= 0) {
		return idx === 0 ? '/' : null;
	}
	return normalized.slice(0, idx);
}

function statIfExists(path: string): Deno.FileInfo | null {
	try {
		return Deno.statSync(path);
	} catch (err) {
		if (err instanceof Deno.errors.NotFound) {
			return null;
		}
		throw err;
	}
}

async function computeFileSha256(path: string): Promise<{ sha256: string; sizeBytes: number }> {
	const bytes = await Deno.readFile(path);
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	const hex = Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
	return { sha256: hex, sizeBytes: bytes.byteLength };
}

function formatTokenPrefix(token: string): string {
	if (token.length <= 12) return token;
	return `${token.slice(0, 12)}...`;
}

function getExistingTables(db: DatabaseSync): Set<string> {
	const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>;
	return new Set(rows.map((r) => r.name));
}

function openSqlite(dbPath: string, queryOnly = false): DatabaseSync {
	const db = new DatabaseSync(dbPath);
	db.exec('PRAGMA busy_timeout = 10000; PRAGMA trusted_schema = OFF;');
	if (queryOnly) {
		db.exec('PRAGMA query_only = ON;');
	}
	return db;
}

export async function runBackup(opts: BackupOptions): Promise<BackupResult> {
	const srcStat = statIfExists(opts.dbPath);
	if (!srcStat) {
		throw new Error(`Source database not found: ${opts.dbPath}`);
	}
	if (!srcStat.isFile) {
		throw new Error(`Source database path is not a regular file: ${opts.dbPath}`);
	}

	const outStat = statIfExists(opts.outPath);
	if (outStat) {
		if (outStat.isDirectory) {
			throw new Error(`Output path is a directory: ${opts.outPath}`);
		}
		if (!opts.force) {
			throw new Error(`Refusing to overwrite existing output file: ${opts.outPath} (pass --force to overwrite)`);
		}
	}

	const outParent = parentDirOf(opts.outPath);
	if (outParent) {
		await Deno.mkdir(outParent, { recursive: true });
	}

	const tmpPath = `${opts.outPath}.tmp-${crypto.randomUUID()}`;
	const db = openSqlite(opts.dbPath, true);
	let renamed = false;
	try {
		// Use SQLite Online Backup API (safe while live in WAL mode and compatible with Deno's node:sqlite sandbox)
		await sqliteBackup(db, tmpPath);
	} finally {
		db.close();
	}

	// Convert snapshot to DELETE journal mode so the backup is a clean self-contained single file
	try {
		const snapDb = openSqlite(tmpPath, false);
		try {
			snapDb.exec('PRAGMA journal_mode = DELETE;');
		} finally {
			snapDb.close();
		}
		for (const suffix of ['-wal', '-shm']) {
			try {
				await Deno.remove(`${tmpPath}${suffix}`);
			} catch (err) {
				if (!(err instanceof Deno.errors.NotFound)) {
					throw err;
				}
			}
		}
		await Deno.rename(tmpPath, opts.outPath);
		renamed = true;
	} finally {
		if (!renamed) {
			for (const suffix of ['', '-wal', '-shm']) {
				try {
					await Deno.remove(`${tmpPath}${suffix}`);
				} catch (_e) {
					// ignore cleanup failure
				}
			}
		}
	}

	const { sha256, sizeBytes } = await computeFileSha256(opts.outPath);
	return {
		dbPath: opts.dbPath,
		outPath: opts.outPath,
		sizeBytes,
		sha256,
	};
}

export function runVerify(dbPath: string): VerifyResult {
	const dbStat = statIfExists(dbPath);
	if (!dbStat) {
		throw new Error(`Database not found: ${dbPath}`);
	}
	if (!dbStat.isFile) {
		throw new Error(`Database path is not a regular file: ${dbPath}`);
	}

	const walStat = statIfExists(`${dbPath}-wal`);
	const walSizeBytes = walStat && walStat.isFile ? walStat.size : null;

	let db: DatabaseSync | null = null;
	try {
		db = openSqlite(dbPath, true);
		const integrityRows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
		const integrityCheck = integrityRows.map((row) => String(Object.values(row)[0] ?? ''));

		const fkRows = db.prepare('PRAGMA foreign_key_check').all() as Array<{
			table: string;
			rowid: number | null;
			parent: string;
			fkid: number;
		}>;
		const foreignKeyViolations: ForeignKeyViolation[] = fkRows.map((r) => ({
			table: String(r.table),
			rowid: r.rowid === null || r.rowid === undefined ? null : Number(r.rowid),
			parent: String(r.parent),
			fkid: Number(r.fkid),
		}));

		const verRow = db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined;
		const schemaVersion = verRow ? Number(Object.values(verRow)[0] ?? 0) : 0;

		const tables = getExistingTables(db);
		const wikis: WikiVerifyStats[] = [];

		if (tables.has('wikis')) {
			const wikiTokens = db.prepare('SELECT token FROM wikis ORDER BY token ASC').all() as Array<{ token: string }>;
			const hasTiddlers = tables.has('tiddlers');
			const hasWikifiles = tables.has('wikifiles');

			const tiddlerStatsStmt = hasTiddlers
				? db.prepare(`
					SELECT
						COALESCE(SUM(CASE WHEN deleted = 0 THEN 1 ELSE 0 END), 0) AS active_count,
						COALESCE(SUM(CASE WHEN deleted != 0 THEN 1 ELSE 0 END), 0) AS tombstone_count,
						COALESCE(SUM(CASE WHEN sbct IS NOT NULL THEN 1 ELSE 0 END), 0) AS blob_count
					FROM tiddlers
					WHERE token = ?
				`)
				: null;

			const appFileCountStmt = hasWikifiles
				? db.prepare('SELECT COUNT(*) AS file_count FROM wikifiles WHERE token = ?')
				: null;

			for (const row of wikiTokens) {
				const tStats = tiddlerStatsStmt
					? (tiddlerStatsStmt.get(row.token) as
						| { active_count: number; tombstone_count: number; blob_count: number }
						| undefined)
					: undefined;
				const fStats = appFileCountStmt
					? (appFileCountStmt.get(row.token) as { file_count: number } | undefined)
					: undefined;
				wikis.push({
					tokenPrefix: formatTokenPrefix(row.token),
					activeTiddlers: Number(tStats?.active_count ?? 0),
					tombstones: Number(tStats?.tombstone_count ?? 0),
					separateBodyBlobs: Number(tStats?.blob_count ?? 0),
					appFiles: Number(fStats?.file_count ?? 0),
				});
			}
		}

		const ok = integrityCheck.length === 1 &&
			integrityCheck[0].toLowerCase() === 'ok' &&
			foreignKeyViolations.length === 0;

		return {
			ok,
			dbPath,
			schemaVersion,
			dbSizeBytes: dbStat.size,
			walSizeBytes,
			integrityCheck,
			foreignKeyViolations,
			wikis,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			dbPath,
			schemaVersion: 0,
			dbSizeBytes: dbStat.size,
			walSizeBytes,
			integrityCheck: [message],
			foreignKeyViolations: [],
			wikis: [],
			error: message,
		};
	} finally {
		db?.close();
	}
}

export function runGc(opts: GcOptions): GcResult {
	const dbStat = statIfExists(opts.dbPath);
	if (!dbStat) {
		throw new Error(`Database not found: ${opts.dbPath}`);
	}
	if (!dbStat.isFile) {
		throw new Error(`Database path is not a regular file: ${opts.dbPath}`);
	}

	const dryRun = Boolean(opts.dryRun);
	const doVacuum = Boolean(opts.vacuum) && !dryRun;

	const db = openSqlite(opts.dbPath, dryRun);
	try {
		if (!dryRun) {
			db.exec('PRAGMA foreign_keys = ON;');
		}
		const tables = getExistingTables(db);
		const hasWikis = tables.has('wikis');
		const hasFiles = tables.has('files');
		const hasWikifiles = tables.has('wikifiles');

		const orphanedChildRows: Record<string, number> = {};
		let totalOrphanedChildRows = 0;
		let orphanedFiles = 0;

		if (dryRun) {
			if (hasWikis) {
				for (const table of WIKI_CHILD_TABLES) {
					if (!tables.has(table)) continue;
					const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE token NOT IN (SELECT token FROM wikis)`)
						.get() as { cnt: number };
					const count = Number(row.cnt);
					orphanedChildRows[table] = count;
					totalOrphanedChildRows += count;
				}
			}
			if (hasFiles) {
				if (hasWikifiles && hasWikis) {
					const row = db.prepare(`
						SELECT COUNT(*) AS cnt
						FROM files
						WHERE NOT EXISTS (
							SELECT 1 FROM wikifiles
							WHERE wikifiles.etag = files.etag
								AND wikifiles.token IN (SELECT token FROM wikis)
						)
					`).get() as { cnt: number };
					orphanedFiles = Number(row.cnt);
				} else if (hasWikifiles) {
					const row = db.prepare(`
						SELECT COUNT(*) AS cnt
						FROM files
						WHERE NOT EXISTS (SELECT 1 FROM wikifiles WHERE wikifiles.etag = files.etag)
					`).get() as { cnt: number };
					orphanedFiles = Number(row.cnt);
				} else {
					const row = db.prepare('SELECT COUNT(*) AS cnt FROM files').get() as { cnt: number };
					orphanedFiles = Number(row.cnt);
				}
			}
		} else {
			db.exec('BEGIN IMMEDIATE');
			try {
				const filesBefore = hasFiles
					? Number((db.prepare('SELECT COUNT(*) AS cnt FROM files').get() as { cnt: number }).cnt)
					: 0;

				if (hasWikis) {
					for (const table of WIKI_CHILD_TABLES) {
						if (!tables.has(table)) continue;
						const info = db.prepare(`DELETE FROM ${table} WHERE token NOT IN (SELECT token FROM wikis)`).run();
						const count = Number(info.changes);
						orphanedChildRows[table] = count;
						totalOrphanedChildRows += count;
					}
				}

				if (hasFiles) {
					if (hasWikifiles) {
						db.prepare(`
							DELETE FROM files
							WHERE NOT EXISTS (SELECT 1 FROM wikifiles WHERE wikifiles.etag = files.etag)
						`).run();
					} else {
						db.prepare('DELETE FROM files').run();
					}
					const filesAfter = Number((db.prepare('SELECT COUNT(*) AS cnt FROM files').get() as { cnt: number }).cnt);
					orphanedFiles = Math.max(0, filesBefore - filesAfter);
				}

				db.exec('COMMIT');
			} catch (err) {
				try {
					db.exec('ROLLBACK');
				} catch (_rbErr) {
					// ignore rollback errors
				}
				throw err;
			}

			if (doVacuum) {
				db.exec('VACUUM;');
				db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
			}
		}

		return {
			dbPath: opts.dbPath,
			dryRun,
			vacuumed: doVacuum,
			orphanedFiles,
			orphanedChildRows,
			totalOrphanedChildRows,
		};
	} finally {
		db.close();
	}
}

export async function runRestore(opts: RestoreOptions): Promise<RestoreResult> {
	const fromStat = statIfExists(opts.fromPath);
	if (!fromStat) {
		throw new Error(`Backup file not found: ${opts.fromPath}`);
	}
	if (!fromStat.isFile) {
		throw new Error(`Backup path is not a regular file: ${opts.fromPath}`);
	}

	const toStat = statIfExists(opts.toPath);
	if (toStat) {
		if (toStat.isDirectory) {
			throw new Error(`Destination path is a directory: ${opts.toPath}`);
		}
		if (!opts.force) {
			throw new Error(`Refusing to overwrite existing database: ${opts.toPath} (pass --force to overwrite)`);
		}
	}

	const verifyResult = runVerify(opts.fromPath);
	if (!verifyResult.ok) {
		const reasons: string[] = [];
		if (verifyResult.error) {
			reasons.push(verifyResult.error);
		} else {
			if (!(verifyResult.integrityCheck.length === 1 && verifyResult.integrityCheck[0].toLowerCase() === 'ok')) {
				reasons.push(`integrity_check failed: ${verifyResult.integrityCheck.join('; ')}`);
			}
			if (verifyResult.foreignKeyViolations.length > 0) {
				reasons.push(`foreign_key_check found ${verifyResult.foreignKeyViolations.length} violation(s)`);
			}
		}
		throw new Error(`Backup failed validation (${opts.fromPath}): ${reasons.join('; ')}`);
	}

	const destParent = parentDirOf(opts.toPath);
	if (destParent) {
		await Deno.mkdir(destParent, { recursive: true });
	}

	const tmpPath = `${opts.toPath}.restore-tmp-${crypto.randomUUID()}`;
	let renamed = false;
	try {
		await Deno.copyFile(opts.fromPath, tmpPath);
		const tmpFile = await Deno.open(tmpPath, { read: true, write: true });
		try {
			await tmpFile.sync();
		} finally {
			tmpFile.close();
		}
		await Deno.rename(tmpPath, opts.toPath);
		renamed = true;
	} finally {
		if (!renamed) {
			try {
				await Deno.remove(tmpPath);
			} catch (_e) {
				// ignore cleanup failure
			}
		}
	}

	const removedSidecars: string[] = [];
	for (const suffix of ['-wal', '-shm']) {
		const sidecar = `${opts.toPath}${suffix}`;
		try {
			await Deno.remove(sidecar);
			removedSidecars.push(sidecar);
		} catch (err) {
			if (!(err instanceof Deno.errors.NotFound)) {
				throw err;
			}
		}
	}

	const { sha256, sizeBytes } = await computeFileSha256(opts.toPath);
	return {
		fromPath: opts.fromPath,
		toPath: opts.toPath,
		sizeBytes,
		sha256,
		removedSidecars,
	};
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function printUsage(subcommand?: string): void {
	const lines = [
		'Usage: server/run.ts <backup|verify|gc|restore> [options]',
		'',
		'Subcommands:',
		'  backup   --db <path> --out <path> [--force] [--json]',
		'  verify   --db <path> [--json]',
		'  gc       --db <path> [--dry-run] [--vacuum] [--json]',
		'  restore  --from <backup> --to <db> [--force] [--json]',
	];
	if (subcommand) {
		console.error(`Help for '${subcommand}':`);
	}
	console.error(lines.join('\n'));
}

export async function runCliOps(args: string[]): Promise<number> {
	const [subcommand, ...rest] = args;
	if (!isOpsSubcommand(subcommand)) {
		printUsage();
		return 1;
	}

	const parsed = parseArgs(rest, {
		string: ['db', 'out', 'from', 'to'],
		boolean: ['force', 'dry-run', 'vacuum', 'json', 'help'],
		alias: { h: 'help' },
	});

	if (parsed.help) {
		printUsage(subcommand);
		return 0;
	}

	const asJson = Boolean(parsed.json);
	const defaultDbPath = Deno.env.get('DB_PATH');

	try {
		if (subcommand === 'backup') {
			const dbPath = parsed.db ?? defaultDbPath;
			const outPath = parsed.out;
			if (!dbPath || !outPath) {
				console.error('Error: backup requires --db <path> (or DB_PATH env) and --out <path>.');
				return 1;
			}
			const res = await runBackup({ dbPath, outPath, force: Boolean(parsed.force) });
			if (asJson) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.log(`Backup created: ${res.outPath}`);
				console.log(`  Source:  ${res.dbPath}`);
				console.log(`  Size:    ${res.sizeBytes} bytes (${formatBytes(res.sizeBytes)})`);
				console.log(`  SHA-256: ${res.sha256}`);
			}
			return 0;
		}

		if (subcommand === 'verify') {
			const dbPath = parsed.db ?? defaultDbPath;
			if (!dbPath) {
				console.error('Error: verify requires --db <path> (or DB_PATH env).');
				return 1;
			}
			const res = runVerify(dbPath);
			if (asJson) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.log(`Database:        ${res.dbPath}`);
				console.log(`Status:          ${res.ok ? 'OK' : 'FAILED'}`);
				console.log(`Schema version:  ${res.schemaVersion}`);
				console.log(`DB size:         ${res.dbSizeBytes} bytes (${formatBytes(res.dbSizeBytes)})`);
				console.log(
					`WAL size:        ${
						res.walSizeBytes === null ? 'none' : `${res.walSizeBytes} bytes (${formatBytes(res.walSizeBytes)})`
					}`,
				);
				console.log(`Integrity check: ${res.integrityCheck.join('; ')}`);
				console.log(`FK violations:   ${res.foreignKeyViolations.length}`);
				if (res.foreignKeyViolations.length > 0) {
					for (const v of res.foreignKeyViolations) {
						console.log(`  - table=${v.table} rowid=${v.rowid ?? 'null'} parent=${v.parent} fkid=${v.fkid}`);
					}
				}
				console.log(`Wikis (${res.wikis.length}):`);
				for (const w of res.wikis) {
					console.log(
						`  - ${w.tokenPrefix}: active=${w.activeTiddlers} tombstones=${w.tombstones} blobs=${w.separateBodyBlobs} appFiles=${w.appFiles}`,
					);
				}
			}
			return res.ok ? 0 : 1;
		}

		if (subcommand === 'gc') {
			const dbPath = parsed.db ?? defaultDbPath;
			if (!dbPath) {
				console.error('Error: gc requires --db <path> (or DB_PATH env).');
				return 1;
			}
			const res = runGc({
				dbPath,
				dryRun: Boolean(parsed['dry-run']),
				vacuum: Boolean(parsed.vacuum),
			});
			if (asJson) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				const mode = res.dryRun ? 'dry-run (no changes written)' : 'applied';
				console.log(`GC ${mode}: ${res.dbPath}`);
				console.log(`  Orphaned files:      ${res.orphanedFiles}`);
				console.log(`  Orphaned child rows: ${res.totalOrphanedChildRows}`);
				for (const [table, count] of Object.entries(res.orphanedChildRows)) {
					if (count > 0) {
						console.log(`    - ${table}: ${count}`);
					}
				}
				console.log(`  Vacuumed:            ${res.vacuumed ? 'yes' : 'no'}`);
			}
			return 0;
		}

		if (subcommand === 'restore') {
			const fromPath = parsed.from;
			const toPath = parsed.to ?? defaultDbPath;
			if (!fromPath || !toPath) {
				console.error('Error: restore requires --from <backup> and --to <db> (or DB_PATH env).');
				return 1;
			}
			const res = await runRestore({ fromPath, toPath, force: Boolean(parsed.force) });
			if (asJson) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.log(`Database restored: ${res.toPath}`);
				console.log(`  From:             ${res.fromPath}`);
				console.log(`  Size:             ${res.sizeBytes} bytes (${formatBytes(res.sizeBytes)})`);
				console.log(`  SHA-256:          ${res.sha256}`);
				console.log(
					`  Removed sidecars: ${res.removedSidecars.length > 0 ? res.removedSidecars.join(', ') : 'none'}`,
				);
			}
			return 0;
		}

		return 1;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (asJson) {
			console.error(JSON.stringify({ ok: false, error: message }, null, 2));
		} else {
			console.error(`Error: ${message}`);
		}
		return 1;
	}
}
