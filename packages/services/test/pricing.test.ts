import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import {
  commitBulkRates,
  getRateGrid,
  lockRateCell,
  previewBulkRates,
  rollbackBulkRates,
  setRateCell,
  setGuardrail,
} from '../src/pricing/bulk';
import { addEventEntry, approveRecommendations, generateRecommendations, listRecommendations, saveRuleSet } from '../src/pricing/rules';
import { createReservation, getReservation } from '../src/reservations';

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

const range = { from: '2026-11-10', to: '2026-11-13' };

const scope = (h: TestHotel, extra = {}) => ({ roomTypeIds: [h.roomTypes.STD!.id], ratePlanIds: [h.planId], ...range, ...extra });
const cell = async (h: TestHotel, date: string, plan = h.planId) => {
  const grid = await getRateGrid(h.ctx, { propertyId: h.propertyId, from: date, to: date.slice(0, 8) + String(Number(date.slice(8)) + 1).padStart(2, '0') });
  return grid.find((c) => c.stayDate === date && c.ratePlanId === plan)!;
};

describe('T08 bulk rate protocol', () => {
  it('previews exact before and after values without changing anything', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    const p = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h), operation: { type: 'percent', bp: 1000 } });
    expect(p.summary).toMatchObject({ selected: 3, willChange: 3, excludedLocked: 0, excludedProtected: 0 });
    expect(p.cells[0]).toMatchObject({ beforeMinor: 300_000, afterMinor: 330_000 });
    expect((await cell(h, '2026-11-10')).amountMinor).toBe(300_000);
  });

  it('applying the same batch twice does not compound the percentage', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    const p = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h), operation: { type: 'percent', bp: 1000 } });
    const k = key();
    await commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: k });
    await commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: k });
    await commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() });
    expect((await cell(h, '2026-11-10')).amountMinor).toBe(330_000);
  });

  it('rejects a commit when a selected cell changed after preview, and applies nothing', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    const p = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h), operation: { type: 'percent', bp: 1000 } });
    const c = await cell(h, '2026-11-11');
    await setRateCell(h.ctx, { rateDayId: c.id, expectedVersion: c.version, amountMinor: 280_000 });
    await expect(code(commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() }))).resolves.toBe('stale_preview');
    expect((await cell(h, '2026-11-10')).amountMinor).toBe(300_000);
    expect((await cell(h, '2026-11-11')).amountMinor).toBe(280_000);
    await expect(code(commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() }))).resolves.toBe('stale_preview');
  });

  it('rejects an expired preview', async () => {
    const h = await makeHotel();
    const p = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h), operation: { type: 'add', valueMinor: 10_000 } });
    h.clock.advanceMinutes(31);
    await expect(code(commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() }))).resolves.toBe('preview_expired');
  });

  it('never moves a price past its floor or ceiling and says which cells were clamped', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    await setGuardrail(h.ctx, { propertyId: h.propertyId, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, floorMinor: 280_000, ceilingMinor: 320_000 });
    const down = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h), operation: { type: 'percent', bp: -5000 } });
    expect(down.summary.clampedFloor).toBe(3);
    expect(down.cells[0]).toMatchObject({ afterMinor: 280_000, clamped: 'floor' });
    const up = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h), operation: { type: 'set', valueMinor: 999_900 } });
    expect(up.summary.clampedCeiling).toBe(3);
    await commitBulkRates(h.ctx, { batchId: down.batchId, idempotencyKey: key() });
    expect((await cell(h, '2026-11-10')).amountMinor).toBe(280_000);
  });

  it('excludes locked dates and protected plans, and shows them in the preview', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    const c = await cell(h, '2026-11-11');
    await lockRateCell(h.ctx, { rateDayId: c.id, locked: true });
    const p = await previewBulkRates(h.ctx, {
      propertyId: h.propertyId,
      scope: scope(h, { ratePlanIds: [h.planId, h.corporatePlanId] }),
      operation: { type: 'percent', bp: 1000 },
    });
    expect(p.summary).toMatchObject({ selected: 6, willChange: 2, excludedLocked: 1, excludedProtected: 3 });
    await commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() });
    expect((await cell(h, '2026-11-11')).amountMinor).toBe(300_000);
    expect((await cell(h, '2026-11-10', h.corporatePlanId)).amountMinor).toBe(240_000);
  });

  it('filters by weekday', async () => {
    const h = await makeHotel();
    // 2026-11-13 is a Friday, 14 Saturday, 15 Sunday.
    const p = await previewBulkRates(h.ctx, {
      propertyId: h.propertyId,
      scope: scope(h, { from: '2026-11-13', to: '2026-11-16', weekdays: [5, 6] }),
      operation: { type: 'add', valueMinor: 10_000 },
    });
    expect(p.cells.map((x) => x.stayDate).sort()).toEqual(['2026-11-13', '2026-11-14']);
  });

  it('filters by projected occupancy, distinct from guest-count supplements', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'phone',
      guest: { fullName: 'Occupied' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }],
      idempotencyKey: key(),
    });
    const p = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h, { minOccupancyBp: 5000 }), operation: { type: 'add', valueMinor: 10_000 } });
    expect(p.cells.map((x) => x.stayDate)).toEqual(['2026-11-10']);
  });

  it('existing reservations keep their booked price', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    const r = await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'phone',
      guest: { fullName: 'Booked' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }],
      idempotencyKey: key(),
    });
    const p = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h), operation: { type: 'percent', bp: 5000 } });
    await commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() });
    expect((await getReservation(h.ctx, r.reservationId)).items[0]!.schedule[0]!.baseMinor).toBe(300_000);
  });

  it('rollback restores untouched cells, keeps newer edits and reports them as conflicts', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    const p = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h), operation: { type: 'percent', bp: 1000 } });
    await commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() });
    const edited = await cell(h, '2026-11-12');
    await setRateCell(h.ctx, { rateDayId: edited.id, expectedVersion: edited.version, amountMinor: 450_000 });
    const result = await rollbackBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() });
    expect(result.restored).toBe(2);
    expect(result.conflicts.map((c) => c.stayDate)).toEqual(['2026-11-12']);
    expect((await cell(h, '2026-11-10')).amountMinor).toBe(300_000);
    expect((await cell(h, '2026-11-12')).amountMinor).toBe(450_000);
  });

  it('rollback is itself safe to replay', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    const p = await previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: scope(h), operation: { type: 'percent', bp: 1000 } });
    await commitBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() });
    await rollbackBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() });
    await expect(code(rollbackBulkRates(h.ctx, { batchId: p.batchId, idempotencyKey: key() }))).resolves.toBe('invalid_state');
  });

  it('caps the size of one batch and asks for sub-batches', async () => {
    const h = await makeHotel();
    await expect(
      code(previewBulkRates(h.ctx, { propertyId: h.propertyId, scope: { from: '2026-01-01', to: '2036-01-01' }, operation: { type: 'add', valueMinor: 1 } })),
    ).resolves.toBe('batch_too_large');
  });

  it('single-cell edits refuse stale versions', async () => {
    const h = await makeHotel();
    const c = await cell(h, '2026-11-10');
    await setRateCell(h.ctx, { rateDayId: c.id, expectedVersion: c.version, amountMinor: 310_000 });
    await expect(code(setRateCell(h.ctx, { rateDayId: c.id, expectedVersion: c.version, amountMinor: 320_000 }))).resolves.toBe('version_conflict');
  });
});

