import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedChannelAdapter, SimulatedPaymentGateway } from '@stayops/adapters';
import { schema, withTenant } from '@stayops/db';
import { eq } from 'drizzle-orm';
import { closeTestDb, key, makeHotel, makeSister, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { processReceivedChannelEvents } from '../src/access';
import {
  activateConnection,
  addChannelMapping,
  createConnection,
  dispatchPublications,
  ingestChannelEvent,
  listExceptions,
  listPublications,
  pauseConnection,
  processOutbox,
  queueAvailability,
  receiveChannelEvent,
  resolveException,
} from '../src/distribution';
import { createHold, sweepAllExpiredHolds } from '../src/inventory/holds';
import { getRoomTypeAvailability, reconcileInventory } from '../src/inventory/availability';
import { createQuote } from '../src/quotes';
import { cancelReservation, createReservation, getReservation } from '../src/reservations';
import { checkIn } from '../src/stay';
import { handlePaymentEvent, startDirectBooking } from '../src/website/booking';
import { createSite } from '../src/website/sites';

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

async function connected(h: TestHotel, types: string[] = ['STD']) {
  const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
  for (const t of types) await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes[t]!.id, ratePlanId: h.planId, productId: h.roomTypes[t]!.productId, externalRoomId: t, externalRateId: 'P' });
  await activateConnection(h.ctx, c.id);
  return c.id;
}

const stay = (overrides: Record<string, unknown> = {}) => ({ externalRoomId: 'STD', externalRateId: 'P', checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 1, children: 0, guestName: 'OTA Guest', nightlyMinor: 400_000, ...overrides });

const event = (connectionId: string, externalReservationId: string, sourceRevision: number, kind: 'new' | 'modified' | 'cancelled', overrides: Record<string, unknown> = {}) => ({ connectionId, eventKey: key(), externalReservationId, sourceRevision, kind, stay: stay(overrides) });

const reservationFor = async (h: TestHotel, externalRef: string) => {
  const [r] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select().from(schema.reservations).where(eq(schema.reservations.externalRef, externalRef)));
  return getReservation(h.ctx, r!.id);
};

const openKinds = async (h: TestHotel) => (await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' })).map((e) => e.kind);

describe('a bad event stays visible and does not block other work', () => {
  it('an event that cannot be applied fails with an exception, and the next event still lands', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    const bad = await receiveChannelEvent(h.ctx, event(c, 'BAD-1', 1, 'new', { checkOut: '2026-11-10' }));
    const good = await receiveChannelEvent(h.ctx, event(c, 'GOOD-1', 1, 'new'));
    await processReceivedChannelEvents(h.ctx, h.propertyId);
    const [badRow] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, bad.eventId)));
    expect(badRow!.status).toBe('failed');
    expect(await openKinds(h)).toEqual(['intake_failed']);
    const [goodRow] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, good.eventId)));
    expect(goodRow!.status).toBe('processed');
  });

  it('a booking with no mapping opens an exception and lands once a person fixes the mapping and retries', async () => {
    const h = await makeHotel({ rooms: { STD: 1, DLX: 1 } });
    const c = await connected(h);
    const result = await ingestChannelEvent(h.ctx, event(c, 'NOMAP-1', 1, 'new', { externalRoomId: 'DLX' }));
    expect(result.status).toBe('failed');
    const [exception] = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    expect(exception!.kind).toBe('intake_failed');
    expect(exception!.detail).toMatchObject({ externalRef: 'NOMAP-1', guest: 'OTA Guest' });

    await addChannelMapping(h.ctx, { connectionId: c, roomTypeId: h.roomTypes.DLX!.id, ratePlanId: h.planId, productId: h.roomTypes.DLX!.productId, externalRoomId: 'DLX', externalRateId: 'P' });
    await resolveException(h.ctx, { exceptionId: exception!.id, action: 'retry_event', note: 'Mapped Deluxe' });
    await processReceivedChannelEvents(h.ctx, h.propertyId);
    expect((await reservationFor(h, 'NOMAP-1')).items[0]!.productId).toBe(h.roomTypes.DLX!.productId);
    expect(await openKinds(h)).toEqual([]);
  });

  it('a cancellation still applies after the room mapping was changed', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'REMAP-1', 1, 'new'));
    await testAdmin().query(`DELETE FROM channel_mappings WHERE connection_id = $1`, [c]);
    await expect(ingestChannelEvent(h.ctx, event(c, 'REMAP-1', 2, 'cancelled'))).resolves.toMatchObject({ status: 'processed' });
    expect((await reservationFor(h, 'REMAP-1')).status).toBe('cancelled');
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.committed).toBe(0);
  });

  it('a source cancelling a guest already in house reaches a person', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'INHOUSE-1', 1, 'new', { checkIn: '2026-11-02', checkOut: '2026-11-04' }));
    const r = await reservationFor(h, 'INHOUSE-1');
    await checkIn(h.ctx, { reservationId: r.id, expectedVersion: r.version, canOverride: false });
    await expect(ingestChannelEvent(h.ctx, event(c, 'INHOUSE-1', 2, 'cancelled', { checkIn: '2026-11-02', checkOut: '2026-11-04' }))).resolves.toMatchObject({ status: 'failed' });
    expect(await openKinds(h)).toEqual(['intake_failed']);
  });
});

