# Data Models, Schemas & Storage Design

TiddlyPWA relies on a dual-layer data architecture:

1. **Server Storage**: Embedded `node:sqlite` (`DatabaseSync`) database operating in `STRICT` + WAL mode with multi-tenant isolation (`user_version = 15`).
2. **Client Storage**: Browser IndexedDB databases scoped uniquely to the instance URL path and Service Worker registration scope.

---

## 1. Entity-Relationship Diagram (Server Database)

```mermaid
erDiagram
    WIKIS ||--o{ WIKIFILES : "hosts"
    FILES ||--o{ WIKIFILES : "referenced_by"
    WIKIS ||--o{ TIDDLERS : "contains"
    WIKIS ||--o{ PUSH_SUBSCRIPTIONS : "subscribes"
    WIKIS ||--o{ WATCHER_MODULES : "runs"
    WIKIS ||--o{ PENDING_WATCHER_PATCHES : "stages"
    WIKIS ||--o{ SCHEDULED_NOTIFICATIONS : "schedules"

    SERVER_CONFIG {
        text key PK "Server key (vapid_jwk, vapid_public_key, tombstone_horizon)"
        text value "Serialized config value"
    }

    WIKIS {
        text token PK "32-byte Base64URL string"
        text authcode "HMAC-SHA-256 verification hash"
        text salt "Base64 encoded 32-byte salt"
        text note "Human readable admin note"
        text watcher_pubkey "Base64URL Ed25519 public key"
        integer tombstone_horizon "Pruned tombstone cutoff (epoch ms)"
        integer last_mtime "Monotonic high-water mtime (epoch ms)"
        text key_envelope "Opaque v2 DEK/KEK JSON envelope (or NULL for v1)"
        integer key_envelope_version "Monotonic OCC version (0 for v1)"
    }

    FILES {
        blob etag PK "SHA-1 content digest (20 bytes)"
        integer rawsize "Uncompressed payload size in bytes"
        text ctype "MIME content type"
        blob body "Brotli-compressed binary payload (node:zlib)"
    }

    WIKIFILES {
        text token PK,FK "References wikis(token)"
        text name PK "Virtual path ('app.html', 'sw.js')"
        blob etag FK "References files(etag)"
    }

    TIDDLERS {
        text token PK,FK "References wikis(token)"
        blob thash PK "Keyed HMAC-SHA-256 title digest"
        blob iv "96-bit AES-GCM metadata nonce"
        blob ct "AES-GCM metadata ciphertext"
        blob sbiv "96-bit AES-GCM body nonce"
        blob sbct "AES-GCM separate body ciphertext"
        integer mtime "Monotonic millisecond epoch timestamp"
        integer deleted "Boolean flag (0 = active, 1 = deleted)"
    }

    PUSH_SUBSCRIPTIONS {
        text token PK,FK "References wikis(token)"
        text endpoint PK "Web Push endpoint URL (capped at 32/wiki)"
        text p256dh "Client P-256 public key"
        text auth "Client 16-byte auth secret"
        text ua_hint "Optional user-agent hint"
        integer created_at "Epoch ms"
    }

    WATCHER_MODULES {
        text token PK,FK "References wikis(token)"
        text watcher_id PK "Watcher identifier"
        text code_hash "SHA-256 Base64URL of code_source"
        text code_source "ES module source"
        text allowed_hosts "Comma-separated allowed hostnames"
        text schedule_cron "5-field cron expression"
        text timezone "IANA timezone (default UTC)"
        text watched_items "Canonical JSON snapshot"
        text signature "Ed25519 Base64URL signature"
        text state_json "Persistent JSON state (max 64 KiB)"
        integer last_run_at "Epoch ms"
        text last_error "Last error string or NULL"
    }

    PENDING_WATCHER_PATCHES {
        text token PK,FK "References wikis(token)"
        text patch_id PK "Deterministic SHA-256 patch ID"
        text watcher_id "Originating watcher ID"
        text patch_json "JSON patch payload"
        integer created_at "Epoch ms"
    }

    SCHEDULED_NOTIFICATIONS {
        text token PK,FK "References wikis(token)"
        text schedule_id PK "Schedule identifier"
        integer trigger_at "Epoch ms to fire"
        text payload_json "Encrypted (or plain) push envelope JSON"
        text target_endpoint "Optional single-device endpoint"
        integer created_at "Epoch ms (monotonic for race-safe delete)"
    }
```

