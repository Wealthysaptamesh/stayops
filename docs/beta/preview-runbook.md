# Preview runbook: free personal beta (route A)

Route A, chosen on 5 November 2026:
- Vercel Hobby for the staff site, the guest site and the API;
- Neon Free for Postgres;
- Upstash Free for the API's Redis;
- the worker on your own machine.

Hobby is for non-commercial personal use (`2026-11-05-vercel-compatibility.md`, Remaining blockers). Synthetic data only.

No production deployment happens anywhere in this runbook. Step 5 makes sure of that.

**You** marks steps only you can do: creating accounts, entering credentials and approving a push. **Me** marks steps I do once you ask.

## What is already prepared and checked

| Item | State |
|---|---|
| `Dockerfile.vercel` and `.dockerignore`, for the API container | **Built and run locally on 5 November.** 413 MB, with 67 MB of `node_modules`, because only the API workspace is installed. Up in 2 seconds on `0.0.0.0:8080` from `PORT`, running as user `node`. It refused simulated sign-in and the payment simulator, sent HSTS, answered signed-out calls with 401, served a public search through the runtime database role and kept rate limits in Redis. The build context has no `.env`, `node_modules` or tests. Not yet built by Vercel itself |
| Migrate, seed, link an identity and register the guest host on a database whose owner is not a superuser | Rehearsed on 5 November against a throwaway Postgres 17. All passed, with the seed creating 113 synthetic reservations. The seed needs an owner that can bypass row security. Neon documents that its owner roles can |
| Redis over TLS | Passed against a local TLS-only Redis. Not yet tried against Upstash |
| The API's settings for a preview | Checked with placeholder values (compatibility report, section 9) |

## 1. Accounts (you)

1. **Vercel Hobby**, signed in with the GitHub account `Wealthysaptamesh`. Hobby deploys a private repository only when the commit author owns the Hobby team.
2. **Neon Free.**
3. **Upstash Free.**
4. **An OpenID Connect provider** that can require MFA and reports it in the `amr` claim, or in an `acr` value you can name.

## 2. Database (you)

1. In Neon, create a project with **Postgres 17**. Choose a region, and later set the Vercel projects' function region to match it.
2. Keep two connection strings from the Neon dashboard:
   - the **direct** one for the owner role;
   - the **pooled** host name, which contains `-pooler`.
3. Generate a password for the runtime role, in your own terminal:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

4. Create `.env.beta` at the repository root. Git already ignores it through the `.env.*` rule. Never commit it. In this runbook, `REPLACE_ME` marks where a password goes; here it is the generated password. Contents:

```
DATABASE_ADMIN_URL=<Neon direct connection string, owner role, ending in ?sslmode=require>
STAYOPS_APP_DB_PASSWORD=<the generated password>
DATABASE_URL=postgres://stayops_app:REPLACE_ME@<Neon pooled host>/<database>?sslmode=require
```

   With the Neon CLI linked to the project (`neon init`, then `neon login`), steps 3 and 4 can be done for you instead:

```bash
neon env pull --file .env.neon
```

```bash
npm run neon:env
```

   This writes `.env.beta` from Neon's owner addresses:
   - `DATABASE_ADMIN_URL`: the direct address;
   - `DATABASE_URL`: `stayops_app` on the pooled address;
   - `STAYOPS_APP_DB_PASSWORD`: a generated password, kept on later runs.

   It refuses to write `.env` or `.env.example`. Do not let `neon env pull` or `neon deploy` write into `.env`, which is your local demo. Use `--file` or `--no-env-pull`.

5. Run from the repository root:

```bash
npx tsx --env-file=.env.beta packages/db/src/migrate-cli.ts
```

```bash
npx tsx --env-file=.env.beta packages/seed/src/seed-cli.ts
```

Never use `npm run db:migrate`, `db:seed` or `db:reset` for the beta database. They read `.env`, which is your local demo.

If the seed fails with `new row violates row-level security policy for table "memberships"`, the owner cannot bypass row security. The seed has a known gap here, recorded in the compatibility report. Stop and tell me.

