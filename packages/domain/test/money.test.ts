import { describe, expect, it } from 'vitest';
import {
  allocateByWeights,
  applyBasisPoints,
  formatMoney,
  roundHalfUpDiv,
} from '../src/money';

describe('roundHalfUpDiv', () => {
  it('rounds half away from zero for positive values', () => {
    expect(roundHalfUpDiv(5, 2)).toBe(3);
    expect(roundHalfUpDiv(4, 3)).toBe(1);
  });
  it('rounds negative values symmetrically', () => {
    expect(roundHalfUpDiv(-5, 2)).toBe(-3);
  });
});

describe('applyBasisPoints', () => {
  it('computes 12% of ₹1,000.00 in paise', () => {
    expect(applyBasisPoints(100_000, 1200)).toBe(12_000);
  });
  it('rounds to the nearest paisa', () => {
    expect(applyBasisPoints(333, 1250)).toBe(42);
  });
});

describe('formatMoney', () => {
  it('uses Indian digit grouping with explicit currency', () => {
    expect(formatMoney(12_34_567_00, 'INR')).toBe('₹12,34,567.00');
  });
  it('formats negative balances', () => {
    expect(formatMoney(-1_500_00, 'INR')).toBe('-₹1,500.00');
  });
});

describe('allocateByWeights', () => {
  it('sums exactly to the total with a deterministic remainder', () => {
    const parts = allocateByWeights(100_00, [1, 1, 1]);
    expect(parts).toEqual([33_34, 33_33, 33_33]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(100_00);
  });
  it('rejects non-positive total weight', () => {
    expect(() => allocateByWeights(100, [0, 0])).toThrow();
  });
});
