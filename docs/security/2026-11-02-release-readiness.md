# StayOps security and release readiness, 2 November 2026

## Verdict

**Not ready for staging or production.** The security work that needs no outside account is done and tested locally. Three things cannot be finished from this machine and still block staging: no identity provider is chosen or connected, no payment gateway exists, and no hosting or secret manager exists.

Nothing here claims StayOps is secure. Each statement below names what was run. Everything ran on this machine against synthetic data. Nothing was pushed, deployed, published or charged.

## Phase 1: what the investigation found

| Question | Finding |
|---|---|
| Where is the Postgres superuser password? | In the untracked `.env` (`DATABASE_ADMIN_URL`), and in four tracked files: `.env.example`, `docker-compose.yml`, `vitest.config.ts`, `test-support/global-setup.ts`. Also in the container's configuration from `docker inspect`, and as a hash in the database volume. The role, `stayops_owner`, is a superuser with `BYPASSRLS`. |
| Is it in tracked files or history? | Yes to both. All four files were in the first commit. The earlier "secrets clean" result in the previous report was wrong to read as all clear: that scan looked for provider key patterns, and its summary listed these values as "labelled dev values". They were still working credentials. There is no remote, so they have not left this machine through git. The two unreachable git objects are old documentation and hold no secret. |
| Why did `.env` match the template? | The README and handoff said `cp .env.example .env`, and the template held working values. All 11 settings were identical. |
| How were forged sessions accepted? | A session was a signed cookie and nothing else, with no server record. The signing key was in the template. Anyone with the repository could sign any user into any tenant. A forged token returned HTTP 200. |
| Which development routes were exposed? | `POST /v1/auth/dev-sign-in`, always registered, no password, and it skipped the origin check. `POST /v1/public/simulator/pay`, `POST /v1/webhooks/payments/simulator` and `POST /v1/webhooks/channels/:id`, the webhooks signed with a secret that was also in the template, so a booking could be confirmed by forging a signature. |
| Why did a production build show the picker? | `/sign-in` was a client component with no server check, prerendered at build time, and it imported the account list directly, so the names were compiled into the browser bundle. Only the API refusing to start stood between that page and working sign-in. |
| Was the simulator reachable outside development? | The handler checked only `NODE_ENV`. A server started without `NODE_ENV` would have served it, on all interfaces before the binding fix. The guest payment page also offered it in a production build. |
| How did rate limiting work? | One in-memory `Map` per process, 600 a minute, public routes only, keyed by `req.ip`. Express trusted no proxy and the web apps forwarded no address, so every guest and every staff sign-in was one client: the web server. |

## 1. Initial vulnerabilities

| # | Severity | Vulnerability | Now |
|---|---|---|---|
| V1 | Critical | Superuser, runtime and Redis access in tracked files or with no password | Fixed |
| V2 | Critical | Session forging with a public signing key | Fixed |
| V3 | Critical | No real authentication, and the account picker in production builds | Partly fixed: see section 5 |
| V4 | High | Sessions could not be revoked | Fixed |
| V5 | High | Template secrets accepted at startup | Fixed |
| V6 | High | Simulator and webhook routes reachable by a forgeable signature | Fixed |
| V7 | High | One visitor could block all guests and staff sign-in | Fixed |
| V8 | High | Anonymous visitors could hold every room for free | Reduced: see section 3 |
| V9 | High | Unlimited repeated quotes | Fixed |
| V10 | High | No security headers on any service | Fixed |
| V11 | High | Row security untested under a plain owner, and lookups dependent on a superuser | Fixed |
| V12 | Medium | Dev sign-in accepted foreign origins | Fixed |
| V13 | Medium | Bound query values, possibly guest details, written to logs | Fixed |
| V14 | Low | Malformed JSON echoed parser text | Fixed |

## 2. Vulnerabilities fixed, and what proves it

