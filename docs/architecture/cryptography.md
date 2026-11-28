# Cryptography & Zero-Knowledge Security Model

TiddlyPWA enforces an **end-to-end, zero-knowledge encryption architecture**. The sync server functions strictly as an encrypted blob store and is cryptographically blind to wiki content, tiddler titles, tags, and custom fields.

---

## 1. Threat Model & Security Boundaries

### Assumed Adversaries

| Threat Actor                                                                        | Capabilities                                                                   | TiddlyPWA Defenses                                                                                                                                                                             |
| :---------------------------------------------------------------------------------- | :----------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Passive Server Snooper** (Hosting provider, network sniffer, cloud operator)      | Full read access to server SQLite database, filesystem, and transport streams. | **Complete Protection**: Content is AES-GCM-256 encrypted before transmission. Titles are keyed HMAC digests. Payloads are padded to prevent length leakage.                                   |
| **Active Server Attacker**                                                          | Can modify SQLite rows, tamper with network packets, or forge timestamps.      | **Tamper Detection**: AES-GCM authenticated tags reject modified ciphertexts. Timestamps are cross-checked (`ETIMESYNC` < 60s). Authcodes prevent cross-wiki tampering.                        |
| **Local Device Unauthorized User** (Friend inspecting device, lost unlocked laptop) | Physical access to browser window when closed.                                 | **Protected by Default**: Unless "Remember Password" or WebAuthn biometrics is explicitly enabled, encryption keys reside purely in volatile JS memory and are destroyed when the tab closes.  |
| **Malicious App Host (Active Server Update)**                                       | Attacker replaces `app.html` on the server with malicious JavaScript.          | **Architectural Isolation**: Custom app uploads are disabled by default (`ALLOW_CUSTOM_APP_UPLOAD=false`). Users can also host `app.html` independently while pointing sync to another server. |

---

## 2. Key Derivation Hierarchy

```mermaid
flowchart TD
    Pass["Master Passphrase (User Input)"]
    Salt["32-Byte Cryptographic Salt (crypto.getRandomValues)"]
    WASM["Argon2id WASM Worker (argon2ian.js)\nm=131072 KiB (128 MiB), t=2 iterations, p=1"]

    Pass --> WASM
    Salt --> WASM
    WASM -->|"32-Byte Stretched Key Material (basebits)"| BaseKey["HKDF Base Key (WebCrypto importKey)"]

    subgraph HKDF ["HKDF-SHA-256 Key Derivation"]
        BaseKey -->|"salt: 'tiddly.pwa.tiddlers.0..7'"| K07["8x AES-GCM-256 Content Keys"]
        BaseKey -->|"salt: 'tiddly.pwa.titles'"| KMAC["HMAC-SHA-256 Key (mackey)"]
        BaseKey -->|"salt: 'tiddly.pwa.push'"| KPUSH["AES-GCM-256 Push Key (pushKey)"]
        BaseKey -->|"salt: 'tiddly.pwa.watchers.ed25519'"| KED["Ed25519 Watcher Signing Keypair"]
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

### 2.2 Server-Side Argon2 Worker Isolation (`server/argon_worker.ts`)

Administrative password verification (`ADMIN_PASSWORD_HASH` / `ADMIN_PASSWORD_SALT`) runs on the server inside an isolated, zero-permission Deno Worker (`new Worker(new URL('./argon_worker.ts', import.meta.url).href, { type: 'module', deno: { permissions: 'none' } })`):

- Prevents CPU-intensive Argon2 verification from blocking the main HTTP/SSE event loop.
- Enforces a 5-second per-verification timeout and terminates the worker on completion or failure.
- Caps concurrent in-flight verifications at `4` (`ADMIN_VERIFY_MAX_INFLIGHT = 4`), returning `429 ERATELIMIT` when saturated.
- Server-side secret comparisons (`authcode`, `watcher_pubkey`, `browserToken`) use `constantTimeEqual` (`SHA-256` digest comparison via `node:crypto` `timingSafeEqual`).

### 2.3 HKDF-SHA-256 Key Expansion

WebCrypto derives the primary HKDF key using the raw 32 bytes (`basebits`) from Argon2id:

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

### 2.4 WebAuthn PRF Biometric Unlock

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

## 7. Data Packing, Compression & Padding (`encoding.js`)

Before AES-GCM encryption, plaintext payloads undergo serialization, optional compression, and block padding in [`plugins/tiddlypwa/encoding.js`](../../plugins/tiddlypwa/encoding.js):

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
3. **Eager Loading Exceptions (`mustEagerLoad`)**:
   - System tiddlers (`$:/...`) and tiddlers tagged with system tags are always eagerly decrypted during startup to ensure UI widgets and macros function without delay.

---

## 9. Cryptographic Specifications Summary

| Primitive                    | Parameter / Standard                               | Usage                                                              |
| :--------------------------- | :------------------------------------------------- | :----------------------------------------------------------------- |
| **KDF (Passphrase -> Base)** | Argon2id ($m=128\text{ MiB}, t=2, p=1$)            | Stretches user password with 32-byte salt (client & server worker) |
| **KDF (Base -> Keys)**       | HKDF-SHA-256                                       | Expands `basebits` into 8 AES keys, `mackey`, `pushKey`, Ed25519   |
| **Symmetric Cipher**         | AES-GCM-256 (128-bit auth tag)                     | Authenticated encryption of metadata, body, push, and PRF wrap     |
| **Symmetric Nonce**          | 96-bit (12-byte) CSPRNG (`crypto.getRandomValues`) | Fresh per ciphertext encryption                                    |
| **Keyed MAC**                | HMAC-SHA-256                                       | Deterministic `thash` and zero-knowledge `authcode`                |
| **Digital Signatures**       | Ed25519                                            | Client-signed Tier 1 server watcher modules                        |
| **Biometric Wrapping**       | WebAuthn PRF + HKDF-SHA-256 + AES-GCM-256          | Hardware-backed wrapping of `basebits` in IndexedDB `session`      |
| **Compression**              | Gzip via Web Streams `CompressionStream`           | Pre-encryption compression for texts > 512 bytes (128 MiB cap)     |
| **Traffic Padding**          | 256-byte block alignment                           | Elimination of granular ciphertext length leakage                  |
