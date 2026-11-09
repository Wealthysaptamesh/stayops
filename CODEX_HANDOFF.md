# StayOps: deployment handoff to Codex

Written 9 November 2026 by the previous agent (Claude Code), from checks it ran that day. Every ID, URL and command below was taken from the live accounts or the repository. No secret appears in this file.

---

## Prompt for Codex

You are taking over the deployment of StayOps. It is a hotel operations app: a monorepo with a Next.js staff app, a NestJS API, a background worker, Postgres on Neon and Redis on Upstash, with Auth0 sign-in. The goal is to finish deploying it on Vercel today.

**Preview first, then Production.** Most of the work is done. Read this whole file before acting, then work through **Section 4** in order. Act on your own, using the CLIs already installed and signed in on this machine.

**Stop and ask the user only for the steps marked `ASK THE USER`.** These are steps that need their login, their secrets, a dashboard only they can reach, or a decision only they can make. When you ask, say exactly what to do and where, in one short message, then wait.

Hard rules, from the user and from `CLAUDE.md`:
- **Never print, log or commit a secret.** That covers database URLs with passwords, the Redis URL, the Auth0 client secret, session secrets and tokens.
  - Read secrets from the git-ignored `.env.*` files.
  - Pass them to Vercel through temporary files, and delete those files straight after.
  - Show only variable names.
- **Never overwrite `.env`.** It is the user's local demo. Use `.env.beta*` and `.env.neon*` only.
- **Never run the app as Neon's owner role** (`neondb_owner`). The runtime is `stayops_app`. The API refuses a role that can bypass row-level security; keep it that way.
- **Never seed synthetic data into Production, and never drop or reset any Neon branch.**
- **Never merge into `main`, push to `main` or reset it.** Commit and push reviewed changes to `fix/beta-p1` only.
- **Spend nothing.** Do not upgrade Vercel, Neon or Upstash, buy a domain, or start any paid service. If something paid is essential, state its price and ask.
- **Production stays real.** It must use OIDC (Auth0). Never enable the simulated account picker or the payment simulator, and never disable sign-in to make a page load.
- **Report honestly.** Never claim something works without checking it on the live URL. Never hide a failing test.

---

## 1. What exists now

### Repository

| Item | Value |
|---|---|
| Path | `E:\Diamond living` (Windows; Git Bash and PowerShell available) |
| GitHub | `Wealthysaptamesh/stayops` (private, personal account; Vercel repo ID `1444890300`) |
| Branch | `fix/beta-p1`, pushed; HEAD `25414bd`. `main` is untouched at `c71c2c1` |
| Uncommitted | Agent tooling only, deliberately not committed: `.agents/`, `.claude/skills/`, `skills-lock.json` (Neon agent skills) |
| Read first | `CLAUDE.md`, `docs/beta/2026-11-05-vercel-compatibility.md`, `docs/beta/preview-runbook.md`, `docs/decisions/` |

Deployment boundaries:

| Folder | Role | Hosting |
|---|---|---|
| `apps/manager-web` | Staff app, Next.js 16 | Vercel project `stayops-manager` |
| `apps/api` | NestJS API, run by `tsx` | Vercel project `stayops-api`, as a container from `Dockerfile.vercel` |
| `apps/worker` | Background worker: BullMQ cycle every 3 s | Not on Vercel. See Section 4, Phase C |
| `apps/hotel-web` | Guest booking site | Not deployed. Online payment is off in production (`PAYMENT_PROVIDER=none`), so it is optional |

### Tools on this machine (already installed and signed in)

| Tool | State |
|---|---|
| Vercel CLI 65.11.0 | Signed in as `wealthysaptamesh` |
| Neon CLI 8.23.1 | Signed in, profile `DEFAULT`. `.neon` pins org `org-square-firefly-79431840`, project `autumn-shape-92935717`, branch `production` |
| Docker Desktop | **Not running on 9 November.** Start it before local tests or the Phase B worker: the tests need the demo Postgres on port 54329. **Keep** the containers `diamondliving-postgres-1` and `diamondliving-redis-1`, which hold the user's local demo; start them with `docker start`, never recreate them |
| GitHub CLI `gh` | Available |

Disk: C: was completely full on 5 November and now has about 12 GB free. For any large `npm` install, set `npm_config_cache=E:/npm-cache` for that command.

### Vercel

