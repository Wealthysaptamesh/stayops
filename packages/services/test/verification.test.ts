import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedPaymentGateway } from '@stayops/adapters';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { listAudit } from '../src/access';
import { createMaintenanceBlock } from '../src/inventory/maintenance';
import { getRoomTypeAvailability } from '../src/inventory/availability';
import { createQuote } from '../src/quotes';
import { cancelReservation, getReservation, moveItem } from '../src/reservations';
import { getBookingStatus, handlePaymentEvent, startDirectBooking } from '../src/website/booking';
import { createPublicQuote } from '../src/website/offers';
import { createSite } from '../src/website/sites';
import { listExceptions } from '../src/distribution';
import { createReservation } from '../src/reservations';

/** Regressions from the end-to-end verification of 2 November 2026. See docs/VERIFICATION.md. */
afterAll(closeTestDb);

const gateway = new SimulatedPaymentGateway('test-simulator-secret');
const CHECK_IN = '2026-11-10';
const CHECK_OUT = '2026-11-12';

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

async function setUp(h: TestHotel) {
  const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `site-${h.tenantId.slice(0, 8)}`, merchantRef: `merchant-${h.tenantId.slice(0, 8)}`, content: {} });
  const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 });
  const submit = (guest: { fullName: string; phone?: string; email?: string } = { fullName: 'Web Guest', email: 'guest@example.test' }) => startDirectBooking(h.ctx, { siteId: site.id, quoteId: quote.id, guest, gateway });
  return { site, quote, submit };
}

const unitsLeft = async (h: TestHotel) => {
  const days = await getRoomTypeAvailability(h.ctx, h.propertyId, CHECK_IN, CHECK_OUT);
  return Math.min(...days.filter((d) => d.roomTypeId === h.roomTypes.STD!.id).map((d) => d.available));
};

const capture = (b: Awaited<ReturnType<typeof startDirectBooking>>, providerPaymentId: string) => ({
  type: 'payment.captured' as const,
  providerPaymentId,
  providerOrderId: b.providerOrderId,
  merchantRef: b.merchantRef,
  amountMinor: b.amountMinor,
  currency: b.currency,
});

describe('one quote is one purchase', () => {
  it('submitting the same quote twice continues the same attempt and takes one room', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const { submit } = await setUp(h);
    const first = await submit();
    const second = await submit();
    expect(second.paymentIntentId).toBe(first.paymentIntentId);
    expect(second.holdId).toBe(first.holdId);
    expect(second.providerOrderId).toBe(first.providerOrderId);
    expect(await unitsLeft(h)).toBe(2);
  });

  it('a burst of submits on one quote holds one room', async () => {
    const h = await makeHotel({ rooms: { STD: 4 } });
    const { submit } = await setUp(h);
    const burst = await Promise.all([submit(), submit(), submit(), submit()]);
    expect(new Set(burst.map((b) => b.paymentIntentId)).size).toBe(1);
    expect(await unitsLeft(h)).toBe(3);
  });

  it('the last room is not lost to a second submit by the same guest', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { submit } = await setUp(h);
    await submit();
    expect(await code(submit())).toBe('ok');
  });

  it('a guest who goes back to correct their details books under the corrected details', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { submit } = await setUp(h);
    await submit({ fullName: 'Web Guest', email: 'typo@example.test' });
    const corrected = await submit({ fullName: 'Web Guest', email: 'right@example.test' });
    const res = await handlePaymentEvent(h.ctx, capture(corrected, 'pay_corrected'));
    expect(res.outcome).toBe('confirmed');
    const status = await getBookingStatus(h.ctx, corrected.paymentIntentId);
    expect(status.reservationCode).toBe(res.reservationCode);
    const { withTenant, schema } = await import('@stayops/db');
    const { eq } = await import('drizzle-orm');
    const guests = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select({ email: schema.guests.email }).from(schema.guests).innerJoin(schema.reservations, eq(schema.reservations.guestId, schema.guests.id)).where(eq(schema.reservations.code, res.reservationCode as string)));
    expect(guests.map((g) => g.email)).toEqual(['right@example.test']);
  });

  it('after payment a repeat submit returns the paid attempt and creates no second stay', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const { submit } = await setUp(h);
    const first = await submit();
    await handlePaymentEvent(h.ctx, capture(first, 'pay_once'));
    const again = await submit();
    expect(again.paymentIntentId).toBe(first.paymentIntentId);
    expect((await getBookingStatus(h.ctx, again.paymentIntentId)).state).toBe('confirmed');
    expect(await unitsLeft(h)).toBe(2);
  });

  it('a failed payment leaves the quote free to try again', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { submit } = await setUp(h);
    const first = await submit();
    await handlePaymentEvent(h.ctx, { ...capture(first, 'pay_failed'), type: 'payment.failed' });
    expect(await unitsLeft(h)).toBe(2);
    const retry = await submit();
    expect(retry.paymentIntentId).not.toBe(first.paymentIntentId);
    expect(await unitsLeft(h)).toBe(1);
    expect((await handlePaymentEvent(h.ctx, capture(retry, 'pay_retry'))).outcome).toBe('confirmed');
  });

  it('a lapsed hold starts a new attempt, and paying both yields one stay with the extra money queued for refund', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const { submit } = await setUp(h);
    const lapsed = await submit();
    h.clock.advanceMinutes(15);
    const fresh = await submit();
    expect(fresh.paymentIntentId).not.toBe(lapsed.paymentIntentId);

    expect((await handlePaymentEvent(h.ctx, capture(fresh, 'pay_fresh'))).outcome).toBe('confirmed');
    expect((await handlePaymentEvent(h.ctx, capture(lapsed, 'pay_lapsed'))).outcome).toBe('paid_unallocated');
    expect(await unitsLeft(h)).toBe(2);
    const open = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    expect(open.map((e) => e.kind)).toContain('paid_unallocated');
  });
});

