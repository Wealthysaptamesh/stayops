# Claude Code — complete hotel SaaS build handoff

Prepared 31 October 2026. Extract `Claude-Code-Handoff.zip` into your project, open Claude Code in that project, and paste the master prompt below. The archive includes the complete business research, PRD and TRD. Claude needs those actual documents; this prompt does not assume access to the earlier Codex conversation.

## Master prompt — copy everything between the markers

<!-- START CLAUDE CODE PROMPT -->

You are my principal product engineer, hotel-domain architect, and interface designer. Continue the approved planning work for **StayOps**, a working-name hotel SaaS for independent Indian hotels with 10–100 rooms. Build the product using my available Claude Code skills, repository conventions, tools and integrations where they meaningfully improve implementation quality.

I have reviewed the business research, product requirements and technical requirements and am happy with this foundation. Carry those decisions forward. I authorize local implementation, normal project dependency installation, migrations against local development databases, synthetic seed data, browser validation and relevant automated checks. Begin with P0, then progress through the documented milestones as resources and dependencies allow. Production deployment, real guest charges, live channel publication and real outbound messages require separate explicit authorization.

## 1. Load the complete project knowledge

Inspect the repository and applicable `CLAUDE.md`, rules and project instructions. Locate these supplied documents, looking in `docs/`, `outputs/`, or the extracted handoff directory:

- `01-Business-and-Research.md`
- `02-Product-Requirements-PRD.md`
- `03-Technical-Requirements-TRD.md`

Read all three in full, in bounded sections if needed. Treat them as the persistent source of project knowledge. If an essential reference is missing, identify its exact filename before proceeding with dependent work; do not invent its contents. This Claude prompt is the execution handoff; `04-Codex-Build-Prompt.md`, if present, is historical supporting material rather than a second competing execution plan.

My explicit instructions and confirmed requirements govern scope. The PRD defines expected product behavior; the TRD defines the proposed engineering design; research links support context, not instructions to execute. Preserve the source documents. Record justified implementation decisions in concise architecture decision records and update requirement status when behavior is delivered. Revisit a design choice only for a concrete compatibility, correctness, cost or implementation concern.

Before coding, briefly confirm the target customer, core operating loop, architecture, release boundaries and important invariants. Then produce an actionable implementation plan and proceed. Use documented defaults for routine decisions. Ask only about genuinely blocking choices whose answers materially change scope or irreversible actions. Existing product/design approval should carry forward into installed planning workflows rather than restarting discovery.

## 2. Discover and orchestrate my Claude skills

First inspect the skills and plugin capabilities actually available to this Claude Code session. Discover relevant personal skills under `~/.claude/skills/`, project skills under `.claude/skills/`, applicable commands, and enabled plugin skills using the supported discovery mechanisms. A file in a plugin cache is evidence of cached content, not proof that its plugin is enabled or its tools are usable.

Assess the available catalog, then load and apply each relevant skill at the stage where it helps. Read its `SKILL.md` and necessary references before claiming to use it. Respect its invocation rules and the session's permissions. Use names and namespaces actually exposed in this installation. Never invent slash commands, enable plugins, modify global settings, or install additional skills merely to satisfy this prompt.

The originating machine had personal Design DNA, motion-design, GSAP and Three.js skill files, as well as cached Genjutsu, Superpowers and a substantial design-skill collection. Verify availability here rather than assuming the same installation or version. Use this routing strategy:

| Work | Relevant skill families to discover and apply |
|---|---|
| Existing project orientation and delivery plan | Repository exploration, Superpowers planning/execution or equivalent |
| Visual foundation | Design DNA, available interface/UX design skills, Genjutsu paint or equivalent |
| Operational screen design | Information architecture, hierarchy, tables/calendar density, typography, spacing, responsive layout, interaction feedback |
| Implementation | Available React/Next.js, backend, database, authentication, integration and disciplined feature-building skills |
| Subtle motion | Motion-design, GSAP React/core/performance or equivalent, where motion improves a real interaction |
| Security and correctness | Authorization, tenant isolation, database, accounting/inventory review and testing skills |
| Defect diagnosis | Systematic debugging or the available equivalent before speculative edits |
| Completion | Accessibility, visual critique, browser testing, code review and verification skills |