describe('T17 honest pricing rules', () => {
  const config = {
    weekdayFactorsBp: [10000, 10000, 10000, 10000, 10000, 12000, 12000],
    seasons: [],
    occupancySteps: [],
    leadTimeSteps: [],
  };

  it('labels recommendations as rules and never publishes a pending one', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    await saveRuleSet(h.ctx, { propertyId: h.propertyId, config });
    const created = await generateRecommendations(h.ctx, { propertyId: h.propertyId, from: '2026-11-13', to: '2026-11-15', ratePlanId: h.planId });
    expect(created).toBeGreaterThan(0);
    const recs = await listRecommendations(h.ctx, { propertyId: h.propertyId, status: 'pending' });
    expect(recs[0]).toMatchObject({ computationMode: 'rules', ruleSetVersion: 1 });
    expect(recs[0]!.reasons.length).toBeGreaterThan(0);
    expect((await cell(h, '2026-11-14')).amountMinor).toBe(300_000);
  });

  it('approval applies through the same guarded batch; locked dates stay pinned', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    await saveRuleSet(h.ctx, { propertyId: h.propertyId, config });
    const pinned = await cell(h, '2026-11-14');
    await lockRateCell(h.ctx, { rateDayId: pinned.id, locked: true });
    await generateRecommendations(h.ctx, { propertyId: h.propertyId, from: '2026-11-13', to: '2026-11-15', ratePlanId: h.planId });
    const recs = await listRecommendations(h.ctx, { propertyId: h.propertyId, status: 'pending' });
    expect(recs.find((r) => r.stayDate === '2026-11-14')).toBeUndefined();
    await approveRecommendations(h.ctx, { propertyId: h.propertyId, ids: recs.map((r) => r.id), idempotencyKey: key() });
    expect((await cell(h, '2026-11-13')).amountMinor).toBe(360_000);
    expect((await cell(h, '2026-11-14')).amountMinor).toBe(300_000);
  });

  it('regenerating after approval suggests nothing new, so factors never compound', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    await saveRuleSet(h.ctx, { propertyId: h.propertyId, config });
    await generateRecommendations(h.ctx, { propertyId: h.propertyId, from: '2026-11-13', to: '2026-11-14', ratePlanId: h.planId });
    const recs = await listRecommendations(h.ctx, { propertyId: h.propertyId, status: 'pending' });
    await approveRecommendations(h.ctx, { propertyId: h.propertyId, ids: recs.map((r) => r.id), idempotencyKey: key() });
    expect((await cell(h, '2026-11-13')).amountMinor).toBe(360_000);
    const again = await generateRecommendations(h.ctx, { propertyId: h.propertyId, from: '2026-11-13', to: '2026-11-14', ratePlanId: h.planId });
    expect(again).toBe(0);
  });

  it('only verified events affect prices; unverified synthetic entries are ignored', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    await saveRuleSet(h.ctx, { propertyId: h.propertyId, config: { ...config, weekdayFactorsBp: Array(7).fill(10000) } });
    await addEventEntry(h.ctx, { propertyId: h.propertyId, name: 'Unverified fair', location: 'Pune', fromDate: '2026-11-17', toDate: '2026-11-18', factorBp: 15000, source: 'Fixture', synthetic: true });
    await addEventEntry(h.ctx, { propertyId: h.propertyId, name: 'Verified fixture', location: 'Pune', fromDate: '2026-11-18', toDate: '2026-11-19', factorBp: 13000, source: 'Fixture', synthetic: true, verifiedBy: 'manager' });
    await generateRecommendations(h.ctx, { propertyId: h.propertyId, from: '2026-11-17', to: '2026-11-19', ratePlanId: h.planId });
    const recs = await listRecommendations(h.ctx, { propertyId: h.propertyId, status: 'pending' });
    expect(recs.map((r) => [r.stayDate, r.suggestedMinor])).toEqual([['2026-11-18', 390_000]]);
  });

  it('does not recommend protected corporate rates', async () => {
    const h = await makeHotel({ ratesMinor: { STD: 300_000 } });
    await saveRuleSet(h.ctx, { propertyId: h.propertyId, config });
    await expect(code(generateRecommendations(h.ctx, { propertyId: h.propertyId, from: '2026-11-13', to: '2026-11-15', ratePlanId: h.corporatePlanId }))).resolves.toBe('protected_rate_plan');
  });
});
