# StayOps — Product Requirements Document

Version 1.0 · 30 October 2026 · Proposed specification for review

## 1. Purpose and scope

An India-first, multi-tenant hotel management SaaS for independent hotels with 10–100 rooms. The hotel manager operates it daily; owners buy it and review performance. The platform combines reservations, distribution, pricing, room and stock inventory, payments, purchasing, financial records, staff operations, and each hotel’s direct-booking website.

Confirmed requirements are preserved in the traceability table below. Workflow details, architecture, visual direction, phase boundaries, commercial model, and acceptance targets are proposed defaults. No live product or integration is being delivered with this document.

### Success criteria

- Managers can understand today’s operational exceptions within 60 seconds in a moderated usability test.
- A trained receptionist creates a simple walk-in reservation within 90 seconds, excluding guest identity entry and payment waiting time.
- Room turnaround status is visible to reception within five seconds of a successful online housekeeping update under the stated test load.
- Every committed booking, price publication, payment adjustment, and closed-day correction is attributable to a user or integration.
- Pilot adoption target: daily close on at least 90% of operating days; validate after onboarding rather than claiming it as achieved.

### Non-goals for the initial product

Consumer travel marketplace; flight/tour distribution; full restaurant POS; payroll calculation and statutory filing; biometric attendance; access-control hardware; universal country tax compliance; autonomous AI financial decisions. Stock, simple add-on charges, staff attendance, tax records, receivables/payables, and exports remain in scope.

## 2. Personas and access

| Role | Main jobs | Default boundary |
|---|---|---|
| Owner/admin | Property setup, subscription, consolidated performance, sensitive approvals | Assigned tenant and properties; MFA for privileged access |
| Hotel manager | Daily operations, reservations, rates, staffing, audit, purchasing | Assigned property; configurable refund/discount authority |
| Reception/cashier | Book, assign room, check in/out, collect and reconcile cash | No tenant billing or unrestricted financial deletion |
| Revenue manager | Rate plans, bulk edits, proposals and channel status | No guest identity documents unless separately granted |
| Housekeeper | My tasks, room condition, maintenance report | Minimum guest information; no balances or revenue |
| Accountant | Bills, taxes, journals, AR/AP, settlement and exports | No routine guest-room reassignment |
| Staff member | Own shift, clock in/out, attendance correction request | Own attendance only |
| SaaS support | Troubleshoot a tenant with permission | Time-limited, logged support access; no default impersonation |

Manager defaults should work without role customization. Permission enforcement must happen on the server, not only by hiding menus.

## 3. Navigation and visual direction

### Information architecture

Primary navigation: **Today · Calendar · Reservations · Revenue · Operations · Finance · Reports · Website**. Operations contains Housekeeping, Staff, Stock, and Purchases. Finance contains Cash Desk, Guest Balances, OTA Settlements, Vendor Bills, Taxes, and Day Close. Channels and configuration live under Settings with an always-visible connection-health entry in the top bar.

Global elements: property switcher, search, business date, connection health, notifications, user menu. The primary action is context-sensitive: New Booking, Collect Payment, Create Task, or Review Rates. Avoid displaying every action on every screen.

### Design language: quiet hospitality, precise operations

| Token | Proposed value / usage |
|---|---|
| App background | Warm ivory `#F6F7F3` |
| Surface | White `#FFFFFF`; subdued surface `#EEF2EE` |
| Main text | Deep green-black `#182B27` |
| Secondary text | `#53665F` |
| Primary action | Forest green `#174D40`, white label |
| Accent | Muted brass `#C49A50`, decorative or with dark text |
| Success / warning / error | `#23754E` / `#8A5700` / `#B43E3E`; pair with labels and icons |
| Borders | `#D9E2DC`; strengthen controls where contrast requires |
| Typography | Inter for interface; optional restrained editorial serif on public hotel websites only |
| Spacing | 4/8/12/16/24/32px rhythm |
| Corners / depth | 10–14px radii, subtle borders, minimal shadow |

Use tabular numerals for money and occupancy; Indian digit grouping and explicit currency. Core interface text normally 14–16px. Use generous readable spacing on action screens and a compact option on calendar/tables. No decorative glass panels, oversized dashboard heroes, excessive gradients, or animation that delays work.

