# Conflict Detection, 3-Way Auto-Merge & Non-Destructive Resolution

In an offline-first system where devices operate disconnected for hours or days, concurrent updates to the same document are inevitable. TiddlyPWA implements a **deterministic 3-way field-level auto-merge engine** paired with **hard escalation rules** and an **inline visual diff resolver** that prevents silent overwrites and eliminates unnecessary manual conflict resolution.

---

## 1. Conflict Detection & Auto-Merge Philosophy

1. **Zero Silent Data Loss**: Disjoint concurrent edits merge automatically; colliding edits and delete-vs-edit races never discard user data and always escalate to a dedicated conflict tiddler.
2. **Deterministic 3-Way Auto-Merge**: When a common ancestor (`base`) snapshot is available, `merge_engine.js` merges disjoint field changes, set-merges `tags` (preserving `[[bracketed tags]]`), and merges non-overlapping line edits in plain/wikitext/markdown `text` without interrupting the user.
3. **False Conflict Suppression**: If two devices make identical edits (or save without changing semantic content), the engine detects payload equality (including binary `_canonical_uri` blob SHA-256 digests) and suppresses false conflict warnings.
4. **Server-Guarded Optimistic Concurrency Control (OCC)**: While the server has zero knowledge of plaintext content, it enforces optimistic locking on ciphertext metadata: clients supply `baseMtime` (the timestamp of the version an edit was branched from, or `null` for a new tiddler). If the server already holds an update newer than `baseMtime`, the server rejects the overwrite, returns the conflicting title hash in `conflicts`, and streams the canonical server version to the client for local 3-way merge or non-destructive escalation.

---

## 2. Deterministic 3-Way Merge Engine (`merge_engine.js`)

The pure, zero-dependency TiddlyWiki library module [`plugins/tiddlypwa/merge_engine.js`](../../plugins/tiddlypwa/merge_engine.js) (`$:/plugins/mblackman/tiddlypwa/merge_engine.js`) implements deterministic reconciliation via `mergeTiddler(base, local, remote)` and `computeLineDiff(localText, remoteText, baseText?)`.

```mermaid
flowchart TD
    Detect["OCC Conflict or Concurrent Local/Remote Edit"] --> Decrypt["Phase 1: Decrypt base, local, remote outside IDB txn"]
    Decrypt --> DeleteCheck{"Both null?"}
    DeleteCheck -->|Yes| BothDel["Clean: idempotent tombstone\nkind: merged, mergedFields: null"]
    DeleteCheck -->|No| DeleteVsEdit{"Exactly one side null?"}
    DeleteVsEdit -->|Yes| EscDel["Escalate: delete-conflict\nNever silently delete edited version"]
    DeleteVsEdit -->|No| BinaryCheck{"isBinaryOrStructuredTiddler\non base, local, or remote?"}
    BinaryCheck -->|Yes| BinEq{"Semantically equal?"}
    BinEq -->|Yes| CleanBin["Clean: suppress false conflict"]
    BinEq -->|No| EscBin["Escalate: binary-conflict\nNo line or field auto-merge"]
    BinaryCheck -->|No| BaseCheck{"base snapshot available?"}
    BaseCheck -->|No| TwoWay["Conservative 2-Way Fallback\nIdentical fields merge; differing fields escalate"]
    BaseCheck -->|Yes| ThreeWay["3-Way Field-Level Merge\nDisjoint fields + tags set-merge + non-overlapping text hunks"]
    ThreeWay --> ResultCheck{"Any field or text collision?"}
    ResultCheck -->|No| AutoMerge["Clean Auto-Merge\nApply mergedFields, queue sync,\nincrement TiddlyPWAAutoMergeCount"]
    ResultCheck -->|Yes| EscField["Escalate: field-conflict\nPersist conflict tiddler + structured payload"]
    TwoWay --> ResultCheck
```

### Merge Rules

1. **Disjoint Field Auto-Merge**:
   - Each field is compared against `base`. If only `local` modified field `X` and only `remote` modified field `Y`, both changes are accepted into `mergedFields` and recorded in `autoMergedFields`.
2. **3-Way `tags` Set-Merge (`parseTitleList` / `stringifyTitleList`)**:
   - Tags are parsed with TiddlyWiki title-list semantics so multi-word tags such as `[[Multi Word Tag]]` remain intact and are never split on internal spaces.
   - The merged tag set is computed deterministically as:
     ```text
     mergedTags = (baseTags - removedByLocal - removedByRemote) U addedByLocal U addedByRemote
     ```
   - `stringifyTitleList` re-quotes any tag containing whitespace or brackets with `[[...]]`.
