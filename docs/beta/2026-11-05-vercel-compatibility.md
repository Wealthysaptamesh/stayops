# Vercel deployment compatibility

5 November 2026, branch `fix/beta-p1`. Nothing is committed, pushed or deployed. It follows `2026-11-04-history-and-vercel.md` and supersedes its section 5 where they differ. Every result below comes from a run, a code read or a page fetched on this date. Anything not run is marked.

## Checks

| # | Check | Result |
|---|---|---|
| 1 | Full browser suite on the latest working tree, fresh seed | **Passed**: 120 of 120, none flaky, in 3.3 minutes, desktop and mobile. Includes `e2e/reservation-history.spec.ts` and `e2e/beta.spec.ts`. It ran on ports 3100, 3101 and 4100 because your dev server holds 3000 |
| 2 | Production-only install, then API and worker started in production mode | **Passed**: `npm ci --omit=dev` with 0 vulnerabilities. The API started with OIDC sign-in, its simulator routes answered 404 and it sent HSTS. The worker reported running |
| 3 | Unit and integration tests | **Passed**: 699 of 699 in 45 files, both locally and in the CI rehearsal. Count reconciled below |
| 4 | Redis TLS | **Hosted: blocked**, no credentials. **Local TLS server: passed**, details below |
| 5 | API startup on Vercel Functions | No major rewrite either way. Details below |
| 6 | Database connections across instances | Formula and measured peaks below |
| 7 | Postgres pooling and Redis lifecycle | Transaction pooling is safe. Two lifecycle gaps, below |
| 8 | Worker startup and runtime | Needs an always-on host. Details below |
| 9 | Preview environment variables | Each one checked against the API's start-up rules, below |
| 10 | Reservation history and exception lifecycle tests | **Passed**: `reservation-history.test.ts` 12 of 12 and `beta-fixes.test.ts` 7 of 7, both within the 699. The browser history test passed within the 120 |

### 3. Test count: 699, and 10 versus 11

The 11 new tests:
- `packages/services/test/secrets.test.ts`: 9 tests. Two for Redis addresses, and seven for pool size (one fallback, one valid value, five refusals).
- `apps/api/test/config.test.ts`: 2 tests.

On the first run 10 failed and 1 passed. The one that passed, "keeps a plain redis:// address without TLS", guards behaviour that already existed. The earlier statement that all 11 were seen failing was wrong. 688 before, plus 11, is 699.

### 4. Redis TLS against a local TLS-only Redis

The check used `redis:7.4-alpine` with TLS only, a throwaway certificate authority and a certificate for `localhost`. It connected through `redisConnectionFrom`, the function the API and worker use:

| Case | Result |
|---|---|
| `rediss://` with user name, CA trusted | Connected, `PONG`, socket encrypted. A BullMQ queue added and counted a job |
| `rediss://` without user name, CA trusted | Connected, socket encrypted |
| `rediss://`, certificate not trusted | Refused: `SELF_SIGNED_CERT_IN_CHAIN`. The certificate is checked |
| `rediss://`, wrong password | Refused: `WRONGPASS` |
| `redis://` to the TLS port | Refused |

Not tested: a hosted provider's certificate chain, ACL users other than `default`, and provider connection limits. These stay blocked until a beta Redis exists. The container and the certificates were removed afterwards.

### 5. Can the API run as Vercel Functions?

What starts the API (`apps/api/src/main.ts`):
1. It opens one Postgres pool and one Redis client.
2. It builds the NestJS app on Express.
3. It calls `app.listen(port, host)`.

The API runs no timers and no background work, and it has no SIGTERM handler.

**As a native Node function (NestJS zero-config): plausible, unverified.** Vercel says it "compiles" the entry point but does not say how. This code needs three things from that compile:
- **Legacy decorators, from `apps/api/tsconfig.json`.** This was checked: compiling the API with the root config fails with "Parameter decorators only work when experimental decorators are enabled".
- **Bundling.** The code uses `moduleResolution: "Bundler"` with extensionless imports, and the workspace packages export TypeScript, so plain Node cannot load the output file by file.
- **Interception of `app.listen`.** Vercel's NestJS guide says to keep the `listen` call.

If Vercel's compile does not do all three, the adaptation is a bundle step: esbuild, which `tsx` already installs, writing one ESM file with `@stayops/*` inlined. That is a build script, not a rewrite. Only a Vercel build can show which case applies.

**As a container function (beta): no code change.** A Dockerfile repeats the production install that CI proves. This stays the recommended path.

### 6. Database connections across instances

Each process opens connections lazily, up to `DATABASE_POOL_MAX` (API default 20, worker default 5). It closes a connection after it has been idle for 10 seconds (the `pg` default). A request holds one connection for each transaction.

**Peak connections ≈ API instances × min(pool size, concurrent transactions per instance) + worker pool + 1 during migrations.**

