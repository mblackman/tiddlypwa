# Changelog

All notable changes to TiddlyPWA are documented in this file.

## [0.12.2] - 2027-01-01

### Fixed

- **Offline Single-File Export & `file://` Manifest Startup (`plugins/tiddlypwa/save-dialog-export.tid`, `plugins/web-app-manifest/main.js`):**
  - Excluded `$:/plugins/mblackman/web-app-manifest` and legacy `$:/plugins/valpackett/*` plugins from the single-file export `publishFilter` so exported offline HTML files no longer embed the TiddlyPWA manifest plugin or `<link rel="manifest" href="./manifest.webmanifest"/>`.
  - Updated `buildManifest()` in `web-app-manifest` to derive `pageUrl` from `new URL(loc.href)` (clearing `.search` and `.hash`) instead of `new URL(loc.pathname, loc.origin)`, fixing the `TypeError: URL constructor: null is not a valid URL.` startup crash on `file://` opaque origins.
- **Initial Key Envelope Upload Race (`src/client/crypto/bootstrap-flow.ts`, `src/client/pwa/devices-sharing.ts`):**
  - Single-flighted initial v2 key envelope upload to prevent `409` races during concurrent unlock/sync initialization.

## [0.12.1] - 2026-12-26

### Fixed

- **Dark Theme & Palette Matching on Refresh (`src/client/sync/sync-orchestrator.ts`, `src/client/entries/main.ts`, `plugins/tiddlypwa/splash.tid`, `plugins/tiddlypwa/bootstrap.js`, `plugins/tiddlypwa/boot-gate.js`):**
  - Resolved `<<colour ...>>` indirection in TW5 palettes and captured live computed `--suite-*` / `--mn-*` / `--tpwa-*` theme tokens from mounted `.tc-page-container` in `reflectSplashCache()` so dark themes (such as Slipstream Dark) no longer fall back to light Vanilla colors on page reload.
  - Applied cached derived tokens (`--tpwa-card-bg`, `--tpwa-subtle-bg`, `--tpwa-muted`, `--tpwa-border`, `--tpwa-border-strong`) directly on `#tiddlypwa-splash` and `.tiddlypwa-modal-wrapper` so stale light `:root` defaults cannot bleed into the loading screen or unlock modal.
  - Refreshed the splash theme cache after `.tc-page-container` mounts, on `$:/theme` / active palette / stylesheet changes, and on `pagehide`.

## [0.12.0] - 2026-12-24

### Added

- **Cloudflare Tunnel Deployment Guide & Public Exposure Verification (`docs/cloudflare-tunnel.md`, `scripts/verify_public_exposure.sh`):**
  - Added an end-to-end hardened production deployment guide for exposing TiddlyPWA over Cloudflare Tunnel (`cloudflared`) with strict public/admin separation.
  - Added `scripts/verify_public_exposure.sh` to validate public listener hardening, admin isolation, header/CORS enforcement, and rate-limit behavior against live deployments.
- **Dedicated Admin Listener & Strict Host Routing (`server/run.ts`, `server/app.ts`, `server/proxy.ts`, `docker-compose.yml`):**
  - Added `ADMIN_PORT` / `--adminport`, `ADMIN_BIND_HOST` / `--adminbindhost`, `ADMIN_SOCKET` / `--adminsocket`, and `DISABLE_ADMIN` / `PUBLIC_ONLY` (`--disableadmin`, `--publiconly`) to isolate the Admin Console and admin RPCs onto a dedicated loopback/VPN port or UNIX socket while disabling Admin on the public listener.
  - Added `PROXY_MODE` (`standard` or `cloudflare`), `TRUSTED_PROXY_IPS` CIDR allowlisting, opt-in `TRUST_FORWARDED_HOST` / `TRUST_FORWARDED_PREFIX`, `STRICT_HOST_ROUTING`, and clamped `SCHEDULER_INTERVAL_MS` (`5000..3600000`).

### Security

