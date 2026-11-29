# Synchronization Protocol & Real-Time Engine

TiddlyPWA uses an incremental, delta-based synchronization protocol over HTTP with Optimistic Concurrency Control (OCC), keyset-paginated JSON streaming, and real-time push notifications delivered via Server-Sent Events (SSE).

---

## 1. Network Endpoint Overview

JSON-RPC API interactions flow through `/tid.dly` (or `/:halftoken/tid.dly`), while real-time Server-Sent Events (SSE) notifications stream over `/api/events` (prefixed by `BASE_PATH` when configured):

| Route                   | Method                   | Purpose                                                                                                                                                                                                                           | Authentication                                                                                            |
| :---------------------- | :----------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- |
| `/tid.dly`              | `POST`                   | JSON-RPC dispatcher (`sync`, `verify_auth`, `get_key_envelope`, `update_key_envelope`, `monitor_ticket`, `uploadapp`, `list`, `create`, `delete`, `reauth`, `resetapp`, `resetallapps`, `push_*`, `sync_schedules`, `*_watchers`) | Wiki token + `authcode`, or Admin Argon2 `atoken` (optional `X-Client-Id` header for echo tagging)        |
| `/api/events`           | `GET`, `OPTIONS`         | Real-time Server-Sent Events (SSE) zero-knowledge push stream                                                                                                                                                                     | HTTP headers only: `X-TiddlyPWA-Token` or `X-TiddlyPWA-Halftoken` + `X-TiddlyPWA-Authcode`, `X-Client-Id` |
| `/tid.dly?op=monitor`   | `GET`                    | Legacy compatibility SSE notification stream                                                                                                                                                                                      | Single-use `ticket`, `halftoken` + `authcode`, or `token`                                                 |
| `/:halftoken/:filename` | `GET`, `HEAD`, `OPTIONS` | Serves compiled wiki HTML bundles (`app.html`), service workers (`sw.js`), and `bootstrap.json`                                                                                                                                   | Public / Token-prefix scoped                                                                              |
| `/healthz`              | `GET`, `HEAD`            | Database liveness probe returning `{ "ok": true }` (HTTP 200) or `{ "ok": false }` (HTTP 503)                                                                                                                                     | Unauthenticated                                                                                           |
| `/`                     | `GET`, `HEAD`            | Self-hosted Web Admin Control Panel                                                                                                                                                                                               | Admin password (submitted via `POST /tid.dly`)                                                            |

---

## 2. Complete Sync Transaction Sequence

The following sequence illustrates a client updating tiddlers, transmitting deltas, receiving keyset-streamed remote updates, pushing a zero-knowledge SSE wake-up to peer devices, and propagating updates to sibling tabs via `BroadcastChannel`:

