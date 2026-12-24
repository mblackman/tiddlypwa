import { createHash, timingSafeEqual } from 'node:crypto';
import { backup as sqliteBackup, DatabaseSync, type SQLInputValue, StatementSync } from 'node:sqlite';
import {
	AdminDeviceInfo,
	AdminPasskeyRow,
	AdminPushSubInfo,
	AdminScheduledNotifInfo,
	AdminShareInfo,
	AdminWatcherInfo,
	ConsumeShareResult,
	Datastore,
	DbDiagnostics,
	DbForeignKeyViolation,
	DbGcResult,
	DbVerifyResult,
	LegacyWikiPluginsRow,
	PairingSessionRow,
	PendingWatcherPatchRow,
	PendingWikiSeedMeta,
	PendingWikiSeedRow,
	PushSubscriptionRow,
	ScheduledNotificationRow,
	SharedTiddlerMeta,
	SharedTiddlerRow,
	Tiddler,
	UpdateKeyEnvelopeResult,
	WatcherModuleRow,
	Wiki,
	WikiAdminDetail,
	WikiAdminSummary,
	WikiDeviceRow,
	WikiSummary,
	WikiTemplateRow,
	WikiTemplateSummary,
} from './data.d.ts';

const sql = String.raw; // For tools/editors

export const TRASH_BINARY_MAX_BYTES = 512 * 1024;
export const DEFAULT_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_DEVICES_PER_WIKI = 64;
export const DEFAULT_MAX_SHARES_PER_WIKI = 100;
export const DEFAULT_DEVICE_LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;

export type UpsertTiddlerInput = Tiddler & { retainPayload?: boolean };

function parseTime(x: number) {
	const time = new Date();
	time.setTime(x);
	return time;
}

type BindParams = Record<string, SQLInputValue>;

function normalizeParams(params?: Record<string, unknown>): BindParams | undefined {
	if (!params) return undefined;
	const out: BindParams = {};
	for (const [k, v] of Object.entries(params)) {
		out[k] = (v === undefined ? null : v) as SQLInputValue;
	}
	return out;
}

function constantTimeStringEqual(a: string, b: string): boolean {
	const da = createHash('sha256').update(a).digest();
	const db = createHash('sha256').update(b).digest();
	return timingSafeEqual(da, db) && a.length === b.length;
}

export function isExactHalftokenForWiki(halftoken: string, wikiToken: string): boolean {
	if (typeof halftoken !== 'string' || typeof wikiToken !== 'string' || !halftoken || !wikiToken) {
		return false;
	}
	const halfLen = Math.floor(wikiToken.length / 2);
	if (halfLen <= 0) return false;
	return constantTimeStringEqual(halftoken, wikiToken.slice(0, halfLen));
}

function computePrefixUpperBound(prefix: string): string | null {
	if (!prefix) return null;
	for (let i = prefix.length - 1; i >= 0; i--) {
		const code = prefix.charCodeAt(i);
		if (code < 0xd7ff) {
			return prefix.slice(0, i) + String.fromCharCode(code + 1);
		}
	}
	return null;
}

const ADMIN_GC_CHILD_TABLES = [
	'tiddlers',
	'push_subscriptions',
	'watcher_modules',
	'pending_watcher_patches',
	'scheduled_notifications',
	'wiki_devices',
	'shared_tiddlers',
	'pairing_sessions',
	'wiki_pending_seeds',
] as const;

function parseEnvelopeMetadata(
	keyEnvelope: string | null | undefined,
	salt: string | null | undefined,
): { encryptionVersion: 0 | 1 | 2; hasRecoveryKey: boolean; prfSlotCount: number } {
	if (keyEnvelope) {
		try {
			const parsed = JSON.parse(keyEnvelope) as Record<string, unknown>;
			if (parsed && typeof parsed === 'object' && parsed.version === 2) {
				const hasRecoveryKey = parsed.recoverySlot !== null && parsed.recoverySlot !== undefined;
				const prfSlotCount = Array.isArray(parsed.prfSlots) ? parsed.prfSlots.length : 0;
				return { encryptionVersion: 2, hasRecoveryKey, prfSlotCount };
			}
		} catch (_e) {
			// fall through
		}
	}
	if (salt) {
		return { encryptionVersion: 1, hasRecoveryKey: false, prfSlotCount: 0 };
	}
	return { encryptionVersion: 0, hasRecoveryKey: false, prfSlotCount: 0 };
}

function redactPushEndpointHost(endpoint: string): string {
	try {
		return new URL(endpoint).host || 'push-endpoint';
	} catch (_e) {
		return 'push-endpoint';
	}
}

function statFileSize(path: string): number | null {
	try {
		const info = Deno.statSync(path);
		return info.isFile ? info.size : null;
	} catch (_e) {
		return null;
	}
}

export class SQLiteDatastore implements Datastore {
	readonly dbPath: string;
	#db: DatabaseSync;
	#isFileBacked: boolean;
	#changes = 0;
	#txnDepth = 0;
	#savepointSeq = 0;
	#closed = false;
	#stmtCache: Map<string, StatementSync> = new Map();
	#arrayStmtCache: Map<string, StatementSync> = new Map();

	#getConfigStmt: StatementSync;
	#wikiStmt: StatementSync;
	#wikiPrefixStmt: StatementSync;
	#wikiDomainStmt: StatementSync;
	#wikiSeqStmt: StatementSync;
	#changedSinceSeqStmt: StatementSync;
	#liveThashesStmt: StatementSync;
	#tiddlerStmt: StatementSync;
	#maxMtimeStmt: StatementSync;
	#insertStmt: StatementSync;
	#updateWithBaseSeqStmt: StatementSync;
	#updateWithBaseMtimeStmt: StatementSync;
	#updateWithMtimeStmt: StatementSync;
	#updateRetainWithBaseSeqStmt: StatementSync;
	#updateRetainWithBaseMtimeStmt: StatementSync;
	#updateRetainWithMtimeStmt: StatementSync;

	constructor(path = ':memory:') {
		this.dbPath = path;
		this.#isFileBacked = path !== ':memory:';
		this.#db = new DatabaseSync(path);
		if (this.#isFileBacked) {
			this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 67108864;');
		}
		this.#db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
		this.migrate();

		this.#getConfigStmt = this.#prep(sql`SELECT value FROM server_config WHERE key = :key`);
		this.#wikiStmt = this.#prep(
			sql`SELECT token, authcode, salt, note, watcher_pubkey, tombstone_horizon, last_mtime, next_seq, min_retained_seq, key_envelope, key_envelope_version, require_device_auth, vault_admin_key, reauth_required, custom_domain FROM wikis WHERE token = :token`,
		);
		this.#wikiPrefixStmt = this.#prep(sql`
			SELECT token, authcode, salt, note, watcher_pubkey, tombstone_horizon, last_mtime, next_seq, min_retained_seq, key_envelope, key_envelope_version, require_device_auth, vault_admin_key, reauth_required, custom_domain
			FROM wikis
			WHERE token >= :halftoken AND token < :upperBound
			ORDER BY token ASC
			LIMIT 16
		`);
		this.#wikiDomainStmt = this.#prep(sql`
			SELECT token, authcode, salt, note, watcher_pubkey, tombstone_horizon, last_mtime, next_seq, min_retained_seq, key_envelope, key_envelope_version, require_device_auth, vault_admin_key, reauth_required, custom_domain
			FROM wikis
			WHERE custom_domain = :domain
			LIMIT 1
		`);
		this.#wikiSeqStmt = this.#prep(sql`
			SELECT next_seq, min_retained_seq FROM wikis WHERE token = :token
		`);
		this.#changedSinceSeqStmt = this.#prep(sql`
			SELECT thash, iv, ct, sbiv, sbct, mtime, deleted, server_seq
			FROM tiddlers
			WHERE token = :token AND server_seq > :sinceSeq AND server_seq <= :maxSeq
			ORDER BY server_seq ASC
			LIMIT :limit
		`);
		this.#liveThashesStmt = this.#prep(sql`
			SELECT thash FROM tiddlers WHERE token = :token AND deleted = 0
		`);
		this.#tiddlerStmt = this.#prep(sql`
			SELECT thash, iv, ct, sbiv, sbct, mtime, deleted, server_seq
			FROM tiddlers WHERE token = :token AND thash = :thash
		`);
		this.#maxMtimeStmt = this.#prep(sql`
			SELECT max(mtime) AS mtime FROM tiddlers WHERE token = :token
		`);
		this.#insertStmt = this.#prep(sql`
			INSERT INTO tiddlers (token, thash, iv, ct, sbiv, sbct, mtime, deleted, server_seq)
			VALUES (:token, :thash, :iv, :ct, :sbiv, :sbct, :mtime, :deleted, :serverSeq)
			ON CONFLICT (token, thash) DO NOTHING
		`);
		this.#updateWithBaseSeqStmt = this.#prep(sql`
			UPDATE tiddlers SET
				iv = :iv,
				ct = :ct,
				sbiv = :sbiv,
				sbct = :sbct,
				mtime = :mtime,
				deleted = :deleted,
				server_seq = :serverSeq
			WHERE token = :token AND thash = :thash AND server_seq <= :baseSeq
		`);
		this.#updateWithBaseMtimeStmt = this.#prep(sql`
			UPDATE tiddlers SET
				iv = :iv,
				ct = :ct,
				sbiv = :sbiv,
				sbct = :sbct,
				mtime = :mtime,
				deleted = :deleted,
				server_seq = :serverSeq
			WHERE token = :token AND thash = :thash AND mtime <= :baseMtime
		`);
		this.#updateWithMtimeStmt = this.#prep(sql`
			UPDATE tiddlers SET
				iv = :iv,
				ct = :ct,
				sbiv = :sbiv,
				sbct = :sbct,
				mtime = :mtime,
				deleted = :deleted,
				server_seq = :serverSeq
			WHERE token = :token AND thash = :thash AND mtime < :clientMtime
		`);
		this.#updateRetainWithBaseSeqStmt = this.#prep(sql`
			UPDATE tiddlers SET
				sbiv = CASE WHEN sbct IS NOT NULL AND length(sbct) <= :maxTrashBinaryBytes THEN sbiv ELSE NULL END,
				sbct = CASE WHEN sbct IS NOT NULL AND length(sbct) <= :maxTrashBinaryBytes THEN sbct ELSE NULL END,
				mtime = :mtime,
				deleted = 1,
				server_seq = :serverSeq
			WHERE token = :token AND thash = :thash AND server_seq <= :baseSeq
		`);
		this.#updateRetainWithBaseMtimeStmt = this.#prep(sql`
			UPDATE tiddlers SET
				sbiv = CASE WHEN sbct IS NOT NULL AND length(sbct) <= :maxTrashBinaryBytes THEN sbiv ELSE NULL END,
				sbct = CASE WHEN sbct IS NOT NULL AND length(sbct) <= :maxTrashBinaryBytes THEN sbct ELSE NULL END,
				mtime = :mtime,
				deleted = 1,
				server_seq = :serverSeq
			WHERE token = :token AND thash = :thash AND mtime <= :baseMtime
		`);
		this.#updateRetainWithMtimeStmt = this.#prep(sql`
			UPDATE tiddlers SET
				sbiv = CASE WHEN sbct IS NOT NULL AND length(sbct) <= :maxTrashBinaryBytes THEN sbiv ELSE NULL END,
				sbct = CASE WHEN sbct IS NOT NULL AND length(sbct) <= :maxTrashBinaryBytes THEN sbct ELSE NULL END,
				mtime = :mtime,
				deleted = 1,
				server_seq = :serverSeq
			WHERE token = :token AND thash = :thash AND mtime < :clientMtime
		`);
	}

	#prep(queryStr: string): StatementSync {
		const stmt = this.#db.prepare(queryStr);
		stmt.setAllowUnknownNamedParameters(true);
		return stmt;
	}

	#prepCached(cache: Map<string, StatementSync>, queryStr: string, returnArrays = false): StatementSync {
		let stmt = cache.get(queryStr);
		if (!stmt) {
			if (cache.size >= 256) cache.clear();
			stmt = this.#prep(queryStr);
			if (returnArrays && stmt.columns().length > 0) {
				(stmt as unknown as { setReturnArrays(enabled: boolean): void }).setReturnArrays(true);
			}
			cache.set(queryStr, stmt);
		}
		return stmt;
	}

	get changes(): number {
		return this.#changes;
	}

	execute(queryStr: string): void {
		this.#db.exec(queryStr);
	}

	query<T = unknown[]>(queryStr: string, params?: Record<string, unknown>): T[] {
		const stmt = this.#prepCached(this.#arrayStmtCache, queryStr, true);
		const bound = normalizeParams(params);
		if (stmt.columns().length === 0) {
			const info = bound ? stmt.run(bound) : stmt.run();
			this.#changes = Number(info.changes);
			return [];
		}
		return (bound ? stmt.all(bound) : stmt.all()) as T[];
	}

	queryEntries<T extends Record<string, unknown> = Record<string, unknown>>(
		queryStr: string,
		params?: Record<string, unknown>,
	): T[] {
		const stmt = this.#prepCached(this.#stmtCache, queryStr, false);
		const bound = normalizeParams(params);
		const rows = (bound ? stmt.all(bound) : stmt.all()) as Record<string, unknown>[];
		return rows.map((r) => ({ ...r }) as T);
	}

	transaction(f: () => void): void {
		const depth = this.#txnDepth;
		this.#txnDepth++;
		if (depth === 0) {
			this.#db.exec('BEGIN IMMEDIATE');
			try {
				f();
				this.#db.exec('COMMIT');
			} catch (err) {
				try {
					this.#db.exec('ROLLBACK');
				} catch (_rbErr) {
					// ignore rollback errors after failure
				}
				throw err;
			} finally {
				this.#txnDepth--;
			}
			return;
		}
		const spName = `sp_${++this.#savepointSeq}`;
		this.#db.exec(`SAVEPOINT ${spName}`);
		try {
			f();
			this.#db.exec(`RELEASE SAVEPOINT ${spName}`);
		} catch (err) {
			try {
				this.#db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName}`);
			} catch (_rbErr) {
				// ignore rollback errors after failure
			}
			throw err;
		} finally {
			this.#txnDepth--;
		}
	}