- **Server, Proxy, Auth & DoS Hardening (`server/app.ts`, `server/proxy.ts`, `server/device_proof.ts`, `server/sqlite.ts`, `server/routes/`, `server/watcher_runner.ts`, `server/admin_webauthn.ts`, `server/template_parser.ts`, `server/webpush.ts`):**
  - Hardened proxy trust validation, admin isolation, constant-time exact halftoken matching (`isExactHalftokenForWiki`), JTI replay protection, device revocation checks, and DB `public_key` immutability.
  - Added DoS caps, stricter security headers, CORS tightening, SSE backpressure handling, streaming backup improvements, watcher runner sandboxing/limits, and an expanded security regression test suite (`server/*.test.ts`).
- **Docker & Supply-Chain Hardening (`Dockerfile`, `docker-compose.yml`, `docker-entrypoint.sh`):**
  - Enforced strict `deno.lock` integrity verification (`deno cache --frozen`) and `--cached-only` container `HEALTHCHECK`.
  - Added `mem_limit: 1g`, `pids_limit: 128`, and hardened `/tmp` (`noexec,nosuid,nodev,size=64m`) defaults in `docker-compose.yml`.

### Fixed

- **Revoked Device Re-Pairing Loops, Preboot Interception & Step-Up Dialog (`src/client/crypto/bootstrap-flow.ts`, `src/client/entries/preboot.ts`, `src/client/pwa/pairing-client.ts`, `src/client/pwa/devices-sharing.ts`, `plugins/tiddlypwa/`):**
  - Returned `deviceRevoked` status from `verify_auth` and signed `bootstrap.json` probes without existence oracles, rejected revoked or conflicting target device IDs during pairing with `409 ETARGETDEVICEREVOKED`, and auto-rotated revoked local device identities on pairing/ticket registration.
  - Skipped the preboot passphrase prompt when locally/remotely revoked or handling `#pair=` / `#ticket=`, improved returning modal autofill/focus hygiene, synced server clock offsets, wiped syncserver/metadata on remote wipe, and aligned step-up dialog actions side by side.
- **Mobile E2E Reliability (`e2e/specs/pwa-surfaces.spec.ts`):** Waited for offline queue flush before reconnect in the mobile `pwa-surfaces` spec.

## [0.11.0] - 2026-12-23

### Added

- **Per-Notebook Custom Domains & Host-Based Routing (`server/proxy.ts`, `server/app.ts`, `server/sqlite.ts`, `server/routes/app_files.ts`, `server/routes/admin.ts`):**
  - Added SQLite schema v15 (`wikis.custom_domain` with partial unique index `idx_wikis_custom_domain`) and `admin_update_domain` / `create` RPC support (`EINVALIDDOMAIN`, `EDOMAINCONFLICT`, `EADMINHOSTCONFLICT`).
  - Routed matched notebook custom domains directly at root scope (`/`, `/app.html`, `/bootstrap.json`, `/sw.js`, `/manifest.webmanifest`, `/tid.dly`, `/api/events`, `/s/:id`, `/api/shares/:id`) without `/<halftoken>/` or global `BASE_PATH`, while keeping `/:halftoken/*` available on the base/admin host as a backward-compatible fallback.
  - Updated all Admin UI launch, safe-mode, copy, sync-endpoint, and pairing/QR links to use each wiki's custom domain (preserving ports on `*.localhost`).
  - Added Custom Domain input in Create Wiki, a Custom Notebook Domain editor with copyable Caddy/Nginx/Traefik config snippets in the Wiki Inspector, domain badges in the wiki table, and a Reverse Proxy Diagnostics card in Server & Maintenance.
