# StayOps implementation status

Last updated 2 November 2026. Status terms: **verified** (implemented, automated evidence), **implemented** (built, thin evidence), **simulated** (works only against a labelled simulator), **partial** (part of the release scope is done and the rest is named), **planned** (not built), **blocked** (needs something external).

Nothing here is production-ready. No hotel has used this software. Everything runs on synthetic data, and no live integration exists. Planned scope and built scope are different things: read the "missing" column.

## Requirements

| ID | Requirement | Release | Status | Evidence and what is missing |
|---|---|---|---|---|
| F01 | Onboarding and configuration | P0 config, P1 import | partial | CSV import of bookings and opening balances with preview, per-row reasons, control total, replay safety and resume: `imports.test.ts`, `e2e/p1.spec.ts`, T20. Configuration works through services and the seed. **No onboarding screens, and no room-list import.** |
| F02 | Reservations and front desk | P0 core, P1 groups | partial | Create, hold, confirm, move, extend, cancel, no-show, check-in with override, checkout, duplicate-submit safety. Group blocks, pickup, rooming list, release and automatic expiry: `groups.test.ts`, T10, `e2e/p1.spec.ts`. **Partial cancellation and split folios not built.** |
| F03 | Unified calendar | P0 | verified | Sticky grid, virtualized rows, source and status labels, keyboard booking, phone agenda, holds and maintenance. T19 in `e2e`. Drag-to-move is not built; the Change stay form is the supported path. Not yet load-tested at 100 rooms × 31 days. |
| F04 | Channel manager | P0 sandbox | partial | Mapping gate, publication states, retries, supersede, intake, oversale, amendments, and failed-intake exceptions with retry: `distribution.test.ts`, `review-channels.test.ts`, T04, T05, T21, T24. Channex connector (ADR 0007): rates and availability out, booking revisions polled in and acknowledged after storing, per-night prices, setup through the API: `channex.test.ts`, `channel-intake.test.ts`, `channex-connect.test.ts`, `cycle.test.ts`. **Verified on Channex staging 11 November:** four room/rate mappings, publication readback, inclusive `date_to`, synthetic booking/modification/cancellation. Booking CRS changed room IDs, yielding a replacement StayOps reservation on modification. **Not certified, no Production worker host. Live publishing needs the owner's authorization.** |
| F05 | Bulk pricing | P0 dates and rates, P1 groups | partial | Preview, stale rejection, no compounding, floors, locks, undo: `pricing.test.ts`, T08, browser test. Group contract rates live on the block and never touch public rates. **Group-order quotes not built.** |
| F06 | Pricing intelligence | P0 rules, P1 explainable, P2 learned | partial | Honest rules with reasons, verified events only, approve before applying: T17. Labelled as rules in the UI. **No learned model, no autopilot, no weekly review calendar.** |
| F07 | Linked inventory | P1 | verified | Fixed combinations, buyouts, shared claims, race safety, pooled-mapping restriction, off by default, setup screen, room-by-room conflict explanation, Entire Property Only that cancels nobody and stops channels selling: `inventory.test.ts`, `linked.test.ts`, T02, T09, `e2e/p1.spec.ts`. No calendar overlay for linked products yet. |
| F08 | Inventory: rooms and supplies | P0 rooms, P1 supplies | verified | Rooms, maintenance, holds, condition separate from availability. Stock items, opening, issue, return, wastage, adjustment, reversal, reorder flags and history that explains the balance: `purchasing.test.ts`, `e2e/p1.spec.ts`. Issues do not post cost to the ledger: see Known gaps. |
| F09 | Payment desk and folios | P0, P1 live | partial | Cash shifts, variance review, payouts, deposits, allocation, refunds, charge identity, reversals, adjustments, rate corrections, credit notes with their own numbering, signed gateway events (simulator): `folio.test.ts`, `adjustments.test.ts`, `review-money.test.ts`, `direct-booking.test.ts`, T06, T22. **Split folios and company credit limits not built. No live gateway.** |
| F10 | Purchases and expenditure | P0 simple, P1 full | partial | Suppliers, orders with separation of duties, partial receipts, bills with and without orders, duplicate invoice flags, payment limits, aging, receipt and bill mismatch list: `purchasing.test.ts`, `e2e/p1.spec.ts`. **Approval thresholds, attachments upload, returns to supplier and cost centres not built.** |
| F11 | Accounts and taxes | P0 foundation, P1 settlement | partial | Balanced immutable ledger enforced by triggers and revoked grants, effective-dated tax rules, trial balance, invoices with snapshots, OTA and company settlements through a clearing account, vendor payables and aging: `rls.test.ts`, `folio.test.ts`, `settlement.test.ts`, T12. **Accountant export and tax summary reports not built. Tax rules are labelled synthetic and need an accountant.** |
| F12 | Daily audit and close | P0 | verified | Checks, waivers, resumable run, fence and watermark, a last check that no earned night is unposted, immutable snapshot, reconciliation, date guard: `day-close.test.ts`, `review-close.test.ts`, T11, T23, browser test. |
| F13 | Sales and traffic reports | P0 core, P1 scheduling | partial | Booked, recognized and collected kept separate, expenses from the ledger, commissions, definitions, CSV, funnel with consent coverage: `views.test.ts`, `review-money.test.ts`. **Comparisons, scheduled delivery and offline inquiry capture not built.** |
| F14 | Housekeeping | P0 in-app, P1 push | partial | Task from checkout, workflow, version safety, sent versus accepted, escalation: `checkout.test.ts`, `cycle.test.ts`, T14. Staff phone view verified. **Push, offline queue, zones and stayover scheduling not built.** |
| F15 | Staff attendance | P1 | partial | Shifts including overnight, raw immutable punches, corrections with approval, nobody decides their own, missing punches reported rather than guessed, CSV export labelled as not payroll, signed-in phone clock: `attendance.test.ts`, T15, `e2e/p1.spec.ts`. **Shared kiosk not built, so signed-in phones are the only supported path, and the invariant's limited kiosk access applies to nothing yet. Roster planning screen and leave labels not built.** |
| F16 | Hotel website and booking engine | P0 staging | partial | Host routing, search, quote, hold, simulated payment, late-capture recovery, second-capture recovery, consent, versions and rollback, second tenant: `direct-booking.test.ts`, `review-boundaries.test.ts`, `api.test.ts`, T07, T16. **Real gateway, custom-domain verification and TLS, media and SEO controls not built.** |
| F17 | SaaS platform | P0 isolation | partial | Forced row security, also under a non-superuser owner, composite foreign keys, role and property scoping, audit log, restore drill, OIDC sign-in with revocable sessions, Google as the provider and no sign-in screen (ADR 0010), MFA enforcement tested against a local test issuer only and switched off for Google, whose tokens cannot prove it: `rls.test.ts`, `rls-plain-owner.test.ts`, `auth-oidc.test.ts`, `security.test.ts`, `api.test.ts`, `p1-routes.test.ts`, `restore.test.ts`, T13, T18. **Billing, entitlement enforcement, support console, data export and offboarding not built.** |

