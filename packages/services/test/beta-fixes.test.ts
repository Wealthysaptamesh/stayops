import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedPaymentGateway } from '@stayops/adapters';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { listExceptions } from '../src/distribution';
import { createQuote } from '../src/quotes';
import { cancelReservation, createReservation } from '../src/reservations';
import { getToday } from '../src/views';
import { handlePaymentEvent, startDirectBooking } from '../src/website/booking';
import { createSite } from '../src/website/sites';

/** Regressions from the beta test of 4 November 2026. See docs/beta/2026-11-04-beta-test-report.md. */
afterAll(closeTestDb);

const gateway = new SimulatedPaymentGateway('test-simulator-secret');
const CHECK_IN = '2026-11-10';
const CHECK_OUT = '2026-11-12';

type Stranded = { cause?: string; bookedReservationId?: string; bookedReservationCode?: string; reason?: string };

async function setUp(h: TestHotel) {
  const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `site-${h.tenantId.slice(0, 8)}`, merchantRef: `merchant-${h.tenantId.slice(0, 8)}`, content: {} });
  const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 });
  const submit = () => startDirectBooking(h.ctx, { siteId: site.id, quoteId: quote.id, guest: { fullName: 'Web Guest', email: 'guest@example.test' }, gateway });
  return { submit };
}

const capture = (b: Awaited<ReturnType<typeof startDirectBooking>>, providerPaymentId: string) => ({ type: 'payment.captured' as const, providerPaymentId, providerOrderId: b.providerOrderId, merchantRef: b.merchantRef, amountMinor: b.amountMinor, currency: b.currency });

async function cancelByCode(h: TestHotel, code: string): Promise<void> {
  const { schema, withTenant } = await import('@stayops/db');
  const { eq } = await import('drizzle-orm');
  const [r] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select().from(schema.reservations).where(eq(schema.reservations.code, code)));
  await cancelReservation(h.ctx, { reservationId: r!.id, expectedVersion: r!.version, reason: 'Guest asked' });
}

const stranded = async (h: TestHotel): Promise<Stranded[]> => (await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' })).filter((e) => e.kind === 'paid_unallocated').map((e) => e.detail as Stranded);

describe('money kept without a room says why, and whether the guest is booked', () => {
  it('a second payment on a paid order names the booking it duplicates', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { submit } = await setUp(h);
    const b = await submit();
    const first = await handlePaymentEvent(h.ctx, capture(b, 'pay_first'));
    expect((await handlePaymentEvent(h.ctx, capture(b, 'pay_second'))).outcome).toBe('paid_unallocated');
    const [d] = await stranded(h);
    expect(d?.cause).toBe('second_payment');
    expect(d?.bookedReservationCode).toBe(first.reservationCode);
    expect(d?.bookedReservationId).toBeTruthy();
  });

  it('a lapsed attempt paid after its retry names the booking the retry made', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const { submit } = await setUp(h);
    const lapsed = await submit();
    h.clock.advanceMinutes(15);
    const fresh = await submit();
    const booked = await handlePaymentEvent(h.ctx, capture(fresh, 'pay_fresh'));
    await handlePaymentEvent(h.ctx, capture(lapsed, 'pay_lapsed'));
    const [d] = await stranded(h);
    expect(d?.cause).toBe('already_bought');
    expect(d?.bookedReservationCode).toBe(booked.reservationCode);
  });

  it('a payment after the room has gone says nothing is booked', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { submit } = await setUp(h);
    const b = await submit();
    h.clock.advanceMinutes(15);
    await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Desk Guest' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 }], idempotencyKey: key() });
    expect((await handlePaymentEvent(h.ctx, capture(b, 'pay_late'))).outcome).toBe('paid_unallocated');
    const [d] = await stranded(h);
    expect(d?.cause).toBe('no_room');
    expect(d?.bookedReservationCode).toBeUndefined();
  });

  it('a second payment after the booking was cancelled does not call the guest booked', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { submit } = await setUp(h);
    const b = await submit();
    const first = await handlePaymentEvent(h.ctx, capture(b, 'pay_before_cancel'));
    await cancelByCode(h, first.reservationCode as string);
    await handlePaymentEvent(h.ctx, capture(b, 'pay_after_cancel'));
    const [d] = await stranded(h);
    expect(d?.cause).toBe('second_payment');
    expect(d?.bookedReservationCode).toBeUndefined();
  });

  it('a lapsed attempt paid after its retry was cancelled does not call the guest booked', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    const { submit } = await setUp(h);
    const lapsed = await submit();
    h.clock.advanceMinutes(15);
    const fresh = await submit();
    const booked = await handlePaymentEvent(h.ctx, capture(fresh, 'pay_fresh'));
    await cancelByCode(h, booked.reservationCode as string);
    await handlePaymentEvent(h.ctx, capture(lapsed, 'pay_lapsed'));
    const [d] = await stranded(h);
    expect(d?.cause).toBe('already_bought');
    expect(d?.bookedReservationCode).toBeUndefined();
  });

  it('a booking cancelled after the extra payment stops reading as booked, and the payment still reads as extra', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { submit } = await setUp(h);
    const b = await submit();
    const first = await handlePaymentEvent(h.ctx, capture(b, 'pay_one'));
    await handlePaymentEvent(h.ctx, capture(b, 'pay_two'));
    await cancelByCode(h, first.reservationCode as string);
    const [view] = (await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' })).filter((e) => e.kind === 'paid_unallocated');
    expect(view?.bookedReservation).toEqual({ id: expect.any(String), code: first.reservationCode, status: 'cancelled', live: false });
    const item = (await getToday(h.ctx, h.propertyId)).attention.find((a) => a.kind === 'allocation_exception');
    // History: it was an extra payment when it arrived. Now: the booking it duplicated is cancelled.
    expect(item?.title).toBe('Extra payment to refund');
    expect(item?.detail).toBe(`${first.reservationCode} was cancelled after this payment. Refund the extra payment`);
    expect(item?.detail).not.toMatch(/is booked/);
  });

  it('the Today board tells the desk which booking was paid twice', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { submit } = await setUp(h);
    const b = await submit();
    const first = await handlePaymentEvent(h.ctx, capture(b, 'pay_one'));
    await handlePaymentEvent(h.ctx, capture(b, 'pay_two'));
    const item = (await getToday(h.ctx, h.propertyId)).attention.find((a) => a.kind === 'allocation_exception');
    expect(item?.title).toBe('Extra payment to refund');
    expect(item?.detail).toContain(first.reservationCode as string);
    expect(item?.detail).not.toMatch(/needs a refund or a room/);
  });
});
