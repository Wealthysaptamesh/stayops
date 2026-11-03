import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClock } from '@stayops/domain';
import { closeTestDb, testAdmin, testDb } from '../../../test-support/fixtures';
import { seedDemo, type SeedResult } from '../src/seed';
import { getToday, guestBalances } from '../../services/src/views';
import { getCalendar } from '../../services/src/views';
import { trialBalance, ledgerBalances } from '../../services/src/ledger';
import { reconcileInventory } from '../../services/src/inventory/availability';
import { listExceptions, getConnectionHealth } from '../../services/src/distribution';
import { salesReport } from '../../services/src/reports';
import { getProductAvailability } from '../../services/src/inventory/availability';
import { makeCtx } from '../../services/src/access';
import type { Ctx } from '../../services/src/context';

describe('synthetic demo seed', () => {
  const now = new Date('2026-11-16T06:30:00Z');
  const clock = new FixedClock(now);
  let seed: SeedResult;
  let ctx: Ctx;
  let otherCtx: Ctx;

  beforeAll(async () => {
    const { db } = await testDb();
    seed = await seedDemo({ db, admin: testAdmin(), clock, now });
    ctx = makeCtx({ db, clock }, seed.hotel.tenantId, 'user:verify');
    otherCtx = makeCtx({ db, clock }, seed.secondTenant.tenantId, 'user:verify');
    // Runs two weeks of real operations, beside every other test file. It took 50 to 90 seconds alone on one laptop.
  }, 300_000);

  afterAll(closeTestDb);

  it('is a 24-room Indian hotel in INR and Asia/Kolkata', async () => {
    const t = await getToday(ctx, seed.hotel.propertyId);
    expect(t.rooms.total).toBe(24);
    expect(t.property).toMatchObject({ currency: 'INR', timezone: 'Asia/Kolkata' });
    expect(t.businessDate).toBe('2026-11-16');
  });

  it('has reservations from multiple sources', async () => {
    const r = await salesReport(ctx, { propertyId: seed.hotel.propertyId, from: '2026-11-01', to: '2026-11-17' });
    const sources = r.channelMix.map((c) => c.source);
    for (const s of ['ota', 'website', 'walk_in', 'phone', 'corporate']) expect(sources).toContain(s);
  });

  it('has an unpaid corporate balance and an OTA receivable', async () => {
    const b = await guestBalances(ctx, seed.hotel.propertyId);
    expect(b.totalByPayer.company ?? 0).toBeGreaterThan(0);
    expect(b.totalByPayer.ota ?? 0).toBeGreaterThan(0);
    const ledger = await ledgerBalances(ctx, seed.hotel.propertyId);
    expect(ledger['1110'] ?? 0).toBeGreaterThan(0);
    expect(ledger['1120'] ?? 0).toBeGreaterThan(0);
  });

  it('has a dirty room due for arrival, maintenance, an exception and a publication failure on Today', async () => {
    const t = await getToday(ctx, seed.hotel.propertyId);
    const kinds = t.attention.map((a) => a.kind);
    expect(kinds).toContain('room_not_ready_for_arrival');
    expect(kinds).toContain('allocation_exception');
    expect(kinds).toContain('channel_update_failed');
    expect(t.rooms.outOfOrder).toBeGreaterThan(0);
    expect((await getConnectionHealth(ctx, seed.hotel.propertyId))[0]).toMatchObject({ simulated: true });
  });

  it('has arrivals, departures and in-house guests today', async () => {
    const t = await getToday(ctx, seed.hotel.propertyId);
    expect(t.arrivals.length).toBeGreaterThanOrEqual(3);
    expect(t.departures.length).toBeGreaterThanOrEqual(2);
    expect(t.inHouse).toBeGreaterThan(0);
  });

  it('has a linked-room fixture sharing physical rooms', async () => {
    const products = await getProductAvailability(ctx, seed.hotel.propertyId, '2026-12-20', '2026-12-21');
    const codes = products.map((p) => p.code);
    expect(codes).toEqual(expect.arrayContaining(['401', '402', '401+402', '403+404', 'TERRACE']));
    const cal = await getCalendar(ctx, { propertyId: seed.hotel.propertyId, from: '2026-12-20', to: '2026-12-21' });
    const total = cal.roomTypes.reduce((s, t) => s + t.rooms.length, 0);
    expect(total).toBe(24);
  });

  it('reconciles: inventory consistent and every journal balances', async () => {
    await expect(reconcileInventory(ctx, seed.hotel.propertyId)).resolves.toEqual([]);
    const tb = await trialBalance(ctx, seed.hotel.propertyId);
    expect(tb.totalDebitMinor).toBe(tb.totalCreditMinor);
    expect(tb.totalDebitMinor).toBeGreaterThan(0);
  });

  it('report figures come from persisted records: recognized revenue equals the ledger', async () => {
    const r = await salesReport(ctx, { propertyId: seed.hotel.propertyId, from: '2026-10-01', to: '2026-11-17' });
    const ledger = await ledgerBalances(ctx, seed.hotel.propertyId);
    expect(r.recognizedRoomRevenueNetMinor).toBe(-(ledger['4000'] as number));
    expect(r.occupiedRoomNights).toBeGreaterThan(0);
  });

  it('keeps a second tenant isolated', async () => {
    const t = await getToday(otherCtx, seed.secondTenant.propertyId);
    expect(t.rooms.total).toBe(12);
    await expect(getToday(otherCtx, seed.hotel.propertyId)).rejects.toThrow();
    await expect(reconcileInventory(otherCtx, seed.secondTenant.propertyId)).resolves.toEqual([]);
    expect(await listExceptions(otherCtx, { propertyId: seed.hotel.propertyId })).toEqual([]);
  });

  it('labels itself synthetic everywhere a person might mistake it for real', async () => {
    const { rows } = await testAdmin().query<{ label: string; verified_by: string | null }>(`SELECT label, verified_by FROM tax_rules WHERE tenant_id = $1`, [seed.hotel.tenantId]);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.label).toMatch(/synthetic/i);
      expect(r.verified_by).toBeNull();
    }
    const { rows: events } = await testAdmin().query<{ synthetic: boolean }>(`SELECT synthetic FROM event_calendar_entries WHERE tenant_id = $1`, [seed.hotel.tenantId]);
    expect(events.every((e) => e.synthetic)).toBe(true);
  });
});