## TRD verification scenarios

| Test | Scenario | Status | Where |
|---|---|---|---|
| T01 | Last-room race | verified | `inventory.test.ts` |
| T02 | Buyout versus component race | verified | `inventory.test.ts` |
| T03 | Fragmentation and safe reassignment | verified | `inventory.test.ts`, `review-close.test.ts` |
| T04 | Duplicate and out-of-order OTA revisions | simulated | `distribution.test.ts` |
| T05 | External oversale | simulated | `distribution.test.ts`, `review-channels.test.ts` |
| T06 | Duplicate and invalid payment events | simulated | `direct-booking.test.ts`, `review-boundaries.test.ts`, `api.test.ts` |
| T07 | Capture after hold expiry | simulated | `direct-booking.test.ts`, `review-boundaries.test.ts` |
| T08 | Stale preview, no compounding, safe rollback | verified | `pricing.test.ts` |
| T09 | Cancel with remaining maintenance | verified | `inventory.test.ts` |
| T10 | Group pickup and expiry | verified | `groups.test.ts`, `cycle.test.ts`, `e2e/p1.spec.ts` |
| T11 | Close retries, crash, concurrent payment | verified | `day-close.test.ts`, `review-close.test.ts` |
| T12 | Balanced ledger fixtures | verified | `folio.test.ts`, `purchasing.test.ts`, `settlement.test.ts`, `review-money.test.ts` |
| T13 | Cross-tenant access | partial | API, report, worker, host routing and P1 routes covered. File paths do not exist yet. |
| T14 | Checkout replay and task delivery | partial | Checkout replay and delivery status covered. Offline retry not built. |
| T15 | Overnight shift and corrected punch | verified | `attendance.test.ts`, `review-money.test.ts` |
| T16 | Booking without analytics consent | verified | `e2e/mobile.spec.ts`, `direct-booking.test.ts` |
| T17 | Rate floors, events, protected rates | verified | `pricing.test.ts`. Model fallback not applicable until a model exists. |
| T18 | Restore from backup | partial | `restore.test.ts`, `npm run db:restore-drill`, `docs/evidence/`. Reconciles claims, ledger and outbox on local Docker. **The recovery target has not been measured on production infrastructure, which does not exist.** |
| T19 | Keyboard calendar, phone housekeeping | verified | `e2e`. Screen-reader task review by a person is still outstanding. |
| T20 | Import replay and cutover | partial | `imports.test.ts`, `p1-routes.test.ts`, `e2e/p1.spec.ts`. Bookings, balances and channel references reconcile and replay safely. **Selling freeze and single-writer switchover are a runbook step, not enforced by the software.** |
| T21 | Amendment cannot allocate | simulated | `distribution.test.ts`, `review-channels.test.ts` |
| T22 | Checkout before audit, early departure, add-on identity, schedule correction | verified | `checkout.test.ts`, `folio.test.ts`, `adjustments.test.ts` |
| T23 | Input change during close | verified | `day-close.test.ts`, `review-close.test.ts` |
| T24 | Pooled fragmentation | simulated | `distribution.test.ts` |

