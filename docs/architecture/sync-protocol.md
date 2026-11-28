# Synchronization Protocol & Real-Time Engine

TiddlyPWA uses an incremental, delta-based synchronization protocol over HTTP with Optimistic Concurrency Control (OCC), keyset-paginated JSON streaming, and real-time push notifications delivered via Server-Sent Events (SSE).

---

## 1. Network Endpoint Overview

All API interactions flow through `/tid.dly` (or `/:halftoken/tid.dly`) using JSON-RPC semantics:

| Route                   | Method                   | Purpose                                                                                                                                                                                | Authentication                                            |
| :---------------------- | :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------- |
| `/tid.dly`              | `POST`                   | JSON-RPC dispatcher (`sync`, `verify_auth`, `monitor_ticket`, `uploadapp`, `list`, `create`, `delete`, `reauth`, `resetapp`, `resetallapps`, `push_*`, `sync_schedules`, `*_watchers`) | Wiki token + `authcode`, or Admin Argon2 `atoken`         |
| `/tid.dly?op=monitor`   | `GET`                    | Real-time Server-Sent Events (SSE) notification stream                                                                                                                                 | Single-use `ticket`, `halftoken` + `authcode`, or `token` |
| `/:halftoken/:filename` | `GET`, `HEAD`, `OPTIONS` | Serves compiled wiki HTML bundles (`app.html`), service workers (`sw.js`), and `bootstrap.json`                                                                                        | Public / Token-prefix scoped                              |
| `/healthz`              | `GET`, `HEAD`            | Database liveness probe returning `{ "ok": true }` (HTTP 200) or `{ "ok": false }` (HTTP 503)                                                                                          | Unauthenticated                                           |
| `/`                     | `GET`, `HEAD`            | Self-hosted Web Admin Control Panel                                                                                                                                                    | Admin password (submitted via `POST /tid.dly`)            |

---

## 2. Complete Sync Transaction Sequence

The following sequence illustrates a client updating tiddlers, transmitting deltas, receiving keyset-streamed remote updates, and triggering real-time notification across peer devices:

```mermaid
sequenceDiagram
    autonumber
    actor Alice as Alice (Client A)
    participant AdaptorA as PWAStorage (Tab A)
    participant Server as Sync Server (app.ts)
    participant DB as SQLiteDatastore (node:sqlite)
    participant SSE as Server-Sent Events Stream
    participant AdaptorB as PWAStorage (Client B / Tab B)
    actor Bob as Bob (Client B)

    Alice->>AdaptorA: Edits Tiddler "ProjectNotes"
    AdaptorA->>AdaptorA: AES-GCM Encrypt & Write to IndexedDB
    Note over AdaptorA: Debounce backgroundSync (1000ms)

    AdaptorA->>Server: POST /tid.dly { op: "sync", token, browserToken: "tokA", lastSync, clientChanges }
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
    Server->>SSE: BroadcastChannel(token).postMessage({ exclude: "tokA" })
    SSE-->>AdaptorB: event: sync\ndata: 1\n\n

    AdaptorA->>AdaptorA: Evaluate Conflicts & Update IDB
    AdaptorA->>Alice: Display Save Success

    AdaptorB->>Server: POST /tid.dly { op: "sync", token, browserToken: "tokB", lastSync, clientChanges: [] }
    Server-->>AdaptorB: HTTP 200 Stream {"serverChanges": [ "ProjectNotes" ]}
    AdaptorB->>AdaptorB: Decrypt & Update IDB + Wiki Runtime
    AdaptorB->>Bob: Refresh Tiddler in View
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
	"pendingPatches": [{ "patchId": "...", "watcherId": "...", "patch": {}, "createdAt": 1760000000000 }]
}
```

(Optional trailer keys `tombstoneReset`, `conflicts`, `successes`, and `pendingPatches` are emitted only when non-empty/true.)

---

### 3.2 `op: "verify_auth"` (Pre-Unlock Credential Verification)

Allows a freshly paired client (e.g., unlocking via `#key=...`) to verify its derived `authcode` against the server without mutating state:

```json
POST /tid.dly
{ "tiddlypwa": 1, "op": "verify_auth", "token": "...", "authcode": "..." }
// Response: HTTP 200 { "ok": true, "hasAuthcode": true } (or 401 EAUTH)
```

---

### 3.3 `op: "uploadapp"` (Custom App HTML & Service Worker Upload)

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

### 3.4 Administrative Endpoints (`list`, `create`, `delete`, `reauth`, `resetapp`, `resetallapps`)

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

### Connection Handshake

Clients initiate a persistent SSE stream via `GET /tid.dly?op=monitor`:

- **Preferred (after initial sync)**: `halftoken=<21-char-prefix>&authcode=<authcode>&browserToken=<browserToken>` (avoids placing the full secret sync token in URL query logs).
- **Single-Use Ticket**: Clients can also exchange `{ op: "monitor_ticket", token, authcode, browserToken }` over `POST /tid.dly` for a 30-second single-use `ticket` (up to `1,000` active tickets) and connect with `ticket=<ticket>&browserToken=<browserToken>`.
- **Initial Sync Fallback**: `token=<token>&browserToken=<browserToken>` (plus `authcode` once bound).

1. Server validates credentials (`401 EAUTH` on failure) and responds with `Content-Type: text/event-stream`, `Cache-Control: no-store`, and `X-Accel-Buffering: no`.
2. Server immediately emits `event: hi\ndata: 1\n\n` and subscribes to Deno's native `BroadcastChannel(wikiToken)`.
3. A 25-second keepalive timer emits `: keepalive\n\n` comments to prevent idle reverse-proxy timeouts.
4. When any client pushes changes for that wiki:
   ```typescript
   const chan = new BroadcastChannel(token);
   chan.postMessage({ exclude: browserToken });
   chan.close();
   ```
5. If `exclude !== incomingBrowserToken`, the server emits `event: sync\ndata: 1\n\n`, prompting the peer client to trigger `backgroundSync()`.
6. On client disconnect (`req.signal`) or server graceful shutdown (`app.shutdown()`), the stream closes immediately and cleans up its `BroadcastChannel` and keepalive interval.

---

## 5. Multi-Tab Browser Coordination

Running multiple tabs of the same wiki concurrently presents two primary hazards:

1. **Network Thundering Herd**: Multiple tabs simultaneously hitting `/tid.dly` to sync identical changes.
2. **Duplicate Real-Time Streams**: Multiple tabs maintaining redundant SSE connections.

TiddlyPWA solves this using modern browser platform APIs:

### 5.1 Web Locks API (`navigator.locks`)

- **Sync Serialization**:
  ```javascript
  navigator.locks.request(`tiddlypwa:${location.pathname}`, (_lck) => this._syncManyUnlocked(all));
  ```
  Guarantees that only one tab can execute network sync at any given instant. Other tabs wait their turn cleanly.
- **SSE Stream Leader Election**:
  ```javascript
  navigator.locks.request(`tiddlypwa-realtime:${location.pathname}`, (_lck) => this._startRealtimeMonitor());
  ```
  Elects a single leader tab to maintain the long-lived SSE connection. If the leader tab closes, the browser automatically grants the lock to another open tab.

### 5.2 Browser-Internal `BroadcastChannel`

Tabs communicate local changes instantaneously without waiting for network roundtrips:

| Channel Name               | Message Payload                               | Action Taken by Peer Tabs                                                                    |
| :------------------------- | :-------------------------------------------- | :------------------------------------------------------------------------------------------- |
| `tiddlypwa-changes:<path>` | `{ title: string, del?: boolean }`            | Queues modified or deleted title and triggers `syncer.syncFromServer()` from local IndexedDB |
| `tiddlypwa-servers:<path>` | `true`                                        | Re-reads sync server list from IndexedDB into `$:/temp/TiddlyPWAServers/*`                   |
| `tiddlypwa-session:<path>` | `{ remembered: boolean, biometric: boolean }` | Updates `$:/status/TiddlyPWARemembered` and `$:/status/TiddlyPWABiometricConfigured`         |
