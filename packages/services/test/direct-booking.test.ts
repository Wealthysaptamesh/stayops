import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedPaymentGateway } from '@stayops/adapters';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { getBookingStatus, handlePaymentEvent, recordWebEvent, startDirectBooking, webFunnel } from '../src/website/booking';
import { createQuote } from '../src/quotes';
import { createReservation } from '../src/reservations';
import { getRoomTypeAvailability, reconcileInventory } from '../src/inventory/availability';
import { listExceptions } from '../src/distribution';
import { ledgerBalances } from '../src/ledger';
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

const gateway = new SimulatedPaymentGateway('test-simulator-secret');

async function started(h: TestHotel) {
  const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `site-${h.tenantId.slice(0, 8)}`, merchantRef: `merchant-${h.tenantId.slice(0, 8)}`, content: { heading: 'Test' } });
  const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 2, children: 0 });
  const booking = await startDirectBooking(h.ctx, { siteId: site.id, quoteId: quote.id, guest: { fullName: 'Web Guest', email: 'guest@example.test' }, gateway });
  return { site, quote, booking };
}

const captured = (b: Awaited<ReturnType<typeof startDirectBooking>>, overrides: Record<string, unknown> = {}) => ({
  type: 'payment.captured' as const,
  providerPaymentId: `pay_${b.providerOrderId}`,
  providerOrderId: b.providerOrderId,
  merchantRef: b.merchantRef,
  amountMinor: b.amountMinor,
  currency: b.currency,
  ...overrides,
});

describe('payment verification T06', () => {
  it('a verified capture confirms the booking with one receipt', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { booking } = await started(h);
    const res = await handlePaymentEvent(h.ctx, captured(booking));
    expect(res.outcome).toBe('confirmed');
    const status = await getBookingStatus(h.ctx, booking.paymentIntentId);
    expect(status).toMatchObject({ state: 'confirmed' });
    expect(status.reservationCode).toMatch(/^SO-/);
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1020']).toBe(booking.amountMinor);
    expect(ledger['2100']).toBe(-booking.amountMinor);
  });

  it('a duplicate event produces one receipt and one reservation', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const { booking } = await started(h);
    const results = await Promise.all([handlePaymentEvent(h.ctx, captured(booking)), handlePaymentEvent(h.ctx, captured(booking)), handlePaymentEvent(h.ctx, captured(booking))]);
    expect(results.filter((r) => r.outcome === 'confirmed').length).toBeGreaterThanOrEqual(1);
    expect((await ledgerBalances(h.ctx, h.propertyId))['1020']).toBe(booking.amountMinor);
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.committed).toBe(1);
  });

  it('rejects a wrong amount without confirming anything', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { booking } = await started(h);
    await expect(code(handlePaymentEvent(h.ctx, captured(booking, { amountMinor: booking.amountMinor - 100 })))).resolves.toBe('payment_mismatch');
    expect((await getBookingStatus(h.ctx, booking.paymentIntentId)).state).toBe('awaiting_payment');
  });

  it('rejects a wrong merchant', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { booking } = await started(h);
    await expect(code(handlePaymentEvent(h.ctx, captured(booking, { merchantRef: 'someone-else' })))).resolves.toBe('payment_mismatch');
  });

  it('rejects a wrong currency', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { booking } = await started(h);
    await expect(code(handlePaymentEvent(h.ctx, captured(booking, { currency: 'USD' })))).resolves.toBe('payment_mismatch');
  });

  it('the gateway signature check rejects a tampered body', () => {
    const body = JSON.stringify({ a: 1 });
    const sig = gateway.sign(body);
    expect(gateway.verify(body, sig)).toBe(true);
    expect(gateway.verify(body + ' ', sig)).toBe(false);
    expect(gateway.verify(body, 'nonsense')).toBe(false);
  });

  it('a browser reaching the confirmation page without a capture is not confirmed', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { booking } = await started(h);
    expect(await getBookingStatus(h.ctx, booking.paymentIntentId)).toMatchObject({ state: 'awaiting_payment', reservationCode: null });
  });

  it('a failed payment releases the hold', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { booking } = await started(h);
    await handlePaymentEvent(h.ctx, { ...captured(booking), type: 'payment.failed' });
    expect((await getBookingStatus(h.ctx, booking.paymentIntentId)).state).toBe('failed');
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!.available).toBe(1);
  });
});

