import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { createGroupBlock, expireGroupBlocks, getGroup, pickupGroupRoom, releaseUnpicked } from '../src/groups';
import { getCalendar } from '../src/views';
import { getRoomTypeAvailability, reconcileInventory } from '../src/inventory/availability';
import { cancelReservation, createReservation, getReservation } from '../src/reservations';
import { getRateGrid } from '../src/pricing/bulk';
import { checkIn } from '../src/stay';

afterAll(closeTestDb);

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

const block = (h: TestHotel, quantity = 3, extra: Record<string, unknown> = {}) =>
  createGroupBlock(h.ctx, {
    propertyId: h.propertyId,
    name: 'Sharma Wedding',
    contactName: 'R. Sharma',
    roomTypeId: h.roomTypes.STD!.id,
    from: '2026-11-10',
    to: '2026-11-12',
    quantity,
    negotiatedNetMinor: 250_000,
    releaseOn: '2026-11-05',
    ...extra,
  });

const avail = async (h: TestHotel) => (await getRoomTypeAvailability(h.ctx, h.propertyId, '2026-11-10', '2026-11-11'))[0]!;

describe('close fence order', () => {
  const holdFence = async (h: TestHotel) => {
    const holder = await testAdmin().connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM property_close_state WHERE property_id = $1 FOR UPDATE', [h.propertyId]);
    return async () => {
      await holder.query('COMMIT');
      holder.release();
    };
  };
  const settled = (p: Promise<unknown>) => Promise.race([p.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))]);

  it('releasing a block waits at the fence without holding the block', async () => {
    const h = await makeHotel();
    const { id } = await block(h, 1);
    const release = await holdFence(h);
    const pending = releaseUnpicked(h.ctx, { blockId: id, reason: 'Cancelled by organiser' });
    await expect(settled(pending)).resolves.toBe('waiting');
    await expect(testAdmin().query('SELECT id FROM group_blocks WHERE id = $1 FOR UPDATE NOWAIT', [id])).resolves.toBeDefined();
    await release();
    await pending;
  });

  it('automatic expiry cannot change inventory while a day close is finalizing', async () => {
    const h = await makeHotel();
    await block(h, 1, { from: '2026-11-03', to: '2026-11-04', releaseOn: '2026-11-03' });
    h.clock.set('2026-11-04T06:30:00Z');
    const release = await holdFence(h);
    const pending = expireGroupBlocks(h.ctx, h.propertyId);
    await expect(settled(pending)).resolves.toBe('waiting');
    await release();
    await expect(pending).resolves.toBe(1);
  });
});

