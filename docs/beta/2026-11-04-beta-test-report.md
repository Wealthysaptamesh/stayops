# StayOps beta test report, 4 November 2026

Commit tested: `c71c2c1` on `main`. Everything ran on synthetic data. Live testing used an isolated beta stack: a throwaway clone with its own Postgres, Redis and volume, removed afterwards. The demo database was not touched and still reconciles (124 reservations, ledger difference 0). No real payment, channel, message or deployment took place. Passing a simulator certifies no real integration.

## 1. Executive summary

StayOps works as built for its synthetic hotels. Across 1,312 tests executed in this audit, 1,297 passed. The existing automated suites also passed on this commit in GitHub Actions: 664 unit and integration tests and 117 browser tests. Authentication, role checks and tenant isolation held in every case tried. No server error occurred in 994 API checks, and no page broke on a phone, tablet or desktop.

**It is not ready for real beta users.**
- **Staff cannot sign in to a production build.** The account picker is withheld by design, and no identity provider is connected.
- **Nothing ready to deploy exists:** no hosting configuration, no container build, and the API and worker cannot start from a production-only install (STAYOPS-011).
- **External services are simulators:** payments, channels and notifications have no real provider yet.

It is ready for a supervised internal beta on synthetic data, such as a demo for hotel staff, once the three medium bugs below are fixed.

12 issues are verified: 0 critical, 1 high, 3 medium and 8 low. The high one affects deployment only. The medium ones concern money and what reception staff are told.

## 2. Architecture

| Part | Technology | Notes |
|---|---|---|
| Staff app (`apps/manager-web`) | Next.js 16, React, TanStack Query | 24 pages, server-rendered per request for the CSP nonce. Proxies `/api` to the API |
| Guest site (`apps/hotel-web`) | Next.js 16 | Search, quote, book, pay, confirmation. One site per hotel, chosen by host name |
| API (`apps/api`) | NestJS on Express, run through `tsx` | 128 routes: 14 public, 5 needing only a session, 109 behind one of 55 permissions |
| Worker (`apps/worker`) | BullMQ | Channel publication (simulator only), hold expiry, session pruning |
| Domain and services (`packages/*`) | TypeScript, Drizzle | Exported as TypeScript, no build step |
| Data | PostgreSQL 17, forced row security, Redis 7.4 | Append-only ledger, SECURITY DEFINER lookups under a role that cannot log in |
| Identity | Simulated account picker locally. OIDC with MFA built, tested against a local test issuer only | No real provider connected |
| Payments and channels | Labelled simulators | No real gateway or OTA |
| CI | GitHub Actions, 5 jobs | Types, lint, audit, unit and integration, builds, browser, gitleaks |

**Roles:** owner, manager, reception, revenue, housekeeper, accountant, staff and support. Six roles plus a second-tenant manager have demo accounts. Staff and support have none, so they were tested at the API with beta-only identities.

**Not built, per `IMPLEMENTATION_STATUS.md`, and confirmed absent in the code:**
- Onboarding screens and room-list import.
- Split folios and partial cancellation.
- Real gateway, OTA and identity provider.
- Outbound guest messages.
- Accountant export.
- Billing and entitlements.
- Password sign-in, registration and password recovery. These are by design: a provider handles identity, and staff are linked with `npm run auth:link`.

No TODO or FIXME markers exist in the source.

## 3. Features tested and passed