- **Reverse Proxy Hardening, Admin Host Isolation & Multi-Origin CORS (`server/proxy.ts`, `server/app.ts`, `server/run.ts`, `server/admin_webauthn.ts`):**
  - Added `ADMIN_HOST` / `--adminhost` (fail-closed validation) to restrict the Admin UI and admin RPCs to a single dedicated host, while always blocking admin routes on custom notebook domains (`/healthz` stays reachable on all hosts).
  - Added RFC 7239 `Forwarded` header parsing alongside `X-Forwarded-*`, multi-hop `TRUST_PROXY_HOPS` / `--trustproxyhops` (for chained CDN/proxy setups such as Cloudflare or Tailscale Funnel in front of Nginx/Caddy), scoped `BASE_PATH` / proxy-stripped `X-Forwarded-Prefix` support, and full CLI flag parity (`--trustproxy`, `--no-trustproxy`, `--maxbodybytes`, `--maxsseperwiki`, `--maxssetotal`, `--defaultappdir`).
  - Upgraded `CORS_ORIGIN` to accept a comma-separated allowlist with automatic allowlisting of registered wiki custom domains (`Vary: Origin`), per-request CORS on device-auth errors and share RPCs, and strict canonical origin matching.
- **Root-Scoped Client Pairing & Service Worker Support (`src/client/crypto/bootstrap-flow.ts`, `src/client/pwa/pairing-client.ts`, `src/client/entries/sw.ts`):**
  - Included `halftoken` in `bootstrap.json` and updated client pairing flows to prefer authoritative `bootstrap.json` / `server.token` halftokens before falling back to pathname extraction.
  - Added synthetic `302` handling for `GET /` at `SCOPE_PATH`, bypassed `/healthz`, `/admin/*`, and `/api/admin/*` in the Service Worker, prevented caching redirected responses, and updated `notificationclick` fallback to `app.html`.

### Security

- **Share Rate Limiter Anti-Spoofing & Custom-Domain Tenant Isolation (`server/share_routes.ts`, `server/app.ts`):**
  - Unified `share_routes.ts` IP extraction onto the trusted multi-hop rightmost resolver (fixing spoofable leftmost `X-Forwarded-For` parsing and adding `Forwarded` / `CF-Connecting-IP` support).
  - Enforced strict per-wiki tenant isolation on custom notebook domains across sync RPCs, pairing halftoken ops, SSE streams, and share viewer/API endpoints (verifying share ownership before burning views), and prevented `X-Forwarded-Prefix` path-ACL smuggling.

### Fixed

- **Admin Inspector Stacked Tabpanel Pointer Interception (`src/admin/styles.css`):** Added `pointer-events: none;` to `[hidden="until-found"]` so inactive stacked grid tabpanels in the Wiki Inspector no longer intercept clicks over the active Overview tab.

## [0.10.0] - 2026-12-23

### Added

- **Base TiddlyWiki Template Library & E2EE Seeding (`server/template_parser.ts`, `server/sqlite.ts`, `server/routes/admin.ts`, `server/routes/sync.ts`, `src/client/plugins/template-seeder.ts`, `src/admin/views/templates.ts`):**
  - Added SQLite schema v14 tables (`wiki_templates` and `wiki_pending_seeds`) to store admin-managed base TiddlyWiki `.html` (single-file) or `.json` (tiddler bundle) templates and immutable per-wiki pending seed snapshots.
  - Added `BASE_TEMPLATE_PATH` / `--basetemplate` server configuration (and Docker entrypoint/compose wiring) for declarative base template provisioning.
  - Added a Templates tab in the Admin Console to upload, replace, rename, inspect (including detected source TiddlyWiki version, plugins, themes, and starter tiddlers), delete, and set the instance default template, plus a per-wiki Base Template selector in the Create New Wiki dialog.
  - Implemented authenticated PoP seed fetching (`get_wiki_seed` / `consume_wiki_seed`) and client-side E2EE seeding on first unlock: encrypts and saves all starter tiddlers and plugins into IndexedDB, unpacks Tier 1 themes and plugins live, mirrors Tier 2 JS plugins to `tiddlypwa-plugins:<scope>`, and purges the server-side pending seed.

### Changed

- **Pure Empty TiddlyWiki 5 Default App Shell (`tiddlywiki.info`, `tiddlers/conf.multids`, `src/client/shared/plugin_manager.ts`):**
  - Removed opinionated defaults (`themes/notebook`, `plugins/notebook-mobile`, dark palette/font overrides, and custom `GettingStarted` overrides) from `server/default_app/app.html` so fresh TiddlyPWA instances start with stock TiddlyWiki 5 empty defaults (`vanilla` and `snowwhite` themes plus TiddlyPWA core plugins).
  - Existing wikis that previously relied on the bundled Notebook theme will fall back to `$:/themes/tiddlywiki/snowwhite` unless Notebook is installed as a user theme or provided via a base template.

