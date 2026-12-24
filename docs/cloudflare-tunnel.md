# Deploying TiddlyPWA Behind Cloudflare Tunnel

This guide describes a hardened production deployment of TiddlyPWA exposed over a Cloudflare Tunnel (`cloudflared`) with strict separation between the public wiki surface and the private Admin Console.

## 1. Architecture

The public listener (`:8000`) serves only registered wiki custom domains and never serves Admin routes. Setting `ADMIN_PORT=8001` automatically disables all Admin UI and Admin API endpoints on `:8000` (equivalent to `DISABLE_ADMIN=true` on the public listener) while exposing the Admin Console exclusively on a dedicated loopback/VPN-only listener (`:8001`).

```text
                       Internet / Browsers
                                |
                                | HTTPS (TLS 1.3, Always Use HTTPS, HSTS)
                                v
+-------------------------------------------------------------------+
|                        Cloudflare Edge                            |
|  - Request Header Transform: strip X-Forwarded-Host, Forwarded,   |
|    X-Forwarded-Prefix, X-Real-IP                                  |
|  - WAF Custom Rules: block /admin*, /api/admin/*, /*/tid.dly,     |
|    /healthz, and unauth POST /tid.dly > 256 KiB                   |
|  - Cache Rules: bypass /tid.dly, /api/*, /bootstrap.json, /s/*,   |
|    /app.html?safe=1; Auto Minify OFF; Rocket Loader OFF           |
|  - Optional Access Policy: scoped ONLY to /bootstrap.json (H4)    |
+-------------------------------------------------------------------+
                                |
                                | Outbound QUIC/HTTP2 Argo Tunnel
                                v
+-------------------------------------------------------------------+
|  Docker Host                                                      |
|                                                                   |
|  [cf_egress network] <--> cloudflared                             |
|                                |                                  |
|                                | http2Origin -> tiddlypwa:8000    |
|                                | (internal-only network: cf_edge) |
|                                v                                  |
|  +-------------------------------------------------------------+  |
|  | tiddlypwa container (non-root, read_only, cap_drop: ALL)    |  |
|  |  - Public listener :8000  (Admin disabled, wiki hosts only) |  |
|  |  - Admin listener  :8001  (published ONLY on 127.0.0.1)     |  |
|  +-------------------------------------------------------------+  |
|                                ^                                  |
|                                | 127.0.0.1:8001                   |
+--------------------------------|----------------------------------+
                                 |
                   Localhost / SSH Tunnel / Tailscale / WireGuard VPN
                                 |
                        Operator Workstation
```

Key security invariants:

- `tiddlypwa:8000` is **never** published to the host or directly reachable from the internet.
- `tiddlypwa:8001` is bound to `127.0.0.1:8001` on the Docker host (or a private Tailscale/WireGuard interface) and is **never** referenced in `cloudflared` ingress rules.
- `PROXY_MODE=cloudflare` pins host resolution strictly to the HTTP `Host` header, ignores `X-Forwarded-Host`, `Forwarded` `host=`, and `X-Forwarded-Prefix`, and extracts the client IP exclusively from `CF-Connecting-IP` when the peer IP matches `TRUSTED_PROXY_IPS`.
- `STRICT_HOST_ROUTING=true` rejects any request whose `Host` header does not match a registered wiki custom domain with `404`.

---

## 2. Hardened `docker-compose.yml`

Create a `.env` file (mode `0600`) with `ADMIN_PASSWORD_HASH`, `ADMIN_PASSWORD_SALT`, and `CLOUDFLARE_TUNNEL_TOKEN` (or mount a `cloudflared` credentials JSON + `config.yml`).

Generate admin credentials using:

```bash
docker run --rm -it ghcr.io/mblackman/tiddlypwa:latest hash-admin-password
```

Then deploy with the following `docker-compose.yml`:

```yaml
services:
  tiddlypwa:
    image: ghcr.io/mblackman/tiddlypwa:latest
    container_name: tiddlypwa
    restart: unless-stopped
    # Publish ONLY the dedicated Admin listener on host loopback (or your VPN IP).
    # NEVER publish :8000 to the host; cloudflared reaches it over cf_edge.
    ports:
      - '127.0.0.1:8001:8001'
    read_only: true
    mem_limit: 1g
    pids_limit: 128
    tmpfs:
      - /tmp:rw,noexec,nosuid,nodev,size=64m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    environment:
      - HOST=0.0.0.0
      - PORT=8000
      - DB_PATH=/data/pwa.db
      - ADMIN_PASSWORD_HASH=${ADMIN_PASSWORD_HASH}
      - ADMIN_PASSWORD_SALT=${ADMIN_PASSWORD_SALT}
      # Split-plane Admin isolation: disables Admin on :8000 and serves Admin only on :8001
      - ADMIN_PORT=8001
      - ADMIN_BIND_HOST=0.0.0.0
      - ADMIN_HOST=admin.localhost:8001
      # Cloudflare Tunnel proxy hardening
      - PROXY_MODE=cloudflare
      - TRUST_PROXY=true
      # Restrict to the cf_edge Docker bridge subnet + loopback
      - TRUSTED_PROXY_IPS=172.16.0.0/12,127.0.0.1,::1
      - STRICT_HOST_ROUTING=true
      # Optional: set VAPID_SUBJECT if using Web Push notifications
      # - VAPID_SUBJECT=mailto:admin@example.com
    volumes:
      - tiddly_data:/data
    networks:
      - cf_edge
      # Optional: attach tiddly_egress ONLY if you use Web Push or Watchers,
      # and apply the RFC1918 / link-local egress firewall rules in Section 3.
      # - tiddly_egress

  cloudflared:
    image: cloudflare/cloudflared:2025.4.0
    container_name: tiddlypwa-cloudflared
    restart: unless-stopped
    read_only: true
    mem_limit: 256m
    pids_limit: 64
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    command: tunnel --no-autoupdate --config /etc/cloudflared/config.yml run
    volumes:
      - ./cloudflared/config.yml:/etc/cloudflared/config.yml:ro
      - ./cloudflared/credentials.json:/etc/cloudflared/credentials.json:ro
    depends_on:
      tiddlypwa:
        condition: service_healthy
    networks:
      - cf_edge
      - cf_egress

volumes:
  tiddly_data:

networks:
  # Internal-only bridge shared exclusively between cloudflared and tiddlypwa.
  # Containers on this network have no default route to the internet.
  cf_edge:
    driver: bridge
    internal: true
  # Outbound internet access for cloudflared (to connect to Cloudflare edge).
  cf_egress:
    driver: bridge
  # Optional egress network for tiddlypwa if Web Push or Watchers are enabled:
  # tiddly_egress:
  #   driver: bridge
  #   ipam:
  #     config:
  #       - subnet: 172.30.10.0/24
```

Notes on `ADMIN_HOST` and `TRUSTED_PROXY_IPS`:

- If you access Admin over an SSH port-forward (`ssh -L 8001:127.0.0.1:8001 user@host`), browse to `http://admin.localhost:8001/` (modern browsers resolve `*.localhost` to `127.0.0.1`) or set `ADMIN_HOST=localhost:8001`.
- If you access Admin over Tailscale or a private internal domain (e.g., `admin.internal.ts.net`), bind `ports` to your Tailscale IP (`100.x.y.z:8001:8001`) and set `ADMIN_HOST=admin.internal.ts.net:8001` (or terminate TLS locally via `tailscale serve` and set `ADMIN_HOST=admin.internal.ts.net`).
- If you pin `cf_edge` with an explicit `ipam` subnet (for example `172.28.0.0/24`), tighten `TRUSTED_PROXY_IPS` to `172.28.0.0/24,127.0.0.1,::1`.

---

## 3. RFC1918, Link-Local, and Cloud Metadata Egress Blocking

If `tiddlypwa` is attached ONLY to the `internal: true` network `cf_edge`, it has no outbound network access at all.

If you enable **Web Push** or **Watchers** and attach an outbound network (such as `tiddly_egress` with subnet `172.30.10.0/24`), enforce host-level egress filtering in addition to TiddlyPWA's built-in SSRF checks. Block all outbound connections from `tiddlypwa` to private, loopback, link-local, and cloud instance metadata ranges:

- IPv4: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `127.0.0.0/8`
- IPv6: `fc00::/7`, `fe80::/10`

### Example `nftables` Rules (Linux Host)

```nft
table inet tiddlypwa_egress {
    set blocked_v4 {
        type ipv4_addr
        flags interval
        elements = {
            10.0.0.0/8,
            172.16.0.0/12,
            192.168.0.0/16,
            169.254.0.0/16,
            127.0.0.0/8
        }
    }

    set blocked_v6 {
        type ipv6_addr
        flags interval
        elements = {
            fc00::/7,
            fe80::/10
        }
    }

    chain forward {
        type filter hook forward priority -5; policy accept;
        # Allow return traffic for established connections
        ct state established,related accept
        # Block outbound RFC1918, loopback, and metadata targets from tiddly_egress
        ip saddr 172.30.10.0/24 ip daddr @blocked_v4 reject with icmp host-prohibited
        # If IPv6 is enabled on tiddly_egress (replace fd00:30:10::/64 with your subnet):
        # ip6 saddr fd00:30:10::/64 ip6 daddr @blocked_v6 reject with icmpv6 admin-prohibited
    }
}
```

### Example `iptables` / `ip6tables` (`DOCKER-USER` Chain)

```bash
# Allow established/related return traffic first
iptables -I DOCKER-USER 1 -s 172.30.10.0/24 -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN

# Reject private, loopback, and cloud metadata destinations (169.254.169.254, etc.)
for cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 127.0.0.0/8; do
  iptables -A DOCKER-USER -s 172.30.10.0/24 -d "$cidr" -j REJECT --reject-with icmp-host-prohibited
done

# IPv6 equivalent (if IPv6 egress is enabled on the container subnet)
for cidr6 in fc00::/7 fe80::/10; do
  ip6tables -A DOCKER-USER -s fd00:30:10::/64 -d "$cidr6" -j REJECT --reject-with icmp6-adm-prohibited
done
```

> Note: If your Docker host DNS resolver lives on an RFC1918 address (for example `192.168.1.1:53`), insert an explicit `ACCEPT`/`RETURN` rule for UDP/TCP port `53` to that resolver IP above the reject rules, or configure public DNS resolvers on the `tiddly_egress` daemon/container config.

---

## 4. `cloudflared` Configuration (`cloudflared/config.yml`)

Map only your explicit wiki custom domain(s) to `http://tiddlypwa:8000` with `http2Origin: true`, and terminate with a `404` catch-all. Never route the Admin hostname or port `8001` through the tunnel.

```yaml
tunnel: <YOUR-TUNNEL-UUID>
credentials-file: /etc/cloudflared/credentials.json

originRequest:
  http2Origin: true
  connectTimeout: 10s
  keepAliveConnections: 32
  keepAliveTimeout: 90s

ingress:
  - hostname: wiki.example.com
    service: http://tiddlypwa:8000
    originRequest:
      http2Origin: true
  # Add additional registered wiki custom domains explicitly:
  # - hostname: notes.example.com
  #   service: http://tiddlypwa:8000
  #   originRequest:
  #     http2Origin: true
  - service: http_status:404
```

Register each custom domain (`wiki.example.com`, etc.) on its corresponding wiki inside the private Admin Console (`http://admin.localhost:8001/`). Without a matching custom domain record, `STRICT_HOST_ROUTING=true` returns `404`.

---

## 5. Cloudflare Dashboard Rules

Configure the following rules in the Cloudflare Dashboard for your zone (`example.com`). Scope each rule to your wiki hostname(s) (for example `http.host in {"wiki.example.com"}`).

### 5.1 Request Header Transform Rule (Modify Request Header)

Navigate to **Rules -> Transform Rules -> Modify Request Header** and create a rule matching your wiki hostname(s):

- **When incoming requests match**: `http.host in {"wiki.example.com"}`
- **Action - Remove header**:
  - `X-Forwarded-Host`
  - `Forwarded`
  - `X-Forwarded-Prefix`
  - `X-Real-IP`

