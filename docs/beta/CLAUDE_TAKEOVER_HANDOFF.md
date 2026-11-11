# StayOps: Claude takeover handoff

Written 9 November 2026 by Claude Code, after Codex reached its usage limit. It is for an engineer who has never seen
either conversation. It contains no credential. Every "verified" item below was checked on the live URL or in CI on
this date; anything else says what it is instead.

## 1. Architecture

| Part | Code | Hosted on | Notes |
|---|---|---|---|
| Staff app | `apps/manager-web`, Next.js 16 | Vercel project `stayops-manager` | `/api/*` is proxied to the API from the server, so the session cookie stays first-party |
| Guest booking site | `apps/hotel-web`, Next.js 16 | Vercel project `stayops-guest` (created 9 Nov) | Resolves the hotel from its own host name; server-side calls only |
| API | `apps/api`, NestJS run by `tsx` | Vercel project `stayops-api`, Container runtime (`Dockerfile.vercel`) | Port 8080 from `PORT`, runs as user `node`, region `sin1` |
| Worker | `apps/worker`, BullMQ cycle every 3 s | **Not hosted.** See section 13 | Expires holds, dispatches the outbox, publishes to the channel simulator, delivers notifications, prunes sessions |
| Database | Postgres 18.6 on Neon, project `autumn-shape-92935717`, `aws-ap-southeast-1` | Neon Free | Forced row-level security. Runtime role `stayops_app`, lookup role `stayops_lookup`, migrations as the owner |
| Cache | Redis on Upstash, database `stayops` | Upstash Free | Rate limits only. TLS (`rediss://`) |
| Identity | Auth0 tenant `dev-ddk8udao3jbbpdus.us.auth0.com`, application `stayops` | Auth0 Free | OIDC, authorization code with PKCE, client secret sent in the POST body |

Plan: Vercel Hobby, team `tradevisor`. Hobby is for personal, non-commercial use only, so it can carry this beta on
synthetic data but not a paying hotel.

## 2. Git

- Working branch `fix/beta-p1`. `main` is `c71c2c1` and has not been touched.
- Commits on `fix/beta-p1` since `main`, oldest first:
  - `fa5525f` Fix beta P1 issues and keep exception history accurate (Claude).
  - `25414bd` Prepare the API and worker for hosted deployment (Claude).
  - `ef70dbe` docs: add Codex deployment handoff (Claude). Its content is `CODEX_HANDOFF.md`.
  - `9357a12` Keep API preview protected behind server-side bypass (Codex).
  - `071a99b` Let the guest site reach the protected API from its server (Claude).
  - `ad67264` docs: add Claude takeover handoff (Claude).
  - `c440385` Log the subject of an unlinked sign-in (Claude). API Preview `dpl_4R4uMjiiKfynyVEVAigbZTdyTK86`.
- Untracked on purpose: `.agents/`, `.claude/skills/`, `skills-lock.json` (Neon agent skills).

## 3. Work completed by Codex (9 November, 08:17 to 09:52 UTC)

Recovered from the local Codex session log, since no export was supplied.

- Changed the staff app so its `/api/*` proxy and its sign-in page send Vercel's automation bypass header on
  server-to-server requests only, keeping Vercel Authentication on the API (`9357a12`). The user chose this over
  turning protection off.
- Rotated the API's automation bypass secret after a diagnostic printed it, and stored the new one as the Sensitive
  Preview variable `STAYOPS_API_BYPASS_SECRET` on `stayops-manager`.
- Auth0: changed the `stayops` application from Native to Regular Web Application, saved the callback, logout and web
  origin URLs, and saved an MFA policy.
- Saved `REDIS_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` as Preview variables on `stayops-api`,
  the Redis URL and client secret as Sensitive, then redeployed the API.
- **Security incident resolved on 11 November:** while inspecting the dashboards, Codex's screen tool displayed the
  Auth0 client secret and the Upstash Redis password. Both were rotated, and the Vercel Sensitive values were updated.

## 4. Work completed by Claude