If the pooled host refuses `stayops_app`, point `DATABASE_URL` at the direct host instead, and set `DATABASE_POOL_MAX=3` on the API. This case is untested.

## 3. Redis (you)

Create an Upstash Redis database. Its address has the form:

```
rediss://default:REPLACE_ME@<endpoint>:6379
```

This becomes the API's `REDIS_URL`. The worker does not use it: section 8 explains why.

## 4. Identity provider (you)

1. Register a web application with:
   - redirect URI `https://stayops-staff-git-fix-beta-p1-<your-scope>.vercel.app/api/auth/oidc/callback`;
   - sign-out return URL `https://stayops-staff-git-fix-beta-p1-<your-scope>.vercel.app/sign-in`.
   Confirm the exact branch URL in Vercel after the first preview build (step 7).
2. Create a test user with MFA turned on. Note the issuer, the client ID, the client secret and the test user's `sub`.
3. Link the test user to a seeded synthetic manager. Use the issuer exactly as you will set `OIDC_ISSUER`:

```bash
npx tsx --env-file=.env.beta scripts/link-identity.ts --email demo.manager@example.test --issuer <issuer> --subject <sub>
```

The other seeded staff, all synthetic:
- `demo.owner@example.test`;
- `demo.reception@example.test`;
- `demo.housekeeper@example.test`;
- `demo.revenue@example.test`;
- `demo.accountant@example.test`;
- `demo.neem-manager@example.test`, for the second hotel.

## 5. Vercel projects, with no production deployment (you)

Importing the repository from the dashboard deploys `main` to production at once. To avoid that, create the projects empty first, then connect Git last.

1. Install the Vercel CLI, sign in, and create three empty projects:

```bash
npm install --global vercel
```

```bash
vercel login
```

```bash
vercel project create stayops-api
```

```bash
vercel project create stayops-staff
```

```bash
vercel project create stayops-guest
```

```bash
vercel project update stayops-api --framework container
```

2. In each project's dashboard settings, **before connecting Git**:

| Setting | `stayops-api` | `stayops-staff` | `stayops-guest` |
|---|---|---|---|
| Environments, Production, Branch Tracking | `release`, a branch that does not exist, so nothing ever deploys to production | `release` | `release` |
| Root Directory | the repository root (leave empty) | `apps/manager-web` | `apps/hotel-web` |
| Framework | Container (`Dockerfile.vercel`) | Next.js | Next.js |
| Node.js version | from the image | 24.x | 24.x |
| Include files outside the root directory | | On | On |
| Ignored Build Step | `[ "$VERCEL_GIT_COMMIT_REF" != "fix/beta-p1" ]` | same | same |
| Function region | the Neon region | same | same |
| Deployment Protection | **Off**. The staff site's proxy and the guest site's server cannot pass Vercel's login. The API still requires its own sign-in, except its public and sign-in routes | Standard (Vercel login) | Standard |

The Ignored Build Step command skips every branch except `fix/beta-p1`.

3. Environment variables, set for **Preview** only:

| Project | Variable | Value |
|---|---|---|
| `stayops-api` | `PORT` | `8080`. The container runs without root, so the port must be above 1024 |
| | `DATABASE_URL` | Same as in `.env.beta` |
| | `DATABASE_POOL_MAX` | `3` |
| | `REDIS_URL` | From step 3 |
| | `SESSION_SECRET` | A new value from the step 2 command, never your local one |
| | `IDENTITY_PROVIDER` | `oidc` |
| | `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | From step 4 |
| | `OIDC_MFA_AMR` or `OIDC_MFA_ACR` | Only if your provider does not send `amr=mfa` |
| | `APP_BASE_URL`, `MANAGER_WEB_URL` | `https://stayops-staff-git-fix-beta-p1-<your-scope>.vercel.app` |
| | `TRUSTED_PROXIES` | Your decision; see below |
| `stayops-staff` | `API_URL` | `https://stayops-api-git-fix-beta-p1-<your-scope>.vercel.app`. Read at build time |
| | `STAYOPS_HTTPS` | `true` |
| `stayops-guest` | `API_URL` | Same as for `stayops-staff` |
| | `STAYOPS_HTTPS` | `true` |

