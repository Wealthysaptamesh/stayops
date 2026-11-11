// Bookings read from a polled provider (Channex). Each revision is stored before it is acknowledged, so a crash
// between the two re-reads it and stores nothing twice. A newer revision of a booking is numbered after the last one,
// because Channex revision IDs carry no order of their own: the feed is read oldest first.
import type { AvailabilityPush, ChannelAdapter, InboundRevision, RatePush } from '@stayops/adapters';
import { schema, withTenant } from '@stayops/db';
import { and, eq, like } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { processReceivedChannelEvents } from '../src/access';
import { pullChannelBookings } from '../src/channel-intake';
import { activateConnection, addChannelMapping, createConnection, listExceptions } from '../src/distribution';

afterAll(closeTestDb);

class PolledProvider implements ChannelAdapter {
  readonly provider = 'channex';
  readonly simulated = false;
  offered: InboundRevision[] = [];
  acknowledged: string[] = [];
  refuseAcks = false;
  capabilities() {
    return { rates: true, availability: true, stopSell: true, reservationRevisions: true, confirmsApplied: false, sharedResourceProducts: false };
  }
  async publishRates(_: readonly RatePush[]) {
    return { state: 'accepted' as const };
  }
  async publishAvailability(_: readonly AvailabilityPush[]) {
    return { state: 'accepted' as const };
  }
  async pullReservations() {
    return this.offered.filter((r) => !this.acknowledged.includes(r.revisionId));
  }
  async acknowledge(id: string) {
    if (this.refuseAcks) throw new Error('Channex did not accept the acknowledgement');
    this.acknowledged.push(id);
  }
}

async function channexHotel() {
  const h = await makeHotel();
  const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'channex', displayName: 'Channex', simulated: false, externalRef: 'chx-property-1' });
  await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'room-a', externalRateId: 'rate-a' });
  await activateConnection(h.ctx, c.id);
  const provider = new PolledProvider();
  const pull = () => pullChannelBookings(h.ctx, h.propertyId, () => provider);
  const apply = () => processReceivedChannelEvents(h.ctx, h.propertyId);
  return { h, connectionId: c.id, provider, pull, apply };
}

const room = (overrides: Partial<InboundRevision['rooms'][number]> = {}): InboundRevision['rooms'][number] => ({
  key: 'br-1',
  externalRoomId: 'room-a',
  externalRateId: 'rate-a',
  checkIn: '2026-11-10',
  checkOut: '2026-11-12',
  adults: 2,
  children: 0,
  guestName: 'Asha Rao',
  nightsMinor: { '2026-11-10': 300_000, '2026-11-11': 320_000 },
  ...overrides,
});

const revision = (id: string, status: InboundRevision['status'], rooms = [room()], overrides: Partial<InboundRevision> = {}): InboundRevision => ({
  revisionId: id,
  bookingId: 'book-1',
  status,
  currency: 'INR',
  otaName: 'Booking.com',
  otaReservationCode: '4711',
  guest: { name: 'Asha Rao', email: 'asha@example.com', phone: '+91 90000 00001' },
  rooms,
  ...overrides,
});

async function reservationFor(h: TestHotel, connectionId: string, externalRef: string) {
  return withTenant(h.ctx.db, h.ctx.tenantId, async (tx) => {
    const [r] = await tx.select().from(schema.reservations).where(and(eq(schema.reservations.connectionId, connectionId), eq(schema.reservations.externalRef, externalRef)));
    if (!r) return null;
    const [guest] = await tx.select().from(schema.guests).where(eq(schema.guests.id, r.guestId));
    const [item] = await tx.select().from(schema.reservationItems).where(eq(schema.reservationItems.reservationId, r.id));
    const nights = item ? await tx.select({ date: schema.chargeScheduleLines.serviceDate, base: schema.chargeScheduleLines.baseMinor, tax: schema.chargeScheduleLines.taxMinor, gross: schema.chargeScheduleLines.grossMinor }).from(schema.chargeScheduleLines).where(and(eq(schema.chargeScheduleLines.itemId, item.id), eq(schema.chargeScheduleLines.status, 'scheduled'))) : [];
    return { reservation: r, guest, item, nights: nights.map((n) => [String(n.date).slice(0, 10), n.base]).sort(), grossMinor: nights.reduce((sum, n) => sum + n.gross, 0) };
  });
}