| # | Fix | Evidence |
|---|---|---|
| V1 | Credentials live only in the untracked `.env` or the environment. Redis needs a password. | Section 4. `no-secrets-in-tree.test.ts` fails the build if a retired value or a real connection password appears in any tracked or new file. |
| V2, V4 | The cookie holds 32 random bytes and the server stores only a keyed hash. Revocation is immediate. | `auth-oidc.test.ts`, `sessions-holds.test.ts`. Live: an old-format token got 401, and a copied cookie after sign-out got 401. |
| V5 | API and worker refuse missing, short, template or retired values, and `IDENTITY_PROVIDER` has no default. | `secrets.test.ts`, `config.test.ts`. Live: nine unsafe configurations each exited 1 under `NODE_ENV=production` or on `0.0.0.0`. |
| V6 | Those routes are registered only with `PAYMENT_PROVIDER=simulator`, which refuses production and non-loopback addresses. Web-tier block as well. | Live on a production boot: 404 on all four routes, and booking returned 503 `payments_unavailable`. |
| V7 | Separate budgets per kind of request, per client and per tenant, shared through Redis. Trusted proxies only. Both web apps forward the client address. | `security.test.ts`. Live at real limits through production proxies: visitor A throttled after 300 reads, while visitor B, staff sign-in and A's own sign-in were unaffected. |
| V9 | 30 quotes a minute per client, 600 per tenant. | Live: 30 accepted, then 429, and that client could still read. |
| V10 | Nonce-based CSP on every page. `X-Frame-Options`, `nosniff`, `Referrer-Policy` and `Permissions-Policy` everywhere. HSTS on HTTPS deployments. `X-Powered-By` off. | `e2e/security.spec.ts`, including an injected script and an inline handler being blocked. Production build: every script carried a nonce and no violations were reported. |
| V11 | Lookups moved to `stayops_lookup`, a role that cannot log in and can read only the tables they need. | `rls-plain-owner.test.ts`, section 6. |
| V12 | Origin check on the dev route. | `security.test.ts`. |
| V13 | All error logging goes through `safeErrorLog` and `safeErrorMessage`. | `safe-error.test.ts` uses a real failing statement holding a guest email and phone. |

Problems found while fixing, also fixed:

- `openid-client` does not verify an ID token's signature by default when the token comes straight from the token endpoint. A test with a token signed by the wrong key passed sign-in until the check was enabled.
- The owner inherited the lookup role's read policy. Membership now uses `INHERIT FALSE`.
- `ensureRuntimeRole` could not run under a plain owner, because it named `SUPERUSER` and `BYPASSRLS` in `ALTER ROLE`.
- `connect()` refused superusers but not table owners. It now refuses both.

## 3. Vulnerabilities remaining

| Severity | Remaining | Why it is open |
|---|---|---|
| **Blocker** | No real identity provider. Only the labelled local test issuer has been used. | Needs the owner's choice and an account. |
| **Blocker** | No payment gateway. Online booking returns 503 in production. | Needs a provider contract and separate authorization. |
| **Blocker** | No channel provider. Its webhook route exists only with the simulator. | Same. |
| High | Hoarding is reduced, not solved. A visitor may hold 3 rooms, and unpaid holds may cover half a hotel. Someone with many addresses can still tie up that half, or every room of a small type, for 10 minutes at a time. | A bot check on the booking step needs a provider. |
| High | Old passwords were in the first commit. They no longer work here. | See `docs/SECRETS.md` for the cleanup before the first push. |
| Medium | Web apps need a trusted edge. Next.js keeps a client-sent `X-Forwarded-For`, so a client reaching a web app directly can escape its per-client limit. The per-tenant limit still applies. | Depends on hosting. |
| Medium | `style-src` allows inline styles. Code already running in a page may add scripts under `'strict-dynamic'`, so a compromised dependency is not contained. | Needs design work, and the second is how the framework loads. |
| Medium | Limits are starting values chosen without production traffic. | Needs real traffic. |
| Medium | A person disabled at the provider keeps an open session until it ends, up to 12 hours. Back-channel logout is not built. Disabling them in StayOps takes effect at once. | Depends on the provider. |
| Low | A person in two tenants gets the first membership, with no switcher. Linking an identity is a command-line step. | Needs onboarding screens. |
| Low | A stranded refund shows no booking reference on the cash desk. `SO-CHPU7Y`'s shows only its reason and amount. Guest names may contain markup, which renders safely in the app, but a future PDF or email must escape it. | Small follow-ups. |
| Low | The API runs from TypeScript through `tsx`, a development dependency. There is no container image or CI pipeline. | Needed before staging. |

