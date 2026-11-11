#!/usr/bin/env bash
# Deploys one commit of main, or goes back to the release before it. Runs on the server as the deploy user.
#   deploy/deploy.sh <40-character commit on main>
#   deploy/deploy.sh rollback
# A release is built, migrated and started; if it is not healthy within about 3 minutes, the previous release is
# started again. Migrations are forward-only and additive, so the previous release still runs on the newer schema.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
releases="$here/.releases"
exec 9>"$here/.deploy.lock"
flock -n 9 || { echo "Another deploy is running." >&2; exit 1; }

compose() { docker compose -f "$here/docker-compose.yml" --env-file "$here/.env.production" "$@"; }
setting() { grep -E "^$1=" "$here/.env.production" | head -1 | cut -d= -f2- | tr -d '"'; }

healthy() {
  local app book
  app="$(setting APP_HOST)"
  book="$(setting BOOK_HOST)"
  for _ in $(seq 1 36); do
    if [ "$(compose ps api --format '{{.Health}}' 2>/dev/null)" = "healthy" ] &&
      curl -fsS -o /dev/null --max-time 10 --resolve "$app:443:127.0.0.1" "https://$app/sign-in" &&
      curl -fsS -o /dev/null --max-time 10 --resolve "$book:443:127.0.0.1" "https://$book/"; then
      return 0
    fi
    sleep 5
  done
  return 1
}

start() {
  local commit="$1"
  git -C "$repo" checkout --quiet --detach "$commit"
  export RELEASE="${commit:0:12}"
  compose up -d --remove-orphans
}

rollback_to() {
  local previous="$1"
  if [ -z "$previous" ]; then echo "There is no earlier release to go back to." >&2; return 1; fi
  echo "Starting the previous release ${previous:0:12}."
  start "$previous"
  healthy && echo "Previous release ${previous:0:12} is running." || { echo "The previous release is not healthy either. Look at: docker compose logs" >&2; return 1; }
}

if [ "${1:-}" = "rollback" ]; then
  [ -s "$releases" ] || { echo "No releases recorded." >&2; exit 1; }
  current="$(tail -n 1 "$releases")"
  previous="$(tail -n 2 "$releases" | head -n 1)"
  [ "$previous" != "$current" ] || { echo "There is no earlier release to go back to." >&2; exit 1; }
  rollback_to "$previous"
  sed -i '$ d' "$releases"
  exit 0
fi

commit="${1:-}"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Usage: deploy.sh <40-character commit> | rollback" >&2; exit 2; }
git -C "$repo" fetch --quiet origin main
git -C "$repo" merge-base --is-ancestor "$commit" origin/main || { echo "$commit is not on main. Refused." >&2; exit 1; }
previous="$(tail -n 1 "$releases" 2>/dev/null || true)"

git -C "$repo" checkout --quiet --detach "$commit"
export RELEASE="${commit:0:12}"
echo "Building release $RELEASE."
compose build --pull
echo "Applying migrations."
compose run --rm migrate
compose up -d --remove-orphans

if healthy; then
  echo "$commit" >> "$releases"
  # Keep the images of the last five releases for rollbacks.
  keep="$(tail -n 5 "$releases" | cut -c1-12 | paste -sd'|' -)"
  docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E '^stayops/' | grep -Ev ":(${keep}|local)$" | xargs -r docker image rm >/dev/null 2>&1 || true
  echo "Release $RELEASE is live."
else
  echo "Release $RELEASE is not healthy." >&2
  rollback_to "$previous" || true
  exit 1
fi
