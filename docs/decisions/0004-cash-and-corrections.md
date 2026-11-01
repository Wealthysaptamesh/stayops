# 0004: Cash runs through shifts, and corrections net against what they correct

Status: accepted, 1 November 2026. Came out of the independent review.

## Context

The ledger's cash account and a cashier's drawer count have to agree, or a shift review posts a false shortage on top of a real outflow and cash is credited twice. Separately, a reversal of an unpaid charge was freeing money paid on a different charge, which allowed a refund that left the bill short.

## Decisions

**Every cash movement in or out of account 1000 belongs to a shift.** Receipts and refunds already did. A cash expense or cash bill payment now needs the person's open shift and is linked to it, and expected cash subtracts it. An expense counts from when it is created, not approved, because the money left the drawer then; rejecting it brings it back. This means an accountant paying a supplier in cash must open a shift. A hotel paying from a separate safe would need a safe drawer modelled as its own shift, which is not built.

**A payout is an expense.** It needs a reason and a reviewer's permission, and it posts Dr 5100, Cr 1000. A safe drop stays ledger-neutral, since the safe is still the hotel's cash.

**A correction nets against its own charge first.** Allocation works on a charge and its corrections together. Releases run before allocations, so money freed anywhere can pay anything still open.

**Operational profit reads expense accounts in the ledger**, so every route to an expense counts and a stock purchase does not. **Collections count what reached the bank**, so a settlement counts net of commission, not the bills it cleared.

**A guest in house, or promised a room, never moves automatically** (TRD 5.2). A date change either keeps their room or fails. The allocator locks a stay before moving it, and treats one locked by someone else as not movable rather than waiting.

## Consequences

Some rare concurrent room moves now fail with a clear conflict instead of waiting. That is the safer side: the person retries, and a stay being checked in is never moved from under the desk.

Cost of goods used is still not posted when stock is issued. See known gaps in `IMPLEMENTATION_STATUS.md`.
