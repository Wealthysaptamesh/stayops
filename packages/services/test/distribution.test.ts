import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedChannelAdapter } from '@stayops/adapters';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import {
  activateConnection,
  addChannelMapping,
  createConnection,
  getConnectionHealth,
  ingestChannelEvent,
  listExceptions,
  listPublications,
  processOutbox,
  dispatchPublications,
  queueAvailability,
  queueRates,
  resolveException,
  retryPublication,
} from '../src/distribution';
import { addLinkedProduct } from '../src/inventory/linked';
import { getRoomTypeAvailability, reconcileInventory } from '../src/inventory/availability';
import { cancelReservation, createReservation, getReservation } from '../src/reservations';
import { getCloseChecks } from '../src/day-close';
import { commitBulkRates, previewBulkRates } from '../src/pricing/bulk';
import { withTenant, schema } from '@stayops/db';
import { eq } from 'drizzle-orm';

afterAll(closeTestDb);

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

async function connected(h: TestHotel) {
  const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Simulated OTA' });
  await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'EXT-STD', externalRateId: 'EXT-BAR' });
  await activateConnection(h.ctx, c.id);
  return c.id;
}

const event = (connectionId: string, externalReservationId: string, sourceRevision: number, kind: 'new' | 'modified' | 'cancelled', overrides: Record<string, unknown> = {}) => ({
  connectionId,
  eventKey: randomUUID(),
  externalReservationId,
  sourceRevision,
  kind,
  stay: { externalRoomId: 'EXT-STD', externalRateId: 'EXT-BAR', checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 2, children: 0, guestName: 'OTA Guest', nightlyMinor: 280_000 },
  ...overrides,
});

const reservationFor = async (h: TestHotel, connectionId: string, externalRef: string) =>
  withTenant(h.ctx.db, h.tenantId, async (tx) => {
    const rows = await tx.select().from(schema.reservations).where(eq(schema.reservations.externalRef, externalRef));
    return rows.filter((r) => r.connectionId === connectionId);
  });

describe('connection setup', () => {
  it('cannot go live without a completed mapping', async () => {
    const h = await makeHotel();
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
    await expect(code(activateConnection(h.ctx, c.id))).resolves.toBe('mapping_required');
    expect((await getConnectionHealth(h.ctx, h.propertyId))[0]).toMatchObject({ state: 'mapping_required', simulated: true });
  });

  it('keeps rooms used by linked combinations out of pooled mappings', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'SUITE', name: 'Suite', kind: 'fixed_combination', roomIds: h.roomTypes.STD!.roomIds });
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
    await expect(
      code(addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'X', externalRateId: 'Y' })),
    ).resolves.toBe('linked_rooms_not_mappable');
  });
});

describe('linked inventory and pooled channels', () => {
  it('refuses to link rooms that are already sold through a pooled channel mapping', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await connected(h);
    await expect(
      code(addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'SUITE', name: 'Suite', kind: 'fixed_combination', roomIds: h.roomTypes.STD!.roomIds })),
    ).resolves.toBe('invalid_linked_product');
  });
});

describe('T04 duplicate and out-of-order revisions', () => {
  it('a duplicate delivery creates one reservation', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    const e = event(c, 'BK-1', 1, 'new');
    await ingestChannelEvent(h.ctx, e);
    await ingestChannelEvent(h.ctx, e);
    expect(await reservationFor(h, c, 'BK-1')).toHaveLength(1);
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.committed).toBe(1);
  });

  it('an older revision arriving late cannot revert a newer one', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'BK-2', 2, 'modified', { stay: { ...event(c, '', 0, 'new').stay, checkIn: '2026-11-20', checkOut: '2026-11-22' } }));
    const late = await ingestChannelEvent(h.ctx, event(c, 'BK-2', 1, 'new'));
    expect(late.status).toBe('stale');
    const [r] = await reservationFor(h, c, 'BK-2');
    const d = await getReservation(h.ctx, r!.id);
    expect(d.items[0]).toMatchObject({ checkIn: '2026-11-20', checkOut: '2026-11-22' });
  });

  it('a stale modification cannot resurrect a cancelled reservation', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'BK-3', 1, 'new'));
    await ingestChannelEvent(h.ctx, event(c, 'BK-3', 3, 'cancelled'));
    await ingestChannelEvent(h.ctx, event(c, 'BK-3', 2, 'modified'));
    const [r] = await reservationFor(h, c, 'BK-3');
    expect(r!.status).toBe('cancelled');
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.committed).toBe(0);
  });

  it('a cancellation arriving first leaves a tombstone that blocks the later new event', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'BK-4', 2, 'cancelled'));
    await ingestChannelEvent(h.ctx, event(c, 'BK-4', 1, 'new'));
    const [r] = await reservationFor(h, c, 'BK-4');
    expect(r!.status).toBe('cancelled');
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.committed).toBe(0);
  });

  it('rejects an event for an unmapped room rather than guessing', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    const e = event(c, 'BK-5', 1, 'new', { stay: { ...event(c, '', 0, 'new').stay, externalRoomId: 'UNKNOWN' } });
    const result = await ingestChannelEvent(h.ctx, e);
    expect(result.status).toBe('failed');
    expect(await reservationFor(h, c, 'BK-5')).toHaveLength(0);
  });

  it('uses the source price and marks OTA as the payer', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'BK-6', 1, 'new'));
    const [r] = await reservationFor(h, c, 'BK-6');
    const d = await getReservation(h.ctx, r!.id);
    expect(d).toMatchObject({ source: 'ota', payerType: 'ota' });
    expect(d.items[0]!.schedule[0]!.baseMinor).toBe(280_000);
  });
});