describe('T07 capture after hold expiry', () => {
  it('reacquires inventory at the agreed quote when still available', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { booking } = await started(h);
    h.clock.advanceMinutes(15);
    const res = await handlePaymentEvent(h.ctx, captured(booking));
    expect(res.outcome).toBe('confirmed');
    expect((await getBookingStatus(h.ctx, booking.paymentIntentId)).state).toBe('confirmed');
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('never oversells: paid money becomes an exception with a pending refund and no confirmation', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { booking } = await started(h);
    h.clock.advanceMinutes(15);
    await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'walk_in',
      guest: { fullName: 'Walk In' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }],
      idempotencyKey: key(),
    });
    const res = await handlePaymentEvent(h.ctx, captured(booking));
    expect(res.outcome).toBe('paid_unallocated');
    const status = await getBookingStatus(h.ctx, booking.paymentIntentId);
    expect(status).toMatchObject({ state: 'paid_unallocated', reservationCode: null });
    const open = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    expect(open[0]).toMatchObject({ kind: 'paid_unallocated', paymentIntentId: booking.paymentIntentId });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1020']).toBe(booking.amountMinor);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('replaying the late capture does not create a second receipt', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { booking } = await started(h);
    h.clock.advanceMinutes(15);
    await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'walk_in',
      guest: { fullName: 'Walk In' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }],
      idempotencyKey: key(),
    });
    await handlePaymentEvent(h.ctx, captured(booking));
    await handlePaymentEvent(h.ctx, captured(booking));
    expect((await ledgerBalances(h.ctx, h.propertyId))['1020']).toBe(booking.amountMinor);
    expect(await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' })).toHaveLength(1);
  });
});

describe('last room on the website', () => {
  it('two simultaneous attempts cannot both hold the last room', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `site-${h.tenantId.slice(0, 8)}`, merchantRef: 'm', content: {} });
    const q = () => createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 });
    const [a, b] = await Promise.all([q(), q()]);
    const results = await Promise.all([
      code(startDirectBooking(h.ctx, { siteId: site.id, quoteId: a.id, guest: { fullName: 'A' }, gateway })),
      code(startDirectBooking(h.ctx, { siteId: site.id, quoteId: b.id, guest: { fullName: 'B' }, gateway })),
    ]);
    expect(results.sort()).toEqual(['inventory_conflict', 'ok']);
  });
});

describe('T16 consent', () => {
  it('a booking works with no analytics consent and emits no optional tracking', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { site, booking } = await started(h);
    const rec = await recordWebEvent(h.ctx, { siteId: site.id, sessionId: 'anon-1', kind: 'session', consent: false });
    expect(rec.recorded).toBe(false);
    await handlePaymentEvent(h.ctx, captured(booking));
    expect((await getBookingStatus(h.ctx, booking.paymentIntentId)).state).toBe('confirmed');
    const funnel = await webFunnel(h.ctx, { siteId: site.id, from: '2026-11-01', to: '2026-11-30' });
    expect(funnel).toMatchObject({ sessions: 0, confirmedBookings: 0 });
  });

  it('with consent the funnel counts stages and dedupes a booking', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `f-${h.tenantId.slice(0, 8)}`, merchantRef: 'm', content: {} });
    await recordWebEvent(h.ctx, { siteId: site.id, sessionId: 's1', kind: 'session', consent: true, campaign: { source: 'google' } });
    await recordWebEvent(h.ctx, { siteId: site.id, sessionId: 's1', kind: 'search', consent: true });
    await recordWebEvent(h.ctx, { siteId: site.id, sessionId: 's1', kind: 'booking', consent: true, bookingRef: 'SO-X' });
    await recordWebEvent(h.ctx, { siteId: site.id, sessionId: 's1', kind: 'booking', consent: true, bookingRef: 'SO-X' });
    await recordWebEvent(h.ctx, { siteId: site.id, sessionId: 'external-1', kind: 'session', consent: true, campaign: { source: 'external_website' } });
    const funnel = await webFunnel(h.ctx, { siteId: site.id, from: '2026-11-01', to: '2026-11-30' });
    expect(funnel).toMatchObject({ sessions: 2, searches: 1, confirmedBookings: 1, coverage: 'consented_sessions_only' });
    const external = await webFunnel(h.ctx, { siteId: site.id, from: '2026-11-01', to: '2026-11-30', source: 'external_website' });
    expect(external).toMatchObject({ sessions: 1, searches: 0, confirmedBookings: 0 });
    const bookingSite = await webFunnel(h.ctx, { siteId: site.id, from: '2026-11-01', to: '2026-11-30', excludeSource: 'external_website' });
    expect(bookingSite).toMatchObject({ sessions: 1, searches: 1, confirmedBookings: 1 });
  });
});
