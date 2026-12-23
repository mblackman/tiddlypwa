# System Overview & Architecture

**TiddlyPWA** is an offline-first, client-side encrypted personal wiki solution. It embeds [TiddlyWiki 5](https://tiddlywiki.com) within a modern Progressive Web App (PWA) architecture backed by zero-knowledge synchronization to a lightweight Deno server.

---

## 1. Architectural Philosophy

1. **Local-First / Offline-First**: All read and write operations execute against browser storage ([IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API)). Network availability is treated as an opportunistic enhancement rather than a hard dependency.
2. **Zero-Knowledge Security**: The server is treated as an untrusted carrier. It stores only ciphertexts, Initialization Vectors (IVs), cryptographic salts, keyed HMAC digests, and monotonic timestamps. It has no mechanism to decrypt wiki contents.
3. **Dual Storage Model**:
   - **Wiki Content (Tiddlers)**: Stored individually in encrypted form in client IndexedDB and synchronized with server SQLite.
   - **Wiki Engine & Core Extensions (App HTML)**: Standalone compiled HTML file containing the TiddlyWiki boot kernel, themes, and plugins. All wikis serve the server's pre-compressed default build (`server/default_app/`). User-installed plugins, themes, and modules are encrypted client-side in IndexedDB (`tiddlypwa-plugins:<scope>`) and injected at pre-boot via `src/client/entries/preboot.ts` (supporting native WebAuthn PRF and Argon2id unlock with zero-reload boot handoff and crash-recovery rollback). Legacy server-side `op: "uploadapp"` and `op: "uploadplugins"` RPCs are retired (`400 EPROTO`).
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

#### `PWAStorage` & Strict TypeScript Client Modules (`src/client/` -> `output/plugins/tiddlypwa/`)

All core client runtime bundles are authored in strict TypeScript under `src/client/` and compiled via `esbuild` (`scripts/build_client.ts`) into `output/plugins/tiddlypwa/` before TiddlyWiki packs `app.html`. `src/client/entries/main.ts` is a thin TiddlyWiki `syncadaptor` entrypoint delegating to focused domain modules:

- **`src/client/tw5/tw5-bridge.ts`**: Isolates every TiddlyWiki 5 core monkey-patch (`extractVersionInfo`, `$:/core/modules/upgraders/plugins.js`, `syncer.isDirty`, `saverHandler.saveWiki`, `unloadTasks`, `locationHash`, SW message bridge, Safari non-standalone PWA detection), verified against real `npm:tiddlywiki@5.4.1` in `plugins/tiddlypwa/tw5_bridge.test.ts`.
- **`src/client/storage/idb-store.ts` & `tiddler-store.ts`**: Manages IndexedDB v2 (`tiddlypwa:<scopePathname>`) with separate `tiddlers` (indexed by `by_dirty` and `by_mtime`), `blobs` (split encrypted binary bodies), `metadata`, `session`, and singleton `syncserver` stores, coalescing bulk writes into chunked `readwrite` transactions.
- **`src/client/sync/sync-engine.ts`, `sync-orchestrator.ts`, `tab-coord.ts`**: Implements Sync v2 (`sync_push` / `sync_pull` / `get_tiddlers` with monotonic `server_seq`), `navigator.locks` leader election and sync serialization, `BroadcastChannel` cross-tab refresh, and header-authenticated `GET /api/events` SSE streaming.
- **`src/client/crypto/session.ts`, `bootstrap-flow.ts`, `shared/crypto_envelope.ts`**: Orchestrates Argon2id WASM derivation, v2 DEK/KEK key wrapping, zero-re-encryption passphrase rotation, Recovery Keys, WebAuthn PRF passkey slots, vault auto-lock, and URL hash pairing scrubbing.
- **`src/client/blobs/blob-manager.ts` & `shared/blob_cache.ts`**: Keeps large binary/media tiddlers above threshold (default 64 KiB) skinny (`_is_skinny: ''`) in TW5 RAM while storing encrypted blobs in the split IDB `blobs` store for offline hydration via `BlobLruCache` (32 MiB LRU) and guaranteeing full hydration before single-file export or conflict resolution.
- **`src/client/conflicts/conflict-manager.ts`**: Orchestrates 3-way auto-merge against encrypted `baseEnc` ancestors, draft collision checks, and non-destructive conflict resolution.
- **`src/client/plugins/plugin-lifecycle.ts` & `entries/preboot.ts`**: Manages Stage B encrypted client boot plugins, preboot native WebAuthn PRF + Argon2id unlock with zero-reload session handoff, snapshots/rollback, and crash watchdog recovery.
- **`src/client/pwa/devices-sharing.ts` & `push-watcher-client.ts`**: Handles pairing-ticket-gated device registration, encrypted share links, Web Push subscriptions, scheduled rules, and server watchers.

#### `BlobLruCache` & Chunked Pipeline (`src/client/shared/blob_cache.ts`)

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

- **v2 Key Wrapping (`src/client/shared/crypto_envelope.ts`)**: Implements the DEK/KEK key-wrapping envelope with slot/salt AAD binding, zero-re-encryption passphrase rotation, and Crockford Base32 Recovery Key generation (see [Cryptography & Security](cryptography.md)).
- **3-Way Auto-Merge & Visual Diff Resolver (`plugins/tiddlypwa/merge_engine.js`, `plugins/tiddlypwa/diff_widget.js`)**: Deterministically merges disjoint fields, `tags` sets, and non-overlapping text hunks against an encrypted IndexedDB ancestor snapshot (`baseEnc`), escalating collisions to `<$tiddlypwa-conflict-resolver>` (see [Conflict Resolution](conflict-resolution.md)).
- **Realtime SSE & Multi-Tab Coordination (`src/client/sync/tab-coord.ts`)**: Coordinates `navigator.locks` SSE leader election and sync serialization, sanitized `BroadcastChannel` tab updates, and header-authenticated `GET /api/events` streaming (see [Sync Protocol & Realtime](sync-protocol.md)).
- **Actionable Push & Visual Rule Builder (`src/client/shared/push_actions.ts`, `plugins/tiddlypwa/push_rule_widget.js`)**: Normalizes `Open`, `Snooze`, and `Dismiss` notification actions for `sw.ts` and renders the `<$tiddlypwa-push-rules>` `$:/tags/NotificationRule` builder with live next-5 dry-run previews (see [Web Push Notifications](push-notifications.md)).

#### `sw.js` (Service Worker, `src/client/entries/sw.ts`)

- Employs a **Stale-While-Revalidate (SWR)** caching strategy for same-origin `GET` requests (excluding `/tid.dly`, `/bootstrap.json`, `/api/events`, and share routes).
- Isolates CacheStorage per registration scope using `tiddlypwa:v2:${SCOPE_PATH}` (derived from `self.registration.scope` pathname) and persists `swMeta` (`protocolVersion`, `activeAppEtag`, `cacheWriteGen`) inside `tiddlypwa-push:${SCOPE_PATH}` so cache-write fences survive Service Worker process restarts.
- Stamps every SW <-> client message with `SW_PROTOCOL_VERSION = 2`; mismatched clients receive `EPROTOCOL_MISMATCH` and a `{ op: 'refresh', reason: 'protocol-mismatch' }` prompt, and `install` guards `skipWaiting()` when active tabs speak a different protocol version.
- Revalidates in the background using conditional `If-None-Match` requests (short-circuiting on `304 Not Modified`) and a body-less header clone; if the server serves a newer ETag, broadcasts `{ op: 'refresh' }` to client tabs.
- Handles incoming RFC 8291 Web Push events (decrypting client-encrypted Tier 2/3 envelopes via `pushKey` in `tiddlypwa-push:<scopePathname>`), actionable `notificationclick` intents (`Open`, `Snooze`, `Dismiss`), and offline `POST /share-target` staging.

#### Web App Manifest Generator (`plugins/web-app-manifest/main.js`)

- Dynamically renders a W3C Web App Manifest from wiki tiddlers (`name`, `theme-color`, `background-color`, and `$:/tags/ManifestIcon`).
- Injects a Blob URL manifest link tag into the document `<head>`, enabling PWA home-screen installation on desktop and mobile.

---

### 3.2 Server Components

#### `TiddlyPWASyncApp` (`server/app.ts`, `server/routes/*`) & `SseBroker` (`server/sse.ts`)

The unified HTTP request handler dispatches to focused route modules under `server/routes/` (`sync.ts`, `devices.ts`, `admin.ts`, `push.ts`, `watchers.ts`, `app_files.ts`, `context.ts`):

- Handles Sync v2 and management JSON-RPC operations at `/tid.dly` (`sync_push`, `sync_pull`, `get_tiddlers`, `verify_auth`, `get_key_envelope`, `update_key_envelope`, `device_register`, `device_list`, `device_rename`, `device_revoke`, `create_pairing_ticket`, `share_*`, `list`, `create`, `delete`, `reauth`, `admin_pairing_ticket`, `push_info`, `push_subscribe`, `push_unsubscribe`, `push_test`, `sync_schedules`, `sync_watchers`, `list_watchers`, `run_watcher`) and liveness checks at `GET /healthz`.
- Isolates admin password Argon2 verification inside a zero-permission Deno Worker (`server/argon_worker.ts`) with a 5-second timeout and concurrency cap (`ADMIN_VERIFY_MAX_INFLIGHT = 4`), paired with per-IP and global admin auth failure rate limiting (honoring proxy headers only when `TRUST_PROXY=true`).
- Gates `device_register` on existing wikis behind one-time pairing tickets (`create_pairing_ticket`) or existing valid device credentials, preventing unauthorized device enrollment from leaked tokens alone.
- Streams header-authenticated, zero-knowledge Server-Sent Events (SSE) at `GET <basePath>/api/events` via `SseBroker` (`server/sse.ts`) with 25-second keepalive pings, per-wiki/global connection caps (`MAX_SSE_PER_WIKI`, `MAX_SSE_TOTAL`), and clean teardown on `shutdown()`.
- Serves pre-compressed default wiki bundles at `/:halftoken/:filename` using native `node:zlib` Brotli compression/decompression with pass-through when the client advertises `Accept-Encoding: br`.

#### `SQLiteDatastore` (`server/sqlite.ts`)

- Built on Deno's native `node:sqlite` (`DatabaseSync` and `StatementSync`), requiring no external SQLite driver.
- Configures file-backed databases with `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 67108864;` and all databases with `PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;` (`user_version = 10`).
- Wraps multi-row write operations in `BEGIN IMMEDIATE` transactions (with nested `SAVEPOINT` support) to prevent lock-upgrade deadlocks under concurrent writers.
- Enforces multi-tenant data isolation by composite primary keys `(token, thash)` on `tiddlers` and monotonic per-wiki `server_seq` (`idx_tiddlers_token_seq`) for deterministic Sync v2 OCC (`WHERE server_seq <= :baseSeq`) and resumable pagination.

#### Scheduler, Watchers & CLI Runners (`server/scheduler.ts`, `server/watcher_runner.ts`, `server/cli_ops.ts`, `server/run.ts`, `server/hash-admin-password.ts`)

- `scheduler.ts`: Runs a non-overlapping background loop (default every 30s, configurable via `SCHEDULER_INTERVAL_MS`) that dispatches due `scheduled_notifications`, evaluates cron-matched `watcher_modules`, and executes daily maintenance (stripping expired 30-day trash payloads, pruning tombstones older than 90 days, pruning expired shares and old/excess pending patches, and running `PRAGMA wal_checkpoint(PASSIVE)`).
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
        PerformSync --> Idle: Update singleton syncserver cursor (lastSeq)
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
   - `TabCoordinator` (`src/client/sync/tab-coord.ts`) uses `BroadcastChannel("tiddlypwa:<wikiId>")` to keep multiple open browser tabs synchronized locally in real time without ever broadcasting key material.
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
