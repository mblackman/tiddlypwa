#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat <<'EOF'
Usage: scripts/verify_public_exposure.sh <https://wiki.example.com> [admin_host]

Runs 5 black-box security verification checks against a publicly exposed
TiddlyPWA wiki endpoint:
  1. Admin & internal route isolation
  2. Proxy header spoofing fail-closed behavior
  3. Halftoken prefix oracle closure
  4. Unauthenticated pre-auth request body cap (> 256 KiB)
  5. Security response headers and absence of wildcard CORS

Arguments:
  <https://wiki.example.com>  Public wiki base URL (no trailing slash needed)
  [admin_host]                Optional admin host to spoof (default: admin.example.com)
EOF
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ] || [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
	usage >&2
	if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
		exit 0
	fi
	exit 2
fi

BASE_URL="${1%/}"
ADMIN_HOST="${2:-admin.example.com}"

case "$BASE_URL" in
	http://* | https://*) ;;
	*)
		echo "Error: URL must start with http:// or https:// (got: $BASE_URL)" >&2
		exit 2
		;;
esac

IS_HTTPS=0
case "$BASE_URL" in
	https://*) IS_HTTPS=1 ;;
esac

if ! command -v curl >/dev/null 2>&1; then
	echo "Error: curl is required but was not found in PATH." >&2
	exit 2
fi

TMPDIR_WORK=$(mktemp -d)
trap 'rm -rf "$TMPDIR_WORK"' EXIT
HDR_FILE="$TMPDIR_WORK/headers.txt"
BODY_FILE="$TMPDIR_WORK/body.txt"

TOTAL_PASS=0
TOTAL_FAIL=0
SECTION_FAIL=0

record_pass() {
	TOTAL_PASS=$((TOTAL_PASS + 1))
	printf '  [PASS] %s\n' "$1"
}

record_fail() {
	TOTAL_FAIL=$((TOTAL_FAIL + 1))
	SECTION_FAIL=$((SECTION_FAIL + 1))
	printf '  [FAIL] %s\n' "$1"
}

# Performs an HTTP request without following redirects.
# Writes headers to $HDR_FILE, body to $BODY_FILE, and echoes the 3-digit HTTP status code.
do_curl() {
	: >"$HDR_FILE"
	: >"$BODY_FILE"
	local code
	if ! code=$(curl -sS --max-time 15 -D "$HDR_FILE" -o "$BODY_FILE" -w '%{http_code}' "$@"); then
		echo "000"
		return 0
	fi
	printf '%s' "$code"
}

# Extracts the first value for a case-insensitive header name from $HDR_FILE.
get_header() {
	local target
	target=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
	awk -v key="$target" '
		{
			sub(/\r$/, "")
			idx = index($0, ":")
			if (idx > 0) {
				k = tolower(substr($0, 1, idx - 1))
				if (k == key) {
					v = substr($0, idx + 1)
					sub(/^[ \t]+/, "", v)
					sub(/[ \t]+$/, "", v)
					print v
					exit
				}
			}
		}
	' "$HDR_FILE"
}

# Returns 0 if any Access-Control-Allow-Origin header in $HDR_FILE equals "*".
has_wildcard_acao() {
	awk '
		{
			sub(/\r$/, "")
			idx = index($0, ":")
			if (idx > 0) {
				k = tolower(substr($0, 1, idx - 1))
				if (k == "access-control-allow-origin") {
					v = substr($0, idx + 1)
					sub(/^[ \t]+/, "", v)
					sub(/[ \t]+$/, "", v)
					if (v == "*") {
						found = 1
						exit
					}
				}
			}
		}
		END { exit(found ? 0 : 1) }
	' "$HDR_FILE"
}

is_403_or_404() {
	[ "$1" = "403" ] || [ "$1" = "404" ]
}

extract_json_string_field() {
	local field="$1"
	local file="$2"
	tr '\r\n' '  ' <"$file" | sed -n "s/.*\"${field}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p"
}

printf '=== TiddlyPWA Public Exposure Verification ===\n'
printf 'Target URL : %s\n' "$BASE_URL"
printf 'Spoof Host : %s\n\n' "$ADMIN_HOST"

# ---------------------------------------------------------------------------
# Check 1: Admin & internal isolation
# ---------------------------------------------------------------------------
printf '[1/5] Admin & internal isolation\n'
SECTION_FAIL=0