```mermaid
sequenceDiagram
    autonumber
    actor Alice as Alice (Device A)
    participant AdaptorA as PWAStorage (Device A)
    participant Server as Sync Server (app.ts)
    participant DB as SQLiteDatastore (node:sqlite)
    participant SSE as SseBroker (/api/events)
    participant LeaderB as PWAStorage (Device B Leader)
    participant FollowerB as PWAStorage (Device B Tab 2)
    actor Bob as Bob (Device B)

    Alice->>AdaptorA: Edits Tiddler "ProjectNotes"
    AdaptorA->>AdaptorA: AES-GCM Encrypt & Write to IndexedDB
    Note over AdaptorA: Debounce backgroundSync (1000ms)

    AdaptorA->>Server: POST /tid.dly (X-Client-Id: "clientA") { op: "sync", lastSync, clientChanges }
    Server->>Server: Validate Clock Skew (abs(now - server_now) <= 60s)
    Server->>Server: Constant-Time Verify authcode == wiki.authcode

    rect rgb(240, 248, 255)
        Note over Server,DB: BEGIN IMMEDIATE Atomic Transaction
        Server->>DB: Record snapshotMaxMtime & tombstoneHorizon
        Server->>DB: OCC Upsert clientChanges (WHERE mtime <= baseMtime)
        Server->>DB: Collect conflicts, successes, preWriteRows & pendingPatches
    end

    loop Keyset Streaming (PAGE_SIZE = 16, mtime <= snapshotMaxMtime)
        Server->>DB: tiddlersChangedPage(token, cursorMtime, cursorThash, snapshotMaxMtime, 16)
        DB-->>Server: Return page ordered by (mtime ASC, thash ASC)
        Server-->>AdaptorA: Stream JSON chunk
    end

    Server-->>AdaptorA: Close Stream + x-server-time header (conflicts, successes, pendingPatches)
    Server->>SSE: sseBroker.notify(wikiToken, "clientA")
    SSE-->>LeaderB: event: sync / data: {"rev":N,"origin":"clientA"}

    AdaptorA->>AdaptorA: Evaluate Conflicts & Update IDB
    AdaptorA->>Alice: Display Save Success

    Note over LeaderB: Ignore if origin === clientId; coalesce rapid ticks (250ms)
    LeaderB->>Server: POST /tid.dly (X-Client-Id: "clientB") { op: "sync", lastSync, clientChanges: [] }
    Server-->>LeaderB: HTTP 200 Stream {"serverChanges": [ encrypted "ProjectNotes" ]}
    LeaderB->>LeaderB: Decrypt & Update IDB + Wiki Runtime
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

### 3.1 `op: "sync"` (Delta Synchronization)

#### Request Payload Schema

```typescript
interface SyncRequest {
	tiddlypwa: 1;
	op: 'sync';
	token: string; // 32-byte URL-safe Base64 wiki token
	browserToken: string; // Ephemeral 12-byte CSPRNG string for echo suppression
	authcode: string; // HMAC-SHA-256(token, mackey) encoded in Base64
	salt?: string; // Client salt (stored atomically on first sync)
	now: string; // ISO 8601 client timestamp (clock check)
	lastSync: string; // ISO 8601 timestamp of last successful sync
	ackPatches?: string[]; // Optional list (<= 500) of watcher patch IDs applied by client
	clientChanges: Array<{
		thash: string; // Base64 keyed HMAC title hash (1..64 decoded bytes, unique per batch)
		iv?: string | null; // Base64 96-bit AES-GCM nonce for metadata
		ct?: string | null; // Base64 AES-GCM ciphertext of metadata
		sbiv?: string | null; // Base64 96-bit AES-GCM nonce for separate body
		sbct?: string | null; // Base64 AES-GCM ciphertext of separate body
		mtime: string; // ISO 8601 modification timestamp
		baseMtime?: string | null; // Server mtime this edit was branched from (null = new tiddler)
		deleted?: boolean; // True if tiddler was deleted
	}>;
}
```

#### Protocol Validations & Bounds

1. **Clock Skew Check**:
   $$\left|\text{Date}(\text{now}) - \text{Date}(\text{server\_time})\right| \le 60,000\text{ ms}$$
   If exceeded, the server returns `{ error: "ETIMESYNC" }` with HTTP status `400`.
2. **Authcode Integrity Check**:
   If the wiki record already has an `authcode` registered, the incoming `authcode` must match using constant-time comparison (`SHA-256` + `timingSafeEqual`). Mismatch returns `{ error: "EAUTH" }` with HTTP status `401`. On first sync, `authcode` and `salt` are bound atomically inside the `BEGIN IMMEDIATE` transaction.
3. **Batch Bounds**:
   - Maximum `5,000` items in `clientChanges` (`MAX_SYNC_CHANGES`), with duplicate `thash` entries rejected (`400 EPROTO`).
   - Maximum `50 MiB` total decoded binary payload (`MAX_SYNC_DECODED_BYTES`; returns `413 ETOOLARGE`).
4. **Session Filtering**:
   Tiddlers matching `$:/StoryList` are omitted from `clientChanges` by the client, preventing multi-tab open story fighting.
5. **Tombstone Horizon Reset**:
   If `lastSync > 0` and `lastSync < wiki.tombstone_horizon` (meaning server tombstones older than 90 days have been pruned since this client last synced), the server sets `tombstoneReset: true` and streams from `mtime = 0` so the client can reconcile missing deletions cleanly.

#### Keyset-Paginated Response Stream Format

After committing the `BEGIN IMMEDIATE` write transaction, the server streams `serverChanges` in keyset-paginated batches of `16` rows (`tiddlersChangedPage`, ordered by `mtime ASC, thash ASC`, bounded by `snapshotMaxMtime`) using `streamsponse`. Keyset pagination avoids `OFFSET` scan degradation and prevents holding an entire wiki delta in RAM.

The response includes `x-server-time` (ISO 8601, exposed via `Access-Control-Expose-Headers`) and streams:

```json
{
	"appEtag": "\"W5v...-b\"",
	"serverChanges": [
		{
			"thash": "dGVzdA==",
			"iv": "...",
			"ct": "...",
			"sbiv": null,
			"sbct": null,
			"mtime": "2026-09-21T18:00:00.000Z",
			"deleted": false
		}
	],
	"tombstoneReset": false,
	"conflicts": ["..."],
	"successes": [{ "thash": "...", "mtime": "2026-09-21T18:00:01.000Z" }],
	"pendingPatches": [{ "patchId": "...", "watcherId": "...", "patch": {}, "createdAt": 1760000000000 }],
	"keyEnvelope": {
		"version": 2,
		"kdf": { "alg": "argon2id", "m": 131072, "t": 2, "p": 1 },
		"passphraseSlot": { "...": "..." }
	},
	"keyEnvelopeVersion": 1
}
```

(Optional trailer keys `tombstoneReset`, `conflicts`, `successes`, `pendingPatches`, and `keyEnvelope`/`keyEnvelopeVersion` are emitted only when non-empty/present.)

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

### 3.3 `op: "uploadplugins"` (Server-Side Plugin Composition)

Enabled by default (`ALLOW_PLUGIN_UPLOAD=true`; set `ALLOW_PLUGIN_UPLOAD=false` to lock down with `403 { "error": "EFORBIDDEN" }`). Allows an authenticated wiki device to upload user-installed TiddlyWiki plugins, themes, languages, JS modules, or parser rules without replacing the entire `app.html` / `sw.js` bundle:

```typescript
interface UploadPluginsRequest {
	tiddlypwa: 1;
	op: 'uploadplugins';
	token: string;
	authcode: string;
	browserToken?: string;
	plugins: Array<Record<string, string>>;
}
```

- **Validation & Protection**: Requires valid `authcode` and active device credentials (`X-TiddlyPWA-Device-Id` / `X-TiddlyPWA-Device-Secret`). Rejects protected core/built-in titles (`$:/core`, `$:/plugins/mblackman/*`, `$:/plugins/valpackett/*`, `$:/library/sjcl.js`), drafts, `$:/temp/*`, malformed JSON plugins, >100 items, >10 MiB per plugin, or >25 MiB total. Unmodified stock tiddlers matching `server/default_app/app.html` are deduplicated so they keep receiving server updates.
- **Storage & Composition**: Compresses canonical plugin JSON with Brotli in `wiki_plugins`, clears any legacy `wikifiles` override for the wiki, and dynamically injects the stored plugins into the latest `server/default_app/app.html` (cached in an in-memory LRU cache keyed by `(defaultAppEtag, pluginsSha1)`).
- **Response**:
  ```json
  { "urlprefix": "a1b2c3d4e5f6g7h8i9j0k/", "etag": "\"...-b\"", "pluginCount": 1 }
  ```

---

### 3.4 `op: "uploadapp"` (Custom App HTML & Service Worker Upload)

> [!IMPORTANT]
> **Locked Down by Default**: `op: "uploadapp"` returns HTTP `403 { "error": "EFORBIDDEN" }` unless the server is started with `ALLOW_CUSTOM_APP_UPLOAD=true`. Most deployments should rely on the server's pre-compressed default build (`server/default_app/`).

When explicitly enabled, allows a running wiki to upload an updated `app.html` and/or `sw.js`:

```typescript
interface UploadAppRequest {
	tiddlypwa: 1;
	op: 'uploadapp';
	token: string;
	authcode: string;
	browserToken: string;
	files: {
		'app.html'?: { body: string; ctype: string };
		'sw.js'?: { body: string; ctype: string };
	};
}
```

- **Allowlist & Size Limits**: Only `app.html` and `sw.js` are accepted (`ALLOWED_APP_FILENAMES`, server enforces canonical `Content-Type`). Each file is capped at `25 MiB` and total upload at `50 MiB`.
- **Compression & Deduplication**:
  - Computes the SHA-1 digest of each file body as its ETag.
  - Compresses new files asynchronously using native `node:zlib` `brotliCompress` (quality `8`) and stores them in the deduplicated `files` table.
  - Associates each file with the wiki in `wikifiles`.
- **Response**:
  ```json
  { "urlprefix": "a1b2c3d4e5f6g7h8i9j0k/" }
  ```
  Returns the 21-character prefix (half the token length) where the application is accessible.

---

### 3.5 Administrative Endpoints (`list`, `create`, `delete`, `reauth`, `resetapp`, `resetallapps`)

Administrative operations require `atoken`, which is verified inside a zero-permission Deno Worker (`server/argon_worker.ts`) against `ADMIN_PASSWORD_HASH` and `ADMIN_PASSWORD_SALT`.

- **Rate Limiting & Saturation Guards**:
  - Per-IP limit: `5` failed admin attempts per `60s` (`ADMIN_RATE_LIMIT_MAX`, capped at `4096` tracked IP keys).
  - Global limit: `30` failed admin attempts per `60s` (`ADMIN_GLOBAL_RATE_LIMIT_MAX`).
  - Concurrency cap: max `4` simultaneous Argon2 verification workers (`ADMIN_VERIFY_MAX_INFLIGHT`); excess requests receive `429 ERATELIMIT` with `Retry-After: 1`.
  - Proxy headers (`X-Forwarded-For` rightmost entry, `X-Real-IP`, `CF-Connecting-IP`) are consulted **only** when `TRUST_PROXY=true`; otherwise the direct socket remote address is used.

```typescript
// Create a new wiki
POST /tid.dly
{ "tiddlypwa": 1, "op": "create", "atoken": "...", "note": "Personal Journal" }
// Response: HTTP 201 { "token": "<32-byte-urlsafe-base64>" }

// List all hosted wikis (omits raw authcode; exposes hasAuthcode boolean)
POST /tid.dly
{ "tiddlypwa": 1, "op": "list", "atoken": "..." }
// Response: HTTP 200 { "wikis": [ { "token": "...", "hasAuthcode": true, "note": "...", "salt": "...", "tidsize": 1048576, "appsize": 2097152 } ] }

// Delete a wiki and cascade-delete all encrypted rows, subscriptions, watchers, and schedules
POST /tid.dly
{ "tiddlypwa": 1, "op": "delete", "atoken": "...", "token": "..." }

// Clear authcode, salt, watcher_pubkey, and watcher_modules to allow re-pairing
POST /tid.dly
{ "tiddlypwa": 1, "op": "reauth", "atoken": "...", "token": "..." }

// Dissociate custom app files for one wiki (or all wikis) so they fall back to server/default_app/
POST /tid.dly
{ "tiddlypwa": 1, "op": "resetapp", "atoken": "...", "token": "..." }
POST /tid.dly
{ "tiddlypwa": 1, "op": "resetallapps", "atoken": "..." }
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
2. **On Committed Write** (`handleSync` when writes occur, `handleUploadApp`, or `handleUpdateKeyEnvelope`):
   The server extracts `X-Client-Id` (falling back to `browserToken`) and calls `sseBroker.notify(wikiToken, origin)`, pushing:
   ```text
   event: sync
   data: {"rev":43,"origin":"<clientId>"}
   ```
3. **Keepalive Heartbeats**: Every 25 seconds, the broker writes `: keepalive\n\n` SSE comments to keep idle connections alive through reverse proxies and NAT gateways.
4. **Connection Caps**: Enforced per wiki (`MAX_SSE_PER_WIKI`, default `16`) and globally (`MAX_SSE_TOTAL`, default `512`). Exceeding either cap returns HTTP `429 { "error": "ERATELIMIT" }` with `Retry-After: 5`.
5. **Cleanup & Graceful Shutdown**: Client disconnects (`req.signal` abort or stream `cancel()`) immediately remove the subscriber and clear its heartbeat timer. On `SIGTERM`/`SIGINT`, `app.shutdown()` invokes `sseBroker.closeAll()` to immediately close all active streams and clear all timers so the server drains cleanly.

> [!NOTE]
> The legacy `GET /tid.dly?op=monitor` endpoint remains available for backwards compatibility with older clients, but modern clients connect exclusively to `GET /api/events`.

---

## 5. Multi-Tab Browser Coordination

Running multiple tabs of the same wiki concurrently presents two primary hazards:

1. **Network Thundering Herd**: Multiple tabs simultaneously hitting `/tid.dly` to sync identical changes.
2. **Duplicate Real-Time Streams**: Multiple tabs maintaining redundant SSE connections.

TiddlyPWA coordinates tabs using `TabCoordinator` and `SseClient` in [`plugins/tiddlypwa/tab_coord.js`](../../plugins/tiddlypwa/tab_coord.js), wired into [`plugins/tiddlypwa/main.js`](../../plugins/tiddlypwa/main.js).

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