The user asked for a workspace called "SteveOps", but this login cannot see one. Vercel allows one Hobby team per account, and this account's Hobby team is `tradevisor`. The user then said to deploy for free, so everything is in the **Hobby team `tradevisor`** (`team_7skcmhjpMSSdla28OJXxEbXV`). The other team, `trade-visor`, is on Pro: do not use it.

| Project | ID | Settings now |
|---|---|---|
| `stayops-manager` | `prj_OIMrBrI7H5lS9w4bhFw8UuAycc74` | Next.js, root `apps/manager-web`, install `cd ../.. && npm ci`, build default (`npm run build`), Node 24.x, region `sin1` |
| `stayops-api` | `prj_fEmg0XvwTqdRR27btSAmqWGwStE2` | Framework `container`, root = repository root (builds `Dockerfile.vercel`), region `sin1` |

Both projects:
- are connected to `Wealthysaptamesh/stayops`;
- have Production Branch `main`;
- have the Ignored Build Step `[ "$VERCEL_GIT_COMMIT_REF" != "fix/beta-p1" ]`, so only `fix/beta-p1` builds;
- have Deployment Protection `all_except_custom_domains`: Vercel's login guards every URL, production `*.vercel.app` included.

| URL | What it is |
|---|---|
| `https://stayops-manager-git-fix-beta-p1-tradevisor.vercel.app` | Manager Preview (branch alias) |
| `https://stayops-api-git-fix-beta-p1-tradevisor.vercel.app` | API Preview (branch alias) |
| `https://stayops-manager.vercel.app` | Manager production domain (nothing deployed yet) |
| `https://stayops-api.vercel.app` | API production domain (nothing deployed yet) |

Latest deployments, all from commit `25414bd`:

| Deployment | Project | State |
|---|---|---|
| `dpl_DKwXjGtjNYNTxL9qiAEvtKqkHtau` | manager, Preview | **READY**. The sign-in page loads, with HSTS and `X-Frame-Options: DENY` |
| `dpl_2cjZXk9MtPubkbYXCB6kQRjgoF4e` | API, Preview | **READY**. The 413 MB image built and runs, but the app exits at start: `REDIS_URL is required in production`. Expected, because Redis and Auth0 are not set yet |
| `dpl_8MKvVxk1HCuxgSgKCKJtXZeQRfqD` | manager, production target | ERROR (old install command). Never served |
| `dpl_6EhjSpuJioxcWpHijuGNV5MtmXyG` | API, production target | CANCELED |

**Quirk:** the first Git push of `fix/beta-p1` created *production-target* deployments, although the production branch is `main`. Those two were cancelled or failed. Since then, deployments are created explicitly through the API (recipe in Section 3). Check `target` on every deployment you create.

Environment variables already set, **Preview only**, on all preview branches:

| Project | Set | Missing |
|---|---|---|
| `stayops-api` | `PORT=8080`, `DATABASE_URL` (sensitive; `stayops_app` on the preview branch, pooled), `DATABASE_POOL_MAX=3`, `SESSION_SECRET` (sensitive), `IDENTITY_PROVIDER=oidc`, `APP_BASE_URL` and `MANAGER_WEB_URL` (both the manager Preview alias), `TRUSTED_PROXIES=0.0.0.0/1,128.0.0.0/1,::/1,8000::/1` | **`REDIS_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`** |
| `stayops-manager` | `API_URL=https://stayops-api-git-fix-beta-p1-tradevisor.vercel.app`, `STAYOPS_HTTPS=true` | nothing |

No Production variables exist yet on either project.

### Neon (org `org-square-firefly-79431840`, project `stayops`, `autumn-shape-92935717`, Postgres 18.6, `aws-ap-southeast-1` Singapore)

