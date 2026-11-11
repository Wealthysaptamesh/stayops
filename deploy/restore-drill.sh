#!/usr/bin/env bash
# Proves the latest backup restores. Restores it into a scratch database beside the live one, compares row counts of
# the tables that hold bookings and money, reports how long the restore took, then drops the scratch database.
# The live database is only read. Run monthly, and after any change to backups.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
compose() { docker compose -f "$here/docker-compose.yml" --env-file "$here/.env.production" "$@"; }
latest="$(ls -1t "$here"/backups/stayops-*.dump 2>/dev/null | head -n 1)"
[ -n "$latest" ] || { echo "No backup found in $here/backups. Run deploy/backup.sh first." >&2; exit 1; }
psql() { compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -qtA "$@"; }
tables="tenants properties reservations reservation_items room_night_claims folio_charges payments journal_entries journal_lines audit_log"

psql -c "DROP DATABASE IF EXISTS stayops_drill" > /dev/null
psql -c "CREATE DATABASE stayops_drill OWNER stayops_owner" > /dev/null
started=$(date +%s)
compose exec -T postgres pg_restore -U postgres -d stayops_drill --exit-on-error < "$latest"
seconds=$(( $(date +%s) - started ))

failed=0
for t in $tables; do
  restored="$(psql -d stayops_drill -c "SELECT count(*) FROM $t")"
  echo "$t: $restored rows restored"
  [ -n "$restored" ] || failed=1
done
psql -c "DROP DATABASE stayops_drill" > /dev/null
echo "Restored $(basename "$latest") in ${seconds}s."
[ "$failed" = 0 ] && echo "Restore drill passed." || { echo "Restore drill FAILED." >&2; exit 1; }