| Area | What was executed | Result |
|---|---|---|
| Existing suites (CI run 41784246014) | `npm test`, Playwright desktop and phone with axe, both production builds, TypeScript, ESLint, `npm audit`, gitleaks | 664 and 117 passed. All jobs green |
| Authentication | Every one of the 114 non-public routes with no session. Random, empty and misnamed cookies | 117 of 117 refused with 401 |
| Sessions | Cookie flags, 12-hour limit, foreign-origin sign-in, unknown account, malformed body, sign-out replay, sign out everywhere, revoking another user's session | 11 of 11 |
| Role-based access | All 8 roles × every property route. Reads and id-scoped writes sent, using random ids so nothing real changes. Writes without an id sent only where they must be refused | 797 of 797 matched the permission matrix |
| Tenant isolation | Second-tenant manager against first-tenant data, cross-tenant ids through a user's own property, another hotel's site asking for a booking | 12 of 12 refused or not found, no data returned |
| Input validation | Impossible dates, inverted and overlong stays, guest counts, SQL text in parameters, malformed, text and 2 MB bodies, bad guest details, staff reservation bodies | All refused with a reason. One gap: STAYOPS-001 |
| Guest booking | Quote, repeat submit (same attempt), simulated payment, a second capture of the same order (kept off the folio and queued for refund, as designed), status | Pass |
| Security headers | API and both apps: CSP with nonce, no inline script, framing denied, nosniff, no framework banner. No CORS for a foreign origin | 12 of 12 |
| Rate limits | 429 at exactly request 301 for guest reads, attempt 21 for sign-in, and the 4th unpaid hold. Another guest unaffected | 4 of 4 |
| Staff journey, reception | Sign-in picker, role navigation, restricted pages by URL, new booking (required fields, date order, live price), creation, check-in, payment | 12 of 14. See STAYOPS-001 and STAYOPS-002 |
| Pages by role and device | 7 roles × 24 pages on desktop, and the manager on phone (375) and tablet (768) | 213 of 216. See STAYOPS-004 |
| Guest journey on a phone (Pixel 7) | Home, search, blank and bad input, payment, refresh, confirmation, back button, desk sees the booking, second hotel's site, unknown host | 17 of 18. See STAYOPS-007 |
| Housekeeper on a phone | Task list, "Start cleaning" | Pass |
| Stored markup | Guest name with `<img onerror>` and `<script>` shown on staff pages | Rendered as text, nothing injected |
| Production mode | API refuses missing trusted proxies and simulated identity on a public address. Both web builds. Simulator route 404. Picker withheld. Headers. Outage behaviour | 12 of 12 |

## 4. Features that failed testing

STAYOPS-001 to STAYOPS-010, in section 6. STAYOPS-011 and STAYOPS-012 came from inspection, not test runs.

## 5. Not tested, and why

| Area | Status | Reason |
|---|---|---|
| Real sign-in with a provider, MFA in practice | Blocked | No identity provider connected. Covered only against the local test issuer in `auth-oidc.test.ts` |
| Live payment gateway, refunds through a provider | Blocked | No gateway. Simulator only |
| Live OTA channels | Blocked | No channel contract |
| Email, SMS or push notifications | Blocked | Not built |
| Staging or production deployment, Vercel | Blocked | No environment, and deploying is not authorized |
| Registration and password recovery | Not applicable | Not part of the design |
| Load and stress testing, 100 rooms × 31 days | Not tested | Out of scope for a beta audit. Data here is 24 rooms |
| Firefox, Safari, real phones, screen readers | Not tested | Only Chromium is available here. A person should do the screen-reader review |
| Day close, bulk pricing commit and CSV export in the browser | Not tested by hand | Covered by the browser suite. CSV download needs a file download |
| Same-tenant sister property, live | Not tested live | The seed has one property per tenant. Covered by unit tests |
| Staff and support roles in the browser | Not tested | No demo account. Tested at the API |

## 6. Bug reports

**Bug ID:** STAYOPS-001
**Title:** Payments accept any amount, with no ceiling and no overpayment warning
**Severity:** Medium
**Affected module:** Folios and payments (API `POST /folios/:id/payments`, staff payment drawer)
**Description:** Any positive whole amount is accepted. Reception can record a ₹10 trillion UPI payment on a stay whose balance is ₹0, with no confirmation.
**Steps to reproduce:**
1. Sign in as reception and open a reservation.
2. Choose Collect payment.
3. Enter 10000000000000 and choose Record payment.

