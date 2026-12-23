# Cryptography & Zero-Knowledge Security Model

TiddlyPWA enforces an **end-to-end, zero-knowledge encryption architecture**. The sync server functions strictly as an encrypted blob store and is cryptographically blind to wiki content, tiddler titles, tags, and custom fields.

---

## 1. Threat Model & Security Boundaries

### Assumed Adversaries

| Threat Actor                                                                        | Capabilities                                                                   | TiddlyPWA Defenses                                                                                                                                                                                                           |
| :---------------------------------------------------------------------------------- | :----------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Passive Server Snooper** (Hosting provider, network sniffer, cloud operator)      | Full read access to server SQLite database, filesystem, and transport streams. | **Complete Protection**: Content is AES-GCM-256 encrypted before transmission. Titles are keyed HMAC digests. Payloads are padded to prevent length leakage.                                                                 |
| **Active Server Attacker**                                                          | Can modify SQLite rows, tamper with network packets, or forge timestamps.      | **Tamper Detection**: AES-GCM authenticated tags reject modified ciphertexts. Monotonic `server_seq` + `baseSeq` OCC detects concurrent/stale writes without clock-skew sensitivity. Authcodes prevent cross-wiki tampering. |
| **Local Device Unauthorized User** (Friend inspecting device, lost unlocked laptop) | Physical access to browser window when closed.                                 | **Protected by Default**: Unless "Remember Password" or WebAuthn biometrics is explicitly enabled, encryption keys reside purely in volatile JS memory and are destroyed when the tab closes.                                |
| **Malicious App Host (Active Server Update)**                                       | Attacker replaces `app.html` on the server with malicious JavaScript.          | **Architectural Isolation**: Custom app/plugin uploads to the server are retired (`400 EPROTO`). Users can also host `app.html` independently while pointing sync to another server.                                         |

---

## 2. Key Derivation Hierarchy (v1 Direct vs v2 Key-Wrapping Envelope)

TiddlyPWA supports two key-derivation modes that converge on the same 32-byte Data Encryption Key (`basebits` / DEK), keeping all downstream HKDF operational keys, `thash` primary keys, `authcode` server proofs, and encrypted tiddler rows 100% compatible across versions:

- **v1 (Legacy Direct Derivation)**: `Argon2id(passphrase, salt)` outputs the 32-byte `basebits` directly. Changing the passphrase in v1 would require re-encrypting every tiddler and regenerating `thash` and `authcode`.
- **v2 (DEK/KEK Key-Wrapping Envelope)**: A persistent 32-byte random (or migrated v1) DEK (`basebits`) is wrapped with an AES-GCM-256 Key Encryption Key (KEK) derived from the user's passphrase, and optionally wrapped in a second slot by a KEK derived from a printable 256-bit Crockford Base32 Recovery Key. Passphrase rotation and recovery-key rotation re-wrap only the 32-byte DEK without re-encrypting any tiddlers.