### Fixed

- **Live Tier 1 Theme & Language Unpacking (`src/client/storage/tiddler-store.ts`, `src/client/plugins/template-seeder.ts`):** Passed `null` to `registerPluginTiddlers` so Tier 1 themes and languages activate live alongside plugins without requiring a reload.

## [0.9.3] - 2026-12-23

### Added

- **Rebuilt Admin Console (`src/admin/`, `server/routes/admin.ts`, `server/pages.ts`, `server/sqlite.ts`):** Rebuilt the Sync Server Control Panel as a strict-CSP modular TypeScript app with multi-wiki management, a live wiki inspector, passkey security management, server diagnostics, and QR provisioning.
- **Historical SQL Upgrade Fixtures & QA Regression Suites (`server/fixtures/upgrades/`, `server/upgrade_fixtures.test.ts`, `e2e/specs/`):** Added canonical SQLite upgrade fixtures from v0.4.1 through v0.9.0 verified through schema v13, expanded unit/plugin coverage, and added E2E suites for Admin/WebAuthn, IDB v1-to-v2 upgrades, and scale/fault recovery.
- **CI, Bundle Budgets & Hardened Docker Smoke (`.github/workflows/ci.yml`, `.github/workflows/release.yml`, `scripts/build_default_app.ts`):** Pinned Deno 2.9.9 across Dockerfile and workflows, enforced hard Brotli bundle-size budgets for `app.html.br` and `sw.js.br`, expanded PR smoke E2E to Chromium/Firefox/WebKit, added hardened Docker smoke & Trivy scanning, and added `check:plugins` and `check:admin` TypeScript checks.

### Changed

- **Redesigned Device Pairing & Post-Revocation Re-Pair (`src/client/pwa/pairing-client.ts`, `src/client/crypto/bootstrap-flow.ts`, `plugins/tiddlypwa/bootstrap.js`, `plugins/tiddlypwa/config-pair.tid`):** Streamlined the device pairing UX with dedicated pairing banners, clearer SAS verification and status feedback, and seamless post-revocation re-pairing.
- **Adaptive Streaming `sync_push` & Bulk Import Performance (`src/client/sync/sync-engine.ts`, `src/client/sync/sync-orchestrator.ts`, `src/client/storage/tiddler-store.ts`):** Eliminated O(N^2) save overhead during bulk tiddler imports and added adaptive streaming `sync_push` batching with recursive HTTP `413` bisection and single-item quarantine.

### Security

- **Server RPC Hardening & Schema v13 Re-Enrollment (`server/routes/`, `server/sqlite.ts`, `server/sse.ts`):** Guarded RPC dispatch with `Object.hasOwn`, added strict safe-integer and payload validation, enforced `pushEndpoint` SSRF checks and flow-scoped pairing caps, added schema v13 `wikis.reauth_required` ticket-gated re-enrollment with Admin UI ticket minting, and disconnected active SSE streams on reauth or wiki deletion.

### Fixed

- **Client Sync, Preboot, SW & Cross-Browser Reliability (`src/client/`, `plugins/tiddlypwa/`, `docker-entrypoint.sh`):**
  - Fixed cross-device conflict origin labels, stale keep-remote protection, monotonic SSE `monitorGen` reconnect/leader-failover catch-up, `EREPLAY` fresh-proof retries, lazy blob error propagation, and disabled `bodyStripped` Trash restores.
  - Hardened preboot error handling and Stage B URL token scrubbing, Share Target v2 flush ordering, first-plugin rollback baseline snapshots, WebKit SW activation/SSE teardown races, Firefox online-status/manifest cache handling, and `scopePath`-scoped session lock keys.
  - Fixed `docker-entrypoint.sh gc --vacuum` permissions for Deno 2.9+ `node:sqlite`.

## [0.9.2] - 2026-12-23

### Security

