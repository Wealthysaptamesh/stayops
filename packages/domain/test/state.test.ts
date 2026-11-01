import { describe, expect, it } from 'vitest';
import {
  canTransitionHousekeeping,
  canTransitionReservation,
  conditionForTaskStatus,
} from '../src/state';
import { can, type Role } from '../src/permissions';

describe('reservation state machine', () => {
  it('allows the operating loop', () => {
    expect(canTransitionReservation('held', 'confirmed')).toBe(true);
    expect(canTransitionReservation('confirmed', 'checked_in')).toBe(true);
    expect(canTransitionReservation('checked_in', 'checked_out')).toBe(true);
  });
  it('refuses to resurrect terminal states', () => {
    expect(canTransitionReservation('cancelled', 'confirmed')).toBe(false);
    expect(canTransitionReservation('checked_out', 'checked_in')).toBe(false);
    expect(canTransitionReservation('no_show', 'checked_in')).toBe(false);
  });
  it('cannot cancel a checked-in stay', () => {
    expect(canTransitionReservation('checked_in', 'cancelled')).toBe(false);
  });
});

describe('housekeeping state machine', () => {
  it('follows dirty → assigned → cleaning → clean → inspected', () => {
    expect(canTransitionHousekeeping('dirty', 'assigned')).toBe(true);
    expect(canTransitionHousekeeping('assigned', 'cleaning')).toBe(true);
    expect(canTransitionHousekeeping('cleaning', 'clean')).toBe(true);
    expect(canTransitionHousekeeping('clean', 'inspected')).toBe(true);
  });
  it('rejects skipped steps', () => {
    expect(canTransitionHousekeeping('dirty', 'inspected')).toBe(false);
    expect(canTransitionHousekeeping('inspected', 'cleaning')).toBe(false);
  });
  it('derives room condition from task progress', () => {
    expect(conditionForTaskStatus('cleaning', true)).toBe('cleaning');
    expect(conditionForTaskStatus('clean', true)).toBe('clean');
    expect(conditionForTaskStatus('clean', false)).toBe('ready');
    expect(conditionForTaskStatus('inspected', true)).toBe('ready');
  });
});

describe('permissions', () => {
  it('blocks housekeepers from money and reservations', () => {
    expect(can('housekeeper', 'folio.read')).toBe(false);
    expect(can('housekeeper', 'housekeeping.transition')).toBe(true);
  });
  it('blocks reception from pricing and day-close finalization authority', () => {
    expect(can('reception', 'pricing.commit')).toBe(false);
    expect(can('reception', 'reservation.create')).toBe(true);
  });
  it('blocks accountants from room reassignment', () => {
    expect(can('accountant', 'reservation.move')).toBe(false);
    expect(can('accountant', 'report.read')).toBe(true);
  });
  it('denies unknown permissions for every role', () => {
    const roles: Role[] = ['owner', 'manager', 'reception', 'revenue', 'housekeeper', 'accountant', 'staff', 'support'];
    for (const r of roles) expect(can(r, 'nonsense.permission' as never)).toBe(false);
  });
});
