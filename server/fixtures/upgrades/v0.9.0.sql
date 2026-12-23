-- Historical SQLite upgrade fixture generated from git tag v0.9.0 (PRAGMA user_version = 12)
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE wikis (
					token TEXT PRIMARY KEY NOT NULL,
					authcode TEXT,
					salt TEXT,
					note TEXT
				, watcher_pubkey TEXT, tombstone_horizon INTEGER NOT NULL DEFAULT 0, last_mtime INTEGER NOT NULL DEFAULT 0, key_envelope TEXT, key_envelope_version INTEGER NOT NULL DEFAULT 0, require_device_auth INTEGER NOT NULL DEFAULT 1, next_seq INTEGER NOT NULL DEFAULT 0, min_retained_seq INTEGER NOT NULL DEFAULT 0, vault_admin_key TEXT) STRICT;
INSERT INTO wikis VALUES('fixture-wiki-alpha-token-0123456789abcdef','fixture-authcode-alpha-01','fixture-salt-alpha-01','Fixture Alpha Wiki (v0.9.0)','fixture-watcher-pubkey-alpha',0,1700000005000,'{"version":2,"kdf":{"alg":"argon2id","ops":3,"mem":65536,"salt":"fixture-salt-alpha-01"},"wrappedKey":{"iv":"QUFBQUFBQUFBQUFB","ct":"QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJC"},"passkeys":[]}',1,1,7,0,'mqu8zd7vABEiM0RVZneImaq7zN3u_xAhMkNUZXaHmKk');
INSERT INTO wikis VALUES('fixture-wiki-beta-token-fedcba9876543210','fixture-authcode-beta-02','fixture-salt-beta-02','Fixture Beta Wiki (v0.9.0)',NULL,0,1700000006000,NULL,0,1,1,0,NULL);
CREATE TABLE tiddlers (
					token TEXT NOT NULL,
					thash BLOB NOT NULL,
					iv BLOB,
					ct BLOB,
					sbiv BLOB,
					sbct BLOB,
					mtime INTEGER NOT NULL,
					deleted INTEGER NOT NULL DEFAULT 0, server_seq INTEGER NOT NULL DEFAULT 0,
					FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
					PRIMARY KEY (token, thash)
				) STRICT;
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'102132435465768798a9bacbdcedfe0f2031425364758697a8b9cadbecfd0e1f',x'112233445566778899aabbcc',x'12233445566778899aabbccddeef00112233445566778899aabbccddeeff102132435465768798a9bacbdcedfe0f2031',NULL,NULL,1700000001000,0,1);
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'bbccddeeff102132435465768798a9bacbdcedfe0f2031425364758697a8b9ca',x'bccddeef0011223344556677',x'bdcedff00112233445566778899aabbccddeef00112233445566778899aabbccddeeff1021324354',NULL,NULL,1700000002000,0,2);
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'2233445566778899aabbccddeeff102132435465768798a9bacbdcedfe0f2031',x'233445566778899aabbccdde',x'2435465768798a9bacbdcedff00112233445566778899aabbccddeef00112233445566778899aabb',NULL,NULL,1700000002000,0,3);
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'405162738495a6b7c8d9eafb0c1d2e3f5061728394a5b6c7d8e9fa0b1c2d3e4f',x'415263748596a7b8c9daebfc',x'425364758697a8b9cadbecfd0e1f30415263748596a7b8c9daebfc0d1e2f405162738495a6b7c8d9eafb0c1d2e3f5061',x'435465768798a9bacbdcedfe',x'445566778899aabbccddeeff102132435465768798a9bacbdcedfe0f2031425364758697a8b9cadbecfd0e1f30415263748596a7b8c9daebfc0d1e2f405162738495a6b7c8d9eafb0c1d2e3f5061728394a5b6c7d8e9fa0b1c2d3e4f60718293a4b5c6d7e8f90a1b2c3d4e5f708192a3b4c5d6e7f8091a2b3c4d5e6f8091a2b3',1700000003000,0,4);
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'5061728394a5b6c7d8e9fa0b1c2d3e4f60718293a4b5c6d7e8f90a1b2c3d4e5f',NULL,NULL,NULL,NULL,1700000004000,1,5);
INSERT INTO tiddlers VALUES('fixture-wiki-alpha-token-0123456789abcdef',x'60718293a4b5c6d7e8f90a1b2c3d4e5f708192a3b4c5d6e7f8091a2b3c4d5e6f',x'61728394a5b6c7d8e9fa0b1c',x'62738495a6b7c8d9eafb0c1d2e3f5061728394a5b6c7d8e9fa0b1c2d3e4f60718293a4b5c6d7e8f90a1b2c3d4e5f708192a3b4c5d6e7f809',x'63748596a7b8c9daebfc0d1e',x'64758697a8b9cadbecfd0e1f30415263748596a7b8c9daebfc0d1e2f405162738495a6b7c8d9eafb0c1d2e3f5061728394a5b6c7d8e9fa0b1c2d3e4f60718293a4b5c6d7e8f90a1b2c3d4e5f708192a3b4c5d6e7f8091a2b3c4d5e6f8091a2b3',1700000005000,1,7);
INSERT INTO tiddlers VALUES('fixture-wiki-beta-token-fedcba9876543210',x'708192a3b4c5d6e7f8091a2b3c4d5e6f8091a2b3c4d5e6f708192a3b4c5d6e7f',x'718293a4b5c6d7e8f90a1b2c',x'728394a5b6c7d8e9fa0b1c2d3e4f60718293a4b5c6d7e8f90a1b2c3d4e5f708192a3b4c5d6e7f8091a2b3c4d',NULL,NULL,1700000006000,0,1);
CREATE TABLE server_config (
					key TEXT PRIMARY KEY NOT NULL,
					value TEXT NOT NULL
				) STRICT;
