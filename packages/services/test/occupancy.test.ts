// One count of rooms left to sell, shared by Today, the Calendar and channel availability. A guest still in house past
// their departure holds no claim for the night, but their room cannot be sold.
import { withTenant } from '@stayops/db';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { roomTypeOccupancyTx } from '../src/inventory/occupancy';
import { createReservation } from '../src/reservations';
import { checkIn } from '../src/stay';
import { getCalendar, getToday } from '../src/views';

afterAll(closeTestDb);

const book = (h: TestHotel, from: string, to: string) =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'phone',
    guest: { fullName: 'Asha Rao', phone: '+919800000001' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: from, checkOut: to, adults: 2, children: 0 }],
    idempotencyKey: key(),
  });

/** The business date moves only through day close; these tests set it directly to reach an overstay quickly. */
const setBusinessDate = (h: TestHotel, date: string) => testAdmin().query(`UPDATE property_close_state SET business_date = $1 WHERE property_id = $2`, [date, h.propertyId]);

describe('rooms left to sell', () => {
  it('counts a guest still in house past departure as taking a room, up to the business date only', async () => {
    const h = await makeHotel({ rooms: { STD: 4 } });
    const r = await book(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    const cells = (businessDate: string) => withTenant(h.ctx.db, h.ctx.tenantId, (tx) => roomTypeOccupancyTx(tx, h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-05', businessDate }));

    const onTime = await cells('2026-11-02');
    expect(onTime.map((c) => [c.stayDate, c.available, c.overstays])).toEqual([['2026-11-02', 3, 0], ['2026-11-03', 4, 0], ['2026-11-04', 4, 0]]);

    const late = await cells('2026-11-03');
    expect(late.map((c) => [c.stayDate, c.available, c.overstays])).toEqual([['2026-11-02', 3, 0], ['2026-11-03', 3, 1], ['2026-11-04', 4, 0]]);
  });

  it('Today and the Calendar agree: one room occupied of four leaves three', async () => {
    const h = await makeHotel({ rooms: { STD: 4 } });
    const r = await book(h, '2026-11-02', '2026-11-03');
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await setBusinessDate(h, '2026-11-03');

    const today = await getToday(h.ctx, h.propertyId);
    expect(today.rooms).toMatchObject({ total: 4, occupied: 1, available: 3 });

    const calendar = await getCalendar(h.ctx, { propertyId: h.propertyId, from: '2026-11-03', to: '2026-11-04' });
    expect(calendar.days['2026-11-03']?.[h.roomTypes.STD!.id]?.available).toBe(3);
  });
});