## 4. Credential rotation evidence

No value appears here or was printed. Digests are of the Postgres password verifiers, and fingerprints are truncated SHA-256.

| Check | Before | After |
|---|---|---|
| `stayops_owner` verifier digest | `c8f62e9dc840` | `5191b4c8d621` |
| `stayops_app` verifier digest | `a4a6b51e3409` | `d7bedeb5db8b` |
| Login with the old owner password | Accepted | Refused, `28P01` |
| Login with the old app password | Accepted | Refused, `28P01` |
| Login with the new passwords | Not applicable | Accepted, with the data intact |
| Redis with no password | `PONG` | `NOAUTH Authentication required` |
| Session secret | 33 characters, equal to the template | 64 random hex characters |
| Simulator secret | 33 characters, equal to the template | 64 random hex characters |
| Tracked files holding a current secret | 4 | 0 |
| Git history holding a current secret | Yes, the first commit | No. Only old values were there, and they are dead |
| Browser bundles holding a secret, production build | Not applicable | 0 of 80 files. Also no demo account names |
| Secret in production API output | Not applicable | None found in the run's log |

**Existing sessions:** all invalid. The session format changed, and the signing key is gone. `auth_sessions` began empty on the demo database.

**Production credentials:** the code takes them from the environment and refuses template values, and `start:production` reads no file. No secret manager exists yet, because there is no hosting. `docs/SECRETS.md` names each setting, how to rotate it and the decision about git history.

**Not rotated:** credentials on any other copy of this repository or database volume, which I cannot see. The containers hold the new values in their configuration, visible to anyone who can run `docker inspect` on this machine.

## 5. Authentication implementation status

| Requirement | Status | Evidence and limit |
|---|---|---|
| Identity provider integration | **Built, not connected** | OIDC code flow with PKCE. Works with any standard provider. Tested only against the labelled local issuer. |
| Secure user authentication | Built | State, nonce, PKCE, issuer, audience, expiry and signature are each tested with a failing case. StayOps stores no passwords. |
| MFA support | **Enforced, not provided** | The provider performs MFA, and StayOps refuses owner, manager and accountant sessions without proof. No real provider's claims have been tested. |
| Role-based authorization | Unchanged and retested | Local grants stay authoritative. A linked person gets only their local role. |
| Tenant isolation | Retested, including a plain owner | Section 6. |
| Revocable sessions | Done | Sign-out, revoke one, sign out everywhere, 12 hour and 4 idle hour limits. |
| Secure cookies | Done | `HttpOnly` and `SameSite=Lax` always. `Secure` and `__Host-` in production. The production flags are checked in code and a unit test, because the local issuer cannot run a production sign-in over HTTPS. |
| Simulated identity out of production | Done | Route not registered. Refuses production, non-loopback addresses and an unset `IDENTITY_PROVIDER`. |
| Picker development-only | Done | The production page offers only "Continue to sign in", with no account names in its bundle. |
| Manager and staff workflows preserved | Done | The full browser suite passes in development mode. A linked manager with MFA reached Today and the reservation list through a production build. |

To connect a provider, set the `OIDC_*` values and `APP_BASE_URL`, register the callback `https://<app>/api/auth/oidc/callback`, link each person with `npm run auth:link`, then test its MFA claims. See ADR 0005.

## 6. Database security results

**Row security under a non-superuser owner, tested for the first time** on a throwaway database owned by a role with no `SUPERUSER`, `BYPASSRLS` or `CREATEDB`, using the real migrations and services. 15 of 15 pass:

