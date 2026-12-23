# Synchronization Protocol & Real-Time Engine

TiddlyPWA uses Sync v2, an incremental, sequence-based synchronization protocol over HTTP with Optimistic Concurrency Control (`baseSeq`), bounded chunked pushes, resumable paged pulls (`server_seq`), and real-time push notifications delivered via Server-Sent Events (SSE).

---

## 1. Network Endpoint Overview

JSON-RPC API interactions flow through `/tid.dly` (or `/:halftoken/tid.dly`), while real-time Server-Sent Events (SSE) notifications stream over `/api/events` (prefixed by `BASE_PATH` when configured):

| Route                                                      | Method                   | Purpose                                                                                                                                                                                                                                                                          | Authentication                                                                                            |
| :--------------------------------------------------------- | :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- |
| `/tid.dly`                                                 | `POST`                   | JSON-RPC dispatcher (`sync_push`, `sync_pull`, `get_tiddlers`, `verify_auth`, `get_key_envelope`, `update_key_envelope`, `device_*`, `create_pairing_ticket`, `share_*`, `list`, `create`, `delete`, `reauth`, `admin_pairing_ticket`, `push_*`, `sync_schedules`, `*_watchers`) | Wiki token + `authcode` + Device headers, or Admin Argon2 `atoken` (optional `X-Client-Id` echo tag)      |
| `/api/events`                                              | `GET`, `OPTIONS`         | Real-time Server-Sent Events (SSE) zero-knowledge push stream                                                                                                                                                                                                                    | HTTP headers only: `X-TiddlyPWA-Token` or `X-TiddlyPWA-Halftoken` + `X-TiddlyPWA-Authcode`, `X-Client-Id` |
| `/:halftoken/:filename` (or `/:filename` on custom domain) | `GET`, `HEAD`, `OPTIONS` | Serves pre-compressed wiki HTML bundles (`app.html`), service workers (`sw.js`), `manifest.webmanifest`, and `bootstrap.json` (which includes `endpoint` and `halftoken`)                                                                                                        | Public / Token-prefix or custom-domain scoped                                                             |
| `/s/:shareId`                                              | `GET`                    | Standalone encrypted read-only share viewer HTML                                                                                                                                                                                                                                 | Fragment key `#k=...` (never sent to server)                                                              |
| `/healthz`                                                 | `GET`, `HEAD`            | Database liveness probe returning `{ "ok": true }` (HTTP 200) or `{ "ok": false }` (HTTP 503)                                                                                                                                                                                    | Unauthenticated                                                                                           |
| `/`                                                        | `GET`, `HEAD`            | Self-hosted Web Admin Control Panel                                                                                                                                                                                                                                              | Admin password (submitted via `POST /tid.dly`)                                                            |

---

## 2. Complete Sync Transaction Sequence

The following sequence illustrates a client updating tiddlers, pushing bounded batches via `sync_push`, receiving paged updates via `sync_pull`, pushing a zero-knowledge SSE wake-up to peer devices, and propagating updates to sibling tabs via `BroadcastChannel`:

```mermaid
sequenceDiagram
    autonumber
    actor Alice as Alice (Device A)
    participant AdaptorA as PWAStorage (Device A)
    participant Server as Sync Server (routes/sync.ts)
    participant DB as SQLiteDatastore (node:sqlite)
    participant SSE as SseBroker (/api/events)
    participant LeaderB as PWAStorage (Device B Leader)
    participant FollowerB as PWAStorage (Device B Tab 2)
    actor Bob as Bob (Device B)

    Alice->>AdaptorA: Edits Tiddler "ProjectNotes"
    AdaptorA->>AdaptorA: AES-GCM Encrypt & Write to IDB (dirty = 1)
    Note over AdaptorA: Debounce backgroundSync (1000ms)

    AdaptorA->>Server: POST /tid.dly (X-Client-Id: "clientA") { op: "sync_push", changes }
    Server->>Server: Constant-Time Verify authcode + Device Auth

    rect rgb(240, 248, 255)
        Note over Server,DB: BEGIN IMMEDIATE Atomic Transaction
        Server->>DB: OCC Upsert changes (WHERE server_seq <= baseSeq)
        Server->>DB: Increment wikis.next_seq & assign server_seq
        Server->>DB: Collect committed[] & conflicts[]
    end

    Server-->>AdaptorA: HTTP 200 { committed, conflicts, headSeq }
    Server->>SSE: sseBroker.notify(wikiToken, "clientA")
    SSE-->>LeaderB: event: sync / data: {"rev":N,"origin":"clientA"}

    AdaptorA->>AdaptorA: Clear dirty = 0, advance syncedSeq, resolve conflicts
    AdaptorA->>Alice: Display Save Success

    Note over LeaderB: Ignore if origin === clientId; coalesce rapid ticks (250ms)
    loop Resumable Paged Pull (until !hasMore)
        LeaderB->>Server: POST /tid.dly (X-Client-Id: "clientB") { op: "sync_pull", sinceSeq }
        Server->>DB: tiddlersChangedSinceSeq(token, sinceSeq, headSeq, limit)
        Server-->>LeaderB: HTTP 200 { changes, nextSeq, hasMore, headSeq }
        LeaderB->>LeaderB: Decrypt & Commit IDB Page + Persist lastSeq = nextSeq
    end
    LeaderB->>FollowerB: BroadcastChannel("tiddlypwa:<wikiId>") { type: "tiddlers-updated", titles: ["ProjectNotes"] }
    FollowerB->>FollowerB: Reload from local IndexedDB (no network fetch)
    LeaderB->>Bob: Refresh Tiddler in View
```