**Expected result:** The amount is refused above a sensible limit, or a confirmation is required when it exceeds what is owed.
**Actual result:** The payment is recorded and the folio shows a credit of ₹1,00,00,00,00,00,000.00. The API returned 201 for 1,000,000,000,000,000 paise. Values beyond the safe integer range are refused.
**Evidence:** API probe check "payment of ₹10 trillion" (201). Beta reservations SO-73V2PF (API) and SO-RYQQFY (screen). The ledger stayed balanced.
**Suggested resolution:** Add a maximum to `positiveMinor` for payments and refunds, configurable per property, in `packages/contracts`. Show a confirmation in the drawer when the amount exceeds the amount still to pay.

**Bug ID:** STAYOPS-002
**Title:** The payment drawer says "Balance due ₹0.00" for a guest who owes for scheduled nights
**Severity:** Medium
**Affected module:** Staff app, reservation payment drawer
**Description:** At check-in, nights are scheduled but not yet posted. The drawer shows only the posted balance, so a guest owing ₹6,272 reads as owing nothing.
**Steps to reproduce:**
1. Create a 2-night walk-in booking.
2. Check the guest in.
3. Open Collect payment.

**Expected result:** The drawer shows the ₹6,272 still to pay, or labels the figure as the posted balance.
**Actual result:** "Balance due ₹0.00".
**Evidence:** Reservation SO-RYQQFY on the beta stack. The page also listed two nights as "Scheduled ₹3,136.00".
**Suggested resolution:** Use the same "still to pay" figure as the header badge, which includes scheduled nights.

**Bug ID:** STAYOPS-003
**Title:** The exception text for a duplicate payment says the guest is not booked, when they are
**Severity:** Medium
**Affected module:** Operations, allocation exceptions
**Description:** A second capture of an already-paid order raises "Payment received with no room". The fixed help text says the guest "paid after their hold expired… and they have not been told they are booked". The same card's "Why" line says a second payment arrived for an order that was already paid, and the guest's booking is confirmed.
**Steps to reproduce:**
1. Pay one guest order twice through the simulator.
2. Open Operations, then Allocation exceptions.

**Expected result:** Text that matches the case: the guest is booked, and the second payment is being refunded.
**Actual result:** The text contradicts the facts. Staff could tell a confirmed guest that they are not booked.
**Evidence:** Exceptions page on the beta stack. Booking SO-2TGZCU was confirmed, and the second ₹6,272 payment was off the folio with a pending refund.
**Suggested resolution:** Choose the help text by reason (late capture or second capture), and link the existing reservation.

**Bug ID:** STAYOPS-004
**Title:** The settlements page loads forever for roles without access
**Severity:** Low
**Affected module:** Staff app, `/finance/settlements`
**Description:** For housekeeper, revenue and reception, the page shows its heading and "Loading" indefinitely, makes no request and gives no message.
**Steps to reproduce:** Sign in as reception and open `/finance/settlements`.
**Expected result:** "You do not have access to this page", as on other finance pages.
**Actual result:** A permanent loading state.
**Evidence:** Follow-up check showed the same for 3 roles. No data was exposed, and the API refuses all three roles.
**Suggested resolution:** Gate the page on `settlement.manage`, like the ledger and day close pages.

**Bug ID:** STAYOPS-005
**Title:** A permission refusal looks like a failed load, with a retry button
**Severity:** Low
**Affected module:** Staff app, restricted pages
**Description:** Restricted pages show "This could not be loaded / You do not have permission to do this / Try again". On `/revenue` the page frame and sections still render around the error.
**Steps to reproduce:** As reception, open `/revenue`, `/finance/ledger`, `/finance/day-close` or `/website`.
**Expected result:** A clear access message with no retry, and no sections the user cannot use.
**Actual result:** A retryable error inside the full page.
**Evidence:** Browser pane, reception. 55 refused page visits across roles in the sweep.
**Suggested resolution:** One "No access" state at page level when the role lacks the page's permission. Keep "Try again" for real failures.