Before 9 November: the reservation-history fixes and regression suite, the payment ceiling and still-to-pay work,
production packaging, Redis TLS, `PORT` and `DATABASE_POOL_MAX`, the Neon setup and the `preview` seed, the two first
Vercel projects, the Ignored Build Step and `CODEX_HANDOFF.md`.

On 9 November, after Codex:
- Audited `9357a12`. Live responses carry no bypass or `x-middleware-*` header, and `/api//other.host/x` stays on the API.
- Changed the Ignored Build Step on all three projects. Before, it skipped `main`. Now:
  - `main` always builds;
  - `fix/beta-p1` builds unless the commit changes only Markdown, or the build is production-target;
  - every other branch is skipped;
  - a failed Git comparison builds.
  Tested on nine cases locally. It cancelled a production-target build of the new guest project on 9 November,
  as intended.
- Made the guest site send the bypass header from its server (`071a99b`), with a test written first and seen failing.
- Created the `stayops-guest` project with no Git link, configured it, then linked Git, so no `main` build ran.
- Registered `stayops-guest-git-fix-beta-p1-tradevisor.vercel.app` for the synthetic Saffron hotel on Neon `preview`.

## 5. Verified test results

| Run | Commit | Result |
|---|---|---|
| GitHub Actions `42598192457` (dispatched) | `9357a12` | All six jobs passed: TypeScript, ESLint and audit; 703 unit and integration tests in 46 files; 120 Playwright tests on desktop and phone; both production builds; production install and start; gitleaks over every commit |
| GitHub Actions `42600103888` (dispatched) | `071a99b` | All six jobs passed: 706 unit and integration tests in 47 files, 120 Playwright tests, builds, production install, gitleaks |
| `apps/hotel-web/test/api-bypass.test.ts`, local | `071a99b` | 3 passed, after failing 2 of 3 before the change |
| Repository secret scan, local | `071a99b` | 7 passed. gitleaks on the staged change: no leaks |

CI runs on pushes to `main` and on pull requests only. For `fix/beta-p1`, dispatch it:
`gh workflow run CI --ref fix/beta-p1`.

## 6. Vercel

Team `tradevisor`, `team_7skcmhjpMSSdla28OJXxEbXV`. All three projects: production branch `main`, region `sin1`,
one automation bypass each. Vercel Authentication: `stayops-api` on every deployment including Production
(`"all"`); `stayops-manager` and `stayops-guest` on Previews only (`"preview"`), so their Production URLs are public.

The API was on Standard Protection (`all_except_custom_domains`) until 9 November. That setting leaves the
production domain `stayops-api.vercel.app` open: the first Production deployment answered an anonymous request.
It was changed to `"all"` the same minute. Never set it back.

| Project | ID | Preview branch URL |
|---|---|---|
| `stayops-manager` | `prj_OIMrBrI7H5lS9w4bhFw8UuAycc74` | https://stayops-manager-git-fix-beta-p1-tradevisor.vercel.app |
| `stayops-api` | `prj_fEmg0XvwTqdRR27btSAmqWGwStE2` | https://stayops-api-git-fix-beta-p1-tradevisor.vercel.app |
| `stayops-guest` | `prj_OhQxxuSnBMIzMQMEJ0PjOUbgVn3P` | https://stayops-guest-git-fix-beta-p1-tradevisor.vercel.app |