- **Vault Admin Step-Up Enforcement (`server/sqlite.ts`, `server/routes/context.ts`):** Included `vault_admin_key` in `#wikiStmt` and `#wikiPrefixStmt` and removed the unsafe `|| data.vaultAdminKey` fallback in `requireVaultAdminStepUp()`, ensuring `update_key_envelope`, remote-wipe `device_revoke`, and DEK-handoff `pairing_approve` strictly verify against the persisted `vault_admin_key`.
- **Proxy-Aware Pairing IP Rate Limiting (`server/routes/pairing.ts`, `server/routes/context.ts`, `server/app.ts`):** Shared `getClientIp()` with `TRUST_PROXY` enforcement and threaded `Deno.ServeHandlerInfo` into pairing routes so spoofed `X-Forwarded-For` / `X-Real-IP` headers cannot bypass the 25/min IP rate limit.

### Fixed

- **Seamless Legacy v1 Wiki Auto-Upgrade on Unlock (`src/client/crypto/bootstrap-flow.ts`):** Restored v1 Argon2id passphrase derivation so existing v1-encrypted wikis unlock seamlessly and automatically wrap their verified DEK into a v2 `keyEnvelope`, persist it locally, and upload it to the sync server (handling concurrent `409` conflicts cleanly without saving or uploading on wrong passphrases).
- **Automatic Migration of Preserved v0.8.0 `wiki_plugins` (`server/sqlite.ts`, `server/routes/sync.ts`, `src/client/plugins/plugin-lifecycle.ts`):** Preserved `wiki_plugins` across SQLite v10 migration and added authenticated `get_legacy_plugins` / `clear_legacy_plugins` RPCs plus `migrateLegacyServerPlugins()` on unlock to import and encrypt legacy server-side plugins into IndexedDB and `tiddlypwa-plugins` `boot_records`, flag reload for Tier-2 plugins, and clear the server row only after local persistence succeeds.
- **Reliable `tm-browser-refresh` Flush & Revocation Lock (`src/client/entries/main.ts`, `src/client/pwa/devices-sharing.ts`, `src/client/sync/sync-orchestrator.ts`):**
  - Replaced TW5 core's `tm-browser-refresh` listener on `$tw.rootWidget` (including post-startup `story.js` registrations) so `_reloadAfterFlush()` always flushes queued writes before reloading, and removed the redundant `unload` listener that triggered Chromium Permissions-Policy console errors.
  - Invoked `lockVault({ reason: 'revoked' })` on `EDEVICEREVOKED` (preserving drafts on non-wipe revoke and zeroing keys before lock on remote wipe) and guarded `syncOneUnlocked` against revoked/keyless state to prevent `SubtleCrypto` `TypeError` crashes and silent data loss.
- **IDB v1 Dirty Migration, Skinny Image Hydration & Sync/SW Polish (`src/client/storage/idb-store.ts`, `src/client/storage/tiddler-store.ts`, `src/client/blobs/blob-manager.ts`, `src/client/entries/sw.ts`, `server/routes/sync.ts`, `server/pages.ts`):**
  - Checked `serverSyncState` before `mtime !== baseMtime` in `isV1RecordDirty()` so already-synced `v0.8.0` tiddlers migrate with `dirty = 0` without spurious conflicts.
  - Added a 1x1 transparent PNG placeholder `_canonical_uri` for lazy/skinny `image/*` tiddlers across local reload, cache purge, and Sync v2 pull (stripped on serialization and treated as unhydrated) to eliminate `GET /<halftoken>/undefined` `404` errors.
  - Emitted numeric epoch ms in `x-server-time` on `sync_push` / `sync_pull` for proactive client clock-skew tracking, added `<link rel="icon" href="data:,">` to the share viewer page to fix Firefox CSP violations, and backfilled `swMeta.activeAppEtag` on HTTP `304` alongside delayed `protocol-upgrade` refresh re-broadcasts.

## [0.9.1] - 2026-12-22

### Fixed