**Bug ID:** STAYOPS-006
**Title:** The Today board links reception to work it cannot do
**Severity:** Low
**Affected module:** Staff app, Today, "Needs attention"
**Description:** Reception sees items such as an unconfirmed channel update, an unresolved booking with no room, and a cash shift variance to review. The channel link leads to a refused page, and resolving and reviewing need manager permissions.
**Steps to reproduce:** Sign in as reception, then open the channel item under Needs attention.
**Expected result:** Items filtered to what the role can act on, or shown as information without a dead link.
**Actual result:** `/settings/channels` answers "You do not have permission".
**Evidence:** Follow-up link check: reception had 69 visible links, 1 leading to a refused page.
**Suggested resolution:** Filter items by permission, or render them as read-only with "Ask a manager".

**Bug ID:** STAYOPS-007
**Title:** The guest confirmation shows no stay details
**Severity:** Low (known gap)
**Affected module:** Guest site, `/confirmation/[id]`
**Description:** After paying, the guest sees the reference and amount only: no dates, room type, guests or hotel contact. This is listed as a known gap.
**Steps to reproduce:** Book and pay on the guest site.
**Expected result:** A summary the guest can rely on and show at the desk.
**Actual result:** "Your stay is confirmed / SO-QWQVRQ / ₹6,272.00 paid".
**Evidence:** Phone journey step 12, screenshot `guest-phone-confirmed.png`.
**Suggested resolution:** Return the stay summary from `getBookingStatus` and render it.

**Bug ID:** STAYOPS-008
**Title:** Scrolling tables on phones cannot be reached by keyboard
**Severity:** Low (accessibility, axe "serious")
**Affected module:** Staff app on phones: `/operations/staff`, `/finance`, `/finance/cash-desk`, `/finance/ledger`, `/finance/settlements`
**Description:** On phone widths, horizontally scrolling regions are not focusable, so keyboard and switch users cannot scroll them.
**Steps to reproduce:** Run axe on those pages at 375 px.
**Expected result:** No serious violations.
**Actual result:** `scrollable-region-focusable` on 5 of 24 phone pages.
**Evidence:** Sweep axe results. The desktop runs and the other 19 phone pages are clean.
**Suggested resolution:** Give scroll containers `tabIndex={0}`, `role="region"` and an accessible name.

**Bug ID:** STAYOPS-009
**Title:** Not-found and error states are unbranded or misleading
**Severity:** Low
**Affected module:** Both web apps
**Description:**
- An unknown staff route shows Next's default "This page could not be found." with no way back.
- A missing reservation shows "That record was not found" with "Try again".
- Neither app has `not-found.tsx`, `error.tsx` or `global-error.tsx`, so a rendering crash would show Next's default error screen.

**Steps to reproduce:** Open `/does-not-exist`, or a reservation id that does not exist.
**Expected result:** A branded page with navigation, and no retry for something that does not exist.
**Actual result:** As described.
**Evidence:** Follow-up checks. File listing of both apps.
**Suggested resolution:** Add app-level `not-found.tsx` and `error.tsx`, and a not-found state for missing records.

**Bug ID:** STAYOPS-010
**Title:** Guest pages report success status for not-found and outage pages
**Severity:** Low
**Affected module:** Guest site
**Description:** An unknown hotel host, a missing booking and an API outage all return HTTP 200 with a friendly message. Monitoring, caches and search engines read these as healthy pages. The guest API proxy itself returns 503 correctly.
**Steps to reproduce:** Request an unknown host, or the home page while the API is down.
**Expected result:** 404 for not found, and 503 with `Retry-After` for an outage.
**Actual result:** 200 in each case.
**Evidence:** Production build on the beta stack: "Temporarily unavailable" at HTTP 200.
**Suggested resolution:** Call `notFound()` for unknown hosts and bookings, and set the status for outage renders.

**Bug ID:** STAYOPS-011
**Title:** The API and worker cannot start from a production-only install
**Severity:** High (deployment)
**Affected module:** Packaging, `apps/api` and `apps/worker`
**Description:** `start:production` runs `tsx src/main.ts`, and the worker starts the same way. `tsx` is a root development dependency (`dev: true` in `package-lock.json`), so `npm ci --omit=dev` leaves neither able to start. NestJS decorators also rule out Node's own type stripping.
**Steps to reproduce:** Install with `npm ci --omit=dev`, then run `npm run start:production -w @stayops/api`.
**Expected result:** The API starts.
**Actual result:** `tsx` would be missing. Verified from the lockfile and scripts. Not executed, because it would have broken the live beta stack.
**Evidence:** `apps/api/package.json` scripts. `package-lock.json` marks `node_modules/tsx` with `dev: true`.
**Suggested resolution:** Add a build step for the API and worker and run the compiled output with `node`, or make `tsx` a runtime dependency of both. Add a CI job that installs with `--omit=dev` and starts the API.

