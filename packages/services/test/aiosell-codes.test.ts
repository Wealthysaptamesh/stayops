// Which Aiosell codes each StayOps room type and rate plan is sent under. Aiosell lowercases a room type's name into its
// code and makes one rate plan per occupancy and meal plan, e.g. dxac-s-ep and dxac-d-ep for a room-only Deluxe AC.
// Its codes are case-sensitive, so they are taken from what Aiosell lists for the hotel, never built by StayOps.
import { describe, expect, it } from 'vitest';
import { matchAiosellCodes } from '../src/aiosell-codes';

const rooms = [
  { roomCode: 'dxac', name: 'DXAC', rateplanCodes: ['dxac-s-ep', 'dxac-d-ep'] },
  { roomCode: 'classic-ac', name: 'Classic AC', rateplanCodes: ['classic-ac-s-ep', 'classic-ac-d-ep', 'classic-ac-t-ep', 'classic-ac-d-cp'] },
];
const types = [
  { id: 't-dx', code: 'DXAC', name: 'Deluxe AC', baseOccupancy: 2 },
  { id: 't-cl', code: 'CLAC', name: 'Classic AC', baseOccupancy: 2 },
];
const bar = { id: 'p-bar', code: 'BAR' };

describe('matching StayOps rooms and plans to Aiosell codes', () => {
  it('matches a room type by code or by name whatever the case, and sends its one public plan to every room-only plan', () => {
    const { pairs, missing, skipped } = matchAiosellCodes({ types, plans: [bar], rooms });
    expect(pairs).toEqual([
      { roomTypeId: 't-dx', ratePlanId: 'p-bar', externalRoomId: 'dxac', externalRateId: 'dxac-s-ep' },
      { roomTypeId: 't-dx', ratePlanId: 'p-bar', externalRoomId: 'dxac', externalRateId: 'dxac-d-ep' },
      { roomTypeId: 't-cl', ratePlanId: 'p-bar', externalRoomId: 'classic-ac', externalRateId: 'classic-ac-s-ep' },
      { roomTypeId: 't-cl', ratePlanId: 'p-bar', externalRoomId: 'classic-ac', externalRateId: 'classic-ac-d-ep' },
    ]);
    expect(missing).toEqual([]);
    // StayOps' nightly price is for the base occupancy; a plan for more guests would need the extra-guest charge too.
    expect(skipped).toEqual(['classic-ac-t-ep']);
  });

  it('uses the meal plan given for each rate plan when there are several', () => {
    const breakfast = { id: 'p-bb', code: 'BB' };
    const { pairs, missing } = matchAiosellCodes({ types: [types[1]!], plans: [bar, breakfast], rooms, mealPlans: { BAR: 'ep', BB: 'CP' } });
    expect(missing).toEqual([]);
    expect(pairs.filter((p) => p.ratePlanId === 'p-bb').map((p) => p.externalRateId)).toEqual(['classic-ac-d-cp']);
  });

  it('lists what Aiosell has no match for, instead of guessing', () => {
    const suite = { id: 't-su', code: 'SUITE', name: 'Suite', baseOccupancy: 2 };
    expect(matchAiosellCodes({ types: [...types, suite], plans: [bar], rooms }).missing).toEqual(['room type SUITE (Suite)']);
    expect(matchAiosellCodes({ types, plans: [bar, { id: 'p-bb', code: 'BB' }], rooms }).missing).toEqual(['rate plan BAR: give its meal plan (ep, cp, map or ap)', 'rate plan BB: give its meal plan (ep, cp, map or ap)']);
    expect(matchAiosellCodes({ types: [types[0]!], plans: [bar], rooms, mealPlans: { BAR: 'cp' } }).missing).toEqual(['room type DXAC has no cp plan in Aiosell']);
  });
});