```mermaid
flowchart TD
    subgraph V1 ["v1 Legacy Direct Path (key_envelope absent)"]
        PassV1["Master Passphrase"]
        SaltV1["32-Byte Wiki Salt"]
        ArgonV1["Argon2id WASM Worker (m=128 MiB, t=2, p=1)"]
        PassV1 --> ArgonV1
        SaltV1 --> ArgonV1
    end

    subgraph V2 ["v2 DEK/KEK Envelope Path (key_envelope present)"]
        PassV2["Master Passphrase"]
        SlotSaltP["passphraseSlot.salt (32 B)"]
        ArgonV2["Argon2id (m=128 MiB, t=2, p=1)"]
        PassKEK["Passphrase KEK (AES-GCM-256)"]
        PassSlot["passphraseSlot.wrappedDek + AAD"]

        PassV2 --> ArgonV2
        SlotSaltP --> ArgonV2
        ArgonV2 --> PassKEK
        PassKEK -->|"Unwrap with AAD"| PassSlot

        RecKey["Crockford Base32 Recovery Key (256-bit)"]
        SlotSaltR["recoverySlot.salt (32 B)"]
        RecHKDF["HKDF-SHA-256 (info: tiddlypwa:recovery-kek:v2)"]
        RecKEK["Recovery KEK (AES-GCM-256)"]
        RecSlot["recoverySlot.wrappedDek + AAD"]

        RecKey --> RecHKDF
        SlotSaltR --> RecHKDF
        RecHKDF --> RecKEK
        RecKEK -->|"Unwrap with AAD"| RecSlot
    end

    ArgonV1 -->|"32-Byte basebits"| BaseKey["32-Byte DEK (basebits) -> HKDF Base Key"]
    PassSlot -->|"32-Byte DEK (basebits)"| BaseKey
    RecSlot -->|"32-Byte DEK (basebits)"| BaseKey

    subgraph HKDF ["HKDF-SHA-256 Operational Key Expansion"]
        BaseKey -->|"salt: tiddly.pwa.tiddlers.0..7"| K07["8x AES-GCM-256 Content Keys"]
        BaseKey -->|"salt: tiddly.pwa.titles"| KMAC["HMAC-SHA-256 Key (mackey)"]
        BaseKey -->|"salt: tiddly.pwa.push"| KPUSH["AES-GCM-256 Push Key (pushKey)"]
        BaseKey -->|"salt: tiddly.pwa.watchers.ed25519"| KED["Ed25519 Watcher Signing Keypair"]
    end

    subgraph Operations ["Cryptographic Operations"]
        KMAC -->|"HMAC(title)"| THash["thash (Primary Key)"]
        KMAC -->|"HMAC(token)"| AuthCode["authcode (Server Proof)"]
        K07 -->|"Key Index = thash[0] % 8"| Cipher["AES-GCM Encryption (iv, ct, sbiv, sbct)"]
        KPUSH -->|"AES-GCM-256"| PushEnc["Tier 2 & Tier 3 Push Payloads"]
        KED -->|"Ed25519 Sign"| WatchSig["Tier 1 Watcher Code Signatures"]
    end
```

### 2.1 Password Hashing with Argon2id

- **Client Implementation**: [`plugins/tiddlypwa/argon2ian.js`](../../plugins/tiddlypwa/argon2ian.js) embeds an optimized, WebAssembly-compiled Argon2 library executed inside a dedicated Web Worker.
- **Parameters**:
  - Memory Cost ($m$): $131,072\text{ KiB}$ ($128\text{ MiB}$)
  - Time Cost ($t$): $2\text{ iterations}$
  - Parallelism ($p$): $1$
  - Variant: `Argon2id` (hybrid data-dependent / data-independent mode offering resistance against both side-channel and GPU-based dictionary attacks).
- **Rationale for Web Worker**: Argon2 key stretching requires intensive CPU and memory allocation. Executing it in a worker prevents freezing the browser main thread and allows progress reporting in `BootstrapModal`.

### 2.2 v2 Key-Wrapping Envelope Schema & AAD Binding (`crypto_envelope.js`)

In v2, the server stores an opaque JSON `key_envelope` and monotonic integer `key_envelope_version` on the `wikis` table (mirrored in IndexedDB `metadata` for offline unlock and returned by `GET /:halftoken/bootstrap.json` and sync trailers). The server never sees the plaintext passphrase, recovery key, KEK, or unwrapped DEK.

#### Exact v2 JSON Envelope Schema

```json
{
	"version": 2,
	"kdf": {
		"alg": "argon2id",
		"m": 131072,
		"t": 2,
		"p": 1
	},
	"passphraseSlot": {
		"salt": "<base64-32-bytes>",
		"iv": "<base64-12-bytes>",
		"wrappedDek": "<base64-ciphertext-plus-16B-gcm-tag>"
	},
	"recoverySlot": {
		"salt": "<base64-32-bytes>",
		"iv": "<base64-12-bytes>",
		"wrappedDek": "<base64-ciphertext-plus-16B-gcm-tag>"
	}
}
```

- `passphraseSlot` is always present in a v2 envelope and wraps the 32-byte DEK using an AES-GCM-256 KEK derived from the user's passphrase via Argon2id with `passphraseSlot.salt` and `kdf` parameters.
- `recoverySlot` is optional (`null` or omitted until the user generates a Recovery Key).

#### Associated Authenticated Data (AAD) Binding

Every AES-GCM-256 wrap and unwrap operation binds context-specific UTF-8 AAD into the GCM authentication tag:

- **Passphrase slot AAD**: `tiddlypwa:key-envelope:v2:passphrase:<passphraseSlot.salt>`
- **Recovery slot AAD**: `tiddlypwa:key-envelope:v2:recovery:<recoverySlot.salt>`

Binding the protocol prefix, envelope version (`v2`), slot role (`passphrase` vs `recovery`), and exact Base64 salt string into AAD defends against an active server attacker attempting:

1. **Slot-swapping attacks**: Moving `recoverySlot` ciphertext into `passphraseSlot` (or vice versa) fails GCM tag verification because the slot role in the AAD does not match.
2. **Version downgrade or cross-protocol replay**: Replaying a wrapped key blob from another envelope version or subsystem fails AAD verification.
3. **Salt tampering**: Modifying `slot.salt` alongside a precomputed or substituted ciphertext fails GCM authentication immediately.

### 2.3 Zero-Knowledge In-Place v1 -> v2 Migration & Passphrase Rotation

Existing v1 wikis upgrade to v2 transparently in place with **zero tiddler re-encryption**:

1. **Verify current secret**: The client verifies the user's current passphrase against the active session (deriving v1 `basebits` or unwrapping the current v2 `passphraseSlot`) and confirms it matches the in-memory `basebits` / `authcode`.
2. **Wrap existing `basebits` as DEK**: The client generates a fresh 32-byte `passphraseSlot.salt` and 12-byte random IV, derives the new passphrase KEK via Argon2id, and AES-GCM wraps the existing 32-byte `basebits` with `passphraseSlot` AAD. Because `basebits` is unchanged, all derived content keys, `mackey`, `thash`, `authcode`, `pushKey`, and `watcherSignKey` remain identical.
3. **Atomic OCC server commit (`update_key_envelope`)**: Before persisting locally, the client sends `POST /tid.dly` with `op: "update_key_envelope"`, `authcode`, `keyEnvelope`, and `expectedVersion` (the last known `key_envelope_version`, `0` for a v1 -> v2 upgrade). The server enforces Optimistic Concurrency Control (`UPDATE wikis SET key_envelope = :envelope, key_envelope_version = key_envelope_version + 1 WHERE token = :token AND key_envelope_version = :expectedVersion`), returning `200 { ok: true, keyEnvelopeVersion }` on success or `409 { error: "ECONFLICT", keyEnvelope, keyEnvelopeVersion }` if another device rotated concurrently.
4. **Local commit & multi-device propagation**: Only after the server accepts the new envelope does the client persist the updated `keyEnvelope`, `keyEnvelopeVersion`, and `salt` to IndexedDB. Other devices receive the updated envelope automatically on their next sync trailer or `bootstrap.json` fetch.

### 2.4 Printable Crockford Base32 Recovery Key & Threat Model

Users can generate an optional Recovery Key from **Control Panel -> Storage and Sync -> Password Protection** (`config-crypto.tid`):

- **Entropy & Encoding**: 32 cryptographically random bytes (256 bits) encoded in **Crockford Base32** (alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, excluding visually ambiguous `I`, `L`, `O`, `U`), formatted into uppercase hyphen-separated groups for reliable printing or handwriting. Decoding is human-tolerant: hyphens/spaces are stripped, input is uppercased, and `I`/`L` map to `1` while `O` maps to `0`.
- **Recovery KEK Derivation**: Because the Recovery Key already carries full 256-bit uniform entropy, password stretching is unnecessary. The client derives the 256-bit AES-GCM wrapping KEK via **HKDF-SHA-256**:
  - `IKM`: 32 decoded recovery key bytes
  - `salt`: 32 random bytes stored in `recoverySlot.salt`
  - `info`: UTF-8 `"tiddlypwa:recovery-kek:v2"`