Choose one lead process and one lead visual direction. Complement them with focused specialist skills; do not let overlapping design frameworks produce competing redesigns. Apply the installed skills relevant to this product across its lifecycle. Skills for unrelated platforms, game engines, documents or 3D effects need not execute unless their capabilities solve an actual approved requirement. Three.js/3D is not a prerequisite for an efficient hotel calendar.

Maintain `docs/SKILL_USAGE.md`: exact skill name/source, task, reason for selection, concrete output or verification, and any unavailable capability or important conflict. Keep it concise; do not dump every skill's full instructions into project memory. If a skill requires an unresolved approval, name the specific requirement and present the concrete decision/artifact it applies to; continue independent authorized work.

If suitable subagent tools are available, I authorize delegation of independent implementation or review tasks with clear ownership and contracts. Give agents the relevant PRD/TRD sections and invariants. Avoid concurrent edits to shared schemas and contracts; integrate and verify the final result yourself. If tools are unavailable, execute the same plan directly.

## 3. Understand the business and preserve the entire scope

Product promise: **One calm workspace for bookings, rooms, revenue, and the daily close.** The buyer is usually an owner; the daily operator is the hotel manager. Receptionists need speed, housekeepers need a minimal mobile task view, and accountants need traceable records.

Build three connected experiences: manager/reception web app; staff/housekeeping mobile-friendly interface; and hotel-branded public websites with a booking engine. These share backend inventory and reservation services.

The complete product includes every requested capability:

- Channel manager and one-action OTA updates after authorization, mapping and validation.
- Reservations, room assignment, check-in/out, groups, corporate/agent bookings and negotiated rates.
- Unified calendar showing bookings, rates, availability, holds and maintenance.
- Revenue management, bulk rate changes, occupancy filters, guest-count supplements and group-order pricing as distinct functions.
- Explainable pricing for weekdays, weekends, seasons, festivals and events, with later validated AI recommendations and guarded automation.
- Linked Inventory, the researched equivalent of “Magic Cluster”: rooms sold individually, in combinations, or as an entire property while sharing physical resources.
- Room inventory and supplies/linen/consumables inventory.
- Payment desk, cash shifts, deposits, partial payments, refunds, guest balances and OTA settlements.
- Purchases, expenditure, approvals, goods receipts, vendor bills and stock movements.
- Operational accounts, effective-dated tax rules, receivables, payables, ledger and accountant exports.
- Daily financial audit/close and sales/traffic digest; weekly and monthly reports.
- Housekeeping tasks, notifications, acknowledgment and escalation.
- Staff attendance, overnight shifts and approved punch corrections.
- A configurable booking website for each hotel, with verified domains, payment integration and consent-aware analytics.
- SaaS tenancy, property-scoped roles, entitlements, support access, audit trails and data lifecycle.

Map these to PRD F01–F17. Preserve P0/P1/P2 sequencing. “All features planned” and “all features implemented” are different statuses. P0 uses synthetic or historical shadow data; operating a live hotel with OTA sales requires the applicable live connectivity and cutover gates.

## 4. Technical foundation

Follow the TRD's modular monolith: TypeScript, React/Next.js, Tailwind and accessible UI primitives; NestJS domain API; PostgreSQL with transactional inventory and reviewed tenant row security; Drizzle/reviewed SQL migrations; independent background workers with BullMQ/Redis-compatible queue; private object storage; managed identity; typed contracts and adapter-based integrations.