3. **3-Way Non-Overlapping Line Merge (`text`)**:
   - For plain text, wikitext, and markdown tiddlers, `computeLineDiff` computes line hunks relative to `base.text`.
   - Strictly non-overlapping edits (for example, Device A edits line 2 while Device B edits line 20) auto-merge cleanly into `textMerge.text` with `textMerge.status === 'clean'`.
   - Overlapping or adjacent conflicting hunks escalate with `textMerge.status === 'conflict'` and structured `DiffHunk[]` entries (`type: 'context' | 'local' | 'remote' | 'conflict' | 'added' | 'removed'`) for the visual diff UI.
4. **Volatile `modified` / `modifier` Handling**:
   - Differences in `modified` or `modifier` alone never trigger a conflict when all semantic fields merge cleanly.
   - On a clean merge, the engine selects the latest `modified` timestamp and its corresponding `modifier`.
5. **Conservative 2-Way Fallback (`base == null`)**:
   - If no `base` ancestor exists (for example, two devices independently created the same title while offline, or a legacy record predates ancestor tracking), `mergeTiddler` performs a conservative 2-way comparison.
   - Identical semantic fields merge cleanly; any differing semantic field escalates to `field-conflict` (while still computing `textMerge` hunks if `text` differs so the UI can render a diff).
6. **Silent Auto-Merge Telemetry**:
   - When `mergeTiddler` returns `status: 'clean'`, `main.js` applies `mergedFields` to IndexedDB and the TiddlyWiki store, queues a sync to replicate the converged result, increments `$:/status/TiddlyPWAAutoMergeCount`, and records the title in `$:/status/TiddlyPWALastAutoMerge`. No conflict tiddler is created and `banner-conflict.tid` is not shown.

---

## 3. Hard Escalation Rules

Certain conflict classes are never auto-merged:

| Conflict Class                              | Trigger Condition                                                                                                                                                                                                                                                            | Merge Engine Output                                                                                                                               | User Resolution Path                                                                                                                           |
| :------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| **Delete vs Edit**                          | `local === null` XOR `remote === null`                                                                                                                                                                                                                                       | `status: 'conflict'`, `kind: 'delete-conflict'`, `deleteSide: 'local' \| 'remote'`, `conflictingFields: ['*']`                                    | Escalates with edited version preserved; user chooses **Keep Edited** or **Confirm Delete**. Never silently deletes an edited tiddler.         |
| **Binary / Structured MIME**                | `isBinaryOrStructuredTiddler(fields)` is true on `base`, `local`, or `remote` (`image/*`, `audio/*`, `video/*`, `application/pdf`, `application/json`, `application/x-tiddler-dictionary`, `application/octet-stream`, `encoding === 'base64'`, or `_canonical_uri` present) | If semantically identical (ignoring `modified`/`modifier`/`revision`), returns `clean`; otherwise `status: 'conflict'`, `kind: 'binary-conflict'` | Never line-merged or field-auto-merged; user chooses **Keep Local** or **Keep Remote**.                                                        |
| **Overlapping Text / Same-Field Collision** | Both `local` and `remote` modify the same non-tag field to different values, or edit overlapping/adjacent lines of `text`                                                                                                                                                    | `status: 'conflict'`, `kind: 'field-conflict'`, `conflictingFields` populated, `textMerge.hunks` populated                                        | User inspects inline diff, picks field values or edits merged text, and clicks **Save Merged Resolution**, **Keep Local**, or **Keep Remote**. |
| **Delete vs Delete**                        | `local === null && remote === null`                                                                                                                                                                                                                                          | `status: 'clean'`, `kind: 'merged'`, `mergedFields: null`                                                                                         | Idempotent tombstone; no conflict raised.                                                                                                      |

---

## 4. IndexedDB Ancestor (`base`) Snapshot Lifecycle

To enable accurate 3-way merges without bloating local browser storage, `main.js` maintains an encrypted `base` ancestor snapshot per diverged tiddler in IndexedDB:

1. **Lazy Capture on Local Divergence**:
   - Clean, synced tiddlers do not duplicate their payload into a `base` snapshot.
   - Only when a local edit or local deletion diverges from the last-synced state does `main.js` preserve the encrypted last-synced snapshot (for example, `baseEnc` on the IndexedDB `tiddlers` record) alongside the dirty local ciphertext.
   - If the user makes multiple edits while offline before syncing, the original last-synced `base` snapshot is preserved intact rather than overwritten by intermediate drafts.
