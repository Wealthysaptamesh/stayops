# StayOps

Hotel operations SaaS for independent Indian hotels with 10–100 rooms. Working name, not a cleared brand.

## Read first

- `docs/HANDOFF.md`: current milestone, commands, next steps.
- `IMPLEMENTATION_STATUS.md`: requirement status with evidence.
- `docs/source/02-Product-Requirements-PRD.md`, `docs/source/03-Technical-Requirements-TRD.md`: the specification. Do not edit source documents.
- `docs/decisions/`: architecture decisions and deviations.

`DIAMOND_LIVING_DELIVERABLES/` is a separate earlier proposal. It does not govern this build.

## Rules that are easy to break

- Application code connects as `stayops_app`, never the owner role. All tenant work goes through `withTenant`.
- Every room-night claim goes through `packages/services/src/inventory/allocator.ts`. Departure date is exclusive.
- Money is integer minor units. Journals, charges, payments and allocations are append-only: correct them with reversals.
- Tax rates live only in configuration. Never hardcode a GST percentage.
- Cash into or out of the cash account goes through a shift, so the drawer count and the ledger agree (ADR 0004).
- A guest in house or promised a room is never moved automatically. Keep their room or fail.
- Check any ID from a request belongs to the property. A sister hotel in the same tenant must look like not found.
- `SELECT ... FOR UPDATE` needs UPDATE rights, which append-only tables do not grant. Use an advisory lock there.
- Take the close fence first in any transaction that changes reservations or money (`close-fence.ts`), then folio or reservation locks, then inventory locks.
- `packages/*` export TypeScript directly. NestJS uses explicit `@Inject()` because tsx does not emit decorator metadata.
- Simulators must stay labelled. Passing a simulator is not certification of a live integration.
- Production deployment, real charges, live channel publication and real outbound messages need the owner's separate authorization.

## Commands

```bash
npm run infra:up
npm run db:reset
npm run db:seed
npm test
npm run typecheck
npm run dev
```
