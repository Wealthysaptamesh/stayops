# StayOps Build Plan

> Executed natively in one session per the owner's instruction to proceed without a plan-review pause. Spec: `docs/source/02-Product-Requirements-PRD.md`, `docs/source/03-Technical-Requirements-TRD.md`.

**Goal:** A runnable, verified hotel operations product, starting with the P0 operating loop and progressing through documented milestones.

**Architecture:** Modular monolith. Transactional PostgreSQL with forced row security under a non-owner role. NestJS API and a separate worker share one domain-services package. Next.js manager app and hotel website. Adapters with labelled simulators stand in for OTA and payment providers.

**Tech stack:** Node 24, TypeScript 6, npm workspaces, PostgreSQL 17, Drizzle, NestJS 12, Next.js 16, React 19, Tailwind 4, Vitest 5, Playwright, BullMQ/Redis.

## Global constraints

- Tenant and property authorization on the server, in reports, workers, files and public routing.
- Departure date exclusive. Every physical room-night claim goes through one allocator.
- Money in integer minor units. Posted journals balance and never change.
- No hardcoded GST rates. Rates are effective-dated configuration, seeded as labelled synthetic data.
- Production deployment, real guest charges, live channel publication and real outbound messages need separate authorization.
- A passing simulator is never represented as a certified live integration.

## Review focus

Failure modes the spec implies that no acceptance line spells out, each pinned by a test in the owning slice:

1. Stale pooled connection keeping an old tenant context: `set_config` is transaction-local and `app_current_tenant()` treats empty as null (`rls.test.ts`).
2. Guest checks out after midnight before the audit has run: departure derives from the cutover-aware date, not the open business date (`checkout.test.ts`).
3. Two clerks act on the same folio while checkout computes the final balance: folio row lock plus version check (`checkout.test.ts`).
4. Reservation edited between close validation and finalization: fence plus watermark revalidation (`day-close.test.ts`).
5. Reusing an idempotency key with a different body must fail rather than return the earlier result (`reservations.test.ts`).

## Slices

| # | Slice | PRD | TRD tests | State |
|---|---|---|---|---|
| 0 | Monorepo, schema, row security, ledger triggers | F17 | T13 (partial) | see `IMPLEMENTATION_STATUS.md` |
| 1 | Inventory allocator, holds, maintenance, reservations, quotes | F02, F03, F08 | T01, T03, T09 | |
| 2 | Linked inventory | F07 | T02 | |
| 3 | Folios, ledger, tax, payments, shifts, refunds | F09, F11 | T06, T12 | |
| 4 | Check-in, checkout, housekeeping | F02, F14 | T14, T22 | |
| 5 | Day close and reports | F12, F13 | T11, T23 | |
| 6 | Bulk rates and honest pricing rules | F05, F06 | T08, T17 | |
| 7 | OTA simulator, publications, intake, exceptions | F04 | T04, T05, T21, T24 | |
| 8 | Website booking and payment saga | F16 | T07, T16 | |
| 9 | NestJS API, worker, identity simulator, seed | F01, F17 | T13 | |
| 10 | Manager web and staff views | Section 3 | T19 | |
| 11 | Hotel website UI | F16 | T16 | |
| 12 | P1: groups, stock, purchases, attendance, settlements | F02, F08, F10, F11, F15 | T10, T15 | |