describe('an amendment applies everything the source changed', () => {
  const lines = async (h: TestHotel, ref: string) => (await reservationFor(h, ref)).items[0]!.schedule.filter((s) => s.status !== 'cancelled');

  it('a new price on the same dates replaces the unposted nights', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'PRICE-1', 1, 'new'));
    await ingestChannelEvent(h.ctx, event(c, 'PRICE-1', 2, 'modified', { nightlyMinor: 500_000 }));
    expect((await lines(h, 'PRICE-1')).map((l) => l.netMinor)).toEqual([500_000, 500_000]);
    const r = await reservationFor(h, 'PRICE-1');
    expect(r.bookedTotalMinor).toBe((await lines(h, 'PRICE-1')).reduce((s, l) => s + l.grossMinor, 0));
  });

  it('a date change reprices kept nights as well as added ones', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'DATES-1', 1, 'new'));
    await ingestChannelEvent(h.ctx, event(c, 'DATES-1', 2, 'modified', { checkOut: '2026-11-13', nightlyMinor: 500_000 }));
    expect((await lines(h, 'DATES-1')).map((l) => l.netMinor)).toEqual([500_000, 500_000, 500_000]);
  });

  it('a new room type moves the claim to that type', async () => {
    const h = await makeHotel({ rooms: { STD: 1, DLX: 1 } });
    const c = await connected(h, ['STD', 'DLX']);
    await ingestChannelEvent(h.ctx, event(c, 'TYPE-1', 1, 'new'));
    await ingestChannelEvent(h.ctx, event(c, 'TYPE-1', 2, 'modified', { externalRoomId: 'DLX', nightlyMinor: 600_000 }));
    const r = await reservationFor(h, 'TYPE-1');
    expect(r.items[0]!.productId).toBe(h.roomTypes.DLX!.productId);
    expect(r.items[0]!.roomTypeId).toBe(h.roomTypes.DLX!.id);
    expect(r.items[0]!.rooms.map((x) => x.id)).toEqual(h.roomTypes.DLX!.roomIds);
    const availability = await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11');
    expect(availability.find((a) => a.roomTypeId === h.roomTypes.STD!.id)!.committed).toBe(0);
    expect(availability.find((a) => a.roomTypeId === h.roomTypes.DLX!.id)!.committed).toBe(1);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('a room type with no space keeps the old room protected and resolves onto the new type later', async () => {
    const h = await makeHotel({ rooms: { STD: 1, DLX: 1 } });
    const c = await connected(h, ['STD', 'DLX']);
    const blocker = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Blocker' }, items: [{ productId: h.roomTypes.DLX!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 1, children: 0 }], idempotencyKey: key() });
    await ingestChannelEvent(h.ctx, event(c, 'TYPE-2', 1, 'new'));
    await ingestChannelEvent(h.ctx, event(c, 'TYPE-2', 2, 'modified', { externalRoomId: 'DLX', nightlyMinor: 600_000 }));
    const conflicted = await reservationFor(h, 'TYPE-2');
    expect(conflicted.allocationStatus).toBe('amendment_allocation_conflict');
    expect(conflicted.items[0]!.productId).toBe(h.roomTypes.STD!.productId);
    const [exception] = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    await cancelReservation(h.ctx, { reservationId: blocker.reservationId, expectedVersion: blocker.version, reason: 'Freed' });
    await resolveException(h.ctx, { exceptionId: exception!.id, action: 'allocate', note: 'Deluxe is free now' });
    const resolved = await reservationFor(h, 'TYPE-2');
    expect(resolved.allocationStatus).toBe('allocated');
    expect(resolved.items[0]!.productId).toBe(h.roomTypes.DLX!.productId);
    expect(resolved.items[0]!.schedule.map((l) => l.netMinor)).toEqual([600_000, 600_000]);
  });

  it('a corrected guest name is applied', async () => {
    const h = await makeHotel();
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'NAME-1', 1, 'new'));
    await ingestChannelEvent(h.ctx, event(c, 'NAME-1', 2, 'modified', { guestName: 'Corrected Name' }));
    expect((await reservationFor(h, 'NAME-1')).guest.fullName).toBe('Corrected Name');
  });
});