- **Wrapping**: The 32-byte DEK (`basebits`) is AES-GCM-256 encrypted with the Recovery KEK, a fresh 12-byte IV, and AAD `tiddlypwa:key-envelope:v2:recovery:<recoverySlot.salt>`.
- **Threat Model & Operational Guidance**:
  - **Equivalent capability to passphrase**: Anyone possessing both the Recovery Key and access to the wiki's `key_envelope` (or SQLite backup) can unwrap the DEK and decrypt all tiddlers.
  - **One-time display**: The plaintext Recovery Key is shown once in a dismissible printable recovery kit box (`$:/temp/TiddlyPWARecoveryKeyDisplay`) and is never persisted in IndexedDB or sent to the server.
  - **Offline storage & emergency recovery**: Store the printed Recovery Key in a physical safe or separate password manager vault, never alongside the unencrypted SQLite backup file. For offline decryption of SQLite backups using either the master passphrase or the Recovery Key, see [`deno task decrypt-backup`](development-and-operations.md#62-offline-emergency-decryptor-deno-task-decrypt-backup).
  - **Revocation / Rotation**: Generating a new Recovery Key replaces `recoverySlot` atomically via `update_key_envelope`, immediately invalidating the previous Recovery Key against the live server (though any previously archived SQLite backup containing the old `recoverySlot` remains decryptable with the old Recovery Key).

### 2.5 Server-Side Argon2 Worker Isolation (`server/argon_worker.ts`)

Administrative password verification (`ADMIN_PASSWORD_HASH` / `ADMIN_PASSWORD_SALT`) runs on the server inside an isolated, zero-permission Deno Worker (`new Worker(new URL('./argon_worker.ts', import.meta.url).href, { type: 'module', deno: { permissions: 'none' } })`):

- Prevents CPU-intensive Argon2 verification from blocking the main HTTP/SSE event loop.
- Enforces a 5-second per-verification timeout and terminates the worker on completion or failure.
- Caps concurrent in-flight verifications at `4` (`ADMIN_VERIFY_MAX_INFLIGHT = 4`), returning `429 ERATELIMIT` when saturated.
- Server-side secret comparisons (`authcode`, `watcher_pubkey`, `browserToken`) use `constantTimeEqual` (`SHA-256` digest comparison via `node:crypto` `timingSafeEqual`).

### 2.6 HKDF-SHA-256 Key Expansion

WebCrypto derives the primary HKDF key using the raw 32 bytes (`basebits` / DEK):

```javascript
const basekey = await crypto.subtle.importKey('raw', basebits, 'HKDF', false, ['deriveKey', 'deriveBits']);
```

From this master key, `deriveKeysFromBasebits()` derives 11 non-extractable operational keys:

1. **8 Content Encryption Keys (`AES-GCM-256`)**:
   - HKDF Salt: `utfenc.encode('tiddly.pwa.tiddlers.' + i)` for $i \in [0..7]$
   - Usages: `['encrypt', 'decrypt']`
2. **1 Message Authentication Key (`HMAC-SHA-256`)**:
   - HKDF Salt: `utfenc.encode('tiddly.pwa.titles')`
   - Usages: `['sign']`
3. **1 Web Push Payload Key (`AES-GCM-256`, `pushKey`)**:
   - HKDF Salt: `utfenc.encode('tiddly.pwa.push')`
   - Usages: `['encrypt', 'decrypt']` (stored as a non-extractable `CryptoKey` in `tiddlypwa-push:<scopePathname>` for Service Worker decryption of Tier 2/3 pushes)
4. **1 Deterministic Watcher Signing Key (`Ed25519`, `watcherSignKey`)**:
   - HKDF Salt: `utfenc.encode('tiddly.pwa.watchers.ed25519')` (256 bits wrapped in PKCS#8)
   - Usages: `['sign']` (public key `watcherPubKeyB64` is pinned on the server to verify Tier 1 watcher modules)

### 2.7 WebAuthn PRF Biometric Unlock

When a user enables biometric unlock (Touch ID, Face ID, Windows Hello) in a Secure Context:

1. TiddlyPWA creates a WebAuthn credential with the `prf` extension using a random `prfSalt`.
2. The authenticator's PRF output is expanded via HKDF-SHA-256 (`info: 'tiddlypwa.biometric.kek'`, `salt: prfSalt`) into an `AES-GCM-256` wrapping key.
3. The 32-byte `basebits` key material is encrypted with that wrapping key and stored in IndexedDB `session` with `mode: 'biometric_prf'`.
4. On subsequent boots, `navigator.credentials.get` evaluates the PRF extension, unwraps `basebits`, and re-derives all operational keys in memory without storing raw keys on disk.

---

## 3. Cryptographic Wear-out Mitigation (The 8-Key Design)

In symmetric authenticated encryption using `AES-GCM`, nonces must never repeat under the same key. Furthermore, the birthday paradox imposes a theoretical boundary on how many random 96-bit (12-byte) nonces can be safely generated before collision probability becomes unacceptable.

- Under a single AES-GCM key with random nonces, safe operational limits generally cap usage around $2^{32}$ (approx. 4.2 billion) encryptions.
- TiddlyPWA distributes encryptions across **8 independent AES-GCM keys**:
  $$\text{Key Index} = \text{DataView}(thash).\text{getUint8}(0) \pmod 8$$
- This increases the total system encryption capacity to over **34 billion write operations** without key regeneration, ensuring mathematically negligible nonce collision risk.

---

## 4. Keyed Title Hashing (`thash`)

Tiddler titles are never stored as plaintext in either IndexedDB or SQLite.

- **Formula**:
  $$\text{thash} = \text{HMAC-SHA-256}(\text{encodeUtf8}(\text{title}), \text{mackey})$$
- **Privacy Properties**:
  - **Irreversibility**: A server operator cannot deduce tiddler titles from the database.
  - **Correlation Prevention**: Because `mackey` is derived from each user's unique password and salt, identical tiddler titles (e.g. `Index`, `Journal`, `Tasks`) produce completely different `thash` values across different wikis.
- **Lookup Stability**: For a given wiki, `thash` is deterministic, allowing SQLite and IndexedDB to index rows using `thash` as the primary key.

---

## 5. Zero-Knowledge Server Authentication (`authcode`)

To prevent accidental mixing of data if two different wikis attempt to sync to the same backend storage token:

- **Formula**:
  $$\text{authcode} = \text{Base64}(\text{HMAC-SHA-256}(\text{token}, \text{mackey}))$$
- **Protocol Flow**:
  1. On first sync, the server atomically binds the client's `authcode` alongside its `salt`.
  2. On subsequent syncs, the server verifies that incoming requests present the exact same `authcode` via constant-time comparison.
  3. The server never learns the user's password or decryption keys; the `authcode` is a zero-knowledge possession proof.

---

## 6. Device Pairing & URL Hash Scrubbing

TiddlyPWA supports QR-code / URL device pairing (`config-pair.tid`) using URL fragment parameters (`#token=...&salt=...` and optionally `&key=<base64-basebits>` for instant unlock). Because URL fragments are never sent in HTTP requests, pairing secrets stay strictly client-side.

To prevent pairing secrets from leaking into browser history, DOM state, or TiddlyWiki's permalink router:

1. On boot (`PWAStorage._getStatus()`), `location.search` (`?token=...`) and `location.hash` (`#token=...&salt=...&key=...`) are parsed before unlock.
2. Immediately after extraction, TiddlyPWA scrubs the address bar via `history.replaceState(null, '', location.pathname + location.search)`, resets `$tw.locationHash = '#'`, and scrubs `$:/info/url/hash` so the pairing fragment cannot be re-applied to `window.location.hash` or opened as a missing tiddler when `boot-gate.js` releases startup rendering.

---

## 7. Data Packing, Compression & Padding (`encoding.ts`)

Before AES-GCM encryption, plaintext payloads undergo serialization, optional compression, and block padding in [`src/client/shared/encoding.ts`](../../src/client/shared/encoding.ts):

### Binary Framing Structure

```
+---------------+------------------------+------------------------------------+--------------------------+
| Flags (1 Byte)| Body Length (4 Bytes)  | Body Payload (N Bytes)             | Padding (0..255 Bytes)   |
| [uint8]       | [uint32 big-endian]    | [UTF-8 / Gzip / Binary]            | [Zero-filled bytes]      |
+---------------+------------------------+------------------------------------+--------------------------+
```

- **Bit 0 (`flags & 1`)**: Binary data flag (indicates raw binary bytes).
- **Bit 1 (`flags & 2`)**: Gzip compression flag (indicates compression via `CompressionStream('gzip')`).
- **Gzip Compression Rationale**: Applied automatically if the plaintext exceeds 512 bytes and is not already binary. Decompression enforces a `128 MiB` safety cap (`MAX_DECOMPRESSED_BYTES`) against zip-bomb payloads.
- **Padding Rationale**: Encrypted lengths can leak information about note sizes (traffic analysis). Payloads are padded up to a multiple of **256 bytes**, obscuring the exact file size.

---

## 8. Separate Body Encryption for Lazy Loading

TiddlyWiki supports **Skinny Tiddlers** (loading titles, tags, and metadata into the DOM while deferring full text loading until opened).

TiddlyPWA supports this natively while maintaining full encryption:

1. **Metadata Ciphertext (`iv`, `ct`)**:
   - Contains a JSON payload of all tiddler fields _except_ `text` (e.g. `title`, `tags`, `modified`, `type`).
   - Encrypted with AES-GCM and padded to 256 bytes.
2. **Body Ciphertext (`sbiv`, `sbct`)**:
   - Generated only when the tiddler has text longer than 256 characters or is binary.
   - Encrypted separately with a fresh random 96-bit IV.
3. **Eager Loading Exceptions & Lazy Binary Hydration**:
   - All text, code, JSON, SVG, draft, system (`$:/...`), and `$:*`-tagged tiddlers are always eagerly decrypted during startup so full-text search, UI widgets, and macros work without delay.
   - Large binary/media tiddlers above the configured threshold (default 64 KiB) remain skinny (`_is_skinny: ''`) until opened and are hydrated on demand through `BlobLruCache` (see [Data Models & Schemas](data-models.md#32-lazy-binary-hydration-bounded-lru-blob-cache--chunked-pipelines-pluginstiddlypwablob_cachejs)).

---

## 9. Cryptographic Specifications Summary

| Primitive                        | Parameter / Standard                               | Usage                                                                                        |
| :------------------------------- | :------------------------------------------------- | :------------------------------------------------------------------------------------------- |
| **KDF (Passphrase -> KEK/Base)** | Argon2id ($m=128\text{ MiB}, t=2, p=1$)            | Stretches user passphrase with 32-byte salt (v1 `basebits` / v2 KEK / admin)                 |
| **KDF (Recovery -> KEK)**        | HKDF-SHA-256 (`info: "tiddlypwa:recovery-kek:v2"`) | Derives 256-bit Recovery KEK from 256-bit Crockford Base32 Recovery Key                      |
| **v2 Key Wrapping**              | AES-GCM-256 + Slot/Salt AAD                        | Wraps 32-byte DEK (`basebits`) in `passphraseSlot` and `recoverySlot`                        |
| **KDF (DEK -> Operational)**     | HKDF-SHA-256                                       | Expands `basebits` into 8 AES keys, `mackey`, `pushKey`, Ed25519                             |
| **Symmetric Cipher**             | AES-GCM-256 (128-bit auth tag)                     | Authenticated encryption of metadata, body, push, envelope, and PRF wrap                     |
| **Symmetric Nonce**              | 96-bit (12-byte) CSPRNG (`crypto.getRandomValues`) | Fresh per ciphertext and per key-wrap slot                                                   |
| **Keyed MAC**                    | HMAC-SHA-256                                       | Deterministic `thash` and zero-knowledge `authcode`                                          |
| **Digital Signatures**           | Ed25519                                            | Client-signed Tier 1 server watcher modules                                                  |
| **Biometric Wrapping**           | WebAuthn PRF + HKDF-SHA-256 + AES-GCM-256          | Multi-device `prfSlots[]` hardware-backed wrapping of `basebits`                             |
| **Device Metadata Key**          | HKDF-SHA-256 (`tiddly.pwa.devices`) + AES-GCM-256  | Zero-knowledge encryption of paired device names and platform labels                         |
| **Share Metadata Key**           | HKDF-SHA-256 (`tiddly.pwa.shares`) + AES-GCM-256   | Owner-only encryption of active share link titles and metadata                               |
| **Single-Tiddler Share**         | Fragment-only `#k=` AES-GCM-256 + AAD              | Read-only shared snapshots (`AAD = tiddlypwa:share:v1:<shareId>`)                            |
| **Vault Auto-Lock**              | In-memory zeroization + Privacy Veil               | Zeroizes `basebits`, `enckeys`, `mackey`, `pushKey`, `deviceMetaKey`, `shareMetaKey` on lock |
| **Compression**                  | Gzip via Web Streams `CompressionStream`           | Pre-encryption compression for texts > 512 bytes (128 MiB cap)                               |
| **Traffic Padding**              | 256-byte block alignment                           | Elimination of granular ciphertext length leakage                                            |