---

## 2. Server-Side SQLite Schema (`server/sqlite.ts`)

`SQLiteDatastore` uses Deno's native `node:sqlite` (`DatabaseSync` and `StatementSync`) with `STRICT` tables and prepared statement caching.

### 2.1 Runtime PRAGMAs & Transaction Model

- **File-backed databases**:
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA journal_size_limit = 67108864;
  ```
- **All databases (including `:memory:`)**:
  ```sql
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA trusted_schema = OFF;
  ```
- **Transactions**: Top-level `transaction()` calls execute `BEGIN IMMEDIATE` (acquiring the write lock upfront to avoid lock-upgrade deadlocks) and nested calls use `SAVEPOINT` / `RELEASE SAVEPOINT`.
- **Checkpointing**: Daily maintenance runs `PRAGMA wal_checkpoint(PASSIVE);` and graceful server shutdown (`checkpointAndClose()`) runs `PRAGMA wal_checkpoint(TRUNCATE);` before closing the handle.

### 2.2 Complete DDL Specification (`user_version = 15` wikis & core tables)

```sql
-- 1. Tenants / Wikis Table
CREATE TABLE wikis (
    token TEXT PRIMARY KEY NOT NULL,
    authcode TEXT,
    salt TEXT,
    note TEXT,
    custom_domain TEXT,
    watcher_pubkey TEXT,
    tombstone_horizon INTEGER NOT NULL DEFAULT 0,
    last_mtime INTEGER NOT NULL DEFAULT 0,
    key_envelope TEXT,
    key_envelope_version INTEGER NOT NULL DEFAULT 0,
    require_device_auth INTEGER NOT NULL DEFAULT 0,
    vault_admin_key TEXT,
    reauth_required INTEGER NOT NULL DEFAULT 0,
    next_seq INTEGER NOT NULL DEFAULT 0,
    min_retained_seq INTEGER NOT NULL DEFAULT 0
) STRICT;

-- Partial unique index for per-notebook custom domain host routing (v15)
CREATE UNIQUE INDEX idx_wikis_custom_domain ON wikis (custom_domain) WHERE custom_domain IS NOT NULL;

-- 2. Encrypted Tiddler Revisions Table
CREATE TABLE tiddlers (
    token TEXT NOT NULL,
    thash BLOB NOT NULL,
    iv BLOB,
    ct BLOB,
    sbiv BLOB,
    sbct BLOB,
    mtime INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    server_seq INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
    PRIMARY KEY (token, thash)
) STRICT;

CREATE INDEX idx_tiddlers_token_mtime ON tiddlers (token, mtime);
CREATE INDEX idx_tiddlers_token_seq ON tiddlers (token, server_seq);

-- 3. Server-Wide Key-Value Config (VAPID keys, global tombstone horizon)
CREATE TABLE server_config (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
) STRICT;

-- 7. Web Push Subscriptions (capped at 32 per wiki)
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

-- 8. Tier 1 Ed25519-Signed Server Watcher Modules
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

-- 9. Staged Watcher Tiddler Patches (capped at 200 per wiki, 30-day TTL)
CREATE TABLE pending_watcher_patches (
    patch_id TEXT NOT NULL,
    token TEXT NOT NULL,
    watcher_id TEXT NOT NULL,
    patch_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(token) REFERENCES wikis(token) ON DELETE CASCADE,
    PRIMARY KEY (token, patch_id)
) STRICT;

-- 10. Tier 2 & Tier 3 Scheduled Push Notifications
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