describe('resolving an exception checks the current state', () => {
  const fullHouse = async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const c = await connected(h);
    const blocker = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Blocker' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 1, children: 0 }], idempotencyKey: key() });
    await ingestChannelEvent(h.ctx, event(c, 'OVER-1', 1, 'new'));
    const [exception] = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    return { h, c, blocker, exception: exception! };
  };

  it('a revision that secures a room closes the oversale case', async () => {
    const { h, c, exception } = await fullHouse();
    expect(exception.kind).toBe('oversale');
    await ingestChannelEvent(h.ctx, event(c, 'OVER-1', 2, 'modified', { checkIn: '2026-11-20', checkOut: '2026-11-21' }));
    expect((await reservationFor(h, 'OVER-1')).allocationStatus).toBe('allocated');
    expect(await openKinds(h)).toEqual([]);
  });

  it('allocate refuses a stay that already holds its room', async () => {
    const { h, blocker, exception } = await fullHouse();
    await cancelReservation(h.ctx, { reservationId: blocker.reservationId, expectedVersion: blocker.version, reason: 'Freed' });
    await resolveException(h.ctx, { exceptionId: exception.id, action: 'allocate', note: 'Room free' });
    const r = await reservationFor(h, 'OVER-1');
    expect(r.items[0]!.rooms).toHaveLength(1);
    await testAdmin().query(`UPDATE allocation_exceptions SET status = 'open' WHERE id = $1`, [exception.id]);
    await expect(code(resolveException(h.ctx, { exceptionId: exception.id, action: 'allocate', note: 'Again' }))).resolves.toBe('already_allocated');
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('cancelling a reservation at the desk closes its cases, so nothing can allocate a cancelled stay', async () => {
    const { h, exception } = await fullHouse();
    const r = await reservationFor(h, 'OVER-1');
    await cancelReservation(h.ctx, { reservationId: r.id, expectedVersion: r.version, reason: 'Guest called' });
    expect(await openKinds(h)).toEqual([]);
    await testAdmin().query(`UPDATE allocation_exceptions SET status = 'open' WHERE id = $1`, [exception.id]);
    await expect(code(resolveException(h.ctx, { exceptionId: exception.id, action: 'allocate', note: 'Late' }))).resolves.toBe('invalid_state');
  });

  it('keep_protected refuses a stay that has no room to protect', async () => {
    const { h, c } = await fullHouse();
    await ingestChannelEvent(h.ctx, event(c, 'OVER-1', 2, 'modified', { checkOut: '2026-11-13' }));
    const open = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    const conflict = open.find((e) => e.kind === 'amendment_conflict')!;
    await expect(code(resolveException(h.ctx, { exceptionId: conflict.id, action: 'keep_protected', note: 'Keep' }))).resolves.toBe('no_room_to_protect');
    expect((await reservationFor(h, 'OVER-1')).allocationStatus).toBe('unallocated');
  });

  it('a revision reverting to the protected dates clears the conflict', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const c = await connected(h);
    await ingestChannelEvent(h.ctx, event(c, 'REVERT-1', 1, 'new'));
    await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Next' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-12', checkOut: '2026-11-13', adults: 1, children: 0 }], idempotencyKey: key() });
    await ingestChannelEvent(h.ctx, event(c, 'REVERT-1', 2, 'modified', { checkOut: '2026-11-13' }));
    expect((await reservationFor(h, 'REVERT-1')).allocationStatus).toBe('amendment_allocation_conflict');
    await ingestChannelEvent(h.ctx, event(c, 'REVERT-1', 3, 'modified'));
    const r = await reservationFor(h, 'REVERT-1');
    expect(r.allocationStatus).toBe('allocated');
    expect(r.items[0]!.requestedCheckOut).toBeNull();
    expect(await openKinds(h)).toEqual([]);
  });
});

