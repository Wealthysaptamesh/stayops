#!/usr/bin/env bash
# Checks a running StayOps from outside, the way a visitor reaches it. Exits non-zero on the first failure.
#   deploy/smoke-test.sh <app host> <book host> <apex host> [--resolve <address>] [--insecure]
# --resolve sends every request to that address (to test before DNS points at the server). --insecure accepts a
# local certificate, for a test on a computer with Caddy's internal certificate authority.
set -euo pipefail
app="$1" book="$2" apex="$3"; shift 3
extra=()
while [ $# -gt 0 ]; do
  case "$1" in
    --resolve) address="$2"; extra+=(--resolve "$app:443:$address" --resolve "$book:443:$address" --resolve "$apex:443:$address" --resolve "$apex:80:$address"); shift 2 ;;
    --insecure) extra+=(-k); shift ;;
    *) echo "Unknown option $1" >&2; exit 2 ;;
  esac
done
c() { curl -sS --max-time 20 "${extra[@]}" "$@"; }
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1" >&2; exit 1; }

[ "$(c -o /dev/null -w '%{http_code} %{redirect_url}' "https://$apex/x")" = "308 https://$app/x" ] && pass "apex redirects to the staff app" || fail "apex redirect"
headers="$(c -D - -o /dev/null "https://$app/sign-in")"
grep -q '^HTTP/[0-9.]* 200' <<<"$headers" && pass "staff sign-in page" || fail "staff sign-in page"
grep -qi '^content-security-policy: .*nonce-' <<<"$headers" && pass "page script policy with a nonce" || fail "script policy"
grep -qi '^strict-transport-security:' <<<"$headers" && pass "HSTS" || fail "HSTS"
grep -qi '^x-frame-options: deny' <<<"$headers" && pass "no framing" || fail "frame header"
[ "$(c "https://$app/api/auth/config")" = '{"mode":"oidc"}' ] && pass "staff app reaches the API" || fail "API through the staff app"
[ "$(c -o /dev/null -w '%{http_code}' "https://$app/api/auth/session")" = "401" ] && pass "signed-out session refused" || fail "signed-out session"
code="$(c -o /dev/null -w '%{http_code}' -X POST "https://$app/api/internal/cycle")"
[ "$code" = "404" ] || [ "$code" = "401" ] && pass "scheduled pass not open to the public ($code)" || fail "scheduled pass answered $code"
[ "$(c -o /dev/null -w '%{http_code}' "https://$book/")" = "200" ] && pass "guest site" || fail "guest site"
# On the shared booking host the first path segment names the hotel, so the API is asked through a hotel's path.
c "https://$book/smoke-check/api/public/site" | grep -q '"error"\|"hotel"' && pass "guest site reaches the API" || fail "API through the guest site"
target="${address:-$app}"
if curl -sS --max-time 5 -o /dev/null "http://$target:4000/v1/auth/config" 2>/dev/null; then fail "the API answers on port 4000 from outside"; else pass "API has no public port"; fi
echo "All checks passed."