describe('T05 external oversale', () => {
  it('retains both source reservations and surfaces one allocation case', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'A', 1, 'new'));
    await ingestChannelEvent(h.ctx, event(c, 'B', 1, 'new'));
    const [a] = await reservationFor(h, c, 'A');
    const [b] = await reservationFor(h, c, 'B');
    expect(a).toMatchObject({ status: 'confirmed', allocationStatus: 'allocated' });
    expect(b).toMatchObject({ status: 'confirmed', allocationStatus: 'unallocated' });
    const open = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: 'oversale', reservationId: b!.id });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
    expect((await getCloseChecks(h.ctx, h.propertyId)).find((x) => x.code === 'open_allocation_exceptions')?.count).toBe(1);
  });

  it('allocates once a room frees up and closes the case', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'A', 1, 'new'));
    await ingestChannelEvent(h.ctx, event(c, 'B', 1, 'new'));
    const [a] = await reservationFor(h, c, 'A');
    await cancelReservation(h.ctx, { reservationId: a!.id, expectedVersion: a!.version, reason: 'Guest moved to sister hotel' });
    const [ex] = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    await resolveException(h.ctx, { exceptionId: ex!.id, action: 'allocate', note: 'Room released' });
    const [b] = await reservationFor(h, c, 'B');
    expect(b!.allocationStatus).toBe('allocated');
    expect(await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' })).toHaveLength(0);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('an unallocated reservation cannot be checked in', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'A', 1, 'new', { stay: { ...event(c, '', 0, 'new').stay, checkIn: '2026-11-02', checkOut: '2026-11-03' } }));
    await ingestChannelEvent(h.ctx, event(c, 'B', 1, 'new', { stay: { ...event(c, '', 0, 'new').stay, checkIn: '2026-11-02', checkOut: '2026-11-03' } }));
    const [b] = await reservationFor(h, c, 'B');
    const { checkIn } = await import('../src/stay');
    await expect(code(checkIn(h.ctx, { reservationId: b!.id, expectedVersion: b!.version, canOverride: true, overrideReason: 'x' }))).resolves.toBe('not_allocated');
  });
});

