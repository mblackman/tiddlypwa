# Conflict Detection & Non-Destructive Resolution

In an offline-first system where devices operate disconnected for hours or days, concurrent updates to the same document are inevitable. TiddlyPWA implements a **content-aware, non-destructive conflict resolution engine** that preserves data integrity while preventing silent overwrites.

---

## 1. Conflict Detection Philosophy

1. **Zero Data Loss**: When two devices diverge, neither edit is discarded. One version is chosen as canonical; the other is safely preserved as a dedicated conflict tiddler.
2. **False Conflict Suppression**: If two devices make identical edits (or save without changing content), the engine detects payload equality (including binary `_canonical_uri` blob SHA-256 digests) and suppresses false conflict warnings.
3. **Transparent User Workflows**: Conflicts are announced via toast notifications, marked with a prominent banner, and managed within a dedicated Control Panel workspace.
4. **Server-Guarded Optimistic Concurrency Control (OCC)**: While the server has zero knowledge of plaintext content, it enforces optimistic locking on ciphertext metadata: clients supply `baseMtime` (the timestamp of the version an edit was branched from, or `null` for a new tiddler). If the server already holds an update newer than `baseMtime`, the server rejects the overwrite, returns the conflicting title hash in `conflicts`, and streams the canonical server version to the client for non-destructive local resolution.

---

## 2. Optimistic Concurrency Control (OCC) & The Conflict Matrix

When a client synchronizes, changes are evaluated against the server's state using `baseMtime`. If a conflict occurs (or if `ourtid` exists concurrently in `localChangesByHash`), the engine evaluates the **4-Way Conflict Matrix**:

```mermaid
flowchart TD
    ConflictDetected["Conflict Detected for thash\n(Server reports conflict or local & remote changes overlap)"]

    ConflictDetected --> MatrixCheck{Check Change Types}

    MatrixCheck -->|Both Edited| DecryptBoth[Decrypt Local & Remote Tiddlers]
    DecryptBoth --> EqCheck{tiddlersAreEqual?}
    EqCheck -->|Yes| Suppress[Suppress False Conflict\nApply Server Version to IDB]
    EqCheck -->|No| CompareTimes{isServerConflict OR remote >= local?}
    CompareTimes -->|Server Canonical| RemoteWins[Remote/Canonical Applied to IDB\nSave Local Copy as Conflict Tiddler]
    CompareTimes -->|Local Newer & Accepted| LocalWins[Local Remains Canonical\nSave Remote Copy as Conflict Tiddler]

    MatrixCheck -->|Local Edit vs Remote Delete| LEditRDel{isServerConflict OR remote > local?}
    LEditRDel -->|Yes: Remote Delete Canonical| DelWins1[Apply Delete to IDB\nSave Local Edit as Conflict Tiddler]
    LEditRDel -->|No: Local Edit Newer| LocalResurrect[Local Edit Wins\nResurrects Tiddler]

    MatrixCheck -->|Local Delete vs Remote Edit| LDelREdit{isServerConflict OR remote > local?}
    LDelREdit -->|Yes: Remote Edit Canonical| RemoteResurrect[Remote Edit Wins\nResurrects Tiddler in IDB]
    LDelREdit -->|No: Local Delete Newer| DelWins2[Delete Wins in IDB\nSave Remote Edit as Conflict Tiddler]

    MatrixCheck -->|Both Deleted| BothDel[Idempotent No-Op\nRetain Deletion in IDB]
```

### Detailed Scenario Specifications

| Scenario                     | Local State | Remote State | Timestamp Precedence          | Canonical Outcome             | Conflict Copy Generated              |
| :--------------------------- | :---------- | :----------- | :---------------------------- | :---------------------------- | :----------------------------------- |
| **Edit vs Edit (Identical)** | Modified    | Modified     | Any                           | Remote applied                | **None** (False conflict suppressed) |
| **Edit vs Edit (Divergent)** | Modified    | Modified     | `local.mtime > remote.mtime`  | Local remains active          | **Remote** saved as conflict tiddler |
| **Edit vs Edit (Divergent)** | Modified    | Modified     | `remote.mtime >= local.mtime` | Remote applied                | **Local** saved as conflict tiddler  |
| **Edit vs Delete**           | Modified    | Deleted      | `remote.mtime > local.mtime`  | Deleted from active wiki      | **Local** saved as conflict tiddler  |
| **Edit vs Delete**           | Modified    | Deleted      | `local.mtime >= remote.mtime` | Local edit wins (resurrects)  | **None**                             |
| **Delete vs Edit**           | Deleted     | Modified     | `remote.mtime > local.mtime`  | Remote edit wins (resurrects) | **None**                             |
| **Delete vs Edit**           | Deleted     | Modified     | `local.mtime >= remote.mtime` | Deleted from active wiki      | **Remote** saved as conflict tiddler |
| **Delete vs Delete**         | Deleted     | Deleted      | Any                           | Deleted                       | **None** (Idempotent tombstone)      |

---

## 3. False Conflict Suppression (`tiddlersAreEqual`)

To avoid spamming users with unnecessary conflict prompts when saving identical changes from multiple tabs or devices, `PWAStorage.tiddlersAreEqual()` compares decoded payloads while ignoring volatile timestamps and revision fields, and comparing binary blob tiddlers by their tracked SHA-256 digests (`blobRegistry`):