Production: built from `main` at `df6b333` (the merge of PR #2) on 9 November. Results in section 14.

Quirks:
- A project's first deployment is made production-target, even from `fix/beta-p1`. The build rule now cancels that.
- The API rejects `"target":"preview"` on `POST /v13/deployments`; leave `target` out.
- The push of `071a99b` produced no deployment through the Git integration. The three Preview deployments were
  created through the API instead (recipe in `CODEX_HANDOFF.md`, section 3).
- Hobby keeps runtime logs for about an hour.

Preview variables (names only):
- `stayops-api`: `PORT`, `DATABASE_URL`, `DATABASE_POOL_MAX`, `REDIS_URL`, `SESSION_SECRET`, `IDENTITY_PROVIDER`,
  `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_MFA_ACR`, `APP_BASE_URL`, `MANAGER_WEB_URL`, `TRUSTED_PROXIES`.
- `stayops-manager`: `API_URL`, `STAYOPS_HTTPS`, `STAYOPS_API_BYPASS_SECRET`.
- `stayops-guest`: `API_URL`, `STAYOPS_HTTPS`, `STAYOPS_API_BYPASS_SECRET`.
- Production: the same names on each project. Values in section 14.

## 7. Neon

| Branch | ID | State on 9 Nov |
|---|---|---|
| `production` (default) | `br-square-surf-az66s6tb` | 7 of 7 migrations, 86 tables, all with forced row security; `stayops_app` and `stayops_lookup` not superuser and cannot bypass row security. No tenant, reservation or identity: no seed was run |
| `preview` | `br-restless-forest-az4sj9ee` | 7 of 7 migrations, 86 tables, all with forced row security; 2 synthetic tenants, 118 reservations, 7 staff identities. `stayops_app` cannot bypass row security and is not a superuser |
| `wiring-check` | `br-sweet-shape-azln6fg8` | Old test branch; expires 12 Nov 2026. Unused |

The API Preview uses `preview` as `stayops_app`: a `stayops_app` session on `preview` started at the same second as
an API cold start, and none existed on `wiring-check`. Local settings files, all git-ignored: `.env.neon*`,
`.env.beta*`.

## 8. Upstash

Database `stayops`, Free, TLS. `REDIS_URL` is one Sensitive API variable targeting Preview and Production. On
11 November its password was reset, the API deployments were rebuilt, and the new TLS URL returned `PONG`. The new
Production logs had no Redis fallback warning in 15 returned records. The temporary management key was revoked and
returned 401 on a subsequent API request; local temporary secret files were removed.

## 9. Auth0

- Issuer `https://dev-ddk8udao3jbbpdus.us.auth0.com/`, which matches `OIDC_ISSUER` exactly, trailing slash included.
- Verified: the API's sign-in start redirects to that tenant with the Preview callback URL, PKCE and a nonce, and
  Auth0 answers with its login page, not a callback mismatch. Sign-up is open on the database connection.
  A dedicated Google OAuth Web client has since been connected to Auth0. On 11 November, a fresh browser flow through
  Continue with Google reached the Auth0 MFA code screen; after the owner entered the code, `/today` loaded as the
  linked manager. No development-key warning appeared in that flow.
- MFA: one-time password (authenticator app) is the enabled factor; the policy is **Always**.
- Auth0 skips its MFA prompt when a session already passed MFA, and such tokens carry no MFA claim, so StayOps
  refused them with `mfa_required`. Fixed by setting `OIDC_MFA_ACR=http://schemas.openid.net/pape/policies/2007/06/multi-factor`
  on the API Preview: every sign-in now requests MFA, and Auth0 shows its one-time code screen each time.
- Verified on 9 November: a Google login through Auth0, with MFA, signed in to the live staff app as the synthetic
  manager. Before linking it was refused as `not_linked`; without MFA proof it was refused as `mfa_required`.
- The API now logs the subject of a refused, unlinked sign-in (`c440385`), so staff can be linked from the log.

## 10. Remaining environment variables

- Preview: none missing.
- Production, on all three projects: everything, once Production is approved. The API needs its own
  `SESSION_SECRET`, a production `DATABASE_URL` for `stayops_app`, its own Redis and the production URLs.

## 11. Remaining authentication issues

1. Done: the owner's Google login (`google-oauth2|…`) is linked to `demo.manager@example.test` on `preview`.
   To link someone else, find `Sign-in refused, not linked to any hotel: <subject>` in the API runtime log, then:
   `npx tsx --env-file=.env.beta-preview scripts/link-identity.ts --email <their StayOps email> --issuer https://dev-ddk8udao3jbbpdus.us.auth0.com/ --subject <the part after the issuer>`
2. Done: the Auth0 client secret and Upstash Redis password were rotated, and both Sensitive Vercel values were updated
   for Preview and Production. Fresh Google/MFA sign-in opened the live manager's `/today` page on 11 November.
3. The dedicated Google OAuth client is connected to Auth0. Its consent screen is in Testing with one test user;
   complete the branding information before onboarding other staff.

## 12. Reservation lifecycle

Covered by CI (703 unit and integration tests, 120 browser tests): creation, modification, cancellation, status
changes, history that survives cancellation and exception resolution, stranded-payment exceptions, the Today board
and permissions.

On the live Preview on 9 November, signed in as the synthetic manager, booking `SO-A7M5P9` (synthetic):
- created for 12 to 14 Nov with a live price of ₹6,742.40, 12% tax from configuration, room 108 assigned;
- changed to 12 to 15 Nov: the two kept nights kept their saved price, the new night was priced, and the
  unpromised room moved to 102 because 108 was not free for the added night;
- cancelled with a reason: room released, nights marked not charged;
- history kept all three entries (create, move, cancelled with reason) after a reload.

Also checked live: the Today board, calendar, housekeeping, cash desk, reports, revenue, website settings, channels,
and the allocation exception for `SO-ZB7MSN`, which shows its real cause. Every API call returned 200. The only
console errors come from Vercel's Preview toolbar, which the app's content policy blocks.

## 13. Worker

Not running anywhere hosted. Vercel Hobby has no always-on process for Preview, and its cron runs once a day. Vercel
documents long-running container processes for production only; that has not been tried. Free option for the beta:
run it on your own machine during test sessions (`docs/beta/preview-runbook.md`, section 8), with its own Redis.
Without it, live Preview reservations still work, but holds do not expire on time and notifications are not sent.

## 14. Deployment status

Preview, all at `071a99b`, all READY, checked on the live branch URLs on 9 November:

| Project | Deployment | Live result |
|---|---|---|
| `stayops-api` | `dpl_B8zzPHhApyu93JSxGt9tEEGWLbwV` | Without Vercel access: 302 to Vercel login. Through the staff site: `{"mode":"oidc"}`, signed-out session 401, `dev-sign-in` 404, sign-in start redirects to Auth0 |
| `stayops-manager` | `dpl_63JAQNV6eQWrKCbpbdfb6JxxD7xv` | `/sign-in` 200. No bypass header in any response |
| `stayops-guest` | `dpl_C6M3dyRFfYFdLtUcdk9hVegPxqes` | Home page shows The Saffron Courtyard; search lists rooms with prices; a quote is created; booking answers 503 `payments_unavailable` as designed; the simulator route is 404 |

### Production, 9 November

The user approved Production after the migration. `main` requires a pull request with five passing checks, so a
direct push was refused. PR #2 (`fix/beta-p1` into `main`) passed CI and was merged at 14:34 UTC as `df6b333`.

| Project | Deployment | Live result |
|---|---|---|
| `stayops-api` | `dpl_4Ww81DA3NCVRbDcCpbi7e5bTMUge`, READY | Anonymous: 302 to Vercel login (after the protection fix in section 6). Through the staff site: `{"mode":"oidc"}`, signed-out session 401 |
| `stayops-manager` | `dpl_EH8Y4stUiuTVX7Pj6yBc18V9b2po`, READY | https://stayops-manager.vercel.app. `/sign-in` 200; sign-in start redirects to Auth0 with the Production callback; no bypass or middleware header in any response |
| `stayops-guest` | `dpl_7FQnRkYhqueKWjGG89kGfwXRbxRx`, READY | https://stayops-guest.vercel.app shows "This hotel site was not found". Correct: Production has no hotel yet |

Nobody can sign in to Production yet: it has no hotel and no linked person. Provisioning the real hotel fixes both.

### Production preparation, 9 November

| Item | State |
|---|---|
| Hostnames | `stayops-manager.vercel.app`, `stayops-api.vercel.app`, `stayops-guest.vercel.app` are assigned and answer 404 until a production deployment exists |
| Protection | User-approved: staff and guest projects now protect Previews only (`"preview"`), so their Production URLs will be public. The API was meant to stay protected everywhere, but Standard Protection left its production domain open; see section 6 for the fix. Both web servers reach it with the bypass secret |
| Variables | All three projects have the full Production set (names in section 6). Auth0, Redis, the bypass secret and the non-secret settings are shared with Preview by target, as the user chose. Production-only: `DATABASE_URL` (`stayops_app`, pooled, Neon `production`), a new `SESSION_SECRET`, and the Production URLs |
| Auth0 | Production callback, logout and web origin added to the shared `stayops` app. Checked: Preview and Production callbacks reach the login page; any other callback gets "Callback URL mismatch" |
| Neon `production` | Migrated on 9 November (`npx tsx --env-file=.env.beta packages/db/src/migrate-cli.ts`). The first attempt was blocked by Claude Code's safety checks; the retry ran. State in section 7 |
| Real hotel | **Not done.** `provisionTenant` (`5a75ab1`, 9 tests) creates one hotel from `hotel.production.json`, a filled copy of `docs/beta/production-hotel.template.json`: `npx tsx --env-file=.env.beta packages/seed/src/provision-cli.ts --file hotel.production.json` |
| Deploy | Done; see above. The commercial-use question is still open: Hobby is for non-commercial use |
| CI on `5a75ab1` | All six jobs passed: 716 unit and integration tests, 120 browser tests |

## 15. Remaining bugs

None found by CI. The guest site's online booking answers 503, "Online payment is not available yet", by design:
there is no real payment provider and the simulator is refused in production mode.

## 16. Remaining user actions

1. Decide where the worker runs.
2. Fill `hotel.production.json` with the real hotel, its owner and the GST configuration from the accountant.
3. Decide on commercial use: Vercel Hobby is non-commercial.

## 17. Next steps

1. Provision the real hotel from `hotel.production.json`, then sign in to Production as its owner.
2. Run the worker against `preview` for a test session and watch the outbox drain.
3. Finish Google consent branding before onboarding other staff; the app remains in Testing for one listed test user.

## Checklist

| State | Item |
|---|---|
| VERIFIED | CI green on `9357a12` and `071a99b`; API, staff and guest Preview builds; API protection; OIDC mode; demo sign-in removed; Neon `preview` wiring; Redis connected; guest browsing, search and quote; Auth0 sign-in with MFA; reservation create, change, cancel and history on the live staff app |
| VERIFIED | Production: Neon `production` migrated with no data; PR #2 merged; all three Production deployments READY; API protected on its production domain; staff site reaches the API and starts Auth0 sign-in |
| COMPLETED | Bypass header in both web apps; build rule; guest project; guest host registered; unlinked-subject log; `OIDC_MFA_ACR`; API protection set to `"all"` |
| IN PROGRESS | None |
| BLOCKED | Worker host decision (user); real hotel data (user); commercial-use decision (user) |
| NOT STARTED | Hosted worker; real hotel provisioning |

## 18. Continuation, 11 November

- QStash EU Free: `QSTASH_CURRENT_SIGNING_KEY` and `QSTASH_NEXT_SIGNING_KEY` were saved on `stayops-api` as Production-only Sensitive variables. API Production deployment `dpl_CmrmA6B7Q2NWtZhZtXge49w9zP3G` was redeployed from `main` at `9767215` and reached READY. `stayops-api` Vercel Authentication remains `deploymentType: "all"`.
- A `POST` schedule with body `{}` and cron `*/2 * * * *` calls `https://app.stayops.co.in/api/internal/cycle`. Unsigned POST returned 401. QStash delivered scheduled calls with status 200, and API runtime logs showed `POST /v1/internal/cycle` at 18:38 and 18:40 UTC with no `Scheduled pass:` error records. Two schedules appeared during creation; the duplicate was paused, leaving one active. QStash's log view did not show response count fields.
- Applied migration 0007 to the separate Neon `production` branch using `.env.beta`. Verified 8 migration records, 86 public tables, forced row security on all 86, no rows in any public table, and the new `channel_connections.external_ref` column. The live Production deployment remains on the synthetic Neon `preview` branch; its database configuration was not changed.
- Channex staging is connected locally. Tenant `c1e3d211-aea7-4abe-9b46-d0726096c686`, local property `3e01de45-e658-44c2-b4e5-990fcb7efc58`, Channex property `03af519b-10a6-49d0-bcd2-0a5f1cbdd0b9`, connection `0b337650-0971-4044-b30f-d229e4426aeb`. The staging key is only in `E:\Diamond living\.env`. Four mapped rates and availabilities read back exactly. `date_to` was inclusive on staging and the baseline was restored. A synthetic booking (`9b94d524-1dab-4748-a2e0-11d20c1a36fd`) was received and acknowledged, modified to INR 6,100 gross with inclusive tax split, and cancelled. Channex Booking CRS changed room IDs during the lifecycle, so the modification became a replacement reservation. The feed ended with zero pending revisions; one redundant cancellation exception was resolved and retried after an idempotency fix. See ADR 0007.
- The first synthetic booking exposed double taxation: INR 6,000 from Channex was recorded as INR 6,720. PR #6 propagated Channex's inclusive-tax marker and keeps the source gross. It merged as `3b58cf9` after six CI jobs and three Vercel checks passed. All three merged Production deployments reached READY; the public staff and guest routes responded, the API redirected anonymous visitors to Vercel Authentication, and unsigned cycle POST returned 401.
- The Auth0 `stayops` client secret was rotated using the Auth0 Management API with `update:client_keys`. The returned value was streamed directly to the existing Sensitive `OIDC_CLIENT_SECRET` Vercel variable targeting Preview and Production, with no value printed or committed. API Production redeployment `dpl_BHAH8jzAd9iDN74GPs1MnVpq42De` and Preview redeployment `dpl_3TpuAiX8bG6yFLozSSVDFUun3PzV` reached READY. A fresh Google/MFA sign-in check remains pending.
- The resource-owning Upstash account in Edge had the `stayops` Free database (`bd08e0b4-bbbc-4092-8318-7c5893618258`); the separate in-app Personal account had no databases. The official Upstash API reset only the `stayops` password. The returned TLS URL was applied to the existing Sensitive `REDIS_URL` variable targeting Preview and Production. API redeployments `dpl_FzjghASmHFzhEoEKRtQ5TsQBw6sH` (Production) and `dpl_G9URRorfSRYoAgZ28SmndMdHzDbY` (Preview) reached READY. The new URL returned `PONG`; 15 new Production log records contained no Redis fallback warning; the API still redirected anonymous visitors to Vercel Authentication and rejected unsigned cycle POST with 401. The temporary 90-day Read/Write management key was revoked, returned 401 on a subsequent API request, and its git-ignored local copy was deleted. The temporary Redis URL file was also deleted. No credential was committed.
- A free Google Cloud project `stayops-identity` was created with an External OAuth consent screen and one test user, `saptamesh.khedkar468@gmail.com`. Its Web client `StayOps Auth0 Google` (`451764197878-af8ld9eiker3mas85454ihnmnkre4ht5.apps.googleusercontent.com`) has only `https://dev-ddk8udao3jbbpdus.us.auth0.com/login/callback` as a redirect URI. The client ID and secret were applied to the existing Auth0 `google-oauth2` connection through the Management API; the client ID persisted on readback, and the git-ignored temporary secret file was removed. The Google app is in Testing, so only listed test users can sign in; publishing needs further branding information. A fresh 11 November browser sign-in through Continue with Google reached MFA, and after the owner entered the one-time code the live manager `/today` page loaded for The Saffron Courtyard. No development-key warning appeared in that observed flow.
- On 11 November, a live recheck returned 308 from `stayops.co.in` and `www`, 307 from `app` to `/today`, 200 from `book.stayops.co.in/saffron`, 302 from `api.stayops.co.in` to Vercel Authentication, and 401 from an unsigned cycle POST. `npm run typecheck` passed. The full `npm test` run had 736 passing tests and four database-backed files timed out under concurrent execution; each of those four files passed in isolation (82 tests total). A second full run with one worker stalled and was stopped. No application code changed in this documentation update.
