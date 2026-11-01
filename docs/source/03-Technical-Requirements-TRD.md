# StayOps — Technical Requirements Document

Version 1.0 · 30 October 2026 · Proposed architecture, not an implemented system

Companion: `02-Product-Requirements-PRD.md`. Target: Indian independent hotels with 10–100 rooms. Initial capacity planning assumption: 100 properties, up to 10,000 physical rooms total, and 500 concurrent authenticated users. These numbers define a load-test envelope, not current capacity claims.

## 1. Architecture decision

Use a **modular monolith**: one domain backend, one transactional database, and independently running background workers. Deploy manager UI and public hotel websites separately from the domain API. Keep reservation, inventory, and accounting consistency inside database transactions. Split into microservices only after operational evidence justifies it.

```mermaid
flowchart LR
  M[Manager web app / staff PWA] --> API[Domain API]
  W[Branded hotel websites] --> API
  ID[Identity provider] --> API
  API --> PG[(PostgreSQL)]
  PG --> O[Transactional outbox dispatcher]
  O --> Q[Durable job queue]
  Q --> WK[Background workers]
  WK --> OTA[Connectivity partner / OTAs]
  WK --> PAY[Payment gateway]
  WK --> MSG[Notification providers]
  OTA --> IN[Verified webhook / feed intake]
  PAY --> IN
  IN --> PG
  API --> OBJ[Private object storage]
  PG --> R[Reporting projections]
  R --> API
```

Arrows show responsibility, not a requirement for separate microservices. Webhook intake and reporting can remain backend modules. All jobs operate in an explicit tenant/property context.

## 2. Recommended technology

| Layer | Recommendation | Why / boundary |
|---|---|---|
| Language/runtime | TypeScript, supported Node.js LTS | One application language; pin compatible versions during implementation |
| Manager and website frontend | React + Next.js App Router | Routing, server-rendered public hotel pages, reusable UI; public and private apps have separate caching rules |
| UI | Tailwind CSS, accessible Radix/shadcn-style primitives, Lucide icons | Maintain a small branded component system instead of decorating a template |
| Tables/calendar | TanStack Table + virtualized resource/date grid | Supports dense operations; verify calendar library commercial licensing if buying a scheduler |
| Client data/forms | TanStack Query, React Hook Form, Zod | Explicit loading/error states and validated forms; server repeats validation |
| Backend | NestJS REST API, OpenAPI | Clear modules, guards, jobs, integrations, and typed contracts |
| Database | Managed PostgreSQL; Drizzle migrations plus reviewed SQL | Transactions, constraints, relational financial records, and row security |
| Jobs/cache | BullMQ with managed Redis-compatible service | Retries, scheduled work and delivery queues; never use cache as the inventory source of truth |
| Identity | Managed OIDC identity; Clerk Organizations as initial candidate | MFA and sessions; local membership/property authorization remains authoritative |
| Storage | Private S3-compatible object storage + signed access | Receipts, invoice outputs, images, exports; public hotel photos in a separate delivery path |
| Distribution | Channex or another evaluated connectivity provider | Adapter interface prevents permanent coupling; approved coverage must be confirmed |
| Payments | Razorpay candidate for India; approved hotel-owned merchant setup | Hosted payment flow; platform subscription and guest collections remain separate |
| Notifications | In-app + Web Push; email provider; optional official WhatsApp Business/SMS adapter | Persist tasks independently of message delivery |
| Reporting | SQL projections/materialized summaries; CSV and generated PDF outputs | Ledger is authoritative; analytics is a separate measured data stream |
| AI | Deterministic rules initially; Python training job later if needed | Add a learned model/provider only with adequate data; LLM explanation is optional and server-only |
| Quality | Vitest/Jest, PostgreSQL integration tests, Playwright, axe, k6 | Test financial and concurrency boundaries, not only screenshots |
| Operations | Containers, managed database, secrets manager, OpenTelemetry and error tracking | Explicit environments, restores, alerting, deployment rollback |