The image already sets `NODE_ENV=production` and `API_HOST=0.0.0.0`. Never set these on any project:
- `STAYOPS_FIXED_NOW`;
- `RATE_LIMIT_SCALE`;
- `SIMULATOR_PAYMENT_SECRET`;
- `PAYMENT_PROVIDER`;
- `DATABASE_ADMIN_URL`;
- `STAYOPS_APP_DB_PASSWORD`.

**`TRUSTED_PROXIES` is a security setting, so it is your call.** The proposal is `0.0.0.0/1,128.0.0.0/1,::/1,8000::/1`, which trusts the forwarded address from any hop. That is safe on Vercel only because:
- Vercel overwrites `X-Forwarded-For` at its edge, so it holds only the address Vercel recorded;
- the container cannot be reached except through that edge.

Without it, every caller looks like Vercel's internal proxy and shares one rate limit. Do not copy this value to any host that does not overwrite the header.

Do not write `0.0.0.0/0,::/0` instead. Express's `proxy-addr` rejects a `/0` range, and the API would fail at start-up. The value above was checked: Express accepts it, and it reads the forwarded address from IPv4, IPv6 and mapped callers.

4. Settings, Git: connect `Wealthysaptamesh/stayops`.

## 6. Commit and push (you approve, then me)

The preview builds start when `fix/beta-p1` is pushed. Today the branch holds only uncommitted work. With your approval I commit it and push the branch. I never touch `main`.

## 7. After the first preview build

1. **(you)** Read each project's branch URL in Vercel. If any differs from what you entered:
   - correct `APP_BASE_URL`, `MANAGER_WEB_URL`, `API_URL` and the provider's redirect URI;
   - redeploy `stayops-staff`, because `API_URL` is read at build time.
2. **(you)** In the Neon SQL editor, as the owner, register the guest site's host. This SQL was rehearsed on 5 November:

```sql
BEGIN;
SELECT set_config('app.tenant_id', (SELECT id::text FROM tenants WHERE name = 'The Saffron Courtyard (synthetic demo)'), true);
INSERT INTO site_domains (host, tenant_id, site_id, verified_at)
SELECT 'stayops-guest-git-fix-beta-p1-<your-scope>.vercel.app', tenant_id, site_id, now() FROM site_domains WHERE host = 'saffron.localhost:3001';
COMMIT;
```

3. **(me)** Check the live URLs. Nothing is reported as working until it is seen there:
   - each site loads;
   - sign-in and MFA work;
   - a desk booking can be created, then cancelled;
   - the exceptions page and the Today board agree;
   - data persists;
   - the console has no errors;
   - API responses are correct.

## 8. Worker on your machine (you)

The worker sends about 59 million Redis commands a month, which would exhaust Upstash Free in hours. Give it its own Redis in Docker, on a port the demo does not use. Do not point it at the demo Redis on 63790: the local dev worker uses the same queue name.

1. Generate a second password with the step 2 command, then start Redis:

```bash
docker run -d --name stayops-beta-worker-redis -p 127.0.0.1:63792:6379 redis:7.4-alpine redis-server --requirepass REPLACE_ME
```

2. Create `.env.beta-worker`:

```
NODE_ENV=production
DATABASE_URL=<same as in .env.beta>
DATABASE_POOL_MAX=2
REDIS_URL=redis://:REPLACE_ME@127.0.0.1:63792
```

3. Start the worker from `apps/worker`:

```bash
npx tsx --env-file=../../.env.beta-worker src/main.ts
```

It prints "StayOps worker running". Stop it with Ctrl+C.

While it runs, the worker keeps Neon awake. Neon Free allows 100 compute-hours a month, about 16 days of the worker running at the smallest size, so run it during test sessions only.

## Undo

- Delete the three Vercel projects, the Neon project and the Upstash database.
- Remove the worker's Redis container with `docker rm -f stayops-beta-worker-redis`.
- Delete `.env.beta` and `.env.beta-worker`.

Nothing in the local demo or in production is touched by any step above.