- **Concurrent Gzip UTF-8 Decompression Corruption:** Replaced shared module-level streaming `TextDecoder` instances with per-stream decoders in `src/client/shared/encoding.ts`, `plugins/tiddlypwa/share_link.js`, `scripts/decrypt_backup.ts`, and `scripts/bench_scale.ts`, preventing cross-stream UTF-8 byte corruption when decrypting multiple large plugins or snapshots concurrently.
- **Bulk Plugin Import Persistence & Self-Healing Preboot:**
  - Debounced and coalesced `capturePluginSnapshot()` during bulk plugin imports so large bundles no longer trigger redundant multi-megabyte snapshot storms, with automatic oldest-snapshot trimming on `QuotaExceededError`.
  - Updated reload handlers (`tiddlypwa-reload-plugins`, `tm-browser-refresh`, `tiddlypwa-browser-refresh`) to flush queued/throttled `$tw.syncer` saves and pending plugin mirrors/snapshots before reloading, with ref-counted `syncer.throttleInterval` handling.
  - Serialized per-host `tiddlypwa-plugins` `boot_records` mutations with sequence tracking and full ciphertext verification, self-healed missing or corrupt `boot_records` during `initialRead()`, pruned `boot_records` on remote Tier-2 plugin deletions, and added `onblocked` guards in `preboot.ts`.

## [0.9.0] - 2026-12-22

### Added

- **Passwordless & Trusted-Device Authentication (ECDSA P-256 PoP):**
  - Replaced legacy `localStorage` `deviceSecret` headers with non-extractable ECDSA P-256 device keypairs stored in a dedicated IndexedDB v3 `device` object store (cached in RAM at boot for teardown `keepalive` sync) and 1-RTT body-bound `X-TiddlyPWA-Device-Proof` signing with clock-skew sync (`ETIMESYNC`) and replay protection (`EREPLAY`).
  - Added server-enforced cryptographic step-up (`X-TiddlyPWA-Vault-Admin-Proof` derived transiently from `basebits`, never persisted) guarding `update_key_envelope`, DEK-handoff pairing approval, and **Revoke & Remote Wipe**.
  - Added HTTP `426 Upgrade Required` (`EUPGRADEREQUIRED`) handling and bumped `SW_PROTOCOL_VERSION` to `3` so cached PWAs prompt cleanly to update on cutover.
- **E2EE Ephemeral ECDH Device-to-Device Pairing:**
  - Replaced legacy `#key=<basebits>` QR sharing with E2EE ephemeral ECDH P-256 pairing (`pairing_sessions` SQLite table, Flow A QR + 8-char code with SSE notifications and 6-digit SAS verification, plus Flow B pull-only code entry from unpaired devices).
- **Split Revocation & Devices Visibility:**
  - Split server `403` responses into `EDEVICEUNREGISTERED` (preserves local encrypted data) vs `EDEVICEREVOKED` (`wipeRequested: boolean`), offering 1-click **Revoke & Lock** and step-up **Revoke & Remote Wipe**, plus Unlock Mode, `ECDSA P-256 PoP`, and **Inactive >90d** badges in the **Devices** tab.
- **Admin Panel WebAuthn Passkeys:**
  - Added WebAuthn Passkey login for the Sync Server Control Panel (`/`) backed by `@simplewebauthn/server` and SQLite v12 `admin_passkeys`, issuing a 30-minute sliding idle in-memory JS bearer token (zero cookies) while retaining `atoken` as bootstrap, recovery, and raw-IP fallback.

### Changed

- **Streamlined Initial Setup & Trusted Device UX:**
  - Made **Trust this device** a first-class default opt-in on initial setup with a compact modal layout that fits vertically without scrolling, fixed synced WebAuthn PRF hydration and Auto-Lock interaction, and added an inline Step-Up Unlock modal.

## [0.8.0] - 2026-11-29

### Added

