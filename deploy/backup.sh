#!/usr/bin/env bash
# Nightly database backup. Dumps the whole database as the in-container superuser (row security would hide rows from
# any other role), checks the dump can be read, keeps 14 on the server, and uploads it when BACKUP_UPLOAD_URL is set
# (an Oracle Object Storage pre-authenticated write URL; the bucket's lifecycle rule keeps 30 days). Prints no secret.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
dir="$here/backups"
compose() { docker compose -f "$here/docker-compose.yml" --env-file "$here/.env.production" "$@"; }
umask 077
mkdir -p "$dir"
name="stayops-$(date -u +%Y%m%dT%H%M%SZ).dump"

compose exec -T postgres pg_dump -U postgres -d stayops --format=custom > "$dir/$name.partial"
compose exec -T postgres pg_restore --list < "$dir/$name.partial" > /dev/null
mv "$dir/$name.partial" "$dir/$name"
echo "Backup $name written ($(du -h "$dir/$name" | cut -f1))."

ls -1t "$dir"/stayops-*.dump | tail -n +15 | xargs -r rm --

url="$(grep -E '^BACKUP_UPLOAD_URL=' "$here/.env.production" | head -1 | cut -d= -f2- | tr -d '"')"
if [ -n "$url" ]; then
  curl -fsS --retry 3 --upload-file "$dir/$name" "${url%/}/$name" > /dev/null
  echo "Uploaded $name to object storage."
fi
