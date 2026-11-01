import { describe, expect, it } from 'vitest';
import {
  addDays,
  businessDateFor,
  dayOfWeek,
  diffDays,
  eachNight,
  instantInZone,
  localDateInZone,
  overlaps,
} from '../src/dates';

describe('eachNight', () => {
  it('treats the departure date as exclusive', () => {
    expect(eachNight('2026-11-01', '2026-11-03')).toEqual(['2026-11-01', '2026-11-02']);
  });
  it('rejects empty and reversed stays', () => {
    expect(() => eachNight('2026-11-03', '2026-11-03')).toThrow();
    expect(() => eachNight('2026-11-04', '2026-11-03')).toThrow();
  });
  it('crosses month and leap-year boundaries', () => {
    expect(eachNight('2028-02-28', '2028-03-01')).toEqual(['2028-02-28', '2028-02-29']);
  });
});

describe('date helpers', () => {
  it('adds days and diffs without timezone drift', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(diffDays('2026-11-01', '2026-11-10')).toBe(9);
  });
  it('reports day of week', () => {
    expect(dayOfWeek('2026-10-31')).toBe(6);
    expect(dayOfWeek('2026-11-01')).toBe(0);
  });
  it('detects half-open interval overlap', () => {
    expect(overlaps('2026-11-01', '2026-11-03', '2026-11-03', '2026-11-05')).toBe(false);
    expect(overlaps('2026-11-01', '2026-11-04', '2026-11-03', '2026-11-05')).toBe(true);
  });
});

describe('instantInZone', () => {
  it('converts a local time to the correct instant', () => {
    expect(instantInZone('2026-11-02', '22:00', 'Asia/Kolkata').toISOString()).toBe('2026-11-02T16:30:00.000Z');
    expect(instantInZone('2026-11-03', '06:00', 'Asia/Kolkata').toISOString()).toBe('2026-11-03T00:30:00.000Z');
  });
  it('works across a date boundary and in zones with daylight saving', () => {
    expect(instantInZone('2026-07-01', '00:30', 'Asia/Kolkata').toISOString()).toBe('2026-06-30T19:00:00.000Z');
    expect(instantInZone('2026-07-01', '09:00', 'Europe/London').toISOString()).toBe('2026-07-01T08:00:00.000Z');
    expect(instantInZone('2026-01-01', '09:00', 'Europe/London').toISOString()).toBe('2026-01-01T09:00:00.000Z');
  });
});

describe('property-local time', () => {
  it('converts an instant to Asia/Kolkata local date', () => {
    expect(localDateInZone(new Date('2026-10-31T19:00:00Z'), 'Asia/Kolkata')).toBe('2026-11-01');
    expect(localDateInZone(new Date('2026-10-31T18:00:00Z'), 'Asia/Kolkata')).toBe('2026-10-31');
  });
  it('keeps the previous date before the cutover', () => {
    // 02:30 IST on 1 Nov with a 04:00 cutover still belongs to 31 Oct.
    expect(businessDateFor(new Date('2026-10-31T21:00:00Z'), 'Asia/Kolkata', '04:00')).toBe('2026-10-31');
    // 04:30 IST on 1 Nov has passed the cutover.
    expect(businessDateFor(new Date('2026-10-31T23:00:00Z'), 'Asia/Kolkata', '04:00')).toBe('2026-11-01');
  });
});