- **Server-Side Plugin Composition (`op: "uploadplugins"`):**
  - Added `op: "uploadplugins"` (enabled by default via `ALLOW_PLUGIN_UPLOAD=true`; opt out with `ALLOW_PLUGIN_UPLOAD=false`) so users can install, update, and remove TiddlyWiki plugins, themes, languages, JS modules, and parser rules without enabling `ALLOW_CUSTOM_APP_UPLOAD=true`.
  - Added SQLite `wiki_plugins` table (`user_version = 8` automatic migration) storing Brotli-compressed per-wiki user plugins separately from `server/default_app/`, with unmodified stock tiddlers deduplicated against `default_app/app.html`.
  - Dynamically composes `app.html` on demand with a bounded 64-entry LRU cache keyed by `(defaultAppEtag, pluginsSha1)` across both `GET /:halftoken/app.html` and `sync` `appEtag`, keeping wikis automatically up to date with future server/core/`sw.js` upgrades while preserving user-installed plugins.
  - Added Admin UI plugin count/size display and `resetapp`/`resetallapps` cleanup for `wiki_plugins`.
- **Improved Plugin Upload Error Handling & Compatibility:**
  - Updated `uploadAppWiki()` in `plugins/tiddlypwa/main.js` to use `op: "uploadplugins"` by default (falling back to `op: "uploadapp"` on `400 EPROTO` from older servers), refresh the Service Worker cache via `{ cache: 'reload' }`, and surface clear `Upload failed:` messages, `logger.alert` notifications, and actionable `EFORBIDDEN`/`ETOOLARGE` hints.

## [0.7.0] - 2026-11-28

### Changed

- **Control Panel Settings Redesign (`$:/ControlPanel` -> `Storage and Sync`):**
  - Consolidated 9 sub-tabs into 6 task-oriented tabs: **Sync**, **Devices**, **Security & Lock**, **Notifications & App**, **Capture & Share**, and **Storage & Trash** (`config-sync`, `config-devices`, `config-crypto`, `config-push`, `config-capture`, `config-storage`).
  - Folded unresolved conflicts into the top of **Sync** (`openConflictsView()` routes to `config-sync`), device QR pairing into **Devices**, App Icon Badge + Keep Screen Awake into **Notifications & App**, and Trash into **Storage & Trash**.
  - Replaced internal version/crypto jargon with plain user-first descriptions, conditional attention banners, and native `<details>` progressive disclosure for advanced and destructive settings.
  - Added responsive light/dark palette-aware card, status pill, form grid, disclosure, and Trash widget styles with `>= 44px` mobile touch targets in `plugins/tiddlypwa/style.css`.
- **v2 Encryption Default & Streamlined Security Settings:**
  - Newly initialized wikis (`fresh` / `localonly` / offline) now default to v2 wrapped-key encryption automatically and upload their initial key envelope during first sync.
  - Hid v1-only fields (Encryption Format, Wiki Salt, upgrade banner, and extra current-passphrase prompt on recovery key creation) when running on v2.
  - Kept **Remember it** available under `Advanced` for trusted devices with plain copy and a prominent **Forget it** banner when active.
- **Required Device Registration (Breaking Change for Legacy Sync Clients):**
  - The sync server now unconditionally requires registered, non-revoked device credentials (`X-TiddlyPWA-Device-Id` / `X-TiddlyPWA-Device-Secret`) for sync, SSE events, push, watcher, share, and key envelope requests, removing the opt-in `device_set_policy` toggle.
  - Clients automatically register their device (deduplicated per server) before sync, SSE connections, and authenticated RPCs.

## [0.6.1] - 2026-11-28

### Fixed

- **Remembered Password Sessions (`deviceMetaKey` & `shareMetaKey`):** Persist and restore `deviceMetaKey` and `shareMetaKey` in IndexedDB remembered sessions, ensure device registration runs before `device_rename`, and show an actionable notice when an older pre-v0.6.0 remembered session needs a one-time passphrase/QR re-unlock to upgrade its session keys.

## [0.6.0] - 2026-11-28

### Upgrade Notes (Breaking-Free from v0.5.x / v0.6.x)

- **Automatic SQLite Migration (v6 -> v7)**: Starting the server against an existing `user_version = 6` database atomically adds `wikis.require_device_auth INTEGER NOT NULL DEFAULT 0`, `wiki_devices`, and `shared_tiddlers` while preserving all existing wikis, tiddlers, soft-delete trash payloads, and push subscriptions.
- **Backwards-Compatible Device Auth**: `wikis.require_device_auth` defaults to `0` so existing browsers continue syncing seamlessly until paired devices are registered and the user opts into strict device enforcement.

