-- Historical SQLite upgrade fixture generated from git tag v0.5.0 (PRAGMA user_version = 6)
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE wikis (
					token TEXT PRIMARY KEY NOT NULL,
					authcode TEXT,
					salt TEXT,
					note TEXT
				, watcher_pubkey TEXT, tombstone_horizon INTEGER NOT NULL DEFAULT 0, last_mtime INTEGER NOT NULL DEFAULT 0, key_envelope TEXT, key_envelope_version INTEGER NOT NULL DEFAULT 0) STRICT;
INSERT INTO wikis VALUES('fixture-wiki-alpha-token-0123456789abcdef','fixture-authcode-alpha-01','fixture-salt-alpha-01','Fixture Alpha Wiki (v0.5.0)','fixture-watcher-pubkey-alpha',0,1700000004000,'{"version":2,"kdf":{"alg":"argon2id","ops":3,"mem":65536,"salt":"fixture-salt-alpha-01"},"wrappedKey":{"iv":"QUFBQUFBQUFBQUFB","ct":"QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJC"},"passkeys":[]}',1);
INSERT INTO wikis VALUES('fixture-wiki-beta-token-fedcba9876543210','fixture-authcode-beta-02','fixture-salt-beta-02','Fixture Beta Wiki (v0.5.0)',NULL,0,1700000006000,NULL,0);
CREATE TABLE files (
					etag BLOB PRIMARY KEY NOT NULL,
					rawsize INTEGER NOT NULL,
					ctype TEXT NOT NULL,
					body BLOB NOT NULL
				) STRICT;
INSERT INTO files VALUES(x'8899aabbccddeeff102132435465768798a9bacb',19,'text/html; charset=utf-8',x'0b09803c68746d6c3e76302e352e303c2f68746d6c3e03');
CREATE TABLE wikifiles (
					token TEXT NOT NULL,
					etag BLOB NOT NULL,
					name TEXT NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					FOREIGN KEY(etag) REFERENCES files(etag),
					PRIMARY KEY (token, name)
				) STRICT;
INSERT INTO wikifiles VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'8899aabbccddeeff102132435465768798a9bacb','app.html');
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
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'102132435465768798a9bacbdcedfe0f2031425364758697a8b9cadbecfd0e1f',x'112233445566778899aabbcc',x'12233445566778899aabbccddeef00112233445566778899aabbccddeeff102132435465768798a9bacbdcedfe0f2031',NULL,NULL,1700000001000,0);
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'bbccddeeff102132435465768798a9bacbdcedfe0f2031425364758697a8b9ca',x'bccddeef0011223344556677',x'bdcedff00112233445566778899aabbccddeef00112233445566778899aabbccddeeff1021324354',NULL,NULL,1700000002000,0);
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'2233445566778899aabbccddeeff102132435465768798a9bacbdcedfe0f2031',x'233445566778899aabbccdde',x'2435465768798a9bacbdcedff00112233445566778899aabbccddeef00112233445566778899aabb',NULL,NULL,1700000002000,0);
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'405162738495a6b7c8d9eafb0c1d2e3f5061728394a5b6c7d8e9fa0b1c2d3e4f',x'415263748596a7b8c9daebfc',x'425364758697a8b9cadbecfd0e1f30415263748596a7b8c9daebfc0d1e2f405162738495a6b7c8d9eafb0c1d2e3f5061',x'435465768798a9bacbdcedfe',x'445566778899aabbccddeeff102132435465768798a9bacbdcedfe0f2031425364758697a8b9cadbecfd0e1f30415263748596a7b8c9daebfc0d1e2f405162738495a6b7c8d9eafb0c1d2e3f5061728394a5b6c7d8e9fa0b1c2d3e4f60718293a4b5c6d7e8f90a1b2c3d4e5f708192a3b4c5d6e7f8091a2b3c4d5e6f8091a2b3',1700000003000,0);
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'5061728394a5b6c7d8e9fa0b1c2d3e4f60718293a4b5c6d7e8f90a1b2c3d4e5f',NULL,NULL,NULL,NULL,1700000004000,1);
INSERT INTO tiddlers VALUES('fixture-wiki-beta-token-fedcba9876543210',x'708192a3b4c5d6e7f8091a2b3c4d5e6f8091a2b3c4d5e6f708192a3b4c5d6e7f',x'718293a4b5c6d7e8f90a1b2c',x'728394a5b6c7d8e9fa0b1c2d3e4f60718293a4b5c6d7e8f90a1b2c3d4e5f708192a3b4c5d6e7f8091a2b3c4d',NULL,NULL,1700000006000,0);
CREATE TABLE server_config (
					key TEXT PRIMARY KEY NOT NULL,
					value TEXT NOT NULL
				) STRICT;
INSERT INTO server_config VALUES('tombstone_horizon','0');
INSERT INTO server_config VALUES('fixture_origin_tag','v0.5.0');
CREATE TABLE push_subscriptions (
					token TEXT NOT NULL,
					endpoint TEXT NOT NULL,
					p256dh TEXT NOT NULL,
					auth TEXT NOT NULL,
					ua_hint TEXT,
					created_at INTEGER NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, endpoint)
				) STRICT;
INSERT INTO push_subscriptions VALUES('fixture-wiki-alpha-token-0123456789abcdef','https://push.example.invalid/v0.5.0/sub-1','BOr7f5_example_p256dh_key_value_0123456789abcdef','auth_secret_example_16','FixtureBrowser/v0.5.0',1700000007000);
CREATE TABLE watcher_modules (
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
INSERT INTO watcher_modules VALUES('fixture-wiki-alpha-token-0123456789abcdef','watcher-rss-fixture','deadbeef0123456789abcdef','export async function evaluate() { return []; }','["example.com"]','0 * * * *','UTC','["item-1"]','sig-fixture-placeholder','{}',0,NULL);
CREATE TABLE pending_watcher_patches (
					patch_id TEXT NOT NULL,
					token TEXT NOT NULL,
					watcher_id TEXT NOT NULL,
					patch_json TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, patch_id)
				) STRICT;
INSERT INTO pending_watcher_patches VALUES('patch-fixture-001','fixture-wiki-alpha-token-0123456789abcdef','watcher-rss-fixture','{"op":"append","title":"Inbox","text":"From v0.5.0"}',1700000008000);
CREATE TABLE scheduled_notifications (
					token TEXT NOT NULL,
					schedule_id TEXT NOT NULL,
					trigger_at INTEGER NOT NULL,
					payload_json TEXT NOT NULL,
					target_endpoint TEXT,
					created_at INTEGER NOT NULL,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, schedule_id)
				) STRICT;
INSERT INTO scheduled_notifications VALUES('fixture-wiki-alpha-token-0123456789abcdef','sched-fixture-001',4102444800000,'{"mode":"plain","notification":{"title":"Reminder v0.5.0"}}',NULL,1700000009000);
CREATE TRIGGER files_cleanup AFTER DELETE ON wikifiles BEGIN
					DELETE FROM files WHERE etag = OLD.etag AND (SELECT COUNT(*) FROM wikifiles WHERE etag = OLD.etag) = 0;
				END;
CREATE INDEX idx_tiddlers_token_mtime ON tiddlers (token, mtime);
CREATE INDEX idx_scheduled_notif_trigger ON scheduled_notifications (trigger_at);
COMMIT;
PRAGMA user_version = 6;
