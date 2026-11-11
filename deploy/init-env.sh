#!/usr/bin/env bash
# Writes deploy/.env.production once, with fresh random secrets. Never prints a secret, and never overwrites the file.
#   APP_HOST=app.stayops.co.in BOOK_HOST=book.stayops.co.in APEX_HOSTS="stayops.co.in, www.stayops.co.in" \
#   ACME_EMAIL=owner@example.com deploy/init-env.sh
# Afterwards, put the Auth0 client secret into OIDC_CLIENT_SECRET by editing the file on the server.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
file="$here/.env.production"
if [ -e "$file" ]; then echo "$file already exists. Nothing was changed." >&2; exit 1; fi
: "${APP_HOST:?Set APP_HOST}" "${BOOK_HOST:?Set BOOK_HOST}" "${APEX_HOSTS:?Set APEX_HOSTS}" "${ACME_EMAIL:?Set ACME_EMAIL}"
OIDC_ISSUER="${OIDC_ISSUER:-https://dev-ddk8udao3jbbpdus.us.auth0.com/}"
OIDC_CLIENT_ID="${OIDC_CLIENT_ID:-1LByON1kLk5WSIwlfmKwDI04bKjonU8M}"
OIDC_MFA_ACR="${OIDC_MFA_ACR:-http://schemas.openid.net/pape/policies/2007/06/multi-factor}"

secret() { openssl rand -hex 32; }
umask 077
postgres=$(secret) owner=$(secret) app=$(secret) redis=$(secret) session=$(secret)

cat > "$file" <<EOF
# Written by deploy/init-env.sh on $(date -u +%Y-%m-%d). Holds secrets: keep it on the server only, mode 600.
# Never commit, copy into chat or print it. docker compose reads it for both settings and containers.

# Names and certificates
ACME_EMAIL=${ACME_EMAIL}
APP_HOST=${APP_HOST}
BOOK_HOST=${BOOK_HOST}
APEX_HOSTS="${APEX_HOSTS}"

# Database: postgres is the in-container superuser (backups only); the owner runs migrations; the app role runs StayOps
POSTGRES_PASSWORD=${postgres}
STAYOPS_OWNER_DB_PASSWORD=${owner}
STAYOPS_APP_DB_PASSWORD=${app}
DATABASE_ADMIN_URL=postgres://stayops_owner:${owner}@postgres:5432/stayops
DATABASE_URL=postgres://stayops_app:${app}@postgres:5432/stayops
DATABASE_POOL_MAX=10

# Redis, private to the server
REDIS_PASSWORD=${redis}
REDIS_URL=redis://:${redis}@redis:6379

# API
NODE_ENV=production
SESSION_SECRET=${session}
PAYMENT_PROVIDER=none
TRUSTED_PROXIES=172.30.1.0/24,172.30.2.0/24
APP_BASE_URL=https://${APP_HOST}
MANAGER_WEB_URL=https://${APP_HOST}
IDENTITY_PROVIDER=oidc
OIDC_ISSUER=${OIDC_ISSUER}
OIDC_CLIENT_ID=${OIDC_CLIENT_ID}
OIDC_CLIENT_SECRET=REPLACE_ME
OIDC_MFA_ACR=${OIDC_MFA_ACR}

# Optional: an Oracle Object Storage pre-authenticated write URL for nightly backups (deploy/backup.sh)
BACKUP_UPLOAD_URL=
EOF
chmod 600 "$file"
echo "Wrote $file with new secrets. Next: set OIDC_CLIENT_SECRET in it from the Auth0 dashboard."