describe('bookings from a polled provider', () => {
  it('keeps the source total when the channel price includes tax', async () => {
    const t = await channexHotel();
    t.provider.offered.push(revision('rev-1', 'new', [room({ nightsMinor: { '2026-11-10': 300_000, '2026-11-11': 300_000 }, pricesIncludeTax: true })]));
    await t.pull();
    await t.apply();
    expect((await reservationFor(t.h, t.connectionId, 'book-1:br-1'))?.grossMinor).toBe(600_000);
  });

  it('stores a new booking before acknowledging it, then books it at the price of each night', async () => {
    const t = await channexHotel();
    t.provider.offered.push(revision('rev-1', 'new'));
    expect(await t.pull()).toMatchObject({ received: 1, acknowledged: 1 });
    expect(t.provider.acknowledged).toEqual(['rev-1']);
    await t.apply();
    const booked = await reservationFor(t.h, t.connectionId, 'book-1:br-1');
    expect(booked?.reservation).toMatchObject({ status: 'confirmed', source: 'ota', sourceRevision: 1 });
    expect(booked?.guest).toMatchObject({ fullName: 'Asha Rao', email: 'asha@example.com', phone: '+91 90000 00001' });
    expect(booked?.nights).toEqual([['2026-11-10', 300_000], ['2026-11-11', 320_000]]);
  });

  it('makes one booking from a revision offered again because its acknowledgement failed', async () => {
    const t = await channexHotel();
    t.provider.offered.push(revision('rev-1', 'new'));
    t.provider.refuseAcks = true;
    const first = await t.pull();
    expect(first.acknowledged).toBe(0);
    expect(first.errors[0]).toMatch(/acknowledgement/);
    t.provider.refuseAcks = false;
    expect(await t.pull()).toMatchObject({ received: 0, acknowledged: 1 });
    await t.apply();
    const events = await withTenant(t.h.ctx.db, t.h.ctx.tenantId, (tx) => tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, t.connectionId)));
    expect(events).toHaveLength(1);
  });

  it('applies a later revision as a change, then a cancellation', async () => {
    const t = await channexHotel();
    t.provider.offered.push(revision('rev-1', 'new'));
    await t.pull();
    await t.apply();
    t.provider.offered.push(revision('rev-2', 'modified', [room({ checkIn: '2026-11-10', checkOut: '2026-11-13', nightsMinor: { '2026-11-10': 300_000, '2026-11-11': 300_000, '2026-11-12': 310_000 } })]));
    await t.pull();
    await t.apply();
    const changed = await reservationFor(t.h, t.connectionId, 'book-1:br-1');
    expect(changed?.reservation.sourceRevision).toBe(2);
    expect(changed?.item).toMatchObject({ checkIn: '2026-11-10', checkOut: '2026-11-13' });
    expect(changed?.nights).toEqual([['2026-11-10', 300_000], ['2026-11-11', 300_000], ['2026-11-12', 310_000]]);

    t.provider.offered.push(revision('rev-3', 'cancelled'));
    await t.pull();
    await t.apply();
    expect((await reservationFor(t.h, t.connectionId, 'book-1:br-1'))?.reservation).toMatchObject({ status: 'cancelled', sourceRevision: 3 });
  });

  it('accepts another cancellation after a room was already cancelled', async () => {
    const t = await channexHotel();
    t.provider.offered.push(revision('rev-1', 'new'));
    await t.pull();
    await t.apply();
    t.provider.offered.push(revision('rev-2', 'cancelled'));
    await t.pull();
    await t.apply();
    t.provider.offered.push(revision('rev-3', 'cancelled'));
    await t.pull();
    await t.apply();
    expect((await reservationFor(t.h, t.connectionId, 'book-1:br-1'))?.reservation).toMatchObject({ status: 'cancelled', sourceRevision: 3 });
    const events = await withTenant(t.h.ctx.db, t.h.ctx.tenantId, (tx) => tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, t.connectionId)));
    expect(events.every((event) => event.status === 'processed')).toBe(true);
  });

  it('books each room of a booking separately, and cancels a room the next revision drops', async () => {
    const t = await channexHotel();
    t.provider.offered.push(revision('rev-1', 'new', [room(), room({ key: 'br-2', guestName: 'Ravi Rao' })]));
    await t.pull();
    await t.apply();
    expect((await reservationFor(t.h, t.connectionId, 'book-1:br-2'))?.reservation.status).toBe('confirmed');
    t.provider.offered.push(revision('rev-2', 'modified', [room()]));
    await t.pull();
    await t.apply();
    expect((await reservationFor(t.h, t.connectionId, 'book-1:br-1'))?.reservation.status).toBe('confirmed');
    expect((await reservationFor(t.h, t.connectionId, 'book-1:br-2'))?.reservation.status).toBe('cancelled');
  });

  it('hands a booking in another currency to a person instead of booking it at the wrong price', async () => {
    const t = await channexHotel();
    t.provider.offered.push(revision('rev-1', 'new', [room()], { currency: 'USD' }));
    await t.pull();
    await t.apply();
    expect(await reservationFor(t.h, t.connectionId, 'book-1:br-1')).toBeNull();
    const open = await listExceptions(t.h.ctx, { propertyId: t.h.propertyId, status: 'open' });
    expect(open.some((e) => JSON.stringify(e).includes('USD'))).toBe(true);
  });

  it('hands a booking with a night that has no price to a person', async () => {
    const t = await channexHotel();
    t.provider.offered.push(revision('rev-1', 'new', [room({ nightsMinor: { '2026-11-10': 300_000 } })]));
    await t.pull();
    await t.apply();
    expect(await reservationFor(t.h, t.connectionId, 'book-1:br-1')).toBeNull();
    const open = await listExceptions(t.h.ctx, { propertyId: t.h.propertyId, status: 'open' });
    expect(open.some((e) => JSON.stringify(e).includes('2026-11-11'))).toBe(true);
  });

  it('hands a revision it could not read to a person, then acknowledges it so it does not block the others', async () => {
    const t = await channexHotel();
    t.provider.offered.push({ ...revision('rev-bad', 'new'), rooms: [], problem: '"76.505" has more decimals than INR allows', raw: { id: 'rev-bad' } });
    t.provider.offered.push({ ...revision('rev-ok', 'new'), bookingId: 'book-2' });
    expect(await t.pull()).toMatchObject({ received: 1, acknowledged: 2 });
    const open = await listExceptions(t.h.ctx, { propertyId: t.h.propertyId, status: 'open' });
    expect(open.some((e) => JSON.stringify(e).includes('rev-bad'))).toBe(true);
  });

  it('keeps each hotel to its own bookings', async () => {
    const a = await channexHotel();
    const b = await channexHotel();
    a.provider.offered.push(revision('rev-1', 'new'));
    await a.pull();
    await a.apply();
    await b.apply();
    const inB = await withTenant(b.h.ctx.db, b.h.ctx.tenantId, (tx) => tx.select().from(schema.reservations).where(like(schema.reservations.externalRef, 'book-1:%')));
    expect(inB).toHaveLength(0);
  });

  it('reads nothing from a provider that is not polled', async () => {
    const h = await makeHotel();
    const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Simulated OTA' });
    await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'EXT-STD', externalRateId: 'EXT-BAR' });
    await activateConnection(h.ctx, c.id);
    const simulator = { provider: 'simulator', simulated: true, capabilities: () => new PolledProvider().capabilities(), publishRates: async () => ({ state: 'accepted' as const }), publishAvailability: async () => ({ state: 'accepted' as const }) };
    expect(await pullChannelBookings(h.ctx, h.propertyId, () => simulator)).toEqual({ received: 0, acknowledged: 0, errors: [] });
  });
});
