// A manager can agree a price for one booking at the desk. It replaces the rate card and any extra-guest charge for
// those nights only; tax still comes from the hotel's own tax rules, the price is kept in the booking's immutable
// nightly price lines, and the audit log records that it was set by hand. The rate card itself never changes.
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, makeHotel, testAdmin } from '../../../test-support/fixtures';
import { createQuote } from '../src/quotes';
import { createReservation } from '../src/reservations';

afterAll(closeTestDb);

const rows = async <T>(sql: string, params: unknown[]) => (await testAdmin().query(sql, params)).rows as T[];

describe('a price set by hand for one booking', () => {
  it('quotes the stay at that price a night, with tax from the hotel rules and no extra-guest charge', async () => {
    const h = await makeHotel();
    const q = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-04', adults: 2, children: 0, nightlyRateMinor: 123_400 });
    expect(q.nights.map((n) => n.baseMinor)).toEqual([123_400, 123_400]);
    expect(q.nights.map((n) => n.supplementMinor)).toEqual([0, 0]);
    // The test hotel's synthetic room tax is 6% CGST plus 6% SGST, added on top.
    expect(q.nights.map((n) => n.taxMinor)).toEqual([14_808, 14_808]);
    expect(q.totalMinor).toBe(2 * (123_400 + 14_808));
  });

  it('books at that price, keeps it with the booking, and records it in the audit log', async () => {
    const h = await makeHotel();
    const r = await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'phone',
      guest: { fullName: 'Asha Rao' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-04', adults: 2, children: 0, nightlyRateMinor: 99_900 }],
      idempotencyKey: randomUUID(),
    });
    const lines = await rows<{ base_minor: number; gross_minor: number }>(`SELECT base_minor, gross_minor FROM charge_schedule_lines WHERE item_id = $1 ORDER BY service_date`, [r.itemIds[0]]);
    expect(lines.map((l) => l.base_minor)).toEqual([99_900, 99_900]);
    expect(r.totalMinor).toBe(lines.reduce((s, l) => s + l.gross_minor, 0));
    const [booked] = await rows<{ booked_total_minor: number }>(`SELECT booked_total_minor FROM reservations WHERE id = $1`, [r.reservationId]);
    expect(booked!.booked_total_minor).toBe(r.totalMinor);
    const [entry] = await rows<{ summary: { customNightlyRatesMinor?: number[] } }>(`SELECT summary FROM audit_log WHERE entity_id = $1 AND action = 'reservation.create'`, [r.reservationId]);
    expect(entry!.summary.customNightlyRatesMinor).toEqual([99_900]);
  });

  it('can price nights the rate card has no rate for, which otherwise cannot be sold', async () => {
    const h = await makeHotel({ rateDays: 5 });
    const stay = { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-12-20', checkOut: '2026-12-21', adults: 2, children: 0 };
    await expect(createQuote(h.ctx, stay)).rejects.toThrow(/No rate is set/);
    expect((await createQuote(h.ctx, { ...stay, nightlyRateMinor: 150_000 })).nights[0]!.baseMinor).toBe(150_000);
  });

  it('leaves the rate card as it was', async () => {
    const h = await makeHotel();
    const stay = { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 2, children: 0 };
    await createReservation(h.ctx, { propertyId: h.propertyId, source: 'walk_in', guest: { fullName: 'Ravi Kumar' }, items: [{ ...stay, nightlyRateMinor: 50_000 }], idempotencyKey: randomUUID() });
    expect((await createQuote(h.ctx, stay)).nights[0]!.baseMinor).toBe(300_000);
  });

  it('refuses a price that is not a positive whole number of paise', async () => {
    const h = await makeHotel();
    const stay = { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 2, children: 0 };
    for (const bad of [0, -100, 12.5]) await expect(createQuote(h.ctx, { ...stay, nightlyRateMinor: bad })).rejects.toThrow(/price a night/);
  });
});