Supporting primary references: [Next.js](https://nextjs.org/docs), [NestJS](https://docs.nestjs.com/), [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html), [BullMQ](https://docs.bullmq.io/), [Clerk organizations](https://clerk.com/docs/guides/organizations/overview). Framework choices are engineering recommendations, not claims that a provider supplies the hotel domain automatically.

Prefer an India-region primary deployment where supported and appropriate for latency and contracts. A concrete production option is AWS containers + managed PostgreSQL + compatible managed queue cache + S3; a managed frontend host is also viable after reviewing residency, private caching, and operational cost. Avoid Kubernetes and a warehouse in the initial release. Obtain current quotations before final vendor selection; no infrastructure price is assumed here.

## 3. Repository and domain boundaries

```text
apps/manager-web       authenticated manager/staff experience
apps/hotel-web         tenant-branded public sites and booking flow
apps/api               authenticated domain API + public booking endpoints
apps/worker            outbox, integrations, audit, notifications, reports
packages/domain        money/date types, policies, state transitions
packages/contracts     request/response schemas, event contracts
packages/db            migrations, tenant policies, repositories
packages/ui            design tokens and shared accessible components
packages/adapters      channel/payment/message interfaces
docs/                  decisions, contracts, runbooks, verification
```

Backend modules: tenancy/access; property catalog; inventory; reservations; pricing; distribution; folios/payments; purchasing/stock; accounting; day close; housekeeping; attendance; website; analytics/reporting; SaaS billing/support. Call domain services rather than querying another module’s tables arbitrarily. Financial posting is centralized.

## 4. Core data model

Every tenant-owned table has `tenant_id`. Property records also have `property_id`; composite foreign keys prevent cross-tenant and cross-property references. Use UUID identifiers, UTC instants for events, and explicit local DATE values for stay nights/business dates. Money uses integer minor units plus currency, with decimal arithmetic for rates/tax calculation and an explicit rounding policy. Quantities use fixed precision, never floating-point money.

| Area | Main entities and important fields |
|---|---|
| Access | Tenant, UserIdentity, Membership, RoleGrant, PropertyGrant, SupportAccessGrant, Subscription, Entitlement |
| Hotel | Property(timezone, currency, cutover, legal entity), RoomType, PhysicalRoom, Amenity, PolicyVersion |
| Sellable products | SellableProduct(kind: room-type / fixed-combination), ProductResource(product, physical_room), ChannelMapping |
| Inventory | InventoryDay(room_type, date, capacity, OOO, committed, holds, version), UnitNightClaim(room, date, owner), MaintenanceBlock, InventoryHold(expiry), GroupBlock |
| Reservations | Reservation(source, external_id, status, revision), ReservationItem(stay interval, guest counts, rate snapshot), Guest, AssignmentSegment, GroupBooking, RoomingList |
| Pricing | RatePlan, RateDay, OccupancySupplement, PricingRule, EventCalendarEntry, Recommendation, RateLock, BulkBatch, BulkCellChange |
| Distribution | ChannelConnection, ProviderCapability, MappingVersion, InboundEvent, ReservationRevision, SyncJob, SyncAttempt, ReconciliationCursor |
| Guest finance | Folio, FolioCharge, TaxSnapshot, PaymentIntent, Payment, PaymentAllocation, Refund, DepositLiability, Invoice, CreditNote |
| Accounting | Account, JournalEntry, JournalLine, PeriodClose, OTAReceivable, Settlement, SettlementMatch, OpeningBalance |
| Purchasing | Supplier, PurchaseOrder, GoodsReceipt, SupplierBill, SupplierCredit, BillPayment, Expense, Approval |
| Supplies | StockItem, StockLocation, StockMovement, StockBalanceProjection, ReorderRule |
| Operations | HousekeepingTask, RoomConditionEvent, MaintenanceTask, StaffProfile, Shift, AttendancePunch, AttendanceCorrection |
| Websites/analytics | Site, SiteVersion, DomainVerification, MediaAsset, ConsentRecord, WebEvent, BookingAttribution, Inquiry |
| Reliability | OutboxEvent, ProcessedEvent, Notification, AuditLog, ReportRun, DayCloseRun |

Store reservation prices, taxes, policies, and bill details as immutable historical snapshots when committed/issued. Changing a configuration must not rewrite historical financial records. Retain minimal encrypted provider payloads only where needed, with explicit retention; redact payment-card fields at intake.

## 5. Inventory and concurrency design

### 5.1 Invariants

1. Stay interval is `[check_in_date, check_out_date)` in the property timezone; departure night is not occupied.
2. Every committed physical room-night has at most one active occupying claim. Holds and maintenance participate in the same conflict rules.
3. Room-type availability equals physical capacity minus effective out-of-order capacity, committed demand and unexpired sales holds; deduplicate linked representations of the same resources.
4. A confirmed external reservation must always be recorded even if it cannot be allocated. It enters an explicit inventory-conflict queue rather than being discarded or falsely allocated.
5. Public website, front desk, group pickup, and integration imports all use the same allocation service.

### 5.2 Proposed locking approach

For a booking/hold: start a transaction, lock affected room-type/date inventory rows in deterministic order, expire applicable holds safely, choose feasible physical assignments, validate all nights, insert claims, update projections, insert reservation/hold plus outbox event, and commit. A unique active `(tenant_id, property_id, room_id, stay_date)` claim provides a final database guard. Use short transactions and bounded retries for deadlocks/serialization conflicts. Precreate inventory dates for the selling horizon; create missing rows with an atomic upsert before locking.

Room-type reservations may be unassigned in the user interface, but this initial implementation reserves an internal physical assignment to protect linked combinations. It must find a continuous room for the full stay unless a split-room stay is explicitly accepted. If fragmentation blocks a valid room-type sale, attempt a bounded atomic reassignment of flexible, not checked-in reservations in the affected room type. Never move fixed/guest-promised assignments or checked-in stays automatically. If no safe assignment is found, show the limitation to the manager; do not sell based only on a per-night count. Benchmark this allocator with the 100-room property envelope.

Assignment changes lock old and new room-date resources together, validate versions, and commit all-or-nothing. Releasing a booking deletes/releases only its claims; recompute availability from remaining claims and policies. Cleaning condition is a separate operational state; out-of-order intervals affect capacity explicitly.

OTA nightly counts cannot express every continuous-room constraint. For v1, keep rooms used by linked fixed combinations out of ordinary pooled OTA mappings unless the partner explicitly supports and passes tests for that shared-resource arrangement. For normal pooled room types, publish truthful nightly counts, maintain flexible assignments, and attempt full-stay reassignment on intake. A confirmed stay that remains fragmented becomes a visible allocation exception; staff may arrange an explicitly accepted room move or alternative accommodation, but the system cannot silently promise one continuous room. If a property insists on guaranteed fixed-room continuity, enable only a provider/mapping mode that supports it, or keep that product direct-only. Do not call a reduced nightly count a general solution to a multi-night fragmentation problem. Unresolved fragmentation triggers manager review and conservative stop-sell of the affected dates/type until resolved; test this policy before activating the mapping.

### 5.3 Linked inventory

Store each fixed combination as a flat set of physical rooms. Do not allow arbitrary recursive dependencies in v1. A buyout product lists every included physical room. Availability is the intersection of all required resources across all stay dates. Ordinary room-type inventory and linked products share the same claims.

Entire-only mode adds a dated sales restriction to child products. It does not free occupied resources or cancel bookings. Reconfiguration is versioned; reject changes that would invalidate existing commitments unless a planned migration explicitly resolves them.

On any resource change, determine affected products and emit availability publication intents. Local allocations are strongly consistent; OTA publication is asynchronous. Do not claim globally atomic inventory across external systems. For simultaneous confirmed external oversales, stop affected sales where possible, alert the manager, and retain both source reservations with one unresolved allocation case.

### 5.4 Groups and holds

A group block claims inventory once. Picking up a room transfers claim ownership from block to reservation in one transaction; it does not add another claim. Expiration releases only unpicked rooms. Direct checkout holds have a configurable TTL (proposed ten minutes), extend only within a defined policy, and never become unlimited because a payment page is open.

## 6. OTA integration contract

Adapter operations: `getCapabilities`, `authorizeConnection`, `listExternalRoomsAndPlans`, `validateMapping`, `publishARI`, `fetchReservationRevisions`, `acknowledgeRevision`, and `reconcile`. Model per-provider restrictions and content support explicitly. No generic method should pretend a provider can create a listing if it cannot.

Intake: validate authentication/signature where supported → persist event with unique provider/connection/event key → acknowledge transport → process asynchronously. Reservation revision acknowledgment is a separate step governed by that provider’s protocol and occurs only after durable processing or a durable, visible exception. Retry safely; retain feed cursor and last processed source revision. Never assume event delivery order or use only arrival timestamp to resolve revisions.

Outbound: transaction creates an outbox event → dispatcher enqueues work → worker loads latest desired state → respects provider batching/rate limits → publishes → records acknowledgment and observed state. Serialize conflicting updates per mapped product/date set or supersede older versions so stale retries cannot overwrite a newer price. Partial success is tracked at the provider’s smallest observable granularity. Reconcile uncertain states before replaying a potentially non-idempotent operation.

Use exponential backoff with jitter, capped retry policy, dead-letter queue, alerts, and operator replay. Run provider-supported incremental reconciliation frequently and a broader scheduled reconciliation; choose intervals from rate limits and pilot load, not an invented “instant sync” guarantee. Show “accepted by provider” separately from “verified on channel.”

For an accepted external amendment, store the new source revision as the current contractual request while retaining separate last-allocated assignment/version fields. Atomically attempt the replacement. If it fails, retain existing claims as a temporary protective allocation, mark the reservation `amendment_allocation_conflict`, and expose both requested and protected stay details to staff. Do not present the old assignment as satisfying the new contract or silently release it. The incident remains blocking until staff secure the replacement, agree a source-side change/cancellation, or record another approved resolution; then release obsolete claims atomically. This temporary protection can reduce availability and must be visible and escalated, not left as an invisible permanent hold.

Channex documents room-type/rate-plan availability and revision-based booking intake; the exact adapter must follow its current contracted API and certification rules. [ARI](https://docs.channex.io/api-v.1-documentation/ari), [booking revisions](https://docs.channex.io/api-v.1-documentation/bookings-collection)

Integration sign-off matrix must record channel, hotel eligibility, authorization, supported rates/restrictions, reservation change behavior, tax/fee mapping, collection model, sandbox results, production validation, and support contact. Booking.com approval does not imply approval for another channel.

## 7. Pricing engine and bulk updates

### Rule computation

Proposed nightly calculation for unlocked public rates:

```text
candidate = base_rate
          × season_factor
          × day_of_week_factor
          × event_factor
          × occupancy_or_pace_factor
          × lead_time_factor
final = currency_round(clamp(candidate, effective_floor, effective_ceiling))
```

This is a configurable rules model, not proof of AI. Example fixture: ₹3,000 × 1.00 × 1.20 × 1.30 × 1.10 × 1.00 = ₹5,148, capped at a hypothetical ₹5,000 ceiling. These coefficients are test data, not recommended market rates.

Precedence: contractual/reservation snapshots and protected rate plans are excluded; a valid explicit date lock overrides generated recommendations; otherwise choose rules or a validated model recommendation; derive related rate plans and guest-count supplements; apply the relevant plan/channel guardrails and rounding; then compute configured taxes/fees. Floors/ceilings apply after derived adjustments as well. Reject contradictory bounds. An override below a hard approved floor requires an explicit privileged policy change, not a silent bypass.

Avoid applying weekend/event/occupancy factors again if the selected learned model already incorporates them. The recommendation records its computation mode, feature timestamp, rule/model version, inputs, reasons, and confidence. Corporate/group quotes follow separate policies and do not modify public rates.

### Bulk update protocol

`preview` resolves an exact selection, computes before/after values, saves baseline versions, scope hash, and TTL. `commit` requires preview ID, expected versions, permission, and an idempotency key. If any selected cell changed, expire the preview and require regeneration rather than partially applying an ambiguous stale batch.

For the initial maximum batch (proposed 100 rooms/types × 365 dates, bounded by rate-plan count), benchmark transaction and worker behavior. Apply local cell changes atomically within a capped batch; split larger requests into explicit sub-batches visible to the manager. Publish asynchronously. Rollback compares versions and creates compensating changes only for untouched cells; report newer edits as conflicts.

### Learned pricing release

Start with own bookings, availability, cancellations, lead times, price history and verified event data. Optional competitor/demand signals require a licensed source; do not scrape OTAs indiscriminately. Maintain feature snapshots, training-data lineage, model versions, rolling time-based validation, and shadow recommendations. Evaluate forecast error separately from business effects; a better forecast does not prove incremental revenue.

Use a controlled pilot to assess net RevPAR, booking conversion and guardrail violations with comparable periods/properties. No fixed historical-month threshold guarantees adequacy: data coverage, regime changes and room-type sample size determine readiness. Autopilot is opt-in, has movement limits, stops on data-quality failure, and falls back to the last approved policy. LLM explanations receive sanitized aggregates and cannot execute price changes.

## 8. Payments, accounting and tax architecture

### Payment flow

Create a quote and inventory hold server-side. Create provider payment intent/order for the hotel’s configured merchant account. On callback, verify on the server; reconcile webhook or authenticated provider status with amount, currency, merchant, reservation and order. Commit one successful payment using a unique provider-payment ID. Model created/pending/authorized/captured/failed and refund-pending/refunded states separately according to the adapter.

Payment capture and inventory confirmation are a saga, not a cross-provider database transaction. If capture arrives after hold expiry, atomically try to reacquire inventory at the agreed quote. If unavailable, create a paid-but-unallocated exception, notify staff, and initiate the configured refund/recovery workflow; do not send a normal booking confirmation. Record reconciliation until resolution.

Razorpay explicitly documents signature validation, duplicate events, and ordering concerns; implement against current provider documentation. [Webhook verification](https://razorpay.com/docs/webhooks/validate-test/)

Do not store PAN/CVV or expose OTA card payloads to the general application. Use hosted payment/token mechanisms supported by the approved integration. Virtual-card processing, if required by a channel, needs a separately reviewed supported flow before that collection model is enabled.

### Ledger rules

All posted journal entries balance in a single currency and carry tenant, property, source object, service date, business date, posting timestamp and unique posting key. Journal lines cannot be edited after posting; reversals reference the original. Prevent hard deletion of posted invoices/payments. Allocation records connect payments to obligations without creating duplicate cash entries.

Illustrative accounting behavior, subject to the accountant’s approved chart and tax policy:

- Deposit collection: debit cash/gateway clearing; credit guest-deposit liability.
- Earned room charge: debit guest/company/OTA receivable; credit room revenue and relevant tax liability according to approved tax timing.
- Apply deposit: debit deposit liability; credit receivable; no new cash receipt.
- Settlement of a ₹10,000 OTA receivable with ₹1,500 commission and ₹8,500 cash: debit bank ₹8,500, debit commission expense ₹1,500, credit OTA receivable ₹10,000. Real settlements may have tax withholding, fees and adjustments that require additional lines.
- Supplier bill: debit expense or inventory/asset and applicable tax accounts; credit payable. Payment debits payable and credits bank; it does not create the expense twice.

Every charge has a stable `charge_id` or `schedule_line_id`, plus unique posting/reversal identifiers. For a recurring nightly component, enforce uniqueness on `(reservation_item, service_date, recurring_component_id)`; room, meal-plan and other components have distinct component IDs. Separate same-day add-on purchases each receive their own source-line/charge ID, even if their charge types match. A replay of the same source line reuses its ID. Schedule version changes do not authorize a second full charge under a new version: adjustments post an explicitly linked delta or reversal/replacement referencing the original charge ID. Store nightly schedules separately from posted charges. Cancellation/no-show charges follow agreed policies and are distinct from occupied room-night revenue.

Checkout and day close call the same `ensureEarnedChargesPosted` domain operation. Before final checkout invoice and settlement, reconcile all earned nights/add-ons through actual departure against posted charge identities, post missing charges, resolve disputes/approved credits and compute the final receivable. Early departure cancels unearned future schedule entries under the agreed policy and creates any policy charge explicitly; it cannot erase already posted amounts. Later day close sees those completed logical charges and posts only remaining eligible items. Final invoice issuance and room release use version checks so a concurrent charge/payment cannot produce a stale final balance.

Tax configuration supports effective periods, service category, registration/legal entity, inclusive/exclusive basis, rounding and tax component splits. Tax point for advances, invoice fields, credit-note handling, e-invoice applicability and withholding/export formats require current accountant-approved rules. Do not hardcode a GST percentage from this document. [CBIC invoice rules](https://cbic-gst.gov.in/gst-invoice-rules.html)

## 9. Daily close and reporting definitions

### Close process

Maintain `open → validating → posting → reconciling → closed` with failed/resumable states. Lock one property/business-date close run. A short finalization transaction blocks concurrent posting to the date, verifies all required posting jobs completed and control totals match, saves the immutable close snapshot, and advances the business date. Jobs have durable checkpoints and idempotent posting keys.

During close, new financial operations either enter the next open business date with their service date retained, or wait/retry under an explicit policy; they cannot slip into a finalized snapshot. At validation start, capture an input watermark and versions of eligible reservation items, charge schedules, tax snapshots and ledger entries. Any reservation extension/cancellation, stay-state transition or charge change affecting that business date increments its close-input version. Before finalization, lock that date's posting/input-version record and revalidate the watermark; if it changed, reconcile the delta and retry finalization. Relevant mutations acquire the same short-lived fence or route their adjustment to the next open period after closure. This prevents non-financial reservation edits from making the close snapshot incomplete. Critical unresolved ledger/duplicate-payment errors block close. Operational warnings may be waived only by authorized users with recorded reasons. Late corrections post in an open period and reference the original service date and close. Separate optional restated analytics from the original signed-off financial report.

### Metric dictionary

| Metric | Definition for initial release |
|---|---|
| Available room nights | Physical room-night capacity minus approved out-of-order nights; do not subtract sold rooms or virtual duplicate listings |
| Occupied room nights | Actual occupied physical room nights; separately identify complimentary and house-use categories |
| Occupancy | Occupied room nights / available room nights; expose inclusion policy; return N/A if denominator is zero |
| ADR | Recognized net room revenue excluding taxes/add-ons / paid occupied room nights; separate no-show/cancellation revenue |
| RevPAR | Recognized room revenue / available room nights under the same accounting policy |
| Booked revenue | Net reservation value by booking creation date; separate from earned revenue by stay date |
| Collections | Confirmed payments less completed refunds during the reporting period, by method; not revenue |
| AR/AP outstanding | Posted obligations less allocated settlements/credits at cutoff |
| Website conversion | Deduplicated confirmed website bookings attributed to measured website sessions / measured sessions in the declared attribution window |
| Offline inquiry conversion | Confirmed offline bookings linked to recorded inquiries / recorded eligible inquiries; unavailable without inquiry capture |
| Operational profit | Posted operating revenue less included expenses; display account coverage and exclude tax collected from revenue |

Whole-property buyouts consume multiple physical room nights. Allocate bundle revenue to room types using stored weights that sum exactly to the total, with deterministic rounding remainder; also expose a separate product-level report. Do not count one buyout as one physical room night.

For website events use pseudonymous event/session IDs, consent state, site/property, event time, campaign metadata, and unique booking transaction ID. Never send guest identities or payment details to marketing analytics. Store original booking source separately from marketing attribution. Measured sessions can be incomplete because of consent choices and blockers; mark coverage and data lag. [Google guidance](https://support.google.com/analytics/answer/9900444?hl=en)

Reporting projections must have rebuildable lineage to ledger/reservation events and an as-of watermark. Cache keys include tenant, property, permission scope and report filters. Finance exports come from authoritative records, not browser-computed chart values.

## 10. Operations, attendance and websites

Housekeeping tasks are durable entities with assignment and state version. Checkout event creates at most one turnaround task. Notification delivery has separate queued/sent/delivered/failed/acknowledged records; task acknowledgment is explicit. Use a policy-controlled escalation queue. Room ready requires inspection when the property config requires it.

Attendance stores raw immutable punches and approved correction overlays. Tie shifts to property timezone and start date; handle shifts crossing midnight and missing punches explicitly. A shared kiosk needs supervisor setup and staff-specific identification, idle lock, and limited access. It cannot share a manager’s full session.

Staff PWA can cache a minimal redacted task list and queue housekeeping changes with idempotency/version fields; mark unsynced actions clearly and resolve conflicts on reconnect. Booking, payment, pricing publication and day close require an online server confirmation. Provide printable arrival/room lists for outages instead of pretending offline bookings are safely synchronized.

Website routing resolves a verified host/domain to one tenant/site; never trust a browser-supplied tenant ID. Keep private API responses out of public caches. Quote and inventory endpoints use short-lived signed identifiers, bot/rate controls, and server revalidation. Publishing is versioned and sanitizes content; custom domains require ownership verification and TLS before activation.

## 11. API and event contracts

Representative versioned REST contracts (not a complete OpenAPI file):

| Method/path | Input / result |
|---|---|
| `GET /v1/properties/:id/calendar?from=&to=` | Bounded date range; resources, reservations, rates, sync state and versions |
| `POST /v1/properties/:id/quotes` | Stay/product/guests; immutable quoted breakdown + expiry |
| `POST /v1/properties/:id/holds` | Quote ID; hold ID, claims, expiry |
| `POST /v1/properties/:id/reservations` | Hold/quote, source, guests, payment policy; reservation or inventory conflict |
| `POST /v1/reservations/:id/move` | Target dates/room, expected version; atomic move |
| `POST /v1/reservations/:id/check-in` | Expected version, readiness validation, approved override if needed |
| `POST /v1/reservations/:id/check-out` | Folio disposition and expected version; checkout + housekeeping event |
| `POST /v1/pricing/batches/preview` | Scope, operation, bounds; exact impact and preview token |
| `POST /v1/pricing/batches/:id/commit` | Preview version/idempotency; local commit plus publication job |
| `POST /v1/properties/:id/linked-products` | Flat physical resource IDs; validated product |
| `POST /v1/folios/:id/payments` | Verified/manual-approved collection input; payment allocation |
| `POST /v1/payments/:id/refunds` | Amount/reason/approval; pending provider refund |
| `POST /v1/properties/:id/day-close` | Business date, mode/waivers; durable run ID |
| `POST /v1/housekeeping/tasks/:id/transition` | Expected version, target status; task update |
| `POST /v1/attendance/punches` | Staff/shift/action; validated immutable punch |
| `GET /v1/reports/:type` | Period, basis, filters; values, definitions, as-of watermark |
| `POST /v1/webhooks/:provider/:connection` | Provider-authenticated intake; durable event receipt |

Financial/create/publish commands require idempotency keys scoped to tenant, actor/connection and operation. Reusing a key with a different request body fails. Version conflicts return 409; validation 422; authorization 403 without cross-tenant data leakage; throttling 429. Use structured error codes and manager-friendly messages. List APIs use bounded pagination.

Events include `reservation.confirmed`, `reservation.changed`, `inventory.changed`, `pricing.batch.committed`, `payment.captured`, `reservation.checked_out`, `housekeeping.task.changed`, and `day_close.completed`. Envelope: `event_id`, `schema_version`, `tenant_id`, `property_id`, `aggregate_id`, `aggregate_version`, `occurred_at`, `correlation_id`, and minimal payload. Consumers deduplicate by event ID; do not claim exactly-once delivery. Trace user action through outbox, integration attempt, and resulting reconciliation.

## 12. Security, privacy and access

- Server validates identity, active local membership, property grants and action permissions on every request. A valid login or active organization identifier alone is insufficient.
- PostgreSQL tenant row security is defense in depth. Use a non-owner runtime role without BYPASSRLS; FORCE ROW LEVEL SECURITY where appropriate. Set validated tenant context transaction-locally and reset pooled connections. Migration/admin credentials never run normal API queries. [PostgreSQL behavior](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- Enforce composite tenant foreign keys, tenant-scoped file paths/signed URLs, worker context validation, and tenant-scoped real-time subscriptions. Test background and export paths as well as CRUD APIs.
- TLS, encrypted managed storage/backups, secret manager, key rotation, log redaction, rate limits, CSRF/session protections and strict allowed origins. Use MFA for owner/admin, finance approvals and privileged support.
- Data-minimize identity documents; access only by authorized role, encrypted storage, purpose/retention policy and audited reads. Do not collect unnecessary ID documents or biometrics by default.
- Build consent/notice records, access/export/correction/deletion workflows, configurable retention, and legal-hold exceptions. Review DPDP applicability and phased obligations with qualified counsel before production; this specification does not determine legal compliance. [MeitY rules source](https://www.meity.gov.in/documents/act-and-policies/digital-personal-data-protection-rules-2025-gDOxUjMtQWa?pageTitle=Digit)
- Append-only audit records contain actor, timestamp, action, before/after summaries, reason, source and correlation ID. Exclude secrets and unnecessary guest PII. Audit retention and financial retention are separately configurable.

## 13. Non-functional acceptance targets

These are proposed launch objectives, to be proven under load and agreed support scope.

| Dimension | Target / verification |
|---|---|
| Availability | 99.9% monthly for core app/API; external provider availability measured separately |
| Interactive API | p95 under 500ms for common reads and under 1s for local commands, excluding third-party waiting, at stated load |
| Calendar | 100 rooms × 31 days usable within 2s after authenticated navigation on a representative mid-range laptop and connection |
| Live UI changes | Successful local changes visible to another online session within 5s at p95 |
| Integration dispatch | p95 local commit to dispatch under 5s normally; end-to-channel apply delay measured separately per provider |
| Bulk updates | 10,000 rate cells preview/commit validated in load tests; asynchronous progress visible promptly; no unsafe universal timing claim |
| Recovery | Proposed RPO ≤15min and RTO ≤4h; demonstrate restore drills and document vendor constraints |
| Accessibility | WCAG 2.2 AA target; automated checks plus keyboard/screen-reader task review |
| Data correctness | Zero unbalanced posted journals or locally conflicting room-night claims accepted |

Alert on old outbox events, sync backlog, dead-letter jobs, webhook verification failures, failed day close, negative/unexpected inventory, unbalanced posting attempts, settlement anomalies and failed backups. Logs/metrics carry safe correlation IDs, not full guest records.

## 14. Verification plan

| Test ID | Scenario / required result |
|---|---|
| T01 | Parallel requests for the last room: one local allocation; other request gets conflict |
| T02 | Whole-property and component-room requests race: overlapping claims cannot both commit |
| T03 | Multi-night fragmentation: continuous-room guarantee respected; safe reassignment or explicit unavailability |
| T04 | Duplicate/out-of-order OTA revisions: one current reservation; cancelled state not resurrected by stale event |
| T05 | OTA oversale accepted externally: both records retained, one allocation conflict surfaced, no hidden deletion |
| T06 | Duplicate payment event and wrong merchant/amount/signature: one valid receipt; invalid payload rejected |
| T07 | Capture after hold expiry: safe reacquire or paid-unallocated/refund recovery; no false confirmation |
| T08 | Bulk preview becomes stale: commit rejected; replay does not compound percentage; rollback preserves later edits |
| T09 | Cancel component booking with remaining maintenance: dependent product stays blocked |
| T10 | Group pickup/expiry: held and picked-up rooms counted exactly once |
| T11 | Night audit retries/crash/concurrent payment: no duplicate charges; closed snapshot reconciles |
| T12 | Deposit, invoice, supplier bill, settlement and refund fixtures: balanced journals and correct cash/revenue distinction |
| T13 | Cross-tenant/API/file/export/job/subdomain requests: no data exposure or mutation |
| T14 | Checkout replay and offline housekeeping retry: one task, version-safe state, clear delivery status |
| T15 | Overnight shift and corrected punch: original punch retained; approval and hours correct |
| T16 | Website booking with no analytics consent: reservation works; no optional tracking event emitted |
| T17 | Rate floor, event dates, protected corporate rates, model fallback: correct deterministic outputs and no unintended publication |
| T18 | Restore from backup into isolated environment: reconcile room claims, ledger totals and outbox, meet measured recovery target |
| T19 | Keyboard calendar booking, mobile housekeeping, screen-reader forms: complete critical paths without pointer-only interaction |
| T20 | Import replay/cutover: deduplicated bookings, balances and channel mappings reconcile to approved control totals |
| T21 | OTA amendment cannot allocate: requested revision retained, prior claims protected visibly, resolution releases only obsolete claims |
| T22 | Checkout before audit / early departure / schedule correction: earned charges posted once, future policy charges explicit, final invoice reconciles; two legitimate same-type add-ons both post while replay of either source line does not duplicate |
| T23 | Extension/cancellation during close: input-version conflict reconciled before final snapshot; no eligible charge omitted |
| T24 | OTA pooled fragmentation: source reservation preserved, continuous assignment attempted, exception and stop-sell policy exercised |

Provider sandbox tests do not replace production authorization or limited live validation. Record evidence by environment, date, version and test fixture.

## 15. Deployment, migration and release gates

Use local development, staging with synthetic data/provider test accounts, and production with isolated secrets/databases. CI runs lint/type checks, domain/integration tests and critical browser flows; migrations are reviewed. Use expand/contract migrations for changes affecting active jobs or integrations. Deploy workers with compatible event versions and preserve pending jobs.

Migration: inventory/booking/financial import dry run → mapping reconciliation → controlled selling freeze or documented cutover window → final delta import → opening control totals → activate one writer for channel availability → verify external state → monitor. Do not run two competing channel managers as writers for the same inventory during cutover. Keep a rollback and source export until verification completes.

P0 exit: core booking/payment/housekeeping/close slice passes local correctness, access, and restore tests on synthetic or historical shadow data. A P0 test system cannot be the inventory writer for an OTA-selling live hotel. Even a limited live pilot must first meet applicable P1 connectivity, merchant, migration and operational gates; do not mix a sandbox adapter with live selling. P1 exit: every P1 PRD feature complete, vendor integration gates met, accountant review complete, pilot workflow targets met and support staffed. P2 exit: pricing validation/shadow/pilot gates plus explicit autonomy enablement. Maintain `IMPLEMENTATION_STATUS.md` by requirement ID with implemented, tested, simulated, or blocked states and evidence.

## 16. Cost and dependency register

Obtain quotes for connectivity per property/channel, merchant onboarding/payment processing, identity MAU/organization pricing, messaging templates, managed database/backup, image/storage/CDN, and support. Check UI/calendar licensing. Estimate cost per active property and high-usage room/date publication patterns before signing subscription prices.

Open decisions with proposed defaults: connectivity partner (evaluate Channex first); hotel-owned merchants; India-region primary hosting; English first; INR per property, no cross-currency consolidation in v1; template websites with verified hotel domains; one accountant export agreed with pilot accountants. Production legal/tax configurations, provider contracts and support SLA need owner approval. The engineering team can continue in labeled sandbox mode until those external prerequisites are ready.