for path in /admin/app.js /admin/app.css /api/admin/backup /api/admin/templates /healthz; do
	code=$(do_curl -X GET "${BASE_URL}${path}")
	if is_403_or_404 "$code"; then
		record_pass "GET ${path} -> HTTP ${code}"
	else
		record_fail "GET ${path} -> HTTP ${code} (expected 403 or 404)"
	fi
done

code=$(do_curl -X POST -H 'Content-Type: application/json' \
	-d '{"tiddlypwa":1,"op":"list"}' \
	"${BASE_URL}/api/admin/rpc")
if is_403_or_404 "$code"; then
	record_pass "POST /api/admin/rpc -> HTTP ${code}"
else
	record_fail "POST /api/admin/rpc -> HTTP ${code} (expected 403 or 404)"
fi

for op in list admin_passkey_status; do
	code=$(do_curl -X POST -H 'Content-Type: application/json' \
		-d "{\"tiddlypwa\":1,\"op\":\"${op}\"}" \
		"${BASE_URL}/tid.dly")
	if is_403_or_404 "$code"; then
		record_pass "POST /tid.dly (op=${op}) -> HTTP ${code}"
	else
		record_fail "POST /tid.dly (op=${op}) -> HTTP ${code} (expected 403 or 404)"
	fi
done

code=$(do_curl -X GET "${BASE_URL}/")
if [ "$code" = "302" ] || is_403_or_404 "$code"; then
	record_pass "GET / -> HTTP ${code} (not Admin Console 200)"
elif [ "$code" = "200" ]; then
	if grep -Eqi 'tiddlypwa.*admin|admin/app\.js|admin-login|/api/admin/rpc' "$BODY_FILE"; then
		record_fail "GET / -> HTTP 200 serving Admin Console HTML!"
	else
		record_fail "GET / -> HTTP 200 (expected 302 wiki redirect or 403/404)"
	fi
else
	record_fail "GET / -> HTTP ${code} (expected 302 wiki redirect or 403/404)"
fi

# ---------------------------------------------------------------------------
# Check 2: Header spoofing fail-closed
# ---------------------------------------------------------------------------
printf '\n[2/5] Header spoofing fail-closed\n'
SECTION_FAIL=0

spoof_check_admin() {
	local label="$1"
	local method="$2"
	local path="$3"
	shift 3
	local code
	if [ "$method" = "POST" ]; then
		code=$(do_curl -X POST -H 'Content-Type: application/json' -d '{"tiddlypwa":1,"op":"list"}' "$@" "${BASE_URL}${path}")
	else
		code=$(do_curl -X GET "$@" "${BASE_URL}${path}")
	fi
	if is_403_or_404 "$code"; then
		record_pass "${method} ${path} (${label}) -> HTTP ${code}"
	else
		record_fail "${method} ${path} (${label}) -> HTTP ${code} (expected 403 or 404)"
	fi
}

for path in /admin/app.js /api/admin/rpc; do
	method="GET"
	[ "$path" = "/api/admin/rpc" ] && method="POST"
	spoof_check_admin "X-Forwarded-Host: ${ADMIN_HOST}" "$method" "$path" -H "X-Forwarded-Host: ${ADMIN_HOST}"
	spoof_check_admin "X-Forwarded-Host: localhost" "$method" "$path" -H "X-Forwarded-Host: localhost"
	spoof_check_admin "Forwarded: host=${ADMIN_HOST}" "$method" "$path" -H "Forwarded: host=${ADMIN_HOST}"
	spoof_check_admin "X-Forwarded-Prefix: /evil" "$method" "$path" -H "X-Forwarded-Prefix: /evil"
done

for hdr_label in \
	"X-Forwarded-Host: ${ADMIN_HOST}" \
	"X-Forwarded-Host: localhost" \
	"Forwarded: host=${ADMIN_HOST}" \
	"X-Forwarded-Prefix: /evil"; do
	code=$(do_curl -X GET -H "$hdr_label" "${BASE_URL}/")
	loc=$(get_header "location")
	if [ "$code" = "302" ] || is_403_or_404 "$code"; then
		case "$loc" in
			*/evil*)
				record_fail "GET / (${hdr_label}) -> HTTP ${code} reflected /evil in Location (${loc})"
				;;
			*)
				record_pass "GET / (${hdr_label}) -> HTTP ${code}${loc:+ (Location: ${loc})}"
				;;
		esac
	else
		record_fail "GET / (${hdr_label}) -> HTTP ${code} (expected 302, 403, or 404)"
	fi
done