- All migrations ran as that role.
- Every tenant table has forced row security, and all 7 definer functions belong to `stayops_lookup`.
- The owner itself sees 0 tenant rows without a tenant context, and the runtime role sees 0 rows of tenant or identity data.
- Tenants see only their own rows, and a write into another tenant is refused.
- The runtime role cannot switch to the lookup or owner role, and the owner is refused as a runtime role.
- The lookup role cannot write, or read the ledger.
- Sign-in lookups, sessions, host routing, a booking, a payment and a website booking all work.

**Limit:** this ran on local Postgres 17 with a plain role, not on a managed service. The demo seed was not run under this role. It writes tenant rows with no tenant context, so row security would refuse them. The test provisions its tenants with a context instead. Production has no seed, and a real onboarding path does not exist yet.

**`SO-CHPU7Y`, the queued refund and open exception.** The cause was understood and nothing on the demo database was changed:

- One quote produced two stays, `SO-CHPU7Y` and `SO-NLNGBL`, before the duplicate-submit fix. These records are test evidence and remain.
- A second simulated capture on `SO-CHPU7Y`'s order was stranded correctly: ₹3,136 with no folio, a pending refund, and an open `paid_unallocated` exception.

**Refund verified on a throwaway copy of the demo database, then dropped.** No real money moved.

| Check | Result |
|---|---|
| Visible on the cash desk | Yes, with no booking reference |
| Completing it | Debit 2100, credit 1020, ₹3,136 |
| Completing it again | No change |
| Exception | Closes with a note |
| Trial balance afterwards | 172,376,400 paise each side, difference 0 |
| Inventory reconciliation | 0 problems |

**Clearing account reconciled:** 1020 equals gateway 21,624,960 plus card terminal 9,722,680, which is 31,347,640 paise, and 31,034,040 after the refund. Both match the ledger to the paisa. It never clears down because no real settlement exists.

**Demo database, read-only:**

| Check | Result |
|---|---|
| Ledger difference, unbalanced entries | 0, 0 |
| Payments without a journal, or differing from it | 0, 0 |
| Charges without a journal | 0 |
| Over-allocated payments, duplicate provider payment IDs | 0, 0 |
| Double-sold room nights | 0 |
| Immutable triggers | 16 |
| Tenant tables without forced row security | 0 |

## 7. Full regression results

| Requested | Result | Where |
|---|---|---|
| All unit and integration tests | **663 passed, 0 failed, 0 skipped**, 42 files, three runs in a row after the last change | `npm test`, on disposable `stayops_test` |
| All browser tests | **117 passed, 0 failed**, desktop and phone, including axe | `npx playwright test`, on disposable `stayops_test`, in development mode |
| Authentication and authorization | 155 | `auth-oidc` 40, `api` 33, `config` 22, `security` 20, `sessions-holds` 16, `secrets` 14, `p1-routes` 10 |
| Cross-tenant isolation | 40 | `rls` 16, `rls-plain-owner` 15, `review-boundaries` 9 |
| Inventory races | 42 | `inventory` 29, `linked` 13 |
| Payment and channel replay | 59 | `distribution` 26, `verification` 19, `direct-booking` 14 |
| Refunds and money | 60 | `review-money` 25, `folio` 15, `adjustments` 13, `settlement` 7, plus the refund on a copy of the demo database |
| Database recovery | 3, plus the drill and backups | `restore` 2, `connection` 1. Section 9 |
| Secret and log guards | 12 | `no-secrets-in-tree` 6, `safe-error` 6 |
| TypeScript and lint | Clean | `npm run typecheck`, `npm run lint` |
| Production builds | Both compile. No secret and no demo account in 80 browser files | With `STAYOPS_HTTPS=true` |
| Production API boot | 9 of 9 unsafe configurations refused. Dev and simulator routes 404 | Real entry point, `NODE_ENV=production` |
| Live limits at real values | Pass | Production web builds with a development-mode API, because the simulator route is needed for holds |
| `npm audit --omit=dev` | 0 vulnerabilities | |

The areas overlap with the 663 total. They are not added to it. A guard test added while preparing the repository for its first push brought the total to 664 in the final run from a fresh clone.

**How the green results were reached.** These were not all green first time:

1. Browser run one: 114 of 115. My new test for injected scripts was wrong. Under `'strict-dynamic'`, code already running may add scripts, so I replaced the test with what real cross-site scripting looks like.
2. Browser run two: 114 of 117. One test filled a form before React had hydrated, which was my test's bug. Two existing or new tests timed out on the first visit to a route on a cold development build, while I was running other commands alongside. Alone on a cold build, those flows took 3.8 and 1.9 seconds with no policy violations, and the existing test passed. That isolation run is the evidence that it was timing, and it is not proof that such a timeout can never recur on a cold build.
3. Browser run three, with nothing else running: 117 of 117.
4. Unit runs: the seed test's setup hook then hit its 120 second limit three times in a row. There were no lock waits, and it passed alone. The same seed with unchanged code took 48 seconds earlier and 86 seconds by then, on a laptop with 10 GB free on C: and other applications running. I raised that one hook's limit to 300 seconds and changed no assertion. This is an allowance for slow machines, so a seed that became truly slower would no longer be caught here.

The browser and build runs came before two later edits, both to test files only: that hook limit, and an error handler on the plain-owner test's connection pools. No application code changed after them.

**What the automated suites do not cover:**

- OIDC in a real browser is not in the Playwright suite. It was run by hand through a production build with the local issuer, and through `auth-oidc.test.ts`.
- The browser suite runs in development mode, because it needs the account picker and the simulator.
- No test touches a real provider, gateway or channel.
- There was no load test, no browser other than Chromium, and no second device on the network.
- The loopback check was made from this machine.

## 8. Changed files and explanations

| Area | Files | Why |
|---|---|---|
| Secrets | `.env.example`, `.gitignore`, `docker-compose.yml`, `scripts/local-secrets.mjs`, `packages/services/src/secrets.ts`, `test-support/database-urls.ts`, `test-support/global-setup.ts`, `vitest.config.ts`, `package.json`, `README.md` | No credential in any tracked file. Generate, rotate, refuse. |
| Sessions and identity | `apps/api/src/auth.controller.ts`, `apps/api/src/oidc.ts`, `apps/api/src/config.ts`, `apps/api/src/access.ts`, `apps/api/src/main.ts`, `apps/api/package.json`, `packages/services/src/sessions.ts`, `packages/services/src/index.ts`, `scripts/link-identity.ts`. Removed: `apps/api/src/session.ts` | OIDC, MFA enforcement, server-side sessions, startup validation, linking. |
| Database | `packages/db/src/schema/access.ts`, `packages/db/src/schema/reservations.ts`, `packages/db/migrations/0005_auth_sessions.sql`, `0006_auth_security.sql`, `migrations/meta/*`, `packages/db/src/admin.ts`, `packages/db/src/index.ts` | Sessions table, hold key, lookup role, refusing owners at runtime, plain-owner support. |
| Abuse | `apps/api/src/rate-limit.ts`, `apps/api/src/public.controller.ts`, `apps/api/src/app.ts`, `packages/services/src/website/booking.ts`, `packages/services/src/inventory/holds.ts`, `apps/hotel-web/src/app/api/public/[...path]/route.ts`, `apps/hotel-web/src/lib/server.ts` | Limits, trusted proxies, forwarding, hold caps, route gating. |
| Headers | `apps/hotel-web/src/proxy.ts`, `apps/manager-web/src/proxy.ts`, both `next.config.ts`, `apps/manager-web/src/app/layout.tsx` | CSP with nonces and the other headers. |
| Sign-in page | `apps/manager-web/src/app/sign-in/page.tsx`, `dev-picker.tsx`, `apps/manager-web/src/components/shell.tsx` | Server decides, and the picker's data is not in a production bundle. Provider logout. |
| Logs and errors | `packages/db/src/safe-error.ts`, `apps/api/src/errors.ts`, `apps/worker/src/cycle.ts`, `apps/worker/src/main.ts` | No bound values in logs, no parser text in responses, Redis password in the worker, session pruning. |
| Tests | `apps/api/test/auth-oidc`, `security`, `config`, `public-validation`, `api`, `p1-routes`; `packages/db/test/rls-plain-owner`, `safe-error`; `packages/services/test/sessions-holds`, `secrets`, `no-secrets-in-tree`, `verification`; `packages/seed/test/seed.test.ts` (longer setup limit only); `e2e/security.spec.ts`, `e2e/verification.spec.ts`; `test-support/oidc-test-issuer.ts`, `test-support/fixtures.ts` | Regressions, including the labelled local issuer. |
| Docs | `CLAUDE.md`, `IMPLEMENTATION_STATUS.md`, `docs/HANDOFF.md`, `docs/VERIFICATION.md`, `docs/API.md`, `docs/simulators.md`, `docs/SECRETS.md`, `docs/SECURITY_HEADERS.md`, `docs/decisions/0003-identity-simulator.md`, `0005-identity-and-sessions.md`, `docs/verification/2026-11-02-end-to-end.md`, this report, `docs/evidence/restore-drill-2026-11-02.json` | Decisions, runbooks, evidence. |
| Dependencies | `apps/api/package.json`, root `package.json`, `package-lock.json` | `openid-client` 6.8.8, `ioredis` 6.0.0 in the API, and `jose` 6.2.12 for the test issuer. `npm audit --omit=dev` reports 0. |
| From the previous verification, also uncommitted | Everything in `docs/verification/2026-11-02-end-to-end.md` | The 12 fixes reported then. |

