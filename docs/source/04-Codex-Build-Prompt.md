# Codex build prompt and execution sequence

Use this with the accompanying PRD and TRD in the same repository. The prompt requests implementation when you paste it into a new Codex build chat; this planning package itself does not create an app.

Copy the three reference documents into `docs/`: `01-Business-and-Research.md`, `02-Product-Requirements-PRD.md`, and `03-Technical-Requirements-TRD.md`. Paste the master prompt below. If you already have a repository, give Codex that repository rather than starting a competing project.

## Master prompt — copy from here

You are the product engineer and interface designer for **StayOps**, a working-name hospitality SaaS. Build a coherent, usable hotel-management product for independent Indian hotels with 10–100 rooms. The hotel manager is the primary operator. Receptionists, housekeepers, accountants and owners need focused role-appropriate views.

Read `docs/01-Business-and-Research.md`, `docs/02-Product-Requirements-PRD.md`, and `docs/03-Technical-Requirements-TRD.md` before implementation. Inspect the repository and its instructions first. Treat confirmed user scope as authoritative, the PRD as functional scope, and the TRD as the proposed technical contract. Record a material contradiction and resolve it before dependent implementation. Use the proposed defaults for routine decisions and track unresolved external prerequisites without blocking unrelated work.

**Product promise:** One calm workspace for bookings, rooms, revenue, and the daily close.

The complete roadmap includes: channel management; one-action OTA publication after setup; reservations and group bookings; revenue management; room and supplies inventory; payment desks; weekly/monthly reports; purchases and expenditure; operational accounts, taxes, receivables and payables; bulk pricing by dates, occupancy, guest count and group order; weekly/weekend/festival pricing intelligence; unified calendar; linked inventory equivalent to the reference’s Magic Cluster; daily financial audit and sales/traffic digest; housekeeping notifications; staff attendance; and a branded booking website for each hotel. Preserve all of these in a requirement checklist. Do not claim the full roadmap is complete when only the pilot is implemented.

### Build sequence and first deliverable

Begin by stating the implementation slices, then implement the PRD’s P0 scope as working vertical slices. Prioritize one complete operational loop: create a reservation → protect inventory → check in → post nightly charges → collect/allocate payment → check out → create housekeeping task → mark room ready → reconcile and close the business day. Add the calendar, rate preview, basic reports and staging hotel booking website around that shared domain.

Create `IMPLEMENTATION_STATUS.md` with every F01–F17 requirement, its release phase, status, evidence and dependencies. Use implemented, tested, simulated and blocked labels accurately. Keep this file current. Complete the authorized slice and verification; do not stop at a polished static dashboard or navigation shell. P0 operates on synthetic or historical shadow data; live use at an OTA-selling hotel requires the applicable P1 integration and cutover gates. Do not silently expand P0 into unreviewed payroll, restaurant POS, or a consumer OTA marketplace.

### Architecture

Use TypeScript, React/Next.js, Tailwind and accessible UI primitives; NestJS domain API; PostgreSQL with reviewed migrations and tenant row security; Drizzle where appropriate; BullMQ/managed Redis-compatible queue; private object storage; managed identity through an adapter. Use a modular monolith with independent workers, shared typed contracts and one transactional source of truth. Follow the TRD repository layout unless the existing repository has a sound established alternative. Pin compatible stable dependencies and document choices.

Create provider adapters for OTA connectivity, payments and notifications. Without production credentials, deliver explicit simulator/test adapters with realistic success, duplicate, timeout, failure and partial-success cases. Never invent successful external connections, bookings, settlements or messages. Show **Demo**, **Sandbox**, **Not connected** or **Live** accurately. Live activation requires provider authorization, mapping and validation; do not bypass them.

### Visual direction

Design a restrained, premium hospitality workspace that remains fast during a busy reception shift. Use warm ivory `#F6F7F3`, white surfaces, deep ink `#182B27`, muted text `#53665F`, forest-green primary actions `#174D40` and sparing brass `#C49A50`. Use Inter, tabular numbers, Indian currency formatting, consistent 4/8px spacing, 10–14px corners, subtle dividers and minimal shadows. Validate contrast rather than assuming the palette passes.

Use a compact left sidebar, property switcher, visible business date, search, connection health, and one clear primary action. Navigation: Today, Calendar, Reservations, Revenue, Operations, Finance, Reports, Website. Place Stock, Purchases, Staff and Housekeeping inside Operations; place Cash Desk, Balances, Settlements, Vendor Bills, Taxes and Day Close inside Finance. Hide unimplemented areas behind clearly labeled roadmap states instead of fake functional buttons.

Today must prioritize arrivals, departures, room readiness, unpaid balances and exceptions. Keep charts secondary. The unified calendar needs sticky room/date headers, source and status labels, smooth bounded scrolling, meaningful empty states and a reservation detail drawer. Avoid unexplained status colors. On mobile, use agenda views and large housekeeping actions rather than a compressed desktop spreadsheet.

Use progressive disclosure: simple booking fields first, advanced rates/taxes/group controls when needed. Every form needs loading, empty, validation, permission-denied, failed-save and success states. Keep failed form values. Present prices with explicit nightly totals, taxes, fees and stay total. Destructive or consequential actions need a concise impact summary; low-risk routine work should stay quick.

Animations should be subtle, roughly 120–180ms, and respect reduced motion. Support keyboard operation, visible focus and alternatives to dragging. Avoid decorative charts, oversized hero sections inside the app, glass effects and generic purple gradients. Use realistic synthetic hotel data; never fabricate customer logos, testimonials or measured performance claims.

### Non-negotiable domain behavior