	close(_force?: boolean): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#stmtCache.clear();
		this.#arrayStmtCache.clear();
		this.#db.close();
	}

	healthCheck(): boolean {
		if (this.#closed) return false;
		try {
			const row = this.query<[number]>('SELECT 1');
			return row.length > 0 && row[0][0] === 1;
		} catch (_e) {
			return false;
		}
	}

	checkpointAndClose(): void {
		if (this.#closed) return;
		if (this.#isFileBacked) {
			try {
				this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
			} catch (_e) {
				// ignore checkpoint failures on shutdown
			}
		}
		this.close();
	}

	migrate() {
		const ver = this.query<[number]>('PRAGMA user_version')[0][0];
		if (ver < 1) {
			this.execute(sql`
				BEGIN;
				CREATE TABLE wikis (
					token TEXT PRIMARY KEY NOT NULL,
					authcode TEXT,
					salt TEXT,
					note TEXT
				) STRICT;
				CREATE TABLE files (
					etag BLOB PRIMARY KEY NOT NULL,
					rawsize INTEGER NOT NULL,
					ctype TEXT NOT NULL,
					body BLOB NOT NULL
				) STRICT;
				CREATE TABLE wikifiles (
					token TEXT NOT NULL,
					etag BLOB NOT NULL,
					name TEXT NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					FOREIGN KEY(etag) REFERENCES files(etag),
					PRIMARY KEY (token, name)
				) STRICT;
				CREATE TRIGGER files_cleanup AFTER DELETE ON wikifiles BEGIN
					DELETE FROM files WHERE etag = OLD.etag AND (SELECT COUNT(*) FROM wikifiles WHERE etag = OLD.etag) = 0;
				END;
				CREATE TABLE tiddlers (
					token TEXT NOT NULL,
					thash BLOB NOT NULL,
					iv BLOB,
					ct BLOB,
					sbiv BLOB,
					sbct BLOB,
					mtime INTEGER NOT NULL,
					deleted INTEGER NOT NULL DEFAULT 0,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, thash)
				) STRICT;
				CREATE INDEX idx_tiddlers_token_mtime ON tiddlers (token, mtime);
				PRAGMA user_version = 2;
				COMMIT;
			`);
		} else if (ver < 2) {
			this.execute(sql`
				PRAGMA foreign_keys = OFF;
				BEGIN TRANSACTION;

				DELETE FROM tiddlers WHERE token NOT IN (SELECT token FROM wikis);

				CREATE TABLE tiddlers_new (
					token TEXT NOT NULL,
					thash BLOB NOT NULL,
					iv BLOB,
					ct BLOB,
					sbiv BLOB,
					sbct BLOB,
					mtime INTEGER NOT NULL,
					deleted INTEGER NOT NULL DEFAULT 0,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, thash)
				) STRICT;

				INSERT INTO tiddlers_new (token, thash, iv, ct, sbiv, sbct, mtime, deleted)
				SELECT token, thash, iv, ct, sbiv, sbct, mtime, deleted FROM tiddlers;

				DROP TABLE tiddlers;
				ALTER TABLE tiddlers_new RENAME TO tiddlers;

				CREATE INDEX idx_tiddlers_token_mtime ON tiddlers (token, mtime);

				PRAGMA user_version = 2;
				PRAGMA foreign_key_check;
				COMMIT;
				PRAGMA foreign_keys = ON;
			`);
		}

		const verAfterV2 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV2 < 3) {
			const wikiCols = this.query<[number, string]>(sql`PRAGMA table_info(wikis)`).map((r) => r[1]);
			const addWatcherPubKeySql = wikiCols.includes('watcher_pubkey')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN watcher_pubkey TEXT;';
			this.execute(sql`
				BEGIN TRANSACTION;

				${addWatcherPubKeySql}

				CREATE TABLE IF NOT EXISTS server_config (
					key TEXT PRIMARY KEY NOT NULL,
					value TEXT NOT NULL
				) STRICT;

				CREATE TABLE IF NOT EXISTS push_subscriptions (
					token TEXT NOT NULL,
					endpoint TEXT NOT NULL,
					p256dh TEXT NOT NULL,
					auth TEXT NOT NULL,
					ua_hint TEXT,
					created_at INTEGER NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, endpoint)
				) STRICT;

				CREATE TABLE IF NOT EXISTS watcher_modules (
					token TEXT NOT NULL,
					watcher_id TEXT NOT NULL,
					code_hash TEXT NOT NULL,
					code_source TEXT NOT NULL,
					allowed_hosts TEXT NOT NULL,
					schedule_cron TEXT NOT NULL,
					timezone TEXT NOT NULL DEFAULT 'UTC',
					watched_items TEXT NOT NULL,
					signature TEXT NOT NULL,
					state_json TEXT NOT NULL DEFAULT '{}',
					last_run_at INTEGER NOT NULL DEFAULT 0,
					last_error TEXT,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, watcher_id)
				) STRICT;

				CREATE TABLE IF NOT EXISTS pending_watcher_patches (
					patch_id TEXT NOT NULL,
					token TEXT NOT NULL,
					watcher_id TEXT NOT NULL,
					patch_json TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, patch_id)
				) STRICT;

				CREATE TABLE IF NOT EXISTS scheduled_notifications (
					token TEXT NOT NULL,
					schedule_id TEXT NOT NULL,
					trigger_at INTEGER NOT NULL,
					payload_json TEXT NOT NULL,
					target_endpoint TEXT,
					created_at INTEGER NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, schedule_id)
				) STRICT;

				CREATE INDEX IF NOT EXISTS idx_scheduled_notif_trigger ON scheduled_notifications (trigger_at);

				PRAGMA user_version = 3;
				COMMIT;
			`);
		}

		const verAfterV3 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV3 < 4) {
			this.execute(sql`
				BEGIN TRANSACTION;
				INSERT INTO server_config (key, value) VALUES ('tombstone_horizon', '0')
				ON CONFLICT (key) DO NOTHING;
				PRAGMA user_version = 4;
				COMMIT;
			`);
		}

		const verAfterV4 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV4 < 5) {
			const wikiCols = this.query<[number, string]>(sql`PRAGMA table_info(wikis)`).map((r) => r[1]);
			const addHorizonSql = wikiCols.includes('tombstone_horizon')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN tombstone_horizon INTEGER NOT NULL DEFAULT 0;';
			const addLastMtimeSql = wikiCols.includes('last_mtime')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN last_mtime INTEGER NOT NULL DEFAULT 0;';
			this.execute(sql`
				BEGIN TRANSACTION;
				${addHorizonSql}
				${addLastMtimeSql}
				UPDATE wikis SET last_mtime = MAX(
					last_mtime,
					COALESCE((SELECT MAX(mtime) FROM tiddlers WHERE tiddlers.token = wikis.token), 0)
				);
				PRAGMA user_version = 5;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}

		const verAfterV5 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV5 < 6) {
			const wikiCols = this.query<[number, string]>(sql`PRAGMA table_info(wikis)`).map((r) => r[1]);
			const addKeyEnvelopeSql = wikiCols.includes('key_envelope')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN key_envelope TEXT;';
			const addKeyEnvelopeVersionSql = wikiCols.includes('key_envelope_version')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN key_envelope_version INTEGER NOT NULL DEFAULT 0;';
			this.execute(sql`
				BEGIN TRANSACTION;
				${addKeyEnvelopeSql}
				${addKeyEnvelopeVersionSql}
				PRAGMA user_version = 6;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}

		const verAfterV6 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV6 < 7) {
			const wikiCols = this.query<[number, string]>(sql`PRAGMA table_info(wikis)`).map((r) => r[1]);
			const addRequireDeviceAuthSql = wikiCols.includes('require_device_auth')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN require_device_auth INTEGER NOT NULL DEFAULT 1;';
			this.execute(sql`
				BEGIN IMMEDIATE;
				${addRequireDeviceAuthSql}

				CREATE TABLE IF NOT EXISTS wiki_devices (
					token TEXT NOT NULL,
					device_id TEXT NOT NULL,
					device_secret_hash TEXT NOT NULL,
					enc_meta_iv BLOB,
					enc_meta_ct BLOB,
					push_endpoint TEXT,
					created_at INTEGER NOT NULL,
					last_seen_at INTEGER NOT NULL,
					revoked_at INTEGER,
					PRIMARY KEY (token, device_id),
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
				) STRICT;

				CREATE INDEX IF NOT EXISTS idx_wiki_devices_token_active
					ON wiki_devices (token, revoked_at, last_seen_at);

				CREATE TABLE IF NOT EXISTS shared_tiddlers (
					share_id TEXT PRIMARY KEY NOT NULL,
					token TEXT NOT NULL,
					iv BLOB NOT NULL,
					ct BLOB NOT NULL,
					meta_iv BLOB,
					meta_ct BLOB,
					created_at INTEGER NOT NULL,
					expires_at INTEGER NOT NULL,
					max_views INTEGER,
					views_used INTEGER NOT NULL DEFAULT 0,
					revoked_at INTEGER,
					size_bytes INTEGER NOT NULL DEFAULT 0,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
				) STRICT;

				CREATE INDEX IF NOT EXISTS idx_shared_tiddlers_token
					ON shared_tiddlers (token, created_at);

				CREATE INDEX IF NOT EXISTS idx_shared_tiddlers_expires
					ON shared_tiddlers (expires_at);

				PRAGMA user_version = 7;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}
		const verAfterV7 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV7 < 8) {
			this.execute(sql`
				BEGIN;
				CREATE TABLE IF NOT EXISTS wiki_plugins (
					token TEXT PRIMARY KEY NOT NULL,
					plugins_br BLOB NOT NULL,
					plugins_sha1 BLOB NOT NULL,
					count INTEGER NOT NULL,
					rawsize INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
				) STRICT;
				PRAGMA user_version = 8;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}
		const verAfterV8 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV8 < 9) {
			const cols = this.query<[number, string]>('PRAGMA table_info(wiki_plugins)').map((r) => r[1]);
			this.execute(sql`
				BEGIN;
				${cols.includes('rev') ? '' : 'ALTER TABLE wiki_plugins ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;'}
				PRAGMA user_version = 9;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}
		const verAfterV9 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV9 < 10) {
			const wikiCols = this.query<[number, string]>('PRAGMA table_info(wikis)').map((r) => r[1]);
			const tidCols = this.query<[number, string]>('PRAGMA table_info(tiddlers)').map((r) => r[1]);
			const addNextSeqSql = wikiCols.includes('next_seq')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN next_seq INTEGER NOT NULL DEFAULT 0;';
			const addMinRetainedSeqSql = wikiCols.includes('min_retained_seq')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN min_retained_seq INTEGER NOT NULL DEFAULT 0;';
			const addServerSeqSql = tidCols.includes('server_seq')
				? ''
				: 'ALTER TABLE tiddlers ADD COLUMN server_seq INTEGER NOT NULL DEFAULT 0;';
			this.execute(sql`
				BEGIN IMMEDIATE;
				DROP TRIGGER IF EXISTS files_cleanup;
				DROP TABLE IF EXISTS wikifiles;
				DROP TABLE IF EXISTS files;
				${addNextSeqSql}
				${addMinRetainedSeqSql}
				${addServerSeqSql}
				CREATE INDEX IF NOT EXISTS idx_tiddlers_token_seq ON tiddlers (token, server_seq);
				WITH ranked AS (
					SELECT token, thash, ROW_NUMBER() OVER (PARTITION BY token ORDER BY mtime ASC, thash ASC) AS seq
					FROM tiddlers
				)
				UPDATE tiddlers
				SET server_seq = (
					SELECT seq FROM ranked
					WHERE ranked.token = tiddlers.token AND ranked.thash = tiddlers.thash
				)
				WHERE server_seq = 0;
				UPDATE wikis
				SET next_seq = MAX(
					next_seq,
					COALESCE((SELECT MAX(server_seq) FROM tiddlers WHERE tiddlers.token = wikis.token), 0)
				);
				PRAGMA user_version = 10;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}
		const verAfterV10 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV10 < 11) {
			const wikiCols = this.query<[number, string]>('PRAGMA table_info(wikis)').map((r) => r[1]);
			const addVaultAdminKeySql = wikiCols.includes('vault_admin_key')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN vault_admin_key TEXT;';
			this.execute(sql`
				BEGIN IMMEDIATE;
				${addVaultAdminKeySql}
				DROP TABLE IF EXISTS wiki_devices;
				CREATE TABLE wiki_devices (
					token TEXT NOT NULL,
					device_id TEXT NOT NULL,
					public_key TEXT NOT NULL,
					enc_meta_iv BLOB,
					enc_meta_ct BLOB,
					push_endpoint TEXT,
					created_at INTEGER NOT NULL,
					last_seen_at INTEGER NOT NULL,
					revoked_at INTEGER,
					wipe_requested INTEGER NOT NULL DEFAULT 0,
					PRIMARY KEY (token, device_id),
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
				) STRICT;
				CREATE INDEX IF NOT EXISTS idx_wiki_devices_token_active
					ON wiki_devices (token, revoked_at, last_seen_at);
				CREATE TABLE IF NOT EXISTS pairing_sessions (
					session_id TEXT PRIMARY KEY NOT NULL,
					token TEXT NOT NULL,
					short_code TEXT NOT NULL,
					flow_type TEXT NOT NULL,
					eph_pub_a TEXT,
					eph_pub_b TEXT,
					device_id_b TEXT,
					device_pub_b TEXT,
					device_hint TEXT,
					enc_payload TEXT,
					has_dek_payload INTEGER NOT NULL DEFAULT 0,
					status TEXT NOT NULL,
					attempts INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					expires_at INTEGER NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
				) STRICT;
				CREATE INDEX IF NOT EXISTS idx_pairing_sessions_token_status
					ON pairing_sessions (token, status, expires_at);
				CREATE INDEX IF NOT EXISTS idx_pairing_sessions_code
					ON pairing_sessions (token, short_code);
				PRAGMA user_version = 11;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}

		const verAfterV11 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV11 < 12) {
			this.execute(sql`
				BEGIN IMMEDIATE;
				CREATE TABLE IF NOT EXISTS admin_passkeys (
					cred_id TEXT PRIMARY KEY NOT NULL,
					public_key BLOB NOT NULL,
					sign_count INTEGER NOT NULL DEFAULT 0,
					transports TEXT,
					label TEXT NOT NULL DEFAULT '',
					created_at INTEGER NOT NULL,
					last_used_at INTEGER NOT NULL
				) STRICT;
				PRAGMA user_version = 12;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}

		const verAfterV12 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV12 < 13) {
			const wikiCols = this.query<[number, string]>('PRAGMA table_info(wikis)').map((r) => r[1]);
			const addReauthRequiredSql = wikiCols.includes('reauth_required')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN reauth_required INTEGER NOT NULL DEFAULT 0;';
			this.execute(sql`
				BEGIN IMMEDIATE;
				${addReauthRequiredSql}
				PRAGMA user_version = 13;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}

		const verAfterV13 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV13 < 14) {
			this.execute(sql`
				BEGIN IMMEDIATE;
				CREATE TABLE IF NOT EXISTS wiki_templates (
					template_id TEXT PRIMARY KEY NOT NULL,
					name TEXT NOT NULL,
					description TEXT NOT NULL DEFAULT '',
					source_filename TEXT NOT NULL DEFAULT '',
					sha256 TEXT NOT NULL,
					seed_br BLOB NOT NULL,
					raw_size INTEGER NOT NULL,
					tiddler_count INTEGER NOT NULL DEFAULT 0,
					plugin_count INTEGER NOT NULL DEFAULT 0,
					theme_count INTEGER NOT NULL DEFAULT 0,
					summary_json TEXT NOT NULL DEFAULT '{}',
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				) STRICT;
				CREATE TABLE IF NOT EXISTS wiki_pending_seeds (
					token TEXT PRIMARY KEY NOT NULL,
					template_id TEXT,
					template_name TEXT NOT NULL DEFAULT '',
					sha256 TEXT NOT NULL,
					seed_br BLOB NOT NULL,
					raw_size INTEGER NOT NULL,
					tiddler_count INTEGER NOT NULL DEFAULT 0,
					plugin_count INTEGER NOT NULL DEFAULT 0,
					theme_count INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE
				) STRICT;
				PRAGMA user_version = 14;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}

		const verAfterV14 = this.query<[number]>('PRAGMA user_version')[0][0];
		if (verAfterV14 < 15) {
			const wikiCols = this.query<[number, string]>('PRAGMA table_info(wikis)').map((r) => r[1]);
			const addCustomDomainSql = wikiCols.includes('custom_domain')
				? ''
				: 'ALTER TABLE wikis ADD COLUMN custom_domain TEXT;';
			this.execute(sql`
				BEGIN IMMEDIATE;
				${addCustomDomainSql}
				CREATE UNIQUE INDEX IF NOT EXISTS idx_wikis_custom_domain
					ON wikis (custom_domain) WHERE custom_domain IS NOT NULL;
				PRAGMA user_version = 15;
				COMMIT;
			`);
			this.#stmtCache.clear();
			this.#arrayStmtCache.clear();
		}

		// Ensure hot-path indexes exist without bumping schema user_version.
		this.execute(sql`
			CREATE INDEX IF NOT EXISTS idx_pairing_sessions_expires
				ON pairing_sessions (expires_at);
		`);
	}

	getServerConfig(key: string): string | undefined {
		const row = this.#getConfigStmt.get({ key }) as { value: string } | undefined;
		return row ? row.value : undefined;
	}

	setServerConfig(key: string, value: string): void {
		this.query(
			sql`INSERT INTO server_config (key, value) VALUES (:key, :value) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			{ key, value },
		);
	}

	deleteServerConfig(key: string): boolean {
		this.query(sql`DELETE FROM server_config WHERE key = :key`, { key });
		return this.#changes > 0;
	}

	getWiki(token: string): Wiki | undefined {
		const row = this.#wikiStmt.get({ token }) as Wiki | undefined;
		return row ? { ...row } : undefined;
	}

	getWikiByHalftoken(halftoken: string): Wiki | undefined {
		return this.getWikiByPrefix(halftoken);
	}

	getWikiByPrefix(halftoken: string): Wiki | undefined {
		if (!halftoken) return undefined;
		const upperBound = computePrefixUpperBound(halftoken);
		if (!upperBound) return undefined;
		const rows = this.#wikiPrefixStmt.all({ halftoken, upperBound }) as Wiki[];
		let matched: Wiki | undefined;
		for (const row of rows) {
			if (isExactHalftokenForWiki(halftoken, row.token) && !matched) {
				matched = row;
			}
		}
		return matched ? { ...matched } : undefined;
	}

	getWikiByDomain(domain: string): Wiki | undefined {
		const normalized = domain.trim().toLowerCase();
		if (!normalized) return undefined;
		const row = this.#wikiDomainStmt.get({ domain: normalized }) as Wiki | undefined;
		return row ? { ...row } : undefined;
	}

	listWikis(): Array<WikiSummary> {
		return this.queryEntries<
			{
				token: string;
				hasAuthcode: number;
				reauthRequired: number;
				salt?: string;
				note?: string;
				custom_domain?: string | null;
				watcher_pubkey?: string;
				tidsize: number;
			}
		>(sql`
			SELECT token, (authcode IS NOT NULL) AS hasAuthcode, (reauth_required != 0) AS reauthRequired, salt, note, custom_domain, watcher_pubkey, (
				SELECT sum(length(thash) + COALESCE(length(iv), 0) + COALESCE(length(ct), 0) + COALESCE(length(sbiv), 0) + COALESCE(length(sbct), 0))
				FROM tiddlers
				WHERE tiddlers.token = wikis.token
			) AS tidsize FROM wikis
		`).map((r) => ({
			token: r.token,
			hasAuthcode: Boolean(r.hasAuthcode),
			reauthRequired: Boolean(r.reauthRequired),
			salt: r.salt,
			note: r.note,
			customDomain: r.custom_domain ?? null,
			watcher_pubkey: r.watcher_pubkey,
			tidsize: r.tidsize,
		}));
	}

	listWikisRich(nowMs = Date.now()): Array<WikiAdminSummary> {
		return this.#queryWikiAdminSummaries(nowMs);
	}

	#queryWikiAdminSummaries(nowMs: number, token?: string): Array<WikiAdminSummary> {
		const whereClause = token ? 'WHERE w.token = :token' : '';
		const rows = this.queryEntries<{
			token: string;
			hasAuthcode: number;
			reauthRequired: number;
			salt?: string | null;
			note?: string | null;
			custom_domain?: string | null;
			watcher_pubkey?: string | null;
			key_envelope?: string | null;
			key_envelope_version: number;
			hasVaultAdminKey: number;
			last_mtime: number;
			next_seq: number;
			tidsize: number;
			activeTiddlers: number;
			tombstones: number;
			separateBodyBlobs: number;
			activeDeviceCount: number;
			revokedDeviceCount: number;
			pushSubCount: number;
			watcherCount: number;
			watcherErrorCount: number;
			pendingPatchCount: number;
			scheduledNotifCount: number;
			activeShareCount: number;
			seedTemplateId: string | null;
			seedTemplateName: string | null;
			seedSha256: string | null;
			seedRawSize: number | null;
			seedTiddlerCount: number | null;
			seedPluginCount: number | null;
			seedThemeCount: number | null;
			seedCreatedAt: number | null;
		}>(
			sql`
				SELECT
					w.token,
					(w.authcode IS NOT NULL) AS hasAuthcode,
					(w.reauth_required != 0) AS reauthRequired,
					w.salt,
					w.note,
					w.custom_domain,
					w.watcher_pubkey,
					w.key_envelope,
					COALESCE(w.key_envelope_version, 0) AS key_envelope_version,
					(w.vault_admin_key IS NOT NULL) AS hasVaultAdminKey,
					COALESCE(w.last_mtime, 0) AS last_mtime,
					COALESCE(w.next_seq, 0) AS next_seq,
					COALESCE((
						SELECT SUM(length(thash) + COALESCE(length(iv), 0) + COALESCE(length(ct), 0) + COALESCE(length(sbiv), 0) + COALESCE(length(sbct), 0))
						FROM tiddlers WHERE token = w.token
					), 0) AS tidsize,
					COALESCE((SELECT COUNT(*) FROM tiddlers WHERE token = w.token AND deleted = 0), 0) AS activeTiddlers,
					COALESCE((SELECT COUNT(*) FROM tiddlers WHERE token = w.token AND deleted != 0), 0) AS tombstones,
					COALESCE((SELECT COUNT(*) FROM tiddlers WHERE token = w.token AND sbct IS NOT NULL), 0) AS separateBodyBlobs,
					COALESCE((SELECT COUNT(*) FROM wiki_devices WHERE token = w.token AND revoked_at IS NULL), 0) AS activeDeviceCount,
					COALESCE((SELECT COUNT(*) FROM wiki_devices WHERE token = w.token AND revoked_at IS NOT NULL), 0) AS revokedDeviceCount,
					COALESCE((SELECT COUNT(*) FROM push_subscriptions WHERE token = w.token), 0) AS pushSubCount,
					COALESCE((SELECT COUNT(*) FROM watcher_modules WHERE token = w.token), 0) AS watcherCount,
					COALESCE((SELECT COUNT(*) FROM watcher_modules WHERE token = w.token AND last_error IS NOT NULL AND last_error != ''), 0) AS watcherErrorCount,
					COALESCE((SELECT COUNT(*) FROM pending_watcher_patches WHERE token = w.token), 0) AS pendingPatchCount,
					COALESCE((SELECT COUNT(*) FROM scheduled_notifications WHERE token = w.token), 0) AS scheduledNotifCount,
					COALESCE((SELECT COUNT(*) FROM shared_tiddlers WHERE token = w.token AND revoked_at IS NULL AND expires_at > :nowMs), 0) AS activeShareCount,
					s.template_id AS seedTemplateId,
					s.template_name AS seedTemplateName,
					s.sha256 AS seedSha256,
					s.raw_size AS seedRawSize,
					s.tiddler_count AS seedTiddlerCount,
					s.plugin_count AS seedPluginCount,
					s.theme_count AS seedThemeCount,
					s.created_at AS seedCreatedAt
				FROM wikis w
				LEFT JOIN wiki_pending_seeds s ON s.token = w.token
				${whereClause}
				ORDER BY COALESCE(w.last_mtime, 0) DESC, w.token ASC
			`,
			token ? { nowMs, token } : { nowMs },
		);

		return rows.map((r) => {
			const envMeta = parseEnvelopeMetadata(r.key_envelope, r.salt);
			const pendingSeed: PendingWikiSeedMeta | null = r.seedSha256
				? {
					templateId: r.seedTemplateId ?? null,
					templateName: r.seedTemplateName ?? '',
					sha256: r.seedSha256,
					rawSize: Number(r.seedRawSize ?? 0),
					tiddlerCount: Number(r.seedTiddlerCount ?? 0),
					pluginCount: Number(r.seedPluginCount ?? 0),
					themeCount: Number(r.seedThemeCount ?? 0),
					createdAt: Number(r.seedCreatedAt ?? 0),
				}
				: null;
			return {
				token: r.token,
				hasAuthcode: Boolean(r.hasAuthcode),
				reauthRequired: Boolean(r.reauthRequired),
				salt: r.salt ?? undefined,
				note: r.note ?? undefined,
				customDomain: r.custom_domain ?? null,
				watcher_pubkey: r.watcher_pubkey ?? undefined,
				tidsize: Number(r.tidsize ?? 0),
				encryptionVersion: envMeta.encryptionVersion,
				keyEnvelopeVersion: Number(r.key_envelope_version ?? 0),
				hasRecoveryKey: envMeta.hasRecoveryKey,
				prfSlotCount: envMeta.prfSlotCount,
				hasVaultAdminKey: Boolean(r.hasVaultAdminKey),
				hasWatcherPubKey: Boolean(r.watcher_pubkey),
				activeTiddlers: Number(r.activeTiddlers ?? 0),
				tombstones: Number(r.tombstones ?? 0),
				separateBodyBlobs: Number(r.separateBodyBlobs ?? 0),
				lastMtime: Number(r.last_mtime ?? 0),
				nextSeq: Number(r.next_seq ?? 0),
				activeDeviceCount: Number(r.activeDeviceCount ?? 0),
				revokedDeviceCount: Number(r.revokedDeviceCount ?? 0),
				pushSubCount: Number(r.pushSubCount ?? 0),
				watcherCount: Number(r.watcherCount ?? 0),
				watcherErrorCount: Number(r.watcherErrorCount ?? 0),
				pendingPatchCount: Number(r.pendingPatchCount ?? 0),
				scheduledNotifCount: Number(r.scheduledNotifCount ?? 0),
				activeShareCount: Number(r.activeShareCount ?? 0),
				pendingSeed,
			};
		});
	}

	getWikiAdminDetail(token: string, nowMs = Date.now()): WikiAdminDetail | undefined {
		const summary = this.#queryWikiAdminSummaries(nowMs, token)[0];
		if (!summary) return undefined;

		const devices: AdminDeviceInfo[] = this.listWikiDevices(token).map((d) => ({
			deviceId: d.device_id,
			hasPush: Boolean(d.push_endpoint),
			createdAt: Number(d.created_at),
			lastSeenAt: Number(d.last_seen_at),
			revokedAt: d.revoked_at ?? null,
			wipeRequested: Boolean(d.wipe_requested),
		}));

		const shares: AdminShareInfo[] = this.listShares(token, nowMs).map((s) => ({
			shareId: s.share_id,
			createdAt: Number(s.created_at),
			expiresAt: Number(s.expires_at),
			maxViews: s.max_views ?? null,
			viewsUsed: Number(s.views_used ?? 0),
			sizeBytes: Number(s.size_bytes ?? 0),
		}));

		const patchCounts = new Map<string, number>();
		const patchRows = this.queryEntries<{ watcher_id: string; cnt: number }>(
			sql`SELECT watcher_id, COUNT(*) AS cnt FROM pending_watcher_patches WHERE token = :token GROUP BY watcher_id`,
			{ token },
		);
		for (const pr of patchRows) {
			patchCounts.set(pr.watcher_id, Number(pr.cnt ?? 0));
		}

		const watchers: AdminWatcherInfo[] = this.listWatcherModules(token).map((w) => ({
			watcherId: w.watcher_id,
			scheduleCron: w.schedule_cron,
			timezone: w.timezone || 'UTC',
			allowedHosts: w.allowed_hosts,
			lastRunAt: Number(w.last_run_at ?? 0),
			lastError: w.last_error || null,
			pendingPatchCount: patchCounts.get(w.watcher_id) ?? 0,
		}));

		const pushSubscriptions: AdminPushSubInfo[] = this.listPushSubscriptions(token).map((p) => ({
			endpointHost: redactPushEndpointHost(p.endpoint),
			uaHint: p.ua_hint ?? null,
			createdAt: Number(p.created_at),
		}));

		const scheduledNotifications: AdminScheduledNotifInfo[] = this.listScheduledNotifications(token).map((n) => ({
			scheduleId: n.schedule_id,
			triggerAt: Number(n.trigger_at),
			createdAt: Number(n.created_at),
		}));

		const activePairingSessions = Number(
			this.query<[number]>(
				sql`SELECT COUNT(*) FROM pairing_sessions WHERE token = :token AND expires_at > :nowMs`,
				{ token, nowMs },
			)[0]?.[0] ?? 0,
		);

		return {
			summary,
			devices,
			shares,
			watchers,
			pushSubscriptions,
			scheduledNotifications,
			activePairingSessions,
		};
	}

	createWiki(token: string, note?: string, customDomain?: string | null) {
		const normalizedDomain = customDomain?.trim().toLowerCase() || null;
		if (normalizedDomain !== null) {
			this.query(
				sql`INSERT INTO wikis (token, note, custom_domain) VALUES (:token, :note, :customDomain)`,
				{ token, note, customDomain: normalizedDomain },
			);
			return;
		}
		this.query(sql`INSERT INTO wikis (token, note) VALUES (:token, :note)`, { token, note });
	}

	updateWikiNote(token: string, note: string | null): boolean {
		this.query(sql`UPDATE wikis SET note = :note WHERE token = :token`, { token, note });
		return this.#changes > 0;
	}

	updateWikiDomain(
		token: string,
		customDomain: string | null,
	): { ok: true } | { ok: false; reason: 'not_found' | 'conflict' } {
		const normalizedDomain = customDomain?.trim().toLowerCase() || null;
		try {
			this.query(sql`UPDATE wikis SET custom_domain = :customDomain WHERE token = :token`, {
				token,
				customDomain: normalizedDomain,
			});
			return this.#changes > 0 ? { ok: true } : { ok: false, reason: 'not_found' };
		} catch (e) {
			const msg = String((e as Error)?.message || e);
			if (/UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/i.test(msg)) {
				return { ok: false, reason: 'conflict' };
			}
			throw e;
		}
	}

	listCustomDomains(): string[] {
		return this.query<[string]>(
			sql`SELECT custom_domain FROM wikis WHERE custom_domain IS NOT NULL ORDER BY custom_domain ASC`,
		).map((r) => r[0]);
	}

	updateWikiAuthcode(token: string, authcode?: string | null) {
		this.query(sql`UPDATE wikis SET authcode = :authcode WHERE token = :token`, { token, authcode });
	}

	updateWikiSalt(token: string, salt: string) {
		this.query(sql`UPDATE wikis SET salt = :salt WHERE token = :token`, { token, salt });
	}

	updateWikiWatcherPubKey(token: string, pubkey?: string | null) {
		this.query(sql`UPDATE wikis SET watcher_pubkey = :pubkey WHERE token = :token`, { token, pubkey });
	}

	bindWikiAuthcodeIfUnset(token: string, authcode: string): boolean {
		this.query(
			sql`UPDATE wikis SET authcode = :authcode WHERE token = :token AND authcode IS NULL`,
			{ token, authcode },
		);
		return this.#changes > 0;
	}

	bindWikiSaltIfUnset(token: string, salt: string): boolean {
		this.query(
			sql`UPDATE wikis SET salt = :salt WHERE token = :token AND salt IS NULL`,
			{ token, salt },
		);
		return this.#changes > 0;
	}

	bindWikiWatcherPubKeyIfUnset(token: string, pubkey: string): boolean {
		this.query(
			sql`UPDATE wikis SET watcher_pubkey = :pubkey WHERE token = :token AND watcher_pubkey IS NULL`,
			{ token, pubkey },
		);
		return this.#changes > 0;
	}

	updateWikiKeyEnvelope(
		token: string,
		envelopeJson: string,
		expectedVersion: number,
		salt?: string,
	): UpdateKeyEnvelopeResult {
		let result: UpdateKeyEnvelopeResult = {
			ok: false,
			conflict: true,
			currentEnvelope: null,
			currentVersion: 0,
		};
		this.transaction(() => {
			if (typeof salt === 'string' && salt.length > 0) {
				this.query(
					sql`UPDATE wikis
						SET key_envelope = :envelopeJson,
							key_envelope_version = key_envelope_version + 1,
							salt = :salt
						WHERE token = :token AND key_envelope_version = :expectedVersion`,
					{ token, envelopeJson, expectedVersion, salt },
				);
			} else {
				this.query(
					sql`UPDATE wikis
						SET key_envelope = :envelopeJson,
							key_envelope_version = key_envelope_version + 1
						WHERE token = :token AND key_envelope_version = :expectedVersion`,
					{ token, envelopeJson, expectedVersion },
				);
			}
			if (this.#changes > 0) {
				result = { ok: true, version: expectedVersion + 1 };
				return;
			}
			const current = this.getWiki(token);
			result = {
				ok: false,
				conflict: true,
				currentEnvelope: current?.key_envelope ?? null,
				currentVersion: current?.key_envelope_version ?? 0,
			};
		});
		return result;
	}

	bindWikiVaultAdminKeyIfUnset(token: string, vaultAdminKey: string): boolean {
		this.query(
			sql`UPDATE wikis SET vault_admin_key = :vaultAdminKey WHERE token = :token AND vault_admin_key IS NULL`,
			{ token, vaultAdminKey },
		);
		return this.#changes > 0;
	}

	clearWikiAuth(token: string): void {
		this.transaction(() => {
			this.query(
				sql`UPDATE wikis SET authcode = NULL, salt = NULL, watcher_pubkey = NULL, key_envelope = NULL, key_envelope_version = 0, require_device_auth = 1, vault_admin_key = NULL, reauth_required = 1 WHERE token = :token`,
				{ token },
			);
			this.query(sql`DELETE FROM watcher_modules WHERE token = :token`, { token });
			this.query(sql`DELETE FROM wiki_devices WHERE token = :token`, { token });
			this.query(sql`DELETE FROM pairing_sessions WHERE token = :token`, { token });
			this.query(sql`DELETE FROM push_subscriptions WHERE token = :token`, { token });
			this.query(sql`DELETE FROM shared_tiddlers WHERE token = :token`, { token });
		});
	}

	clearWikiReauthRequired(token: string): void {
		this.query(sql`UPDATE wikis SET reauth_required = 0 WHERE token = :token`, { token });
	}

	deleteWiki(token: string) {
		this.query(sql`DELETE FROM wikis WHERE token = :token`, { token });
	}

	getWikiSeqState(token: string): { nextSeq: number; minRetainedSeq: number } {
		const row = this.#wikiSeqStmt.get({ token }) as { next_seq: number; min_retained_seq: number } | undefined;
		return {
			nextSeq: Number(row?.next_seq ?? 0),
			minRetainedSeq: Number(row?.min_retained_seq ?? 0),
		};
	}

	listLiveThashes(token: string): Uint8Array[] {
		const rows = this.#liveThashesStmt.all({ token }) as Array<{ thash: Uint8Array }>;
		return rows.map((r) => r.thash);
	}

	tiddlersChangedSinceSeq(token: string, sinceSeq: number, maxSeq: number, limit: number): Tiddler[] {
		const rows = this.#changedSinceSeqStmt.all({
			token,
			sinceSeq,
			maxSeq,
			limit,
		}) as Array<{
			thash: Uint8Array;
			iv?: Uint8Array;
			ct?: Uint8Array;
			sbiv?: Uint8Array;
			sbct?: Uint8Array;
			mtime: number;
			deleted: number;
			server_seq: number;
		}>;
		return rows.map((r) => ({
			thash: r.thash,
			iv: r.iv,
			ct: r.ct,
			sbiv: r.sbiv,
			sbct: r.sbct,
			mtime: parseTime(r.mtime),
			deleted: Boolean(r.deleted),
			serverSeq: Number(r.server_seq ?? 0),
		}));
	}

	getTiddlersByThashes(token: string, thashes: Uint8Array[]): Tiddler[] {
		const out: Tiddler[] = [];
		for (const thash of thashes) {
			const row = this.getTiddler(token, thash);
			if (row) out.push(row);
		}
		return out;
	}

	getTiddler(token: string, thash: Uint8Array): Tiddler | undefined {
		const row = this.#tiddlerStmt.get({ token, thash }) as {
			thash: Uint8Array;
			iv?: Uint8Array;
			ct?: Uint8Array;
			sbiv?: Uint8Array;
			sbct?: Uint8Array;
			mtime: number;
			deleted: number;
			server_seq: number;
		} | undefined;
		if (!row) return undefined;
		return {
			thash: row.thash,
			iv: row.iv,
			ct: row.ct,
			sbiv: row.sbiv,
			sbct: row.sbct,
			mtime: parseTime(row.mtime),
			deleted: Boolean(row.deleted),
			serverSeq: Number(row.server_seq ?? 0),
		};
	}

	maxMtime(token: string): number {
		const row = this.#maxMtimeStmt.get({ token }) as { mtime: number | null } | undefined;
		const tidMax = row && row.mtime !== null ? row.mtime : 0;
		const wiki = this.getWiki(token);
		return Math.max(tidMax, wiki?.last_mtime ?? 0);
	}

	upsertTiddler(
		token: string,
		tiddler: UpsertTiddlerInput,
		writeMtimeMs?: number,
	): { success: boolean; conflict?: boolean; serverSeq?: number; mtime?: number } {
		let out: { success: boolean; conflict?: boolean; serverSeq?: number; mtime?: number } = {
			success: false,
			conflict: true,
		};
		const run = () => {
			const clientMtimeMs = tiddler.mtime.getTime();
			const finalMtimeMs = writeMtimeMs !== undefined ? writeMtimeMs : clientMtimeMs;
			const isDeleted = Boolean(tiddler.deleted);
			const hasSoftDeletePayload = isDeleted && tiddler.ct !== undefined && tiddler.ct !== null;
			const retainExistingPayload = isDeleted && Boolean(tiddler.retainPayload) && !hasSoftDeletePayload;

			let storedIv: Uint8Array | undefined = tiddler.iv;
			let storedCt: Uint8Array | undefined = tiddler.ct;
			let storedSbiv: Uint8Array | undefined = tiddler.sbiv;
			let storedSbct: Uint8Array | undefined = tiddler.sbct;

			if (isDeleted) {
				if (hasSoftDeletePayload) {
					const withinBinaryCap = tiddler.sbct !== undefined &&
						tiddler.sbct !== null &&
						tiddler.sbct.byteLength <= TRASH_BINARY_MAX_BYTES;
					storedSbiv = withinBinaryCap ? tiddler.sbiv : undefined;
					storedSbct = withinBinaryCap ? tiddler.sbct : undefined;
				} else {
					storedIv = undefined;
					storedCt = undefined;
					storedSbiv = undefined;
					storedSbct = undefined;
				}
			}

			const nextSeq = this.getWikiSeqState(token).nextSeq + 1;
			const params = normalizeParams({
				token,
				thash: tiddler.thash,
				iv: storedIv,
				ct: storedCt,
				sbiv: storedSbiv,
				sbct: storedSbct,
				mtime: finalMtimeMs,
				deleted: isDeleted ? 1 : 0,
				serverSeq: nextSeq,
			})!;

			// Try insert first (handles the common case of new tiddlers).
			this.#changes = Number(this.#insertStmt.run(params).changes);
			if (this.#changes > 0) {
				const upsertChanges = this.#changes;
				this.query(
					sql`UPDATE wikis SET next_seq = MAX(next_seq, :serverSeq), last_mtime = MAX(last_mtime, :mtime) WHERE token = :token`,
					{ token, serverSeq: nextSeq, mtime: finalMtimeMs },
				);
				this.#changes = upsertChanges;
				out = { success: true, serverSeq: nextSeq, mtime: finalMtimeMs };
				return;
			}

			// Row exists - attempt atomic conditional update.
			if (tiddler.baseSeq === null || tiddler.baseMtime === null) {
				// Concurrent offline creation collision: row already exists on server.
				out = { success: false, conflict: true };
				return;
			}
			if (tiddler.baseSeq !== undefined) {
				if (retainExistingPayload) {
					this.#changes = Number(
						this.#updateRetainWithBaseSeqStmt.run({
							token,
							thash: tiddler.thash,
							mtime: finalMtimeMs,
							serverSeq: nextSeq,
							maxTrashBinaryBytes: TRASH_BINARY_MAX_BYTES,
							baseSeq: tiddler.baseSeq,
						}).changes,
					);
				} else {
					this.#changes = Number(
						this.#updateWithBaseSeqStmt.run({
							...params,
							baseSeq: tiddler.baseSeq,
						}).changes,
					);
				}
			} else if (tiddler.baseMtime !== undefined) {
				if (retainExistingPayload) {
					this.#changes = Number(
						this.#updateRetainWithBaseMtimeStmt.run({
							token,
							thash: tiddler.thash,
							mtime: finalMtimeMs,
							serverSeq: nextSeq,
							maxTrashBinaryBytes: TRASH_BINARY_MAX_BYTES,
							baseMtime: tiddler.baseMtime.getTime(),
						}).changes,
					);
				} else {
					this.#changes = Number(
						this.#updateWithBaseMtimeStmt.run({
							...params,
							baseMtime: tiddler.baseMtime.getTime(),
						}).changes,
					);
				}
			} else {
				// Backward compatibility: clamp clientMtime to prevent far-future OCC bypass.
				const safeClientMtimeMs = Math.min(clientMtimeMs, Date.now() + 60_000);
				if (retainExistingPayload) {
					this.#changes = Number(
						this.#updateRetainWithMtimeStmt.run({
							token,
							thash: tiddler.thash,
							mtime: finalMtimeMs,
							serverSeq: nextSeq,
							maxTrashBinaryBytes: TRASH_BINARY_MAX_BYTES,
							clientMtime: safeClientMtimeMs,
						}).changes,
					);
				} else {
					this.#changes = Number(
						this.#updateWithMtimeStmt.run({
							...params,
							clientMtime: safeClientMtimeMs,
						}).changes,
					);
				}
			}

			if (this.#changes > 0) {
				const upsertChanges = this.#changes;
				this.query(
					sql`UPDATE wikis SET next_seq = MAX(next_seq, :serverSeq), last_mtime = MAX(last_mtime, :mtime) WHERE token = :token`,
					{ token, serverSeq: nextSeq, mtime: finalMtimeMs },
				);
				this.#changes = upsertChanges;
				out = { success: true, serverSeq: nextSeq, mtime: finalMtimeMs };
				return;
			}
			out = { success: false, conflict: true };
		};

		if (this.#txnDepth === 0) {
			this.transaction(run);
		} else {
			run();
		}
		return out;
	}

	stripExpiredTrashPayloads(cutoffMs?: number): number {
		const effectiveCutoffMs = cutoffMs !== undefined ? cutoffMs : Date.now() - DEFAULT_TRASH_RETENTION_MS;
		if (!Number.isFinite(effectiveCutoffMs) || effectiveCutoffMs <= 0) return 0;
		this.query(
			sql`
				UPDATE tiddlers
				SET iv = NULL, ct = NULL, sbiv = NULL, sbct = NULL
				WHERE deleted = 1 AND mtime < :cutoffMs
					AND (iv IS NOT NULL OR ct IS NOT NULL OR sbiv IS NOT NULL OR sbct IS NOT NULL)
			`,
			{ cutoffMs: effectiveCutoffMs },
		);
		return this.#changes;
	}

	getTombstoneHorizon(): number {
		const raw = this.getServerConfig('tombstone_horizon');
		const n = raw ? Number(raw) : 0;
		return Number.isFinite(n) ? n : 0;
	}

	pruneTombstones(cutoffMs: number): number {
		if (!Number.isFinite(cutoffMs) || cutoffMs <= 0) return 0;
		let pruned = 0;
		this.transaction(() => {
			this.query(
				sql`
					UPDATE wikis
					SET
						last_mtime = MAX(
							last_mtime,
							COALESCE((
								SELECT MAX(mtime) FROM tiddlers
								WHERE tiddlers.token = wikis.token AND deleted = 1 AND mtime < :cutoffMs
							), 0)
						),
						tombstone_horizon = MAX(tombstone_horizon, :cutoffMs),
						min_retained_seq = MAX(
							min_retained_seq,
							COALESCE((
								SELECT MAX(server_seq) FROM tiddlers
								WHERE tiddlers.token = wikis.token AND deleted = 1 AND mtime < :cutoffMs
							), 0)
						)
					WHERE EXISTS (
						SELECT 1 FROM tiddlers
						WHERE tiddlers.token = wikis.token AND deleted = 1 AND mtime < :cutoffMs
					)
				`,
				{ cutoffMs },
			);
			this.query(
				sql`UPDATE wikis SET next_seq = MAX(next_seq, min_retained_seq) WHERE min_retained_seq > next_seq`,
			);
			this.query(sql`DELETE FROM tiddlers WHERE deleted = 1 AND mtime < :cutoffMs`, { cutoffMs });
			pruned = this.#changes;
			if (pruned > 0) {
				const nextHorizon = Math.max(this.getTombstoneHorizon(), cutoffMs);
				this.setServerConfig('tombstone_horizon', String(nextHorizon));
			}
		});
		return pruned;
	}

	upsertPushSubscription(sub: PushSubscriptionRow): void {
		this.transaction(() => {
			this.query(
				sql`
					INSERT INTO push_subscriptions (token, endpoint, p256dh, auth, ua_hint, created_at)
					VALUES (:token, :endpoint, :p256dh, :auth, :ua_hint, :created_at)
					ON CONFLICT (token, endpoint) DO UPDATE SET
						p256dh = excluded.p256dh,
						auth = excluded.auth,
						ua_hint = excluded.ua_hint,
						created_at = excluded.created_at
				`,
				{
					token: sub.token,
					endpoint: sub.endpoint,
					p256dh: sub.p256dh,
					auth: sub.auth,
					ua_hint: sub.ua_hint ?? null,
					created_at: sub.created_at,
				},
			);
			this.enforcePushSubscriptionCap(sub.token, 32);
		});
	}

	enforcePushSubscriptionCap(token: string, maxSubs = 32): void {
		this.query(
			sql`
				DELETE FROM push_subscriptions
				WHERE rowid IN (
					SELECT rid FROM (
						SELECT rowid AS rid,
							ROW_NUMBER() OVER (ORDER BY created_at DESC, rowid DESC) AS rn
						FROM push_subscriptions
						WHERE token = :token
					) WHERE rn > :maxSubs
				)
			`,
			{ token, maxSubs },
		);
	}

	deletePushSubscription(token: string, endpoint: string): void {
		this.query(sql`DELETE FROM push_subscriptions WHERE token = :token AND endpoint = :endpoint`, { token, endpoint });
	}

	deleteAllPushSubscriptions(token: string): void {
		this.query(sql`DELETE FROM push_subscriptions WHERE token = :token`, { token });
	}

	listPushSubscriptions(token: string): Array<PushSubscriptionRow> {
		return this.queryEntries<PushSubscriptionRow>(
			sql`SELECT token, endpoint, p256dh, auth, ua_hint, created_at FROM push_subscriptions WHERE token = :token ORDER BY created_at ASC`,
			{ token },
		);
	}

	upsertWatcherModule(watcher: Omit<WatcherModuleRow, 'state_json' | 'last_run_at' | 'last_error'>): void {
		this.query(
			sql`
				INSERT INTO watcher_modules (
					token, watcher_id, code_hash, code_source, allowed_hosts, schedule_cron, timezone, watched_items, signature
				) VALUES (
					:token, :watcher_id, :code_hash, :code_source, :allowed_hosts, :schedule_cron, :timezone, :watched_items, :signature
				)
				ON CONFLICT (token, watcher_id) DO UPDATE SET
					code_hash = excluded.code_hash,
					code_source = excluded.code_source,
					allowed_hosts = excluded.allowed_hosts,
					schedule_cron = excluded.schedule_cron,
					timezone = excluded.timezone,
					watched_items = excluded.watched_items,
					signature = excluded.signature
			`,
			watcher,
		);
	}

	deleteWatcherModule(token: string, watcherId: string): void {
		this.query(sql`DELETE FROM watcher_modules WHERE token = :token AND watcher_id = :watcherId`, {
			token,
			watcherId,
		});
	}

	getWatcherModule(token: string, watcherId: string): WatcherModuleRow | undefined {
		const rows = this.queryEntries<WatcherModuleRow>(
			sql`
				SELECT token, watcher_id, code_hash, code_source, allowed_hosts, schedule_cron, timezone, watched_items, signature, state_json, last_run_at, last_error
				FROM watcher_modules WHERE token = :token AND watcher_id = :watcherId
			`,
			{ token, watcherId },
		);
		return rows[0];
	}

	listWatcherModules(token: string): Array<WatcherModuleRow> {
		return this.queryEntries<WatcherModuleRow>(
			sql`
				SELECT token, watcher_id, code_hash, code_source, allowed_hosts, schedule_cron, timezone, watched_items, signature, state_json, last_run_at, last_error
				FROM watcher_modules WHERE token = :token ORDER BY watcher_id ASC
			`,
			{ token },
		);
	}

	getAllWatcherModules(): Array<WatcherModuleRow> {
		return this.queryEntries<WatcherModuleRow>(
			sql`
				SELECT token, watcher_id, code_hash, code_source, allowed_hosts, schedule_cron, timezone, watched_items, signature, state_json, last_run_at, last_error
				FROM watcher_modules ORDER BY token ASC, watcher_id ASC
			`,
		);
	}

	updateWatcherRunState(
		token: string,
		watcherId: string,
		stateJson: string,
		lastRunAt: number,
		lastError: string | null = null,
	): void {
		this.query(
			sql`
				UPDATE watcher_modules
				SET state_json = :stateJson, last_run_at = :lastRunAt, last_error = :lastError
				WHERE token = :token AND watcher_id = :watcherId
			`,
			{ token, watcherId, stateJson, lastRunAt, lastError },
		);
	}

	upsertPendingPatch(patch: PendingWatcherPatchRow): void {
		this.query(
			sql`
				INSERT INTO pending_watcher_patches (patch_id, token, watcher_id, patch_json, created_at)
				VALUES (:patch_id, :token, :watcher_id, :patch_json, :created_at)
				ON CONFLICT (token, patch_id) DO UPDATE SET
					patch_json = excluded.patch_json,
					created_at = excluded.created_at
			`,
			patch,
		);
	}

	listPendingPatches(token: string): Array<PendingWatcherPatchRow> {
		return this.queryEntries<PendingWatcherPatchRow>(
			sql`
				SELECT patch_id, token, watcher_id, patch_json, created_at
				FROM pending_watcher_patches WHERE token = :token ORDER BY created_at ASC
			`,
			{ token },
		);
	}

	deletePendingPatches(token: string, patchIds: string[]): void {
		if (patchIds.length === 0) return;
		this.transaction(() => {
			for (const patchId of patchIds) {
				this.query(sql`DELETE FROM pending_watcher_patches WHERE token = :token AND patch_id = :patchId`, {
					token,
					patchId,
				});
			}
		});
	}

	deletePendingPatchesForWatcher(token: string, watcherId: string): number {
		this.query(
			sql`DELETE FROM pending_watcher_patches WHERE token = :token AND watcher_id = :watcherId`,
			{ token, watcherId },
		);
		return this.#changes;
	}

	upsertScheduledNotification(row: ScheduledNotificationRow): void {
		this.query(
			sql`
				INSERT INTO scheduled_notifications (token, schedule_id, trigger_at, payload_json, target_endpoint, created_at)
				VALUES (:token, :schedule_id, :trigger_at, :payload_json, :target_endpoint, :created_at)
				ON CONFLICT (token, schedule_id) DO UPDATE SET
					trigger_at = excluded.trigger_at,
					payload_json = excluded.payload_json,
					target_endpoint = excluded.target_endpoint,
					created_at = MAX(scheduled_notifications.created_at + 1, excluded.created_at)
			`,
			{
				token: row.token,
				schedule_id: row.schedule_id,
				trigger_at: row.trigger_at,
				payload_json: row.payload_json,
				target_endpoint: row.target_endpoint ?? null,
				created_at: row.created_at,
			},
		);
	}

	deleteScheduledNotifications(token: string, scheduleIds: string[]): void {
		if (scheduleIds.length === 0) return;
		this.transaction(() => {
			for (const scheduleId of scheduleIds) {
				this.query(
					sql`DELETE FROM scheduled_notifications WHERE token = :token AND schedule_id = :scheduleId`,
					{ token, scheduleId },
				);
			}
		});
	}

	deleteScheduledNotificationIfUnchanged(token: string, scheduleId: string, createdAt: number): boolean {
		this.query(
			sql`
				DELETE FROM scheduled_notifications
				WHERE token = :token AND schedule_id = :scheduleId AND created_at = :createdAt
			`,
			{ token, scheduleId, createdAt },
		);
		return this.#changes > 0;
	}

	runMaintenance(nowMs: number): { prunedPatches: number } {
		const cutoffMs = nowMs - 30 * 24 * 60 * 60 * 1000;
		let prunedPatches = 0;
		this.transaction(() => {
			this.query(sql`DELETE FROM pending_watcher_patches WHERE created_at < :cutoffMs`, { cutoffMs });
			prunedPatches += this.#changes;
			this.query(
				sql`
					DELETE FROM pending_watcher_patches
					WHERE rowid IN (
						SELECT rid FROM (
							SELECT rowid AS rid,
								ROW_NUMBER() OVER (PARTITION BY token ORDER BY created_at DESC, rowid DESC) AS rn
							FROM pending_watcher_patches
						) WHERE rn > 200
					)
				`,
			);
			prunedPatches += this.#changes;
		});
		if (this.#isFileBacked) {
			try {
				this.#db.exec('PRAGMA wal_checkpoint(PASSIVE);');
			} catch (_e) {
				// ignore checkpoint failures during maintenance
			}
		}
		return { prunedPatches };
	}

	listDueScheduledNotifications(nowMs: number): Array<ScheduledNotificationRow> {
		return this.queryEntries<ScheduledNotificationRow>(
			sql`
				SELECT token, schedule_id, trigger_at, payload_json, target_endpoint, created_at
				FROM scheduled_notifications WHERE trigger_at <= :nowMs ORDER BY trigger_at ASC
			`,
			{ nowMs },
		);
	}

	listScheduledNotifications(token: string): Array<ScheduledNotificationRow> {
		return this.queryEntries<ScheduledNotificationRow>(
			sql`
				SELECT token, schedule_id, trigger_at, payload_json, target_endpoint, created_at
				FROM scheduled_notifications WHERE token = :token ORDER BY trigger_at ASC
			`,
			{ token },
		);
	}

	upsertWikiDevice(
		device: Omit<WikiDeviceRow, 'revoked_at' | 'wipe_requested'> & {
			revoked_at?: number | null;
			wipe_requested?: number;
		},
		maxDevicesPerWiki = DEFAULT_MAX_DEVICES_PER_WIKI,
	): { ok: boolean; reason?: 'limit' | 'revoked' } {
		let result: { ok: boolean; reason?: 'limit' | 'revoked' } = { ok: true };
		this.transaction(() => {
			const existing = this.queryEntries<{ revoked_at: number | null; public_key: string }>(
				sql`SELECT revoked_at, public_key FROM wiki_devices WHERE token = :token AND device_id = :device_id`,
				{ token: device.token, device_id: device.device_id },
			)[0];
			if (existing) {
				if (
					(existing.revoked_at !== null && existing.revoked_at !== undefined) ||
					existing.public_key !== device.public_key
				) {
					result = { ok: false, reason: 'revoked' };
					return;
				}
				this.query(
					sql`
						UPDATE wiki_devices
						SET public_key = :public_key,
							enc_meta_iv = COALESCE(:enc_meta_iv, enc_meta_iv),
							enc_meta_ct = COALESCE(:enc_meta_ct, enc_meta_ct),
							push_endpoint = CASE WHEN :has_push_endpoint = 1 THEN :push_endpoint ELSE push_endpoint END,
							last_seen_at = MAX(last_seen_at, :last_seen_at)
						WHERE token = :token AND device_id = :device_id AND revoked_at IS NULL
					`,
					{
						token: device.token,
						device_id: device.device_id,
						public_key: device.public_key,
						enc_meta_iv: device.enc_meta_iv ?? null,
						enc_meta_ct: device.enc_meta_ct ?? null,
						has_push_endpoint: device.push_endpoint !== undefined ? 1 : 0,
						push_endpoint: device.push_endpoint ?? null,
						last_seen_at: device.last_seen_at,
					},
				);
				return;
			}

			const activeCount = this.query<[number]>(
				sql`SELECT count(*) FROM wiki_devices WHERE token = :token AND revoked_at IS NULL`,
				{ token: device.token },
			)[0][0];
			if (Number(activeCount) >= maxDevicesPerWiki) {
				result = { ok: false, reason: 'limit' };
				return;
			}

			this.query(
				sql`
					INSERT INTO wiki_devices (
						token, device_id, public_key, enc_meta_iv, enc_meta_ct, push_endpoint, created_at, last_seen_at, revoked_at, wipe_requested
					) VALUES (
						:token, :device_id, :public_key, :enc_meta_iv, :enc_meta_ct, :push_endpoint, :created_at, :last_seen_at, NULL, 0
					)
				`,
				{
					token: device.token,
					device_id: device.device_id,
					public_key: device.public_key,
					enc_meta_iv: device.enc_meta_iv ?? null,
					enc_meta_ct: device.enc_meta_ct ?? null,
					push_endpoint: device.push_endpoint ?? null,
					created_at: device.created_at,
					last_seen_at: device.last_seen_at,
				},
			);
		});
		return result;
	}

	getWikiDevice(token: string, deviceId: string): WikiDeviceRow | undefined {
		const rows = this.queryEntries<WikiDeviceRow>(
			sql`
				SELECT token, device_id, public_key, enc_meta_iv, enc_meta_ct, push_endpoint, created_at, last_seen_at, revoked_at, wipe_requested
				FROM wiki_devices WHERE token = :token AND device_id = :deviceId
			`,
			{ token, deviceId },
		);
		return rows[0];
	}

	hasActiveWikiDevice(deviceId: string): boolean {
		const rows = this.queryEntries<{ ok: number }>(
			sql`
				SELECT 1 AS ok
				FROM wiki_devices
				WHERE device_id = :deviceId AND revoked_at IS NULL
				LIMIT 1
			`,
			{ deviceId },
		);
		return rows.length > 0;
	}

	listWikiDevices(token: string): Array<WikiDeviceRow> {
		return this.queryEntries<WikiDeviceRow>(
			sql`
				SELECT token, device_id, public_key, enc_meta_iv, enc_meta_ct, push_endpoint, created_at, last_seen_at, revoked_at, wipe_requested
				FROM wiki_devices
				WHERE token = :token
				ORDER BY (revoked_at IS NOT NULL) ASC, last_seen_at DESC, created_at ASC
			`,
			{ token },
		);
	}

	renameWikiDevice(
		token: string,
		deviceId: string,
		encMetaIv: Uint8Array | null,
		encMetaCt: Uint8Array | null,
	): boolean {
		this.query(
			sql`
				UPDATE wiki_devices
				SET enc_meta_iv = :encMetaIv, enc_meta_ct = :encMetaCt
				WHERE token = :token AND device_id = :deviceId AND revoked_at IS NULL
			`,
			{ token, deviceId, encMetaIv, encMetaCt },
		);
		return this.#changes > 0;
	}

	touchWikiDeviceLastSeen(
		token: string,
		deviceId: string,
		nowMs: number,
		minIntervalMs = DEFAULT_DEVICE_LAST_SEEN_THROTTLE_MS,
	): boolean {
		const cutoff = nowMs - Math.max(0, minIntervalMs);
		this.query(
			sql`
				UPDATE wiki_devices
				SET last_seen_at = :nowMs
				WHERE token = :token AND device_id = :deviceId AND revoked_at IS NULL AND last_seen_at <= :cutoff
			`,
			{ token, deviceId, nowMs, cutoff },
		);
		return this.#changes > 0;
	}

	revokeWikiDevice(
		token: string,
		deviceId: string,
		nowMs: number,
		wipeRequested = false,
	): { revoked: boolean; pushEndpoint?: string | null } {
		let result: { revoked: boolean; pushEndpoint?: string | null } = { revoked: false };
		this.transaction(() => {
			const row = this.queryEntries<{ push_endpoint: string | null; revoked_at: number | null }>(
				sql`SELECT push_endpoint, revoked_at FROM wiki_devices WHERE token = :token AND device_id = :deviceId`,
				{ token, deviceId },
			)[0];
			if (!row) {
				result = { revoked: false };
				return;
			}
			this.query(
				sql`
					UPDATE wiki_devices
					SET revoked_at = COALESCE(revoked_at, :nowMs),
						wipe_requested = CASE WHEN :wipeRequested = 1 THEN 1 ELSE wipe_requested END,
						push_endpoint = NULL
					WHERE token = :token AND device_id = :deviceId
				`,
				{ token, deviceId, nowMs, wipeRequested: wipeRequested ? 1 : 0 },
			);
			if (row.push_endpoint) {
				this.query(
					sql`DELETE FROM push_subscriptions WHERE token = :token AND endpoint = :endpoint`,
					{ token, endpoint: row.push_endpoint },
				);
			}
			result = { revoked: true, pushEndpoint: row.push_endpoint };
		});
		return result;
	}

	createPairingSession(
		session: Omit<PairingSessionRow, 'attempts' | 'has_dek_payload'> & { has_dek_payload?: number },
		maxActivePerWiki = 3,
	): { ok: boolean; reason?: 'limit' | 'duplicate' } {
		let result: { ok: boolean; reason?: 'limit' | 'duplicate' } = { ok: true };
		const nowMs = session.created_at;
		this.transaction(() => {
			this.query(sql`DELETE FROM pairing_sessions WHERE expires_at <= :nowMs`, { nowMs });
			const existing = this.query<[number]>(
				sql`SELECT count(*) FROM pairing_sessions WHERE session_id = :session_id`,
				{ session_id: session.session_id },
			)[0][0];
			if (Number(existing) > 0) {
				result = { ok: false, reason: 'duplicate' };
				return;
			}
			const activeCount = this.query<[number]>(
				sql`SELECT count(*) FROM pairing_sessions WHERE token = :token AND flow_type = :flow_type AND expires_at > :nowMs`,
				{ token: session.token, flow_type: session.flow_type, nowMs },
			)[0][0];
			if (Number(activeCount) >= maxActivePerWiki) {
				result = { ok: false, reason: 'limit' };
				return;
			}
			this.query(
				sql`
					INSERT INTO pairing_sessions (
						session_id, token, short_code, flow_type, eph_pub_a, eph_pub_b,
						device_id_b, device_pub_b, device_hint, enc_payload, has_dek_payload,
						status, attempts, created_at, expires_at
					) VALUES (
						:session_id, :token, :short_code, :flow_type, :eph_pub_a, :eph_pub_b,
						:device_id_b, :device_pub_b, :device_hint, :enc_payload, :has_dek_payload,
						:status, 0, :created_at, :expires_at
					)
				`,
				{
					session_id: session.session_id,
					token: session.token,
					short_code: session.short_code,
					flow_type: session.flow_type,
					eph_pub_a: session.eph_pub_a ?? null,
					eph_pub_b: session.eph_pub_b ?? null,
					device_id_b: session.device_id_b ?? null,
					device_pub_b: session.device_pub_b ?? null,
					device_hint: session.device_hint ?? null,
					enc_payload: session.enc_payload ?? null,
					has_dek_payload: session.has_dek_payload ?? 0,
					status: session.status,
					created_at: session.created_at,
					expires_at: session.expires_at,
				},
			);
		});
		return result;
	}

	getPairingSession(sessionId: string): PairingSessionRow | undefined {
		const rows = this.queryEntries<PairingSessionRow>(
			sql`SELECT * FROM pairing_sessions WHERE session_id = :sessionId`,
			{ sessionId },
		);
		return rows[0];
	}

	getPairingSessionByCode(token: string, shortCode: string): PairingSessionRow | undefined {
		const rows = this.queryEntries<PairingSessionRow>(
			sql`SELECT * FROM pairing_sessions WHERE token = :token AND short_code = :shortCode`,
			{ token, shortCode },
		);
		return rows[0];
	}

	claimPairingSession(
		sessionId: string,
		patch: { eph_pub_b: string; device_id_b: string; device_pub_b: string; device_hint?: string | null },
	): boolean {
		this.query(
			sql`
				UPDATE pairing_sessions
				SET eph_pub_b = :eph_pub_b,
					device_id_b = :device_id_b,
					device_pub_b = :device_pub_b,
					device_hint = :device_hint,
					status = 'claimed'
				WHERE session_id = :sessionId AND status = 'pending'
			`,
			{
				sessionId,
				eph_pub_b: patch.eph_pub_b,
				device_id_b: patch.device_id_b,
				device_pub_b: patch.device_pub_b,
				device_hint: patch.device_hint ?? null,
			},
		);
		return this.#changes > 0;
	}

	incrementPairingAttempts(sessionId: string): number {
		this.query(
			sql`UPDATE pairing_sessions SET attempts = attempts + 1 WHERE session_id = :sessionId`,
			{ sessionId },
		);
		const row = this.queryEntries<{ attempts: number }>(
			sql`SELECT attempts FROM pairing_sessions WHERE session_id = :sessionId`,
			{ sessionId },
		)[0];
		return row ? Number(row.attempts) : 0;
	}

	approvePairingSession(
		sessionId: string,
		patch: {
			eph_pub_a?: string | null;
			enc_payload: string;
			has_dek_payload: number;
			expires_at: number;
		},
	): boolean {
		this.query(
			sql`
				UPDATE pairing_sessions
				SET eph_pub_a = COALESCE(:eph_pub_a, eph_pub_a),
					enc_payload = :enc_payload,
					has_dek_payload = :has_dek_payload,
					status = 'approved',
					expires_at = :expires_at
				WHERE session_id = :sessionId AND status = 'claimed'
			`,
			{
				sessionId,
				eph_pub_a: patch.eph_pub_a ?? null,
				enc_payload: patch.enc_payload,
				has_dek_payload: patch.has_dek_payload,
				expires_at: patch.expires_at,
			},
		);
		return this.#changes > 0;
	}

	consumePairingSession(sessionId: string, deviceIdB: string, nowMs = Date.now()): PairingSessionRow | undefined {
		let row: PairingSessionRow | undefined;
		this.transaction(() => {
			const found = this.queryEntries<PairingSessionRow>(
				sql`
					SELECT * FROM pairing_sessions
					WHERE session_id = :sessionId AND device_id_b = :deviceIdB AND status = 'approved' AND expires_at > :nowMs
				`,
				{ sessionId, deviceIdB, nowMs },
			)[0];
			if (!found) return;
			this.query(sql`DELETE FROM pairing_sessions WHERE session_id = :sessionId`, { sessionId });
			row = found;
		});
		return row;
	}

	deletePairingSession(sessionId: string): boolean {
		this.query(sql`DELETE FROM pairing_sessions WHERE session_id = :sessionId`, { sessionId });
		return this.#changes > 0;
	}

	deleteExpiredPairingSessions(nowMs = Date.now()): number {
		this.query(sql`DELETE FROM pairing_sessions WHERE expires_at <= :nowMs`, { nowMs });
		return this.#changes;
	}

	createShare(
		share: Omit<SharedTiddlerRow, 'views_used' | 'revoked_at' | 'size_bytes'> & { size_bytes?: number },
		maxActivePerWiki = DEFAULT_MAX_SHARES_PER_WIKI,
	): { ok: boolean; reason?: 'duplicate' | 'limit' } {
		let result: { ok: boolean; reason?: 'duplicate' | 'limit' } = { ok: true };
		const sizeBytes = share.size_bytes ?? share.ct.byteLength;
		const nowMs = share.created_at;
		this.transaction(() => {
			const exists = this.query<[number]>(
				sql`SELECT count(*) FROM shared_tiddlers WHERE share_id = :share_id`,
				{ share_id: share.share_id },
			)[0][0];
			if (Number(exists) > 0) {
				result = { ok: false, reason: 'duplicate' };
				return;
			}
			const activeCount = this.query<[number]>(
				sql`
					SELECT count(*) FROM shared_tiddlers
					WHERE token = :token AND revoked_at IS NULL AND expires_at > :nowMs
				`,
				{ token: share.token, nowMs },
			)[0][0];
			if (Number(activeCount) >= maxActivePerWiki) {
				result = { ok: false, reason: 'limit' };
				return;
			}
			this.query(
				sql`
					INSERT INTO shared_tiddlers (
						share_id, token, iv, ct, meta_iv, meta_ct, created_at, expires_at, max_views, views_used, revoked_at, size_bytes
					) VALUES (
						:share_id, :token, :iv, :ct, :meta_iv, :meta_ct, :created_at, :expires_at, :max_views, 0, NULL, :size_bytes
					)
				`,
				{
					share_id: share.share_id,
					token: share.token,
					iv: share.iv,
					ct: share.ct,
					meta_iv: share.meta_iv ?? null,
					meta_ct: share.meta_ct ?? null,
					created_at: share.created_at,
					expires_at: share.expires_at,
					max_views: share.max_views ?? null,
					size_bytes: sizeBytes,
				},
			);
		});
		return result;
	}

	getShareMeta(shareId: string): SharedTiddlerMeta | undefined {
		const rows = this.queryEntries<SharedTiddlerMeta>(
			sql`
				SELECT share_id, token, meta_iv, meta_ct, created_at, expires_at, max_views, views_used, revoked_at, size_bytes
				FROM shared_tiddlers WHERE share_id = :shareId
			`,
			{ shareId },
		);
		return rows[0];
	}

	fetchAndConsumeShare(shareId: string, nowMs = Date.now()): ConsumeShareResult {
		let result: ConsumeShareResult = { ok: false, reason: 'not_found' };
		this.transaction(() => {
			const row = this.queryEntries<SharedTiddlerRow>(
				sql`
					SELECT share_id, token, iv, ct, meta_iv, meta_ct, created_at, expires_at, max_views, views_used, revoked_at, size_bytes
					FROM shared_tiddlers WHERE share_id = :shareId
				`,
				{ shareId },
			)[0];
			if (!row) {
				result = { ok: false, reason: 'not_found' };
				return;
			}
			if (row.revoked_at !== null && row.revoked_at !== undefined) {
				result = { ok: false, reason: 'revoked' };
				return;
			}
			if (row.expires_at <= nowMs) {
				this.query(sql`DELETE FROM shared_tiddlers WHERE share_id = :shareId`, { shareId });
				result = { ok: false, reason: 'expired' };
				return;
			}
			if (row.max_views !== null && row.max_views !== undefined) {
				this.query(
					sql`
						UPDATE shared_tiddlers
						SET views_used = views_used + 1
						WHERE share_id = :shareId AND revoked_at IS NULL AND expires_at > :nowMs AND views_used < max_views
					`,
					{ shareId, nowMs },
				);
				if (this.#changes === 0) {
					result = { ok: false, reason: 'exhausted' };
					return;
				}
				const viewsUsed = row.views_used + 1;
				const remainingViews = Math.max(0, row.max_views - viewsUsed);
				const burned = viewsUsed >= row.max_views;
				if (burned) {
					this.query(sql`DELETE FROM shared_tiddlers WHERE share_id = :shareId`, { shareId });
				}
				result = {
					ok: true,
					share: { ...row, views_used: viewsUsed },
					remainingViews,
					burned,
				};
				return;
			}

			this.query(
				sql`
					UPDATE shared_tiddlers
					SET views_used = views_used + 1
					WHERE share_id = :shareId AND revoked_at IS NULL AND expires_at > :nowMs
				`,
				{ shareId, nowMs },
			);
			result = {
				ok: true,
				share: { ...row, views_used: row.views_used + 1 },
				remainingViews: null,
				burned: false,
			};
		});
		return result;
	}

	listShares(token: string, nowMs = Date.now()): Array<SharedTiddlerMeta> {
		return this.queryEntries<SharedTiddlerMeta>(
			sql`
				SELECT share_id, token, meta_iv, meta_ct, created_at, expires_at, max_views, views_used, revoked_at, size_bytes
				FROM shared_tiddlers
				WHERE token = :token AND revoked_at IS NULL AND expires_at > :nowMs
				ORDER BY created_at DESC
			`,
			{ token, nowMs },
		);
	}

	revokeShare(token: string, shareId: string, _nowMs?: number): boolean {
		this.query(
			sql`DELETE FROM shared_tiddlers WHERE token = :token AND share_id = :shareId`,
			{ token, shareId },
		);
		return this.#changes > 0;
	}

	pruneExpiredShares(nowMs = Date.now()): number {
		this.query(
			sql`DELETE FROM shared_tiddlers WHERE expires_at <= :nowMs OR revoked_at IS NOT NULL`,
			{ nowMs },
		);
		return this.#changes;
	}

	listAdminPasskeys(): Array<AdminPasskeyRow> {
		return this.queryEntries<AdminPasskeyRow>(
			sql`
				SELECT cred_id, public_key, sign_count, transports, label, created_at, last_used_at
				FROM admin_passkeys
				ORDER BY created_at DESC
			`,
		).map((r) => ({
			...r,
			public_key: r.public_key instanceof Uint8Array ? r.public_key : new Uint8Array(r.public_key),
		}));
	}

	getAdminPasskey(credId: string): AdminPasskeyRow | undefined {
		const rows = this.queryEntries<AdminPasskeyRow>(
			sql`
				SELECT cred_id, public_key, sign_count, transports, label, created_at, last_used_at
				FROM admin_passkeys
				WHERE cred_id = :credId
			`,
			{ credId },
		);
		const r = rows[0];
		if (!r) return undefined;
		return {
			...r,
			public_key: r.public_key instanceof Uint8Array ? r.public_key : new Uint8Array(r.public_key),
		};
	}

	addAdminPasskey(row: AdminPasskeyRow, maxPasskeys = 32): { ok: boolean; reason?: 'limit' | 'duplicate' } {
		let result: { ok: boolean; reason?: 'limit' | 'duplicate' } = { ok: false, reason: 'duplicate' };
		this.transaction(() => {
			const existing = this.query<[string]>(
				sql`SELECT cred_id FROM admin_passkeys WHERE cred_id = :credId`,
				{ credId: row.cred_id },
			);
			if (existing.length > 0) {
				result = { ok: false, reason: 'duplicate' };
				return;
			}
			const count = this.query<[number]>(sql`SELECT COUNT(*) FROM admin_passkeys`)[0]?.[0] ?? 0;
			if (count >= maxPasskeys) {
				result = { ok: false, reason: 'limit' };
				return;
			}
			this.query(
				sql`
					INSERT INTO admin_passkeys (cred_id, public_key, sign_count, transports, label, created_at, last_used_at)
					VALUES (:cred_id, :public_key, :sign_count, :transports, :label, :created_at, :last_used_at)
				`,
				{
					cred_id: row.cred_id,
					public_key: row.public_key,
					sign_count: row.sign_count,
					transports: row.transports ?? null,
					label: row.label,
					created_at: row.created_at,
					last_used_at: row.last_used_at,
				},
			);
			result = { ok: true };
		});
		return result;
	}

	updateAdminPasskeyUsage(credId: string, signCount: number, lastUsedAt: number): boolean {
		this.query(
			sql`
				UPDATE admin_passkeys
				SET sign_count = :signCount, last_used_at = :lastUsedAt
				WHERE cred_id = :credId
			`,
			{ credId, signCount, lastUsedAt },
		);
		return this.#changes > 0;
	}

	renameAdminPasskey(credId: string, label: string): boolean {
		this.query(
			sql`UPDATE admin_passkeys SET label = :label WHERE cred_id = :credId`,
			{ credId, label },
		);
		return this.#changes > 0;
	}

	deleteAdminPasskey(credId: string): boolean {
		this.query(sql`DELETE FROM admin_passkeys WHERE cred_id = :credId`, { credId });
		return this.#changes > 0;
	}

	countAdminPasskeys(): number {
		return this.query<[number]>(sql`SELECT COUNT(*) FROM admin_passkeys`)[0]?.[0] ?? 0;
	}

	getDbDiagnostics(): DbDiagnostics {
		const schemaVersion = Number(this.query<[number]>('PRAGMA user_version')[0]?.[0] ?? 0);
		const pageCount = Number(this.query<[number]>('PRAGMA page_count')[0]?.[0] ?? 0);
		const pageSize = Number(this.query<[number]>('PRAGMA page_size')[0]?.[0] ?? 0);
		const freelistCount = Number(this.query<[number]>('PRAGMA freelist_count')[0]?.[0] ?? 0);
		const tombstoneHorizon = this.getTombstoneHorizon();
		const normalized = this.dbPath.replaceAll('\\', '/');
		const dbName = this.#isFileBacked
			? (normalized.slice(normalized.lastIndexOf('/') + 1) || 'database.db')
			: ':memory:';
		const dbSizeBytes = this.#isFileBacked ? statFileSize(this.dbPath) : pageCount * pageSize;
		const walSizeBytes = this.#isFileBacked ? statFileSize(`${this.dbPath}-wal`) : null;
		return {
			schemaVersion,
			isFileBacked: this.#isFileBacked,
			dbName,
			dbSizeBytes,
			walSizeBytes,
			pageCount,
			pageSize,
			freelistCount,
			tombstoneHorizon,
		};
	}

	runIntegrityVerify(): DbVerifyResult {
		const integrityRows = this.query<[string]>('PRAGMA integrity_check');
		const integrityCheck = integrityRows.map((r) => String(r[0] ?? ''));
		const fkRows = this.queryEntries<{
			table: string;
			rowid: number | null;
			parent: string;
			fkid: number;
		}>('PRAGMA foreign_key_check');
		const foreignKeyViolations: DbForeignKeyViolation[] = fkRows.map((r) => ({
			table: String(r.table),
			rowid: r.rowid === null || r.rowid === undefined ? null : Number(r.rowid),
			parent: String(r.parent),
			fkid: Number(r.fkid),
		}));
		const ok = integrityCheck.length === 1 &&
			integrityCheck[0].toLowerCase() === 'ok' &&
			foreignKeyViolations.length === 0;
		return { ok, integrityCheck, foreignKeyViolations };
	}

	runOnlineGc(options?: { dryRun?: boolean; vacuum?: boolean }): DbGcResult {
		const dryRun = Boolean(options?.dryRun);
		const doVacuum = Boolean(options?.vacuum) && !dryRun;
		const beforeDiag = this.getDbDiagnostics();
		const tables = new Set(
			this.query<[string]>(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((r) => r[0]),
		);
		const orphanedChildRows: Record<string, number> = {};
		let totalOrphanedChildRows = 0;

		if (tables.has('wikis')) {
			if (dryRun) {
				for (const table of ADMIN_GC_CHILD_TABLES) {
					if (!tables.has(table)) continue;
					const count = Number(
						this.query<[number]>(`SELECT COUNT(*) FROM ${table} WHERE token NOT IN (SELECT token FROM wikis)`)[0]
							?.[0] ??
							0,
					);
					orphanedChildRows[table] = count;
					totalOrphanedChildRows += count;
				}
			} else {
				this.transaction(() => {
					for (const table of ADMIN_GC_CHILD_TABLES) {
						if (!tables.has(table)) continue;
						this.query(`DELETE FROM ${table} WHERE token NOT IN (SELECT token FROM wikis)`);
						const count = this.#changes;
						orphanedChildRows[table] = count;
						totalOrphanedChildRows += count;
					}
				});
				if (doVacuum) {
					this.#db.exec('VACUUM;');
					if (this.#isFileBacked) {
						this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
					}
				}
			}
		}

		const afterDiag = this.getDbDiagnostics();
		return {
			dryRun,
			vacuumed: doVacuum,
			orphanedChildRows,
			totalOrphanedChildRows,
			sizeBeforeBytes: beforeDiag.dbSizeBytes,
			sizeAfterBytes: afterDiag.dbSizeBytes,
		};
	}

	async createOnlineBackupFile(tmpPath: string): Promise<void> {
		await sqliteBackup(this.#db, tmpPath);
		const snapDb = new DatabaseSync(tmpPath);
		try {
			snapDb.exec('PRAGMA busy_timeout = 10000; PRAGMA trusted_schema = OFF; PRAGMA journal_mode = DELETE;');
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
	}

	#hasWikiPluginsTable(): boolean {
		const rows = this.query<[string]>(
			sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wiki_plugins'`,
		);
		return rows.length > 0;
	}

	getLegacyWikiPlugins(token: string): LegacyWikiPluginsRow | undefined {
		if (!this.#hasWikiPluginsTable()) return undefined;
		const rows = this.queryEntries<LegacyWikiPluginsRow>(
			sql`SELECT plugins_br, count, rawsize, updated_at FROM wiki_plugins WHERE token = :token`,
			{ token },
		);
		if (rows.length === 0) return undefined;
		const row = rows[0];
		return {
			plugins_br: row.plugins_br instanceof Uint8Array ? row.plugins_br : new Uint8Array(row.plugins_br),
			count: row.count,
			rawsize: row.rawsize,
			updated_at: row.updated_at,
		};
	}

	deleteLegacyWikiPlugins(token: string): boolean {
		if (!this.#hasWikiPluginsTable()) return false;
		this.query(sql`DELETE FROM wiki_plugins WHERE token = :token`, { token });
		return this.#changes > 0;
	}

	listWikiTemplates(): Array<WikiTemplateSummary> {
		const rows = this.queryEntries<{
			template_id: string;
			name: string;
			description: string;
			source_filename: string;
			sha256: string;
			raw_size: number;
			compressed_size: number;
			tiddler_count: number;
			plugin_count: number;
			theme_count: number;
			summary_json: string;
			created_at: number;
			updated_at: number;
		}>(sql`
			SELECT
				template_id,
				name,
				description,
				source_filename,
				sha256,
				raw_size,
				length(seed_br) AS compressed_size,
				tiddler_count,
				plugin_count,
				theme_count,
				summary_json,
				created_at,
				updated_at
			FROM wiki_templates
			ORDER BY updated_at DESC, name ASC
		`);
		return rows.map((r) => ({
			templateId: r.template_id,
			name: r.name,
			description: r.description,
			sourceFilename: r.source_filename,
			sha256: r.sha256,
			rawSize: Number(r.raw_size ?? 0),
			compressedSize: Number(r.compressed_size ?? 0),
			tiddlerCount: Number(r.tiddler_count ?? 0),
			pluginCount: Number(r.plugin_count ?? 0),
			themeCount: Number(r.theme_count ?? 0),
			summaryJson: r.summary_json || '{}',
			createdAt: Number(r.created_at ?? 0),
			updatedAt: Number(r.updated_at ?? 0),
		}));
	}

	getWikiTemplate(templateId: string): WikiTemplateRow | undefined {
		const rows = this.queryEntries<WikiTemplateRow>(
			sql`
				SELECT
					template_id, name, description, source_filename, sha256, seed_br,
					raw_size, tiddler_count, plugin_count, theme_count, summary_json,
					created_at, updated_at
				FROM wiki_templates
				WHERE template_id = :templateId
			`,
			{ templateId },
		);
		if (rows.length === 0) return undefined;
		const row = rows[0];
		return {
			...row,
			seed_br: row.seed_br instanceof Uint8Array ? row.seed_br : new Uint8Array(row.seed_br),
		};
	}

	upsertWikiTemplate(row: WikiTemplateRow, maxTemplates = 64): { ok: boolean; reason?: 'limit' } {
		let ok = true;
		let reason: 'limit' | undefined;
		this.transaction(() => {
			const existing = this.query<[string]>(
				sql`SELECT template_id FROM wiki_templates WHERE template_id = :templateId`,
				{ templateId: row.template_id },
			);
			if (existing.length === 0) {
				const count = this.query<[number]>(sql`SELECT COUNT(*) FROM wiki_templates`)[0]?.[0] ?? 0;
				if (count >= maxTemplates) {
					ok = false;
					reason = 'limit';
					return;
				}
			}
			this.query(
				sql`
					INSERT INTO wiki_templates (
						template_id, name, description, source_filename, sha256, seed_br,
						raw_size, tiddler_count, plugin_count, theme_count, summary_json,
						created_at, updated_at
					)
					VALUES (
						:template_id, :name, :description, :source_filename, :sha256, :seed_br,
						:raw_size, :tiddler_count, :plugin_count, :theme_count, :summary_json,
						:created_at, :updated_at
					)
					ON CONFLICT (template_id) DO UPDATE SET
						name = excluded.name,
						description = excluded.description,
						source_filename = excluded.source_filename,
						sha256 = excluded.sha256,
						seed_br = excluded.seed_br,
						raw_size = excluded.raw_size,
						tiddler_count = excluded.tiddler_count,
						plugin_count = excluded.plugin_count,
						theme_count = excluded.theme_count,
						summary_json = excluded.summary_json,
						updated_at = excluded.updated_at
				`,
				row,
			);
		});
		return ok ? { ok: true } : { ok: false, reason };
	}

	updateWikiTemplateMeta(
		templateId: string,
		patch: { name: string; description: string },
		updatedAt: number,
	): boolean {
		this.query(
			sql`
				UPDATE wiki_templates
				SET name = :name, description = :description, updated_at = :updatedAt
				WHERE template_id = :templateId
			`,
			{ templateId, name: patch.name, description: patch.description, updatedAt },
		);
		return this.#changes > 0;
	}

	deleteWikiTemplate(templateId: string): boolean {
		this.query(sql`DELETE FROM wiki_templates WHERE template_id = :templateId`, { templateId });
		return this.#changes > 0;
	}

	setPendingWikiSeed(seed: PendingWikiSeedRow): void {
		this.query(
			sql`
				INSERT INTO wiki_pending_seeds (
					token, template_id, template_name, sha256, seed_br,
					raw_size, tiddler_count, plugin_count, theme_count, created_at
				)
				VALUES (
					:token, :template_id, :template_name, :sha256, :seed_br,
					:raw_size, :tiddler_count, :plugin_count, :theme_count, :created_at
				)
				ON CONFLICT (token) DO UPDATE SET
					template_id = excluded.template_id,
					template_name = excluded.template_name,
					sha256 = excluded.sha256,
					seed_br = excluded.seed_br,
					raw_size = excluded.raw_size,
					tiddler_count = excluded.tiddler_count,
					plugin_count = excluded.plugin_count,
					theme_count = excluded.theme_count,
					created_at = excluded.created_at
			`,
			seed,
		);
	}

	getPendingWikiSeed(token: string): PendingWikiSeedRow | undefined {
		const rows = this.queryEntries<PendingWikiSeedRow>(
			sql`
				SELECT
					token, template_id, template_name, sha256, seed_br,
					raw_size, tiddler_count, plugin_count, theme_count, created_at
				FROM wiki_pending_seeds
				WHERE token = :token
			`,
			{ token },
		);
		if (rows.length === 0) return undefined;
		const row = rows[0];
		return {
			...row,
			seed_br: row.seed_br instanceof Uint8Array ? row.seed_br : new Uint8Array(row.seed_br),
		};
	}

	getPendingWikiSeedMeta(token: string): PendingWikiSeedMeta | undefined {
		const rows = this.queryEntries<{
			template_id: string | null;
			template_name: string;
			sha256: string;
			raw_size: number;
			tiddler_count: number;
			plugin_count: number;
			theme_count: number;
			created_at: number;
		}>(
			sql`
				SELECT
					template_id, template_name, sha256,
					raw_size, tiddler_count, plugin_count, theme_count, created_at
				FROM wiki_pending_seeds
				WHERE token = :token
			`,
			{ token },
		);
		if (rows.length === 0) return undefined;
		const r = rows[0];
		return {
			templateId: r.template_id ?? null,
			templateName: r.template_name,
			sha256: r.sha256,
			rawSize: Number(r.raw_size ?? 0),
			tiddlerCount: Number(r.tiddler_count ?? 0),
			pluginCount: Number(r.plugin_count ?? 0),
			themeCount: Number(r.theme_count ?? 0),
			createdAt: Number(r.created_at ?? 0),
		};
	}

	consumePendingWikiSeed(token: string, expectedSha256?: string): boolean {
		if (expectedSha256) {
			this.query(
				sql`DELETE FROM wiki_pending_seeds WHERE token = :token AND sha256 = :expectedSha256`,
				{ token, expectedSha256 },
			);
		} else {
			this.query(sql`DELETE FROM wiki_pending_seeds WHERE token = :token`, { token });
		}
		return this.#changes > 0;
	}
}
