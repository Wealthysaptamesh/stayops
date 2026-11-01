import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedPaymentGateway } from '@stayops/adapters';
import { closeTestDb, key, makeHotel, makeSister, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { listExceptions } from '../src/distribution';
import { assignTask, createTask } from '../src/housekeeping';
import { createHold } from '../src/inventory/holds';
import { getRoomTypeAvailability, reconcileInventory } from '../src/inventory/availability';
import { ledgerBalances } from '../src/ledger';
import { setGuardrail } from '../src/pricing/bulk';
import { approveRecommendations, generateRecommendations, listRecommendations, saveRuleSet } from '../src/pricing/rules';
import { createQuote } from '../src/quotes';
import { createReservation } from '../src/reservations';
import { getBookingStatus, handlePaymentEvent, startDirectBooking } from '../src/website/booking';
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

async function started(h: TestHotel, checkIn = '2026-11-10', checkOut = '2026-11-12') {
  const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `site-${h.propertyId.slice(0, 8)}`, merchantRef: `merchant-${h.propertyId.slice(0, 8)}`, content: { heading: 'Test' } });
  const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn, checkOut, adults: 2, children: 0 });
  return startDirectBooking(h.ctx, { siteId: site.id, quoteId: quote.id, guest: { fullName: 'Web Guest', email: 'guest@example.test' }, gateway });
}

const capture = (b: Awaited<ReturnType<typeof startDirectBooking>>, providerPaymentId: string) => ({
  type: 'payment.captured' as const,
  providerPaymentId,
  providerOrderId: b.providerOrderId,
  merchantRef: b.merchantRef,
  amountMinor: b.amountMinor,
  currency: b.currency,
});

const advanceBusinessDate = (h: TestHotel, date: string) => testAdmin().query(`UPDATE property_close_state SET business_date = $1 WHERE property_id = $2`, [date, h.propertyId]);

describe('captured money is never lost', () => {
  it('a capture landing after close moved past the check-in date is kept, surfaced and queued for refund', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const booking = await started(h, '2026-11-02', '2026-11-04');
    await advanceBusinessDate(h, '2026-11-03');

    await expect(handlePaymentEvent(h.ctx, capture(booking, 'pay_late'))).resolves.toMatchObject({ outcome: 'paid_unallocated' });

    expect((await ledgerBalances(h.ctx, h.propertyId))['1020']).toBe(booking.amountMinor);
    expect((await getBookingStatus(h.ctx, booking.paymentIntentId)).state).toBe('paid_unallocated');
    const open = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    expect(open.map((e) => e.kind)).toContain('paid_unallocated');
    // The room the hold was keeping goes back on sale, since nobody is coming for it.
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-03', '2026-11-04'))[0]!.holds).toBe(0);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('a second, different capture on a paid order is recorded and queued for refund, not ignored', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const booking = await started(h);
    const first = await handlePaymentEvent(h.ctx, capture(booking, 'pay_first'));
    expect(first.outcome).toBe('confirmed');

    await expect(handlePaymentEvent(h.ctx, capture(booking, 'pay_second'))).resolves.toMatchObject({ outcome: 'paid_unallocated' });

    expect((await ledgerBalances(h.ctx, h.propertyId))['1020']).toBe(booking.amountMinor * 2);
    expect((await getBookingStatus(h.ctx, booking.paymentIntentId)).state).toBe('confirmed');
    const open = await listExceptions(h.ctx, { propertyId: h.propertyId, status: 'open' });
    expect(open.map((e) => e.kind)).toContain('paid_unallocated');
    // Replaying either event does nothing further.
    await expect(handlePaymentEvent(h.ctx, capture(booking, 'pay_first'))).resolves.toMatchObject({ duplicate: true });
    await expect(handlePaymentEvent(h.ctx, capture(booking, 'pay_second'))).resolves.toMatchObject({ duplicate: true });
    expect((await ledgerBalances(h.ctx, h.propertyId))['1020']).toBe(booking.amountMinor * 2);
  });

  it('a stay in the past cannot be quoted or held', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await expect(code(createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-01', checkOut: '2026-11-03', adults: 1, children: 0 }))).resolves.toBe('invalid_dates');
    const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 1, children: 0 });
    await advanceBusinessDate(h, '2026-11-03');
    await expect(code(createHold(h.ctx, { quoteId: quote.id }))).resolves.toBe('invalid_dates');
  });
});