describe('the guest sees what the desk did', () => {
  it('a cancelled stay no longer reads as confirmed', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { submit } = await setUp(h);
    const booking = await submit();
    const { reservationCode } = await handlePaymentEvent(h.ctx, capture(booking, 'pay_cancel'));
    const { withTenant, schema } = await import('@stayops/db');
    const { eq } = await import('drizzle-orm');
    const [r] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select().from(schema.reservations).where(eq(schema.reservations.code, reservationCode as string)));
    await cancelReservation(h.ctx, { reservationId: r!.id, expectedVersion: r!.version, reason: 'Guest asked' });
    const status = await getBookingStatus(h.ctx, booking.paymentIntentId);
    expect(status.state).toBe('cancelled');
    expect(status.reservationCode).toBe(reservationCode);
  });

  it('a no-show also stops reading as confirmed', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { submit } = await setUp(h);
    const booking = await submit();
    const { reservationCode } = await handlePaymentEvent(h.ctx, capture(booking, 'pay_noshow'));
    const { withTenant, schema } = await import('@stayops/db');
    const { eq } = await import('drizzle-orm');
    const [r] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select().from(schema.reservations).where(eq(schema.reservations.code, reservationCode as string)));
    await cancelReservation(h.ctx, { reservationId: r!.id, expectedVersion: r!.version, reason: 'Did not arrive', noShow: true });
    expect((await getBookingStatus(h.ctx, booking.paymentIntentId)).state).toBe('cancelled');
  });
});

describe('what the public site may sell', () => {
  const input = (h: TestHotel, over: Record<string, unknown> = {}) => ({ propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0, ...over });

  it('quotes a public rate on a room type', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const quote = await createPublicQuote(h.ctx, input(h));
    expect(quote.totalMinor).toBeGreaterThan(0);
  });

  it('a contract rate looks like it does not exist', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    expect(await code(createPublicQuote(h.ctx, input(h, { ratePlanId: h.corporatePlanId })))).toBe('not_found');
  });

  it('an inactive rate plan is not offered', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { withTenant, schema } = await import('@stayops/db');
    const { eq } = await import('drizzle-orm');
    await withTenant(h.ctx.db, h.tenantId, (tx) => tx.update(schema.ratePlans).set({ active: false }).where(eq(schema.ratePlans.id, h.planId)));
    expect(await code(createPublicQuote(h.ctx, input(h)))).toBe('not_found');
  });

  it('a linked product stays at the desk', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { addLinkedProduct } = await import('../src/inventory/linked');
    const { withTenant, schema } = await import('@stayops/db');
    const { eq } = await import('drizzle-orm');
    const rooms = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select({ id: schema.rooms.id }).from(schema.rooms).where(eq(schema.rooms.propertyId, h.propertyId)));
    const pair = await addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'PAIR', name: 'Pair', kind: 'fixed_combination', roomIds: rooms.map((r) => r.id) });
    expect(await code(createPublicQuote(h.ctx, input(h, { productId: pair })))).toBe('not_found');
  });

  it('the online stay limit applies to a quote, not only to search', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    expect(await code(createPublicQuote(h.ctx, input(h, { checkIn: '2026-11-10', checkOut: '2026-12-11' })))).toBe('invalid_dates');
  });

  it('check-out before check-in is refused', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    expect(await code(createPublicQuote(h.ctx, input(h, { checkIn: CHECK_OUT, checkOut: CHECK_IN })))).toBe('invalid_dates');
  });
});

describe('inverted dates at the desk', () => {
  it('a quote refuses them with a reason', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    expect(await code(createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: CHECK_OUT, checkOut: CHECK_IN, adults: 2, children: 0 }))).toBe('invalid_dates');
  });

  it('a maintenance block refuses them with a reason', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { withTenant, schema } = await import('@stayops/db');
    const { eq } = await import('drizzle-orm');
    const [room] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select({ id: schema.rooms.id }).from(schema.rooms).where(eq(schema.rooms.propertyId, h.propertyId)));
    expect(await code(createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: room!.id, from: CHECK_OUT, to: CHECK_IN, reason: 'Paint' }))).toBe('invalid_dates');
  });
});

describe('a reservation history covers its stay', () => {
  it('shows a change of dates or room, recorded against the item', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const created = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Desk Guest' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 }], idempotencyKey: key() });
    const detail = await getReservation(h.ctx, created.reservationId);
    const item = detail.items[0]!;
    await moveItem(h.ctx, { itemId: item.id, expectedVersion: item.version, checkOut: '2026-11-13' });
    const history = await listAudit(h.ctx, { propertyId: h.propertyId, entityType: 'reservation', entityId: created.reservationId });
    expect(history.map((a) => a.action).sort()).toEqual(['reservation.create', 'reservation.move']);
  });

  it("does not pick up another reservation's changes", async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const make = () => createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Desk Guest' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 }], idempotencyKey: key() });
    const [a, b] = [await make(), await make()];
    const other = (await getReservation(h.ctx, b.reservationId)).items[0]!;
    await moveItem(h.ctx, { itemId: other.id, expectedVersion: other.version, checkOut: '2026-11-13' });
    const history = await listAudit(h.ctx, { propertyId: h.propertyId, entityType: 'reservation', entityId: a.reservationId });
    expect(history.map((x) => x.action)).toEqual(['reservation.create']);
  });
});
