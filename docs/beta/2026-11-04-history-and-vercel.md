# Reservation history and Vercel readiness

4 November 2026, branch `fix/beta-p1`. Nothing here is committed, pushed or deployed. Every finding below comes from code read, tests run or Vercel documentation fetched on this date.

## 1. Verdict

**Reservation history: fixed and tested.** Three defects were proven by failing tests and fixed. Eight other scenarios were already correct and are now held by tests.

**Vercel: possible, but not yet.** Both Next.js apps run on Vercel natively. The API can probably run there as a container function (beta) without restructuring, but four small code or configuration changes are needed first, and a live build must confirm it. The worker cannot run on a Vercel preview deployment at all. On Hobby it would stop partway through each month.

**Preview deployment: blocked on you.** It needs:
- an identity provider;
- external Postgres and Redis;
- the Vercel projects connected to the GitHub repository;
- approval to commit and push `fix/beta-p1`.

Section 7 lists each item.

## 2. Reservation history

### What was tested

New file `packages/services/test/reservation-history.test.ts`, 12 tests, plus one browser test in `e2e/reservation-history.spec.ts`. Each was run before any fix.

| Requested scenario | Test | First run |
|---|---|---|
| An exception against an active reservation stays accurate after cancellation | A failed channel message stays open and unchanged after staff cancel the booking | **Failed**: cancellation closed it |
| | A room case closed by a cancellation keeps its record and says why | Passed |
| | An extra payment still reads as one after its booking is cancelled, with the cancellation beside it | **Failed**: no record of the booking's status at payment |
| A cancelled reservation cannot receive a new payment | A capture after cancellation stays off the cancelled stay's bill | **Failed**: needed the shared summary, otherwise correct |
| | The original capture delivered again after cancellation changes nothing | Passed |
| A refund exception is not erased when a reservation closes | Cancellation, no-show and checkout each leave the refund case open and unchanged | Passed |
| A guest with several bookings gets the right one | An extra payment belongs to the booking it was paid for | Passed |
| Today board and Exceptions page agree | Every open case has the same title and booking status on both | **Failed**: titles differed |
| Historical information is not overwritten | Covered by the extra-payment and channel-message tests above | |
| Repeated events make no duplicate history | Payment notice delivered three times; extra payment delivered twice; channel booking delivered twice; booking submitted twice | All passed. Row counts of reservations, payments, refunds, journals, exceptions, audit log and outbox did not change |

### What was wrong

1. **Cancelling a booking closed every open case linked to it.** That included a channel message the system had never applied. A desk cancellation does not apply that message, so the disagreement with the channel disappeared from the open list.
2. **An extra payment was renamed after its booking was cancelled.** The case kept only the booking's ID and looked its status up afresh. "Extra payment to refund" became "Payment to refund", and the fact that the guest was booked and paid when the money arrived was lost from the screen.
3. **The Today board and the exceptions page named cases differently.** Each had its own title table. A failed channel message read "Allocation decision needed" on one and "Channel message could not be applied" on the other. A failed channel booking with no reservation read "A guest has paid and needs a refund or a room" on the Today board.

### What changed

- `packages/services/src/reservations.ts`: `closeOpenExceptions` closes only room cases (oversale, fragmentation, amendment conflict). A payment to refund and a failed channel message wait for a person.
- `packages/services/src/website/booking.ts`: a kept payment records the booking's status at that moment, `bookedReservationStatus`, next to its code.
- `packages/services/src/distribution.ts`:
  - `describeException` names every case from its record (`title`) and says where the booking stands now (`now`).
  - `listExceptions` returns that summary plus the reservation's current status.
- `packages/services/src/views.ts`: the Today board uses `describeException`.
- `apps/manager-web/.../operations/exceptions/page.tsx`:
  - The page uses the server's title.
  - It shows "(now cancelled)" beside a booking that ended after the case opened.
  - For a cancelled booking, it tells staff not to say the guest is booked.
