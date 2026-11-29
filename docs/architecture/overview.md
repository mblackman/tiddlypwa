# System Overview & Architecture

**TiddlyPWA** is an offline-first, client-side encrypted personal wiki solution. It embeds [TiddlyWiki 5](https://tiddlywiki.com) within a modern Progressive Web App (PWA) architecture backed by zero-knowledge synchronization to a lightweight Deno server.

---

## 1. Architectural Philosophy

1. **Local-First / Offline-First**: All read and write operations execute against browser storage ([IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API)). Network availability is treated as an opportunistic enhancement rather than a hard dependency.
2. **Zero-Knowledge Security**: The server is treated as an untrusted carrier. It stores only ciphertexts, Initialization Vectors (IVs), cryptographic salts, keyed HMAC digests, and monotonic timestamps. It has no mechanism to decrypt wiki contents.
3. **Dual Storage Model**:
   - **Wiki Content (Tiddlers)**: Stored individually in encrypted form in client IndexedDB and synchronized with server SQLite.
   - **Wiki Engine & Core Extensions (App HTML)**: Standalone compiled HTML file containing the TiddlyWiki boot kernel, themes, and plugins. New wikis automatically fall back to the server's pre-compressed default build (`server/default_app/`), requiring zero manual seeding. User-installed plugins (`op: "uploadplugins"`, enabled by default via `ALLOW_PLUGIN_UPLOAD=true`) are stored separately in `wiki_plugins` and dynamically composed on top of the latest `server/default_app/app.html` so wikis keep receiving server upgrades. Full custom app uploads (`op: "uploadapp"`) are disabled by default for security and can be opted into via `ALLOW_CUSTOM_APP_UPLOAD=true`; admins can revert any wiki back to the default build via `resetapp` or `resetallapps`.
4. **Multi-Tenancy & Lightweight Footprint**: A single backend server instance written in Deno and backed by an embedded `node:sqlite` database can securely host hundreds of independent wikis with strict data isolation.

---

## 2. High-Level System Topology

```mermaid
flowchart TD
    subgraph Browser ["Client Device (Browser / PWA)"]
        UI["TiddlyWiki Runtime (DOM / UI)"]
        Syncer["TiddlyWiki Core Syncer"]
        Adaptor["TiddlyPWA Adaptor (PWAStorage)"]
        Crypto["WebCrypto + Argon2id WASM"]
        IDB[("Client IndexedDB\n(tiddlypwa:path & tiddlypwa-push:scope)")]
        SW["Service Worker (sw.js)\nCache: 'tiddlypwa:v2:<scope>'"]
        Tabs["BroadcastChannel\n& Web Locks API"]

        UI <--> Syncer
        Syncer <--> Adaptor
        Adaptor <--> Crypto
        Crypto <--> IDB
        Adaptor <--> Tabs
        SW -->|Intercepts document requests| UI
    end

    subgraph Network ["Transport (HTTPS)"]
        HTTPS_RPC["POST /tid.dly (JSON-RPC)"]
        SSE_MONITOR["GET /api/events (SSE)"]
        STATIC_APP["GET /:halftoken/app.html"]
        HEALTHZ["GET /healthz"]
    end

    subgraph ServerNode ["Sync Server (Deno 2.x)"]
        App["TiddlyPWASyncApp (server/app.ts)"]
        ArgonW["Argon2 Worker (server/argon_worker.ts)"]
        Sched["Scheduler Loop (server/scheduler.ts)"]
        SSEHub["SseBroker (server/sse.ts)"]
        SQLiteEngine["SQLiteDatastore (server/sqlite.ts)"]
        DB[("Embedded node:sqlite DB\n(WAL Mode / STRICT)")]

        App <--> SQLiteEngine
        App -.->|Admin Auth| ArgonW
        Sched <--> SQLiteEngine
        SQLiteEngine <--> DB
        App <--> SSEHub
    end

    Adaptor <-->|Push/Pull Deltas| HTTPS_RPC
    Adaptor <-->|Realtime Notifications| SSE_MONITOR
    SW <-->|SWR HTML Caching| STATIC_APP
    HTTPS_RPC --> App
    SSE_MONITOR --> App
    STATIC_APP --> App
    HEALTHZ --> App
```

---

## 3. Core Component Breakdown

### 3.1 Client Components

#### `PWAStorage` (`plugins/tiddlypwa/main.js`)

The central coordinator implementing TiddlyWiki's `syncadaptor` interface. It:

- Intercepts tiddler CRUD operations (`saveTiddler`, `loadTiddler`, `deleteTiddler`).
- Orchestrates cryptographic derivation via WebCrypto, the Argon2id WebAssembly worker, and optional WebAuthn PRF biometric unlock.
- Scrubs pairing URL hash parameters (`#token=...&salt=...&key=...`) immediately upon boot using `history.replaceState(...)`, resetting `$tw.locationHash = '#'`, and clearing `$:/info/url/hash` so pairing secrets never persist in `window.location.hash` or open bogus missing tiddlers when `boot-gate.js` releases.
- Manages local persistence across IndexedDB object stores (`tiddlers`, `metadata`, `session`, `syncservers`) plus the Service Worker push state DB (`tiddlypwa-push:<scopePathname>`), coalescing bulk sync writes into chunked `readwrite` transactions.
- Keeps large binary/media tiddlers above the configured threshold (default 64 KiB, via `$:/config/TiddlyPWA/LazyBlobEnabled` and `$:/config/TiddlyPWA/LazyBlobThresholdKB`) skinny (`_is_skinny: ''`) at boot/sync while eagerly loading all text, code, JSON, SVG, system, and draft tiddlers so full-text search and filters work identically.
- Hydrates skinny binary blobs on demand from IndexedDB (falling back to the sync server if evicted locally) via `BlobLruCache`, and guarantees full hydration via `hydrateAllSkinnyBlobs()` before single-file HTML export (`exportSingleFile` / `tiddlypwa-export-single-file`) or conflict resolution.
- Exposes live telemetry and cache management methods (`getStorageStats()`, `purgeBlobCache()`, `hydrateAllSkinnyBlobs()`) and rootWidget message handlers (`tiddlypwa-purge-blob-cache`, `tiddlypwa-refresh-storage-stats`).
- Skips bundled runtime tiddlers (`$:/core`, `plugin-type`, `module-type`, and `$:/...` `application/javascript` modules) during initial tombstone replay so stale tombstones cannot delete bundled plugins or core modules.
- Implements background synchronization loops, multi-tab coordination, push/watcher registration, and non-destructive conflict resolution.

#### `BlobLruCache` & Chunked Pipeline (`plugins/tiddlypwa/blob_cache.js`)

Provides memory-bounded media caching and responsive bulk processing for large wikis:

- **`BlobLruCache`**: Byte-budgeted in-memory LRU cache (`DEFAULT_BLOB_CACHE_MAX_BYTES = 32 MiB`) for hydrated binary tiddler payloads with hit/miss/byte telemetry (`getStats()`).
- **`isLazyBlobCandidate(tiddlerFields, thresholdBytes)`**: Pure predicate (`DEFAULT_LAZY_BLOB_THRESHOLD = 64 KiB`) that selects only binary/media tiddlers above threshold while guaranteeing text, system (`$:*`), draft, SVG, and `$:*`-tagged tiddlers stay eager.
- **`processInChunks(items, workerFn, options)`**: Bounded-concurrency async batch runner used for bulk WebCrypto encrypt/decrypt operations during boot and sync, yielding to the event loop between chunks to keep the UI responsive.

#### Live Storage Telemetry (`plugins/tiddlypwa/storage_stats_widget.js`, `plugins/tiddlypwa/config-storage.tid`)

Renders the `<$tiddlypwa-storage-stats/>` Control Panel widget under **Storage and Sync -> Browser Storage**:

- Displays browser storage quota progress, persistence status, and a warning banner when storage exceeds 80% of quota.
- Breaks down usage across text tiddlers, binary blobs (total, lazy, and hydrated counts), and in-memory `BlobLruCache` utilization (entries, bytes/maxBytes, hit/miss ratio).
- Lists the clickable **Top 10 Largest Tiddlers** with type, size, and hydration state (Lazy/Hydrated/Eager).
- Provides controls for toggling lazy binary hydration (`$:/config/TiddlyPWA/LazyBlobEnabled`), adjusting the threshold in KiB (`$:/config/TiddlyPWA/LazyBlobThresholdKB`), refreshing live telemetry, and purging the in-memory blob cache without deleting synced data.

#### `boot-gate.js` & `BootstrapModal` (`plugins/tiddlypwa/boot-gate.js`, `plugins/tiddlypwa/bootstrap.js`)

Responsible for first-boot orchestration:

- `boot-gate.js` defers TiddlyWiki's `story` and `render` startup tasks until `PWAStorage` finishes initial decryption or needs to display interactive unlock UI (with a 15-second safety timeout), preventing a flash of unencrypted/file-baked tiddlers.
- `BootstrapModal` fetches `bootstrap.json` to identify whether the instance is in documentation mode (`docs`), fresh synchronized mode (`fresh`), existing synchronized mode (`existing`), or standalone local mode (`localonly`).
- Renders a personalized splash screen and interactive login modal for password entry, biometric unlock, token configuration, and salt ingestion, with live progress feedback during Argon2id key derivation and tiddler decryption.

#### `PWASaver` & `DummySaver` (`plugins/tiddlypwa/saver.js`, `plugins/tiddlypwa/kill-put-saver.js`)

- `PWASaver` intercepts manual save clicks and routes them to the save/export modal. `exports.canSave` aligns with `globalThis.isSecureContext` (with a safe fallback checking `https:`, `localhost`, `127.0.0.1`, and `[::1]` when `isSecureContext` is undefined), enabling saving on all secure and loopback origins.
- `DummySaver` neutralizes TiddlyWiki's legacy `$:/core/modules/savers/put.js` module, which unhelpfully emits premature `OPTIONS` and `HEAD` network requests during startup.

#### Key Wrapping, 3-Way Merge, Realtime & Push Modules

- **v2 Key Wrapping (`plugins/tiddlypwa/crypto_envelope.js`)**: Implements the DEK/KEK key-wrapping envelope with slot/salt AAD binding, zero-re-encryption passphrase rotation, and Crockford Base32 Recovery Key generation (see [Cryptography & Security](cryptography.md)).
- **3-Way Auto-Merge & Visual Diff Resolver (`plugins/tiddlypwa/merge_engine.js`, `plugins/tiddlypwa/diff_widget.js`)**: Deterministically merges disjoint fields, `tags` sets, and non-overlapping text hunks against an encrypted IndexedDB ancestor snapshot (`baseEnc`), escalating collisions to `<$tiddlypwa-conflict-resolver>` (see [Conflict Resolution](conflict-resolution.md)).
- **Realtime SSE & Multi-Tab Coordination (`plugins/tiddlypwa/tab_coord.js`)**: Coordinates `navigator.locks` SSE leader election and sync serialization, sanitized `BroadcastChannel` tab updates, and header-authenticated `GET /api/events` streaming (see [Sync Protocol & Realtime](sync-protocol.md)).
- **Actionable Push & Visual Rule Builder (`plugins/tiddlypwa/push_actions.js`, `plugins/tiddlypwa/push_rule_widget.js`)**: Normalizes `Open`, `Snooze`, and `Dismiss` notification actions for `sw.js` and renders the `<$tiddlypwa-push-rules>` `$:/tags/NotificationRule` builder with live next-5 dry-run previews (see [Web Push Notifications](push-notifications.md)).

#### `sw.js` (Service Worker)

- Employs a **Stale-While-Revalidate (SWR)** caching strategy for same-origin `GET` requests (excluding `/tid.dly` and `/bootstrap.json`).
- Isolates CacheStorage per registration scope using `tiddlypwa:v2:${SCOPE_PATH}` (derived from `self.registration.scope` pathname). Multiple wikis hosted on the same origin under different paths never share or overwrite each other's cached `app.html`. On `activate`, legacy `'tiddlypwa'` and superseded caches for the same scope are pruned.
- Revalidates in the background using conditional `If-None-Match` requests (short-circuiting on `304 Not Modified`) and a body-less header clone to avoid double-buffering multi-megabyte HTML in memory; if the server serves a newer ETag, broadcasts `{ op: 'refresh' }` to client tabs.
- Handles incoming RFC 8291 Web Push events (decrypting client-encrypted Tier 2/3 envelopes via `pushKey` in `tiddlypwa-push:<scopePathname>`) and actionable `notificationclick` intents (`Open`, `Snooze`, `Dismiss`).

#### Web App Manifest Generator (`plugins/web-app-manifest/main.js`)

- Dynamically renders a W3C Web App Manifest from wiki tiddlers (`name`, `theme-color`, `background-color`, and `$:/tags/ManifestIcon`).
- Injects a Blob URL manifest link tag into the document `<head>`, enabling PWA home-screen installation on desktop and mobile.

---

### 3.2 Server Components

#### `TiddlyPWASyncApp` (`server/app.ts`) & `SseBroker` (`server/sse.ts`)

The unified HTTP request handler:

- Implements route decorators (`@route`, `@adminAuth`, `@getWiki`) over web-standard `Request` and `Response`.
- Handles JSON-RPC operations at `/tid.dly` (`sync`, `verify_auth`, `get_key_envelope`, `update_key_envelope`, `monitor_ticket`, `uploadplugins`, `uploadapp`, `list`, `create`, `delete`, `reauth`, `resetapp`, `resetallapps`, `push_info`, `push_subscribe`, `push_unsubscribe`, `push_test`, `sync_schedules`, `sync_watchers`, `list_watchers`, `run_watcher`) and liveness checks at `GET /healthz`.
- Isolates admin password Argon2 verification inside a zero-permission Deno Worker (`server/argon_worker.ts`) with a 5-second timeout and concurrency cap (`ADMIN_VERIFY_MAX_INFLIGHT = 4`), paired with per-IP and global admin auth failure rate limiting (honoring proxy headers only when `TRUST_PROXY=true`).
- Allows per-wiki plugin composition (`op: "uploadplugins"`) by default (`ALLOW_PLUGIN_UPLOAD=true`), while locking down raw `op: "uploadapp"` by default (`403 EFORBIDDEN`) unless `ALLOW_CUSTOM_APP_UPLOAD=true`.
- Streams header-authenticated, zero-knowledge Server-Sent Events (SSE) at `GET <basePath>/api/events` via `SseBroker` (`server/sse.ts`) with 25-second keepalive pings, per-wiki/global connection caps (`MAX_SSE_PER_WIKI`, `MAX_SSE_TOTAL`), and clean teardown on `shutdown()` (retaining legacy `GET /tid.dly?op=monitor` for backward compatibility).
- Serves static wiki bundles at `/:halftoken/:filename` using native `node:zlib` Brotli compression/decompression (quality 8, 50 MiB decompression cap) with pass-through when the client advertises `Accept-Encoding: br`.
- Streams large sync deltas via keyset-paginated (`tiddlersChangedPage`, `PAGE_SIZE = 16`) chunked JSON (`streamsponse`) without buffering entire wikis in server RAM.

#### `SQLiteDatastore` (`server/sqlite.ts`)

- Built on Deno's native `node:sqlite` (`DatabaseSync` and `StatementSync`), requiring no external SQLite driver.
- Configures file-backed databases with `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 67108864;` and all databases with `PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;` (`user_version = 6`).
- Wraps multi-row write operations in `BEGIN IMMEDIATE` transactions (with nested `SAVEPOINT` support) to prevent lock-upgrade deadlocks under concurrent writers.
- Enforces multi-tenant data isolation by composite primary keys `(token, thash)` on `tiddlers` and `(token, name)` on `wikifiles`.
- Executes atomic Optimistic Concurrency Control (OCC) upserts:
  ```sql
  -- 1. Try insert for new tiddlers
  INSERT INTO tiddlers (token, thash, iv, ct, sbiv, sbct, mtime, deleted)
  VALUES (:token, :thash, :iv, :ct, :sbiv, :sbct, :mtime, :deleted)
  ON CONFLICT (token, thash) DO NOTHING;

  -- 2. If row exists, conditionally update only when server mtime <= baseMtime
  UPDATE tiddlers SET
      iv = :iv, ct = :ct, sbiv = :sbiv, sbct = :sbct,
      mtime = :mtime, deleted = :deleted
  WHERE token = :token AND thash = :thash AND mtime <= :baseMtime;
  ```
  (Legacy clients omitting `baseMtime` fall back to `WHERE mtime < :clientMtime` with `clientMtime` clamped to `now + 60s`.)

#### Scheduler, Watchers & CLI Runners (`server/scheduler.ts`, `server/watcher_runner.ts`, `server/cli_ops.ts`, `server/run.ts`, `server/hash-admin-password.ts`)

- `scheduler.ts`: Runs a non-overlapping background loop (default every 30s, configurable via `SCHEDULER_INTERVAL_MS`) that dispatches due `scheduled_notifications`, evaluates cron-matched `watcher_modules`, and executes daily maintenance (pruning tombstones older than 90 days, pruning old/excess pending patches, cleaning orphaned file blobs, and running `PRAGMA wal_checkpoint(PASSIVE)`).
- `watcher_runner.ts`: Executes Ed25519-signed watcher modules inside a concurrency-capped (`MAX_CONCURRENT_WATCHERS = 2`) pool of zero-permission Deno Workers with SSRF-guarded `host.fetch`.
- `cli_ops.ts`: Implements built-in SQLite operational subcommands (`backup`, `verify`, `gc`, `restore`) dispatched by `server/run.ts` and `docker-entrypoint.sh`.
- `run.ts`: Bootstraps the application over TCP (`--port`, `--host`) or Unix domain sockets (`--socket`), parsing CLI flags and environment variables via `@std/dotenv` and `@std/cli/parse-args`. Handles `SIGTERM`/`SIGINT` gracefully by stopping the scheduler, aborting active SSE streams (`app.shutdown()`), draining in-flight HTTP requests (up to 5s), running `PRAGMA wal_checkpoint(TRUNCATE)` via `checkpointAndClose()`, and removing any Unix socket file.
- `hash-admin-password.ts`: Interactive CLI utility prompting for an administrative secret and generating Base64URL Argon2 salt and hash strings for production configuration.

---

## 4. Client Runtime Lifecycle

The following state diagram illustrates the client lifecycle from initial HTTP boot to active synchronization:

```mermaid
stateDiagram-v2
    [*] --> Bootstrapping: Load HTML / SW Cache (boot-gate defers render)
    Bootstrapping --> ScrubPairUrl: Parse & scrub #token/#salt/#key & $:/info/url/hash
    ScrubPairUrl --> CheckSession: Open IndexedDB (tiddlypwa:path)

    state CheckSession <<choice>>
    CheckSession --> DecryptAll: Session keys remembered / instant pairKey
    CheckSession --> BiometricUnlock: WebAuthn PRF session stored
    CheckSession --> FetchBootstrap: Fresh load or no session

    BiometricUnlock --> DecryptAll: PRF unwrap basebits
    BiometricUnlock --> FetchBootstrap: User cancels / falls back

    FetchBootstrap --> PromptPassword: Server state = fresh / existing / localonly
    FetchBootstrap --> DocsMode: Server state = docs

    PromptPassword --> DeriveKeys: User enters password
    DeriveKeys --> DecryptAll: Argon2id (WASM) + HKDF

    state DecryptAll {
        [*] --> FetchEncryptedRows: Load all rows from IDB
        FetchEncryptedRows --> DecryptMetadata: Chunked AES-GCM (processInChunks)
        DecryptMetadata --> DecryptBody: Eager text/system; keep large binaries _is_skinny
        DecryptBody --> ReplayTombstones: Replay deletes (skip bundled core/plugins)
        ReplayTombstones --> BatchCommitWiki: Synchronous storeTiddler()
    }

    DecryptAll --> ActiveRuntime: ready = true (release boot-gate)
    DocsMode --> [*]

    state ActiveRuntime {
        [*] --> Idle
        Idle --> LocalEdit: User creates / edits tiddler
        LocalEdit --> EncryptAndStore: AES-GCM encrypt -> write IDB
        EncryptAndStore --> BroadcastTab: postMessage to BroadcastChannel
        BroadcastTab --> ScheduleSync: Debounce (1000ms)
        ScheduleSync --> PerformSync: Acquire Web Lock & POST /tid.dly
        PerformSync --> Idle: Update lastSync & per-server sync state
    }
```

---

## 5. Offline & Network Resilience Guarantees

1. **Read Offline Availability**:
   - The Service Worker serves the entire application envelope (`app.html`) instantly from its scope-isolated `CacheStorage` bucket (`tiddlypwa:v2:<scope>`).
   - IndexedDB loads the encrypted wiki payload locally, allowing complete offline decryption and viewing.
2. **Write Offline Durability**:
   - Tiddler changes are encrypted and written to IndexedDB immediately upon saving in the UI.
   - If the network is unreachable, `backgroundSync()` fails gracefully, leaving local timestamps and dirty state intact.
   - Once the browser fires an `online` event or visibility returns (`visibilitychange`), `backgroundSync()` triggers automatically and synchronizes accumulated deltas; `pagehide` / `visibilitychange` (`hidden`) also flushes pending local syncs.
3. **Multi-Tab Safety**:
   - `TabCoordinator` (`plugins/tiddlypwa/tab_coord.js`) uses `BroadcastChannel("tiddlypwa:<wikiId>")` (alongside auxiliary `tiddlypwa-changes:<path>`, `tiddlypwa-servers:<path>`, and `tiddlypwa-session:<path>` channels) to keep multiple open browser tabs synchronized locally in real time without ever broadcasting key material.
   - `navigator.locks` elects a single SSE leader (`tiddlypwa-leader:<wikiId>`) and serializes remote sync executions (`tiddlypwa-sync:<wikiId>`) so concurrent tabs never open duplicate streams or race against the server.

---

## 6. Scale Benchmarking & Performance Verification (`scripts/bench_scale.ts`)

TiddlyPWA includes a deterministic synthetic scale seeder and benchmark harness runnable via `deno task bench:scale`:

- **Reproducible Profiles**: Uses a deterministic seeded PRNG to generate encrypted SQLite fixtures compatible with TiddlyPWA's SQLite schema (v1/v2 key envelopes, AES-GCM metadata + `sbiv`/`sbct` bodies, HMAC-SHA-256 `thash`):
  - `--profile ci-fast`: ~500 text tiddlers + 20 binary blobs (fast CI sanity check).
  - `--profile text-heavy`: 10,000 text tiddlers.
  - `--profile media-heavy`: 2,000 text tiddlers + 150 binary blobs (~50-100 MiB total).
- **Measured Metrics**: Reports structured JSON (`--json`, `--out <path>`) and a readable Markdown summary covering:
  - Server streaming sync throughput (initial full pull, incremental pull, batch push) and peak server RSS (`Deno.memoryUsage().rss`).
  - Client batch AES-GCM encrypt/decrypt p50 and p95 latency.
  - Optional `--browser` mode using Playwright/Chromium to measure real cold-boot-to-interactive time and JS heap usage against a live local server.