CREATE INDEX idx_scheduled_notif_trigger ON scheduled_notifications (trigger_at);
```

> [!TIP]
> **Built-in Default App Serving**:
> `GET /:halftoken/app.html` and `GET /:halftoken/sw.js` always serve pre-compressed default assets bundled in `server/default_app/`. User plugins, themes, and modules remain encrypted client-side in `tiddlypwa-plugins:<scope>`.

### 2.3 Schema Migration History (`v1 -> v14`)

- **v1 -> v2**: Purged dangling tiddlers, transitioned `tiddlers` from single-column `thash PRIMARY KEY` to composite `PRIMARY KEY (token, thash)`, added `idx_tiddlers_token_mtime (token, mtime)`, and enforced cascading foreign keys.
- **v2 -> v3**: Added `wikis.watcher_pubkey`, `server_config`, `push_subscriptions`, `watcher_modules`, `pending_watcher_patches`, `scheduled_notifications`, and `idx_scheduled_notif_trigger`.
- **v3 -> v4**: Seeded `server_config('tombstone_horizon', '0')` for 90-day tombstone pruning coordination.
- **v4 -> v5**: Added per-wiki `wikis.tombstone_horizon` and `wikis.last_mtime` (backfilled from `MAX(tiddlers.mtime)`) so per-tenant tombstone horizons and monotonic `maxMtime` remain accurate even after old tombstones are pruned.
- **v5 -> v6**: Added `wikis.key_envelope` (`TEXT`, nullable) and `wikis.key_envelope_version` (`INTEGER NOT NULL DEFAULT 0`) to store opaque v2 DEK/KEK key-wrapping envelopes with OCC version tracking.
- **v6 -> v7**: Added `wikis.require_device_auth`, `wiki_devices` (per-device credentials and remote revocation), and `shared_tiddlers` (encrypted read-only share links).
- **v7 -> v8**: Added temporary `wiki_plugins` table for Stage A plugin storage.
- **v8 -> v9**: Added `wiki_plugins.rev` column for Stage A OCC.
- **v9 -> v10**: Dropped retired `files_cleanup` trigger and `wiki_plugins`, `wikifiles`, and `files` tables; added `wikis.next_seq`, `wikis.min_retained_seq`, `tiddlers.server_seq`, and `idx_tiddlers_token_seq (token, server_seq)` (backfilled in `(mtime, thash)` order) to power Sync v2 monotonic sequence pagination and `baseSeq` OCC.
- **v10 -> v11**: Added `wikis.vault_admin_key`, redesigned `wiki_devices` for ECDSA P-256 PoP public keys, and added `pairing_sessions`.
- **v11 -> v12**: Added `admin_passkeys` table for passwordless WebAuthn admin sign-in.
- **v12 -> v13**: Added `wikis.reauth_required` column for strict post-`reauth` enrollment enforcement.
- **v13 -> v14**: Added `wiki_templates` (admin-managed base TiddlyWiki template library) and `wiki_pending_seeds` (immutable per-wiki seed snapshots purged on first unlock).

---

## 3. Client-Side IndexedDB Schemas

Browser persistence uses four scope-isolated IndexedDB databases:

1. **Primary Wiki Database (IDB v2)**: `tiddlypwa:${scopePathname}` (normalized to directory scope so multiple wikis on the same origin never collide, with automatic v1 -> v2 in-place migration).
2. **Service Worker Push & Meta Database**: `tiddlypwa-push:${scopePathname}` (object store `state`, holding `swMeta` with `protocolVersion`/`activeAppEtag`/`cacheWriteGen`, non-extractable `pushKey`, `badgeState`, `pendingClicks` capped at 50, and `pendingSnoozes`).
3. **Encrypted Boot Plugins Database**: `tiddlypwa-plugins:${scopePathname}` (stores `boot_records` and `meta` for Stage B encrypted plugins decrypted at pre-boot).
4. **Offline Capture Staging Database**: `tiddlypwa-capture:${scopePathname}` (stages Web Share Target v2 items, `#clipz=` clips, and pre-boot Quick Capture scratchpad notes).

### 3.1 Primary Database Object Stores (`tiddlypwa:${scopePathname}`, Schema v2)

| Object Store     | Key Path      | Indexes                              | Record Structure                                                                                                                   | Purpose                                                                                             |
| :--------------- | :------------ | :----------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------- |
| **`metadata`**   | _Out-of-line_ | None                                 | Key `'meta'`: `{ salt: Uint8Array, keyEnvelope?: object \| null, keyEnvelopeVersion?: number }`                                    | Stores the wiki's 32-byte salt and cached v2 DEK/KEK envelope for offline unlock                    |
| **`session`**    | _Out-of-line_ | None                                 | Key `'current'`: remembered keys (`enckeys`, `mackey`, `pushKey`, `watcherSignKey`, `watcherPubKeyB64`) or `mode: 'biometric_prf'` | Stores remembered WebCrypto keys or WebAuthn PRF-wrapped `basebits`                                 |
| **`syncserver`** | _Out-of-line_ | None                                 | Key `'primary'`: `{ url: string, token: string, lastSeq: number, lastSync: Date }`                                                 | Singleton primary sync server configuration and monotonic Sync v2 sequence cursor (`lastSeq`)       |
| **`tiddlers`**   | `thash`       | `by_dirty`, `by_deleted`, `by_mtime` | `{ thash: ArrayBuffer, iv, ct, mtime: Date, deleted: 0 \| 1, dirty: 0 \| 1, syncedSeq: number, hasBlob, blobSize, baseEnc? }`      | Canonical local encrypted tiddler headers, dirty bit, `syncedSeq` OCC cursor, and 3-way `baseEnc`   |
| **`blobs`**      | `thash`       | None                                 | `{ thash: ArrayBuffer, sbiv: ArrayBuffer, sbct: ArrayBuffer, size: number }`                                                       | Split encrypted binary bodies (kept out of `tiddlers` scans for fast metadata boot and sync sweeps) |

