import { describe, expect, it } from 'vitest';
import { staleDateNotice } from '../src/lib/stale-date';

describe('the missed day close notice', () => {
  it('says nothing when the business date is current', () => {
    expect(staleDateNotice(0)).toBeNull();
  });
  it('says how many days behind, in words a person reads once', () => {
    expect(staleDateNotice(1)).toMatch(/^The business date is 1 day behind\./);
    expect(staleDateNotice(6)).toMatch(/^The business date is 6 days behind\./);
  });
});
