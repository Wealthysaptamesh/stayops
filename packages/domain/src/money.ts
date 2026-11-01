/** Integer division rounding half away from zero. Inputs must be safe integers. */
export function roundHalfUpDiv(numerator: number, denominator: number): number {
  if (denominator <= 0) throw new RangeError('denominator must be positive');
  const sign = numerator < 0 ? -1 : 1;
  const abs = Math.abs(numerator);
  const quotient = Math.floor(abs / denominator);
  const remainder = abs - quotient * denominator;
  const rounded = remainder * 2 >= denominator ? quotient + 1 : quotient;
  return rounded === 0 ? 0 : sign * rounded;
}

/** amount × bp / 10000, rounded to the nearest minor unit. */
export function applyBasisPoints(amountMinor: number, basisPoints: number): number {
  return roundHalfUpDiv(amountMinor * basisPoints, 10_000);
}

export function formatMoney(amountMinor: number, currency: string): string {
  const locale = currency === 'INR' ? 'en-IN' : 'en';
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountMinor / 100);
}

/** Splits a total across weights. Parts sum exactly to the total; the remainder goes to the earliest parts. */
export function allocateByWeights(totalMinor: number, weights: readonly number[]): number[] {
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (totalWeight <= 0) throw new RangeError('total weight must be positive');
  const parts = weights.map((w) => Math.floor((totalMinor * w) / totalWeight));
  let remainder = totalMinor - parts.reduce((a, b) => a + b, 0);
  for (let i = 0; remainder > 0 && weights.length > 0; i = (i + 1) % weights.length) {
    if ((weights[i] ?? 0) > 0) {
      parts[i] = (parts[i] ?? 0) + 1;
      remainder--;
    }
  }
  return parts;
}