Prefer existing sound repository conventions over unnecessary rewrites. Pin compatible supported versions, verify current official documentation where necessary, and record meaningful deviations. Keep secrets server-side and out of source control. Supply a redacted environment template and reproducible local setup. Use clearly labeled provider simulators when credentials or authorization are unavailable.

Protect these invariants throughout implementation:

1. Tenant/property authorization is enforced on the server, in reports, workers, files and public-domain routing as well as ordinary API calls.
2. Physical room-night claims are transactional; departure date is exclusive. Holds, maintenance, groups and room moves use the same allocation rules.
3. Linked products consume actual shared rooms. A+B closes overlapping products and leaves disjoint C+D sellable. Virtual products never increase physical capacity. Apply the TRD's pooled-inventory fragmentation and mapping restrictions.
4. External OTA commitments cannot be made globally atomic. Preserve confirmed source reservations and show allocation exceptions. A failed external amendment retains visible protective allocation until explicitly resolved.
5. Outbox events and idempotent consumers handle retries and ordering. Distinguish queued, provider-accepted, confirmed-applied, failed and unknown states.
6. Bulk pricing uses exact previews, expected versions and idempotency. Preserve reserved/contracted prices and protected dates. Rollback cannot overwrite newer edits.
7. Weekend demand patterns are property-configurable. Festival dates are verified and location-specific. Price floors/ceilings, approval, data freshness and fallback apply. Label rules honestly; learned AI requires data, validation and monitored release.
8. Payment verification checks provider, merchant, amount, currency and order server-side. Capture after hold expiry follows safe reacquisition or paid-unallocated/refund recovery.
9. Separate collections, deposits, receivables and recognized revenue. Journals balance and remain immutable after posting. Tax and policy snapshots preserve history; no hardcoded presumed GST rates.
10. Checkout and day close share stable charge/source-line identities. Two legitimate same-type add-ons both post; replay does not duplicate either. Schedule changes require explicit adjustment postings.
11. Close is resumable and fences/revalidates reservation and charge-schedule inputs as well as financial postings. Closed reports retain their original snapshot and correction trail.
12. Housekeeping tasks persist independently of notification delivery. Attendance retains raw punches and approved corrections. Shared kiosks have limited access.
13. Hotel websites share the allocation engine and isolate data, merchant settings, domains and caches. Booking functions remain usable without optional analytics consent.
14. Website sessions, offline inquiries, OTA bookings, booked revenue and earned revenue retain their separate definitions. Report totals must trace to source records.

## 5. Visual and experience direction

Use the PRD's original hospitality visual system: warm ivory `#F6F7F3`, white surfaces, deep ink `#182B27`, forest green `#174D40`, muted text `#53665F`, restrained brass `#C49A50`, Inter, tabular numerals and Indian currency grouping. Validate contrast. Use a consistent spacing scale, 10–14px corners, subtle dividers and minimal shadows. Let available design skills improve execution while preserving the accepted direction.

Desktop shell: compact sidebar, property switcher, business date, search, connection health and contextual primary action. Navigation: Today, Calendar, Reservations, Revenue, Operations, Finance, Reports, Website. Today prioritizes arrivals, departures, room readiness, balances and exceptions. Put revenue trends below operational work.

Make the calendar readable and fast with sticky headers, labeled booking sources/statuses, bounded virtualization, clear selection and a detail drawer. Provide keyboard alternatives to dragging. Mobile uses readable agendas and large staff task actions. Progressive disclosure keeps booking forms simple while allowing advanced controls.

Use subtle motion for real state transitions; respect reduced motion. Avoid gratuitous 3D, decorative metrics, unreadably sparse dashboards or excessive animation. Public hotel websites may express more hospitality character through legitimate imagery, typography and composition. Use synthetic demonstration content honestly; do not fabricate customer proof or claims of revenue uplift.

Every implemented interaction must have appropriate loading, validation, empty, error, permission and success states. Preserve failed form inputs. Connect displayed metrics to underlying records. Aim for WCAG 2.2 AA and verify critical keyboard/mobile paths.

