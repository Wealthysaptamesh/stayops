# StayOps handoff

Keep this short. Update it before ending a session or when context is about to compact.

## Current milestone

P0 loop and most of P1 are built on synthetic data, with screens. An independent review found 15 issues, all now fixed test-first or written down as known gaps. See `IMPLEMENTATION_STATUS.md` and `docs/VERIFICATION.md`.

## Next

1. Onboarding screens and room-list import (F01). Today a property can only be configured through services and the seed.
2. Comparisons and scheduled delivery in reports (F13), accountant export (F11), split folios (F09).
3. The known gaps listed in `IMPLEMENTATION_STATUS.md`, especially row security under a non-superuser owner.

## Commands

```bash
npm run infra:up
npm run db:reset
npm run db:seed
npm test
npm run typecheck
npm run dev
npx playwright test
npm run db:restore-drill
```

Node 24 is required. Copy `.env.example` to `.env` first. Tests create and migrate their own `stayops_test` database. Reseed before a full browser run, because those tests change data and close a day.

## Decisions

See `docs/decisions/`. Notable: `packages/services` holds transactional domain logic shared by API and worker; `withTenant` is the only way application code reaches tenant data; the close fence is a row lock on `property_close_state`; every cash movement goes through a shift (ADR 0004).

## Unresolved

- The repository has no remote. Pushing, and committing further work, needs the owner's go-ahead.
- `DIAMOND_LIVING_DELIVERABLES/` is deliberately ignored by git because it holds client pricing.
- Tax rules in seed and fixtures are labelled synthetic and must be replaced by accountant-approved rules.
- `DIAMOND_LIVING_DELIVERABLES/` is a separate earlier proposal with different scope and pricing. It does not govern this build.
- Migration files `0002` to `0004` were regenerated during this build and have only ever run on local databases. Treat them as final from the first shared deployment on.
