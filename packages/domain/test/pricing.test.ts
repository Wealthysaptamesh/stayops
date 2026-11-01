import { describe, expect, it } from 'vitest';
import { applyBulkOperation, computeRuleRate, type RuleConfig } from '../src/pricing';

const leisure: RuleConfig = {
  weekdayFactorsBp: [10000, 10000, 10000, 10000, 10000, 12000, 12000],
  seasons: [],
  occupancySteps: [],
  leadTimeSteps: [],
};

describe('computeRuleRate', () => {
  it('reproduces the TRD fixture: ₹3,000 × 1.00 × 1.20 × 1.30 × 1.10 × 1.00 = ₹5,148, capped at ₹5,000', () => {
    const config: RuleConfig = {
      weekdayFactorsBp: [12000, 12000, 12000, 12000, 12000, 12000, 12000],
      seasons: [{ from: '2026-01-01', to: '2027-01-01', factorBp: 10000, name: 'Base season' }],
      occupancySteps: [{ minOccupancyBp: 0, factorBp: 11000 }],
      leadTimeSteps: [{ minDaysOut: 0, factorBp: 10000 }],
    };
    const event = { name: 'Fixture event', factorBp: 13000 };
    const uncapped = computeRuleRate({ baseMinor: 300_000, stayDate: '2026-11-14', today: '2026-11-02', occupancyBp: 5000, events: [event], config, floorMinor: 100_000, ceilingMinor: 900_000 });
    expect(uncapped.candidateMinor).toBe(514_800);
    expect(uncapped.finalMinor).toBe(514_800);
    const capped = computeRuleRate({ baseMinor: 300_000, stayDate: '2026-11-14', today: '2026-11-02', occupancyBp: 5000, events: [event], config, floorMinor: 100_000, ceilingMinor: 500_000 });
    expect(capped.finalMinor).toBe(500_000);
    expect(capped.reasons.map((r) => r.kind)).toEqual(['season', 'weekday', 'event', 'occupancy', 'lead_time', 'ceiling']);
  });

  it('weekend premium is configuration, so a business hotel can reverse it', () => {
    const business: RuleConfig = { ...leisure, weekdayFactorsBp: [8000, 11000, 11000, 11000, 11000, 11000, 8000] };
    const input = { baseMinor: 300_000, today: '2026-11-02', occupancyBp: 5000, events: [], floorMinor: 0, ceilingMinor: 900_000 };
    const saturday = '2026-11-07';
    const tuesday = '2026-11-03';
    expect(computeRuleRate({ ...input, stayDate: saturday, config: leisure }).finalMinor).toBe(360_000);
    expect(computeRuleRate({ ...input, stayDate: tuesday, config: leisure }).finalMinor).toBe(300_000);
    expect(computeRuleRate({ ...input, stayDate: saturday, config: business }).finalMinor).toBe(240_000);
    expect(computeRuleRate({ ...input, stayDate: tuesday, config: business }).finalMinor).toBe(330_000);
  });

  it('applies only the strongest overlapping event so factors are not double-counted', () => {
    const r = computeRuleRate({
      baseMinor: 100_000,
      stayDate: '2026-11-03',
      today: '2026-11-02',
      occupancyBp: 0,
      events: [{ name: 'A', factorBp: 12000 }, { name: 'B', factorBp: 15000 }],
      config: leisure,
      floorMinor: 0,
      ceilingMinor: 900_000,
    });
    expect(r.finalMinor).toBe(150_000);
    expect(r.reasons.filter((x) => x.kind === 'event')).toHaveLength(1);
  });

  it('rejects contradictory bounds rather than guessing', () => {
    expect(() => computeRuleRate({ baseMinor: 1, stayDate: '2026-11-03', today: '2026-11-02', occupancyBp: 0, events: [], config: leisure, floorMinor: 200, ceilingMinor: 100 })).toThrow(/bounds/);
  });

  it('is deterministic for a fixed fixture', () => {
    const args = { baseMinor: 271_300, stayDate: '2026-11-07', today: '2026-11-02', occupancyBp: 7300, events: [], config: leisure, floorMinor: 0, ceilingMinor: 900_000 };
    expect(computeRuleRate(args)).toEqual(computeRuleRate(args));
  });
});

describe('applyBulkOperation', () => {
  it('sets, adds and applies a percentage', () => {
    expect(applyBulkOperation(300_000, { type: 'set', valueMinor: 250_000 })).toBe(250_000);
    expect(applyBulkOperation(300_000, { type: 'add', valueMinor: -50_000 })).toBe(250_000);
    expect(applyBulkOperation(300_000, { type: 'percent', bp: 1000 })).toBe(330_000);
  });
  it('rounds percentage results to whole rupees by default', () => {
    expect(applyBulkOperation(333_333, { type: 'percent', bp: 500 })).toBe(350_000);
  });
});
