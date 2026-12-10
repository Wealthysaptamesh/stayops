// Overdue departures and money unpaid after departure: shown on Today with days and amount, and blocking day close
// until fixed or waived one by one by the owner. A waiver stands until the item is resolved.
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { getCloseChecks, runDayClose } from '../src/day-close';
import { DomainError } from '../src/errors';
import { createReservation } from '../src/reservations';
import { randomUUID } from 'node:crypto';
import { postAddon } from '../src/folio';
import { checkIn } from '../src/stay';
import { getToday } from '../src/views';

afterAll(closeTestDb);

const book = (h: TestHotel, from: string, to: string, name: string) =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'phone',
    guest: { fullName: name, phone: '+919800000001' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: from, checkOut: to, adults: 2, children: 0 }],
    idempotencyKey: key(),
  });

const errorCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

const setBusinessDate = (h: TestHotel, date: string) => testAdmin().query(`UPDATE property_close_state SET business_date = $1 WHERE property_id = $2`, [date, h.propertyId]);

const REASON = 'Agreed to settle by bank transfer';

describe('overdue departures and unpaid balances', () => {
  it('Today names them with days overdue and the amount, and Day close blocks on each one', async () => {
    const h = await makeHotel({ rooms: { STD: 4 } });
    const stayed = await book(h, '2026-11-02', '2026-11-03', 'Stayed Over');
    await checkIn(h.ctx, { reservationId: stayed.reservationId, expectedVersion: stayed.version, canOverride: false });
    const left = await book(h, '2026-11-02', '2026-11-03', 'Left Owing');
    await checkIn(h.ctx, { reservationId: left.reservationId, expectedVersion: left.version, canOverride: false });
    await postAddon(h.ctx, { folioId: left.folioId, sourceLineId: randomUUID(), description: 'Dinner', netMinor: 100_000, serviceDate: '2026-11-02' });
    // Checkout refuses an unsettled guest bill, so this is how a leak looks: marked left with the bill still owing.
    await testAdmin().query(`UPDATE reservations SET status = 'checked_out' WHERE id = $1`, [left.reservationId]);
    await testAdmin().query(`UPDATE reservation_items SET status = 'checked_out', actual_departure = '2026-11-03' WHERE reservation_id = $1`, [left.reservationId]);
    await setBusinessDate(h, '2026-11-04');

    const today = await getToday(h.ctx, h.propertyId);
    const overdue = today.attention.find((a) => a.kind === 'overdue_departure');
    // Departure was 3 November; on 4 November that is one day. Room nights post at close, so nothing is due yet.
    expect(overdue?.detail).toBe(`1 day overdue · Reservation ${stayed.code}`);
    const unpaid = today.attention.find((a) => a.kind === 'unpaid_after_departure');
    expect(unpaid?.title).toMatch(/^Left Owing left owing /);
    expect(unpaid?.detail).toBe(`1 day overdue since departure · Reservation ${left.code}`);

    const checks = await getCloseChecks(h.ctx, h.propertyId);
    expect(checks.find((c) => c.code === 'overdue_departures')).toMatchObject({ severity: 'blocking', waivablePerItem: true, refs: [stayed.code] });
    expect(checks.find((c) => c.code === 'unpaid_balances')?.refs).toEqual([left.code]);
    expect(checks.find((c) => c.code === 'unpaid_balances')?.details?.[left.code]?.amountMinor).toBeGreaterThan(0);
  });

  it('only the owner closes past them, one reason for each, and the waiver carries to the next day', async () => {
    const h = await makeHotel({ rooms: { STD: 4 } });
    const stayed = await book(h, '2026-11-02', '2026-11-03', 'Stayed Over');
    await checkIn(h.ctx, { reservationId: stayed.reservationId, expectedVersion: stayed.version, canOverride: false });
    await setBusinessDate(h, '2026-11-04');
    h.clock.set('2026-11-04T22:00:00+05:30');
    const close = (date: string, waivers: Record<string, string>, actorRole: 'owner' | 'manager' = 'owner') => runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: date, waivers, actorRole });

    expect(await errorCode(close('2026-11-04', {}))).toBe('close_blocked');
    expect(await errorCode(close('2026-11-04', { [`overdue_departures:${stayed.code}`]: REASON }, 'manager'))).toBe('forbidden');
    expect((await close('2026-11-04', { [`overdue_departures:${stayed.code}`]: REASON })).status).toBe('closed');

    h.clock.set('2026-11-05T22:00:00+05:30');
    const next = await getCloseChecks(h.ctx, h.propertyId);
    expect(next.find((c) => c.code === 'overdue_departures')).toBeUndefined();
    expect(next.find((c) => c.code === 'overdue_departures_waived')).toMatchObject({ severity: 'info', refs: [stayed.code] });
  });
});
