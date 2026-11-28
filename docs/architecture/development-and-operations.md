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

# Type-check server/ and scripts/ TypeScript modules
deno task check
```

### 1.2 Unit & Integration Test Suite

Run all Deno unit and integration tests across `server/` and `plugins/` (testing delta sync, OCC conflict simulation, `node:sqlite` WAL/migrations, Web Push RFC 8291/8292, sandboxed watchers, scheduler, biometric crypto, encoding, and Service Worker behavior):

```shell
deno task test
```

(`deno test -A server/ plugins/`)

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

`e2e/harness/global-setup.ts` automatically verifies that `server/default_app/` is up to date relative to `plugins/`, `themes/`, and `scripts/`, running `deno task build:all` if missing or stale (override with `E2E_SKIP_BUILD=1` or `E2E_FORCE_BUILD=1`).

---

## 2. Compiling the Standalone Client HTML & Default App

TiddlyPWA builds standalone HTML bundles via TiddlyWiki CLI as configured in [`tiddlywiki.info`](../../tiddlywiki.info):

```json
{
	"description": "TiddlyPWA",
	"plugins": ["notebook-mobile"],
	"themes": ["tiddlywiki/vanilla", "tiddlywiki/snowwhite", "notebook"],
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
			"-[tag:[TiddlyPWA Docs]] -[[$:/SiteTitle]] -[[$:/SiteSubtitle]] -[[$:/StoryList]]",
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
# 1. Build standalone HTML, SW, bootstrap.json, and plugin JSON exports into output/
deno task build

# 2. Brotli-compress output/app/{app.html,sw.js} using native node:zlib into server/default_app/
deno task build:default-app

# Or run both in sequence:
deno task build:all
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
- **Deno CLI Passthrough (`docker run ... test / fmt / lint`)**: Delegates directly to the Deno CLI.

---

## 4. Production Deployment & Operations

### 4.1 Environment Configuration Reference (`server/run.ts`)

| Environment Variable      | CLI Flag Equivalent   | Default Value                                | Description                                                                                      |
| :------------------------ | :-------------------- | :------------------------------------------- | :----------------------------------------------------------------------------------------------- |
| `ADMIN_PASSWORD_HASH`     | `--adminpwhash`       | _(Required)_                                 | Base64URL Argon2 admin password hash (32 or 64 decoded bytes)                                    |
| `ADMIN_PASSWORD_SALT`     | `--adminpwsalt`       | _(Required)_                                 | Base64URL Argon2 admin salt (>= 16 decoded bytes)                                                |
| `DB_PATH`                 | `--db`                | `.data/tiddly.db` (`/data/pwa.db` in Docker) | Filesystem path to the `node:sqlite` WAL database                                                |
| `HOST`                    | `--host`              | `0.0.0.0`                                    | Network interface to bind to                                                                     |
| `PORT`                    | `--port`              | `8000`                                       | TCP port to listen on                                                                            |
| `SOCKET`                  | `--socket`            | _(None)_                                     | Filesystem path for Unix Domain Socket binding                                                   |
| `BASE_PATH`               | `--basepath`          | `""` (root)                                  | Path prefix when running behind a reverse proxy subpath                                          |
| `VAPID_SUBJECT`           | `--vapidsubject`      | `mailto:noreply@example.com`                 | Contact `mailto:` or `https:` URI embedded in RFC 8292 VAPID JWTs                                |
| `SCHEDULER_INTERVAL_MS`   | `--schedulerinterval` | `30000`                                      | Interval (ms) for scheduled push dispatch, cron watcher ticks, and daily maintenance checks      |
| `ALLOW_CUSTOM_APP_UPLOAD` | _(Env only)_          | `false`                                      | Set to `true` to enable `op: "uploadapp"`; disabled by default (`403 EFORBIDDEN`)                |
| `TRUST_PROXY`             | _(Env only)_          | `false`                                      | Set to `true` **only** behind a trusted reverse proxy so admin rate limiting reads proxy headers |
| `MAX_BODY_BYTES`          | _(Env only)_          | `67108864` (64 MiB)                          | Maximum allowed JSON-RPC request body size in bytes                                              |
| `CORS_ORIGIN`             | `--corsorigin`        | `*`                                          | `Access-Control-Allow-Origin` header value (sets `Vary: Origin` when not `*`)                    |
| _(CLI only)_              | `--dotenv`            | `false`                                      | Load environment variables from a local `.env` file via `@std/dotenv`                            |

### 4.2 Graceful Shutdown & Maintenance

On `SIGTERM` or `SIGINT`, `server/run.ts` executes an orderly shutdown:

1. Stops the background scheduler loop (`scheduler.stop()`).
2. Aborts all active SSE monitor streams (`app.shutdown()`).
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

## 5. Reverse Proxy Configuration (Nginx & Caddy)

> [!IMPORTANT]
> TiddlyPWA **requires HTTPS** in production. Modern Web APIs including [WebCrypto](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API), [Service Workers](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API), [WebAuthn](https://developer.mozilla.org/en-US/docs/Web/API/Web_Authentication_API), and the [Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) require a Secure Context (`https://` or loopback `localhost` / `127.0.0.1` / `[::1]`).
>
> Only set `TRUST_PROXY=true` when TiddlyPWA is unreachable directly from the internet and sits behind a reverse proxy that overwrites or appends the real client IP in `X-Forwarded-For` (TiddlyPWA reads the rightmost entry of `X-Forwarded-For`, then falls back to `X-Real-IP` and `CF-Connecting-IP`).

### 5.1 Nginx Reverse Proxy

Key requirements for Nginx:

- **SSE Buffering Disabled**: Disable proxy buffering on `/tid.dly` so real-time Server-Sent Events stream immediately.
- **Pass Through Headers**: Forward `Host`, `X-Real-IP`, `X-Forwarded-For`, and `X-Forwarded-Proto`.

```nginx
server {
    listen 443 ssl http2;
    server_name notes.example.com;

    ssl_certificate /etc/letsencrypt/live/notes.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/notes.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Disable buffering for Server-Sent Events (SSE)
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }
}
```

### 5.2 Caddy Reverse Proxy

Caddy handles automatic HTTPS provisioning and stream flushing natively:

```caddy
notes.example.com {
    reverse_proxy 127.0.0.1:8000 {
        # Flush SSE buffers immediately
        flush_interval -1
    }
}
```
