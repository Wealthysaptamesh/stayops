import { describe, expect, it } from 'vitest';
import { canPayOnline, mailtoHref, telHref } from '../src/lib/booking-mode';

describe('online payment on the booking site', () => {
  it('is offered only for a live gateway in production', () => {
    expect(canPayOnline('live', true)).toBe(true);
    expect(canPayOnline('simulated', true)).toBe(false);
    expect(canPayOnline('unavailable', true)).toBe(false);
    expect(canPayOnline(undefined, true)).toBe(false);
  });
  it('lets a development build use the labelled simulator', () => {
    expect(canPayOnline('simulated', false)).toBe(true);
  });
});

describe('reserving to pay at the hotel', () => {
  const stay = { hotelName: 'Hotel City Crown', roomName: 'Deluxe AC', checkIn: '2026-12-20', checkOut: '2026-12-22', adults: 2, children: 1 };
  it('prefills an email with the stay', () => {
    const href = mailtoHref('desk@example.test', stay);
    expect(href.startsWith('mailto:desk@example.test?subject=')).toBe(true);
    expect(decodeURIComponent(href)).toContain('Deluxe AC from 2026-12-20 to 2026-12-22 for 2 adults, 1 child, and pay at the hotel');
  });
  it('dials the number without spaces or dashes', () => {
    expect(telHref('+91 98765-43210')).toBe('tel:+919876543210');
  });
});