1. Keep tenant and property access server-enforced, including reports, files, workers and public hotel domains. Identity login alone does not authorize access.
2. Reserve physical room-night inventory transactionally. Check-out dates are exclusive. Last-room races, room moves, group pickup, maintenance and cancellations must preserve the TRD invariants.
3. Linked products consume shared physical resources. A+B blocks overlapping products but leaves disjoint C+D sellable. Entire-only mode changes sale policy without cancelling existing bookings. Use flat resource sets in v1.
4. Represent external oversales as visible conflicts; do not discard confirmed provider reservations or claim that all channels update atomically.
5. Use an outbox and idempotent consumers for asynchronous work. Retried or out-of-order OTA/payment events must not duplicate or regress domain state. Expose queued, accepted, applied, failed and unknown delivery states honestly.
6. Preserve booking price/tax snapshots. Bulk changes require a saved preview, expected versions, idempotency and visible publication results. Rollback cannot erase later edits.
7. Weekday/weekend/festival rules are configurable per hotel. Differentiate occupancy percentage, guest-count supplements and negotiated group rates. Use floors, ceilings, protected rates and manager approval. Label rules as rules; do not market a multiplier formula as trained AI. Later model recommendations require documented inputs, evaluation and fallback.
8. Separate payment status, booking status and revenue recognition. Verify gateway events server-side. A paid booking whose inventory hold expired must recover safely or enter refund/allocation review.
9. Use balanced, immutable financial postings and reversible corrections. Deposits are liabilities until appropriately applied; collections are not room revenue. Keep tax policies effective-dated and configurable. Production tax settings require accountant validation.
10. Day close is resumable and idempotent. Checkout and day close share stable charge identities, so checkout posts remaining earned charges and audit cannot duplicate them. Fence/version reservation and charge-schedule changes during close as well as journal postings. Preserve the original close and distinguish service date, transaction timestamp and business date. Late marketing analytics must not rewrite financial records.
11. Checkout creates one housekeeping task with separate delivery/acknowledgment states. Attendance preserves raw punches and approved corrections, including overnight shifts.
12. Direct hotel websites share the inventory engine, verify domains, and isolate tenant data and payment configuration. Keep public caches separate from private responses.
13. Website sessions, OTA bookings, and offline inquiries are distinct measures. Do not invent OTA traffic or attribute every offline booking to a website session.

### Demonstration data

Seed one synthetic 24-room Indian hotel with several room types, INR, Asia/Kolkata, walk-in/website/OTA reservations, an outstanding corporate balance, one dirty room due for arrival, one maintenance block, an unsettled OTA receivable, and a rate-publication failure. Add a small fixed-room linked-inventory fixture within the hotel. Seed relative dates through an injectable clock; label holiday/event examples as test fixtures. Add a second tenant to exercise isolation. Financial and operational numbers must reconcile from the underlying records.

### Verification and delivery

Implement tests that prove the high-risk behaviors in the TRD: last-room and linked-room races; duplicate/out-of-order events; expired-hold payment; stale bulk previews; cancellation with maintenance; group-block transfer; repeat day close; balanced ledger; cross-tenant access; overnight attendance; housekeeping replay; and no-consent website booking. Run relevant tests for implemented modules, type checks and critical browser flows. Inspect the actual rendered UI at desktop and mobile widths and fix visible usability defects.

Deliver migrations, reproducible seed data, environment-variable template with no secrets, local setup instructions, provider simulation instructions, test results, design tokens, architecture decisions and the requirement status file. Distinguish local verification, sandbox verification, pending provider approvals and production readiness. Describe what is usable now and the next dependency-driven slice. Do not deploy publicly, send real messages, charge guests or publish rates to live channels unless separately authorized.

## End of master prompt

## Follow-up prompts for later milestones

Use each only after reviewing the preceding milestone’s working software and status file.

**P1 distribution and booking commerce**

> Continue from the implemented P0. Read the PRD/TRD and current status. Implement the approved connectivity adapter, mapping wizard, booking revision handling, rate/availability publication, reconciliation and visible exception handling. Complete the hotel website booking flow, merchant verification, hold-expiry recovery, custom domains and consent-aware attribution. Use sandbox until documented production authorization is available. Prove T01–T10, T13, T16 and T20 as applicable; record provider-specific acceptance evidence and remaining gates.

**P1 hotel operations and finance**

> Complete the remaining P1 requirements: linked inventory, groups/corporate billing, stock, purchases/receipts/bills, AR/AP and OTA settlements, accountant export, housekeeping escalation, staff attendance and combined daily/weekly/monthly reports. Preserve ledger and inventory invariants and the agreed manager-first design. Add tests for the implemented workflows, reconcile all report totals to source records, and update every requirement status. Do not claim statutory accounting or payroll capabilities beyond scope.

**P2 pricing intelligence**

> Assess whether available data and licensing meet the TRD pricing-readiness gates. If they do, implement a versioned model or approved provider integration, temporal validation, shadow recommendations, explainability, review controls, monitoring and fallback. Keep autopilot disabled until the property explicitly enables it after pilot review. If data is insufficient, retain honest rule recommendations and report the precise missing prerequisites; do not fabricate an AI success metric.

**Release verification**

> Audit the implemented product against every PRD requirement and TRD release gate. Exercise critical user journeys in a real browser, run the relevant automated checks, verify backup restoration and migration reconciliation, and inspect tenant isolation and money/inventory correctness. Fix confirmed defects within scope. Deliver an evidence-based release-readiness report that separates completed work from commercial, compliance or provider dependencies. Do not change the product scope merely to turn incomplete requirements green.