describe('an ID from another hotel in the same group never works', () => {
  const body = (h: TestHotel, productId: string, ratePlanId: string) => ({
    propertyId: h.propertyId,
    source: 'phone' as const,
    guest: { fullName: 'Guest' },
    items: [{ productId, ratePlanId, checkIn: '2026-11-05', checkOut: '2026-11-06', adults: 1, children: 0 }],
    idempotencyKey: key(),
  });

  it('a reservation cannot use a product or rate plan from a sister hotel', async () => {
    const a = await makeHotel();
    const b = await makeSister(a);
    await expect(code(createReservation(a.ctx, body(a, b.roomTypes.STD!.productId, a.planId)))).resolves.toBe('not_found');
    await expect(code(createReservation(a.ctx, body(a, a.roomTypes.STD!.productId, b.planId)))).resolves.toBe('not_found');
    expect((await getRoomTypeAvailability(b.ctx, b.propertyId, '2026-11-05', '2026-11-06'))[0]!.committed).toBe(0);
  });

  it('the database refuses a claim whose room belongs to a different hotel', async () => {
    const a = await makeHotel();
    const b = await makeSister(a);
    const done = await createReservation(a.ctx, body(a, a.roomTypes.STD!.productId, a.planId));
    const { rows } = await testAdmin().query<{ id: string }>(`SELECT id FROM room_night_claims WHERE owner_id = $1`, [done.itemIds[0]]);
    await expect(testAdmin().query(`UPDATE room_night_claims SET room_id = $1 WHERE id = $2`, [b.roomTypes.STD!.roomIds[0], rows[0]!.id])).rejects.toThrow(/foreign key/);
  });

  it('a guardrail cannot be set on a sister hotel', async () => {
    const a = await makeHotel();
    const b = await makeSister(a);
    await expect(code(setGuardrail(a.ctx, { propertyId: a.propertyId, roomTypeId: b.roomTypes.STD!.id, ratePlanId: b.planId, floorMinor: 100, ceilingMinor: 200 }))).resolves.toBe('not_found');
    await expect(code(setGuardrail(a.ctx, { propertyId: a.propertyId, roomTypeId: a.roomTypes.STD!.id, ratePlanId: a.planId, floorMinor: 100, ceilingMinor: 200 }))).resolves.toBe('ok');
  });

  it('approving through one hotel cannot change rates in another', async () => {
    const a = await makeHotel();
    const b = await makeSister(a);
    await saveRuleSet(b.ctx, { propertyId: b.propertyId, config: { weekdayFactorsBp: [12_000, 12_000, 12_000, 12_000, 12_000, 12_000, 12_000], seasons: [], occupancySteps: [], leadTimeSteps: [] } });
    await generateRecommendations(b.ctx, { propertyId: b.propertyId, ratePlanId: b.planId, from: '2026-11-05', to: '2026-11-06' });
    const recs = await listRecommendations(b.ctx, { propertyId: b.propertyId, status: 'pending' });
    expect(recs.length).toBeGreaterThan(0);
    await expect(code(approveRecommendations(a.ctx, { propertyId: a.propertyId, ids: recs.map((r) => r.id), idempotencyKey: key() }))).resolves.toBe('nothing_pending');
    expect((await listRecommendations(b.ctx, { propertyId: b.propertyId, status: 'pending' })).length).toBe(recs.length);
  });

  it('booking status is readable only for the hotel the site belongs to', async () => {
    const a = await makeHotel();
    const b = await makeSister(a);
    const booking = await started(a);
    await expect(getBookingStatus(a.ctx, booking.paymentIntentId, a.propertyId)).resolves.toMatchObject({ state: 'awaiting_payment' });
    await expect(code(getBookingStatus(a.ctx, booking.paymentIntentId, b.propertyId))).resolves.toBe('not_found');
  });

  it('a task cannot be assigned to someone with no access to that hotel', async () => {
    const a = await makeHotel();
    const b = await makeSister(a);
    const admin = testAdmin();
    const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, 'x@example.test', 'Other') RETURNING id`, [`test:${key()}`]);
    const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [a.tenantId, users[0]!.id]);
    await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, 'housekeeper')`, [a.tenantId, members[0]!.id, b.propertyId]);
    const task = await createTask(a.ctx, { propertyId: a.propertyId, roomId: a.roomTypes.STD!.roomIds[0]!, kind: 'request' });
    await expect(code(assignTask(a.ctx, { taskId: task.id, expectedVersion: task.version, assigneeMembershipId: members[0]!.id, assigneeLabel: 'Other' }))).resolves.toBe('not_found');
  });
});
