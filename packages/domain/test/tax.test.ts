import { describe, expect, it } from 'vitest';
import { computeTax, selectTaxRule, type TaxRule } from '../src/tax';

// Synthetic rates for arithmetic tests only. Not statements about current GST law.
const exclusive: TaxRule = {
  id: 'rule-ex',
  category: 'room',
  effectiveFrom: '2026-01-01',
  effectiveTo: null,
  inclusive: false,
  minRateMinor: 0,
  maxRateMinor: null,
  components: [
    { code: 'CGST', rateBp: 625 },
    { code: 'SGST', rateBp: 625 },
  ],
};

describe('computeTax', () => {
  it('adds tax on an exclusive price', () => {
    const r = computeTax(100_000, exclusive);
    expect(r).toMatchObject({ netMinor: 100_000, taxMinor: 12_500, grossMinor: 112_500 });
    expect(r.components).toEqual([
      { code: 'CGST', rateBp: 625, amountMinor: 6_250 },
      { code: 'SGST', rateBp: 625, amountMinor: 6_250 },
    ]);
  });

  it('extracts tax from an inclusive price and still sums to the gross', () => {
    const r = computeTax(100_000, { ...exclusive, id: 'rule-in', inclusive: true });
    expect(r.grossMinor).toBe(100_000);
    expect(r.netMinor + r.taxMinor).toBe(100_000);
    expect(r.components.reduce((s, c) => s + c.amountMinor, 0)).toBe(r.taxMinor);
  });

  it('keeps split components summing exactly to tax on odd amounts', () => {
    const r = computeTax(333, exclusive);
    expect(r.components.reduce((s, c) => s + c.amountMinor, 0)).toBe(r.taxMinor);
  });

  it('records the rule in the snapshot so history survives rule changes', () => {
    expect(computeTax(100, exclusive).ruleId).toBe('rule-ex');
  });
});

describe('selectTaxRule', () => {
  const later: TaxRule = { ...exclusive, id: 'rule-later', effectiveFrom: '2026-12-01' };
  const closed: TaxRule = { ...exclusive, effectiveTo: '2026-12-01' };

  it('selects by service date, not today', () => {
    expect(selectTaxRule([closed, later], 'room', '2026-11-15', 100)?.id).toBe('rule-ex');
    expect(selectTaxRule([closed, later], 'room', '2026-12-15', 100)?.id).toBe('rule-later');
  });

  it('selects by rate band', () => {
    const low: TaxRule = { ...exclusive, id: 'low', maxRateMinor: 750_000 };
    const high: TaxRule = { ...exclusive, id: 'high', minRateMinor: 750_001 };
    expect(selectTaxRule([low, high], 'room', '2026-11-15', 750_000)?.id).toBe('low');
    expect(selectTaxRule([low, high], 'room', '2026-11-15', 750_001)?.id).toBe('high');
  });

  it('returns null when nothing is configured instead of inventing a rate', () => {
    expect(selectTaxRule([], 'room', '2026-11-15', 100)).toBeNull();
  });
});
