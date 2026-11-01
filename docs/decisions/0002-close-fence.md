# ADR 0002: Close fence is a shared row lock plus an append-only change log

**Status:** accepted, 31 October 2026

The TRD requires that inputs changing during close cannot slip into a finalized snapshot, and describes locking a posting/input-version record.

A counter row updated by every mutator would serialize all reservation and payment writes per property, and two mutators upgrading a shared lock would deadlock.

**Decision:**

- Every mutator takes `FOR SHARE` on `property_close_state` first. Mutators do not block each other.
- Mutators that affect the open date insert into append-only `close_input_changes`. The watermark is `MAX(id)`.
- Finalization takes `FOR UPDATE` on the same row, which waits for every in-flight mutator to commit. It then compares the watermark, and if unchanged writes the snapshot and advances the date.
- If the watermark moved, finalization writes nothing. The run reconciles the delta and retries, up to a bounded number of passes.
- A mutator that waited behind a finalization re-reads the new business date, so its work lands in the next open period.

**Consequence:** lock order everywhere is fence, then reservation or folio, then inventory.