### 3.2 Lazy Binary Hydration, Bounded LRU Blob Cache & Chunked Pipelines (`src/client/shared/blob_cache.ts`)

To keep cold-boot times fast and JS heap usage bounded on media-heavy wikis without breaking TiddlyWiki search or filters, TiddlyPWA separates eager text loading from lazy binary hydration:

- **Eager Text Search Guarantee**: All text, code, JSON, SVG, system (`$:*`) tiddlers, drafts, and tiddlers tagged with `$:*` (such as `$:/tags/ManifestIcon` or `$:/tags/Stylesheet`) are **always eagerly loaded** into `$tw.wiki`. Full-text search, tag lookups, and filter cascades operate identically to standard TiddlyWiki.
- **Lazy Binary Hydration (`_is_skinny`)**: Binary/media tiddlers (`image/*` except `image/svg+xml`, `audio/*`, `video/*`, `application/pdf`, `application/octet-stream`, `font/*`, etc.) whose size meets or exceeds the configured threshold (default `64 KiB`, `DEFAULT_LAZY_BLOB_THRESHOLD = 64 * 1024`) are loaded as skinny stubs (`_is_skinny: ''`) during boot and sync. Metadata and size hints remain available in `$tw.wiki` so storage telemetry knows each blob's byte size without decrypting or holding the full binary body in memory. On-demand hydration occurs transparently via `loadTiddler` / `_loadTiddler`, decrypting `sbct` from IndexedDB (and falling back to the sync server if the body is absent locally).
- **Single-File Export & Conflict Hydration Guarantee**: Before serializing a single-file HTML export (`exportSingleFile` / `tiddlypwa-export-single-file`) or resolving conflicts (`resolveConflict` / conflict merge flows), `PWAStorage.hydrateAllSkinnyBlobs(titles?)` hydrates all required skinny binary blobs from IndexedDB (with server fallback) so exported wikis and merged revisions never contain empty binary shells.
- **Bounded In-Memory LRU Blob Cache (`BlobLruCache`)**: Hydrated binary payloads are cached in an in-memory byte-budgeted LRU cache (`DEFAULT_BLOB_CACHE_MAX_BYTES = 32 * 1024 * 1024`, exposing `get`, `set`, `delete`, `clear`, and `getStats()` -> `{ entries, totalBytes, maxBytes, hits, misses }`). Users can clear the cache on demand via `tiddlypwa-purge-blob-cache` (`PWAStorage.purgeBlobCache()`), which evicts cached entries, revokes safe blob URLs, and reverts hydrated lazy-eligible binary tiddlers (excluding active drafts) back to `_is_skinny: ''` without deleting any IndexedDB or server records.
- **Chunked IndexedDB Writes & Bounded-Concurrency WebCrypto (`processInChunks`)**: Bulk boot decryption and initial/incremental sync writes are batched through `processInChunks(items, workerFn, { chunkSize, concurrency, yieldToEventLoop })` and coalesced into chunked IndexedDB `readwrite` transactions, yielding between chunks so the browser UI thread remains responsive on large wikis.
- **Zero Wire-Format Changes**: Lazy hydration operates strictly on the existing encrypted `tiddlers` row layout (`iv`/`ct` metadata + separate `sbiv`/`sbct` body) and remains 100% compatible with existing `pwa.db` records and v1/v2 key envelopes.

---

## 4. TiddlyWiki Runtime Status & Configuration Register