describe('T21 amendment that cannot allocate', () => {
  async function conflict() {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'M', 1, 'new'));
    // Another guest takes the night the amendment wants.
    const blocker = await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'phone',
      guest: { fullName: 'Direct Guest' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-12', checkOut: '2026-11-14', adults: 1, children: 0 }],
      idempotencyKey: key(),
    });
    await ingestChannelEvent(h.ctx, event(c, 'M', 2, 'modified', { stay: { ...event(c, '', 0, 'new').stay, checkIn: '2026-11-10', checkOut: '2026-11-13' } }));
    const [r] = await reservationFor(h, c, 'M');
    return { h, c, r: r!, blocker };
  }

  it('keeps the requested revision and protects the prior claims visibly', async () => {
    const { h, r } = await conflict();
    expect(r.allocationStatus).toBe('amendment_allocation_conflict');
    expect(r.sourceRevision).toBe(2);
    const d = await getReservation(h.ctx, r.id);
    expect(d.items[0]).toMatchObject({ checkIn: '2026-11-10', checkOut: '2026-11-12', requestedCheckIn: '2026-11-10', requestedCheckOut: '2026-11-13' });
    const rows = await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-12');
    expect(rows.map((x) => x.committed)).toEqual([1, 1]);
    const open = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    expect(open[0]).toMatchObject({ kind: 'amendment_conflict', reservationId: r.id });
  });

  it('applies the request once the blocker is gone, releasing only obsolete claims', async () => {
    const { h, r, blocker } = await conflict();
    await cancelReservation(h.ctx, { reservationId: blocker.reservationId, expectedVersion: blocker.version, reason: 'Moved' });
    const [ex] = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    await resolveException(h.ctx, { exceptionId: ex!.id, action: 'allocate', note: 'Secured the extra night' });
    const d = await getReservation(h.ctx, r.id);
    expect(d).toMatchObject({ allocationStatus: 'allocated' });
    expect(d.items[0]).toMatchObject({ checkIn: '2026-11-10', checkOut: '2026-11-13', requestedCheckOut: null });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('refuses to apply while the blocker remains, and the case stays open', async () => {
    const { h } = await conflict();
    const [ex] = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    await expect(code(resolveException(h.ctx, { exceptionId: ex!.id, action: 'allocate', note: 'try' }))).resolves.toBe('inventory_conflict');
    expect(await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' })).toHaveLength(1);
  });

  it('a source-side reversal keeps the protected stay and closes the case', async () => {
    const { h, r } = await conflict();
    const [ex] = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    await resolveException(h.ctx, { exceptionId: ex!.id, action: 'keep_protected', note: 'OTA agreed to keep original dates' });
    const d = await getReservation(h.ctx, r.id);
    expect(d).toMatchObject({ allocationStatus: 'allocated' });
    expect(d.items[0]).toMatchObject({ checkOut: '2026-11-12', requestedCheckOut: null });
  });

  it('a resolution needs a note', async () => {
    const { h } = await conflict();
    const [ex] = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    await expect(code(resolveException(h.ctx, { exceptionId: ex!.id, action: 'keep_protected', note: ' ' }))).resolves.toBe('reason_required');
  });
});

describe('T24 pooled fragmentation', () => {
  it('reassigns flexible stays so the OTA stay gets one continuous room', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const c = await connected(h);
    const [r1, r2] = h.roomTypes.STD!.roomIds as [string, string];
    const mk = (roomId: string, checkIn: string, checkOut: string) =>
      createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Flex' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn, checkOut, adults: 1, children: 0, roomId, fixedAssignment: false }], idempotencyKey: key() });
    await mk(r1, '2026-11-10', '2026-11-12');
    await mk(r2, '2026-11-12', '2026-11-14');
    await ingestChannelEvent(h.ctx, event(c, 'F', 1, 'new', { stay: { ...event(c, '', 0, 'new').stay, checkIn: '2026-11-10', checkOut: '2026-11-14' } }));
    const [r] = await reservationFor(h, c, 'F');
    expect(r!.allocationStatus).toBe('allocated');
    expect(await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' })).toHaveLength(0);
  });

  it('preserves the source reservation, raises an exception and stop-sells when no continuous room exists', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const c = await connected(h);
    const [r1, r2] = h.roomTypes.STD!.roomIds as [string, string];
    const mk = (roomId: string, checkIn: string, checkOut: string) =>
      createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Fixed' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn, checkOut, adults: 1, children: 0, roomId, fixedAssignment: true }], idempotencyKey: key() });
    await mk(r1, '2026-11-10', '2026-11-12');
    await mk(r2, '2026-11-12', '2026-11-14');
    await ingestChannelEvent(h.ctx, event(c, 'G', 1, 'new', { stay: { ...event(c, '', 0, 'new').stay, checkIn: '2026-11-10', checkOut: '2026-11-14' } }));
    const [r] = await reservationFor(h, c, 'G');
    expect(r).toMatchObject({ status: 'confirmed', allocationStatus: 'unallocated' });
    const [ex] = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    expect(ex).toMatchObject({ kind: 'fragmentation' });
    await queueAvailability(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-14' });
    const adapter = new SimulatedChannelAdapter();
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    // One room is free each night, but the conservative policy stops sale until the case is resolved.
    expect(adapter.lastAvailability('EXT-STD', '2026-11-10')).toEqual({ available: 0, stopSell: true });
    expect(adapter.lastAvailability('EXT-STD', '2026-11-13')).toEqual({ available: 0, stopSell: true });
  });
});

describe('publications', () => {
  it('distinguishes queued, accepted and confirmed', async () => {
    const h = await makeHotel();
    await connected(h);
    await queueRates(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    expect((await listPublications(h.ctx, { propertyId: h.propertyId }))[0]).toMatchObject({ state: 'queued', kind: 'rates' });
    const accepting = new SimulatedChannelAdapter({ confirmsApplied: false });
    await dispatchPublications(h.ctx, h.propertyId, () => accepting);
    expect((await listPublications(h.ctx, { propertyId: h.propertyId }))[0]).toMatchObject({ state: 'accepted' });

    await queueRates(h.ctx, { propertyId: h.propertyId, from: '2026-11-11', to: '2026-11-12' });
    const confirming = new SimulatedChannelAdapter({ confirmsApplied: true });
    await dispatchPublications(h.ctx, h.propertyId, () => confirming);
    const states = (await listPublications(h.ctx, { propertyId: h.propertyId })).map((p) => p.state).sort();
    expect(states).toEqual(['accepted', 'confirmed']);
  });

  it('keeps the values a provider refused visible on an update it otherwise accepted', async () => {
    const h = await makeHotel();
    await connected(h);
    await queueRates(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    const partial = new SimulatedChannelAdapter({ confirmsApplied: false });
    partial.publishRates = async () => ({ state: 'accepted', warnings: ['2026-11-10: rate must be greater than 0'] });
    await dispatchPublications(h.ctx, h.propertyId, () => partial);
    expect((await listPublications(h.ctx, { propertyId: h.propertyId }))[0]).toMatchObject({ state: 'accepted', lastError: 'Accepted, but the provider refused: 2026-11-10: rate must be greater than 0' });
    expect((await getConnectionHealth(h.ctx, h.propertyId))[0]).toMatchObject({ state: 'live' });
  });

  it('records a failure with its error, marks the connection degraded and retries only that one', async () => {
    const h = await makeHotel();
    await connected(h);
    await queueRates(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    const adapter = new SimulatedChannelAdapter();
    adapter.failNext('Provider timeout');
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    const [failed] = await listPublications(h.ctx, { propertyId: h.propertyId });
    expect(failed).toMatchObject({ state: 'failed', lastError: 'Provider timeout', attempts: 1 });
    expect((await getConnectionHealth(h.ctx, h.propertyId))[0]).toMatchObject({ state: 'degraded', lastError: 'Provider timeout' });
    await retryPublication(h.ctx, failed!.id);
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    expect((await listPublications(h.ctx, { propertyId: h.propertyId }))[0]).toMatchObject({ state: 'confirmed', attempts: 2 });
    expect((await getConnectionHealth(h.ctx, h.propertyId))[0]!.state).toBe('live');
  });

  it('an unknown outcome is shown as unknown and not blindly replayed', async () => {
    const h = await makeHotel();
    await connected(h);
    await queueRates(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    const adapter = new SimulatedChannelAdapter();
    adapter.unknownNext();
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    expect((await listPublications(h.ctx, { propertyId: h.propertyId }))[0]).toMatchObject({ state: 'unknown' });
    const calls = adapter.publishCalls;
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    expect(adapter.publishCalls).toBe(calls);
  });

  it('a stale retry cannot overwrite a newer price: the newer desired state wins', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    await connected(h);
    const adapter = new SimulatedChannelAdapter();
    await queueRates(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    adapter.failNext('Provider timeout');
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    const [failed] = await listPublications(h.ctx, { propertyId: h.propertyId });

    const preview = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: { from: '2026-11-10', to: '2026-11-11' }, operation: { type: 'set', valueMinor: 350_000 } });
    await commitBulkRates(h.ctx, { batchId: preview.batchId, idempotencyKey: key() });
    await processOutbox(h.ctx, h.propertyId);
    await expect(code(retryPublication(h.ctx, failed!.id))).resolves.toBe('publication_superseded');
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    expect(adapter.lastRate('EXT-STD', 'EXT-BAR', '2026-11-10')).toBe(350_000);
  });

  it('availability publication counts physical rooms, never virtual listings', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await connected(h);
    await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'One' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }], idempotencyKey: key() });
    await processOutbox(h.ctx, h.propertyId);
    const adapter = new SimulatedChannelAdapter();
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    expect(adapter.lastAvailability('EXT-STD', '2026-11-10')).toEqual({ available: 1, stopSell: false });
  });

  it('processing the same outbox events twice queues nothing extra', async () => {
    const h = await makeHotel();
    await connected(h);
    await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'One' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }], idempotencyKey: key() });
    await processOutbox(h.ctx, h.propertyId);
    const first = (await listPublications(h.ctx, { propertyId: h.propertyId })).length;
    await processOutbox(h.ctx, h.propertyId);
    expect((await listPublications(h.ctx, { propertyId: h.propertyId })).length).toBe(first);
  });

  it('a paused connection publishes nothing', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    const { pauseConnection } = await import('../src/distribution');
    await pauseConnection(h.ctx, c);
    await queueRates(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    expect(await listPublications(h.ctx, { propertyId: h.propertyId })).toHaveLength(0);
  });
});