---

## 3. JSON-RPC Protocol Reference (`POST /tid.dly`)

Every POST request must supply:

- `Content-Type: application/json`
- Root discriminator: `tiddlypwa: 1`
- Request body bounded by `MAX_BODY_BYTES` (default `64 MiB`; returns `413 ETOOLARGE` if exceeded).

### 3.1 Sync v2 Protocol (`op: "sync_push"`, `op: "sync_pull"`, `op: "get_tiddlers"`)

Sync v2 replaces legacy clock-skew-sensitive `op: "sync"` (retired with `400 EPROTO`) with three bounded, resumable JSON-RPC endpoints backed by monotonic per-wiki `server_seq` integers in SQLite v10:

1. **`op: "sync_push"`** (Chunked Outbound Push):
   - Client slices dirty tiddlers from IndexedDB `by_dirty` index into sequential batches bounded by `<= 250` items and `<= 8 MiB` decoded payload (`src/client/sync/sync-engine.ts`).
   - Each item carries `baseSeq` (`null` for newly created tiddlers, or the last synced `server_seq` integer) for clock-independent OCC inside `BEGIN IMMEDIATE`.
   - Returns `{ committed: [{ thash, mtime, serverSeq }], conflicts: [{ thash, serverRow }], headSeq }`. Committed items immediately clear `dirty = 0` and advance `syncedSeq` in IDB.
2. **`op: "sync_pull"`** (Bounded Paged Inbound Pull):
   - Client sends `{ sinceSeq, limit (default 200), maxBytes (default 8 MiB), includeBlobs }`.
   - Returns `{ appEtag, headSeq, nextSeq, hasMore, resetRequired, snapshotSeq?, liveThashes?, changes[], pendingPatches?, keyEnvelope?, keyEnvelopeVersion? }`.
   - Each page advances and persists `syncserver.lastSeq` immediately in IDB so interrupted pulls resume cleanly without re-downloading prior pages.
   - If `sinceSeq > 0 && sinceSeq < wiki.min_retained_seq`, the server returns `resetRequired: true` with `snapshotSeq` and `liveThashes` so the client reconciles pruned tombstones without racing concurrent writes.
3. **`op: "get_tiddlers"`** (Targeted Binary Hydration):
   - Fetches up to `50` specific `thashes` with full encrypted `sbiv`/`sbct` binary bodies on demand (used when hydrating evicted blobs or conflict snapshots).

_(Legacy `op: "sync"`, `op: "uploadplugins"`, `op: "uploadapp"`, `op: "monitor_ticket"`, and `GET /tid.dly?op=monitor` have been retired and return `400 EPROTO` or `410 Gone`.)_

---

### 3.2 `op: "verify_auth"`, `"get_key_envelope"` & `"update_key_envelope"`

- **`verify_auth`**: Allows a freshly paired client (e.g., unlocking via `#key=...`) to verify its derived `authcode` against the server without mutating state:
  ```json
  POST /tid.dly
  { "tiddlypwa": 1, "op": "verify_auth", "token": "...", "authcode": "..." }
  // Response: HTTP 200 { "ok": true, "hasAuthcode": true } (or 401 EAUTH)
  ```