## Known gaps a reader should not miss

These came out of the independent review, or the end-to-end verification of 2 November, or were decided during them. They are not hidden in the tables above. Full lists in `docs/VERIFICATION.md` and `docs/verification/2026-11-02-end-to-end.md`.

- **Google is the identity provider** (ADR 0010). StayOps cannot prove MFA with it, so production sets `OIDC_MFA_ROLES=none` and relies on each linked person turning on Google 2-Step Verification. This deviates from the TRD's MFA rule for owners, managers and accountants. MFA enforcement itself remains built and tested against a labelled local issuer (ADR 0005).
- **Rate limits and hold caps are unproven values.** They were chosen without production traffic. Someone with many addresses can still tie up half a hotel for 10 minutes at a time, and a bot check needs a provider. See `docs/SECURITY_HEADERS.md`.
- **The web apps need a trusted edge in front.** Without one, a client talking straight to a web app can claim other addresses and escape its per-client limit. The per-tenant limit still applies.
- **A guest is not told about desk changes.** The status page now shows a cancellation, but not new dates or rooms, and no outbound messages exist.
- **Stock issues post no cost.** Goods bought stay in the stock account, so operational profit does not show linen or consumables as used. The report says so.
- **Anonymous holds.** Each public booking on a new quote holds a room for the hold period, limited only by the general rate limit. Repeat submits of one quote no longer take more rooms. A stricter limit is needed before a public launch.
- **A correction keeps the original tax rate** even if the new amount crosses a tax slab. This needs an accountant's decision.
- **Webhook signatures use one simulator secret**, bound to the connection in the signature. A real provider needs its own secret per connection.

## Quality evidence

See `docs/VERIFICATION.md` for commands, results and what each test could not prove.

## Environments

| Environment | State |
|---|---|
| Local with Docker | Working. Used for all evidence above. |
| Staging | Does not exist. |
| Production | Does not exist. Separate authorization required. The API refuses to start in production with simulated identity, the payment simulator or template secrets. |
