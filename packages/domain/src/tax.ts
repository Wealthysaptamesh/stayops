import type { LocalDate } from './dates';
import { allocateByWeights, applyBasisPoints, roundHalfUpDiv } from './money';

export interface TaxComponent {
  code: string;
  rateBp: number;
}

export interface TaxRule {
  id: string;
  category: string;
  effectiveFrom: LocalDate;
  effectiveTo: LocalDate | null;
  inclusive: boolean;
  minRateMinor: number;
  maxRateMinor: number | null;
  components: TaxComponent[];
}

export interface TaxResult {
  ruleId: string;
  inclusive: boolean;
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
  components: Array<TaxComponent & { amountMinor: number }>;
}

/** Selects the rule effective on the service date for the given rate. effective_to is exclusive. */
export function selectTaxRule(
  rules: readonly TaxRule[],
  category: string,
  serviceDate: LocalDate,
  rateMinor: number,
): TaxRule | null {
  return (
    rules.find(
      (r) =>
        r.category === category &&
        r.effectiveFrom <= serviceDate &&
        (r.effectiveTo === null || serviceDate < r.effectiveTo) &&
        rateMinor >= r.minRateMinor &&
        (r.maxRateMinor === null || rateMinor <= r.maxRateMinor),
    ) ?? null
  );
}

export function computeTax(amountMinor: number, rule: TaxRule): TaxResult {
  const totalBp = rule.components.reduce((s, c) => s + c.rateBp, 0);
  let netMinor: number;
  let taxMinor: number;
  if (rule.inclusive) {
    netMinor = roundHalfUpDiv(amountMinor * 10_000, 10_000 + totalBp);
    taxMinor = amountMinor - netMinor;
  } else {
    netMinor = amountMinor;
    taxMinor = applyBasisPoints(amountMinor, totalBp);
  }
  const amounts = totalBp > 0 ? allocateByWeights(taxMinor, rule.components.map((c) => c.rateBp)) : rule.components.map(() => 0);
  return {
    ruleId: rule.id,
    inclusive: rule.inclusive,
    netMinor,
    taxMinor,
    grossMinor: netMinor + taxMinor,
    components: rule.components.map((c, i) => ({ ...c, amountMinor: amounts[i] ?? 0 })),
  };
}