**Bug ID:** STAYOPS-012
**Title:** The worker honours a fixed test clock in production
**Severity:** Low
**Affected module:** `apps/worker/src/main.ts`
**Description:** The API ignores `STAYOPS_FIXED_NOW` in production. The worker uses it whenever it is set, so a leftover variable would freeze hold expiry, group release and session pruning.
**Steps to reproduce:** Code inspection, line 9. Not executed.
**Expected result:** The same production guard as the API.
**Actual result:** No guard.
**Evidence:** `apps/worker/src/main.ts:9` compared with `apps/api/src/main.ts:13`.
**Suggested resolution:** Ignore the variable when `NODE_ENV=production`.

### Observed, not confirmed

- Once, after a navigation in the browser pane, the staff app stayed on "Opening your hotel…" although the session request returned 200. It did not recur on reload or in 216 later page visits.
- The Today page requested its data twice per load in development. This may be React's development double render. Check it in a production build.
- Start-up refusals print raw stack traces. They are correct, but hard for an operator to read.

## 7. Security assessment

Strong for this stage, with evidence:
- **Authentication and access:** every non-public route requires a session. Sessions are server-side, revocable and HttpOnly with SameSite=Lax. Roles match the permission matrix on all 797 checks, and other tenants' data looks like it does not exist.
- **Input:** bad input is refused without internals, and stored markup renders as text.
- **Headers and CORS:** CSP uses a nonce, framing is denied, and there's no CORS for foreign origins.
- **Abuse limits:** limits trigger at the documented values, and simulators are absent from production builds.
- **Production refusals:** the API refuses unsafe production configuration.
- **Secrets:** gitleaks and the repository's own guard test pass in CI.

Gaps:
- **Identity:** no real identity provider, so MFA has never protected a real account.
- **Amounts:** STAYOPS-001.
- **Edge:** the web apps need a trusted edge to keep per-client limits honest (documented).
- **Repository:** GitHub secret scanning is not available on this repository.

## 8. Performance

Data: 24 rooms, 113 to 124 reservations. API reads, 15 sequential requests each after a warm-up:

| Read | p50 | p95 |
|---|---|---|
| Today board | 46 ms | 56 ms |
| Calendar, 31 days | 43 ms | 51 ms |
| Reservation list | 29 ms | 35 ms |
| Sales report, one month | 33 ms | 63 ms |
| Guest search | 57 ms | 66 ms |

**Production builds, time to first byte at p50:** guest home 29 ms, guest search 81 ms, staff sign-in 12 ms.

**Browser JavaScript:** 963 KB in total for the staff app and 596 KB for the guest site. The largest shared chunk is 224 KB.

**Development mode:** a page takes about 1 second to network idle at the median.

None of these figures say anything about 100 rooms or concurrent users, which were not load-tested.

## 9. UI and UX

The copy is plain and specific, and forms validate inline, show prices before saving, and explain refusals. Simulators are labelled wherever they appear. Navigation matches each role. The weak spots are the access and error states (STAYOPS-004, 005, 006, 009) and what reception is shown about money (STAYOPS-002, 003).

## 10. Mobile responsiveness

Across 24 staff pages at 375 px and 768 px, there is no sideways scrolling and no script error. The phone layout switches to a bottom bar. The housekeeper phone view and the full guest booking on a Pixel 7 work. The only phone issue is STAYOPS-008.

## 11. Deployment readiness

**Not ready.** Missing:
- an identity provider;
- a hosting choice and its configuration (no `vercel.json`, Dockerfile or equivalent exists);
- a runnable production package (STAYOPS-011);
- staging, a secret manager, managed Postgres and Redis, TLS and a trusted edge;
- a real payment gateway.

