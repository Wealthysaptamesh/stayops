# Verification

What was run, what it showed, and what it cannot show. Local Docker only, on synthetic data, 31 October to 2 November 2026. Nothing here is evidence from a real hotel, a live channel or a live gateway. The end-to-end check of the running apps is in `docs/verification/2026-11-02-end-to-end.md`, and the security hardening in `docs/security/2026-11-02-release-readiness.md`.

## Commands

```bash
npm run infra:up
npm run db:reset
npm run db:seed
npm run typecheck
npx eslint .
npm test
npx playwright test
npm run build -w @stayops/manager-web
npm run build -w @stayops/hotel-web
npm run db:restore-drill
```

Reseed before a full browser run. Those tests change data and close a day, so a second run on the same data fails for reasons that have nothing to do with the code.

## Last results

| Check | Result |
|---|---|
| Type check | Clean |
| ESLint | Clean |
| Unit and integration tests | 664 passed, 42 files, real PostgreSQL, from a fresh clone, 2 November |
| Browser tests, desktop and phone, including axe on every primary screen | 117 passed in one clean run on freshly seeded data, from a fresh clone, 2 November |
| Production builds | Manager app and hotel site both build, with no secret or demo account in their browser files, 2 November |
| Restore drill | Passed in 3.1 s on local data: 241 claims, 921 outbox events and all journal totals reconcile, 2 November. `docs/evidence/` |

## Independent review

A reviewer subagent read the core safety code and reported 15 findings, one critical, all from reading rather than running. Each one was first confirmed by a failing test wherever a test could show it, then fixed.

| # | Finding | Outcome |
|---|---|---|
| 1 | Captured payment lost if close moved past check-in, or on a second capture | Fixed. Always recorded, shown to staff, queued for refund. `review-boundaries.test.ts` |
| 2 | A product or plan ID from a sister hotel claimed its rooms | Fixed in the service, plus a composite foreign key so the database refuses it |
| 3 | One bad OTA event stopped all channel work for a hotel | Fixed. Handled per event and per worker step, and the bad event becomes a visible case. `review-channels.test.ts` |
| 4 | OTA amendments dropped room type and price | Fixed |
| 5 | Failed intake was invisible, and a cancellation after a remap failed | Fixed. New `intake_failed` case with a retry action |
| 6 | Guests in house or promised a room could be moved automatically | Fixed. `review-close.test.ts` |
| 7 | Close could finalize with revenue missing | Fixed. The mark is read under an exclusive fence, compared per pass, with a last check for unposted nights |
| 8 | Cash outflows did not reconcile to the ledger | Fixed. See ADR 0004. `review-money.test.ts` |
| 9 | A paused connection blocked other connections; expired holds never republished | Fixed |
| 10 | Open sign-in had no production gate; signed events could be replayed at another connection | Fixed. The API refuses to start, and the signature covers the connection |
| 11 | Refunds and allocations could leave wrong balances | Fixed |
| 12 | Close could charge a night checkout had cancelled | Fixed. Everything is read after the folio lock |
| 13 | Resolving an exception trusted stale state | Fixed |
| 14 | Other IDs not checked against the property | Fixed: guardrails, recommendations, booking status, assignees, order items, channel mappings |
| 15 | A bundle of smaller defects | Fixed, except stock issues posting no cost, which is listed below |

Found afterwards by running things rather than reading them:

- **A dropped database connection crashed the API and worker.** Found when a database reset killed the server mid-session. A failover would have done the same. Fixed, with a test.
- **The reservations page crashed once an opening balance existed**, because that record has no stay dates. Found by the full browser run, only because of test order. Fixed, with tests.

### Not fixed

- Stock issues post no cost, so profit does not show goods used. The report says so.
- Row security under a non-superuser database owner has not been tested. Local Postgres runs the owner as superuser. It may fail closed. Check this before any deployment.
- Public bookings can hold rooms at the general rate limit. A stricter limit is needed before a public launch.
- A correction keeps the original tax rate even across a tax slab. This needs an accountant.
- Channel webhooks share one simulator secret. A real provider needs its own per connection.
- Reservation claim transfers from a hold do not take the inventory lock that releases now do. This is a possible brief projection drift only; `reconcileInventory` would show it.

## Where test-first was not followed

Tests were written first almost everywhere, and red runs were watched. These are the exceptions, and why they should be read with more care:

- **Day close (original):** tests were written in the same step as the code, so they were never seen failing.
- **Linked rooms service, `linked.test.ts`:** the service was written before its tests had been run.
- **Three tests passed the first time they ran**, so their failure was not observed: failed-payment republish (the fix had landed in an earlier batch), reversal of an unpaid charge (timing), and stranded refunds (timing).

Mutation checks below were run to compensate, and they did find weak tests.

## Mutation checks

One safeguard at a time was broken, the owning tests were run, and the file was restored. A mutant that survives means a test gap. The scripts lived in the session scratchpad and are not part of the repo.

| List | Result |
|---|---|
| Review fixes, F07, T20 | 46 of 46 caught, after tightening 3 weak tests |
| Core safeguards | 31 of 35 on the first run against current code. Followed up below. |

The four from the core list:

- **Skip the watermark check:** only `day-close.test.ts` was run, and a newer guard masks it there. `review-close.test.ts` catches it.
- **Webhook signature not checked:** the pattern had moved, so the mutant never applied. Reapplied, it is caught.
- **Fixed assignments can be moved:** the allocator now checks twice. Removing either check alone survives because of the other. Removing both is caught.
- **Unique-violation message mapping:** survives. It sits behind row locks, and the database constraint itself is tested directly. Accepted.

The mutation lists cover the money, inventory and access safeguards, not every line. The 3 weak tests were tightened and rerun alone. The final code was not mutated again in full after the last fix, which touched only the reservation list.

## What this cannot prove

- A simulator passing says nothing about a live OTA or gateway. None has been connected.
- Tax rules are synthetic. An accountant has not reviewed any of the accounting.
- The restore drill ran on one laptop's Docker. It shows the procedure and the reconciliation work. It does not measure the recovery target on real infrastructure.
- Accessibility is automated axe checks plus keyboard tests. No screen-reader user has tried it.
- No hotel staff have used this. The PRD's task-time targets need moderated sessions.
- Load: the 100-room calendar and allocator envelope has not been benchmarked.
