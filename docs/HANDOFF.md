# StayOps handoff

Keep this short. Update it before ending a session or when context is about to compact.

## Current milestone

P0 loop and most of P1 are built on synthetic data, with screens. Security hardening is done for everything that needs no outside account: credentials rotated, OIDC adapter, MFA enforcement, revocable sessions, rate limits, CSP. See `docs/security/2026-11-02-release-readiness.md` for what is proven and what still blocks staging.

## Next

1. Onboarding screens and room-list import (F01). Today a property can only be configured through services and the seed.
2. Comparisons and scheduled delivery in reports (F13), accountant export (F11), split folios (F09).
3. The blockers in `docs/security/2026-11-02-release-readiness.md`, first of all choosing an identity provider, a hosting platform and a payment gateway.

## Commands

```bash
npm run secrets:init
npm run infra:up
npm run db:reset
npm run db:seed
npm test
npm run typecheck
npm run dev
npx playwright test
npm run db:restore-drill
```

Node 24 is required. `npm run secrets:init` creates `.env` with random values. Tests read it, and create and migrate their own `stayops_test` database. Reseed before a full browser run, because those tests change data and close a day. That run needs `RATE_LIMIT_SCALE=100` on the API, because one machine makes all the requests.

Everything listens on loopback. Keep `next dev` on `-H localhost`: `-H 127.0.0.1` breaks hot reload and stalls the first load of a route when the browser uses `localhost`. `next dev` writes an `AGENTS.md` next to the app, which git ignores.

GitHub Actions runs all of the above on each push and pull request, against throwaway services on the runner: see `docs/CI.md`.

The demo database holds test bookings from the 2 November verification, listed in `docs/verification/2026-11-02-end-to-end.md`. Reseed for a clean demo.

## Decisions

See `docs/decisions/`. Notable: sessions are server-side and revocable (ADR 0005); `packages/services` holds transactional domain logic shared by API and worker; `withTenant` is the only way application code reaches tenant data; the close fence is a row lock on `property_close_state`; every cash movement goes through a shift (ADR 0004).

## Unresolved

- The repository is private at `github.com/Wealthysaptamesh/stayops`. Pushing, and committing further work, needs the owner's go-ahead.
- `DIAMOND_LIVING_DELIVERABLES/` is deliberately ignored by git because it holds client pricing.
- Tax rules in seed and fixtures are labelled synthetic and must be replaced by accountant-approved rules.
- `DIAMOND_LIVING_DELIVERABLES/` is a separate earlier proposal with different scope and pricing. It does not govern this build.
- Migration files `0002` to `0006` were created or regenerated during this build and have only ever run on local databases. Treat them as final from the first shared deployment on.