TiddlyPWA exposes its internal state to the TiddlyWiki reactive macro/widget engine through standard system tiddlers:

### 4.1 Status Tiddlers (`$:/status/TiddlyPWA*`)

| Tiddler Title                                 | Values                 | Description                                                                                                         |
| :-------------------------------------------- | :--------------------- | :------------------------------------------------------------------------------------------------------------------ |
| `$:/status/TiddlyPWAOnline`                   | `yes`, `no`            | Network connectivity indicator wired to browser `online`/`offline` events                                           |
| `$:/status/TiddlyPWASyncing`                  | `yes`, `no`            | Active sync lock indicator (applies `.tiddlypwa-syncing` CSS class to `<body>`)                                     |
| `$:/status/TiddlyPWASyncingWith`              | URL string             | The server URL currently executing a sync operation                                                                 |
| `$:/status/TiddlyPWARealtime`                 | Status string          | Human-readable SSE connection state displayed in the Sync Status panel                                              |
| `$:/status/TiddlyPWARealtimeState`            | State enum             | Machine-readable SSE state (`connecting`, `connected`, `disconnected`, `paused`, `disabled`, `follower`)            |
| `$:/status/TiddlyPWAEncryptionVersion`        | `v1`, `v2`             | Active key-derivation envelope version (`v1` direct vs `v2` DEK/KEK wrapping)                                       |
| `$:/status/TiddlyPWARecoveryKeyConfigured`    | `yes`, `no`            | Whether the v2 key envelope currently has a `recoverySlot` configured                                               |
| `$:/status/TiddlyPWARemembered`               | `yes`, `no`            | Whether derived encryption keys are saved in IndexedDB `session` store                                              |
| `$:/status/TiddlyPWABiometricAvailable`       | `yes`, `no`            | Whether WebAuthn (`PublicKeyCredential`) is available in a Secure Context                                           |
| `$:/status/TiddlyPWABiometricConfigured`      | `yes`, `no`            | Whether a WebAuthn PRF biometric session is currently stored                                                        |
| `$:/status/TiddlyPWAPushSupported`            | `yes`, `no`            | Whether browser Web Push (`PushManager` + Service Worker) is supported                                              |
| `$:/status/TiddlyPWAPushPermission`           | Permission string      | Notification permission (`default`, `granted`, `denied`, `unsupported`)                                             |
| `$:/status/TiddlyPWAPushSubscribed`           | `yes`, `no`            | Whether this device has an active Web Push subscription                                                             |
| `$:/status/TiddlyPWAConflictsCount`           | Integer string         | Count of tiddlers currently tagged with `$:/tags/TiddlyPWA/Conflict`                                                |
| `$:/status/TiddlyPWAAutoMergeCount`           | Integer string         | Count of clean 3-way auto-merges performed in this session                                                          |
| `$:/status/TiddlyPWALastAutoMerge`            | Tiddler title          | Title of the most recently auto-merged tiddler                                                                      |
| `$:/status/TiddlyPWAStoragePersisted`         | `yes`, `no`, `unavail` | Result of `navigator.storage.persisted()`                                                                           |
| `$:/status/TiddlyPWAStorageQuota`             | Formatted string       | Human-readable quota breakdown: `<used> of <total> (<percent>%)`                                                    |
| `$:/status/TiddlyPWASafariInstallRecommended` | `yes`, `no`            | `yes` when running in non-standalone Safari/iOS browser tab (advises Add to Home Screen / Dock for durable storage) |
| `$:/status/TiddlyPWASalt`                     | Base64 string          | Encoded salt value displayed in settings for manual wiki initialization                                             |
| `$:/status/TiddlyPWAUpdateAvailable`          | `yes`                  | Set by Service Worker when background revalidation discovers a newer app build                                      |
| `$:/status/TiddlyPWADocsMode`                 | `yes`                  | Flags that the instance is running in read-only documentation/installer mode                                        |

### 4.2 Configuration Tiddlers (`$:/config/TiddlyPWA/*`)

| Tiddler Title                             | Default | Description                                                                                    |
| :---------------------------------------- | :------ | :--------------------------------------------------------------------------------------------- |
| `$:/config/TiddlyPWA/RealtimeSync`        | `yes`   | Enables (`yes`) or disables (`no`) live `GET /api/events` SSE synchronization                  |
| `$:/config/TiddlyPWA/LazyBlobEnabled`     | `yes`   | Enables (`yes`) or disables (`no`) lazy `_is_skinny` hydration for large binary/media tiddlers |
| `$:/config/TiddlyPWA/LazyBlobThresholdKB` | `64`    | Minimum binary tiddler size in KiB required before lazy hydration applies (default `64` KiB)   |

