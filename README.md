# TiddlyPWA

[![Build and Release](https://github.com/mblackman/tiddlypwa/actions/workflows/release.yml/badge.svg)](https://github.com/mblackman/tiddlypwa/actions/workflows/release.yml)
[![License: 0BSD](https://img.shields.io/badge/License-0BSD-blue.svg)](LICENSE)
[![Deno](https://img.shields.io/badge/Deno-2.x-black?logo=deno)](https://deno.com)

TiddlyPWA turns [TiddlyWiki](https://tiddlywiki.com) into an **offline-first** Progressive Web App with **client-side encrypted** local persistent storage and efficient, zero-knowledge **synchronization** with a lightweight server.

This repository is an actively maintained fork of [Val Packett's TiddlyPWA](https://codeberg.org/valpackett/tiddlypwa) (originally hosted on Codeberg).

## Features

- **Offline-First PWA, Instant Startup & Mobile Ergonomics**: Installable on desktop and mobile browsers via Service Worker, IndexedDB, and a virtual per-wiki `manifest.webmanifest`. Features instant cached splash startup, Screen Wake Lock (`wake_lock.js`), App Badging (`badge.js`), lazy binary blob hydration (`_is_skinny` with a bounded LRU cache), chunked IndexedDB/crypto batching, and an in-wiki storage telemetry and quota panel (`config-storage.tid`).
- **OS-Native Capture & Pre-Boot Scratchpad**: Supports Web Share Target v2 (`POST /share-target`), File Handling API (`launchQueue`), Protocol Handling, `#clipz=` URL bookmarklet capture, and an opt-in pre-boot Quick Capture scratchpad (`tiddlypwa-capture` IndexedDB store, `config-capture.tid`) that stages notes while locked and encrypts/ingests them automatically on unlock.
- **Zero-Knowledge Encryption, Hardened Passkeys, Auto-Lock & Trash**: All wiki content is encrypted client-side with AES-GCM before transmission. Supports v2 DEK/KEK key wrapping, non-destructive passphrase rotation, multi-device WebAuthn PRF `prfSlots[]` passkey unlock, printable Crockford Base32 Recovery Key kit, configurable Auto-Lock with Privacy Veil and draft survival (`vault_lock.js`), recoverable Soft-Delete Trash with 30-day retention (`config-trash.tid`, `trash_widget.js`), and a standalone zero-network offline emergency decryptor (`deno task decrypt-backup`).
- **Paired Device Registry, Remote Revocation & ZK Single-Tiddler Sharing**: SQLite v7 tracks paired devices with client-encrypted labels (`deviceMetaKey`), live online indicators, optional strict device authentication (`require_device_auth`), and instant remote revocation (`EDEVICEREVOKED` across SSE, Web Push, and sync). Share read-only single tiddlers via zero-knowledge `/s/:shareId#k=...` links (`share_link.js`) with fragment-only AES-GCM-256 keys, AAD binding, strict CSP + `<iframe sandbox="">` XSS isolation, expiry, and atomic burn-after-read.
- **Real-Time SSE Sync & Multi-Tab Coordination**: Embedded SQLite backend with zero-knowledge Server-Sent Events (`GET <basePath>/api/events`, header-authenticated streaming) and browser multi-tab coordination (`navigator.locks` single-leader SSE + `BroadcastChannel`).
- **3-Way Auto-Merge & Visual Conflict Resolution**: Field-level 3-way tiddler auto-merge (`merge_engine.js`) with ancestor tracking, plus a responsive visual inline diff and per-field picker conflict resolver UI for concurrent edits across devices.
- **Actionable Web Push Notifications & Watchers**: Built-in VAPID / RFC 8291 Web Push engine with actionable Service Worker buttons (`Open`, `Snooze`, `Dismiss`), a visual `$:/tags/NotificationRule` builder with live dry-run preview (`config-push.tid`), sandboxed server-side cron watchers (`module-type: pwa-watcher`) with a local CLI test harness (`deno task test:watcher`), and ad-hoc timer messages (`tm-pwa-schedule-notification`).
- **Multi-Wiki, Base Templates & Online SQLite Operations**: Manage multiple independent notebooks using unique sync tokens on one backend instance. New instances start with a pure empty TiddlyWiki 5 shell, while admins can upload reusable base `.html`/`.json` templates in the Admin Console (or mount `BASE_TEMPLATE_PATH`) to seed starter tiddlers, themes, and plugins end-to-end encrypted on first unlock. Includes built-in online SQLite maintenance commands (`backup`, `verify`, `gc`, `restore`).

## Architecture & Design Documentation

Comprehensive technical specifications, architecture documentation, and release notes are available in [`docs/`](docs/):

- [**Documentation Hub & Index**](docs/README.md): Reader guide for humans and semantic mapping for AI/LLMs.
- [**System Overview**](docs/architecture/overview.md): High-level topology, component model, runtime lifecycle, lazy blob hydration, and offline PWA behavior.
- [**Cryptography & Security**](docs/architecture/cryptography.md): Zero-knowledge model, v2 DEK/KEK key wrapping, passphrase rotation, Recovery Key kit, Argon2id WASM, HKDF key expansion, and offline recovery.
- [**Synchronization Protocol**](docs/architecture/sync-protocol.md): JSON-RPC wire protocol (`POST /tid.dly`), header-authenticated SSE real-time sync (`GET <basePath>/api/events`), monotonic delta sync, and multi-tab `navigator.locks` + `BroadcastChannel` coordination.
- [**Conflict Resolution**](docs/architecture/conflict-resolution.md): 3-way field-level auto-merge engine (`merge_engine.js`), ancestor tracking, visual inline diff and field-picker resolver UI, and IndexedDB transaction decoupling.
- [**Web Push Notifications & Developer Guide**](docs/architecture/push-notifications.md): Actionable push notifications (`Open`, `Snooze`, `Dismiss`), visual `$:/tags/NotificationRule` builder, server watchers (`module-type: pwa-watcher`), local watcher CLI (`deno task test:watcher`), and widget messages (`tm-pwa-schedule-notification`).
- [**Data Models & Schemas**](docs/architecture/data-models.md): SQLite v1-v7 schemas, client IndexedDB stores (`tiddlypwa-capture`, Trash, binary blob cache), and runtime `$:/status` registers.
- [**Development & Operations**](docs/architecture/development-and-operations.md): Deno 2 tooling, SQLite ops CLI, Playwright E2E suite, scale benchmarks, Docker multi-arch containers, reverse proxying, and upgrade runbooks.
- [**End-to-End Test Guide**](e2e/README.md): Playwright real-browser E2E setup, debugging traces, and test suites.
- [**Changelog**](CHANGELOG.md): Release notes and upgrade highlights.

## Quick Start with Docker

The fastest way to deploy the TiddlyPWA sync server is using Docker or Docker Compose.

### 1. Generate Admin Credentials

The sync server uses Argon2 password hashing for admin operations (such as token provisioning). Generate your hash and salt using the container utility:

```shell
docker run -it --rm ghcr.io/mblackman/tiddlypwa:latest hash
```

This prompts for a password and outputs:

```text
ADMIN_PASSWORD_HASH=...
ADMIN_PASSWORD_SALT=...
```

### 2. Configure and Run via Docker Compose

A hardened [docker-compose.yml](docker-compose.yml) is included with commented references for every optional server environment variable (`PORT`, `HOST`, `SOCKET`, `BASE_PATH`, `VAPID_SUBJECT`, `CORS_ORIGIN`, `TRUST_PROXY`, `TRUST_PROXY_HOPS`, `ADMIN_HOST`, `MAX_BODY_BYTES`, `MAX_SSE_PER_WIKI`, `MAX_SSE_TOTAL`, `SCHEDULER_INTERVAL_MS`, `BASE_TEMPLATE_PATH`). Notebooks can also be assigned dedicated custom domains (served at root `/` with admin routes automatically blocked) from the Admin Console.

Store your generated hash and salt in a `.env` file next to `docker-compose.yml`:

```env
ADMIN_PASSWORD_HASH=<your-generated-hash>
ADMIN_PASSWORD_SALT=<your-generated-salt>
```

Start the container:

```shell
docker compose up -d
```

### 3. Running with `docker run`

You can also run the container directly without Docker Compose:

```shell
docker run -d \
  --name tiddlypwa \
  --restart unless-stopped \
  -p 127.0.0.1:8000:8000 \
  -e ADMIN_PASSWORD_HASH="<your-hash>" \
  -e ADMIN_PASSWORD_SALT="<your-salt>" \
  -v tiddly_data:/data \
  ghcr.io/mblackman/tiddlypwa:latest
```

## Operations & Recovery CLI

### Online SQLite Maintenance

The Docker image entrypoint (`docker-entrypoint.sh`) and `server/run.ts` expose built-in SQLite operations subcommands. When `--db` (or `--to`) is omitted, they default to `DB_PATH`. Pass `--json` to any subcommand for machine-readable output.

```shell
# Create a consistent online backup with SHA-256 checksum (safe while server is running)
docker exec tiddlypwa backup --db /data/pwa.db --out /data/pwa-backup.db

# Verify SQLite integrity, foreign keys, schema version, and per-wiki stats
docker exec tiddlypwa verify --db /data/pwa.db

# Preview or run garbage collection on orphaned rows/files (optional --vacuum)
docker exec tiddlypwa gc --db /data/pwa.db --dry-run
docker exec tiddlypwa gc --db /data/pwa.db --vacuum

# Restore from a verified backup (stop the running server container first)
docker compose stop tiddlypwa
docker run --rm -v tiddly_data:/data ghcr.io/mblackman/tiddlypwa:latest \
  restore --from /data/pwa-backup.db --to /data/pwa.db --force
docker compose start tiddlypwa
```

For local (non-Docker) runs, invoke the same subcommands directly via Deno:

```shell
deno run --allow-env --allow-read --allow-write server/run.ts backup --db .data/tiddly.db --out .data/backup.db
deno run --allow-env --allow-read --allow-write server/run.ts verify --db .data/tiddly.db
deno run --allow-env --allow-read --allow-write server/run.ts gc --db .data/tiddly.db --dry-run
deno run --allow-env --allow-read --allow-write server/run.ts restore --from .data/backup.db --to .data/tiddly.db --force
```

### Offline Emergency Decryptor

Decrypt and export any v1 or v2 SQLite backup completely offline (zero network permissions) to `.tid` files or a single `.json` file:

```shell
# Interactive masked passphrase prompt
deno task decrypt-backup -- --db ./pwa-backup.db --format tid --out ./recovered

# Using a printable Crockford Base32 Recovery Key (v2 wikis)
deno task decrypt-backup -- --db ./pwa-backup.db --format json --out ./recovered.json --recovery-key
```

Additional flags: `--wiki <token-or-prefix>` (required only if the database contains multiple wikis) and `--include-deleted` (include tombstone rows). Passphrases and recovery keys are never accepted as CLI flags; provide them via the interactive prompt, piped stdin, or `TIDDLYPWA_PASSPHRASE` / `TIDDLYPWA_RECOVERY_KEY`.

## Local Development

### Prerequisites

- [Deno 2.x](https://deno.com)
- [Node.js 22+](https://nodejs.org) and `npm` (required for the Playwright browser E2E suite)

### Running the Server Locally

1. Generate admin credentials:
   ```shell
   deno run --allow-env server/hash-admin-password.ts
   ```

2. Start the sync server (pass `--dotenv` to load variables from a local `.env` file):
   ```shell
   deno run --unstable-worker-options --allow-net --allow-env --allow-read --allow-write server/run.ts --port 8000 --dotenv
   ```

### Development & Testing Tasks

All project tasks are defined in [`deno.json`](deno.json):

| Command                       | Description                                                                                                                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deno task build`             | Compile the TiddlyWiki client and service worker into `output/`.                                                                                                                               |
| `deno task build:default-app` | Package `output/` into brotli-compressed `server/default_app/` assets.                                                                                                                         |
| `deno task build:all`         | Run `build` followed by `build:default-app`.                                                                                                                                                   |
| `deno task test`              | Run the full Deno unit and integration test suite across `server/`, `plugins/`, and `scripts/`.                                                                                                |
| `deno task test:e2e`          | Run the full Playwright real-browser E2E suite (requires one-time setup below).                                                                                                                |
| `deno task test:e2e:smoke`    | Run the fast `@smoke`-tagged Playwright browser E2E subset.                                                                                                                                    |
| `deno task bench:scale`       | Run the synthetic scale benchmark harness (`--profile ci-fast\|text-heavy\|media-heavy`, `--browser`, `--json`, `--out <path>`, `--db <path>`).                                                |
| `deno task test:watcher`      | Run a local sandboxed `pwa-watcher` module or `.tid` file against JSON fixtures (`--watcher <path>`, `--fixtures <path>`, `--now <ISO>`, `--allowed-hosts <csv>`, `--timeout <ms>`, `--json`). |
| `deno task decrypt-backup`    | Run the offline zero-network backup decryptor (`scripts/decrypt_backup.ts`).                                                                                                                   |
| `deno task lint`              | Run strict Deno linting (`no-explicit-any` enforced across `server/`, `scripts/`, and `plugins/`).                                                                                             |
| `deno task check`             | Type-check server, scripts, and plugin test suites with `deno check`.                                                                                                                          |
| `deno task fmt`               | Format `plugins/`, `server/`, `scripts/`, and `tiddlers/` (excluding CSS).                                                                                                                     |

#### Playwright E2E One-Time Setup

Before running `deno task test:e2e` or `deno task test:e2e:smoke` for the first time, install Playwright and Chromium inside `e2e/`:

```shell
npm --prefix e2e ci
npm --prefix e2e exec -- playwright install chromium
```

See [e2e/README.md](e2e/README.md) for trace inspection, headed debugging, and build-reuse flags.

## Credits & License

- **Original Project**: Created by [Val Packett](https://codeberg.org/valpackett) as [TiddlyPWA on Codeberg](https://codeberg.org/valpackett/tiddlypwa).
- **Fork & Maintainer**: Maintained by [Matt Blackman](https://github.com/mblackman) with focus on Deno 2 modernization, multi-tenancy, zero-knowledge cryptography, and production containerization.
- **License**: Released under the [BSD Zero Clause License (0BSD)](LICENSE).
