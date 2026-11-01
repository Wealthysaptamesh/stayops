import { afterAll, describe, expect, it } from 'vitest';
import { key, closeTestDb, makeHotel, testAdmin } from '../../../test-support/fixtures';
import { createReservation } from '../../services/src/reservations';
import { collectPayment } from '../../services/src/folio';
import { runRestoreDrill } from '../src/restore-drill';

afterAll(closeTestDb);

describe('T18 restore drill', () => {
  it('restores into an isolated database and reconciles claims, ledger and outbox', async () => {
    const h = await makeHotel();
    const r = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Drill Guest' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 1, children: 0 }], idempotencyKey: key() });
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 100_000, idempotencyKey: key() });

    const report = await runRestoreDrill({ sourceAdminUrl: process.env.TEST_DATABASE_ADMIN_URL as string, targetDatabase: 'stayops_restore_drill_test', targetSeconds: 300 });

    expect(report.passed).toBe(true);
    expect(report.checks.map((c) => c.name)).toEqual(expect.arrayContaining(['room_night_claims', 'journal_totals', 'outbox_events', 'unbalanced_entries', 'duplicate_claims', 'row_security', 'immutable_triggers']));
    expect(report.checks.every((c) => c.ok)).toBe(true);
    const claims = report.checks.find((c) => c.name === 'room_night_claims')!;
    expect(claims.restored).toBe(claims.source);
    expect(report.durationSeconds).toBeLessThan(300);
    expect(report.targetDatabase).toBe('stayops_restore_drill_test');

    const { rows } = await testAdmin().query(`SELECT 1 FROM pg_database WHERE datname = 'stayops_restore_drill_test'`);
    expect(rows).toHaveLength(0);
  }, 180_000);

  it('refuses to overwrite anything that is not a dedicated drill database', async () => {
    await expect(runRestoreDrill({ sourceAdminUrl: process.env.TEST_DATABASE_ADMIN_URL as string, targetDatabase: 'stayops', targetSeconds: 300 })).rejects.toThrow(/drill/i);
  });
});
