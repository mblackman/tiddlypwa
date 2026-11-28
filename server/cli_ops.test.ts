import { assertEquals, assertMatch, assertRejects } from '@std/assert';
import { DatabaseSync } from 'node:sqlite';
import { SQLiteDatastore } from './sqlite.ts';
import { isOpsSubcommand, runBackup, runCliOps, runGc, runRestore, runVerify } from './cli_ops.ts';

function makeTempDir(): string {
	return Deno.makeTempDirSync({ prefix: 'tiddlypwa-cli-ops-' });
}

function seedSampleDb(dbPath: string): SQLiteDatastore {
	const db = new SQLiteDatastore(dbPath);
	const tokA = 'wiki-alpha-1234567890abcdef';
	const tokB = 'wiki-beta-9876543210fedcba';
	db.createWiki(tokA, 'Alpha');
	db.updateWikiAuthcode(tokA, 'secret-authcode-should-never-appear');
	db.updateWikiSalt(tokA, 'secret-salt-should-never-appear');
	db.createWiki(tokB, 'Beta');

	// Active tiddler without separate body
	db.upsertTiddler(tokA, {
		thash: new Uint8Array([1, 0, 0, 1]),
		iv: new Uint8Array([1, 2, 3]),
		ct: new Uint8Array([4, 5, 6]),
		mtime: new Date(1000),
		deleted: false,
	}, 1000);

	// Active tiddler with separate body blob
	db.upsertTiddler(tokA, {
		thash: new Uint8Array([1, 0, 0, 2]),
		iv: new Uint8Array([1, 2, 3]),
		ct: new Uint8Array([4, 5, 6]),
		sbiv: new Uint8Array([7, 8, 9]),
		sbct: new Uint8Array([10, 11, 12, 13]),
		mtime: new Date(2000),
		deleted: false,
	}, 2000);

	// Active tombstone
	db.upsertTiddler(tokA, {
		thash: new Uint8Array([1, 0, 0, 3]),
		mtime: new Date(3000),
		deleted: true,
	}, 3000);

	// Referenced app file for tokA
	const etagA = new Uint8Array([10, 20, 30, 40]);
	db.storeFile({
		etag: etagA,
		rawsize: 5,
		ctype: 'text/html',
		body: new Uint8Array([1, 2, 3, 4, 5]),
	});
	db.associateFile(tokA, etagA, 'index.html');

	return db;
}

