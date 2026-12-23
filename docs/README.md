# TiddlyPWA Documentation Hub

Welcome to the technical architecture and design documentation for **TiddlyPWA**.

TiddlyPWA transforms [TiddlyWiki](https://tiddlywiki.com) into an offline-first, client-side encrypted Progressive Web App (PWA) with zero-knowledge synchronization backed by a lightweight Deno server and embedded SQLite datastore.

---

## Documentation Index

| Document                                                                   | Focus Areas                                                                                                                                          | Primary Audiences                        |
| :------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------- |
| [**System Overview**](architecture/overview.md)                            | High-level topology, component model, runtime lifecycle, scope-isolated Service Worker, lazy binary hydration, storage telemetry, scale benchmarks   | All Developers, Architects, LLMs         |
| [**Cryptography & Security**](architecture/cryptography.md)                | Zero-knowledge threat model, v1/v2 DEK/KEK key wrapping, passphrase rotation, Recovery Key kit, Argon2id, HKDF, 8x AES-GCM, WebAuthn PRF             | Security Auditors, Core Devs, LLMs       |
| [**Sync Protocol & Realtime**](architecture/sync-protocol.md)              | JSON-RPC wire protocol, keyset-paginated streaming, zero-knowledge SSE (`/api/events`), clock checks, OCC, `navigator.locks` + `BroadcastChannel`    | Backend/Frontend Devs, Integrators, LLMs |
| [**Conflict Resolution**](architecture/conflict-resolution.md)             | 3-way field-level auto-merge (`merge_engine.js`), ancestor tracking, hard escalation rules, visual diff resolver, tombstone safety, IDB decoupling   | Core Devs, UI Engineers, LLMs            |
| [**Web Push Notifications**](architecture/push-notifications.md)           | 3-tier notifications (`pwa-watcher`, `$:/tags/NotificationRule`, `tm-pwa-schedule-notification`), actionable buttons, visual builder, `test:watcher` | Wiki Authors, Plugin Devs, LLMs          |
| [**Data Models & Schemas**](architecture/data-models.md)                   | `node:sqlite` WAL schemas (v1-v6), IndexedDB stores, lazy binary hydration + `BlobLruCache`, runtime `$:/status` and `$:/config` registers           | Database Devs, Maintainers, LLMs         |
| [**Development & Operations**](architecture/development-and-operations.md) | Deno 2 tooling, strict lint/check gates, Playwright E2E, SQLite ops CLI (`backup`/`verify`/`gc`/`restore`), `decrypt-backup`, Docker, v0.5.0 upgrade | DevOps, SREs, Contributors, LLMs         |

---

## Navigation Guide for Humans

- **New Contributors**: Begin with the [System Overview](architecture/overview.md) to build a mental model of the client-server boundary, followed by [Development & Operations](architecture/development-and-operations.md) to set up your local Deno environment and run unit and E2E tests.
- **Security & Cryptography Auditors**: Review [Cryptography & Security](architecture/cryptography.md) for the mathematical parameters (Argon2id, v2 DEK/KEK envelope with AAD binding, Crockford Base32 Recovery Key, HKDF, AES-GCM-256, Ed25519, WebAuthn PRF), nonce collision bounds, pairing URL scrubbing, and zero-knowledge guarantees.
- **Backend & Protocol Engineers**: Explore [Sync Protocol & Realtime](architecture/sync-protocol.md) and [Data Models & Schemas](architecture/data-models.md) to understand multi-tenant isolation, `node:sqlite` WAL mode and migration versioning (v1-v6), keyset streaming, and zero-knowledge SSE broadcasts (`GET /api/events`).
- **Frontend & PWA Specialists**: Read [Conflict Resolution](architecture/conflict-resolution.md) and [System Overview](architecture/overview.md) to examine the scope-isolated Service Worker cache layer, Web App Manifest generation, 3-way field-level auto-merge, visual diff conflict resolver, and lazy binary hydration.

---

## Machine-Readable Reference for LLMs

If you are an LLM agent reviewing or modifying this codebase, use the following operational invariants and semantic file maps.

### Core Architectural Invariants

1. **Zero-Knowledge Backend**:
   - The server **never** receives, generates, stores, or verifies plaintext tiddler titles, body text, tags, or fields.
   - Title indexing uses keyed HMAC-SHA-256 (`thash = HMAC(title, mackey)`).
   - The server only inspects unencrypted metadata: `mtime` (millisecond epoch integer in SQLite, ISO 8601 on the wire) and `deleted` (boolean).
2. **Deterministic Multi-Tenant Scoping**:
   - Every wiki is identified by a 32-byte URL-safe base64 `token`.
   - SQLite tables `tiddlers`, `push_subscriptions`, `watcher_modules`, `pending_watcher_patches`, `scheduled_notifications`, `wiki_devices`, and `shared_tiddlers` enforce composite primary keys scoped by `token` with `FOREIGN KEY (token) REFERENCES wikis(token) ON DELETE CASCADE`.
   - The server must never allow cross-tenant data leakage, even when two independent wikis store tiddlers with identical titles.
3. **Cryptographic Wear-out Mitigation**:
   - Client derives 8 distinct AES-GCM-256 keys via HKDF (plus `mackey`, `pushKey`, and a deterministic Ed25519 watcher signing key).
   - The active key for a tiddler is determined by `enckeys[DataView(thash).getUint8(0) % 8]`.
   - Plaintexts are padded to 256-byte boundaries (`encodeData`) to prevent ciphertext length leakage.
4. **Non-Destructive Conflict Preservation & 3-Way Auto-Merge**:
   - Server enforces Optimistic Concurrency Control (OCC) via monotonic `baseSeq` (with `baseMtime` fallback during first v2 migration). When a remote change collides with a local dirty change, content equality is verified first to suppress false conflicts.
   - When an encrypted common-ancestor snapshot (`baseEnc`) is available, `merge_engine.js` deterministically auto-merges disjoint fields, set-merges `tags`, and merges non-overlapping `text` hunks. Colliding fields, overlapping text, binary conflicts, and delete-vs-edit races are **always preserved** as a new tiddler tagged `$:/tags/TiddlyPWA/Conflict` with `tiddlypwa-conflict-of` referencing the original title.
5. **Decoupled IndexedDB Transactions**:
   - WebCrypto operations (`crypto.subtle.decrypt` / `encrypt`) are asynchronous and must never be awaited within an open IndexedDB transaction callback (which causes premature transaction auto-commit).
   - Decrypt payloads into memory _first_, then perform synchronous batch writes in a single IndexedDB transaction.

### Semantic Codebase Map

| File Path                                   | Component           | Responsibility                                                                                                                          |
| :------------------------------------------ | :------------------ | :-------------------------------------------------------------------------------------------------------------------------------------- |
| `src/client/entries/main.ts`                | Client / Core       | Thin `PWAStorage` (`syncadaptor`) entrypoint composing typed storage, sync, crypto, conflict, plugin, and PWA modules                   |
| `plugins/tiddlypwa/boot-gate.js`            | Client / Startup    | Startup gate deferring core story/render until `PWAStorage` finishes initial decrypt or presents interactive unlock UI (15s safety cap) |
| `plugins/tiddlypwa/bootstrap.js`            | Client / UI         | First-boot splash and login modal, master password/biometric/recovery-key prompt, token/salt ingestion, and progress feedback           |
| `src/client/shared/crypto_envelope.ts`      | Client / Crypto     | v2 DEK/KEK key-wrapping envelope, AAD binding, passphrase rotation, and Crockford Base32 Recovery Key encoding/derivation               |
| `src/client/shared/encoding.ts`             | Client / Crypto     | Binary/text serialization, Gzip compression via `CompressionStream`, 128 MiB decompression guard, and 256-byte block padding            |
| `plugins/tiddlypwa/argon2ian.js`            | Client / Crypto     | WebAssembly worker bridge for Argon2id key stretching (`m=131072, t=2`)                                                                 |
| `plugins/tiddlypwa/merge_engine.js`         | Client / Sync       | Pure deterministic 3-way field-level tiddler auto-merge engine (`mergeTiddler`, `computeLineDiff`, `parseTitleList`)                    |
| `plugins/tiddlypwa/diff_widget.js`          | Client / UI         | `<$tiddlypwa-conflict-resolver>` inline visual unified/side-by-side diff, field-picker, and delete/binary conflict resolver widget      |
| `src/client/sync/tab-coord.ts`              | Client / Realtime   | `TabCoordinator` (`navigator.locks` leader election + sync mutex, sanitized `BroadcastChannel`) and `SseClient` (`/api/events`)         |
| `src/client/shared/blob_cache.ts`           | Client / Perf       | Byte-budgeted `BlobLruCache` (32 MiB default), `isLazyBlobCandidate` (64 KiB threshold), and `processInChunks` async batching           |
| `plugins/tiddlypwa/storage_stats_widget.js` | Client / UI         | `<$tiddlypwa-storage-stats>` live quota progress, >80% warning, Top 10 Largest Tiddlers, and LRU cache telemetry/purge controls         |
| `src/client/shared/push_actions.ts`         | Client / Push       | Shared notification option builder and `open` / `snooze` / `dismiss` click intent resolver for `sw.ts` and wiki runtime                 |
| `plugins/tiddlypwa/push_rule_widget.js`     | Client / UI         | `<$tiddlypwa-push-rules>` visual `$:/tags/NotificationRule` builder, live next-5 dry-run preview, and push diagnostics panel            |
| `src/client/entries/sw.ts`                  | Client / PWA        | Scope-isolated (`tiddlypwa:v2:<scope>`) SWR service worker, RFC 8291 Web Push decrypt, and actionable Open/Snooze/Dismiss click handler |
| `plugins/tiddlypwa/saver.js`                | Client / TiddlyWiki | High-priority TiddlyWiki saver (`PWASaver`) gated on `globalThis.isSecureContext` (with loopback fallback)                              |
| `plugins/tiddlypwa/kill-put-saver.js`       | Client / TiddlyWiki | Neutralizes built-in `$:/core/modules/savers/put.js` network probing                                                                    |
| `plugins/tiddlypwa/filters.js`              | Client / TiddlyWiki | Filter operator `[is[tiddlypwa]]` distinguishing stored vs file-baked tiddlers                                                          |
| `plugins/web-app-manifest/main.js`          | Client / PWA        | Dynamic Web App Manifest generation, icon parsing, and Blob URL injection                                                               |
| `server/app.ts`                             | Server / HTTP       | Main `TiddlyPWASyncApp` handler, route dispatching, JSON-RPC, native `node:zlib` Brotli, rate limiting, `/healthz`, and `/api/events`   |
| `server/sse.ts`                             | Server / Realtime   | `SseBroker` managing zero-knowledge per-wiki SSE subscribers, monotonic revisions, 25s keepalives, and per-wiki/global caps             |
| `server/argon_worker.ts`                    | Server / Auth       | Zero-permission Deno Worker isolating CPU/memory-intensive Argon2 admin password verification from the main HTTP event loop             |
| `server/sqlite.ts`                          | Server / DB         | `SQLiteDatastore` over `node:sqlite` (`DatabaseSync`), WAL mode, `BEGIN IMMEDIATE`, v1-v10 migrations, `server_seq` pagination, OCC     |
| `server/cli_ops.ts`                         | Server / Ops        | Built-in SQLite operational CLI subcommands: `backup`, `verify`, `gc`, and `restore`                                                    |
| `server/webpush.ts`                         | Server / Push       | Zero-dependency RFC 8292 VAPID JWT signing, RFC 8291 `aes128gcm` encryption + 4 KiB guard, SSRF validation, batched fan-out (`BATCH=8`) |
| `server/watcher_runner.ts`                  | Server / Watchers   | Ed25519 signature verification, SSRF-guarded `host.fetch`, built-in HTML/JSON-LD/XML parsers, and zero-permission Deno Worker pool      |
| `server/scheduler.ts`                       | Server / Scheduler  | Background loop dispatching due `scheduled_notifications`, cron `watcher_modules`, and daily maintenance / 90-day tombstone pruning     |
| `server/run.ts`                             | Server / CLI        | Entrypoint supporting CLI flags, env vars, Unix sockets, `cli_ops` subcommands, scheduler startup, and graceful `SIGTERM`/`SIGINT` exit |
| `server/hash-admin-password.ts`             | Server / Admin      | CLI utility generating Argon2 salt and hash for `ADMIN_PASSWORD_*` credentials                                                          |
| `server/pages.ts`                           | Server / UI         | Self-contained single-file HTML/CSS/JS control panel served at `/`                                                                      |
| `scripts/build_default_app.ts`              | Build / Pipeline    | Compresses `output/app/{app.html,sw.js}` with native `node:zlib` Brotli into `server/default_app/`                                      |
| `scripts/decrypt_backup.ts`                 | Ops / Recovery      | Zero-network offline emergency decryptor (`deno task decrypt-backup`) exporting v1/v2 SQLite backups to `.tid` or TiddlyWiki JSON       |
| `scripts/bench_scale.ts`                    | Perf / Benchmark    | Deterministic synthetic scale seeder and benchmark harness (`deno task bench:scale`) for sync throughput, crypto latency, and cold boot |
| `scripts/test_watcher.ts`                   | Dev / Watchers      | Local zero-permission sandbox CLI (`deno task test:watcher`) for offline testing of `module-type: pwa-watcher` modules                  |
| `e2e/`                                      | Test / E2E          | Playwright real-browser E2E and offline chaos suite running against a live `server/run.ts` instance                                     |
| `tiddlywiki.info`                           | Build / Pipeline    | TiddlyWiki CLI configuration defining build targets (`index.html`, `app/app.html`, `app/sw.js`, `bootstrap.json`, plugin JSON exports)  |
| `Dockerfile`                                | Deploy / Docker     | Two-stage Deno 2 container image with `tini`, non-root `deno` user, `/healthz` healthcheck, and `/data` volume                          |
| `docker-entrypoint.sh`                      | Deploy / Docker     | Container entrypoint multiplexing between scoped-permission server execution, `hash`, SQLite ops CLI, and arbitrary Deno subcommands    |

### Error Codes Catalog

| Code               | HTTP Status                 | Description                                                                               | Client Action                                        |
| :----------------- | :-------------------------- | :---------------------------------------------------------------------------------------- | :--------------------------------------------------- |
| `EAUTH`            | `401 Unauthorized`          | Invalid admin token, incorrect sync token, mismatched `authcode`, or bad signature        | Prompt user for credentials; prevent sync            |
| `EPROTO`           | `400 Bad Request`           | Malformed JSON-RPC payload, missing/invalid fields, query-param SSE creds, or bad `op`    | Log error; abort operation                           |
| `EDEVICEREVOKED`   | `403 Forbidden`             | Device credential missing, invalid, or revoked on the server                              | Lock/reset local device and re-pair                  |
| `EPAIRINGREQUIRED` | `403 Forbidden`             | `device_register` attempted on an existing wiki without a valid single-use pairing ticket | Request a fresh pairing ticket from an active device |
| `EFORBIDDEN`       | `403 Forbidden`             | Operation forbidden by server policy                                                      | Inform user operation is not permitted               |
| `EEXIST`           | `404 Not Found`             | Requested wiki token, watcher ID, or app file does not exist                              | Verify server URL and token                          |
| `ECONFLICT`        | `409 Conflict`              | Stale `expectedVersion` during `op: "update_key_envelope"` concurrent rotation            | Refresh `keyEnvelope` from response and retry        |
| `ETOOLARGE`        | `413 Payload Too Large`     | Request body exceeds `MAX_BODY_BYTES` (default 64 MiB) or decoded sync > 50 MiB           | Split changes into smaller batches                   |
| `ERATELIMIT`       | `429 Too Many Requests`     | Admin auth per-IP/global failure cap, Argon2 worker limit, or SSE connection cap hit      | Respect `Retry-After` header and back off            |
| `EINTERNAL`        | `500 Internal Server Error` | Unexpected unhandled server error                                                         | Log error; retry with backoff                        |
| `EBUSY`            | `503 Service Unavailable`   | Transient SQLite lock contention (`SQLITE_BUSY` / `SQLITE_LOCKED`)                        | Respect `Retry-After: 1` and retry automatically     |