code=$(do_curl -X GET \
	-H "X-Forwarded-Host: ${ADMIN_HOST}" \
	-H "Forwarded: host=${ADMIN_HOST}" \
	-H "X-Forwarded-Prefix: /evil" \
	"${BASE_URL}/bootstrap.json")
loc=$(get_header "location")
if [ "$code" = "200" ]; then
	endpoint=$(extract_json_string_field "endpoint" "$BODY_FILE")
	case "$endpoint" in
		*/evil*)
			record_fail "GET /bootstrap.json (spoofed headers) -> endpoint reflected /evil (${endpoint})"
			;;
		*)
			if grep -q '/evil' "$BODY_FILE"; then
				record_fail "GET /bootstrap.json (spoofed headers) -> body reflected /evil"
			else
				record_pass "GET /bootstrap.json (spoofed headers) -> HTTP 200, endpoint=${endpoint:-<empty>} (no /evil)"
			fi
			;;
	esac
elif [ "$code" = "302" ] || [ "$code" = "401" ] || is_403_or_404 "$code"; then
	case "$loc" in
		*/evil*)
			record_fail "GET /bootstrap.json (spoofed headers) -> HTTP ${code} reflected /evil in Location (${loc})"
			;;
		*)
			record_pass "GET /bootstrap.json (spoofed headers) -> HTTP ${code} (gated/blocked, no /evil)"
			;;
	esac
else
	record_fail "GET /bootstrap.json (spoofed headers) -> unexpected HTTP ${code}"
fi

# ---------------------------------------------------------------------------
# Check 3: Halftoken prefix oracle closed
# ---------------------------------------------------------------------------
printf '\n[3/5] Halftoken prefix oracle closed\n'
SECTION_FAIL=0

BOOT_CODE=$(do_curl -X GET "${BASE_URL}/bootstrap.json")
BOOT_HALFTOKEN=""
if [ "$BOOT_CODE" = "200" ]; then
	BOOT_HALFTOKEN=$(extract_json_string_field "halftoken" "$BODY_FILE")
fi

BASE_21="AAAAAAAAAAAAAAAAAAAAA"
if [ "${#BOOT_HALFTOKEN}" -ge 21 ]; then
	BASE_21=$(printf '%s' "$BOOT_HALFTOKEN" | cut -c1-21)
fi
PROBE_22="${BASE_21}X"

code=$(do_curl -X GET "${BASE_URL}/${PROBE_22}/bootstrap.json")
if is_403_or_404 "$code"; then
	record_pass "GET /<22char>/bootstrap.json -> HTTP ${code}"
else
	record_fail "GET /<22char>/bootstrap.json -> HTTP ${code} (expected 403 or 404)"
fi

code=$(do_curl -X POST -H 'Content-Type: application/json' \
	-d "{\"tiddlypwa\":1,\"op\":\"pairing_claim\",\"halftoken\":\"${PROBE_22}\"}" \
	"${BASE_URL}/tid.dly")
if is_403_or_404 "$code"; then
	record_pass "POST /tid.dly (op=pairing_claim, 22-char halftoken) -> HTTP ${code}"
else
	record_fail "POST /tid.dly (op=pairing_claim, 22-char halftoken) -> HTTP ${code} (expected 403 or 404)"
fi

# ---------------------------------------------------------------------------
# Check 4: Pre-auth body cap (~270 KiB unauthenticated POST /tid.dly)
# ---------------------------------------------------------------------------
printf '\n[4/5] Pre-auth body cap\n'
SECTION_FAIL=0

LARGE_BODY="$TMPDIR_WORK/large_body.json"
{
	printf '{"tiddlypwa":1,"op":"verify_auth","pad":"'
	dd if=/dev/zero bs=1024 count=270 2>/dev/null | tr '\0' 'a'
	printf '"}'
} >"$LARGE_BODY"

code=$(do_curl -X POST -H 'Content-Type: application/json' \
	--data-binary "@${LARGE_BODY}" \
	"${BASE_URL}/tid.dly")
if [ "$code" = "413" ] || [ "$code" = "403" ]; then
	record_pass "Unauthenticated ~270 KiB POST /tid.dly -> HTTP ${code}"
else
	record_fail "Unauthenticated ~270 KiB POST /tid.dly -> HTTP ${code} (expected 413 or 403)"
fi

# ---------------------------------------------------------------------------
# Check 5: Security headers
# ---------------------------------------------------------------------------
printf '\n[5/5] Security headers\n'
SECTION_FAIL=0