- `packages/services/test/beta-fixes.test.ts`: one earlier test asserted the title changes after cancellation. The new rule forbids that. The test now asserts:
  - the title stays the same;
  - the text reads "SO-… was cancelled after this payment".
- `docs/decisions/0006-exception-history.md` records the rule.

No schema change. Cases recorded before this change have no `bookedReservationStatus` and still read correctly: a booking was only ever named on a case when it was live at that moment.

### A decision for you

Room cases still close when their booking is cancelled, with the reason recorded and the detail kept. Leaving them open would offer "Assign a room now" for a stay that no longer exists. Your rule says not to auto-resolve exceptions "merely because a booking changes status". I read a cancellation as removing what a room case was about. If you disagree, the change is one line in `closeOpenExceptions`.

## 3. Payment issues found, deferred

Payment scope is frozen. None of these is a critical security or data-integrity flaw, so none was changed.

| Issue | Effect | Suggested fix later |
|---|---|---|
| A company-billed stay prefills the full stay in the payment drawer | Staff could take from the guest what the company owes | Prefill only the guest's share |
| Refund and cash-drop forms say only "Please check the highlighted fields" for an amount over the ceiling | Unclear message | Show the ceiling message as the payment form does |
| The ₹1 crore ceiling is enforced in the API schema only, not in `collectPayment` | A future internal caller could bypass it | Assert it in the service too |
| A replayed capture for a booking cancelled since answers the gateway with `outcome: 'confirmed', duplicate: true` | Only the gateway sees it. The guest's status page correctly says cancelled | Answer `cancelled` |
| A kept extra payment's journal memo says "Gateway capture with no room available" | The ledger memo is wrong for a booked guest's extra payment | Memo by cause |
| Browser tests use fixed dates of 18 January, 15 February and 10 March 2027 | Those tests fail once the seed's rate window passes them | Compute dates from today, as the new tests do |

On any deployment, `PAYMENT_PROVIDER` is `none`: the simulator refuses any address but loopback, and no real gateway adapter exists. A website booking cannot be paid on Vercel. Desk bookings work.

## 4. Regression on freshly seeded data

Run on 4 November 2026 in a throwaway clone of the working tree. Every job got its own new Postgres and Redis, migrated and seeded from nothing. The demo database was paused, then restarted and checked unchanged:
- 124 reservations;
- 61 payments;
- 1,177 journal lines;
- ledger difference 0.

| Check | Result |
|---|---|
| TypeScript, ESLint, production dependency audit (CI `static`) | Passed. 0 vulnerabilities |
| Unit, integration and API tests (CI `unit`) | 688 of 688 passed, in 45 files |
| Production builds of both Next.js apps (CI `build`) | Passed |
| Production install and start of API and worker (CI `production`) | Passed |
| Secret scan (CI `secrets`) | Passed |
| Full browser suite, desktop and mobile, on a fresh seed | 120 of 120 passed, none flaky, in 3.3 minutes |

The browser suite ran on ports 3100, 3101 and 4100, because your own dev server holds port 3000.

One test case was added after this run, and after the fix: a failed channel booking with no reservation, in the Today-board consistency test. It passed on its own, with 19 of 19 in its two files. It was not watched failing first. On the old code the Today board named that case "Allocation decision needed" with the text "A guest has paid and needs a refund or a room", which the assertion rejects.

## 5. Vercel compatibility audit

Sources: Vercel documentation fetched on 4 November 2026: NestJS, Container Runtime, Daemons and Daemons limits, Services, Functions limits, Cron Jobs pricing, Hobby plan, Fair Use Guidelines, Request headers, Deployment Protection.

### Each piece

