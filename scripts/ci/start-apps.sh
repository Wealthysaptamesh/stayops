#!/usr/bin/env bash
# CI only. Starts the API, worker and both web apps in development mode, which is what the browser tests expect,
# and waits until each answers. The log goes to $RUNNER_TEMP for the failure step. See docs/CI.md.
set -euo pipefail

if [ "${CI:-}" != "true" ]; then
  echo "This script is for CI runners only. Locally, use npm run dev."
  exit 1
fi

log="${RUNNER_TEMP:?}/stayops-apps.log"
nohup npm run dev > "$log" 2>&1 &

wait_for() {
  for _ in $(seq 1 150); do
    if curl -fsS -o /dev/null --max-time 10 "$1"; then
      echo "Answering: $1"
      return 0
    fi
    sleep 2
  done
  echo "::error::$1 did not answer within 5 minutes"
  tail -n 80 "$log"
  return 1
}

wait_for http://localhost:4000/v1/auth/config
wait_for http://localhost:3000/sign-in
wait_for http://localhost:3001/

# Development mode compiles each route on its first visit. Visiting the main ones once keeps the tests' own timeouts
# about the app rather than the compiler. A failure here is left for the tests to report.
for url in \
  http://localhost:3000/today \
  http://localhost:3000/calendar \
  http://localhost:3000/reservations \
  http://localhost:3000/finance/balances \
  "http://localhost:3001/search?checkIn=2027-02-15&checkOut=2027-02-17&adults=2&children=0"; do
  curl -s -o /dev/null --max-time 180 "$url" || true
done
echo "Apps ready"