describe('T10 group blocks', () => {
  it('a block claims inventory once and shows as committed', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    const g = await block(h);
    expect(await avail(h)).toMatchObject({ capacity: 5, committed: 3, available: 2 });
    expect((await getGroup(h.ctx, g.id))).toMatchObject({ name: 'Sharma Wedding', blocked: 3, pickedUp: 0, unpicked: 3 });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('refuses a block larger than what is available, and leaves nothing behind', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await expect(code(block(h, 3))).resolves.toBe('inventory_conflict');
    expect(await avail(h)).toMatchObject({ committed: 0, available: 2 });
  });

  it('picking up a room transfers its claim and never adds a second one', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    const g = await block(h);
    const r = await pickupGroupRoom(h.ctx, { blockId: g.id, guest: { fullName: 'Asha Sharma' }, adults: 2, children: 0, idempotencyKey: key() });
    expect(await avail(h)).toMatchObject({ committed: 3, available: 2 });
    const detail = await getReservation(h.ctx, r.reservationId);
    expect(detail.items[0]!.rooms).toHaveLength(1);
    expect(detail.items[0]!.schedule[0]).toMatchObject({ baseMinor: 250_000 });
    expect(await getGroup(h.ctx, g.id)).toMatchObject({ blocked: 3, pickedUp: 1, unpicked: 2 });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('cannot pick up more rooms than were blocked', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    const g = await block(h, 1);
    await pickupGroupRoom(h.ctx, { blockId: g.id, guest: { fullName: 'A' }, adults: 1, children: 0, idempotencyKey: key() });
    await expect(code(pickupGroupRoom(h.ctx, { blockId: g.id, guest: { fullName: 'B' }, adults: 1, children: 0, idempotencyKey: key() }))).resolves.toBe('block_fully_picked_up');
  });

  it('a parallel rush of pickups never exceeds the block', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    const g = await block(h, 2);
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => code(pickupGroupRoom(h.ctx, { blockId: g.id, guest: { fullName: `G${i}` }, adults: 1, children: 0, idempotencyKey: key() }))));
    expect(results.filter((r) => r === 'ok')).toHaveLength(2);
    expect(await avail(h)).toMatchObject({ committed: 2 });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('a duplicate pickup submit creates one reservation', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    const g = await block(h);
    const body = { blockId: g.id, guest: { fullName: 'A' }, adults: 1, children: 0, idempotencyKey: key() };
    const [a, b] = await Promise.all([pickupGroupRoom(h.ctx, body), pickupGroupRoom(h.ctx, body)]);
    expect(a.reservationId).toBe(b.reservationId);
    expect(await getGroup(h.ctx, g.id)).toMatchObject({ pickedUp: 1 });
  });

  it('expiry releases only unpicked rooms and keeps picked-up guests', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    const g = await block(h);
    const r = await pickupGroupRoom(h.ctx, { blockId: g.id, guest: { fullName: 'Kept' }, adults: 1, children: 0, idempotencyKey: key() });
    h.clock.set('2026-11-06T06:30:00Z');
    await expect(expireGroupBlocks(h.ctx, h.propertyId)).resolves.toBe(1);
    expect(await avail(h)).toMatchObject({ committed: 1, available: 4 });
    expect((await getReservation(h.ctx, r.reservationId)).status).toBe('confirmed');
    expect(await getGroup(h.ctx, g.id)).toMatchObject({ status: 'released', pickedUp: 1, unpicked: 0 });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('expiry waits for the release date', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    await block(h);
    await expect(expireGroupBlocks(h.ctx, h.propertyId)).resolves.toBe(0);
    expect(await avail(h)).toMatchObject({ committed: 3 });
  });

  it('expiring twice changes nothing more', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    await block(h);
    h.clock.set('2026-11-06T06:30:00Z');
    await expireGroupBlocks(h.ctx, h.propertyId);
    await expect(expireGroupBlocks(h.ctx, h.propertyId)).resolves.toBe(0);
  });

  it('a manager can release unpicked rooms early with a reason', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    const g = await block(h);
    await expect(code(releaseUnpicked(h.ctx, { blockId: g.id, reason: ' ' }))).resolves.toBe('reason_required');
    await releaseUnpicked(h.ctx, { blockId: g.id, reason: 'Group reduced' });
    expect(await avail(h)).toMatchObject({ committed: 0, available: 5 });
    await expect(code(pickupGroupRoom(h.ctx, { blockId: g.id, guest: { fullName: 'Late' }, adults: 1, children: 0, idempotencyKey: key() }))).resolves.toBe('block_released');
  });

  it('cancelling a picked-up room frees that room for sale and does not return it to the block', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    const g = await block(h, 2);
    const r = await pickupGroupRoom(h.ctx, { blockId: g.id, guest: { fullName: 'A' }, adults: 1, children: 0, idempotencyKey: key() });
    await cancelReservation(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, reason: 'Guest dropped out' });
    expect(await avail(h)).toMatchObject({ committed: 1, available: 4 });
    expect(await getGroup(h.ctx, g.id)).toMatchObject({ blocked: 2, pickedUp: 1, unpicked: 1 });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
  });

  it('a group price never lowers the public rate', async () => {
    const h = await makeHotel({ rooms: { STD: 5 }, ratesMinor: { STD: 300_000 } });
    await block(h);
    const cells = await getRateGrid(h.ctx, { propertyId: h.propertyId, from: '2026-11-10', to: '2026-11-11' });
    expect(cells.find((c) => c.ratePlanId === h.planId)?.amountMinor).toBe(300_000);
  });

  it('other buyers compete for what is left, and the block protects its rooms', async () => {
    const h = await makeHotel({ rooms: { STD: 3 } });
    await block(h, 2);
    const mk = () => createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Other' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-10', checkOut: '2026-11-11', adults: 1, children: 0 }], idempotencyKey: key() });
    await expect(code(mk())).resolves.toBe('ok');
    await expect(code(mk())).resolves.toBe('inventory_conflict');
  });

  it('picked-up guests check in like anyone else and appear on the calendar under the group', async () => {
    const h = await makeHotel({ rooms: { STD: 5 }, businessDate: '2026-11-02' });
    const g = await createGroupBlock(h.ctx, { propertyId: h.propertyId, name: 'Tour', contactName: 'T', roomTypeId: h.roomTypes.STD!.id, from: '2026-11-02', to: '2026-11-03', quantity: 2, negotiatedNetMinor: 200_000, releaseOn: '2026-11-02' });
    const r = await pickupGroupRoom(h.ctx, { blockId: g.id, guest: { fullName: 'Rooming Guest' }, adults: 1, children: 0, idempotencyKey: key() });
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    const cal = await getCalendar(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(cal.bars.filter((b) => b.kind === 'group')).toHaveLength(1);
    expect(cal.bars.filter((b) => b.kind === 'group')[0]?.label).toBe('Tour');
    expect(cal.bars.find((b) => b.kind === 'reservation')?.label).toBe('Rooming Guest');
  });

  it('rejects a release date after arrival and an invalid quantity', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    await expect(code(block(h, 0))).resolves.toBe('invalid_quantity');
    await expect(code(block(h, 2, { releaseOn: '2026-11-11' }))).resolves.toBe('invalid_dates');
  });

  it('a rooming list shows who is in the block', async () => {
    const h = await makeHotel({ rooms: { STD: 5 } });
    const g = await block(h, 2);
    await pickupGroupRoom(h.ctx, { blockId: g.id, guest: { fullName: 'Asha' }, adults: 2, children: 0, idempotencyKey: key() });
    const detail = await getGroup(h.ctx, g.id);
    expect(detail.roomingList).toHaveLength(1);
    expect(detail.roomingList[0]).toMatchObject({ guestName: 'Asha', status: 'confirmed' });
    expect(detail.roomingList[0]!.rooms).toHaveLength(1);
  });
});