| API instances | Pool 20 (default) | Pool 5 | Pool 3 |
|---|---|---|---|
| 1 | 26 | 11 | 9 |
| 3 | 66 | 21 | 15 |
| 10 | 206 | 56 | 36 |

Each row adds the worker's 5 and 1 for migrations.

Measured locally during the full browser suite, with one API and one worker: at most 7 connections open as `stayops_app` and 2 active at once (148 samples, 3 seconds apart), against 25 the two pools allow. The local Postgres allows 100 connections.

Fluid compute lets one instance serve many requests, so the instance count grows only under load. Use the provider's pooled endpoint for `DATABASE_URL`, and set `DATABASE_POOL_MAX` to 5 or lower on a free database.

### 7. Pooling and connection lifecycle

**Transaction pooling (for example PgBouncer) is safe.** The code was searched for anything that would break it, and none was found:
- the tenant setting is `set_config(…, true)`, so it is transaction-local;
- locks are `pg_advisory_xact_lock` only;
- there are no `LISTEN` or `NOTIFY`, no session `SET` and no named prepared statements.

Migrations must use the direct, unpooled endpoint.

**Gaps found, not changed:**
- The pool has no `connectionTimeoutMillis`. When the database is unreachable or the pool is exhausted, a request waits until the function times out (300 seconds on Hobby).
- Neither the API nor the worker handles SIGTERM. When Vercel scales a container down after 30 seconds idle on a preview, the process is killed with its connections open. Postgres and Redis clean these up. No request is in flight at scale-down, and every worker step is idempotent, so no data is at risk.
- The API makes one Redis client per instance. If Redis fails, rate limiting falls back to counting per instance rather than refusing traffic.

Measured after the browser run: 5 Redis clients connected. These are the API's one client, the worker's BullMQ connections and the client taking the measurement.

### 8. Worker

| Aspect | Finding |
|---|---|
| Starts | One Postgres pool (default 5), BullMQ queue and worker connections, a job scheduler every 3 seconds, concurrency 1 |
| Needs | `DATABASE_URL`, `REDIS_URL`, and optionally `DATABASE_POOL_MAX`. No HTTP port |
| Runs forever | Yes. A cycle every 3 seconds across every tenant with work |
| Redis load | **Measured: 6,877 commands in 300 seconds** with no other traffic, about 23 a second. That is 2 million a day and 59 million a month. Upstash's free 500,000 a month would last about 6 hours. At $0.20 per 100,000 the month would cost about $119. The worker needs a Redis that is not priced per command |
| Database load | Queries every 3 seconds, so a serverless Postgres never auto-suspends. On Neon that is about 182 compute-hours a month at the smallest size, above the free plan's 100 |
| Health check | None. A Vercel Daemon liveness probe would need a small HTTP endpoint |
| Shutdown | No SIGTERM handler. Safe, because steps are idempotent |
| Known risk | It honours `STAYOPS_FIXED_NOW` even in production (STAYOPS-012). Never set it |
| On Vercel | Daemons only. Beta, production only, not in a project whose root directory is a subfolder, and on Hobby stopped at 420 GB-hours a month |

### 9. Preview environment variables

Checked by loading the API's configuration with placeholder values and removing one setting at a time.

| Setting | API | Worker | Staff and guest apps | If missing |
|---|---|---|---|---|
| `NODE_ENV=production` | Required | Recommended | Set by Vercel | API refuses to start: it falls back to the payment simulator, which may not listen publicly |
| `PORT` | Required on a container | | | API uses 4000, but Vercel routes to 80 |
| `API_HOST=0.0.0.0` | Required on a container | | | **Silent**: listens on 127.0.0.1 and gets no traffic |
| `DATABASE_URL` (as `stayops_app`, pooled, `sslmode=require`) | Required | Required | | Refuses to start |
| `DATABASE_POOL_MAX` | Optional, default 20 | Optional, default 5 | | Default used |
| `REDIS_URL` (`rediss://`) | Required in production | Required | | Refuses to start |
| `SESSION_SECRET` | Required | | | Refuses to start |
| `IDENTITY_PROVIDER=oidc` | Required | | | Refuses to start |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `APP_BASE_URL` | Required | | | Refuses to start |
| `OIDC_MFA_AMR` or `OIDC_MFA_ACR` | Optional, default `amr=mfa` | | | Default used |
| `MANAGER_WEB_URL` (https) | Required | | | Refuses to start |
| `TRUSTED_PROXIES` | Required in production | | | Refuses to start. **The value needs a live preview** |
| `API_URL` | | | Required. **Read at build time** by the staff app's rewrite | Calls go to localhost |
| `STAYOPS_HTTPS=true` | | | Required | No HSTS header |
| `RATE_LIMIT_SCALE`, `PAYMENT_PROVIDER=simulator`, `IDENTITY_PROVIDER=simulated`, a template password | Must not be set | | | Each refused in production |
| `STAYOPS_FIXED_NOW` | Ignored in production | **Must not be set**: obeyed | | |
| `DATABASE_ADMIN_URL`, `STAYOPS_APP_DB_PASSWORD` | Never on Vercel | Never | Never | Migrations run from your machine |

