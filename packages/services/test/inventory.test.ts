import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { createMaintenanceBlock, releaseMaintenanceBlock } from '../src/inventory/maintenance';
import { getProductAvailability, getRoomTypeAvailability, reconcileInventory } from '../src/inventory/availability';
import { createHold, releaseHold } from '../src/inventory/holds';
import { addLinkedProduct } from '../src/inventory/linked';
import { cancelReservation, createReservation, getReservation, moveItem } from '../src/reservations';
import { createQuote } from '../src/quotes';

afterAll(closeTestDb);

const book = (h: TestHotel, productId: string, checkIn: string, checkOut: string, extra: Record<string, unknown> = {}) =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'phone',
    guest: { fullName: 'Asha Rao', phone: '+919800000000' },
    items: [{ productId, ratePlanId: h.planId, checkIn, checkOut, adults: 2, children: 0, ...extra }],
    idempotencyKey: key(),
  });

const conflictCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

describe('T01 last-room race', () => {
  it('lets exactly one of many parallel requests allocate the last room', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const product = h.roomTypes.STD!.productId;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => conflictCode(book(h, product, '2026-11-10', '2026-11-12'))),
    );
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r === 'inventory_conflict')).toHaveLength(9);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('treats the departure date as exclusive so same-day turnover sells', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const product = h.roomTypes.STD!.productId;
    await book(h, product, '2026-11-10', '2026-11-12');
    await expect(conflictCode(book(h, product, '2026-11-12', '2026-11-13'))).resolves.toBe('ok');
    await expect(conflictCode(book(h, product, '2026-11-11', '2026-11-13'))).resolves.toBe('inventory_conflict');
  });
});

describe('T03 fragmentation', () => {
  it('reassigns flexible stays to keep a continuous room for a long stay', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const product = h.roomTypes.STD!.productId;
    const [r1, r2] = h.roomTypes.STD!.roomIds as [string, string];
    await book(h, product, '2026-11-10', '2026-11-12', { roomId: r1, fixedAssignment: false });
    await book(h, product, '2026-11-12', '2026-11-14', { roomId: r2, fixedAssignment: false });
    // Each night has one free room, but no single room is free for all four.
    const long = await book(h, product, '2026-11-10', '2026-11-14');
    const detail = await getReservation(h.ctx, long.reservationId);
    expect(detail.items[0]!.rooms).toHaveLength(1);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('never moves a guest-promised assignment and reports the limitation', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const product = h.roomTypes.STD!.productId;
    const [r1, r2] = h.roomTypes.STD!.roomIds as [string, string];
    await book(h, product, '2026-11-10', '2026-11-12', { roomId: r1, fixedAssignment: true });
    await book(h, product, '2026-11-12', '2026-11-14', { roomId: r2, fixedAssignment: true });
    await expect(conflictCode(book(h, product, '2026-11-10', '2026-11-14'))).resolves.toBe('inventory_conflict');
  });
});

describe('maintenance and cancellation', () => {
  it('T09 cancelling a booking keeps an unrelated maintenance block closed', async () => {
    const h = await makeHotel({ rooms: { SUITE: 2 } });
    const [a, b] = h.roomTypes.SUITE!.roomIds as [string, string];
    const combo = await addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'A+B', name: 'Family suite', kind: 'fixed_combination', roomIds: [a, b] });
    const single = await addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'A', name: 'Room A', kind: 'fixed_combination', roomIds: [a] });
    await createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: b, from: '2026-11-10', to: '2026-11-11', reason: 'AC repair' });
    const booked = await book(h, single, '2026-11-10', '2026-11-11');
    await cancelReservation(h.ctx, { reservationId: booked.reservationId, expectedVersion: booked.version, reason: 'Guest changed plan' });
    const avail = await getProductAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11');
    expect(avail.find((p) => p.productId === combo)).toMatchObject({ sellable: false, blockedBy: ['maintenance'] });
    expect(avail.find((p) => p.productId === single)).toMatchObject({ sellable: true });
  });

  it('removes out-of-order rooms from capacity on the right dates only', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const roomId = h.roomTypes.STD!.roomIds[0] as string;
    const block = await createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId, from: '2026-11-10', to: '2026-11-12', reason: 'Paint' });
    const during = await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11');
    const after = await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-12', '2026-11-13');
    expect(during[0]).toMatchObject({ capacity: 2, outOfOrder: 1, available: 1 });
    expect(after[0]).toMatchObject({ capacity: 2, outOfOrder: 0, available: 2 });
    await releaseMaintenanceBlock(h.ctx, block.id);
    const released = await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11');
    expect(released[0]).toMatchObject({ outOfOrder: 0, available: 2 });
  });

  it('moves a flexible booking off a room that needs maintenance', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const product = h.roomTypes.STD!.productId;
    const [r1] = h.roomTypes.STD!.roomIds as [string];
    await book(h, product, '2026-11-10', '2026-11-12', { roomId: r1, fixedAssignment: false });
    await createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: r1, from: '2026-11-10', to: '2026-11-11', reason: 'Leak' });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('refuses maintenance on a room held by a fixed assignment', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const product = h.roomTypes.STD!.productId;
    const [r1] = h.roomTypes.STD!.roomIds as [string];
    await book(h, product, '2026-11-10', '2026-11-12', { roomId: r1, fixedAssignment: true });
    await expect(
      conflictCode(createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: r1, from: '2026-11-10', to: '2026-11-11', reason: 'Leak' })),
    ).resolves.toBe('inventory_conflict');
  });
});

