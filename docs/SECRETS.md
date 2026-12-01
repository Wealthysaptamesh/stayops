# Secrets

## Local development

`.env` is untracked and holds random values generated on your machine.

```bash
npm run secrets:init
```

```bash
npm run secrets:rotate
```

`secrets:init` creates `.env` from the template. `secrets:rotate` replaces every secret in `.env` and changes the passwords in the running Postgres container. Afterwards run `docker compose up -d --wait` and restart the API and worker. Everyone is signed out, because the session secret changed. Neither command prints a value.

The API and worker refuse to start with a missing, short, template or retired value. `.env.example` holds only `REPLACE_ME`.

## Staging and production

Nothing reads `.env`. Use `npm run start:production -w @stayops/api` (after `npm run build -w @stayops/api`, which compiles it to `apps/api/dist`) and `npm run start:production -w @stayops/worker`, which load no file and need only production dependencies (`npm ci --omit=dev`). A secret manager injects these through the environment:

| Setting | Notes |
|---|---|
| `DATABASE_URL` | The runtime role only. The API refuses a role that is a superuser, can bypass row security or owns tables |
| `DATABASE_ADMIN_URL`, `STAYOPS_APP_DB_PASSWORD` | Migration job only. Never give these to the API or worker |
| `REDIS_URL` | Required in production, so rate limits hold across instances. Use `rediss://` for a hosted Redis: it connects over TLS with the certificate checked, and keeps any user name in the address |
| `SESSION_SECRET` | At least 32 random characters. Rotating it ends every session |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `APP_BASE_URL` | From the identity provider. All must use https |
| `CLERK_SECRET_KEY` | Only with `OIDC_MFA_SOURCE=clerk`. Clerk's secret key, so the API can ask Clerk whether someone has a second factor. `CLERK_API_URL` defaults to `https://api.clerk.com` |

Also required in production: `IDENTITY_PROVIDER=oidc`, `TRUSTED_PROXIES`, and an https `MANAGER_WEB_URL`. Optional: `DATABASE_POOL_MAX` caps each process's database connections, 1 to 100, default 20 for the API and 5 for the worker; lower it for a hosted database with few connections. The API listens on `API_PORT`, or on `PORT` when a container platform sets that instead, with `API_HOST=0.0.0.0`. `PAYMENT_PROVIDER` stays unset or `none` until a real gateway adapter exists. Set `STAYOPS_HTTPS=true` when building and running the web apps.

No secret manager is configured yet, because no staging environment exists. That choice belongs with the hosting decision.

## Rotation

| Secret | How | Effect |
|---|---|---|
| `SESSION_SECRET` | Replace and restart | Everyone signs in again |
| Runtime database password | `ALTER ROLE`, replace, restart, one instance at a time if the old value stays valid during the change | None if done in that order |
| OIDC client secret | Add at the provider, replace, restart, remove the old one | None if the provider allows two |
| `CLERK_SECRET_KEY` | Create a new key in Clerk, replace, restart, then delete the old key | None; with no valid key, MFA roles are refused until it is replaced |
| Redis password | Replace in Redis and in `REDIS_URL` together | Rate limits start counting afresh |

## Backups

Database dumps never go in git, and `.gitignore` refuses `*.dump`, `*.pgdump`, `*.backup` and `*.bak`. Keep them outside the repository in a folder only you can read, with a SHA-256 list beside them. A dump holds guest data, so treat it like one. Real guest data needs encrypted, off-site storage, which does not exist yet.

## Git history

The first commit as originally made held the first development values, in `.env.example`, `docker-compose.yml`, `test-support/global-setup.ts` and `vitest.config.ts`. They were rotated on 2 November 2026 and no longer open anything on this machine. Anyone who copied this repository's database volume before then could still use them there, so rotate any other copy too. Their hashes are on the refusal list in `packages/services/src/secrets.ts`.

Clean them out before the first push, because afterwards it cannot be done without everyone re-cloning. The cleanup replaces those values with placeholders in the first commit, using plumbing commands and no extra tool, and keeps every later tree byte-identical. Commit hashes change, so nothing here names one. Publishing the dead values would expose nothing further, but a secret scanner would flag them on every run.

This prints a number above 0 once the cleanup is done:

```bash
git show "$(git rev-list --max-parents=0 HEAD):.env.example" | grep -c REPLACE_ME
```
