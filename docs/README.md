# TiddlyPWA Documentation Hub

Welcome to the technical architecture and design documentation for **TiddlyPWA**.

TiddlyPWA transforms [TiddlyWiki](https://tiddlywiki.com) into an offline-first, client-side encrypted Progressive Web App (PWA) with zero-knowledge synchronization backed by a lightweight Deno server and embedded SQLite datastore.

---

## Documentation Index

| Document                                                                   | Focus Areas                                                                                                                               | Primary Audiences                        |
| :------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------- |
| [**System Overview**](architecture/overview.md)                            | High-level topology, component model, runtime lifecycle, scope-isolated Service Worker, and offline PWA behavior                          | All Developers, Architects, LLMs         |
| [**Cryptography & Security**](architecture/cryptography.md)                | Zero-knowledge threat model, Argon2id WASM + worker isolation, HKDF key derivation, 8x AES-GCM wear-out mitigation, WebAuthn PRF, padding | Security Auditors, Core Devs, LLMs       |
| [**Sync Protocol & Realtime**](architecture/sync-protocol.md)              | JSON-RPC wire protocol, keyset-paginated streaming, Server-Sent Events, clock checks, OCC, multi-tab election                             | Backend/Frontend Devs, Integrators, LLMs |
| [**Conflict Resolution**](architecture/conflict-resolution.md)             | 4-way conflict matrix, content deduplication, non-destructive resolution, tombstone replay safety, IDB async decoupling                   | Core Devs, UI Engineers, LLMs            |
| [**Web Push Notifications**](architecture/push-notifications.md)           | 3-tier notification authoring (`pwa-watcher`, `$:/tags/NotificationRule`, `tm-pwa-schedule-notification`), SSRF & fan-out safeguards      | Wiki Authors, Plugin Devs, LLMs          |
| [**Data Models & Schemas**](architecture/data-models.md)                   | `node:sqlite` WAL schemas (v1-v5), IndexedDB stores, runtime `$:/status` registers, entity relationships                                  | Database Devs, Maintainers, LLMs         |
| [**Development & Operations**](architecture/development-and-operations.md) | Deno 2 tooling, lint/check tasks, Playwright E2E suite, standalone HTML build, Docker multi-arch containers, reverse proxies              | DevOps, SREs, Contributors, LLMs         |

---

## Navigation Guide for Humans

- **New Contributors**: Begin with the [System Overview](architecture/overview.md) to build a mental model of the client-server boundary, followed by [Development & Operations](architecture/development-and-operations.md) to set up your local Deno environment and run unit and E2E tests.
- **Security & Cryptography Auditors**: Review [Cryptography & Security](architecture/cryptography.md) for the mathematical parameters (Argon2id, HKDF, AES-GCM-256, Ed25519, WebAuthn PRF), nonce collision bounds, pairing URL scrubbing, and zero-knowledge guarantees.
- **Backend & Protocol Engineers**: Explore [Sync Protocol & Realtime](architecture/sync-protocol.md) and [Data Models & Schemas](architecture/data-models.md) to understand multi-tenant isolation, `node:sqlite` WAL mode and migration versioning (v1-v5), keyset streaming, and real-time SSE broadcasts.
- **Frontend & PWA Specialists**: Read [Conflict Resolution](architecture/conflict-resolution.md) and [System Overview](architecture/overview.md) to examine the scope-isolated Service Worker cache layer, Web App Manifest generation, and non-destructive conflict handling.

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
   - SQLite tables `tiddlers`, `wikifiles`, `push_subscriptions`, `watcher_modules`, `pending_watcher_patches`, and `scheduled_notifications` enforce composite primary keys scoped by `token` with `FOREIGN KEY (token) REFERENCES wikis(token) ON DELETE CASCADE`.
   - The server must never allow cross-tenant data leakage, even when two independent wikis store tiddlers with identical titles.
3. **Cryptographic Wear-out Mitigation**:
   - Client derives 8 distinct AES-GCM-256 keys via HKDF (plus `mackey`, `pushKey`, and a deterministic Ed25519 watcher signing key).
   - The active key for a tiddler is determined by `enckeys[DataView(thash).getUint8(0) % 8]`.
   - Plaintexts are padded to 256-byte boundaries (`encodeData`) to prevent ciphertext length leakage.
4. **Non-Destructive Conflict Preservation**:
   - Server enforces Optimistic Concurrency Control (OCC) via `baseMtime`. When a remote change collides with a local dirty change, content equality is verified first to suppress false conflicts.
   - If divergent, canonical precedence is resolved without data loss, and the superseded version is **always preserved** as a new tiddler tagged `$:/tags/TiddlyPWA/Conflict` with `tiddlypwa-conflict-of` referencing the original title.
5. **Decoupled IndexedDB Transactions**:
   - WebCrypto operations (`crypto.subtle.decrypt` / `encrypt`) are asynchronous and must never be awaited within an open IndexedDB transaction callback (which causes premature transaction auto-commit).
   - Decrypt payloads into memory _first_, then perform synchronous batch writes in a single IndexedDB transaction.

### Semantic Codebase Map

| File Path                             | Component           | Responsibility                                                                                                                          |
| :------------------------------------ | :------------------ | :-------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins/tiddlypwa/main.js`           | Client / Core       | Implements `PWAStorage` (`syncadaptor`), IndexedDB lifecycle, crypto/biometric unlock, pairing hash scrubbing, sync, and conflicts      |
| `plugins/tiddlypwa/boot-gate.js`      | Client / Startup    | Startup gate deferring core story/render until `PWAStorage` finishes initial decrypt or presents interactive unlock UI (15s safety cap) |
| `plugins/tiddlypwa/bootstrap.js`      | Client / UI         | First-boot splash and login modal, master password/biometric prompt, token/salt ingestion, and progress feedback                        |
| `plugins/tiddlypwa/encoding.js`       | Client / Crypto     | Binary/text serialization, Gzip compression via `CompressionStream`, 128 MiB decompression guard, and 256-byte block padding            |
| `plugins/tiddlypwa/argon2ian.js`      | Client / Crypto     | WebAssembly worker bridge for Argon2id key stretching (`m=131072, t=2`)                                                                 |
| `plugins/tiddlypwa/sw.js`             | Client / PWA        | Scope-isolated (`tiddlypwa:v2:<scope>`) Stale-While-Revalidate service worker and RFC 8291 Web Push decrypt/click handler               |
| `plugins/tiddlypwa/saver.js`          | Client / TiddlyWiki | High-priority TiddlyWiki saver (`PWASaver`) gated on `globalThis.isSecureContext` (with loopback fallback)                              |
| `plugins/tiddlypwa/kill-put-saver.js` | Client / TiddlyWiki | Neutralizes built-in `$:/core/modules/savers/put.js` network probing                                                                    |
| `plugins/tiddlypwa/filters.js`        | Client / TiddlyWiki | Filter operator `[is[tiddlypwa]]` distinguishing stored vs file-baked tiddlers                                                          |
| `plugins/web-app-manifest/main.js`    | Client / PWA        | Dynamic Web App Manifest generation, icon parsing, and Blob URL injection                                                               |
| `server/app.ts`                       | Server / HTTP       | Main `TiddlyPWASyncApp` handler, route dispatching, JSON-RPC, native `node:zlib` Brotli, rate limiting, `/healthz`, and SSE streams     |
| `server/argon_worker.ts`              | Server / Auth       | Zero-permission Deno Worker isolating CPU/memory-intensive Argon2 admin password verification from the main HTTP event loop             |
| `server/sqlite.ts`                    | Server / DB         | `SQLiteDatastore` over `node:sqlite` (`DatabaseSync`), WAL mode, `BEGIN IMMEDIATE`, v1-v5 migrations, keyset pagination, OCC upserts    |
| `server/webpush.ts`                   | Server / Push       | Zero-dependency RFC 8292 VAPID JWT signing, RFC 8291 `aes128gcm` encryption, SSRF endpoint validation, and batched fan-out (`BATCH=8`)  |
| `server/watcher_runner.ts`            | Server / Watchers   | Ed25519 signature verification, SSRF-guarded `host.fetch`, built-in HTML/JSON-LD/XML parsers, and zero-permission Deno Worker pool      |
| `server/scheduler.ts`                 | Server / Scheduler  | Background loop dispatching due `scheduled_notifications`, cron `watcher_modules`, and daily maintenance / 90-day tombstone pruning     |
| `server/run.ts`                       | Server / CLI        | Entrypoint supporting CLI flags, env vars, Unix sockets, scheduler startup, and graceful `SIGTERM`/`SIGINT` shutdown + WAL checkpoint   |
| `server/hash-admin-password.ts`       | Server / Admin      | CLI utility generating Argon2 salt and hash for `ADMIN_PASSWORD_*` credentials                                                          |
| `server/pages.ts`                     | Server / UI         | Self-contained single-file HTML/CSS/JS control panel served at `/`                                                                      |
| `scripts/build_default_app.ts`        | Build / Pipeline    | Compresses `output/app/{app.html,sw.js}` with native `node:zlib` Brotli into `server/default_app/`                                      |
| `e2e/`                                | Test / E2E          | Playwright real-browser E2E and offline chaos suite running against a live `server/run.ts` instance                                     |
| `tiddlywiki.info`                     | Build / Pipeline    | TiddlyWiki CLI configuration defining build targets (`index.html`, `app/app.html`, `app/sw.js`, `bootstrap.json`, plugin JSON exports)  |
| `Dockerfile`                          | Deploy / Docker     | Two-stage Deno 2 container image with `tini`, non-root `deno` user, `/healthz` healthcheck, and `/data` volume                          |
| `docker-entrypoint.sh`                | Deploy / Docker     | Container entrypoint multiplexing between scoped-permission server execution, password hashing, and arbitrary Deno subcommands          |

### Error Codes Catalog

| Code         | HTTP Status                 | Description                                                                          | Client Action                                    |
| :----------- | :-------------------------- | :----------------------------------------------------------------------------------- | :----------------------------------------------- |
| `EAUTH`      | `401 Unauthorized`          | Invalid admin token, incorrect sync token, mismatched `authcode`, or bad signature   | Prompt user for credentials; prevent sync        |
| `EPROTO`     | `400 Bad Request`           | Malformed JSON-RPC payload, missing/invalid fields, or unrecognized `op`             | Log error; abort operation                       |
| `ETIMESYNC`  | `400 Bad Request`           | Client `now` differs from server clock by more than 60,000 ms (60 seconds)           | Alert user to calibrate system clock             |
| `EFORBIDDEN` | `403 Forbidden`             | Custom app upload (`op: "uploadapp"`) attempted when `ALLOW_CUSTOM_APP_UPLOAD!=true` | Inform user custom app uploads are disabled      |
| `EEXIST`     | `404 Not Found`             | Requested wiki token, watcher ID, or app file does not exist                         | Verify server URL and token                      |
| `ETOOLARGE`  | `413 Payload Too Large`     | Request body exceeds `MAX_BODY_BYTES` (default 64 MiB) or decoded sync > 50 MiB      | Split changes into smaller batches               |
| `ERATELIMIT` | `429 Too Many Requests`     | Admin auth per-IP/global failure cap or in-flight Argon2 verification limit hit      | Respect `Retry-After` header and back off        |
| `EINTERNAL`  | `500 Internal Server Error` | Unexpected unhandled server error                                                    | Log error; retry with backoff                    |
| `EBUSY`      | `503 Service Unavailable`   | Transient SQLite lock contention (`SQLITE_BUSY` / `SQLITE_LOCKED`)                   | Respect `Retry-After: 1` and retry automatically |