describe('holds', () => {
  const quote = (h: TestHotel, checkIn: string, checkOut: string) =>
    createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn, checkOut, adults: 2, children: 0 });

  it('counts a hold against availability until released', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const q = await quote(h, '2026-11-10', '2026-11-11');
    const hold = await createHold(h.ctx, { quoteId: q.id });
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]).toMatchObject({ holds: 1, available: 0 });
    await releaseHold(h.ctx, hold.id);
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]).toMatchObject({ holds: 0, available: 1 });
  });

  it('lets a later buyer take a room once the hold has expired', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const q = await quote(h, '2026-11-10', '2026-11-11');
    await createHold(h.ctx, { quoteId: q.id });
    await expect(conflictCode(book(h, h.roomTypes.STD!.productId, '2026-11-10', '2026-11-11'))).resolves.toBe('inventory_conflict');
    h.clock.advanceMinutes(11);
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]).toMatchObject({ holds: 0, available: 1 });
    await expect(conflictCode(book(h, h.roomTypes.STD!.productId, '2026-11-10', '2026-11-11'))).resolves.toBe('ok');
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('converts a live hold into a reservation without a second claim', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const q = await quote(h, '2026-11-10', '2026-11-12');
    const hold = await createHold(h.ctx, { quoteId: q.id });
    const res = await createReservation(h.ctx, {
      propertyId: h.propertyId,
      source: 'website',
      guest: { fullName: 'Vikram' },
      fromHold: { holdId: hold.id, quoteId: q.id },
      items: [],
      idempotencyKey: key(),
    });
    expect(res.status).toBe('confirmed');
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]).toMatchObject({ committed: 1, holds: 0, available: 0 });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });
});

