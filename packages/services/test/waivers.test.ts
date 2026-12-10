// Closing the day past a failed check: owner only, with a real reason, each one audited, and a streak flagged.
import { addDays } from '@stayops/domain';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { getWaiverSummary, runDayClose } from '../src/day-close';
import { DomainError } from '../src/errors';
import { createReservation } from '../src/reservations';
import { getToday } from '../src/views';

afterAll(closeTestDb);

const arrivalOn = (h: TestHotel, date: string) =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'phone',
    guest: { fullName: 'Asha Rao', phone: '+919800000001' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: date, checkOut: addDays(date, 1), adults: 2, children: 0 }],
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

const REASON = 'Guest phoned, arriving after midnight';

describe('waiving day close checks', () => {
  it('lets only the owner close past a failed check, with a reason of at least ten characters', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await arrivalOn(h, '2026-11-02');
    const close = (actorRole: 'owner' | 'manager', reason: string) => runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: { unresolved_arrivals: reason }, actorRole });
    expect(await errorCode(close('manager', REASON))).toBe('forbidden');
    expect(await errorCode(close('owner', 'late'))).toBe('waiver_reason_short');
    expect((await close('owner', REASON)).status).toBe('closed');

    const { rows } = await testAdmin().query<{ actor: string; summary: { check: string; reason: string } }>(`SELECT actor, summary FROM audit_log WHERE property_id = $1 AND action = 'day_close.waive'`, [h.propertyId]);
    expect(rows.map((r) => [r.summary.check, r.summary.reason])).toContainEqual(['unresolved_arrivals', REASON]);
    expect(rows[0]?.actor).toBeTruthy();
  });

  it('a manager still closes a clean day', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    expect((await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: '2026-11-02', waivers: {}, actorRole: 'manager' })).status).toBe('closed');
  });

  it('counts waived checks, and flags three waived days in a row on Today', async () => {
    const h = await makeHotel({ rooms: { STD: 4 } });
    for (const date of ['2026-11-02', '2026-11-03', '2026-11-04']) {
      // Late evening that day, so the date being closed is not ahead of the hotel's own date.
      h.clock.set(`${date}T22:00:00+05:30`);
      await arrivalOn(h, date);
      await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: date, waivers: { unresolved_arrivals: REASON }, actorRole: 'owner' });
    }
    expect(await getWaiverSummary(h.ctx, h.propertyId)).toEqual({ last30Days: 3, consecutiveDays: 3 });
    const today = await getToday(h.ctx, h.propertyId);
    expect(today.waivedChecks.consecutiveDays).toBe(3);
    expect(today.attention.map((a) => a.kind)).toContain('waiver_streak');
  });
});