| Piece | On Vercel? | How |
|---|---|---|
| `apps/manager-web`, Next.js 16 | **Yes, natively** | Its own project, root `apps/manager-web`. Pages render per request for the CSP nonce, so each page view is a function call. Its `/api/*` rewrite to `API_URL` keeps the session cookie same-origin. `API_URL` is read at build time, so set it before the first build. |
| `apps/hotel-web`, Next.js 16 | **Yes, natively** | Its own project, root `apps/hotel-web`. The site is found by its host name, so the Vercel host must be added to `site_domains`. Online payment cannot complete (section 3). |
| `apps/api`, NestJS on Express, run by `tsx` | **Probably, as a container function (beta).** Not recommended through NestJS zero-config | Zero-config expects a compiled NestJS app. This one has no build step: it runs TypeScript through `tsx` and imports workspace packages that export TypeScript. Making that path work would mean a compile step, which is restructuring. The Container runtime runs a Dockerfile instead, which can reproduce the production install CI already proves (`npm ci --omit=dev`, then `tsx src/main.ts`). Limits: 300 s per request on Hobby, 2 GB memory, 4.5 MB request body. |
| `apps/worker`, BullMQ cycle every 3 seconds | **No, not on a preview.** On Hobby only part of each month | Daemons are the only always-on option and are in beta. During the beta they run in production only, and they cannot be added to a project whose root directory is a subfolder. Hobby allows 420 GB-hours of memory a month: a 1 GiB instance stops after about 17 days, a 2 GiB one after about 9, until the next month. Cron on Hobby runs at most once a day. |
| Shared packages | Yes | Installed from the root lockfile. The Next.js apps already list them in `transpilePackages`. |
| Docker Compose | Not used on Vercel | Local Postgres and Redis only. |

### What the worker does, and what stops without it

Expired room holds do **not** block rooms without the worker: availability ignores them and the allocator clears them when it needs the room. These stop:
- the outbox, and with it channel publications;
- in-app notifications and escalations;
- group block expiry;
- retries of failed publications;
- session pruning.

The worker's Redis holds only its own schedule. The API uses Redis only for rate limits. So the worker can run anywhere that reaches the database, with a Redis beside it.

### External services

