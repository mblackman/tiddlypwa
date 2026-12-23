# Development, Build & Operations Guide

This guide covers setting up a local development environment, linting and type-checking, running the unit and Playwright E2E test suites, compiling the standalone TiddlyWiki client bundles, containerizing the sync server, and running a production-hardened deployment.

---

## 1. Local Development Environment

### Prerequisites

- **Deno 2.x**: Runtime for the sync server, unit/integration tests, formatting, linting, type-checking, and TiddlyWiki builds (`npm:tiddlywiki@5.4.1`).
- **Node.js 22+ & npm**: Required for running the Playwright real-browser E2E test suite (`e2e/`).

### 1.1 Formatting, Linting & Type-Checking

Code formatting, linting, and task definitions live in [`deno.json`](../../deno.json):

```shell
# Format plugins, server, scripts, and tiddlers (excluding CSS)
deno task fmt

# Verify formatting in CI
deno fmt --check --ignore='**/*.css' plugins server scripts tiddlers

# Run Deno linter (with no-explicit-any enforced across server/, scripts/, and plugins/)
deno task lint

# Type-check server/, scripts/, and plugin test TypeScript modules
deno task check
```

### 1.2 Unit & Integration Test Suite

Run all Deno unit and integration tests across `server/`, `plugins/`, and `scripts/` (testing delta sync, 3-way auto-merge, OCC conflict simulation, `node:sqlite` WAL/migrations, SQLite ops CLI, offline decryptor, SSE broker, Web Push RFC 8291/8292, sandboxed watchers, scheduler, biometric crypto, v2 key wrapping, blob cache, encoding, and Service Worker behavior):

```shell
deno task test
```

(`deno test -A server/ plugins/ scripts/`)

Additional developer CLI tasks defined in [`deno.json`](../../deno.json):

