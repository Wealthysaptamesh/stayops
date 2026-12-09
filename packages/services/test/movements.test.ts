// Today and Day close read arrivals and departures from one query, so they cannot disagree.
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { getCloseChecks } from '../src/day-close';
import { createReservation } from '../src/reservations';
import { checkIn } from '../src/stay';
import { getToday } from '../src/views';

afterAll(closeTestDb);

const book = (h: TestHotel, from: string, to: string, name = 'Asha Rao') =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'phone',
    guest: { fullName: name, phone: '+919800000001' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: from, checkOut: to, adults: 2, children: 0 }],
    idempotencyKey: key(),
  });

const setBusinessDate = (h: TestHotel, date: string) => testAdmin().query(`UPDATE property_close_state SET business_date = $1 WHERE property_id = $2`, [date, h.propertyId]);

describe('arrivals and departures', () => {
  it('Today lists the same unresolved arrivals and departures Day close blocks on, overdue ones marked', async () => {
    const h = await makeHotel({ rooms: { STD: 4 } });
    const late = await book(h, '2026-11-02', '2026-11-05', 'Late Arrival');
    const due = await book(h, '2026-11-04', '2026-11-06', 'Due Today');
    const staying = await book(h, '2026-11-02', '2026-11-03', 'Stayed Over');
    await checkIn(h.ctx, { reservationId: staying.reservationId, expectedVersion: staying.version, canOverride: false });
    await setBusinessDate(h, '2026-11-04');

    const today = await getToday(h.ctx, h.propertyId);
    const arrivals = today.arrivals.map((a) => [a.code, a.daysOverdue]);
    expect(arrivals).toEqual(expect.arrayContaining([[late.code, 2], [due.code, 0]]));
    expect(today.arrivals).toHaveLength(2);
    expect(today.departures.map((d) => [d.code, d.daysOverdue])).toEqual([[staying.code, 1]]);

    const checks = await getCloseChecks(h.ctx, h.propertyId);
    const refs = (code: string) => checks.find((c) => c.code === code)?.refs ?? [];
    expect(refs('unresolved_arrivals').sort()).toEqual(today.arrivals.filter((a) => a.status === 'confirmed').map((a) => a.code).sort());
    expect(refs('unresolved_departures')).toEqual(today.departures.filter((d) => d.status === 'checked_in' && d.daysOverdue === 0).map((d) => d.code));
    expect(refs('overdue_departures')).toEqual(today.departures.filter((d) => d.status === 'checked_in' && d.daysOverdue > 0).map((d) => d.code));
  });
});