| Need | Why | Free option checked |
|---|---|---|
| Postgres 16 or later | Migrations use `GRANT … WITH INHERIT FALSE, SET TRUE` (Postgres 16 syntax) and create the roles `stayops_app` and `stayops_lookup`, so the owner needs `CREATEROLE`. Row security is forced, and `rls-plain-owner.test.ts` already checks a non-superuser owner | [Neon](https://www.jetadmin.io/blog/neon-pricing/) Free: no card, 1 GB per project (recently raised from 0.5 GB), about 100 compute-hours a month per project (secondary source; confirm on Neon's page) |
| Connection pooling | Each API instance opens a pool of 20, and preview instances stop after 30 seconds idle | Use the provider's pooled endpoint for `DATABASE_URL`. Transaction pooling is safe here: the tenant setting is transaction-local, locks are transaction-level advisory locks, and nothing uses session state. Use the direct endpoint for `DATABASE_ADMIN_URL` |
| Redis for rate limits | Required in production | [Upstash](https://upstash.com/docs/redis/overall/billing) Free: 256 MB, 500,000 commands a month, no card. Enough for the API's rate limits at personal-beta volume. Not for the worker: a 3-second BullMQ cycle would use the month's commands in about a day |

### Problems found in the code that block or weaken a deployment

| # | Problem | Severity | Fix |
|---|---|---|---|
| V1 | `redisConnectionFrom` kept only host, port and password. A `rediss://` address connected without TLS, and Upstash accepts only TLS | **Blocked; fixed 5 November** | A `rediss:` address now connects over TLS with the certificate checked, and keeps its user name. Two unit tests. Not yet tried against a real hosted Redis |
| V2 | The API listened on `API_PORT` only. A container on Vercel receives traffic on `PORT` | **Fixed 5 November** | The API uses `PORT` when `API_PORT` is unset. Still set `API_HOST=0.0.0.0` |
| V3 | Production requires `TRUSTED_PROXIES` to name the web tier's addresses. Vercel's proxy has no published fixed addresses | **Needs a live check** | Read the address the API sees on a preview, then decide |
| V4 | Vercel overwrites `X-Forwarded-For` and does not pass on an address another server sends. The guest site calls the API from its server, so every guest reaches the API from one address. Per-visitor hold limits and rate limits then apply to all guests together | Weakens abuse limits. Harmless for one tester | Later: the guest site sends the visitor's address in a signed header the API trusts |
| V5 | The pool size was fixed at 20 for the API and 5 for the worker | **Fixed 5 November** | `DATABASE_POOL_MAX`, 1 to 100, sets it for either. The defaults are unchanged |
| V6 | The container image size against Vercel's limits is unknown | **Needs a live check** | Build once. Install only the API workspace if it is too large |

### Hobby plan terms

Hobby is free and "restricted to non-commercial personal use only". Vercel defines commercial use as any deployment used for "the financial gain of anyone involved in any part of the production of the project". StayOps is a product meant to be sold to hotels, and its guest site asks visitors for payment, even if simulated. A private beta of it may count as commercial under that definition. Ask Vercel support before relying on Hobby, or use Pro. This is a reading of their published terms, not legal advice.

Hobby limits that matter here:
- 4 hours of active CPU and 360 GB-hours of memory a month for functions;
- 1,000,000 invocations a month;
- 300-second functions;
- runtime logs kept for 1 hour.

When a Hobby limit is reached, the feature stops until 30 days have passed. It cannot be paid past.

Preview deployments are behind Vercel's login by default. That suits a personal beta. It also blocks the staff app's server-side rewrite to a protected API project: that request carries no Vercel login. Either turn protection off for the API project (the API needs its own sign-in for everything except public and sign-in routes), or keep it and pass a Protection Bypass for Automation secret.

## 6. Deployment plan

1. **Vercel projects.** Three projects from the same GitHub repository: `stayops-staff`, `stayops-api` and `stayops-guest`. Separate projects are needed because Daemons and the Container runtime both want the repository root, while the Next.js apps want their own folders.
2. **Root directories.**
   - Staff: `apps/manager-web`.
   - Guest: `apps/hotel-web`.
   - API: the repository root, with a `Dockerfile.vercel` there. That file name selects the Container preset over any detected framework.
   - Both Next.js projects keep "Include files outside the root directory" on, for `packages/*`.
3. **Build and output.**
   - Next.js projects: Vercel's defaults (`npm ci` from the root lockfile, `next build`, `.next`), Node.js 24.x to match `engines`.
   - API: Vercel builds the Dockerfile. Its contents are below.
4. **Environment variables.** Set them in the Vercel dashboard for the Preview environment only. No value is written in any file.
   - **Staff:** `API_URL` (the API project's stable branch URL), `STAYOPS_HTTPS=true`.
   - **Guest:** the same two.
   - **API:**
     - Required: `NODE_ENV=production`, `DATABASE_URL` (as `stayops_app`, pooled, `sslmode=require`), `REDIS_URL` (`rediss://`), `SESSION_SECRET` (new, never the local one), `IDENTITY_PROVIDER=oidc`.
     - Sign-in: `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `APP_BASE_URL` (the staff URL), and `OIDC_MFA_AMR` or `OIDC_MFA_ACR` as the provider sends them.
     - Network: `MANAGER_WEB_URL` (the staff URL), `TRUSTED_PROXIES` (see V3), `API_HOST=0.0.0.0`, `PORT` (leave `API_PORT` unset).
     - Optional: `DATABASE_POOL_MAX`, for example 5 on a free database.
     - Never set: `STAYOPS_FIXED_NOW`, `RATE_LIMIT_SCALE`, `SIMULATOR_PAYMENT_SECRET`, `PAYMENT_PROVIDER=simulator`.
   - **Your machine only:** `DATABASE_ADMIN_URL` and `STAYOPS_APP_DB_PASSWORD`, for migrations and the seed. They are never set on Vercel.
5. **Database.**
   - Create a new, empty beta database. It is not the demo database and not production.
   - Run `npm run db:migrate` from your machine with that database's admin address in a separate env file. Then run `npm run db:seed` for synthetic data.
   - Put the database in the same region as the functions. Vercel functions on Hobby run in one region, `iad1` by default, and it can be changed.
6. **API URL.**
   - Point both Next.js apps' `API_URL` at the API project's stable branch URL, `stayops-api-git-fix-beta-p1-<your-scope>.vercel.app`, not a per-deployment URL.
   - The browser never calls the API directly: the staff app proxies `/api/*`, and the guest app proxies `/api/public/*`.
7. **Sign-in callback.** `https://<staff branch URL>/api/auth/oidc/callback`. Register the same URL with the provider.
   - Owners, managers and accountants must prove MFA through the `amr` or `acr` claim.
   - Link each tester to a seeded synthetic user with `npm run auth:link -- --email … --issuer … --subject …`.
8. **Worker.**
   - For the preview: run it on your machine with `npm run start:production -w @stayops/worker`. Give it the beta `DATABASE_URL` and a local Redis.
   - For later: a small always-on host, or a Vercel Daemon in production once Daemons support subfolder projects and the plan allows a full month.
9. **Preview strategy.** Only `fix/beta-p1` builds. Turn off automatic builds for other branches with each project's Ignored Build Step until they are wanted. Keep Vercel's login on the staff and guest previews. Test with synthetic data only.
10. **Production strategy.** None yet. Production needs your separate authorization and must have:
    - a decision on Hobby versus Pro;
    - a real payment gateway, or payment switched off;
    - a worker host;
    - a fix for V4;
    - a production database with backups.

Proposed `Dockerfile.vercel`. It is not in the repository yet and has not been built, because building it locally needs the Node base image downloaded from Docker Hub.

```dockerfile
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY . .
RUN npm ci --omit=dev
WORKDIR /app/apps/api
CMD ["npx", "tsx", "src/main.ts"]
```

It also needs a `.dockerignore` that leaves out `.env`, `node_modules`, `.next` and test output, so no secret or build artefact enters the image.

## 7. What is needed from you before a preview deployment

1. Approve, or change, the three code fixes in section 2, and V1, V2 and V5 in section 5. V1, V2 and V5 were made on 5 November: 11 new tests, 699 of 699 unit tests passing, TypeScript and ESLint clean. The browser suite and the production-install job were not re-run after them.
2. Decide Hobby or Pro, given the commercial-use terms.
3. Choose an identity provider with MFA claims. Create a test user and register the callback URL.
4. Create the beta Postgres and Redis. Put their addresses into Vercel yourself: I cannot create accounts or enter credentials.
5. Create the three Vercel projects and connect them to the GitHub repository.
6. Approve committing and pushing `fix/beta-p1`. A Git preview builds only from pushed commits.
7. Allow a Docker Hub download of `node:24-slim`, about 80 MB, so I can build and run the API image locally first.

After that I can check the live preview URLs:
- the apps load;
- sign-in works;
- a desk booking can be created and cancelled;
- the history reads correctly;
- the API answers;
- data persists;
- the console is free of errors;
- the worker cycle runs.

## Sources

- [Upstash Redis billing](https://upstash.com/docs/redis/overall/billing), [Upstash pricing](https://upstash.com/pricing/redis)
- [Neon pricing in 2026](https://www.jetadmin.io/blog/neon-pricing/)
- Vercel documentation:
  - [NestJS](https://vercel.com/docs/frameworks/backend/nestjs)
  - [Container Runtime](https://vercel.com/docs/functions/runtimes/container)
  - [Daemons](https://vercel.com/docs/daemons) and [Daemons limits](https://vercel.com/docs/daemons/limits)
  - [Services](https://vercel.com/docs/services)
  - [Functions limits](https://vercel.com/docs/functions/limitations)
  - [Cron Jobs pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing)
  - [Hobby plan](https://vercel.com/docs/plans/hobby)
  - [Fair Use Guidelines](https://vercel.com/docs/limits/fair-use-guidelines)
  - [Request headers](https://vercel.com/docs/headers/request-headers)
  - [Deployment Protection](https://vercel.com/docs/deployment-protection)