2. **Immediate Pruning (Zero Unbounded Growth)**:
   - As soon as a dirty tiddler cleanly syncs (`successes`), cleanly auto-merges and syncs, or finishes conflict resolution (`resolveConflict`), its stored `base` snapshot is immediately cleared/pruned.
3. **Encrypted at Rest**:
   - Ancestor snapshots remain encrypted with the same AES-GCM key material as active tiddlers; plaintext is never persisted to IndexedDB.

---

## 5. False Conflict Suppression (`tiddlersAreEqual`)

To avoid unnecessary conflict prompts when saving identical changes from multiple tabs or devices, `PWAStorage.tiddlersAreEqual()` compares decoded payloads while ignoring volatile timestamps and revision fields, and comparing binary blob tiddlers by their tracked SHA-256 digests (`blobRegistry`):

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

Open drafts are also checked against incoming remote updates so remote edits arriving while a user is mid-draft produce a preserved conflict copy rather than silently overwriting the draft.

---

## 6. Tombstone Pruning, Reset & Bundled Plugin Safety

1. **90-Day Tombstone Pruning & Race-Free `resetRequired`**:
   - During daily maintenance (`server/scheduler.ts`), the server prunes deleted tombstones older than 90 days and advances the wiki's `min_retained_seq`.
   - If a long-offline client reconnects with `sinceSeq > 0 && sinceSeq < min_retained_seq`, `sync_pull` responds with `resetRequired: true`, `snapshotSeq`, and an atomic `liveThashes` snapshot.
   - The client pulls pages up to `snapshotSeq` and reconciles deletions only against `liveThashes` for clean rows untouched since `snapshotSeq` (preserving any dirty local edits and preventing false tombstones from concurrent writes).
2. **Bundled Plugin Tombstone Replay Guard**:
   - On startup (`initialRead()`), TiddlyPWA replays IndexedDB deletion tombstones against file-baked tiddlers (`tiddlersInFile`) so deleted default tiddlers stay deleted.
   - To prevent stale or accidental tombstones from breaking the wiki runtime, replay explicitly skips bundled runtime tiddlers: `$:/core`, any tiddler carrying `plugin-type` or `module-type`, and any `$:/...` tiddler with `type: application/javascript`. For eligible deleted file tiddlers, `$tw.syncer.tiddlerInfo[fileTitle]` is cleared before `this.wiki.deleteTiddler(fileTitle)`.

---

## 7. Conflict Tiddler Metadata Contract

When `mergeTiddler` returns `status: 'conflict'`, the superseded or escalated version is persisted as a first-class conflict tiddler with standardized metadata.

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
- **`tiddlypwa-conflict-kind`**: Structured conflict category (`field-conflict`, `binary-conflict`, or `delete-conflict`).
- **`tiddlypwa-conflict-delete-side`**: Set to `local` or `remote` when `tiddlypwa-conflict-kind` is `delete-conflict` (empty otherwise).
- **`tiddlypwa-conflict-fields`**: Space/bracket-formatted TiddlyWiki title list of `result.conflictingFields`.
- **`tiddlypwa-conflict-payload`**: JSON-serialized structured payload used by the inline resolver widget:
  ```json
  {
  	"kind": "field-conflict",
  	"conflictingFields": ["text"],
  	"autoMergedFields": ["tags"],
  	"deleteSide": null,
  	"base": { "title": "Example", "text": "..." },
  	"local": { "title": "Example", "text": "..." },
  	"remote": { "title": "Example", "text": "..." }
  }
  ```

---

## 8. Inline Visual Diff & Field-Picker Resolver UX (`diff_widget.js`)

### 1. Warning Banner & Auto-Merge Status

- Escalated conflicts update `$:/status/TiddlyPWAConflictsCount` and display the top-of-page warning banner [`plugins/tiddlypwa/banner-conflict.tid`](../../plugins/tiddlypwa/banner-conflict.tid) (`.tiddlypwa-banner-warning`) with a `Review Conflicts` (`tiddlypwa-open-conflicts`) button.
- Clean 3-way auto-merges never trigger the warning banner; they increment `$:/status/TiddlyPWAAutoMergeCount`, which is shown as a subtle status line in the Conflicts panel when greater than 0.

### 2. Conflict Resolver Widget (`$tiddlypwa-conflict-resolver`)

[`plugins/tiddlypwa/config-conflicts.tid`](../../plugins/tiddlypwa/config-conflicts.tid) (under **ControlPanel -> Storage and Sync -> Conflicts**) mounts `<$tiddlypwa-conflict-resolver conflictTitle=<<currentTiddler>>/>` implemented by [`plugins/tiddlypwa/diff_widget.js`](../../plugins/tiddlypwa/diff_widget.js). Each conflict renders inside `.tiddlypwa-conflict-card[data-conflict-kind="<kind>"]` with a badge (`.tiddlypwa-conflict-badge`):