**Ready:** production refusals, security headers, simulators that are absent in production, CI and secret hygiene.

**Vercel:** the two Next.js apps could run there. The NestJS API and the BullMQ worker are long-running processes that need a container host. On serverless they would face cold starts, per-invocation database connections and a worker with nowhere to run. A container platform for the API, worker, Postgres and Redis is the better fit, with Vercel optional for the web apps.

## 12. Recommended fixes, by priority

| Priority | Fix | Issues |
|---|---|---|
| 1, before any external beta | Make the API and worker runnable from a production install, with a CI check | STAYOPS-011 |
| 1 | Cap payment and refund amounts, and confirm overpayments | STAYOPS-001 |
| 1 | Show the amount still to pay, including scheduled nights, in the payment drawer | STAYOPS-002 |
| 1 | Make exception text match its reason | STAYOPS-003 |
| 1, already known | Choose and connect an identity provider, then stand up staging | Section 11 |
| 2 | One clear no-access state; gate settlements; filter Today items by role | STAYOPS-004, 005, 006 |
| 2 | Focusable scroll regions on phones | STAYOPS-008 |
| 2 | Branded not-found and error pages, and correct status codes on the guest site | STAYOPS-009, 010 |
| 2 | Stay details on the guest confirmation | STAYOPS-007 |
| 3 | Worker clock guard; readable start-up refusals | STAYOPS-012 |

## Remediation status

On branch `fix/beta-p1`, not yet committed or reviewed. Every fix is covered by tests written to fail first: `apps/api/test/beta-fixes.test.ts`, `packages/services/test/beta-fixes.test.ts` and `e2e/beta.spec.ts`.

| Issue | Change |
|---|---|
| STAYOPS-011 | `tsx` is a runtime dependency of the API and worker, and the worker has `start:production`. A new CI job, Production install, reinstalls with `npm ci --omit=dev` and starts both in production mode |
| STAYOPS-001 | One payment, refund or cash drop is capped at ₹1,00,00,000 in the shared contract. The drawer asks for confirmation before keeping money beyond what is owed as credit |
| STAYOPS-002 | The drawer shows what is still to pay, including nights not charged yet, and suggests that amount. From checkout it uses the checkout figure |
| STAYOPS-003 | Kept payments record their cause and the booking they belong to, if any. The exceptions page and the Today board say "Extra payment to refund" for a booked guest. Cases recorded before this get a neutral text |

The ₹1 crore ceiling is a judgement for a 10 to 100 room hotel. Change `MAX_PAYMENT_MINOR` if a property needs more.

## Test results summary

| Metric | Result |
|---|---|
| Total test cases executed in this audit | 1,312 |
| Passed | 1,297 |
| Failed | 15 |
| Blocked (areas) | 5 |
| Not tested (areas) | 6 |
| Pass rate, executed tests only | 98.9% |
| Existing automated suites on this commit (CI) | 781 passed, 0 failed |
| Critical bugs | 0 |
| High-priority bugs | 1 |
| Medium-priority bugs | 3 |
| Low-priority bugs | 8 |

The 1,312 executed tests break down as follows:
- **API probe:** 994. Two of its first-run failures were my own wrong expectations, corrected after checking the designed behaviour: a malformed id is answered as not found on purpose, and a second capture is refunded on purpose.
- **Page visits:** 216.
- **Accessibility checks:** 48.
- **Guest phone journey:** 18 steps. One first-run failure was a console 422 caused by my own invalid input.
- **Follow-up checks:** 10.
- **Reception journey in the browser:** 14 steps.
- **Production-mode checks:** 12.

STAYOPS-011 and STAYOPS-012 come from inspection and are not counted as executed tests. STAYOPS-003, 005 and 010 were seen during checks that passed their main criterion: access was refused, markup stayed text, and the outage message showed. They are reported as bugs but not counted as failed tests.

Evidence and screenshots are in the throwaway clone at `E:\stayops-deps-try\.beta-logs`: `probe-results.json`, `sweep-results.json` and `shots/` (53 images).