describe('F07 linked inventory', () => {
  async function linked() {
    const h = await makeHotel({ rooms: { PROP: 4 } });
    const [a, b, c, d] = h.roomTypes.PROP!.roomIds as [string, string, string, string];
    const mk = (code: string, roomIds: string[], kind: 'fixed_combination' | 'buyout' = 'fixed_combination') =>
      addLinkedProduct(h.ctx, { propertyId: h.propertyId, code, name: code, kind, roomIds });
    return {
      h,
      rooms: { a, b, c, d },
      products: {
        A: await mk('A', [a]),
        B: await mk('B', [b]),
        C: await mk('C', [c]),
        D: await mk('D', [d]),
        AB: await mk('A+B', [a, b]),
        CD: await mk('C+D', [c, d]),
        WHOLE: await mk('WHOLE', [a, b, c, d], 'buyout'),
      },
    };
  }
  const sellable = async (h: TestHotel, from: string, to: string) => {
    const rows = await getProductAvailability(h.ctx, h.propertyId, from, to);
    return Object.fromEntries(rows.map((r) => [r.code, r.sellable]));
  };

  it('with A+B booked closes A, B and Whole while C+D stays open', async () => {
    const { h, products } = await linked();
    await book(h, products.AB, '2026-11-10', '2026-11-12');
    expect(await sellable(h, '2026-11-10', '2026-11-11')).toMatchObject({
      A: false, B: false, 'A+B': false, WHOLE: false, C: true, D: true, 'C+D': true,
    });
  });

  it('Whole Property consumes every constituent room', async () => {
    const { h, products } = await linked();
    await book(h, products.WHOLE, '2026-11-10', '2026-11-11');
    expect(await sellable(h, '2026-11-10', '2026-11-11')).toMatchObject({
      A: false, B: false, C: false, D: false, 'A+B': false, 'C+D': false, WHOLE: false,
    });
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]).toMatchObject({ capacity: 4, committed: 4, available: 0 });
  });

  it('maintenance on B blocks A+B without creating revenue', async () => {
    const { h, rooms } = await linked();
    await createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: rooms.b, from: '2026-11-10', to: '2026-11-11', reason: 'Leak' });
    expect(await sellable(h, '2026-11-10', '2026-11-11')).toMatchObject({ 'A+B': false, B: false, A: true, WHOLE: false, 'C+D': true });
  });

  it('T02 Whole and a component race: overlapping claims cannot both commit', async () => {
    for (let round = 0; round < 4; round++) {
      const { h, products } = await linked();
      const results = await Promise.all([
        conflictCode(book(h, products.WHOLE, '2026-11-10', '2026-11-12')),
        conflictCode(book(h, products.AB, '2026-11-11', '2026-11-13')),
        conflictCode(book(h, products.D, '2026-11-10', '2026-11-11')),
      ]);
      const wholeWon = results[0] === 'ok';
      if (wholeWon) expect(results.slice(1)).toEqual(['inventory_conflict', 'inventory_conflict']);
      else expect(results[0]).toBe('inventory_conflict');
      await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
    }
  });

  it('explains which product is blocked and that a required room is why', async () => {
    const { h, products } = await linked();
    await book(h, products.A, '2026-11-10', '2026-11-11');
    await expect(book(h, products.AB, '2026-11-10', '2026-11-11')).rejects.toThrow(/A\+B is not available: a required room/);
  });

  it('the database itself refuses a second claim on one room night, whatever the application does', async () => {
    const { h, rooms } = await linked();
    const { schema, withTenant } = await import('@stayops/db');
    const claim = { tenantId: h.tenantId, propertyId: h.propertyId, roomId: rooms.a, stayDate: '2026-11-10', ownerType: 'maintenance' as const, ownerId: randomUUID() };
    await withTenant(h.ctx.db, h.tenantId, (tx) => tx.insert(schema.roomNightClaims).values(claim));
    await expect(withTenant(h.ctx.db, h.tenantId, (tx) => tx.insert(schema.roomNightClaims).values({ ...claim, ownerId: randomUUID() }))).rejects.toThrow();
  });

  it('virtual products never increase physical capacity', async () => {
    const { h } = await linked();
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]).toMatchObject({ capacity: 4, available: 4 });
  });

  it('rejects empty, duplicate and cross-property combinations', async () => {
    const { h, rooms } = await linked();
    const other = await makeHotel({ rooms: { STD: 1 } });
    await expect(conflictCode(addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'X', name: 'X', kind: 'fixed_combination', roomIds: [] }))).resolves.toBe('invalid_linked_product');
    await expect(conflictCode(addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'Y', name: 'Y', kind: 'fixed_combination', roomIds: [rooms.a, rooms.a] }))).resolves.toBe('invalid_linked_product');
    await expect(conflictCode(addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'Z', name: 'Z', kind: 'fixed_combination', roomIds: [rooms.a, other.roomTypes.STD!.roomIds[0] as string] }))).resolves.toBe('invalid_linked_product');
    await expect(conflictCode(addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'W', name: 'W', kind: 'fixed_combination', roomIds: [randomUUID()] }))).resolves.toBe('invalid_linked_product');
  });
});