- **`deno task bench:scale`**: Run deterministic scale benchmarks (`ci-fast`, `text-heavy`, `media-heavy`, optional `--browser`; see [System Overview](overview.md#6-scale-benchmarking--performance-verification-scriptsbench_scalets)).
- **`deno task test:watcher`**: Test `module-type: pwa-watcher` scripts offline inside the production zero-permission Deno Worker sandbox (see [Web Push Notifications](push-notifications.md#36-testing--debugging-watchers)).
- **`deno task decrypt-backup`**: Zero-network offline SQLite backup decryptor (see [Section 6.2](#62-offline-emergency-decryptor-deno-task-decrypt-backup)).

### 1.3 Playwright E2E Test Suite (`e2e/`)

The `e2e/` suite runs real Chromium against a live local Deno server (`server/run.ts`) with a real Service Worker, real IndexedDB, and real WebCrypto AES-GCM encryption (see [`e2e/README.md`](../../e2e/README.md) for full details).

One-time setup:

```shell
npm --prefix e2e ci
npm --prefix e2e exec -- playwright install chromium
# On Linux (Ubuntu/Debian), also install OS browser dependencies:
npm --prefix e2e exec -- playwright install-deps chromium
```

Running E2E tests:

```shell
# Run the full Playwright E2E and offline chaos suite
deno task test:e2e

# Run only the fast @smoke-tagged critical-path tests
deno task test:e2e:smoke
```

`e2e/harness/global-setup.ts` automatically verifies that `server/default_app/` is up to date relative to `src/`, `plugins/`, `tiddlers/`, and `scripts/`, running `deno task build:all` if missing or stale (override with `E2E_SKIP_BUILD=1` or `E2E_FORCE_BUILD=1`).

---

## 2. Compiling the Standalone Client HTML & Default App

TiddlyPWA builds standalone HTML bundles via TiddlyWiki CLI as configured in [`tiddlywiki.info`](../../tiddlywiki.info):

```json
{
	"description": "TiddlyPWA",
	"plugins": [],
	"themes": ["tiddlywiki/vanilla", "tiddlywiki/snowwhite"],
	"build": {
		"index": [
			"--render",
			"$:/core/save/all",
			"index.html",
			"text/plain",
			"",
			"--render",
			"$:/bootstrap.json",
			"bootstrap.json",
			"text/plain",
			"",
			"bootState",
			"docs",
			"--render",
			"$:/core/save/all",
			"app/app.html",
			"text/plain",
			"",
			"publishFilter",
			"-[tag:[TiddlyPWA Docs]] -[[$:/SiteTitle]] -[[$:/SiteSubtitle]] -[[$:/StoryList]] -[[$:/DefaultTiddlers]] -[[$:/theme]] -[[$:/palette]] -[[$:/favicon.ico]]",
			"--render",
			"$:/plugins/mblackman/tiddlypwa/sw.js",
			"app/sw.js",
			"text/plain",
			"--render",
			"$:/bootstrap.json",
			"app/bootstrap.json",
			"text/plain",
			"",
			"bootState",
			"localonly",
			"--render",
			"$:/plugins/mblackman/tiddlypwa",
			"tiddlypwa.json",
			"text/plain",
			"$:/core/templates/exporters/JsonFile",
			"exportFilter",
			"[[$:/plugins/mblackman/tiddlypwa]]",
			"--render",
			"$:/plugins/mblackman/web-app-manifest",
			"web-app-manifest.json",
			"text/plain",
			"$:/core/templates/exporters/JsonFile",
			"exportFilter",
			"[[$:/plugins/mblackman/web-app-manifest]]"
		]
	}
}
```

### Build Commands & Outputs

```shell
# 1. Compile strict TypeScript client modules (src/client/ -> output/plugins/tiddlypwa/) via esbuild
deno task build:client

# 2. Build standalone HTML, SW, bootstrap.json, and plugin JSON exports into output/
deno task build

# 3. Brotli-compress output/app/{app.html,sw.js} using native node:zlib into server/default_app/
deno task build:default-app

# Or run all build stages in sequence:
deno task build:all

# Typecheck & test verification gates:
deno task check && deno task check:client && deno task check:e2e
deno task test
deno task test:e2e:smoke   # Cross-browser Chromium + Firefox @smoke E2E suite
```

Key outputs:

1. **`output/index.html` & `output/bootstrap.json`**: Documentation/installer site (`{ "state": "docs" }`).
2. **`output/app/app.html`, `output/app/sw.js`, `output/app/bootstrap.json`**: Clean standalone wiki application (`{ "state": "localonly" }`).
3. **`output/tiddlypwa.json` & `output/web-app-manifest.json`**: Exported plugin bundles.
4. **`server/default_app/{app.html,sw.js}.{br,meta.json}`**: Pre-compressed Brotli (quality 8 via `node:zlib` in [`scripts/build_default_app.ts`](../../scripts/build_default_app.ts)) default app assets served automatically for wikis without custom overrides.

---

## 3. Containerization Architecture

The production Docker container is defined in [`Dockerfile`](../../Dockerfile) and automated via [`docker-entrypoint.sh`](../../docker-entrypoint.sh).

### 3.1 Two-Stage Dockerfile Design

- **Stage 1 (`builder`, `denoland/deno:2.9.7`)**: Runs `deno task build:all` to compile `server/default_app/`.
- **Stage 2 (Production, `denoland/deno:2.9.7`)**:
  - Copies `deno.json`, `deno.lock`, `server/`, and built `server/default_app/`.
  - Pre-caches `server/run.ts`, `server/argon_worker.ts`, and `server/hash-admin-password.ts` with `deno cache --frozen`.
  - Runs as the non-root `deno` user with `/data` mounted as the writable SQLite volume.
  - Uses `tini` as `PID 1` for proper `SIGTERM`/`SIGINT` forwarding and zombie reaping.
  - Declares a built-in `HEALTHCHECK` probing `GET /healthz` (respecting `PORT` and `BASE_PATH`).

### 3.2 Entrypoint Dispatch (`docker-entrypoint.sh`)

The container entrypoint multiplexes commands:

- **Default (`server/run.ts` or flags like `--port 8000`)**: Boots the Deno sync server with `--unstable-worker-options --allow-net --allow-env` and scoped `--allow-read`/`--allow-write` permissions limited to `/app`, `/data`, `/deno-dir`, `DB_PATH`'s parent directory, and `SOCKET`'s parent directory (when configured).
- **Hash Utility (`docker run ... hash`)**: Executes `server/hash-admin-password.ts` to interactively generate Base64URL admin password salts and hashes.
- **Database Maintenance CLI (`docker run ... backup | verify | gc | restore`)**: Dispatches to `server/run.ts` with scoped `--allow-read`/`--allow-write`/`--allow-env` permissions (no network access required) to run safe online SQLite backup, integrity verification, garbage collection, and atomic restore operations.
- **Deno CLI Passthrough (`docker run ... test / fmt / lint`)**: Delegates directly to the Deno CLI.

---

## 4. Production Deployment & Operations

### 4.1 Environment Configuration Reference (`server/run.ts`)

| Environment Variable    | CLI Flag Equivalent                | Default Value                                | Description                                                                                                  |
| :---------------------- | :--------------------------------- | :------------------------------------------- | :----------------------------------------------------------------------------------------------------------- |
| `ADMIN_PASSWORD_HASH`   | `--adminpwhash`                    | _(Required)_                                 | Base64URL Argon2 admin password hash (32 or 64 decoded bytes)                                                |
| `ADMIN_PASSWORD_SALT`   | `--adminpwsalt`                    | _(Required)_                                 | Base64URL Argon2 admin salt (>= 16 decoded bytes)                                                            |
| `DB_PATH`               | `--db`                             | `.data/tiddly.db` (`/data/pwa.db` in Docker) | Filesystem path to the `node:sqlite` WAL database                                                            |
| `HOST`                  | `--host`                           | `0.0.0.0`                                    | Network interface to bind to                                                                                 |
| `PORT`                  | `--port`                           | `8000`                                       | TCP port to listen on                                                                                        |
| `SOCKET`                | `--socket`                         | _(None)_                                     | Filesystem path for Unix Domain Socket binding                                                               |
| `BASE_PATH`             | `--basepath`                       | `""` (root)                                  | Path prefix when running behind a reverse proxy subpath                                                      |
| `VAPID_SUBJECT`         | `--vapidsubject`                   | `mailto:noreply@example.com`                 | Contact `mailto:` or `https:` URI embedded in RFC 8292 VAPID JWTs                                            |
| `SCHEDULER_INTERVAL_MS` | `--schedulerinterval`              | `30000`                                      | Interval (ms) for scheduled push dispatch, cron watcher ticks, and daily maintenance checks                  |
| `TRUST_PROXY`           | `--trustproxy` / `--no-trustproxy` | `false`                                      | Set to `true` **only** behind a trusted reverse proxy so host/proto/IP/prefix headers are honored            |
| `TRUST_PROXY_HOPS`      | `--trustproxyhops`                 | `1`                                          | Number of trusted reverse proxy hops from the right (`1` = rightmost; use `2` for CDN -> proxy)              |
| `ADMIN_HOST`            | `--adminhost`                      | _(None)_                                     | Optional dedicated hostname for Admin UI & admin RPCs (returns `404` on other hosts)                         |
| `MAX_BODY_BYTES`        | `--maxbodybytes`                   | `75497472` (72 MiB)                          | Maximum allowed JSON-RPC request body size in bytes                                                          |
| `MAX_SSE_PER_WIKI`      | `--maxsseperwiki`                  | `16`                                         | Maximum concurrent `/api/events` SSE connections per wiki (excess returns `429 ERATELIMIT`)                  |
| `MAX_SSE_TOTAL`         | `--maxssetotal`                    | `512`                                        | Maximum total concurrent `/api/events` SSE connections across the server (`429 ERATELIMIT`)                  |
| `CORS_ORIGIN`           | `--corsorigin`                     | `*`                                          | Comma-separated `Access-Control-Allow-Origin` allowlist (or `*`); registered custom domains are auto-allowed |
| `DEFAULT_APP_DIR`       | `--defaultappdir`                  | `server/default_app`                         | Directory containing pre-compressed Brotli default app assets                                                |
| _(CLI only)_            | `--dotenv`                         | `false`                                      | Load environment variables from a local `.env` file via `@std/dotenv`                                        |

### 4.2 Graceful Shutdown & Maintenance

On `SIGTERM` or `SIGINT`, `server/run.ts` executes an orderly shutdown:

1. Stops the background scheduler loop (`scheduler.stop()`).
2. Closes all active SSE streams and clears heartbeat timers (`app.shutdown()` -> `sseBroker.closeAll()`).
3. Signals `Deno.serve` to stop accepting new connections and drains in-flight requests (up to 5 seconds).
4. Runs `PRAGMA wal_checkpoint(TRUNCATE);` and closes SQLite cleanly (`app.db.checkpointAndClose()`).
5. Removes the Unix socket file if `SOCKET` was configured.

### 4.3 Step-by-Step Production Setup

#### 1. Generate Admin Credentials

```shell
docker run -it --rm ghcr.io/mblackman/tiddlypwa:latest hash
```

Enter a strong password. Note the resulting outputs:

```text
ADMIN_PASSWORD_HASH=...
ADMIN_PASSWORD_SALT=...
```

#### 2. Compose Deployment (`docker-compose.yml`)

```yaml
services:
  tiddlypwa:
    image: ghcr.io/mblackman/tiddlypwa:latest
    container_name: tiddlypwa
    restart: unless-stopped
    ports:
      - '127.0.0.1:8000:8000'
    environment:
      - ADMIN_PASSWORD_HASH=${ADMIN_PASSWORD_HASH}
      - ADMIN_PASSWORD_SALT=${ADMIN_PASSWORD_SALT}
      - DB_PATH=/data/pwa.db
      - TRUST_PROXY=true
      - VAPID_SUBJECT=mailto:you@example.com
    volumes:
      - tiddly_data:/data

volumes:
  tiddly_data:
```

#### 3. Run Container

```shell
docker compose up -d
```

---

## 5. Reverse Proxy Configuration (Nginx, Caddy & Traefik)

> [!IMPORTANT]
> TiddlyPWA **requires HTTPS** in production. Modern Web APIs including [WebCrypto](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API), [Service Workers](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API), [WebAuthn](https://developer.mozilla.org/en-US/docs/Web/API/Web_Authentication_API), and the [Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) require a Secure Context (`https://` or loopback `localhost` / `127.0.0.1` / `[::1]`).
>
> Only set `TRUST_PROXY=true` when TiddlyPWA is unreachable directly from the internet and sits behind a trusted reverse proxy. TiddlyPWA reads the Nth-from-right entry (`TRUST_PROXY_HOPS`, default `1`) of `X-Forwarded-For` / `X-Forwarded-Host` / `X-Forwarded-Proto` (falling back to RFC 7239 `Forwarded`, `X-Real-IP`, and `CF-Connecting-IP`). For chained proxies (for example Cloudflare or Tailscale Funnel in front of Nginx/Caddy), set `TRUST_PROXY_HOPS=2`.
>
> **Custom Notebook Domains & Admin Isolation**: Assign an optional `Custom Domain` (for example `notes.example.com`) to any wiki in the Admin UI (Create Wiki dialog or Wiki Inspector). TiddlyPWA routes requests for that hostname directly to root scope (`/`, `/app.html`, `/bootstrap.json`, `/sw.js`, `/tid.dly`, `/api/events`, `/s/:id`) without `/<halftoken>/` or global `BASE_PATH`, blocks all Admin UI / admin RPCs on notebook domains, and isolates sync/SSE/shares to that notebook. Set `ADMIN_HOST=admin.example.com` to restrict the Admin UI strictly to a single dedicated host (`/healthz` remains reachable on all hosts). You can verify live resolved headers under **Server & Maintenance -> Reverse Proxy Diagnostics** and copy ready-to-paste Caddy/Nginx/Traefik snippets directly from the Wiki Inspector.

TiddlyPWA's real-time SSE endpoint (`GET /api/events`) emits `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, and 25-second `: keepalive` heartbeats. Reverse proxies must avoid buffering or compressing SSE responses and must allow long-lived connections.

### 5.1 Nginx Reverse Proxy

Key requirements for Nginx:

- **SSE Buffering Disabled**: Set `proxy_buffering off;` and `proxy_cache off;` on `/api/events` (and `/tid.dly` for streamed sync responses). Nginx also honors TiddlyPWA's `X-Accel-Buffering: no` response header automatically.
- **Request Body Limit**: Raise `client_max_body_size 72m;` (Nginx defaults to `1m`, which rejects large sync batches and attachments with HTTP `413`).
- **HTTP/1.1 & Long Read Timeout**: Use `proxy_http_version 1.1;`, clear `Connection ""`, and raise `proxy_read_timeout` (e.g. `86400s`) so idle SSE streams stay open between keepalives.
- **Pass Through Headers**: Forward `Host`, `X-Real-IP`, `X-Forwarded-For`, and `X-Forwarded-Proto`.

```nginx
server {
    listen 443 ssl http2;
    server_name notes.example.com;

    ssl_certificate /etc/letsencrypt/live/notes.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/notes.example.com/privkey.pem;

    # Match TiddlyPWA's 72 MiB MAX_BODY_BYTES default for bulk sync batches and binary attachments
    client_max_body_size 72m;

    # Dedicated SSE location (prefix with your BASE_PATH if configured)
    location = /api/events {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Connection "";

        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Prefix "";
        proxy_set_header Forwarded "";

        # Disable buffering and gzip so SSE frames flush immediately
        proxy_buffering off;
        proxy_cache off;
        gzip off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Prefix "";
        proxy_set_header Forwarded "";

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }
}
```

### 5.2 Caddy Reverse Proxy

Caddy handles automatic HTTPS provisioning and flushes SSE chunks immediately when `flush_interval -1` is set (it also respects `Cache-Control: no-cache, no-transform`):

```caddy
admin.example.com, notes.example.com {
    reverse_proxy 127.0.0.1:8000 {
        # Flush SSE frames immediately without buffering
        flush_interval -1
        header_up X-Forwarded-Host {host}
        header_up -X-Forwarded-Prefix
    }
}
```

### 5.3 Traefik Reverse Proxy

In Traefik, configure `responseForwarding.flushInterval` to `-1` (immediate flush) on the TiddlyPWA service, keep `forwardedHeaders.insecure` disabled on public entryPoints (only trusting `forwardedHeaders.trustedIPs` when behind a CDN/outer proxy with matching `TRUST_PROXY_HOPS`), strip untrusted `X-Forwarded-Prefix` unless using a `StripPrefix` middleware, and avoid attaching a `compress` middleware to `/api/events` (TiddlyPWA sends `Cache-Control: no-cache, no-transform`, and `text/event-stream` should not be buffered by compression):

```yaml
http:
  services:
    tiddlypwa:
      loadBalancer:
        responseForwarding:
          flushInterval: '-1'
        servers:
          - url: 'http://127.0.0.1:8000'
```

---

## 6. Operational Runbooks: SQLite Backup, Maintenance & Offline Decryption

### 6.1 Online SQLite Maintenance CLI (`backup`, `verify`, `gc`, `restore`)

TiddlyPWA provides built-in SQLite operational subcommands in [`server/cli_ops.ts`](../../server/cli_ops.ts), dispatched via [`server/run.ts`](../../server/run.ts) locally or via [`docker-entrypoint.sh`](../../docker-entrypoint.sh) inside the production container.

> [!NOTE]
> `backup` uses the `node:sqlite` Online Backup API (`sqlite3_backup`), which takes a transactionally consistent snapshot safely while the live sync server is actively handling WAL-mode reads and writes, converts the snapshot to `DELETE` journal mode, and atomically renames it into `--out`. `restore` must only be run while the sync server is stopped.

#### Online Backup (`backup`)

Creates a consistent standalone SQLite snapshot, prints its SHA-256 checksum and byte size, and refuses to overwrite an existing `--out` path unless `--force` is passed.

```shell
# Local Deno CLI
deno run --allow-read --allow-write --allow-env server/run.ts backup \
  --db .data/tiddly.db \
  --out ./backups/tiddly-$(date +%F).db

# Docker container (against a mounted /data volume and /backups bind mount)
docker run --rm \
  -v tiddly_data:/data \
  -v "$(pwd)/backups:/backups" \
  ghcr.io/mblackman/tiddlypwa:latest backup \
  --db /data/pwa.db \
  --out /backups/pwa-$(date +%F).db
```

Pass `--force` to overwrite an existing output file, or `--json` for machine-readable output.

#### Integrity & Zero-Knowledge Metadata Verification (`verify`)

Runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check`, reports the schema `user_version`, DB/WAL file sizes, and per-wiki zero-knowledge counts (active tiddlers, tombstones, separate-body blobs, and associated app files) without inspecting or logging secrets. Exits non-zero on any integrity or foreign-key failure.

```shell
# Local Deno CLI
deno run --allow-read --allow-write --allow-env server/run.ts verify --db ./backups/tiddly-2026-01-01.db

# Docker container
docker run --rm -v "$(pwd)/backups:/backups:ro" \
  ghcr.io/mblackman/tiddlypwa:latest verify --db /backups/pwa-2026-01-01.db
```

#### Garbage Collection (`gc`)

Prunes orphaned child rows (`tiddlers`, `push_subscriptions`, `watcher_modules`, `pending_watcher_patches`, `scheduled_notifications`, `wiki_devices`, `shared_tiddlers`) whose `token` is no longer in `wikis`, while strictly preserving active tiddler tombstones required for multi-device delta sync.

```shell
# Preview what would be pruned (no writes performed)
deno run --allow-read --allow-write --allow-env server/run.ts gc --db .data/tiddly.db --dry-run

# Apply garbage collection and reclaim free pages via VACUUM + WAL checkpoint
deno run --allow-read --allow-write --allow-env server/run.ts gc --db .data/tiddly.db --vacuum

# Docker container
docker run --rm -v tiddly_data:/data \
  ghcr.io/mblackman/tiddlypwa:latest gc --db /data/pwa.db --vacuum
```

#### Atomic Restore (`restore`)

Validates the backup snapshot (`PRAGMA integrity_check` and `PRAGMA foreign_key_check`) before modifying the destination, refuses to overwrite an existing `--to` database unless `--force` is passed, atomically replaces `--to` via a same-directory temp file rename, and removes stale `-wal`/`-shm` sidecars.

```shell
# 1. Stop the running sync server first
docker compose stop tiddlypwa

# 2. Restore from verified backup (Docker)
docker run --rm \
  -v tiddly_data:/data \
  -v "$(pwd)/backups:/backups:ro" \
  ghcr.io/mblackman/tiddlypwa:latest restore \
  --from /backups/pwa-2026-01-01.db \
  --to /data/pwa.db \
  --force

# Or locally via Deno CLI
deno run --allow-read --allow-write --allow-env server/run.ts restore \
  --from ./backups/tiddly-2026-01-01.db \
  --to .data/tiddly.db \
  --force

# 3. Restart the sync server
docker compose start tiddlypwa
```

---

### 6.2 Offline Emergency Decryptor (`deno task decrypt-backup`)

[`scripts/decrypt_backup.ts`](../../scripts/decrypt_backup.ts) is a standalone, **zero-network** CLI (`deno task decrypt-backup` runs without `--allow-net`) that decrypts a TiddlyPWA SQLite backup file directly into standard TiddlyWiki `.tid` files or a TiddlyWiki JSON array, even if the server or web client is completely unavailable.

It supports:

- **v1 wikis** (direct Argon2id -> `basebits`) using the master passphrase.
- **v2 wikis** (DEK/KEK envelope) using either the master passphrase or the printable Crockford Base32 Recovery Key.
- **Multi-wiki databases** via `--wiki <token-or-prefix>` (optional when the DB contains a single wiki; if omitted on a multi-wiki DB, lists available wiki token prefixes and notes and exits non-zero).
- **Tombstone recovery** via `--include-deleted` (deleted tiddlers are excluded by default).

> [!WARNING]
> To prevent secrets from leaking into shell history or process listings (`ps`), `scripts/decrypt_backup.ts` **never** accepts `--passphrase` or `--password` CLI flags. Supply secrets via interactive TTY prompt, piped stdin, or environment variables (`TIDDLYPWA_PASSPHRASE` / `TIDDLYPWA_RECOVERY_KEY`).

#### Interactive Export (Recommended)

```shell
# Export active tiddlers as individual .tid files (prompts interactively for passphrase)
deno task decrypt-backup \
  --db ./backups/tiddly-2026-01-01.db \
  --format tid \
  --out ./exported-tiddlers

# Export active tiddlers as a single TiddlyWiki JSON file using a v2 Recovery Key
deno task decrypt-backup \
  --db ./backups/tiddly-2026-01-01.db \
  --format json \
  --out ./exported-wiki.json \
  --recovery-key
```

#### Non-Interactive / Scripted Export (Environment Variables)

```shell
# Decrypt using TIDDLYPWA_PASSPHRASE (works for v1 and v2 wikis)
TIDDLYPWA_PASSPHRASE='your-master-passphrase' deno task decrypt-backup \
  --db ./backups/tiddly-2026-01-01.db \
  --wiki <token-prefix> \
  --format json \
  --out ./exported-wiki.json

# Decrypt a v2 wiki using TIDDLYPWA_RECOVERY_KEY, including deleted tombstones
TIDDLYPWA_RECOVERY_KEY='XXXX-XXXX-...' deno task decrypt-backup \
  --db ./backups/tiddly-2026-01-01.db \
  --wiki <token-prefix> \
  --format tid \
  --out ./exported-tiddlers \
  --include-deleted
```

---

## 7. Upgrading from v0.4.x to v0.5.0

TiddlyPWA v0.5.0 is fully backward-compatible with v0.4.x databases and v1 encrypted wikis. Follow this checklist for a zero-downtime-safe upgrade:

1. **Take a Verified Live Backup First**:
   Before pulling the new image or binary, take a consistent SQLite snapshot and verify its integrity:
   ```shell
   # Docker (live online backup while the v0.4.x container is still running, or after stopping it)
   docker run --rm -v tiddly_data:/data -v "$(pwd)/backups:/backups" \
     ghcr.io/mblackman/tiddlypwa:0.5.0 backup --db /data/pwa.db --out /backups/pre-v0.5.0.db
   docker run --rm -v "$(pwd)/backups:/backups:ro" \
     ghcr.io/mblackman/tiddlypwa:0.5.0 verify --db /backups/pre-v0.5.0.db
   ```
   (For non-Docker deployments, run `deno run --allow-read --allow-write --allow-env server/run.ts backup --db .data/tiddly.db --out ./backups/pre-v0.5.0.db` followed by `verify`.)

2. **Automatic SQLite Schema Migration (`v1 -> v10`)**:
   On first startup, `SQLiteDatastore` automatically migrates `PRAGMA user_version` to `10` inside a transaction (adding `wikis.key_envelope`, `wiki_devices`, `shared_tiddlers`, `wikis.next_seq`, `wikis.min_retained_seq`, `tiddlers.server_seq`, `idx_tiddlers_token_seq`, and dropping retired `files`/`wikifiles`/`wiki_plugins` tables). Existing wikis require no manual SQL steps.

3. **Default App Shell & Encrypted Client Plugins**:
   - All wikis serve the server's pre-compressed `server/default_app/` (`app.html` and `sw.js`), receiving client upgrades automatically once the Service Worker revalidates.
   - User-installed plugins, themes, and modules remain encrypted in client IndexedDB (`tiddlypwa-plugins:<scope>`) and sync end-to-end across devices.

4. **Reverse-Proxy SSE Timeouts & Buffering (`GET <basePath>/api/events`)**:
   Clients connect exclusively to `GET <basePath>/api/events` for zero-knowledge real-time sync (legacy `/tid.dly?op=monitor` is retired). Update your reverse proxy (see [Section 5](#5-reverse-proxy-configuration-nginx-caddy--traefik)) so `/api/events`:
   - Disables response buffering and gzip/compression (`proxy_buffering off; proxy_cache off; gzip off;` in Nginx, `flush_interval -1` in Caddy, `responseForwarding.flushInterval: '-1'` in Traefik).
   - Allows long-lived connections (`proxy_read_timeout 86400s; proxy_send_timeout 86400s;` in Nginx) so idle streams stay open across 25-second keepalives.
   - Optionally tune `MAX_SSE_PER_WIKI` (default `16`) and `MAX_SSE_TOTAL` (default `512`) if hosting many concurrent devices.

5. **Optional In-Place v1 -> v2 Key-Envelope Upgrade**:
   Upgrading from v1 direct Argon2id derivation to the v2 DEK/KEK key-wrapping envelope is optional and performs **zero tiddler re-encryption**:
   - Open your wiki -> `$:/ControlPanel` -> **Storage and Sync** -> **Password Protection** (`config-crypto.tid`).
   - Use **Rotate Passphrase** (or **Generate Recovery Key**) to wrap your existing 32-byte DEK in a v2 envelope and commit it atomically via `update_key_envelope`.
   - If you generate a Crockford Base32 **Recovery Key**, print or store it offline in a secure vault (never alongside your SQLite backup); it can unlock both the live wiki and offline backups via `deno task decrypt-backup --recovery-key`.
