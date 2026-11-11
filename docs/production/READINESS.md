# StayOps production readiness: 10 November 2026

**Verdict: not ready for commercial production.** The tested core holds up: reservations, inventory, the ledger,
tenant isolation and sign-in. The blockers are outside the code that CI checks: the hosting plan, online payment, the
background worker, secret rotation, staff onboarding and observability. A successful Vercel build was not taken as
evidence of anything in this report; every claim names the check behind it.

Scope: the Production deployment of 9 November (`main` at `c32c938`) and PR #4 (`936d778`, open at the time of
writing). Domains and DNS are in `DOMAINS.md`.

## 1. Backend audit

| Area | What was checked | Result |
|---|---|---|
| Test suites | CI run `42639830304` on `main` at `c32c938` | 716 unit and integration tests in 48 files, 122 browser tests, production builds, secret scan: all passed. With PR #4, 730 unit and integration tests pass locally |
| Sign-in | Live Production, and `auth-oidc.test.ts` | Auth0 OIDC with MFA required on every sign-in (`OIDC_MFA_ACR`). Sign-in state cookie is `HttpOnly; Secure; SameSite=Lax`. A signed-out visitor goes to `/sign-in`. Simulated identity is refused in production by configuration |
| API exposure | Anonymous requests to `stayops-api.vercel.app` | 302 to Vercel login. On 9 November it answered anonymously, because Standard Protection leaves production domains open; changed to protect every deployment (`"all"`). The web apps reach it server to server with the bypass secret, which appears in no response |
| Security headers | Live staff and guest responses | Per-request nonce CSP with `strict-dynamic`, HSTS with subdomains, `X-Frame-Options: DENY`, `nosniff`, referrer and permissions policies |
| Database | Read-only check of Neon `production`, 11 Nov | 8 of 8 migrations, 86 tables, row security forced on all 86, no data. Migration 0007 added `channel_connections.external_ref`; the live deployment still reads Neon `preview` |
| Reservations and inventory | Code and `inventory.test.ts` (T01 to T03, T09) | Every room-night claim goes through the allocator; departure is exclusive; last-room and buyout races are safe. An expired hold stops counting at once (availability filters it and the allocator reclaims it), so a missing worker cannot block rooms |
| Money | `folio.test.ts`, `review-money.test.ts`, ledger triggers | Integer minor units, append-only journals with reversals, balanced trial balance, tax only from configuration |
| Online payment | Live Production guest API | No provider exists; booking answers 503 `payments_unavailable` by design. The simulator is refused in production |
| Rate limiting | Configuration | Upstash Redis is configured. Whether Production fell back to memory could not be confirmed: Hobby keeps about an hour of logs and none were returned |

## 2. Blockers

| ID | Severity | Blocker | Owner | What clears it |
|---|---|---|---|---|
| B1 | Critical | Vercel Hobby forbids commercial use. The owner chose to stay on Hobby for now | Owner | Upgrade the `tradevisor` team to Pro before the first paying hotel |
| B2 | Critical | No live payment gateway: guests cannot book online | Owner, then engineering | A gateway contract (for example Razorpay, Cashfree or PayU), merchant onboarding per hotel, an adapter behind `PaymentGatewayAdapter`, and its signed webhooks |
| B3 | Medium | There is no always-on worker host. QStash now runs `runCycle` every 2 minutes, so background work can lag by that interval | Owner decision | Keep the free schedule for the demo; choose an always-on host if a shorter delay is required |
| B4 | Critical | The Auth0 client secret was rotated on 11 November and the shared Sensitive Vercel value was updated for Preview and Production; the Upstash Redis password exposed earlier still needs rotation. The in-app Upstash account has no Redis database, and its two temporary management keys were revoked | Owner / engineering | Sign into the resource-owning Upstash account, reset its Redis password, update the shared Sensitive `REDIS_URL`, redeploy both API environments, and verify sign-in and Redis connectivity |
| B5 | High | Staff cannot be added from the app. No invite screen or API exists; `scripts/link-identity.ts` is the only path | Engineering | A tested invite flow: owner or manager invites by email, the person signs in, a grant is created for one property and role |
| B6 | High | A free Google OAuth Web client now exists in the `stayops-identity` project, with an External consent screen and one test user. Its credentials were applied to Auth0 `google-oauth2`, but interactive sign-in and removal of the development-key warning are unverified | Owner / engineering | Complete Google/MFA sign-in as the test user, confirm Auth0 uses the new client, then complete the branding information needed to publish for other staff |
| B7 | High | No observability: about an hour of logs, no log drain, no error alerts, no uptime checks | Owner decision | Pro log drains or an error tracker, and an uptime monitor on `app`, `book` and `api` |
| B8 | High | Recovery not proven on Neon. The restore drill (T18) ran on local Docker only | Engineering | Run `npm run db:restore-drill` against a Neon branch and record the recovery time |
| B9 | High | No real hotel provisioned | Owner | Fill `hotel.production.json` with the accountant's GST rules, then run the provisioning command (section 4) |
| B10 | Medium | Anonymous holds are limited only by the general rate limit | Engineering | A stricter per-visitor hold cap, or a bot check, before public launch |
| B11 | Medium | Rate-limit values are unproven without traffic | Engineering | Load test at expected peak |
| B12 | Medium | Guests are not told of desk changes; no outbound messages exist | Engineering | Email or WhatsApp provider, with owner authorization |
| B13 | Medium | Partial cancellation and split folios are not built | Engineering | Product decision on scope |
| B14 | Medium | Domain auto-renew is off at GoDaddy; `stayops.co.in` expires 4 November 2027 | Owner | Turn auto-renew on, or renew before expiry |