### Added

- **Soft-Delete Trash & Recovery**:
  - Soft-deleted tiddlers retain encrypted metadata/body payloads (`retainPayload`) for 30 days (with a 512 KiB binary cap) before daily scheduler stripping (`stripExpiredTrashPayloads`), while preserving tombstone sync semantics.
  - New **Trash** Control Panel tab (`plugins/tiddlypwa/config-trash.tid`, `plugins/tiddlypwa/trash_widget.js`) with search, one-click restore, two-step permanent purge, and empty trash.
- **Hardened WebAuthn PRF (`prfSlots[]`), Auto-Lock & Privacy Veil**:
  - Multi-device passkey wrapping via `keyEnvelope.prfSlots[]` with client-encrypted passkey labels, slot management UI, and zero-knowledge validation on the server.
  - Configurable inactivity and visibility Auto-Lock (`plugins/tiddlypwa/vault_lock.js`) with instant Privacy Veil (`tiddlypwa-veiled`), encrypted draft survival across reloads, cross-tab lock broadcast, and full in-memory key zeroization (`lockVault()`).
- **Instant Startup, Wake Lock, App Badging & Mobile Conflict Triage**:
  - Cached startup splash, keepalive sync on backgrounding, Screen Wake Lock (`plugins/tiddlypwa/wake_lock.js`) for bulk syncs and exports, and App Badging (`plugins/tiddlypwa/badge.js`) for unsynced and conflict counts.
  - Responsive mobile-friendly conflict diff and triage controls (`plugins/tiddlypwa/diff_widget.js`).
- **OS Capture, Virtual Manifest, Share Target v2 & Pre-Boot Scratchpad**:
  - Virtual per-wiki `manifest.webmanifest` served with Share Target v2, File Handlers, and Shortcuts (`plugins/web-app-manifest/main.js`, `server/app.ts`).
  - OS launch integration (`plugins/tiddlypwa/os-launch.js`), `#clipz=` URL clipper, and opt-in pre-boot Quick Capture scratchpad backed by the `tiddlypwa-capture` IndexedDB store (`plugins/tiddlypwa/capture_store.js`, `plugins/tiddlypwa/config-capture.tid`) that auto-encrypts and ingests staged captures on unlock.
- **Paired Device Registry & Remote Revocation (SQLite v7)**:
  - Per-device credentials (`X-TiddlyPWA-Device-Id`, `X-TiddlyPWA-Device-Secret`), `deviceMetaKey` (HKDF `'tiddly.pwa.devices'`) encrypted device labels, `device_register` / `device_list` / `device_rename` / `device_revoke` / `device_set_policy` RPCs, and the **Devices** Control Panel tab (`plugins/tiddlypwa/config-devices.tid`).
  - Revoking a device immediately disconnects its SSE stream, deletes its linked Web Push subscription, and rejects subsequent sync/RPC/SSE requests with `403 EDEVICEREVOKED`.
- **Zero-Knowledge Single-Tiddler Read-Only Sharing**:
  - Client-side snapshot sanitizer and AES-GCM-256 encryption with fragment-only keys (`#k=`), AAD bound to `tiddlypwa:share:v1:<shareId>`, `shareMetaKey` (HKDF `'tiddly.pwa.shares'`) owner metadata encryption, 4 MiB ciphertext cap, and ViewToolbar **Share Encrypted Link** dialog (`plugins/tiddlypwa/share_link.js`, `plugins/tiddlypwa/share-button.tid`, `plugins/tiddlypwa/share-dialog.tid`).
  - Public standalone viewer (`GET /s/:shareId`) with strict hash-pinned CSP, `#k=` fragment scrubbing before fetch, one-time click gate for `max_views = 1`, opaque-origin `<iframe sandbox="">` rendering, per-IP rate limiting, atomic burn-after-read (`GET /api/shares/:shareId`), and Service Worker bypass for `/s/` and `/api/shares/`.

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
