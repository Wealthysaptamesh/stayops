import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { assertUsableConnectionUrl, assertUsableSecret } from '../src/secrets';

const strong = 'k3Jx9qPz7Lw2Vb8Nf5Tg1Rc4Hd6Ys0Ma';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');

describe('secrets at startup', () => {
  it('accepts a long random value', () => {
    expect(assertUsableSecret('SESSION_SECRET', strong)).toBe(strong);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['short', 'k3Jx9qPz7Lw2'],
    ['a placeholder', `REPLACE_ME_${strong}`],
    ['a change-me value', `change-me-${strong}`],
    ['a development label', `dev-only-${strong}`],
  ])('refuses %s', (_label, value) => {
    expect(() => assertUsableSecret('SESSION_SECRET', value)).toThrow(/SESSION_SECRET/);
  });

  it('refuses a published value even when it looks strong', () => {
    expect(() => assertUsableSecret('SESSION_SECRET', strong, [hash(strong)])).toThrow(/retired/);
  });

  it('never puts the value in the message', () => {
    const value = `REPLACE_ME_${strong}`;
    try {
      assertUsableSecret('SESSION_SECRET', value);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain(value);
      expect((err as Error).message).not.toContain(strong);
    }
  });
});

describe('connection URLs at startup', () => {
  it('accepts a strong password', () => {
    const url = `postgres://stayops_app:${strong}@localhost:54329/stayops`;
    expect(assertUsableConnectionUrl('DATABASE_URL', url)).toBe(url);
  });

  it.each(['postgres://stayops_app:REPLACE_ME@localhost:54329/stayops', 'postgres://stayops_app:short@localhost:54329/stayops', 'postgres://stayops_app@localhost:54329/stayops'])('refuses a weak password', (url) => {
    expect(() => assertUsableConnectionUrl('DATABASE_URL', url)).toThrow(/DATABASE_URL/);
  });

  it('does not echo a URL it cannot parse', () => {
    const url = `not a url ${strong}`;
    try {
      assertUsableConnectionUrl('DATABASE_URL', url);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain(strong);
    }
  });
});