## Compatible components

| Component | How |
|---|---|
| `apps/manager-web` | Native Next.js project, root `apps/manager-web` |
| `apps/hotel-web` | Native Next.js project, root `apps/hotel-web`. The Vercel host must be added to `site_domains` |
| Shared packages | Installed from the root lockfile, already transpiled by both apps |
| Database schema and row security | Any Postgres 16 or later whose owner has `CREATEROLE` |
| Redis client | `rediss://` now works (section 4) |

## Components requiring adaptation

| Component | Adaptation | Size |
|---|---|---|
| `apps/api` | Container: a `Dockerfile.vercel` and a `.dockerignore`, no code change. Or native function: possibly a bundle step (section 5) | Small |
| Client addresses (V4) | Vercel overwrites `X-Forwarded-For`, so guests reach the API from one address. A signed header from the guest site would fix it | Small. Later |
| `TRUSTED_PROXIES` | Value read from a live preview | Configuration |
| Deployment Protection on the API project | Turn it off for that project, or pass a bypass secret | Configuration |

## Components requiring external hosting

| Component | Why | Options |
|---|---|---|
| Postgres | Vercel has no Postgres of its own | Neon, Supabase or any Postgres 16 or later |
| Redis | Required for rate limits and the worker | Upstash, or Redis beside the worker |
| Worker | No Daemons on previews. On Hobby, Daemons stop partway through the month | Your machine for the beta, a $7-a-month worker host, or a Vercel Daemon on Pro in production |
| Identity provider | No simulated sign-in in production | Any OIDC provider that reports MFA |

## Estimated monthly cost

Prices are in USD and exclude tax. They are from vendor pages and recent third-party summaries fetched on 5 November 2026, so confirm them before buying.

Two usage figures drive the cost:
- the worker keeps the database awake;
- the worker sends Redis about 59 million commands a month.

**A. Personal beta, $0 a month**

| Item | Cost |
|---|---|
| Vercel Hobby: staff, guest and API projects | $0, if Vercel accepts the use as non-commercial |
| Neon Free | $0. 1 GB, 100 compute-hours a month per project, about 16 days of worker running at the smallest size |
| Upstash Free, for the API's rate limits only | $0. 500,000 commands a month is ample for one tester |
| Worker on your machine, with Redis in local Docker | $0. Runs only while your machine does |

**B. Always-on beta on Vercel Pro**

| Item | Cost |
|---|---|
| Vercel Pro platform fee, 1 seat | $20, including $20 of usage credit |
| Worker as a Vercel Daemon, 1 GiB, all month | About $7.74 of memory (730 GB-hours at $0.0106), plus CPU at $0.128 an hour, not measured. Mostly covered by the credit. Production only, which needs your authorization |
| Neon Launch, kept awake by the worker | About $19.35 of compute (182.5 compute-hours at $0.106), plus $0.35 per GB-month of storage |
| Redis for the worker | Not priced here. Must be a fixed-price plan: per-command pricing would be about $119 |
| Redis for the API | Upstash Free, $0 |
| **Total** | **About $40 a month plus a fixed-price Redis**, before any usage above Vercel's credit |

**C. Hobby for the apps, worker hosted elsewhere**

| Item | Cost |
|---|---|
| Vercel Hobby | $0, subject to the same terms question |
| Render Starter background worker | $7 (third-party sources). Any Render workspace fee is extra and not confirmed |
| Neon Launch, kept awake by the worker | About $20 |
| Redis for the worker | Fixed-price plan, not priced here |
| **Total** | **About $27 a month plus Redis** |

Halving the worker's frequency would halve its Redis and database load. That is a design change and was not made.

## Remaining blockers

1. **Hobby terms.** Hobby is for non-commercial personal use, and StayOps is a commercial product. Decide on Hobby or Pro, or ask Vercel support.
2. **Identity provider.** One that reports MFA in `amr` or `acr`, with test users linked by `npm run auth:link`.
3. **Beta Postgres and Redis.** You create the accounts and enter the credentials. The hosted Redis TLS test waits on this.
4. **Vercel projects and Git.** Three projects connected to the repository. Preview builds need `fix/beta-p1` committed and pushed, which needs your approval.
5. **Worker host and its Redis.** Choose one of the options above. The worker's Redis must be fixed-price or local to it, because of its measured 59 million commands a month.
6. **Unverified until a Vercel build:**
   - the container image's build and size, or the native NestJS compile;
   - the `TRUSTED_PROXIES` value.
   A local container build first needs your approval to download `node:24-slim` (about 80 MB).