## 3. Fixes made and their tests

| Fix | Where | Evidence |
|---|---|---|
| The Production API answered anonymously | Vercel project setting, 9 Nov | Anonymous request now 302; staff site still reaches the API |
| A signed-out visitor saw "Your session could not be loaded" | PR #3, `c32c938`, live | Two browser tests failed first, pass now; checked live on `stayops-manager.vercel.app/today` |
| Every hotel's guest site said "Demonstration site. Synthetic hotel" | PR #4 | Banner and confirmation note now show only when payments are simulated. Checked on the guest Preview, which runs without simulated payments: no banner. The local simulator still shows it (`mobile.spec.ts`) |
| The staff ledger called tax rates synthetic, the website page called the site staging | PR #4 | Copy now true in every environment |
| One URL scheme for many hotels | PR #4 | `book.stayops.co.in/<hotel>`. Tests: 4 address tests, 9 routing and middleware tests, 1 provisioning test, 3 browser tests (whole booking under a path; a booking unreadable from another hotel's path; a spoofed `x-site-address` ignored). All failed first where they test new behaviour. On the guest Preview: `/saffron` renders with links under `/saffron`, search returns 4 offers, a quote is created, the bare host names no hotel |

Local run for PR #4: 730 of 730 unit and integration tests; 31 of 32 security and phone browser tests. The one
failure is the housekeeper test reading local data left by earlier runs (room 205 already waiting for inspection);
CI reseeds before its run.

## 4. Hotel provisioning

- Tool: `packages/seed/src/provision-cli.ts`. It refuses synthetic data, placeholders, a file without a room tax rule,
  duplicate rooms, an existing tenant name or owner, and a non-https issuer.
- Tests: 10 in `packages/seed/test/provision.test.ts`, including two hotels on one shared host kept apart.
- Real infrastructure: run on 10 November against the Neon test branch `wiring-check` (non-superuser owner, forced
  row security; never Production). Two test hotels were provisioned at `book.stayops.co.in/check-alpha` and
  `/check-beta`; a repeat run was refused with nothing changed. As `stayops_app`: each path resolves to its own
  tenant; the bare host and an unknown path resolve to nobody; hotel A sees only its own property and 3 rooms, none
  of hotel B's rooms, and a read of B's property is refused `not_found`; with no tenant context the app sees 0 rows.
  The branch and this test data expire on 12 November.
- Production: nothing provisioned. Command, once the owner's file is filled:
  `npx tsx --env-file=.env.beta packages/seed/src/provision-cli.ts --file hotel.production.json`
- Correction: `provision.ts` says the owner "can then add their staff". That is not true until B5 is built.

## 5. Domains and DNS

See `DOMAINS.md`. Live on 10 November: `stayops.co.in` and `www` redirect to `app.stayops.co.in` (the staff app),
`book.stayops.co.in/<hotel>` serves guest sites, `api.stayops.co.in` stays behind Vercel Authentication, and
`platform.stayops.co.in` is reserved with no record. Sign-in runs on `app.stayops.co.in`; the old
`stayops-manager.vercel.app` redirects there. The domain registration's auto-renew is off (expires 4 November 2027):
owner's decision.

## 6. Production acceptance