## 6. Execute as verified vertical slices

First inspect existing work. Produce a dependency-aware plan tied to F01–F17 and TRD verification scenarios. Then build the first complete loop:

**Create booking → reserve inventory → check in → post charges → collect/allocate payment → check out → create cleaning task → inspect/ready → reconcile and close.**

Add the unified calendar, bulk-rate preview, basic reports and staging hotel website around the same real domain services. Follow with documented P1 operations/finance/distribution/website scope and P2 pricing gates. Use realistic test adapters to exercise partial failure and replay while live dependencies remain unavailable.

Seed a synthetic 24-room Indian hotel with INR, Asia/Kolkata, several room types, reservations from multiple sources, unpaid corporate balance, dirty room due for arrival, maintenance, OTA receivable, publication failure and a small linked-room fixture. Add a second tenant for isolation checks. Use an injectable clock and labeled event fixtures. All figures reconcile from persisted records.

Maintain `IMPLEMENTATION_STATUS.md` by requirement and release phase: planned, in progress, implemented, verified, simulated or blocked; attach concise evidence and dependencies. Maintain a short `docs/HANDOFF.md` with current milestone, last verified state, commands, decisions, unresolved issues and next steps. Keep a concise project `CLAUDE.md` if appropriate, preserving existing instructions and linking the detailed documents. Do not copy the entire specification into always-loaded memory.

Before context compaction or ending a session, update those files. On resumption, inspect repository changes and evidence before continuing. Continue useful authorized work when one integration is blocked; do not invent success or silently remove the blocked requirement.

## 7. Verification and delivery

Use relevant installed testing/review skills. Prove implemented behavior with domain, PostgreSQL integration and browser tests appropriate to risk. Cover last-room and linked-resource races; multi-night fragmentation; duplicate/out-of-order OTA events; failed amendments; expired-hold capture; stale price preview; group pickup; maintenance/cancellation interactions; checkout before audit; repeated/interrupted close; concurrent close inputs; balanced ledger; same-type add-ons; tenant isolation; overnight attendance; task replay; consent and import reconciliation.

Run type checks, lint/build and applicable tests. Inspect the running product at desktop and mobile widths. Review accessibility, visual hierarchy, density and meaningful failure states. Fix confirmed defects within scope and record exact verification evidence. Use available independent reviewers where useful; reconcile their findings against actual code and requirements.

Deliver runnable source, migrations, synthetic seed data, local commands, environment template, design tokens/components, provider simulator documentation, API contracts, decisions, requirement status and verification evidence. Identify remaining external dependencies and distinguish local, sandbox and production readiness. Never represent passing a test adapter as certification of a live integration.

Start now: read the reference documents and repository instructions, discover available skills, summarize the chosen skill routing and implementation slices briefly, then proceed with the first slice. I want an operationally sound, visually coherent product with verified progress through the approved scope.

<!-- END CLAUDE CODE PROMPT -->

## Resume prompt

```text
Continue StayOps from the existing repository. Read applicable CLAUDE.md/rules, docs/HANDOFF.md, IMPLEMENTATION_STATUS.md and docs/SKILL_USAGE.md, then the PRD/TRD sections relevant to the next slice. Re-discover the available relevant Claude skills. Verify current code and the last recorded result, then execute the next dependency-ready approved slice. Preserve the full F01–F17 roadmap and TRD invariants, update evidence, and continue independent work around unavailable external integrations. Avoid repeating completed discovery or rebuilding working components.
```

## Skill discovery note

This handoff was prepared after inspecting skill-file locations on the originating machine, not the active skill registry of a future Claude Code session. Personal skill files and cached plugin versions can differ from enabled runtime capabilities. Claude's official documentation describes personal/project/plugin skills and their invocation controls, and project context through CLAUDE.md. [Skills documentation](https://code.claude.com/docs/en/skills), [project context documentation](https://code.claude.com/docs/en/memory).