INSERT INTO server_config VALUES('tombstone_horizon','0');
INSERT INTO server_config VALUES('fixture_origin_tag','v0.9.0');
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
INSERT INTO push_subscriptions VALUES('fixture-wiki-alpha-token-0123456789abcdef','https://push.example.invalid/v0.9.0/sub-1','BOr7f5_example_p256dh_key_value_0123456789abcdef','auth_secret_example_16','FixtureBrowser/v0.9.0',1700000007000);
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
INSERT INTO pending_watcher_patches VALUES('patch-fixture-001','fixture-wiki-alpha-token-0123456789abcdef','watcher-rss-fixture','{"op":"append","title":"Inbox","text":"From v0.9.0"}',1700000008000);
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
INSERT INTO scheduled_notifications VALUES('fixture-wiki-alpha-token-0123456789abcdef','sched-fixture-001',4102444800000,'{"mode":"plain","notification":{"title":"Reminder v0.9.0"}}',NULL,1700000009000);
CREATE TABLE shared_tiddlers (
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
INSERT INTO shared_tiddlers VALUES('share_fixture_v0_9_0_0001','fixture-wiki-alpha-token-0123456789abcdef',x'c1d2e3f405162738495a6b7c',x'c2d3e4f5061728394a5b6c7d8e9fb0c1d2e3f405162738495a6b7c8d9eafc0d1e2f30415263748596a7b8c9daebfd0e1f2031425364758697a8b9cadbecfe0f1',x'c3d4e5f60718293a4b5c6d7e',x'c4d5e6f708192a3b4c5d6e7f90a1b2c3d4e5f60718293a4b5c6d7e8fa0b1c2d3e4f5061728394a5b6c7d8e9fb0c1d2e3',1700000011000,4102444800000,5,0,NULL,64);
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
INSERT INTO wiki_devices VALUES('fixture-wiki-alpha-token-0123456789abcdef','modern-dev-v0-9-0','MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEk0BNgJOhlfkmfvIVmT5RW2aC8GPxlv-FiVi80RhZJEgQxKjlF8PWgG_KzULTbRlH_ok9n7HjGTiDIPT4epvLsQ',x'a3b4c5d6e7f8091a2b3c4d5e',x'a4b5c6d7e8f90a1b2c3d4e5f708192a3b4c5d6e7f8091a2b3c4d5e6f8091a2b3','https://push.example.invalid/v0.9.0/sub-1',1700000010000,1700000010000,NULL,0);
CREATE TABLE pairing_sessions (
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
INSERT INTO pairing_sessions VALUES('pairing_session_fixture_v090','fixture-wiki-alpha-token-0123456789abcdef','ABCD2345','trusted_init','MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEopd9StS70IRpLyKohSAHQtZ4SHjhCAj0jwV1cF8CO39Jn-YGVCuR6LQ7cLw-phyr66Y_aCFVoZM2hD5D6Eb2cw',NULL,NULL,NULL,NULL,NULL,0,'pending',0,1700000013000,4102444800000);
CREATE TABLE admin_passkeys (
					cred_id TEXT PRIMARY KEY NOT NULL,
					public_key BLOB NOT NULL,
					sign_count INTEGER NOT NULL DEFAULT 0,
					transports TEXT,
					label TEXT NOT NULL DEFAULT '',
					created_at INTEGER NOT NULL,
					last_used_at INTEGER NOT NULL
				) STRICT;
INSERT INTO admin_passkeys VALUES('cred_fixture_v090_001',x'e1f2031425364758697a8b9cadbecfe0f102132435465768798a9bacbdcedff00112233445566778899aabbccddeef00112233445566778899aabbccddeeff1021',7,'["internal"]','Fixture MacBook Passkey',1700000014000,1700000014000);
CREATE INDEX idx_tiddlers_token_mtime ON tiddlers (token, mtime);
CREATE INDEX idx_scheduled_notif_trigger ON scheduled_notifications (trigger_at);
CREATE INDEX idx_shared_tiddlers_token
					ON shared_tiddlers (token, created_at);
CREATE INDEX idx_shared_tiddlers_expires
					ON shared_tiddlers (expires_at);
CREATE INDEX idx_tiddlers_token_seq ON tiddlers (token, server_seq);
CREATE INDEX idx_wiki_devices_token_active
					ON wiki_devices (token, revoked_at, last_seen_at);
CREATE INDEX idx_pairing_sessions_token_status
					ON pairing_sessions (token, status, expires_at);
CREATE INDEX idx_pairing_sessions_code
					ON pairing_sessions (token, short_code);
COMMIT;
PRAGMA user_version = 12;