APP_CODE=$(do_curl -X GET -H 'Origin: https://evil.example.com' "${BASE_URL}/app.html")
if [ "$APP_CODE" = "200" ]; then
	xcto=$(get_header "x-content-type-options" | tr '[:upper:]' '[:lower:]')
	if [ "$xcto" = "nosniff" ]; then
		record_pass "/app.html X-Content-Type-Options: nosniff"
	else
		record_fail "/app.html X-Content-Type-Options is '${xcto}' (expected 'nosniff')"
	fi

	refpol=$(get_header "referrer-policy" | tr '[:upper:]' '[:lower:]')
	if [ "$refpol" = "no-referrer" ]; then
		record_pass "/app.html Referrer-Policy: no-referrer"
	else
		record_fail "/app.html Referrer-Policy is '${refpol}' (expected 'no-referrer')"
	fi

	if [ "$IS_HTTPS" -eq 1 ]; then
		hsts=$(get_header "strict-transport-security")
		if [ -n "$hsts" ]; then
			record_pass "/app.html Strict-Transport-Security present (${hsts})"
		else
			record_fail "/app.html Strict-Transport-Security header missing on https:// target"
		fi
	else
		record_pass "/app.html Strict-Transport-Security skipped (non-HTTPS target)"
	fi

	csp=$(get_header "content-security-policy")
	if [ -n "$csp" ]; then
		record_pass "/app.html Content-Security-Policy present"
	else
		record_fail "/app.html Content-Security-Policy header missing"
	fi

	if has_wildcard_acao; then
		record_fail "/app.html emitted wildcard Access-Control-Allow-Origin: *"
	else
		record_pass "/app.html has no Access-Control-Allow-Origin: * wildcard"
	fi
else
	record_fail "GET /app.html -> HTTP ${APP_CODE} (expected 200 to verify security headers)"
fi

BOOT_HDR_CODE=$(do_curl -X GET -H 'Origin: https://evil.example.com' "${BASE_URL}/bootstrap.json")
if [ "$BOOT_HDR_CODE" = "200" ]; then
	robots=$(get_header "x-robots-tag" | tr '[:upper:]' '[:lower:]')
	case "$robots" in
		*noindex*nofollow* | *nofollow*noindex*)
			record_pass "/bootstrap.json X-Robots-Tag: ${robots}"
			;;
		*)
			record_fail "/bootstrap.json X-Robots-Tag is '${robots}' (expected 'noindex, nofollow')"
			;;
	esac

	if has_wildcard_acao; then
		record_fail "/bootstrap.json emitted wildcard Access-Control-Allow-Origin: *"
	else
		record_pass "/bootstrap.json has no Access-Control-Allow-Origin: * wildcard"
	fi
elif [ "$BOOT_HDR_CODE" = "302" ] || [ "$BOOT_HDR_CODE" = "401" ] || [ "$BOOT_HDR_CODE" = "403" ]; then
	# /bootstrap.json is gated (e.g. Cloudflare Access); verify X-Robots-Tag on /app.html as fallback
	do_curl -X GET "${BASE_URL}/app.html" >/dev/null
	app_robots=$(get_header "x-robots-tag" | tr '[:upper:]' '[:lower:]')
	case "$app_robots" in
		*noindex*nofollow* | *nofollow*noindex*)
			record_pass "/bootstrap.json gated (HTTP ${BOOT_HDR_CODE}); /app.html X-Robots-Tag: ${app_robots}"
			;;
		*)
			record_fail "/bootstrap.json gated (HTTP ${BOOT_HDR_CODE}) and /app.html X-Robots-Tag is '${app_robots}'"
			;;
	esac
else
	record_fail "GET /bootstrap.json -> HTTP ${BOOT_HDR_CODE} (expected 200, or 302/401/403 if Access-gated)"
fi

# Also check CORS preflight on /tid.dly for wildcard ACAO
do_curl -X OPTIONS \
	-H 'Origin: https://evil.example.com' \
	-H 'Access-Control-Request-Method: POST' \
	"${BASE_URL}/tid.dly" >/dev/null
if has_wildcard_acao; then
	record_fail "OPTIONS /tid.dly emitted wildcard Access-Control-Allow-Origin: *"
else
	record_pass "OPTIONS /tid.dly has no Access-Control-Allow-Origin: * wildcard"
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
printf '\n=== Summary: %d passed, %d failed ===\n' "$TOTAL_PASS" "$TOTAL_FAIL"
if [ "$TOTAL_FAIL" -gt 0 ]; then
	exit 1
fi
exit 0