- **`get_key_envelope`**: Returns the wiki's current `{ keyEnvelope, keyEnvelopeVersion }` (requires `token` + `authcode`).
- **`update_key_envelope`**: Atomically updates the v2 DEK/KEK `keyEnvelope` using Optimistic Concurrency Control on `expectedVersion` (requires `token`, `authcode`, `keyEnvelope`, `expectedVersion`; optional `X-Client-Id` / `browserToken` for SSE echo tagging). Returns `200 { ok: true, keyEnvelopeVersion }` on success or `409 { error: "ECONFLICT", keyEnvelope, keyEnvelopeVersion }` if another device rotated concurrently. See [Cryptography & Security](cryptography.md#23-zero-knowledge-in-place-v1---v2-migration--passphrase-rotation).

---

### 3.3 Base Wiki Template Seeding (`get_wiki_seed` / `consume_wiki_seed`)

Server-side `op: "uploadplugins"` and `op: "uploadapp"` have been retired (`400 EPROTO`). User plugins are stored encrypted client-side in `tiddlypwa-plugins:<scope>` and loaded at pre-boot by `src/client/entries/preboot.ts`, while `app.html` and `sw.js` are served from the clean empty TW5 `server/default_app/` bundle.

When a new wiki is created with a base template (selected from the Admin Console template library or configured via `BASE_TEMPLATE_PATH`), its sanitized seed snapshot is stored in `wiki_pending_seeds` and advertised via `bootstrap.json` (`hasPendingSeed: true`) only while `state === "fresh"`. On first unlock, the browser fetches the seed via authenticated PoP RPC `op: "get_wiki_seed"`, encrypts and stores all starter tiddlers and plugins locally, and purges the server-side pending seed via `op: "consume_wiki_seed"`.

---

### 3.4 Administrative Endpoints (`list`, `create`, `delete`, `reauth`, `admin_pairing_ticket`, `admin_update_domain`, `admin_template_*`)

Administrative operations require `atoken`, which is verified inside a zero-permission Deno Worker (`server/argon_worker.ts`) against `ADMIN_PASSWORD_HASH` and `ADMIN_PASSWORD_SALT`.

- **Rate Limiting & Saturation Guards**:
  - Per-IP limit: `5` failed admin attempts per `60s` (`ADMIN_RATE_LIMIT_MAX`, capped at `4096` tracked IP keys).
  - Global limit: `30` failed admin attempts per `60s` (`ADMIN_GLOBAL_RATE_LIMIT_MAX`).
  - Concurrency cap: max `4` simultaneous Argon2 verification workers (`ADMIN_VERIFY_MAX_INFLIGHT`); excess requests receive `429 ERATELIMIT` with `Retry-After: 1`.
  - Proxy headers (`X-Forwarded-For` Nth-from-right entry via `TRUST_PROXY_HOPS`, RFC 7239 `Forwarded`, `X-Real-IP`, `CF-Connecting-IP`) are consulted **only** when `TRUST_PROXY=true`; otherwise the direct socket remote address is used.
  - Admin endpoints and the Admin UI are always blocked (`404`) on notebook custom domains and, when `ADMIN_HOST` is set, restricted strictly to that host.

```typescript
// Create a new wiki
POST /tid.dly
{ "tiddlypwa": 1, "op": "create", "atoken": "...", "note": "Personal Journal" }
// Response: HTTP 201 { "token": "<32-byte-urlsafe-base64>" }

// List all hosted wikis (omits raw authcode; exposes hasAuthcode boolean)
POST /tid.dly
{ "tiddlypwa": 1, "op": "list", "atoken": "..." }
// Response: HTTP 200 { "wikis": [ { "token": "...", "hasAuthcode": true, "note": "...", "salt": "...", "tidsize": 1048576 } ] }

// Delete a wiki and cascade-delete all encrypted rows, devices, shares, subscriptions, watchers, and schedules
POST /tid.dly
{ "tiddlypwa": 1, "op": "delete", "atoken": "...", "token": "..." }

// Clear authcode, salt, watcher_pubkey, and watcher_modules to allow re-pairing
POST /tid.dly
{ "tiddlypwa": 1, "op": "reauth", "atoken": "...", "token": "..." }

// Mint a single-use break-glass pairing ticket for enrolling a new device
POST /tid.dly
{ "tiddlypwa": 1, "op": "admin_pairing_ticket", "atoken": "...", "token": "..." }
```

### 3.5 Push Notification & Watcher Endpoints

Authenticated with wiki `token` + `authcode`:

- `push_info`, `push_subscribe`, `push_unsubscribe`, `push_test`
- `sync_schedules` (Tier 2 & Tier 3 encrypted schedules)
- `sync_watchers`, `list_watchers`, `run_watcher` (Tier 1 Ed25519-signed server watchers)

See [Web Push Notifications](push-notifications.md) for payload contracts and security controls.

---

## 4. Real-Time Push Mechanism (Server-Sent Events)

### 4.1 Header-Authenticated Streaming Endpoint (`GET /api/events`)

Clients initiate a persistent SSE stream via `GET <basePath>/api/events` (with `OPTIONS /api/events` supported for CORS preflight) using `fetch()` streaming and `AbortController` rather than the browser `EventSource` API. Using `fetch()` allows credentials to travel strictly in HTTP headers instead of URL query strings that could leak into reverse-proxy logs or browser history.

- **Accepted Authentication Headers**:
  - `X-TiddlyPWA-Token` + optional `X-TiddlyPWA-Authcode` (required once `wiki.authcode` is bound; verified with constant-time comparison).
  - Or `X-TiddlyPWA-Halftoken` (21+ Base64URL prefix) + `X-TiddlyPWA-Authcode` (preferred after initial sync so the full sync token is not sent on SSE reconnects).
  - Optional `X-Client-Id` header (up to 128 characters) identifying the client instance for echo suppression.
- **Query-String Credential Rejection**: If the URL query string contains `token`, `authcode`, `halftoken`, or `ticket`, the server immediately rejects the request with HTTP `400 { "error": "EPROTO" }`. Missing or invalid headers return HTTP `401 { "error": "EAUTH" }`.
- **Reverse-Proxy Headers**: Successful responses include:
  - `Content-Type: text/event-stream; charset=utf-8`
  - `Cache-Control: no-cache, no-transform`
  - `X-Accel-Buffering: no`

### 4.2 Zero-Knowledge Wire Frames & Broker Lifecycle (`server/sse.ts`)

`SseBroker` maintains per-wiki subscriber sets and per-wiki monotonic revision counters, emitting strictly zero-knowledge frames that never contain tiddler titles, tags, plaintext, or tokens:

1. **On Connect**:
   ```text
   event: connected
   data: {"rev":42}
   ```
2. **On Committed Write** (`handleSyncPush` when writes occur, or `handleUpdateKeyEnvelope`):
   The server extracts `X-Client-Id` (falling back to `browserToken`) and calls `sseBroker.notify(wikiToken, origin)`, pushing:
   ```text
   event: sync
   data: {"rev":43,"origin":"<clientId>"}
   ```
3. **Keepalive Heartbeats**: Every 25 seconds, the broker writes `: keepalive\n\n` SSE comments to keep idle connections alive through reverse proxies and NAT gateways.
4. **Connection Caps**: Enforced per wiki (`MAX_SSE_PER_WIKI`, default `16`) and globally (`MAX_SSE_TOTAL`, default `512`). Exceeding either cap returns HTTP `429 { "error": "ERATELIMIT" }` with `Retry-After: 5`.
5. **Cleanup & Graceful Shutdown**: Client disconnects (`req.signal` abort or stream `cancel()`) immediately remove the subscriber and clear its heartbeat timer. On `SIGTERM`/`SIGINT`, `app.shutdown()` invokes `sseBroker.closeAll()` to immediately close all active streams and clear all timers so the server drains cleanly.

---

## 5. Multi-Tab Browser Coordination

Running multiple tabs of the same wiki concurrently presents two primary hazards:

1. **Network Thundering Herd**: Multiple tabs simultaneously hitting `/tid.dly` to sync identical changes.
2. **Duplicate Real-Time Streams**: Multiple tabs maintaining redundant SSE connections.

TiddlyPWA coordinates tabs using `TabCoordinator` and `SseClient` in [`src/client/sync/tab-coord.ts`](../../src/client/sync/tab-coord.ts), bundled into [`src/client/entries/main.ts`](../../src/client/entries/main.ts).

### 5.1 Web Locks API (`navigator.locks`)

- **SSE Stream Leader Election (`tiddlypwa-leader:<wikiId>`)**:
  `TabCoordinator.startLeaderLoop(onBecomeLeader, onLoseLeader)` requests an exclusive Web Lock named `tiddlypwa-leader:<wikiId>`. Only the elected leader tab opens the `SseClient` stream; sibling tabs operate as followers (`$:/status/TiddlyPWARealtimeState = "follower"`). If the leader tab closes or crashes, the browser automatically releases its lock and promotes a waiting tab to leader. When `navigator.locks` is unavailable, the tab falls back to immediate local leadership.
- **Sync Serialization (`tiddlypwa-sync:<wikiId>`)**:
  `TabCoordinator.withSyncLock(fn)` wraps `sync(all)` in an exclusive Web Lock named `tiddlypwa-sync:<wikiId>` so only one tab executes network sync at a time. When `navigator.locks` is unavailable, an in-process Promise mutex serializes overlapping calls.

### 5.2 `SseClient` Streaming, Reconnection & Status

- **Streaming & Echo Filtering**: `SseClient` streams `GET /api/events` via `fetch()` + `AbortController`, parsing chunked SSE frames with `parseSseEvents()`. Incoming `sync` frames whose `origin` matches the tab's `clientId` (`browserToken`) are silently dropped so a device never re-pulls its own writes. Remote `sync` frames trigger a debounced incremental pull (250 ms coalescing window).
- **Resilience**: Failed or dropped connections retry with exponential backoff and jitter (1 s base, 30 s max). The client pauses automatically on browser `offline` events, reconnects immediately on `online`, and short-circuits backoff delays on `visibilitychange` when returning to the foreground.
- **Configuration & Status Tiddlers**:
  - `$:/config/TiddlyPWA/RealtimeSync`: Controls live SSE sync (enabled by default; set to `no` to disable).
  - `$:/status/TiddlyPWARealtimeState`: Machine-readable state (`connecting`, `connected`, `disconnected`, `paused`, `disabled`, or `follower`).
  - `$:/status/TiddlyPWARealtime`: Human-readable status text displayed in the Sync Status panel.

### 5.3 Browser-Internal `BroadcastChannel`

Tabs within the same browser origin exchange instant local notifications over `BroadcastChannel('tiddlypwa:<wikiId>')` (with self-echo filtering on `origin` and a security guard that strips/refuses sensitive key fields such as `passphrase`, `password`, `basebits`, `enckeys`, `mackey`, `recoveryKey`, and `key`):

| Event `type`        | Payload Fields                                  | Action Taken by Sibling Tabs                                                                                               |
| :------------------ | :---------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| `tiddlers-updated`  | `titles?: string[]`, `deletedTitles?: string[]` | Queues changed/deleted titles and calls `$tw.syncer.syncFromServer()` to reload straight from IndexedDB (no network fetch) |
| `sync-status`       | `state?: string`, `status?: string`             | Updates follower tab live-sync status indicators without opening a duplicate SSE stream                                    |
| `conflicts-updated` | `origin: string`                                | Refreshes conflict state and banners across open tabs                                                                      |
| `vault-locked`      | `origin: string`                                | Propagates vault lock / session forget state to sibling tabs                                                               |

Auxiliary channels `tiddlypwa-servers:<path>` and `tiddlypwa-session:<path>` continue to mirror sync-server list edits and remembered/biometric session flags across tabs.

---

## 6. Paired Device Authentication, Remote Revocation & Zero-Knowledge Sharing

### 6.1 Device Registry RPCs & `EDEVICEREVOKED` Enforcement

Clients persist a per-browser `deviceId` and `deviceSecret` locally and send `X-TiddlyPWA-Device-Id` and `X-TiddlyPWA-Device-Secret` headers on `POST /tid.dly` sync/RPC calls and `GET /api/events` SSE streams.

- **`device_register`**, **`device_list`**, **`device_rename`**, **`device_revoke`**, **`device_set_policy`**: Authenticated RPC operations on `POST /tid.dly`. Device names are encrypted client-side with `deviceMetaKey`; plaintext `name`/`label` fields are rejected with `400 EPROTO`.
- **Revocation**: `device_revoke` atomically marks the device revoked in SQLite, deletes any linked Web Push subscription, and disconnects active SSE streams for that `deviceId`. Any subsequent sync, RPC, or SSE request from the revoked device receives `403 EDEVICEREVOKED`.

### 6.2 Zero-Knowledge Single-Tiddler Sharing Routes

- **Authenticated RPCs (`POST /tid.dly`)**: `share_create` (enforces 4 MiB ciphertext cap, TTL bounds, active share limit, and rejects plaintext fields), `share_list`, and `share_revoke`.
- **Public Viewer (`GET|HEAD /s/:shareId`)**: Returns a standalone HTML page with a hash-pinned CSP, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and `X-Frame-Options: DENY`. Never consumes a view count; scrubs `#k=` from the URL before fetching ciphertext, requires an explicit click gate when `max_views = 1`, and renders sanitized HTML inside an opaque-origin `<iframe sandbox="">`.
- **Public Ciphertext Fetch (`GET /api/shares/:shareId`)**: Rate-limited per IP and atomically increments `views_used` (deleting the row in the same SQLite transaction when burn-after-read reaches `max_views`, so subsequent requests return `404`). Both `/s/` and `/api/shares/` are excluded from Service Worker caching.