```javascript
tiddlersAreEqual(a, b, { checkDraftTitle = false } = {}) {
    if (!a || !b) return false;
    if (checkDraftTitle && a['draft.title'] && b.title && a['draft.title'] !== b.title) {
        return false;
    }
    // Binary blob tiddlers compare tracked SHA-256 content hashes via blobRegistry
    // Plaintext tiddlers compare text and non-volatile fields (excluding modified/created/revision)
    ...
}
```

If the payload fields and body match, the sync engine treats the collision as redundant and transparently accepts the server state. Open drafts are also checked against incoming remote updates so remote edits arriving while a user is mid-draft produce a preserved conflict copy rather than silently overwriting the draft.

---

## 4. Tombstone Pruning, Reset & Bundled Plugin Safety

1. **90-Day Tombstone Pruning & `tombstoneReset`**:
   - During daily maintenance (`server/scheduler.ts`), the server prunes deleted tombstones older than 90 days and advances the wiki's `tombstone_horizon`.
   - If a long-offline client reconnects with `lastSync < tombstone_horizon`, the server responds with `tombstoneReset: true` and streams all live tiddlers from `mtime = 0`.
   - The client reconciles any clean local tiddler missing from the server's live set by converting it into a local tombstone (while preserving any dirty local edits not yet synced).
2. **Bundled Plugin Tombstone Replay Guard**:
   - On startup (`initialRead()`), TiddlyPWA replays IndexedDB deletion tombstones against file-baked tiddlers (`tiddlersInFile`) so deleted default tiddlers stay deleted.
   - To prevent stale or accidental tombstones from breaking the wiki runtime, replay explicitly skips bundled runtime tiddlers: `$:/core`, any tiddler carrying `plugin-type` or `module-type`, and any `$:/...` tiddler with `type: application/javascript`. For eligible deleted file tiddlers, `$tw.syncer.tiddlerInfo[fileTitle]` is cleared before `this.wiki.deleteTiddler(fileTitle)`.

---

## 5. Conflict Tiddler Data Model

When a superseded version is preserved, it is created as a first-class tiddler with standardized metadata:

### Naming Convention

```text
<Original Title> (Conflict YYYY-MM-DD HH:MM:SS)
```

If multiple conflicts arise for the same title within the same second, an incrementing counter is appended:

```text
<Original Title> (Conflict YYYY-MM-DD HH:MM:SS 2)
```

### Metadata Fields

- **`tags`**: Inherits all original tags plus `$:/tags/TiddlyPWA/Conflict`.
- **`tiddlypwa-conflict-of`**: Plaintext title of the canonical tiddler this conflict relates to.
- **`tiddlypwa-conflict-source`**: Origin of the preserved version (`local` or `remote`).
- **`tiddlypwa-conflict-date`**: ISO 8601 timestamp of when the conflicted edit was authored.

---

## 6. User Interface & Resolution Workflow

### 1. Alert Notification

Upon completing a sync that produced conflict copies, the client updates the conflict counter and ensures the conflict banner is visible:

- Tiddler: `$:/plugins/mblackman/tiddlypwa/banner-conflict`
- Status Counter: Updates `$:/status/TiddlyPWAConflictsCount`

### 2. Persistent Warning Banner

A top-of-page warning banner is injected via `$:/tags/PageTemplate`:

- Rendered by: [`plugins/tiddlypwa/banner-conflict.tid`](../../plugins/tiddlypwa/banner-conflict.tid)
- Provides a direct action button: `Review Conflicts` (navigates to Control Panel).

### 3. Conflict Resolution Control Panel

Located under **ControlPanel -> Storage and Sync -> Conflicts** ([`plugins/tiddlypwa/config-conflicts.tid`](../../plugins/tiddlypwa/config-conflicts.tid)):

For each conflicted tiddler, the user can inspect both copies side by side and choose one of two actions:

1. **"Keep This Version"**:
   - Overwrites the original canonical tiddler with the text and tags from the conflict copy.
   - Cleanses conflict fields (`tiddlypwa-conflict-of`, `tiddlypwa-conflict-source`, `tiddlypwa-conflict-date`).
   - Removes `$:/tags/TiddlyPWA/Conflict`.
   - Automatically deletes the conflict tiddler.
2. **"Discard Conflict Copy"**:
   - Deletes the conflict tiddler, accepting the current canonical version.

---

## 7. IndexedDB Transaction Decoupling

### The Asynchronous Transaction Problem

In Web browsers, an IndexedDB transaction auto-commits as soon as the microtask loop becomes empty with no active IDB requests pending.
Because WebCrypto operations (`crypto.subtle.decrypt`, `crypto.subtle.encrypt`) return native JavaScript Promises that resolve across event loop turns, **awaiting a cryptographic call inside an open IDB transaction callback causes the browser to prematurely commit or abort the transaction with `TransactionInactiveError`**.

### The Solution Architecture

TiddlyPWA enforces strict decoupling:

1. **Phase 1: In-Memory Decryption & Resolution**
   - Read dirty local records and incoming server records into memory.
   - Perform all `crypto.subtle.decrypt` calls asynchronously outside of any IDB transaction.
   - Run `tiddlersAreEqual` and construct `idbWrites` and `conflictTiddlersToAdd` arrays in memory.
2. **Phase 2: Synchronous Batch Commit**
   - Open a single `readwrite` transaction on the `tiddlers` store and apply all `store.put(...)` writes synchronously in one turn before awaiting `txn.oncomplete`.
3. **Phase 3: Runtime Notification**
   - Add conflict copies into the TiddlyWiki runtime store (`this.wiki.addTiddler(...)`), which automatically initiates background encryption and server replication for the newly generated conflict copies.