The migrations are additive. They were applied to the demo database after a backup, with no row count changing.

## 9. Backup and recovery verification

All three kept backups were restored into a throwaway database, upgraded with today's migrations and checked. All were kept.

| Backup | Restored | Migrations | Rows unchanged by migrating | Ledger difference | Lookups work as the runtime role |
|---|---|---|---|---|---|
| `baseline-stayops.dump`, sha256 `3d888b1b559b43b7` | 118 reservations | 5 to 7 | Yes | 0 | Yes |
| `after-tests-stayops.dump`, sha256 `abb53ee610f1817a` | 124 reservations | 5 to 7 | Yes | 0 | Yes |
| `pre-hardening-stayops.dump`, sha256 `9afc2a3a5e3c7132` | 124 reservations | 5 to 7 | Yes | 0 | Yes |

Restore drill from the live demo database passed in 3.1 seconds with 10 of 10 checks. Its evidence is in `docs/evidence/restore-drill-2026-11-02.json`, which holds no secret or connection address.

**Limits:** local Docker only. Copies of these backups, verified by SHA-256, now sit in a restricted folder outside the repository. It is on the same physical disk, so this is not a backup strategy. Production backups, off-site storage and a measured recovery target do not exist yet. Restoring onto a new server needs the `stayops_app` and `stayops_lookup` roles created first.

**Demo database:** 124 reservations, 61 payments, 1,177 journal lines, 1 refund, all as before. One room claim fewer than the first snapshot, from a test hold that expired normally. Business date unchanged. The six test bookings, the queued refund and the exception are preserved.

## 10. Remaining blockers before staging

**Decisions only you can make:**

1. Identity provider. Then test its MFA claims and link real staff.
2. Hosting platform and secret manager.
3. Git history: clean it before the first push, as set out in `docs/SECRETS.md`.
4. Payment gateway, under separate authorization. Staging can run with payments off or provider test accounts.

**Engineering once those are chosen:**

5. Container images or another build that does not depend on development tools, and a CI pipeline.
6. A trusted edge that sets `X-Forwarded-For`, plus `TRUSTED_PROXIES` for it.
7. Managed Postgres, repeating the plain-owner test there, plus managed Redis.
8. TLS, and a production sign-in run to verify `Secure` and `__Host-` on a real cookie.
9. A bot check on the booking step, then limits tuned against real traffic.
10. Backups with a measured recovery target, monitoring, alerting and error tracking.
11. An independent penetration test. Everything here was tested by the people who built it.

**Before real guests, as listed earlier:** accountant-approved tax rules, real OTA connections, outbound messages, onboarding screens, data retention and DPDP review.