Risks that do not block a personal preview:
- shared client address (V4);
- no SIGTERM handling;
- no pool connection timeout;
- the API accepts 5 MB request bodies, Vercel 4.5 MB;
- the worker's clock override;
- cold starts after 30 seconds idle on previews.

## Sources

Vercel documentation:
- [Pro plan](https://vercel.com/docs/plans/pro-plan)
- [Hobby plan](https://vercel.com/docs/plans/hobby)
- [Fair Use Guidelines](https://vercel.com/docs/limits/fair-use-guidelines)
- [Container Runtime](https://vercel.com/docs/functions/runtimes/container)
- [Daemons](https://vercel.com/docs/daemons) and [Daemons limits](https://vercel.com/docs/daemons/limits)
- [NestJS](https://vercel.com/docs/frameworks/backend/nestjs) and [How to ship a NestJS app](https://vercel.com/kb/guide/ship-a-nestjs-app-on-vercel)
- [Functions limits](https://vercel.com/docs/functions/limitations)
- [Request headers](https://vercel.com/docs/headers/request-headers)

Database, Redis and worker hosting:
- [Upstash Redis billing](https://upstash.com/docs/redis/overall/billing)
- [Neon pricing 2026 (Jet Admin)](https://www.jetadmin.io/blog/neon-pricing/) and [Neon review 2026 (Jet Admin)](https://www.jetadmin.io/blog/neon-review/)
- [Render pricing 2026 (Activepieces)](https://www.activepieces.com/blog/render-pricing-2026-free-tier-workers-total-cost.md)

## Update: route A chosen

You chose route A, the free personal beta, on 5 November. The steps are in `docs/beta/preview-runbook.md`. Preparing them added:

- **`Dockerfile.vercel` and `.dockerignore`.** The build context is checked: 118 files, with no `.env`, no `node_modules` and no tests. The image is not built yet.
- **A database rehearsal on a throwaway Postgres 17 whose owner is not a superuser.**
  - Migrations, identity linking and guest-host registration work.
  - **The seed works only when the owner can bypass row security.** Neon documents that its owner roles can. On a host where the owner cannot, `createUser` in `packages/seed/src/seed.ts` fails on `memberships`, because it writes without a tenant context. `rls-plain-owner.test.ts` shows the fix: set `app.tenant_id` in a transaction first. Not changed, because it does not block route A.
- **`TRUSTED_PROXIES=0.0.0.0/0` would stop the API at start-up.** Express's `proxy-addr` rejects a `/0` range. To trust every hop, use `0.0.0.0/1,128.0.0.0/1,::/1,8000::/1`, which was checked. That is safe only behind an edge that overwrites `X-Forwarded-For`, as Vercel's does.
- **Importing the repository in Vercel's dashboard deploys `main` to production at once.** The runbook avoids this:
  1. create empty projects with `vercel project create`;
  2. point Production Branch Tracking at a branch that does not exist;
  3. connect Git last.
- **Hobby can deploy this repository.** It belongs to the personal account `Wealthysaptamesh`, not an organization, and commits must be authored by the Hobby team's owner.

## Update: API image built and run locally

With your approval, `node:24.18.0-slim` was downloaded from Docker Hub and `Dockerfile.vercel` was built and run on 5 November.

**Size.** The first build installed every workspace's production dependencies and was 987 MB, with 512 MB of `node_modules`, mostly Next.js, which the API never uses. The Dockerfile now installs only the API workspace (`npm ci --omit=dev --workspace @stayops/api`): **413 MB, with 67 MB of `node_modules`**. That is still more than the standard 250 MB function size. Whether Vercel applies that limit to container images, or the 5 GB large-function limit, shows only on a Vercel build. This answers V6 as far as a local build can.

**Run.** Production mode, with `PORT=8080`, no `API_PORT` and the proposed `TRUSTED_PROXIES`, against a throwaway seeded Postgres 17 and Redis:

| Check | Result |
|---|---|
| Start-up | Listening on `0.0.0.0:8080` after 2 seconds. Runs as user `node`, Node v24.18.0 |
| `/v1/auth/config` | `{"mode":"oidc"}` |
| Account picker, payment simulator | 404, 404 |
| HSTS | `max-age=31536000; includeSubDomains` |
| Signed-out session call | 401 `unauthenticated` |
| Public search with a site host | 200 with offers, through the runtime role and the site lookup |
| Redis | Rate-limit keys written. One client from the API |
| Database | One runtime connection for three requests. Closed again when idle |
| SIGTERM | Exit code 143 within 1 second. No graceful drain, as section 7 says |

Everything was removed afterwards: the check containers, the network, the image and the generated settings. The Node base image remains in Docker's cache.