This strips attacker-supplied proxy headers at the Cloudflare edge before traffic enters the tunnel, complementing TiddlyPWA's `PROXY_MODE=cloudflare` enforcement.

### 5.2 WAF Custom Rules

Navigate to **Security -> WAF -> Custom rules** and add two rules:

#### Rule A: Block Admin, Halftoken-Prefixed RPC, and Health Endpoints

- **Action**: `Block`
- **Expression**:

```text
(http.host in {"wiki.example.com"}) and (
  http.request.uri.path eq "/admin" or
  starts_with(http.request.uri.path, "/admin/") or
  starts_with(http.request.uri.path, "/api/admin/") or
  http.request.uri.path eq "/healthz" or
  (ends_with(http.request.uri.path, "/tid.dly") and http.request.uri.path ne "/tid.dly")
)
```

#### Rule B: Block Oversized Unauthenticated `POST /tid.dly` (> 256 KiB)

TiddlyPWA enforces a 256 KiB (`262144` bytes) pre-auth request body cap natively (returning `413`). Blocking oversized unauthenticated requests at the edge avoids consuming origin bandwidth and tunnel capacity:

- **Action**: `Block`
- **Expression**:

```text
(http.host in {"wiki.example.com"}) and
(http.request.method eq "POST") and
(http.request.uri.path eq "/tid.dly") and
(not any(http.request.headers.names[*] eq "x-tiddlypwa-device-proof")) and
(
  any(http.request.headers["content-length"][*] gt "262144") or
  len(http.request.body.raw) > 262144
)
```

> Note: Depending on your Cloudflare plan, `http.request.body.raw` or numeric header comparison syntax may vary. If your plan uses regex matching on headers instead of `to_number`, match `Content-Length` >= 262144 bytes or rely on TiddlyPWA's built-in `413` pre-auth body cap (which `scripts/verify_public_exposure.sh` accepts as `413` or `403`).

### 5.3 Cache Rules and Speed Optimizations

Navigate to **Caching -> Cache Rules**:

1. **Bypass Cache on Dynamic, Auth, and Safe-Mode Routes** (mandatory):
   - **Expression**:
     ```text
     (http.host in {"wiki.example.com"}) and (
       http.request.uri.path eq "/tid.dly" or
       starts_with(http.request.uri.path, "/api/") or
       http.request.uri.path eq "/bootstrap.json" or
       starts_with(http.request.uri.path, "/s/") or
       (http.request.uri.path eq "/app.html" and http.request.uri.query contains "safe=1")
     )
     ```
   - **Cache eligibility**: `Bypass cache`
   - Covers `/tid.dly`, `/api/events` (SSE), `/api/shares/*`, `/bootstrap.json`, `/s/*`, and `/app.html?safe=1`.

2. **Optional Edge Cache for Static PWA Shell** (optional):
   - **Expression**:
     ```text
     (http.host in {"wiki.example.com"}) and (
       (http.request.uri.path eq "/app.html" and not (http.request.uri.query contains "safe=1")) or
       http.request.uri.path eq "/sw.js" or
       http.request.uri.path eq "/manifest.webmanifest"
     )
     ```
   - **Cache eligibility**: `Eligible for cache` with **Origin Cache-Control** respected (TiddlyPWA sends `Cache-Control: no-cache` + strong/weak `ETag`, so Cloudflare revalidates cheaply via `304`).

3. **Disable HTML/JS Rewriters** (mandatory):
   - Under **Speed -> Optimization -> Content Optimization**:
     - Turn **OFF** **Auto Minify** (HTML, CSS, JS) if enabled on your zone.
     - Turn **OFF** **Rocket Loader**.
   - These features mutate inline TiddlyWiki payloads and scripts, breaking CSP enforcement and Service Worker integrity.

### 5.4 SSL/TLS and SSE (`/api/events`) Notes