Desktop: a ~224px sidebar, ~64px top bar, content grid, optional reservation details drawer. Tablet: collapsible navigation. Mobile: Today, Bookings, Rooms, More; switch the calendar to a readable agenda rather than squeezing a desktop grid. Housekeeping gets large touch actions. Motion is 120–180ms and respects reduced-motion preferences.

Target WCAG 2.2 AA, including keyboard paths, visible focus, adequate contrast, labeled fields, and alternatives to drag actions. Validate token combinations; the palette itself is not proof of compliance. [W3C standard](https://www.w3.org/TR/WCAG22/)

### First-screen hierarchy

Today shows four headline figures: occupied/available rooms, arrivals, departures, and collections due. Below them, show “Needs attention” ordered by operational urgency, arrivals/departures lists, and room-readiness status. Put revenue trends below operational tasks. All KPI cards lead to the records behind the number.

## 4. Functional requirements and acceptance

### F01 — Onboarding and hotel configuration

Create organization, property, timezone, currency, business-day cutover, room types, individual room numbers, rate plans, tax profile, cancellation policies, staff, and payment methods. Default INR and Asia/Kolkata but store these as property configuration. Import bookings, guests, balances and room lists through validated CSV templates. Preview duplicates, unmapped room types, totals, and blocking errors. Save resumable progress.

**Acceptance:** sample import reports every rejected row with a reason; replay does not duplicate accepted reservations; opening balances reconcile to the imported control total before go-live.

### F02 — Reservations and front desk

Sources: OTA, hotel website, walk-in, phone, WhatsApp inquiry entered by staff, corporate/agent, and other. Capture stay dates, room type/room, guest counts, rate plan, source, lead source, notes, payment responsibility, deposit, and policies. Support held, confirmed, checked-in, checked-out, cancelled, and no-show states; payment status is separate.

Support multi-room/group reservations, room moves, extensions, partial cancellations, extra-person charges, simple add-ons, split folios, company billing, and restricted overrides. Preserve reservation price snapshots when public rates change. Group bookings have block expiry, rooming list, deposit schedule, negotiated rate, and released/unpicked inventory.

**Acceptance:** booking, extension, and room move revalidate inventory on save; a failed move leaves the original intact; a duplicate submit creates one reservation; group-held inventory is counted exactly once. Check-in requires a ready room or a manager override with a reason.

### F03 — Unified calendar

Day/week/month ranges, grouped room-type/physical-room rows, source filters, occupancy and prices, maintenance blocks, tentative holds, and linked-listing overlays. Source and booking status are separately labeled. Click an empty range to book; select a booking to open its drawer. Drag-to-move is optional, with an equivalent form and confirmation showing rate impact.

**Acceptance:** concurrent edits return a clear conflict instead of overwriting; date boundaries follow property time; cancelled reservations release only eligible nights; stale connection status remains visible. Counts use physical rooms, never the number of virtual listings.

### F04 — Channel manager and one-action publishing

Connection wizard: authorize hotel → map room types and rate plans → validate inventory/rates/policies → import/reconcile existing bookings → activate. Show provider-specific capability limits. Publish availability, nightly rates, stop-sell, and supported stay restrictions. Ingest new, changed, and cancelled reservations.

Connection states: disconnected, authorizing, mapping required, validating, live, degraded, paused. Per-publication states: queued, accepted by provider, confirmed applied where available, failed, or unknown. Retain last successful sync and actionable error details.

**Acceptance:** no “live” state without completed mapping; duplicated or late provider messages cannot double-book local stock or revert a newer reservation; unsupported operations are clearly explained. One click applies only after setup. External fulfillment remains subject to provider authorization. [Booking.com requirements](https://developers.booking.com/connectivity/docs)

### F05 — Revenue manager and bulk pricing

Filter by property, room type, rate plan, dates, weekdays/weekends, channel, and projected occupancy. Offer fixed price, fixed-amount adjustment, or percentage adjustment with before/after preview. Allow extra-adult/child occupancy supplements separately from occupancy-percentage filters. Support contracted/corporate rates and group-order quotes separately from public prices.

Preview affected date/room/rate cells, excluded locked rates, price floors/ceilings, conflicts, and estimated publication workload. Apply a versioned batch; show per-channel progress and retry only failures. Undo is a new guarded batch, not deletion of history.

**Acceptance:** applying the same batch twice does not compound prices; new changes after preview require re-preview; negotiated reservations are unchanged; no valid price falls below its floor. Bulk group-order discount cannot silently lower unrelated public rates.

### F06 — Pricing intelligence / AI pricing

Start with explicit rules: configurable weekday/weekend patterns, seasons, locally relevant festivals/events, lead time, occupancy, and booking pace. Show a weekly review calendar, refresh recommendations daily, and allow event-triggered recalculation with limits. Festivals are dated, location-scoped, verified records; never assume a holiday repeats on the same Gregorian date.

Weekend premiums are a leisure-hotel default, not a universal rule. Business hotels may reverse the pattern. User-defined weekly-stay discounts are distinct from weekly review schedules. Existing reservations and contracted rates remain protected.

Mature capability: a statistical/ML forecast or licensed revenue provider produces nightly recommendations using sufficient historical and market data. Show reason, confidence, data age, current price, suggested price, guardrails, and predicted effect only when calibrated. A language model may explain validated inputs; it must not invent events, competitor rates, or revenue forecasts. Rule-based automation must be labeled accurately.

Modes: manual; recommend/approve; guarded autopilot after explicit property enablement. Low data confidence, stale inputs, unusual movements, or limit violations fall back to rules/review. Autopilot has maximum daily movement, floor/ceiling, protected dates, and a stop switch.

**Acceptance:** a fixed test fixture gives reproducible recommendations; pinned dates never change; pending recommendations do not publish; weekend/event factors are not double-counted; backtests use time-based splits. Learned pricing has a release gate tied to data quality and monitored pilot results. [Pricing-control reference](https://help.pricelabs.co/portal/en/kb/articles/pricing-customizations)

### F07 — Linked inventory (“Magic Cluster” equivalent)

Map sellable products to physical rooms. Support individual rooms, fixed combinations, and entire-property buyouts. Explain conflicts visually. Enable Entire Property Only for selected dates without cancelling existing child reservations. Disable sales when a required room is booked, held, or out of order.

**Acceptance:** with A+B booked, A, B, and Whole Property close while C+D remains available; Whole Property consumes all constituent rooms; maintenance on B blocks A+B; cancellations preserve unrelated blocks; simultaneous overlapping purchases cannot both allocate locally. Reject invalid/self-referencing/cross-property combinations. Standard hotel users can leave the feature off.

### F08 — Inventory: rooms and supplies

Room inventory: physical capacity, sellable capacity, allocations, out-of-order intervals, holds, and channel allotments. Keep room condition separate from commercial availability: a vacant dirty room needs cleaning but is not automatically removed from next month’s supply.

Stock inventory: item catalog, unit of measure, supplier, opening stock, receipts, issues, returns, wastage, adjustments, thresholds, and department usage. Support linen and consumables without requiring restaurant inventory complexity.

**Acceptance:** stock movement history explains the balance; corrections are reversal/adjustment entries; a purchase bill alone does not imply goods were received; out-of-order rooms affect the correct dates and occupancy denominator.

### F09 — Payment desk and folios

Cash, UPI, bank transfer, gateway payments, card-terminal references, deposits, partial payments, refunds, company/agent credit, and OTA-collected balances. Support cashier shifts with opening float, collection ledger, cash drops, expected-versus-counted close, and manager review of variance. Record who owes the money: guest, company, agent, or OTA.

**Acceptance:** server-verified successful gateway events update payment status; browser success redirects do not. Duplicate events create one receipt. Failed/pending refunds do not reduce the final cash balance as if completed. Gateway fees, OTA commissions, taxes, and room revenue are separately visible. No raw card data is stored. Checkout finalizes earned but unposted charges before the final bill; subsequent day close recognizes those same charge identities and cannot post them twice. Early departure recalculates future obligations under the agreed cancellation policy, preserving posted history.

### F10 — Purchases and expenditure

Supplier directory, purchase request/order, approval thresholds, goods receipt, vendor bill, attachments, expense category, cost center/property, due date, returns, and payment. Permit a simplified expense entry for small purchases with receipt and approval. Track service expenses without stock movement.

**Acceptance:** duplicate invoice numbers for the same supplier/property are flagged; payment cannot silently exceed outstanding payable; receipt quantity and billed quantity discrepancies appear in an exception list; inventory receipt and vendor bill do not double-count expenditure.

### F11 — Accounts, taxes, receivables, payables

Provide an operational double-entry subledger: guest and corporate receivables, OTA clearing, vendor payables, deposits, cash/bank, sales, expense, tax, and adjustment accounts. Show aging, settlement matching, ledger drill-down, operational P&L and tax summaries. Export to the accountant’s chosen system; choose the first export target during discovery.

Taxes are effective-dated configurations, with inclusive/exclusive prices, registration details, place-of-supply inputs, invoice numbering, tax splits, and credit/debit notes as applicable. Exact rules and current rates require accountant verification before production. Do not advertise statutory filing or complete ERP accounting as delivered by this subledger. [CBIC invoice reference](https://cbic-gst.gov.in/gst-invoice-rules.html)

**Acceptance:** every journal balances; posted entries are immutable; corrections link to reversals; invoice amounts tie to folio/tax snapshots; deposits are not recognized as room revenue on receipt. Operational P&L labels missing depreciation/payroll/accrual inputs rather than implying complete statutory profit.

### F12 — Daily audit and day close

Two linked outputs: (1) controlled financial close; (2) operational/performance digest. A wizard checks unresolved arrivals/departures, no-shows, room charges, taxes, cash shifts, unpaid balances, duplicate/missing payments, failed sync, and exceptions. Authorized staff review exceptions, post approved nightly charges, reconcile, and close the business date. Resume interrupted runs without double posting.

Late transactions record actual transaction time plus service/business date; a closed day is never silently rewritten. Adjustment reports preserve the original close. Marketing analytics may arrive late and should be timestamped separately without preventing financial close.

**Acceptance:** rerunning a completed audit produces no extra charge; blocking errors stop closure; permitted warnings require a reason; the close report reconciles to posted journals. A later correction is traceable. This separation follows the accounting problem illustrated in [Cloudbeds’ documentation](https://developers.cloudbeds.com/docs/accounting).

### F13 — Weekly/monthly sales and traffic reports

Sales reports: booked revenue versus recognized stay revenue, collections, occupancy, ADR, RevPAR, cancellation/no-show rate, channel mix, commissions, refunds, expenses, operational profit, AR/AP aging, and settlement differences. Weekly/monthly exports include period, timezone, filters, definitions, and generated-at time.

Website funnel: measured sessions → room search → available result → checkout → confirmed booking. Preserve source/medium/campaign where consent and identifiers permit. Offline bookings carry manually selected origin/referral. Track offline inquiries if an offline conversion denominator is needed. OTA impressions are shown only if the channel supplies them; missing data is “unavailable,” never zero.

**Acceptance:** revenue metrics tie to financial records; cancelling a booking does not leave a false net sale; web bookings are deduplicated; web sessions and offline bookings are not added together as “traffic.” Reports distinguish booking date from stay date and show data freshness. [Google Measurement Protocol](https://support.google.com/analytics/answer/9900444?hl=en)

### F14 — Housekeeping notifications

Checkout creates a cleaning task; scheduled stayover service and reception requests create other tasks. Assign by shift/zone and urgency. Workflow: dirty → assigned → cleaning → clean → inspected/ready. Allow maintenance block, notes, reassignment, and acknowledgment. Reception sees readiness; housekeeping sees minimal guest context.

**Acceptance:** one checkout creates one task even after event replay; assignment triggers an in-app/push notification, optional approved WhatsApp/SMS later; lack of acknowledgment escalates to the manager after a configured interval. “Notification sent” is distinct from “task accepted.” A failed notification does not lose the task.

### F15 — Staff attendance

Staff roster, shifts, clock in/out, overnight shifts, late/missed punches, approved corrections, leave labels, and export. Prefer signed-in mobile or supervised shared kiosk. Staff cannot edit their final attendance directly. Location verification is optional, proportionate, and disclosed; biometric data is excluded.

**Acceptance:** an overnight shift crosses midnight correctly; duplicate punches are handled; corrections preserve original data and approver; managers only see their assigned properties. Attendance exports do not imply payroll computation.

### F16 — Hotel website and booking engine

Template-based website per hotel: logo/colors, gallery, room details, amenities, location, contact, policies, SEO metadata, and verified custom domain. Mobile booking flow: dates/guests → available rooms → clear price breakdown → guest details → payment/guarantee → confirmation. Use the same inventory and reservation services as the PMS. Provide safe preview/publish, version rollback, and media ownership controls.

**Acceptance:** two simultaneous attempts for the last room cannot both confirm locally; price changes are re-quoted; payment received after hold expiry enters recovery/refund review rather than silently overselling. Each website’s inventory, guest data, analytics, and merchant configuration are isolated.

### F17 — SaaS platform operations

Tenant isolation, property-scoped permissions, subscription/entitlement management, usage limits, audit trail, data export, backup/restore, support console, and lifecycle/offboarding. Subscription suspension must not abruptly destroy a hotel’s access to records; provide a defined grace/read-only policy.

**Acceptance:** cross-tenant API, report, file, background-job, and domain access tests fail closed; support access is time-limited and logged; records can be exported for migration.

## 5. Release scope and requirement traceability

P0 = controlled operational test pilot using synthetic or historical shadow data. P1 = commercial v1 after launch gates. P2 = later intelligence release. These are sequencing choices, not removal of requested features. P0 is not the live inventory writer for a hotel still selling on OTAs. Any live pilot must first pass applicable P1 connectivity, payment, cutover and reconciliation gates; sandbox distribution is never a substitute for live synchronization.

| User requirement | Requirement IDs | First delivery / full scope |
|---|---|---|
| Channel manager and one-click OTA operation | F04 | P0 sandbox; P1 authorized live channels |
| Reservations | F02 | P0 core; P1 groups and company billing |
| Revenue manager and bulk occupancy/order pricing | F05 | P0 bulk dates/rates; P1 groups, restrictions, channel breadth |
| AI weekly/weekend/festival pricing | F06 | P0 honest rules; P1 explainable recommendations; P2 validated learned pricing/autopilot |
| Unified calendar | F03 | P0 |
| Magic Cluster | F07 | P1 fixed-room linked products |
| Inventory management | F08 | P0 rooms; P1 supplies |
| Payment desks | F09 | P0 cash/recorded transfers and sandbox gateway; P1 live collections/settlements |
| Weekly/monthly sales | F13 | P0 core financial reports; P1 full comparisons and scheduling |
| Purchases and expenditure | F10 | P0 simple expenses; P1 PO/receipts/bills |
| Accounts, taxes, receivable/payable | F11 | P0 ledger foundation, guest balances, configured taxes; P1 vendor/OTA settlement and exports |
| Daily audit, sales and website/offline analytics | F12/F13 | P0 financial close; P1 combined digest and attribution |
| Housekeeping notifications | F14 | P0 in-app/tasks; P1 push/escalation |
| Staff attendance | F15 | P1 |
| Website supplied to each hotel | F16 | P0 one staging template; P1 domains and live booking |
| Manager usability and aesthetics | Section 3, F01–F17 | Every phase |

Full fulfillment of every requested capability includes P2. A rules-only release must not be sold as having a proven AI revenue engine.

## 6. Launch acceptance and dependencies

Before live pilot: inventory concurrency tests, ledger reconciliation, verified restore, tenant isolation, rollback runbook, manager training, and signed-off migration totals. Before commercial v1: live provider authorization and acceptance, gateway onboarding per hotel, tax/accounting review, mobile/keyboard usability validation, performance evidence, alerting and staffed incident response.

Before pricing autopilot: enough relevant data, leakage-free backtesting, shadow deployment, bounded monitored experiment, manager opt-in, and rollback. External integrations can block a module’s production release while other authorized development continues in clearly labeled sandbox mode.

Open product decisions: pilot hotels, must-have first OTAs, procurement approval limits, legal/entity ownership of hotel websites, accounting export target, billing bands, local-language priorities, and support hours. English UI, INR, one legal entity per property, and configurable Asia/Kolkata business dates are working defaults.
