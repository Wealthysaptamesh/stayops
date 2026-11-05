#!/usr/bin/env bash
# CI only. Starts the API and worker from a production-only install, with settings passed through the environment as a
# host would pass them, and checks they come up in production mode. Nothing here contacts a real provider: the
# identity provider is only looked up at sign-in, and its address is a reserved name. See docs/CI.md.
set -euo pipefail

if [ "${CI:-}" != "true" ]; then
  echo "This script is for CI runners only."
  exit 1
fi

# A production-only install has no package the lockfile marks as development only. Optional peers of production
# packages, such as Playwright for Next.js, are kept by npm and are not development-only.
node -e "
const fs = require('node:fs');
const dev = Object.entries(require('./package-lock.json').packages).filter(([path, p]) => p.dev === true && path.startsWith('node_modules/') && fs.existsSync(path));
if (dev.length) { console.log('::error::' + dev.length + ' development-only packages are installed, such as ' + dev.slice(0, 3).map(([path]) => path).join(', ')); process.exit(1); }
console.log('Production-only install: no development-only package is present');
"

value() { grep -E "^$1=" .env | cut -d= -f2-; }
client_secret=$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")
echo "::add-mask::$client_secret"
api_log="${RUNNER_TEMP:?}/stayops-production-api.log"
worker_log="${RUNNER_TEMP:?}/stayops-production-worker.log"

# Production reads no .env file. These are the values a secret manager would inject.
env NODE_ENV=production \
  DATABASE_URL="$(value DATABASE_URL)" \
  REDIS_URL="$(value REDIS_URL)" \
  SESSION_SECRET="$(value SESSION_SECRET)" \
  IDENTITY_PROVIDER=oidc \
  OIDC_ISSUER=https://id.example.invalid \
  OIDC_CLIENT_ID=stayops-ci \
  OIDC_CLIENT_SECRET="$client_secret" \
  APP_BASE_URL=https://app.example.invalid \
  MANAGER_WEB_URL=https://app.example.invalid \
  TRUSTED_PROXIES=loopback \
  API_PORT=4000 \
  nohup npm run start:production -w @stayops/api > "$api_log" 2>&1 &

env NODE_ENV=production \
  DATABASE_URL="$(value DATABASE_URL)" \
  REDIS_URL="$(value REDIS_URL)" \
  nohup npm run start:production -w @stayops/worker > "$worker_log" 2>&1 &

fail() {
  echo "::error::$1"
  echo "--- API log"; tail -n 40 "$api_log" || true
  echo "--- worker log"; tail -n 40 "$worker_log" || true
  exit 1
}

for _ in $(seq 1 60); do
  curl -fs -o /dev/null --max-time 5 http://127.0.0.1:4000/v1/auth/config && break
  sleep 2
done
config=$(curl -fsS --max-time 5 http://127.0.0.1:4000/v1/auth/config) || fail "The API did not start in production mode"
[ "$config" = '{"mode":"oidc"}' ] || fail "The API reports sign-in mode $config, expected oidc"
echo "API started in production mode with OIDC sign-in"

picker=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"subject":"demo:manager"}' http://127.0.0.1:4000/v1/auth/dev-sign-in)
[ "$picker" = "404" ] || fail "The account picker answered $picker in production, expected 404"
simulator=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:4000/v1/public/simulator/pay)
[ "$simulator" = "404" ] || fail "The payment simulator answered $simulator in production, expected 404"
curl -fsSI --max-time 5 http://127.0.0.1:4000/v1/auth/config | grep -qi '^strict-transport-security:' || fail "No HSTS header in production"
echo "Account picker and payment simulator are absent, and HSTS is on"

for _ in $(seq 1 30); do
  grep -q "StayOps worker running" "$worker_log" && break
  sleep 2
done
grep -q "StayOps worker running" "$worker_log" || fail "The worker did not start"
echo "Worker started"
