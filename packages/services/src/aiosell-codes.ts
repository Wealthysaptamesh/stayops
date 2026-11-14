/**
 * Which Aiosell codes each StayOps room type and public rate plan is sent under. Aiosell's codes are case-sensitive and
 * it ignores an unknown one while still answering "success", so the codes are taken from the hotel's property details,
 * never built by StayOps.
 *
 * A room type matches the Aiosell room whose code or name equals the StayOps code or name apart from case (Aiosell turns
 * a room type named DXAC into the code dxac). Aiosell makes one rate plan per occupancy and meal plan, coded
 * `<room>-<occupancy letter>-<meal plan>`, e.g. dxac-s-ep and dxac-d-ep. StayOps' nightly price is for the room type's
 * base occupancy, so a StayOps plan goes to each Aiosell plan for its meal plan up to that occupancy; plans for more
 * guests are left out (they would need the extra-guest charge) and reported as skipped.
 */
import type { AiosellRoom } from '@stayops/adapters';

export interface AiosellPair {
  roomTypeId: string;
  ratePlanId: string;
  externalRoomId: string;
  externalRateId: string;
}

const OCCUPANCY: Record<string, number> = { s: 1, d: 2, t: 3, q: 4, p: 5, h: 6 };
const MEALS = 'ep, cp, map or ap';

export function matchAiosellCodes(input: {
  types: ReadonlyArray<{ id: string; code: string; name: string; baseOccupancy: number }>;
  plans: ReadonlyArray<{ id: string; code: string }>;
  rooms: readonly AiosellRoom[];
  /** Meal plan per StayOps rate plan code. Without it, a hotel's only public plan is taken as room only (ep). */
  mealPlans?: Readonly<Record<string, string>>;
}): { pairs: AiosellPair[]; missing: string[]; skipped: string[] } {
  const pairs: AiosellPair[] = [];
  const missing: string[] = [];
  const skipped: string[] = [];
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

  const meals = new Map<string, string>();
  for (const plan of input.plans) {
    const meal = input.mealPlans?.[plan.code] ?? (input.plans.length === 1 ? 'ep' : undefined);
    if (meal) meals.set(plan.id, meal.trim().toLowerCase());
    else missing.push(`rate plan ${plan.code}: give its meal plan (${MEALS})`);
  }

  for (const type of input.types) {
    const room = input.rooms.find((r) => same(r.roomCode, type.code) || same(r.name, type.code) || same(r.roomCode, type.name) || same(r.name, type.name));
    if (!room) {
      missing.push(`room type ${type.code} (${type.name})`);
      continue;
    }
    for (const plan of input.plans) {
      const meal = meals.get(plan.id);
      if (!meal) continue;
      let found = 0;
      for (const code of room.rateplanCodes) {
        if (!code.startsWith(`${room.roomCode}-`)) continue;
        const [occupancy, planMeal, ...rest] = code.slice(room.roomCode.length + 1).split('-');
        if (rest.length || planMeal?.toLowerCase() !== meal) continue;
        const guests = OCCUPANCY[occupancy?.toLowerCase() ?? ''];
        if (!guests || guests > type.baseOccupancy) {
          skipped.push(code);
          continue;
        }
        pairs.push({ roomTypeId: type.id, ratePlanId: plan.id, externalRoomId: room.roomCode, externalRateId: code });
        found++;
      }
      if (!found) missing.push(`room type ${type.code} has no ${meal} plan in Aiosell`);
    }
  }
  return { pairs, missing, skipped };
}