Checked live on 10 November after PR #4 (`200c816`) and the DNS cutover, on the `stayops.co.in` addresses.

| Check | Result |
|---|---|
| `stayops.co.in`, `www` and the old `vercel.app` staff address redirect to `app.stayops.co.in` | Pass |
| Staff app loads, signed-out visitor sent to sign-in | Pass |
| Sign-in starts at Auth0 with the `app.stayops.co.in` callback, and Auth0 accepts it | Pass |
| Staff app reaches the API (`/api/auth/config` 200, session 401 when signed out) | Pass |
| API refuses an anonymous request, on `api.stayops.co.in` and on `vercel.app` | Pass |
| Security headers, cookie flags and TLS on all five names | Pass |
| Guest site with no hotel says so, at the bare host and at a hotel path; no demo banner in Production | Pass |
| A real person signs in and sees a hotel | Pass, on demo data: Production reads the synthetic `preview` database by the owner's choice (`DOMAINS.md`). Sign-in with MFA at `app.stayops.co.in`, today board, calendar, reservations and balances checked live |
| A guest books and pays online | Not possible: no payment provider (B2) |
| Background work runs | Pass for the demo: an Upstash QStash Free schedule calls `POST /api/internal/cycle` every 2 minutes. On 11 Nov the Production API deployment from `main` (`9767215`) was READY; unsigned POST returned 401; QStash deliveries returned 200; API runtime logs showed `POST /v1/internal/cycle` at 18:38 and 18:40 UTC, with no `Scheduled pass:` errors. One accidentally duplicated schedule was paused, leaving one active. Response count fields were not exposed by QStash's log view |

On Preview (synthetic data), the full staff lifecycle was checked live on 9 November: Auth0 sign-in with MFA,
reservation create, change and cancel, history kept after reload.

## 7. Multi-hotel readiness

| Requirement | State |
|---|---|
| One deployment and one database for all hotels | Yes |
| Tenant isolation | Forced row security on all 86 tables, also under a non-superuser owner (`rls-plain-owner.test.ts`); composite tenant foreign keys; verified on Neon above |
| A sister hotel in the same tenant | Looks like not found, by rule and test (`api.test.ts`, `p1-routes.test.ts`) |
| Guest sites for many hotels | `book.stayops.co.in/<hotel>`, or a hotel's own domain (PR #4) |
| Per-hotel limits | Rate limits count per tenant as well as per client |
| Provisioning a hotel | Tested tool, operator-run |
| Staff onboarding | Missing (B5) |
| Platform administration (`platform.stayops.co.in`) | Not built: no operator console, billing, entitlements, data export or offboarding |
| Background work for many hotels | Built per tenant and property in `runCycle`; called every 2 minutes by QStash Free in Production. An always-on worker host is still absent (B3) |

## 8. Channel integration readiness

| Requirement | Exists | Gap |
|---|---|---|
| Independent connectors | `ChannelAdapter` per provider with capability flags; the worker picks the adapter by connection. Only the labelled simulator exists | A real adapter per provider, after a provider contract and certification |
| Credential isolation | Nothing stores provider credentials | A `channel_credentials` table encrypted with a key from the secret manager, write-only through the API, decrypted only in the worker, per connection |
| Webhook authentication | HMAC over the raw body, bound to the connection in the signature, checked before parsing. One simulator secret; the route exists only where simulators are allowed, so Production has none | A secret per connection, a timestamp with a replay window, and a public ingress: the API sits behind Vercel Authentication, so providers cannot reach it. Proposed: a small public ingress that accepts only `/v1/webhooks/*`, verifies the signature, and forwards with the bypass secret |
| Retries | Exponential backoff with jitter and a cap; an unknown outcome is never retried blindly; a newer intent supersedes an older one; values are read at send time | Provider-specific limits and 429 handling |
| Synchronization logs | `channel_publications`, `inbound_events` with status and error, connection health (`last_success_at`, `last_error`) | Per-attempt request and response metadata, and a periodic full reconciliation against the provider |
| Duplicate reservation prevention | Unique `(tenant, connection, external_ref)`; an advisory lock per external booking; the newer source revision wins regardless of order; duplicate deliveries deduped by event key; failed intake becomes an exception for a person, never lost (T04, T05, T21, T24) | The same OTA booking arriving through two connections (direct and through a channel manager). Rule needed: one source per OTA per property, enforced at connection setup |
| Running it | Built into the worker cycle | Needs B3 |
