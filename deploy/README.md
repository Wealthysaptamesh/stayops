# Running StayOps on one free server

Everything needed to run StayOps on an Oracle Cloud "Always Free" server instead of Vercel. Why, and the risks:
`docs/production/FREE_HOSTING_PLAN.md`. Tested on 11 November 2026 on a local Docker host: all images build, migrations
apply as a non-superuser owner, a hotel provisions and shows at its path, the smoke test passes, a backup restores.

| File | What it does |
|---|---|
| `docker-compose.yml` | Caddy, the two web apps, the API, the worker, Postgres and Redis. Only Caddy has public ports |
| `Caddyfile` | HTTPS with automatic certificates; apex and `www` redirect (308) to the staff app |
| `web.Dockerfile`, `server.Dockerfile` | Images; each has its own `.dockerignore` that keeps secrets and tests out |
| `postgres-init/01-owner.sh` | Creates the database and a Neon-shaped owner (not a superuser) on first start |
| `init-env.sh` | Writes `.env.production` once, with fresh secrets. Never prints one |
| `deploy.sh` | Deploys one commit of `main`, with migrations and a health check; rolls back on failure. `deploy.sh rollback` |
| `ssh-deploy.sh` | The only command the GitHub Actions key may run on the server |
| `backup.sh`, `restore-drill.sh` | Nightly dump (kept 14 on the server, uploaded if configured); monthly restore proof |
| `smoke-test.sh` | Checks the live site from outside, as a visitor |
| `server-setup.sh` | One-time server hardening and setup |

## First setup

Steps marked **owner** need the owner's accounts; nothing secret is pasted into chat.

1. **Owner: Oracle account.** Sign up at oracle.com/cloud/free. Choose the home region Mumbai (`ap-mumbai-1`) or
   Hyderabad (`ap-hyderabad-1`); it cannot be changed. Recommended: upgrade to Pay As You Go, which removes idle
   reclamation and costs nothing within the free limits, and add a budget alert at ₹1.
2. **Owner: create the server.** Compute, Instances, Create: image *Canonical Ubuntu 24.04* (aarch64), shape
   *VM.Standard.A1.Flex* with 2 OCPUs and 12 GB, boot volume 100 GB, public IPv4, and the SSH public key you are given.
   If it says "out of capacity", try another availability domain or later. In the VCN's security list, allow ingress
   TCP 80 and 443 and UDP 443 from anywhere, and TCP 22 only from your own address if you can.
3. **Setup.** From the repository: `scp deploy/server-setup.sh ubuntu@<server>:` then on the server
   `sudo bash server-setup.sh`. It prints a read-only deploy key.
4. **Owner: GitHub.** Repository, Settings, Deploy keys, add that key **without** write access.
5. **Clone.** `sudo -iu deploy git clone git@github.com:Wealthysaptamesh/stayops.git /opt/stayops`
6. **Settings, first with test names.** As `deploy`:
   ```
   APP_HOST=new-app.stayops.co.in BOOK_HOST=new-book.stayops.co.in APEX_HOSTS="new.stayops.co.in" \
   ACME_EMAIL=<owner email> /opt/stayops/deploy/init-env.sh
   ```
   **Owner:** copy the Auth0 client secret (Auth0, Applications, stayops, Settings) into `OIDC_CLIENT_SECRET` in
   `/opt/stayops/deploy/.env.production` with an editor on the server.
7. **Owner approves DNS and Auth0.** GoDaddy: A records `new-app`, `new-book` and `new` to the server's address.
   Auth0: add `https://new-app.stayops.co.in/api/auth/oidc/callback`, `/sign-in` and the origin, beside the current ones.
8. **First deploy.** `/opt/stayops/deploy/deploy.sh $(git -C /opt/stayops rev-parse origin/main)`, then from any
   computer: `deploy/smoke-test.sh new-app.stayops.co.in new-book.stayops.co.in new.stayops.co.in`.
9. **The real hotel.** Copy the filled `hotel.production.json` to the server and run:
   ```
   docker compose -f /opt/stayops/deploy/docker-compose.yml --env-file /opt/stayops/deploy/.env.production \
     run --rm -v "$PWD/hotel.production.json:/tmp/hotel.json:ro" migrate \
     /app/node_modules/.bin/tsx packages/seed/src/provision-cli.ts --file /tmp/hotel.json
   ```
   Then sign in at `new-app` as the owner and check the hotel.

## Deploys from GitHub

1. On your computer: `ssh-keygen -t ed25519 -N '' -f stayops-ci -C github-actions`.
2. On the server, append to `/home/deploy/.ssh/authorized_keys`:
   `restrict,command="/opt/stayops/deploy/ssh-deploy.sh" ` followed by the contents of `stayops-ci.pub`.
3. **Owner, GitHub:** secrets `DEPLOY_HOST` (the address), `DEPLOY_SSH_KEY` (contents of `stayops-ci`),
   `DEPLOY_KNOWN_HOSTS` (output of `ssh-keyscan <server>`), and the variable `DEPLOY_ENABLED` = `true`. Delete the
   local `stayops-ci` file afterwards.
4. Every merge to `main` that passes CI then deploys by itself (`.github/workflows/deploy.yml`).

## Switching the real names

1. In `.env.production` on the server, set `APP_HOST`, `BOOK_HOST`, `APEX_HOSTS` (`"stayops.co.in, www.stayops.co.in"`),
   `APP_BASE_URL` and `MANAGER_WEB_URL` to the real names, then run `deploy.sh` with the current commit.
2. **Owner approves:** at GoDaddy, point `app`, `book`, `@` and `www` at the server (A records). Caddy obtains the
   certificates on the first visits.
3. Run the smoke test with the real names. Vercel keeps its deployments, so the way back is restoring the GoDaddy
   records listed in `docs/production/DOMAINS.md`.
4. After two quiet weeks: delete the QStash schedule and stop the Vercel projects.

## Backups

Nightly at 02:30 India time (`stayops-backup.timer`), restore drill on the first Sunday of each month. For copies off
the server, create an Object Storage bucket with a 30-day lifecycle rule and a pre-authenticated request that allows
object writes, and put its URL in `BACKUP_UPLOAD_URL`. Also download a recent dump each week.

## Day to day

- Logs: `docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production logs -f api`
- Roll back: `deploy/deploy.sh rollback`
- Migrations are forward-only and additive, so a rollback still runs on the newer schema.