### 4.3 Temporary & Control Tiddlers (`$:/temp/TiddlyPWA*`)

| Tiddler Title                         | Purpose                                                                  |
| :------------------------------------ | :----------------------------------------------------------------------- |
| `$:/temp/TiddlyPWAServers/<key>`      | Dynamically generated representation of each configured sync server      |
| `$:/temp/TiddlyPWAPairUrl`            | Generated pairing URL (with `#token=...&salt=...`, optional `&key=`)     |
| `$:/temp/TiddlyPWARecoveryKeyDisplay` | One-time dismissible printable Crockford Base32 Recovery Key display box |
| `$:/temp/HideConflictBanner`          | Set to `yes` when the user dismisses the top conflict warning banner     |

### 4.4 Control Panel Tabs (`$:/tags/ControlPanel/TiddlyPWA`)

The TiddlyPWA settings panel (`$:/plugins/mblackman/tiddlypwa/config`) renders child tabs:

- **`config-storage.tid`**: Storage persistence, live storage telemetry widget (`<$tiddlypwa-storage-stats/>` in `plugins/tiddlypwa/storage_stats_widget.js`) showing quota usage and >80% warnings, text/binary/LRU cache breakdowns, clickable Top 10 Largest Tiddlers, lazy hydration threshold controls, non-destructive in-memory blob cache purge (`tiddlypwa-purge-blob-cache`), and local database deletion.
- **`config-sync.tid`**: Remote server URL and token management with connection testing and live SSE sync toggle (`$:/config/TiddlyPWA/RealtimeSync`).
- **`config-crypto.tid`**: Password remembering, WebAuthn biometric unlock, v1/v2 key-envelope status, zero-re-encryption passphrase rotation, printable Crockford Base32 Recovery Key kit, and salt export.
- **`config-pair.tid`**: QR-code and pairing URL generator for adding new devices.
- **`config-push.tid`**: Web Push subscription toggle, test push, visual `$:/tags/NotificationRule` builder with live next-5 dry-run preview and push diagnostics (`<$tiddlypwa-push-rules/>`), and server watcher management.
- **`config-conflicts.tid`**: Inline visual diff and field-picker conflict resolver workspace (`<$tiddlypwa-conflict-resolver/>`) with clean auto-merge counter.
- **`config-trash.tid`**: Recoverable Soft-Delete Trash workspace (`<$tiddlypwa-trash/>` in `plugins/tiddlypwa/trash_widget.js`) for searching, restoring, and permanently purging deleted tiddlers within the 30-day retention window.
- **`config-capture.tid`**: OS Share Target v2, `#clipz=` URL clipper, and opt-in pre-boot Quick Capture scratchpad settings (`tiddlypwa-capture` IndexedDB store in `src/client/shared/capture_store.ts`).
- **`config-devices.tid`**: Paired Device Registry and Remote Revocation tab displaying client-decrypted device names, online status, linked push status, per-device revocation, and the `require_device_auth` policy toggle.

### 4.5 SQLite Schema v7 Additions (`wiki_devices`, `shared_tiddlers`, `wikis.require_device_auth`)

Migration `v6 -> v7` runs atomically on startup and adds:

- **`wikis.require_device_auth`** (`INTEGER NOT NULL DEFAULT 0`): Backwards-compatible per-wiki policy flag; when `1`, clients must present a valid registered `deviceId` + `deviceSecret`.
- **`wiki_devices`**: Stores per-device credentials (`token`, `device_id`, `device_secret_hash` SHA-256), client-encrypted metadata (`enc_meta_iv`, `enc_meta_ct`), optional `push_endpoint`, `created_at`, throttled `last_seen_at`, and `revoked_at`.
- **`shared_tiddlers`**: Stores zero-knowledge single-tiddler share blobs (`share_id`, `token`, `iv`, `ct`, owner-encrypted `meta_iv`/`meta_ct`, `created_at`, `expires_at`, `max_views`, `views_used`, `revoked_at`, `size_bytes`), pruned on scheduler ticks and daily maintenance.
