# StayOps

One calm workspace for bookings, rooms, revenue and the daily close. A hotel operations product for independent Indian hotels with 10–100 rooms. StayOps is a working name, not a cleared brand.

**This is a local build on synthetic data.** No real guest, hotel, OTA or payment provider is involved. See [IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md) for exactly what exists.

## Run it

Needs Node 24 and Docker.

```bash
npm run secrets:init
npm install
npm run infra:up
npm run db:reset
npm run db:seed
npm run dev
```

| App | Address |
|---|---|
| Manager and staff app | http://localhost:3000 |
| Hotel website | http://localhost:3001 |
| Second tenant's website | http://neem.localhost:3001 |
| API | http://localhost:4000 |

Sign in at http://localhost:3000/sign-in by choosing a demonstration account. Identity is simulated locally, so there is no password. This picker does not exist in a production build or off this machine. Real sign-in uses an OIDC provider: see [ADR 0005](docs/decisions/0005-identity-and-sessions.md) and [docs/SECRETS.md](docs/SECRETS.md).

The seed creates the business date from today's date in India. Run `npm run db:reset && npm run db:seed` to start again.

## What is in the demonstration hotel

The Saffron Courtyard, 24 rooms, INR, Asia/Kolkata. Fourteen days of history were produced by running the real services one business day at a time, ending in real day closes, so every figure traces to persisted records. It includes reservations from several sources, an unpaid corporate balance, an OTA receivable, a dirty room due for arrival, a room out of order, an unconfirmed channel update, an external oversale, a cash shift variance and a linked-room fixture on the terrace floor. Neem Tree Residency is a second tenant for isolation checks.

## Layout

```text
apps/manager-web     authenticated manager and staff experience
apps/hotel-web       tenant-branded public sites and booking flow
apps/api             NestJS domain API and public booking endpoints
apps/worker          outbox, publications, inbound events, notifications
packages/domain      money, dates, tax, state machines, permissions, pricing rules
packages/services    transactional domain logic shared by API, worker and seed
packages/db          schema, migrations, row security, tenant context
packages/contracts   request validation and shared constants
packages/adapters    channel and payment interfaces with labelled simulators
packages/ui          design tokens and accessible components
packages/seed        synthetic demonstration data
e2e                  browser tests
docs                 source specification, decisions, handoff, verification
```

## Check it

```bash
npm test
npm run typecheck
npm run lint
npm run db:reset
npm run db:seed
npm run test:e2e
```

Tests create their own `stayops_test` database. Browser tests need `npm run dev` running and change the data, so reseed between runs.

## Before this can touch a real hotel

Production deployment, real guest charges, live channel publication and real outbound messages all need separate authorization, and these need to exist first: a contracted connectivity provider, hotel-owned merchant accounts, accountant-approved tax rules, a managed identity provider with MFA, a restore drill, staging, monitoring and staffed support. Passing the simulators here says nothing about certification with any real provider.