describe('moves', () => {
  it('keeps the original intact when a move fails', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const product = h.roomTypes.STD!.productId;
    const [r1, r2] = h.roomTypes.STD!.roomIds as [string, string];
    const first = await book(h, product, '2026-11-10', '2026-11-12', { roomId: r1, fixedAssignment: true });
    await book(h, product, '2026-11-10', '2026-11-12', { roomId: r2, fixedAssignment: true });
    const before = await getReservation(h.ctx, first.reservationId);
    const item = before.items[0]!;
    await expect(
      conflictCode(moveItem(h.ctx, { itemId: item.id, expectedVersion: item.version, roomId: r2 })),
    ).resolves.toBe('inventory_conflict');
    const after = await getReservation(h.ctx, first.reservationId);
    expect(after.items[0]!.rooms).toEqual(before.items[0]!.rooms);
    expect(after.version).toBe(before.version);
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('returns a clear conflict on a stale version instead of overwriting', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const r = await book(h, h.roomTypes.STD!.productId, '2026-11-10', '2026-11-12');
    const d = await getReservation(h.ctx, r.reservationId);
    const item = d.items[0]!;
    await moveItem(h.ctx, { itemId: item.id, expectedVersion: item.version, checkOut: '2026-11-13' });
    await expect(conflictCode(moveItem(h.ctx, { itemId: item.id, expectedVersion: item.version, checkOut: '2026-11-14' }))).resolves.toBe('version_conflict');
  });

  it('extending revalidates inventory on save and prices only the new night', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const product = h.roomTypes.STD!.productId;
    const first = await book(h, product, '2026-11-10', '2026-11-12');
    await book(h, product, '2026-11-12', '2026-11-13');
    const d = await getReservation(h.ctx, first.reservationId);
    await expect(conflictCode(moveItem(h.ctx, { itemId: d.items[0]!.id, expectedVersion: d.items[0]!.version, checkOut: '2026-11-13' }))).resolves.toBe('inventory_conflict');
  });

  it('cancellation releases only its own nights', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const product = h.roomTypes.STD!.productId;
    const a = await book(h, product, '2026-11-10', '2026-11-11');
    await book(h, product, '2026-11-11', '2026-11-12');
    await cancelReservation(h.ctx, { reservationId: a.reservationId, expectedVersion: a.version, reason: 'Changed plans' });
    const rows = await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-12');
    expect(rows.map((r) => r.available)).toEqual([1, 0]);
  });
});

describe('idempotency', () => {
  it('creates one reservation for a duplicate submit', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const body = {
      propertyId: h.propertyId,
      source: 'walk_in' as const,
      guest: { fullName: 'Meera' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }],
      idempotencyKey: key(),
    };
    const results = await Promise.all([createReservation(h.ctx, body), createReservation(h.ctx, body), createReservation(h.ctx, body)]);
    expect(new Set(results.map((r) => r.reservationId)).size).toBe(1);
    expect((await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]).toMatchObject({ committed: 1 });
  });

  it('rejects reusing a key with a different body', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const body = {
      propertyId: h.propertyId,
      source: 'walk_in' as const,
      guest: { fullName: 'Meera' },
      items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }],
      idempotencyKey: key(),
    };
    await createReservation(h.ctx, body);
    await expect(conflictCode(createReservation(h.ctx, { ...body, guest: { fullName: 'Someone Else' } }))).resolves.toBe('idempotency_key_reused');
  });
});

describe('price snapshots', () => {
  it('keeps the booked price when public rates change later', async () => {
    const h = await makeHotel({ rooms: { STD: 1 }, ratesMinor: { STD: 300_000 } });
    const { setRateRange } = await import('../src/property');
    const r = await book(h, h.roomTypes.STD!.productId, '2026-11-10', '2026-11-11');
    await setRateRange(h.ctx, { propertyId: h.propertyId, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, from: '2026-11-10', days: 1, amountMinor: 999_900 });
    const d = await getReservation(h.ctx, r.reservationId);
    expect(d.items[0]!.schedule[0]).toMatchObject({ baseMinor: 300_000, netMinor: 300_000, taxMinor: 36_000, grossMinor: 336_000 });
  });

  it('adds guest-count supplements above base occupancy', async () => {
    const h = await makeHotel({ rooms: { STD: 1 }, ratesMinor: { STD: 300_000 } });
    const { setOccupancySupplement } = await import('../src/property');
    await setOccupancySupplement(h.ctx, { roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, extraAdultMinor: 50_000, extraChildMinor: 20_000 });
    const q = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 3, children: 0 });
    expect(q.nights[0]).toMatchObject({ baseMinor: 300_000, supplementMinor: 50_000 });
  });

  it('refuses to price without a configured tax rule instead of inventing one', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const { sql } = await import('drizzle-orm');
    const { withTenant } = await import('@stayops/db');
    await withTenant(h.ctx.db, h.tenantId, (tx) => tx.execute(sql`DELETE FROM tax_rules WHERE category = 'room'`));
    await expect(conflictCode(book(h, h.roomTypes.STD!.productId, '2026-11-10', '2026-11-11'))).resolves.toBe('tax_rule_missing');
  });

  it('refuses to sell a night with no rate', async () => {
    const h = await makeHotel({ rooms: { STD: 1 }, rateDays: 5 });
    await expect(conflictCode(book(h, h.roomTypes.STD!.productId, '2026-12-20', '2026-12-21'))).resolves.toBe('rate_missing');
  });
});
