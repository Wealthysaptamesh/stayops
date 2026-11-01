# ADR 0001: Transactional domain logic lives in `packages/services`

**Status:** accepted, 31 October 2026

The TRD lists `packages/domain` for money, dates and state, and `packages/db` for migrations and repositories. Reservation, ledger and close logic needs database transactions, and the API, worker and seed all have to call it. It belongs in neither of those packages, and duplicating it per app would split the source of truth.

**Decision:** add `packages/services`, which depends on `domain`, `db` and `adapters`. NestJS controllers stay thin. `packages/domain` stays pure and has no database dependency.

**Consequence:** the backend module boundaries from the TRD become folders and files in this package rather than Nest modules. Nest handles routing, authorization and validation only.