Deno.test('cli_ops: backup takes a valid online snapshot concurrently with WAL writes and enforces --force', async () => {
	const dir = makeTempDir();
	const dbPath = `${dir}/live.db`;
	const outPath = `${dir}/nested/backups/snap.db`;
	const db = seedSampleDb(dbPath);
	try {
		// Simulate ongoing writes in WAL mode alongside online VACUUM INTO backup
		let writesCompleted = 0;
		const writerTask = (async () => {
			for (let i = 0; i < 40; i++) {
				db.upsertTiddler('wiki-alpha-1234567890abcdef', {
					thash: new Uint8Array([9, 9, i, 1]),
					iv: new Uint8Array([1, 2, 3]),
					ct: new Uint8Array([i, i + 1, i + 2]),
					mtime: new Date(5000 + i),
					deleted: false,
				}, 5000 + i);
				writesCompleted++;
				if (i % 5 === 0) {
					await new Promise((r) => setTimeout(r, 1));
				}
			}
		})();

		const [backupRes] = await Promise.all([
			runBackup({ dbPath, outPath }),
			writerTask,
		]);

		assertEquals(writesCompleted, 40);
		assertEquals(backupRes.outPath, outPath);
		assertEquals(backupRes.sizeBytes > 0, true);
		assertMatch(backupRes.sha256, /^[0-9a-f]{64}$/);

		// Verify snapshot integrity
		const verifyRes = runVerify(outPath);
		assertEquals(verifyRes.ok, true);
		assertEquals(verifyRes.integrityCheck, ['ok']);
		assertEquals(verifyRes.foreignKeyViolations.length, 0);
		assertEquals(verifyRes.wikis.length, 2);

		// Refuses overwrite without --force
		await assertRejects(
			() => runBackup({ dbPath, outPath, force: false }),
			Error,
			'Refusing to overwrite',
		);

		// Succeeds with --force and includes all 40 concurrent writes now
		const backupRes2 = await runBackup({ dbPath, outPath, force: true });
		const verifyRes2 = runVerify(backupRes2.outPath);
		assertEquals(verifyRes2.ok, true);
		const alphaStats = verifyRes2.wikis.find((w) => w.tokenPrefix.startsWith('wiki-alpha-1'));
		assertEquals(alphaStats?.activeTiddlers, 42);
		assertEquals(alphaStats?.tombstones, 1);
		assertEquals(alphaStats?.separateBodyBlobs, 1);
		assertEquals(alphaStats?.appFiles, 1);
	} finally {
		db.checkpointAndClose();
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('cli_ops: verify reports zero-knowledge metadata and fails on corrupt or FK-broken DBs', async () => {
	const dir = makeTempDir();
	const dbPath = `${dir}/valid.db`;
	const db = seedSampleDb(dbPath);
	try {
		// While open in WAL mode with writes, verify should succeed and report WAL size
		const okRes = runVerify(dbPath);
		assertEquals(okRes.ok, true);
		assertEquals(okRes.schemaVersion >= 5, true);
		assertEquals(okRes.dbSizeBytes > 0, true);
		assertEquals(okRes.walSizeBytes !== null, true);
		assertEquals(okRes.wikis.length, 2);

		// Ensure no secret strings appear in serialized verify output
		const serialized = JSON.stringify(okRes);
		assertEquals(serialized.includes('secret-authcode'), false);
		assertEquals(serialized.includes('secret-salt'), false);
		assertEquals(serialized.includes('wiki-alpha-1234567890abcdef'), false);
	} finally {
		db.checkpointAndClose();
	}

	try {
		// 1. Corrupt DB file
		const corruptPath = `${dir}/corrupt.db`;
		await Deno.writeFile(corruptPath, new TextEncoder().encode('not-a-valid-sqlite-database-file-at-all'));
		const corruptRes = runVerify(corruptPath);
		assertEquals(corruptRes.ok, false);
		const corruptExit = await runCliOps(['verify', '--db', corruptPath, '--json']);
		assertEquals(corruptExit, 1);

		// 2. FK-broken DB
		const fkPath = `${dir}/fk-broken.db`;
		await Deno.copyFile(dbPath, fkPath);
		const raw = new DatabaseSync(fkPath);
		try {
			raw.exec('PRAGMA foreign_keys = OFF;');
			raw.prepare(
				'INSERT INTO tiddlers (token, thash, mtime, deleted) VALUES (?, ?, ?, ?)',
			).run('nonexistent-wiki-token', new Uint8Array([99, 98, 97]), 9999, 0);
		} finally {
			raw.close();
		}

		const fkRes = runVerify(fkPath);
		assertEquals(fkRes.ok, false);
		assertEquals(fkRes.integrityCheck, ['ok']);
		assertEquals(fkRes.foreignKeyViolations.length, 1);
		assertEquals(fkRes.foreignKeyViolations[0].table, 'tiddlers');
		const fkExit = await runCliOps(['verify', '--db', fkPath, '--json']);
		assertEquals(fkExit, 1);
	} finally {
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('cli_ops: gc dry-run vs apply prunes orphaned files & child rows while preserving active tombstones and supports --vacuum', () => {
	const dir = makeTempDir();
	const dbPath = `${dir}/gc.db`;
	const db = seedSampleDb(dbPath);
	// Add a directly orphaned file blob (unreferenced in wikifiles)
	db.storeFile({
		etag: new Uint8Array([55, 56, 57, 58]),
		rawsize: 3,
		ctype: 'application/octet-stream',
		body: new Uint8Array([1, 2, 3]),
	});
	db.checkpointAndClose();

	// Inject orphaned child rows (token not in wikis) + a file only referenced by an orphaned wikifile
	const raw = new DatabaseSync(dbPath);
	try {
		raw.exec('PRAGMA foreign_keys = OFF;');
		const orphanEtag = new Uint8Array([77, 78, 79, 80]);
		raw.prepare('INSERT INTO files (etag, rawsize, ctype, body) VALUES (?, ?, ?, ?)').run(
			orphanEtag,
			2,
			'text/plain',
			new Uint8Array([8, 9]),
		);
		raw.prepare('INSERT INTO wikifiles (token, etag, name) VALUES (?, ?, ?)').run(
			'ghost-wiki-token',
			orphanEtag,
			'orphan.html',
		);
		raw.prepare('INSERT INTO tiddlers (token, thash, mtime, deleted) VALUES (?, ?, ?, ?)').run(
			'ghost-wiki-token',
			new Uint8Array([42, 43]),
			1234,
			0,
		);
		raw.prepare(
			'INSERT INTO pending_watcher_patches (patch_id, token, watcher_id, patch_json, created_at) VALUES (?, ?, ?, ?, ?)',
		).run('p1', 'ghost-wiki-token', 'w1', '{}', 1234);
	} finally {
		raw.close();
	}

	try {
		// 1. Dry-run reports exact orphans and writes nothing
		const dryRes = runGc({ dbPath, dryRun: true, vacuum: true });
		assertEquals(dryRes.dryRun, true);
		assertEquals(dryRes.vacuumed, false);
		assertEquals(dryRes.orphanedFiles, 2);
		assertEquals(dryRes.orphanedChildRows.wikifiles, 1);
		assertEquals(dryRes.orphanedChildRows.tiddlers, 1);
		assertEquals(dryRes.orphanedChildRows.pending_watcher_patches, 1);
		assertEquals(dryRes.totalOrphanedChildRows, 3);

		// Confirm nothing was deleted during dry-run
		const beforeApplyVerify = runVerify(dbPath);
		assertEquals(beforeApplyVerify.ok, false);
		assertEquals(beforeApplyVerify.foreignKeyViolations.length, 3);

		// 2. Apply GC with --vacuum
		const applyRes = runGc({ dbPath, dryRun: false, vacuum: true });
		assertEquals(applyRes.dryRun, false);
		assertEquals(applyRes.vacuumed, true);
		assertEquals(applyRes.orphanedFiles, 2);
		assertEquals(applyRes.totalOrphanedChildRows, 3);

		// 3. Verify DB is clean, FK-valid, referenced file intact, and active tombstone preserved!
		const afterVerify = runVerify(dbPath);
		assertEquals(afterVerify.ok, true);
		assertEquals(afterVerify.foreignKeyViolations.length, 0);
		const alphaStats = afterVerify.wikis.find((w) => w.tokenPrefix.startsWith('wiki-alpha-1'));
		assertEquals(alphaStats?.activeTiddlers, 2);
		assertEquals(alphaStats?.tombstones, 1);
		assertEquals(alphaStats?.separateBodyBlobs, 1);
		assertEquals(alphaStats?.appFiles, 1);

		// 4. Second GC run finds zero orphans
		const secondRes = runGc({ dbPath, dryRun: false });
		assertEquals(secondRes.orphanedFiles, 0);
		assertEquals(secondRes.totalOrphanedChildRows, 0);
	} finally {
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('cli_ops: restore validates backup first, refuses overwrite without --force, and atomically replaces with sidecar cleanup', async () => {
	const dir = makeTempDir();
	const srcPath = `${dir}/source.db`;
	const backupPath = `${dir}/backup.db`;
	const destPath = `${dir}/dest.db`;

	const srcDb = seedSampleDb(srcPath);
	try {
		await runBackup({ dbPath: srcPath, outPath: backupPath });
	} finally {
		srcDb.checkpointAndClose();
	}

	// Create an existing destination DB with different data + stale -wal and -shm sidecars
	const destDb = new SQLiteDatastore(destPath);
	destDb.createWiki('old-dest-wiki-token-1234', 'Old');
	destDb.close();
	await Deno.writeFile(`${destPath}-wal`, new Uint8Array([1, 2, 3, 4]));
	await Deno.writeFile(`${destPath}-shm`, new Uint8Array([5, 6, 7, 8]));

	try {
		// 1. Refuse overwrite without --force
		await assertRejects(
			() => runRestore({ fromPath: backupPath, toPath: destPath, force: false }),
			Error,
			'Refusing to overwrite',
		);

		// 2. Reject corrupt backup even with --force, without touching destPath
		const corruptBackup = `${dir}/corrupt-backup.db`;
		await Deno.writeFile(corruptBackup, new TextEncoder().encode('corrupted-bytes'));
		await assertRejects(
			() => runRestore({ fromPath: corruptBackup, toPath: destPath, force: true }),
			Error,
			'Backup failed validation',
		);
		// Verify destPath still has the old DB intact
		const untouchedVerify = runVerify(destPath);
		assertEquals(untouchedVerify.wikis.some((w) => w.tokenPrefix.startsWith('old-dest-wik')), true);

		// Place stale -wal and -shm sidecars right before restore to verify sidecar cleanup
		await Deno.writeFile(`${destPath}-wal`, new Uint8Array([1, 2, 3, 4]));
		await Deno.writeFile(`${destPath}-shm`, new Uint8Array([5, 6, 7, 8]));

		// 3. Succeed with --force, atomically replacing destPath and removing stale -wal/-shm
		const restoreRes = await runRestore({ fromPath: backupPath, toPath: destPath, force: true });
		assertEquals(restoreRes.toPath, destPath);
		assertMatch(restoreRes.sha256, /^[0-9a-f]{64}$/);
		assertEquals(restoreRes.removedSidecars.length, 2);

		// Sidecars must be gone
		let walExists = true;
		try {
			Deno.statSync(`${destPath}-wal`);
		} catch (e) {
			if (e instanceof Deno.errors.NotFound) walExists = false;
		}
		assertEquals(walExists, false);

		let shmExists = true;
		try {
			Deno.statSync(`${destPath}-shm`);
		} catch (e) {
			if (e instanceof Deno.errors.NotFound) shmExists = false;
		}
		assertEquals(shmExists, false);

		// Restored DB must match backup contents
		const restoredVerify = runVerify(destPath);
		assertEquals(restoredVerify.ok, true);
		assertEquals(restoredVerify.wikis.length, 2);
		assertEquals(restoredVerify.wikis.some((w) => w.tokenPrefix.startsWith('wiki-alpha-1')), true);
		assertEquals(restoredVerify.wikis.some((w) => w.tokenPrefix.startsWith('old-dest-wik')), false);
	} finally {
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('cli_ops: server/run.ts dispatches backup, verify, gc, restore without starting HTTP server', async () => {
	assertEquals(isOpsSubcommand('backup'), true);
	assertEquals(isOpsSubcommand('verify'), true);
	assertEquals(isOpsSubcommand('gc'), true);
	assertEquals(isOpsSubcommand('restore'), true);
	assertEquals(isOpsSubcommand('--port'), false);
	assertEquals(isOpsSubcommand(undefined), false);

	const dir = makeTempDir();
	const dbPath = `${dir}/cli.db`;
	const backupPath = `${dir}/cli-backup.db`;
	const restoredPath = `${dir}/cli-restored.db`;

	const db = seedSampleDb(dbPath);
	db.checkpointAndClose();

	const runSubprocess = async (args: string[]) => {
		const cmd = new Deno.Command(Deno.execPath(), {
			args: [
				'run',
				'--allow-env',
				`--allow-read=${dir},${Deno.cwd()}`,
				`--allow-write=${dir}`,
				'server/run.ts',
				...args,
			],
			stdout: 'piped',
			stderr: 'piped',
		});
		const out = await cmd.output();
		return {
			code: out.code,
			stdout: new TextDecoder().decode(out.stdout),
			stderr: new TextDecoder().decode(out.stderr),
		};
	};

	try {
		const bRes = await runSubprocess(['backup', '--db', dbPath, '--out', backupPath, '--json']);
		assertEquals(bRes.code, 0, bRes.stderr);
		const bJson = JSON.parse(bRes.stdout) as { sha256: string; sizeBytes: number };
		assertMatch(bJson.sha256, /^[0-9a-f]{64}$/);
		assertEquals(bJson.sizeBytes > 0, true);

		const vRes = await runSubprocess(['verify', '--db', backupPath, '--json']);
		assertEquals(vRes.code, 0, vRes.stderr);
		const vJson = JSON.parse(vRes.stdout) as { ok: boolean; wikis: unknown[] };
		assertEquals(vJson.ok, true);
		assertEquals(vJson.wikis.length, 2);

		const gRes = await runSubprocess(['gc', '--db', backupPath, '--dry-run', '--json']);
		assertEquals(gRes.code, 0, gRes.stderr);
		const gJson = JSON.parse(gRes.stdout) as { dryRun: boolean; orphanedFiles: number };
		assertEquals(gJson.dryRun, true);
		assertEquals(gJson.orphanedFiles, 0);

		const rRes = await runSubprocess(['restore', '--from', backupPath, '--to', restoredPath, '--json']);
		assertEquals(rRes.code, 0, rRes.stderr);
		const rJson = JSON.parse(rRes.stdout) as { sha256: string };
		assertEquals(rJson.sha256, bJson.sha256);
	} finally {
		Deno.removeSync(dir, { recursive: true });
	}
});
