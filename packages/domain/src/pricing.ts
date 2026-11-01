import { dayOfWeek, diffDays, type LocalDate } from './dates';
import { roundHalfUpDiv } from './money';

/** Property-configured factors in basis points. These are rules, not a trained model, and are labelled as such. */
export interface RuleConfig {
  /** Sunday through Saturday. A leisure hotel lifts weekends; a business hotel may do the reverse. */
  weekdayFactorsBp: number[];
  seasons: Array<{ from: LocalDate; to: LocalDate; factorBp: number; name: string }>;
  occupancySteps: Array<{ minOccupancyBp: number; factorBp: number }>;
  leadTimeSteps: Array<{ minDaysOut: number; factorBp: number }>;
  /** Stable base per room type and plan, so regenerating never compounds on an already adjusted price. */
  baseRatesMinor?: Record<string, number>;
}

export interface RuleReason {
  kind: 'season' | 'weekday' | 'event' | 'occupancy' | 'lead_time' | 'floor' | 'ceiling';
  label: string;
  factorBp?: number;
}

export interface RuleInput {
  baseMinor: number;
  stayDate: LocalDate;
  today: LocalDate;
  occupancyBp: number;
  events: ReadonlyArray<{ name: string; factorBp: number }>;
  config: RuleConfig;
  floorMinor: number;
  ceilingMinor: number;
}

export interface RuleResult {
  candidateMinor: number;
  finalMinor: number;
  reasons: RuleReason[];
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WHOLE_RUPEE = 100;

function bestStep<T extends { factorBp: number }>(steps: readonly T[], matches: (s: T) => boolean, order: (s: T) => number): T | undefined {
  return [...steps].filter(matches).sort((a, b) => order(b) - order(a))[0];
}

/**
 * candidate = base × season × weekday × event × occupancy × lead time, then clamped and rounded.
 * Only the strongest overlapping event applies, so stacked festival entries cannot double-count.
 */
export function computeRuleRate(input: RuleInput): RuleResult {
  const { baseMinor, stayDate, today, occupancyBp, events, config, floorMinor, ceilingMinor } = input;
  if (floorMinor > ceilingMinor) throw new RangeError('Contradictory price bounds: floor is above ceiling');

  const factors: number[] = [];
  const reasons: RuleReason[] = [];

  const season = config.seasons.find((s) => s.from <= stayDate && stayDate < s.to);
  if (season) {
    factors.push(season.factorBp);
    reasons.push({ kind: 'season', label: season.name, factorBp: season.factorBp });
  }

  const dow = dayOfWeek(stayDate);
  const weekdayFactor = config.weekdayFactorsBp[dow] ?? 10_000;
  factors.push(weekdayFactor);
  reasons.push({ kind: 'weekday', label: WEEKDAYS[dow] as string, factorBp: weekdayFactor });

  const event = [...events].sort((a, b) => Math.abs(b.factorBp - 10_000) - Math.abs(a.factorBp - 10_000))[0];
  if (event) {
    factors.push(event.factorBp);
    reasons.push({ kind: 'event', label: event.name, factorBp: event.factorBp });
  }

  const occupancy = bestStep(config.occupancySteps, (s) => occupancyBp >= s.minOccupancyBp, (s) => s.minOccupancyBp);
  if (occupancy) {
    factors.push(occupancy.factorBp);
    reasons.push({ kind: 'occupancy', label: `Occupancy at or above ${occupancy.minOccupancyBp / 100}%`, factorBp: occupancy.factorBp });
  }

  const daysOut = diffDays(today, stayDate);
  const lead = bestStep(config.leadTimeSteps, (s) => daysOut >= s.minDaysOut, (s) => s.minDaysOut);
  if (lead) {
    factors.push(lead.factorBp);
    reasons.push({ kind: 'lead_time', label: `${lead.minDaysOut}+ days out`, factorBp: lead.factorBp });
  }

  // BigInt keeps the product exact; five factors of 10,000 would overflow a double.
  const numerator = factors.reduce((acc, f) => acc * BigInt(f), BigInt(baseMinor));
  const denominator = 10_000n ** BigInt(factors.length);
  const candidateMinor = Number((numerator * 2n + denominator) / (denominator * 2n));

  let clamped = candidateMinor;
  if (clamped < floorMinor) {
    clamped = floorMinor;
    reasons.push({ kind: 'floor', label: 'Held at the price floor' });
  } else if (clamped > ceilingMinor) {
    clamped = ceilingMinor;
    reasons.push({ kind: 'ceiling', label: 'Held at the price ceiling' });
  }
  const rounded = roundHalfUpDiv(clamped, WHOLE_RUPEE) * WHOLE_RUPEE;
  return { candidateMinor, finalMinor: Math.min(Math.max(rounded, floorMinor), ceilingMinor), reasons };
}

export type BulkOperation =
  | { type: 'set'; valueMinor: number }
  | { type: 'add'; valueMinor: number }
  | { type: 'percent'; bp: number };

export function applyBulkOperation(beforeMinor: number, op: BulkOperation): number {
  switch (op.type) {
    case 'set':
      return op.valueMinor;
    case 'add':
      return beforeMinor + op.valueMinor;
    case 'percent':
      return roundHalfUpDiv(roundHalfUpDiv(beforeMinor * (10_000 + op.bp), 10_000), WHOLE_RUPEE) * WHOLE_RUPEE;
  }
}