- **`field-conflict` (`Field Conflict`)**:
  - Renders a color-coded inline unified line diff inside `.tiddlypwa-diff-view` (`.tiddlypwa-diff-line-context`, `.tiddlypwa-diff-line-local`, `.tiddlypwa-diff-line-remote`, `.tiddlypwa-diff-line-conflict`) with a desktop side-by-side toggle (`.tiddlypwa-diff-mode-toggle`, hidden/stacked below `720px` for mobile ergonomics).
  - Renders per-field Local/Remote pickers (`.tiddlypwa-field-picker-row[data-field="<name>"]`) for non-text conflicting fields (`tags`, custom fields, etc.).
  - Provides an editable `textarea.tiddlypwa-merged-text` pre-populated with best-effort merged text so the user can combine edits and click **Save Merged Resolution** (`button.tiddlypwa-btn-save-merged`).
  - Always provides fast **Keep Local** and **Keep Remote** buttons.
- **`binary-conflict` (`Binary Conflict`)**:
  - Displays metadata and previews of the local vs remote binary/structured tiddler without attempting line diffs.
  - Provides fast **Keep Local** and **Keep Remote** buttons.
- **`delete-conflict` (`Delete vs Edit`)**:
  - Explains which side deleted and which side edited, previews the edited content, and provides **Keep Edited** and **Confirm Delete** actions.
- **Legacy Fallback**:
  - Conflict tiddlers created before structured payloads existed gracefully fall back to side-by-side text comparison and legacy `keep-conflict` / `discard-conflict` actions.

### 3. Resolution Message Actions (`tiddlypwa-resolve-conflict`)

The widget dispatches `tiddlypwa-resolve-conflict` with `{ conflictTitle, action, mergedFields? }`, handled in `main.js`:

- **`apply-merged`**: Parses `mergedFields` JSON, strips all `tiddlypwa-conflict-*` fields and `$:/tags/TiddlyPWA/Conflict`, writes the resolved tiddler to `origTitle`, deletes the conflict tiddler, and prunes the `base` ancestor.
- **`keep-local` / `keep-remote`**: Applies the `local` or `remote` snapshot from `tiddlypwa-conflict-payload`, strips conflict metadata, deletes the conflict tiddler, and prunes `base`.
- **`keep-edited`**: Restores the live edited tiddler to `origTitle`, strips conflict metadata, deletes the conflict tiddler, and prunes `base`.
- **`confirm-delete`**: Deletes `origTitle` (if present), deletes the conflict tiddler, and prunes `base`.
- **`keep-conflict` / `discard-conflict`**: Legacy actions retained for backward compatibility with older conflict copies.

---

## 9. IndexedDB Transaction Decoupling

### The Asynchronous Transaction Problem

In Web browsers, an IndexedDB transaction auto-commits as soon as the microtask loop becomes empty with no active IDB requests pending.
Because WebCrypto operations (`crypto.subtle.decrypt`, `crypto.subtle.encrypt`) return native JavaScript Promises that resolve across event loop turns, **awaiting a cryptographic call inside an open IDB transaction callback causes the browser to prematurely commit or abort the transaction with `TransactionInactiveError`**.

### The Solution Architecture

TiddlyPWA enforces strict 3-phase decoupling across both ancestor tracking and 3-way merge resolution:

1. **Phase 1: In-Memory Decryption & 3-Way Merge**
   - Read dirty local records (including any encrypted `base` ancestor snapshot) and incoming server records into memory.
   - Perform all `crypto.subtle.decrypt` calls for `base`, `local`, and `remote` asynchronously outside of any IDB transaction.
   - Run `mergeTiddler(base, local, remote)` and `tiddlersAreEqual`, encrypt any auto-merged payloads, and construct `idbWrites` and `conflictTiddlersToAdd` arrays in memory.
2. **Phase 2: Synchronous Batch Commit**
   - Open a single `readwrite` transaction on the `tiddlers` store and apply all `store.put(...)` writes (including `base` snapshot updates and pruning) synchronously in one turn before awaiting `txn.oncomplete`.
3. **Phase 3: Runtime Notification**
   - Apply auto-merged tiddlers or add conflict copies into the TiddlyWiki runtime store (`this.wiki.addTiddler(...)`), which updates status tiddlers and initiates background encryption and server replication.
