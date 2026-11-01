import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import path from 'node:path';

const css = readFileSync(path.resolve(__dirname, '../src/tokens.css'), 'utf8');
const token = (name: string) => {
  const match = css.match(new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`Missing token ${name}`);
  return match[1] as string;
};

function luminance(hex: string): number {
  const channel = (i: number) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

// WCAG 2.2 AA: 4.5:1 for text, 3:1 for control boundaries and focus indicators.
const TEXT_PAIRS: Array<[string, string]> = [
  ['ink', 'canvas'],
  ['ink', 'surface'],
  ['ink', 'subtle'],
  ['muted', 'canvas'],
  ['muted', 'surface'],
  ['muted', 'subtle'],
  ['surface', 'primary'],
  ['primary', 'primary-tint'],
  ['primary', 'surface'],
  ['success', 'success-tint'],
  ['warning', 'warning-tint'],
  ['danger', 'danger-tint'],
  ['danger', 'surface'],
  ['info', 'info-tint'],
  ['brass-ink', 'brass-tint'],
];

describe('design token contrast', () => {
  for (const [fg, bg] of TEXT_PAIRS) {
    it(`${fg} on ${bg} meets 4.5:1`, () => {
      expect(ratio(token(fg), token(bg))).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('control borders meet 3:1 against white', () => {
    expect(ratio(token('line-strong'), token('surface'))).toBeGreaterThanOrEqual(3);
  });

  it('focus outline meets 3:1 against the canvas', () => {
    expect(ratio(token('primary'), token('canvas'))).toBeGreaterThanOrEqual(3);
  });

  it('brass is decorative: it is not used as text on light surfaces', () => {
    // Documents the PRD rule. Brass alone fails text contrast, so brass-ink exists for labels.
    expect(ratio(token('brass'), token('surface'))).toBeLessThan(4.5);
  });
});