describe('publishing', () => {
  it('a paused connection does not hold up another connection', async () => {
    const h = await makeHotel();
    const paused = await connected(h);
    await queueAvailability(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    await pauseConnection(h.ctx, paused);
    const live = await connected(h);
    await queueAvailability(h.ctx, { propertyId: h.propertyId, from: '2026-11-12', to: '2026-11-13' });
    const sent = await dispatchPublications(h.ctx, h.propertyId, () => new SimulatedChannelAdapter());
    expect(sent).toBeGreaterThan(0);
    const publications = await listPublications(h.ctx, { propertyId: h.propertyId });
    expect(publications.find((p) => p.connectionId === live)!.state).toBe('confirmed');
    expect(publications.find((p) => p.connectionId === paused)!.state).toBe('queued');
  });

  const queuedDates = async (h: TestHotel) => (await listPublications(h.ctx, { propertyId: h.propertyId })).filter((p) => p.kind === 'availability').map((p) => p.payload);

  it('an expired hold frees its room and republishes those dates', async () => {
    const h = await makeHotel();
    await connected(h);
    const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 });
    await createHold(h.ctx, { quoteId: quote.id });
    await processOutbox(h.ctx, h.propertyId);
    await testAdmin().query(`UPDATE channel_publications SET state = 'confirmed' WHERE property_id = $1`, [h.propertyId]);
    h.clock.set('2026-11-02T12:00:00Z');
    await expect(sweepAllExpiredHolds(h.ctx, h.propertyId)).resolves.toBe(1);
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.holds).toBe(0);
    await processOutbox(h.ctx, h.propertyId);
    const queued = (await listPublications(h.ctx, { propertyId: h.propertyId })).filter((p) => p.state === 'queued');
    expect(queued.map((p) => p.payload)).toEqual([{ from: '2026-11-10', to: '2026-11-11' }]);
  });

  it('a failed payment republishes the dates its hold was keeping', async () => {
    const h = await makeHotel();
    await connected(h);
    const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `s-${h.tenantId.slice(0, 8)}`, merchantRef: `m-${h.tenantId.slice(0, 8)}`, content: {} });
    const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 });
    const booking = await startDirectBooking(h.ctx, { siteId: site.id, quoteId: quote.id, guest: { fullName: 'Web' }, gateway: new SimulatedPaymentGateway('s') });
    await processOutbox(h.ctx, h.propertyId);
    await testAdmin().query(`UPDATE channel_publications SET state = 'confirmed' WHERE property_id = $1`, [h.propertyId]);
    await handlePaymentEvent(h.ctx, { type: 'payment.failed', providerPaymentId: 'p', providerOrderId: booking.providerOrderId, merchantRef: booking.merchantRef, amountMinor: booking.amountMinor, currency: booking.currency });
    await processOutbox(h.ctx, h.propertyId);
    expect(await queuedDates(h)).toContainEqual({ from: '2026-11-10', to: '2026-11-11' });
    expect((await listPublications(h.ctx, { propertyId: h.propertyId })).some((p) => p.state === 'queued')).toBe(true);
  });
});

describe('mappings', () => {
  it('a connection cannot map a room type, plan or product from another hotel', async () => {
    const a = await makeHotel();
    const b = await makeSister(a);
    const c = await createConnection(a.ctx, { propertyId: a.propertyId, provider: 'simulator', displayName: 'Sim' });
    await expect(code(addChannelMapping(a.ctx, { connectionId: c.id, roomTypeId: b.roomTypes.STD!.id, ratePlanId: b.planId, productId: b.roomTypes.STD!.productId, externalRoomId: 'X', externalRateId: 'Y' }))).resolves.toBe('not_found');
  });
});
