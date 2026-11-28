# Changelog

All notable changes to TiddlyPWA are documented in this file.

## [0.5.0] - 2026-11-28

### Upgrade Notes (Breaking-Free from v0.4.x)

- **Automatic SQLite Migration (v5 -> v6)**: Starting the v0.5.0 server against an existing v0.4.x database automatically adds the `key_envelope` and `key_envelope_version` columns to the `wikis` table inside a transaction. No manual SQL migration is required.
- **Back Up First**: Take a backup before upgrading (using your volume snapshot tool or the new online `backup` CLI subcommand after updating the image).
- **Zero-Downtime Compatibility with v1 Wikis**: Existing v1 encrypted wikis remain 100% readable and syncable after upgrading. Upgrading a wiki to the new v2 DEK/KEK envelope (for passphrase rotation and Recovery Key support) is optional and non-destructive via the in-wiki Encryption settings (`config-crypto.tid`).
- **Reverse-Proxy SSE Configuration**: Real-time sync uses long-lived Server-Sent Events on `GET <basePath>/api/events`. Disable proxy response buffering (`X-Accel-Buffering: no` is sent by the server) and ensure reverse-proxy read timeouts accommodate idle SSE streams.
- **Custom App Builds**: If you run a custom-uploaded app bundle (`ALLOW_CUSTOM_APP_UPLOAD=true`), rebuild and re-upload it so clients receive the v0.5.0 plugin UI and sync engine.

### Added

- **Zero-Knowledge v2 DEK/KEK Key Wrapping & Recovery**:
  - Client-side v2 key envelope (`plugins/tiddlypwa/crypto_envelope.js`, `plugins/tiddlypwa/config-crypto.tid`) separating the Data Encryption Key (DEK) from the Argon2id-derived Key Encryption Key (KEK).
  - Non-destructive passphrase rotation without re-encrypting wiki tiddlers.
  - Printable Crockford Base32 Recovery Key kit for emergency access.
  - Standalone zero-network offline emergency decryptor (`deno task decrypt-backup`, `scripts/decrypt_backup.ts`) supporting both v1 and v2 SQLite backups, `.tid` directory or `.json` export, passphrase or `--recovery-key` input, and strict rejection of secrets passed via CLI flags.
- **Online SQLite Operations CLI**:
  - Built-in `backup`, `verify`, `gc`, and `restore` subcommands in `server/cli_ops.ts`, wired through `server/run.ts` and `docker-entrypoint.sh` with `--json` output support.
  - Online hot backups with SHA-256 verification, integrity and foreign-key verification, orphaned row/file garbage collection (`--dry-run`, `--vacuum`), and safe restore with stale WAL/SHM sidecar cleanup.
- **3-Way Tiddler Auto-Merge & Visual Conflict Resolver**:
  - Field-level 3-way tiddler auto-merge engine (`plugins/tiddlypwa/merge_engine.js`) with ancestor tracking to automatically merge non-overlapping concurrent edits.
  - Visual inline diff and per-field picker conflict resolver UI (`plugins/tiddlypwa/diff_widget.js`, `plugins/tiddlypwa/config-conflicts.tid`, `plugins/tiddlypwa/banner-conflict.tid`).
- **Zero-Knowledge Real-Time SSE Sync & Multi-Tab Coordination**:
  - Header-authenticated Server-Sent Events endpoint (`GET <basePath>/api/events`, `server/sse.ts`) emitting zero-knowledge wakeups on wiki writes with configurable per-wiki (`MAX_SSE_PER_WIKI`, default `16`) and server-wide (`MAX_SSE_TOTAL`, default `512`) connection limits.
  - Browser multi-tab coordination (`plugins/tiddlypwa/tab_coord.js`) using `navigator.locks` single-leader SSE ownership and `BroadcastChannel` fan-out across open tabs.
- **Scale Benchmark, Lazy Binary Hydration & Storage Telemetry**:
  - Deterministic synthetic scale seeder and benchmark harness (`deno task bench:scale`, `scripts/bench_scale.ts`) with `ci-fast`, `text-heavy`, and `media-heavy` profiles plus optional Playwright Chromium cold-boot and JS heap measurement (`--browser`).
  - Lazy binary blob hydration (`_is_skinny` with bounded LRU cache in `plugins/tiddlypwa/blob_cache.js`) and chunked IndexedDB/crypto batching for large wikis.
  - In-wiki storage telemetry, quota breakdown, and cache controls (`plugins/tiddlypwa/storage_stats_widget.js`, `plugins/tiddlypwa/config-storage.tid`).
- **Actionable Web Push Notifications, Visual Rule Builder & Watcher CLI**:
  - Actionable Service Worker push notifications (`Open`, `Snooze`, `Dismiss`) in `plugins/tiddlypwa/push_actions.js`, `plugins/tiddlypwa/sw.js`, and `server/webpush.ts`.
  - Visual `$:/tags/NotificationRule` builder with live dry-run preview in `plugins/tiddlypwa/push_rule_widget.js` and `plugins/tiddlypwa/config-push.tid`.
  - Local sandboxed watcher test harness (`deno task test:watcher`, `scripts/test_watcher.ts`) with fixture replay, simulated clock (`--now`), host allowlist testing (`--allowed-hosts`), and sandbox violation reporting.
- **Real-Browser Playwright E2E Suite**:
  - End-to-end browser test suite in `e2e/` (`deno task test:e2e`, `deno task test:e2e:smoke`) testing real Service Workers, IndexedDB, AES-GCM encryption, offline/online sync chaos, conflict merging, SSE multi-tab sync, binary blobs, push/watchers, and PWA surfaces.

### Security & Fixes

- Scrubbed `$tw.locationHash` and `$:/info/url/hash` alongside `history.replaceState` during device pairing so pairing credentials are not retained in TiddlyWiki state.
- Aligned `PWASaver.canSave` with `globalThis.isSecureContext` and loopback fallbacks for reliable local and loopback saving.
- Enforced header-only authentication on `GET <basePath>/api/events`, explicitly rejecting query-string credentials.
- Expanded `docker-compose.yml` with commented references for all optional server environment variables.

### Quality & Tooling

- Enforced strict Deno linting (`deno task lint`, including `no-explicit-any` across `server/`, `scripts/`, and `plugins/`), added JSDoc type annotations across first-party plugin JS modules, and wired `deno task check` into CI.

## [0.4.1] - 2026-11-24

### Fixed

- Skip bundled plugins and modules during initial tombstone replay (`75d2ebe`).