| Branch | ID | State | Local settings files (git-ignored) |
|---|---|---|---|
| `production` (default) | `br-square-surf-az66s6tb` | **Empty**: no tables, no `stayops_*` roles. Never seed it | `.env.neon` (Neon's own owner URLs) and `.env.beta` (mapped: `DATABASE_ADMIN_URL` direct owner, `DATABASE_URL` `stayops_app` pooled, `STAYOPS_APP_DB_PASSWORD`; that role does not exist until the first migration) |
| `preview` | `br-restless-forest-az4sj9ee` | Migrated and seeded: 113 synthetic reservations, never expires | `.env.neon-preview`, `.env.beta-preview` |
| `wiring-check` | `br-sweet-shape-azln6fg8` | Old test branch with a partial seed. **Expires on its own on 12 Nov 2026.** Do not use it | `.env.neon-check`, `.env.beta-check` |

`npm run neon:env -- --from <.env.neon-file> --to <.env.beta-file>` turns Neon's owner URLs into the app's three settings. It refuses to write `.env` and keeps an existing runtime password.

Seeded synthetic staff on `preview`:
- `demo.owner@example.test`;
- `demo.manager@example.test`;
- `demo.reception@example.test`;
- `demo.housekeeper@example.test`;
- `demo.revenue@example.test`;
- `demo.accountant@example.test`;
- `demo.neem-manager@example.test`, for the second hotel.

### Upstash and Auth0

Both accounts exist, but **their credentials are not on this machine**. The user said they would enter them in Vercel themselves.

**Auth0 rules the API enforces:**
- The token endpoint uses client secret POST.
- Discovery runs from `OIDC_ISSUER`, which must equal the token's `iss` exactly, including Auth0's trailing slash.
- Owners, managers and accountants must prove MFA. This comes from `OIDC_MFA_ROLES`, default `owner,manager,accountant`, with an `amr` that contains `mfa` (default `OIDC_MFA_AMR=mfa`).
- A sign-in whose identity is not linked to a StayOps user is refused.

### Tests on the current tree (5 November, commit `25414bd`, in a throwaway clone)

All passed:

| Check | Result |
|---|---|
| Unit, integration and API tests | 703 of 703 |
| Playwright browser tests | 120 of 120 |
| TypeScript, ESLint, production dependency audit | Passed |
| Production builds | Passed |
| Production-only install, with API and worker started in production mode | Passed |
| Secret scan | Passed |

Locally, run tests as `npm test -- --maxWorkers=2`, because the machine runs out of memory otherwise. The tests use the `stayops_test` database on the local demo Postgres, never Neon. GitHub Actions showed no runs for `fix/beta-p1` through `gh`; check that if you can.

---

## 2. Gotchas already found (do not rediscover them)

- **Setting a Vercel variable:** `vercel api` accepts **one JSON object per request**. An array body fails with `Invalid JSON (400)`.
- **Branch-scoped variables:** `gitBranch` works only for a branch that exists on GitHub. `fix/beta-p1` now does.
- **Testing protected URLs:** use `vercel curl <full deployment URL><path> --scope tradevisor -- <curl options>`. The form with a bare path and `--deployment` printed nothing.
- **`TRUSTED_PROXIES`:** never use `0.0.0.0/0` or `::/0`. Express's `proxy-addr` rejects `/0` ranges, and the API dies at start-up. The split ranges above work, and are safe only because Vercel overwrites `X-Forwarded-For`.
- **Container port:** the container runs as user `node`, so `PORT` must be above 1024 (8080). The image already sets `NODE_ENV=production` and `API_HOST=0.0.0.0`.
- **Manager install:** it needs the whole monorepo, hence `cd ../.. && npm ci`. Without it, the build fails on missing `typescript`.
- **`API_URL`:** the manager reads it **at build time**. After changing it, redeploy the manager.
- **Variable changes:** they take effect only after a **redeploy**.
- **Seed speed:** the seed takes about 37 minutes from this machine to Singapore. Only `preview` is seeded, and that is done.
- **Earlier refusals:** Claude Code's permission system refused two actions as production or security changes:
  - migrating Neon `production`;
  - turning off Deployment Protection.

  Get the user's explicit go-ahead for each before you do it, in your own session.

---

## 3. Command recipes

Shell: Git Bash, from `E:\Diamond living`.

```bash
T=team_7skcmhjpMSSdla28OJXxEbXV
```

**Set one variable.** Write the JSON to a temporary file, send it, then delete the file. `type` is `sensitive` for secrets and `encrypted` otherwise. `target` is `["preview"]` or `["production"]`.

```bash
printf '%s' '{"key":"NAME","value":"VALUE","type":"sensitive","target":["preview"]}' > /e/tmp-var.json
vercel api "/v10/projects/stayops-api/env?teamId=$T&upsert=true" -X POST --input /e/tmp-var.json > /dev/null && echo set
rm -f /e/tmp-var.json
```

When the value is a secret held in a local file, build the JSON with `node` so the value never appears on a command line or in output.

**List variable names:**

```bash
vercel api "/v10/projects/stayops-api/env?teamId=$T"
```

Print only `key` and `target`.

**Deploy `fix/beta-p1` from GitHub.** Nothing is uploaded from this machine. Add `"target":"production"` only for a production deployment.

```bash
printf '%s' '{"name":"stayops-api","project":"stayops-api","gitSource":{"type":"github","repoId":1444890300,"ref":"fix/beta-p1"}}' > /e/tmp-dep.json
vercel api "/v13/deployments?teamId=$T" -X POST --input /e/tmp-dep.json
rm -f /e/tmp-dep.json
```

**Watch a deployment:**

```bash
vercel api "/v13/deployments/<dpl_id>?teamId=$T"
```

`readyState` ends as READY, ERROR or CANCELED.

**Build log:**

```bash
vercel api "/v3/deployments/<dpl_id>/events?teamId=$T&limit=-1"
```

Print each event's `payload.text`. Hide anything shaped like a connection URL.

**Runtime log:**

```bash
vercel logs https://<deployment-url> --scope tradevisor
```

It prints JSON lines; show `data.message`.

**Call a protected deployment:**

```bash
vercel curl https://<deployment-url>/v1/auth/config --scope tradevisor -- -s -i
```

**Database commands.** Always pass the env file explicitly, and clear inherited variables:

```bash
env -u DATABASE_URL -u DATABASE_ADMIN_URL -u STAYOPS_APP_DB_PASSWORD npx tsx --env-file=<file> packages/db/src/migrate-cli.ts
```

```bash
env -u DATABASE_URL -u DATABASE_ADMIN_URL -u STAYOPS_APP_DB_PASSWORD npx tsx --env-file=<file> scripts/link-identity.ts --email <email> --issuer "<OIDC_ISSUER exactly>" --subject "<Auth0 user ID>"
```

---

## 4. Remaining work, in order

### Phase A: make Preview work

1. **ASK THE USER** to add four variables in Vercel, or to fill a git-ignored `.env.deploy` for you to load. Never ask them to paste secrets into chat.
   - **Where:** Vercel, team `tradevisor`, project `stayops-api`, Settings, Environment Variables, Environment **Preview**.
   - `REDIS_URL`: the Upstash **TLS** address, `rediss://default:REPLACE_ME@<endpoint>:6379`.
   - `OIDC_ISSUER`: `https://<their Auth0 domain>/`, with the trailing slash.
   - `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`, from Auth0, Applications, their app, Settings. Mark the secret Sensitive.
2. **ASK THE USER** to turn off Vercel Authentication for `stayops-api`, or to let you run:

   ```bash
   vercel project protection disable stayops-api --sso --scope tradevisor --yes
   ```

   - **Why:** the manager proxies `/api/*` to the API from Vercel's servers, and that call cannot pass Vercel's login. Today it gets a 302 to `vercel.com/sso-api`.
   - **The API stays protected by its own sign-in** on every staff route. Its public routes serve only guest-site data.
   - Keep protection **on** for `stayops-manager` Preview.
3. **ASK THE USER** to set up Auth0. In their application's Settings:
   - Application Type: Regular Web Application.
   - Allowed Callback URLs: `https://stayops-manager-git-fix-beta-p1-tradevisor.vercel.app/api/auth/oidc/callback`
   - Allowed Logout URLs: `https://stayops-manager-git-fix-beta-p1-tradevisor.vercel.app/sign-in`
   - Allowed Web Origins: `https://stayops-manager-git-fix-beta-p1-tradevisor.vercel.app`
   - Token Endpoint Authentication Method: Client Secret (Post).
   - Under Security, Multi-factor Auth: enable a factor, for example One-time Password, and set it to always required. Without that, managers are refused.

   Then ask for their **test user's Auth0 user ID**, of the form `auth0|…`. It is not a secret.
4. Redeploy `stayops-api` Preview (recipe above). Then check it with `vercel curl`:

   | Request | Expected |
   |---|---|
   | `/v1/auth/config` | `{"mode":"oidc"}` |
   | `POST /v1/auth/dev-sign-in` | 404 |
   | `POST /v1/public/simulator/pay` | 404 |
   | Any response | Has `Strict-Transport-Security` |
   | `/v1/auth/session` | 401 |

   The runtime log must show `StayOps API listening on http://0.0.0.0:8080`. Read it for any `REDIS_URL`, `OIDC` or database error.
5. Link the user's Auth0 identity to the synthetic manager on `preview`:

   ```bash
   npx tsx --env-file=.env.beta-preview scripts/link-identity.ts --email demo.manager@example.test --issuer "<exact OIDC_ISSUER>" --subject "<their Auth0 user ID>"
   ```

   Use the full `env -u …` form from Section 3. The issuer must match `OIDC_ISSUER` character for character.
6. **ASK THE USER** to open `https://stayops-manager-git-fix-beta-p1-tradevisor.vercel.app`, pass Vercel's login, choose Sign in, finish Auth0 with MFA, and tell you when they see the Today board.

   Then verify on the live Preview, using the user's browser session or `vercel curl` with their cookie, never by weakening sign-in:
   - The manager dashboard and its navigation load, with no major console errors.
   - Sign-out returns to `/sign-in`, and protected pages then redirect to sign-in.
   - A desk booking can be created, read back, cancelled with a reason, and shows on the Today board and the exceptions page. Use a date about 60 days ahead.
   - The audit trail holds exactly one `reservation.create` and one `reservation.cancelled` for it. Check on `preview` with the owner URL from `.env.beta-preview`, read-only.
   - The Today board, the exceptions page and guest records load.
   - Redis holds rate-limit keys (`rl:*`) after a few requests. Check through Upstash's console or the user's REDIS_URL, without printing it.

### Phase B: worker for Preview

7. Vercel Daemons run only on **production** deployments, so Preview gets no worker on Vercel. Verify it from this machine, as was done successfully against `wiring-check` on 5 November:
   1. Start a local Redis:

      ```bash
      docker run -d --rm --name stayops-preview-worker-redis -p 127.0.0.1:63795:6379 redis:7.4-alpine redis-server --requirepass REPLACE_ME
      ```

   2. Write a git-ignored env file with `DATABASE_URL` (from `.env.beta-preview`), `DATABASE_POOL_MAX=2` and `REDIS_URL=redis://:REPLACE_ME@127.0.0.1:63795 (with the random password)`.
   3. Run `npx tsx --env-file=<file> apps/worker/src/main.ts` for a minute.
   4. Confirm it prints `StayOps worker running` and the `outbox_events` count `WHERE dispatched_at IS NULL` drops to 0.
   5. Stop the worker and the container.

   Do **not** point the worker at Upstash. It sends about 59 million Redis commands a month (measured), and Upstash Free allows 500,000.

### Phase C: Production

Do not start until Phase A passes.

8. **ASK THE USER**, as a single decision, to confirm all of the following:
   - Vercel Hobby's terms allow non-commercial personal use only, so a commercial StayOps on Hobby breaches them. The user chose free anyway; record their answer.
   - A real first hotel and owner account must be created in production, and synthetic data is forbidden there. Ask for:
     - hotel name, legal name, address and time zone (default `Asia/Kolkata`), currency (INR);
     - room types, with codes, room numbers and nightly rates;
     - **GST tax rules**, which live only in configuration and must never be hard-coded;
     - the owner's name and email.
   - Approve turning off Vercel's login on the **production** URLs. Set both projects' Deployment Protection to *Standard Protection*, which protects previews only, so `https://stayops-manager.vercel.app` is public behind Auth0.
   - Approve migrating the Neon `production` branch. It is empty, so this creates the schema and the `stayops_app` and `stayops_lookup` roles and deletes nothing.
9. Migrate production. Do not seed it:

   ```bash
   env -u DATABASE_URL -u DATABASE_ADMIN_URL -u STAYOPS_APP_DB_PASSWORD npx tsx --env-file=.env.beta packages/db/src/migrate-cli.ts
   ```

   Expect `Migrations applied`. `.env.beta` points at `production`: check that its admin host differs from the one in `.env.beta-preview` before running.
10. Provision the real tenant. **No tool exists for this.**
    - Write a small `scripts/provision-tenant.ts`, with a test first, as the project requires.
    - Model it on `packages/seed/src/seed.ts`:
      - the tenant insert (around line 108);
      - `createProperty`, rate plans, `addRoomType`, `setRateRange` and `addTaxRule` (lines 60 to 130);
      - `createUser` (line 39).
    - **Fix `createUser`'s gap in your version:** insert `memberships` and `property_grants` inside a transaction after `SELECT set_config('app.tenant_id', $1, true)`. See `provisionTenant` in `packages/db/test/rls-plain-owner.test.ts`. On an owner without bypass rights the seed's version fails with `new row violates row-level security policy for table "memberships"`.
    - Read all hotel data and tax rules from an input file the user approves.
    - Then link the owner's Auth0 identity with `scripts/link-identity.ts` against `.env.beta`.
11. Production variables, environment **Production** only, set through the recipe:

    | Project | Variable | Value |
    |---|---|---|
    | `stayops-api` | `PORT` | `8080` |
    | | `DATABASE_URL` | From `.env.beta`: `stayops_app`, pooled, production. Sensitive |
    | | `DATABASE_POOL_MAX` | `3` |
    | | `SESSION_SECRET` | A **new** 64-hex value, not the Preview one. Sensitive |
    | | `IDENTITY_PROVIDER` | `oidc` |
    | | `APP_BASE_URL`, `MANAGER_WEB_URL` | `https://stayops-manager.vercel.app` |
    | | `TRUSTED_PROXIES` | `0.0.0.0/1,128.0.0.0/1,::/1,8000::/1` |
    | | `REDIS_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | **ASK THE USER** to add these for Production, the same as Preview |
    | `stayops-manager` | `API_URL` | `https://stayops-api.vercel.app` |
    | | `STAYOPS_HTTPS` | `true` |

    Never set any of these anywhere:
    - `DATABASE_ADMIN_URL`;
    - `STAYOPS_APP_DB_PASSWORD`;
    - `STAYOPS_FIXED_NOW`;
    - `RATE_LIMIT_SCALE`;
    - `SIMULATOR_PAYMENT_SECRET`;
    - `PAYMENT_PROVIDER=simulator`;
    - `NEXT_PUBLIC_*` secrets.
12. **ASK THE USER** to add the production URLs in Auth0, next to the Preview ones:
    - callback `https://stayops-manager.vercel.app/api/auth/oidc/callback`;
    - logout `https://stayops-manager.vercel.app/sign-in`;
    - web origin `https://stayops-manager.vercel.app`.
13. Deploy production. Use the recipe with `"target":"production"` for `stayops-api` first, then `stayops-manager`. Confirm `target=production` and READY, and that the deployments carry the domains `stayops-api.vercel.app` and `stayops-manager.vercel.app`.
14. Verify on `https://stayops-manager.vercel.app`, with the same checklist as step 6, against the real tenant:
    - Auth0 sign-in, callback and sign-out work.
    - There is no account picker: `POST /v1/auth/dev-sign-in` returns 404.
    - The payment simulator returns 404.
    - HSTS is present.
    - No privileged URL or secret appears in the browser: check page source and network for `postgres`, `rediss` and `neondb_owner`.
    - CORS answers only `https://stayops-manager.vercel.app`.
    - Create and cancel one booking, then record that it was a test.
15. Production worker. **ASK THE USER** to choose; never pretend a short function is an always-on worker.
    1. **Free, today (recommended):** run the worker on this machine against production, with the Phase B steps and `DATABASE_URL` from `.env.beta`. It works only while the machine is on.
    2. **Free on Vercel, partial:** a Vercel Daemon on `stayops-api`.
       - Daemons need a project whose root is the repository root, which `stayops-api` has, and run in production only.
       - Hobby allows 5 CPU-hours and 420 GB-hours a month, so a 1 GiB daemon runs about 17 days, then stops until the 1st.
       - It also needs the worker to stop using BullMQ on Upstash: a small change, so the cycle runs on an in-process timer when a flag is set.
       - It needs a `daemons` block in a `vercel.json` at the repository root.
    3. **Paid:** for example a Render background worker at about $7 a month, plus a fixed-price Redis. Ask before starting anything.

    Without any worker, these stop:
    - channel publications;
    - in-app notifications and escalations;
    - group-block expiry;
    - publication retries;
    - session pruning.

    Bookings still work, and expired holds still release rooms.

---

## 5. Report to give the user at the end

| Area | What to report |
|---|---|
| Vercel | Team, projects, Preview and Production URLs, deployment IDs and states |
| Neon | Branches used: Preview `preview`, Production `production`; migration status; proof the runtime role cannot bypass row security |
| Upstash | TLS connection status and rate-limit evidence |
| Auth0 | Sign-in, callback and sign-out results |
| Worker | Where it runs and the outbox evidence |
| Tests | Rerun them if you changed code |
| Cost | Expected to stay $0, with the Hobby terms caveat |
| Remaining blockers | Only genuine ones |

Keep secrets out of the report.