- **SSL/TLS Mode**: Set **SSL/TLS -> Overview** to **Full (Strict)** (Argo Tunnel connections are mutually authenticated and encrypted end-to-end between `cloudflared` and Cloudflare's edge).
- **Always Use HTTPS**: Enable under **SSL/TLS -> Edge Certificates**.
- **HSTS**: Enable **HTTP Strict Transport Security (HSTS)** with `max-age=31536000` (12 months) and `Include subdomains` (TiddlyPWA also emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` whenever `X-Forwarded-Proto: https` is present).
- **SSE Keepalives**: TiddlyPWA's SSE broker (`/api/events`) sends a keepalive heartbeat every **25 seconds**, well below Cloudflare's ~100-second `524` idle timeout. Keeping `http2Origin: true` in `cloudflared` ensures SSE streams multiplex cleanly alongside concurrent `/tid.dly` sync requests.

### 5.5 Protecting `/bootstrap.json` (`keyEnvelope`) - Guidance for H4

`GET /bootstrap.json` returns the wiki's `keyEnvelope` (Argon2id parameters, salt, and KEK-wrapped DEK) so a new browser or device can derive the KEK locally and unlock the encrypted vault. Because an offline attacker who downloads `bootstrap.json` can attempt passphrase guesses against `keyEnvelope`, follow one or both controls:

1. **Primary Control - High-Entropy Vault Secret**:
   - Use a strong passphrase (at least 5 random Diceware words / 20+ random characters) or the generated Crockford Base32 Recovery Key.
2. **Optional Defense-in-Depth - Scoped Cloudflare Access Policy**:
   - In **Zero Trust -> Access -> Applications**, create a Self-Hosted application matching **ONLY** the exact path:
     - Domain: `wiki.example.com`
     - Path: `/bootstrap.json`
   - **Do NOT** place Cloudflare Access in front of `/tid.dly`, `/api/events`, `/app.html`, `/sw.js`, or `/manifest.webmanifest`.
   - **Why**: Background PWA sync, Service Worker updates, and long-lived SSE connections authenticate using cryptographic Ed25519 device proofs (`x-tiddlypwa-device-proof`) rather than browser cookies. If Cloudflare Access covers `/tid.dly` or `/api/events`, background sync silently fails with `302` redirects to the Access login page whenever the Access session cookie expires. Scoping Access exclusively to `/bootstrap.json` gates initial vault unlock and new-device bootstrap behind Cloudflare Access while allowing paired devices to sync uninterrupted.

---

## 6. Post-Deployment Verification

Run the included black-box exposure verifier against your public wiki URL after deploying:

```bash
./scripts/verify_public_exposure.sh https://wiki.example.com admin.localhost:8001
```

The script requires only `curl` and standard POSIX utilities (no `jq` or `python3`), works on macOS and Linux, and exits non-zero if any check fails:

1. **Admin & Internal Isolation**: Confirms `/admin/app.js`, `/admin/app.css`, `/api/admin/rpc`, `/api/admin/backup`, `/api/admin/templates`, `/healthz`, and admin RPCs posted to `/tid.dly` all return `404` or `403`, and `GET /` does not return `200` with Admin Console HTML.
2. **Header Spoofing Fail-Closed**: Sends spoofed `X-Forwarded-Host`, `Forwarded`, and `X-Forwarded-Prefix: /evil` headers against `/`, `/admin/app.js`, `/api/admin/rpc`, and `/bootstrap.json` and verifies admin routes stay blocked and neither `Location` nor `bootstrap.json` `endpoint` reflects `/evil`.
3. **Halftoken Prefix Oracle Closed**: Probes a 22-character prefix against `GET /<22char>/bootstrap.json` and `POST /tid.dly` (`op: pairing_claim`) and verifies `404` or `403`.
4. **Pre-Auth Body Cap**: Sends an unauthenticated ~270 KiB `POST /tid.dly` without `x-tiddlypwa-device-proof` and verifies `413` (origin cap) or `403` (WAF block).
5. **Security Headers**: Verifies `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Strict-Transport-Security` (over HTTPS), `Content-Security-Policy` on `/app.html`, `X-Robots-Tag: noindex, nofollow` on `/bootstrap.json`, and absence of `Access-Control-Allow-Origin: *`.
