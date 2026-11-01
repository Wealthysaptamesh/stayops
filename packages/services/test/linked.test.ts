import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedChannelAdapter } from '@stayops/adapters';
import { closeTestDb, key, makeHotel, makeSister, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { activateConnection, addChannelMapping, createConnection, dispatchPublications, ingestChannelEvent, processOutbox, queueAvailability } from '../src/distribution';
import { createGroupBlock } from '../src/groups';
import { getProductAvailability, reconcileInventory } from '../src/inventory/availability';
import { createHold } from '../src/inventory/holds';
import { addLinkedProduct, deactivateLinkedProduct, listLinkedProducts, listEntireOnly, removeEntireOnly, setEntireOnly, setLinkedInventoryEnabled } from '../src/inventory/linked';
import { createMaintenanceBlock } from '../src/inventory/maintenance';
import { createQuote } from '../src/quotes';
import { cancelReservation, createReservation, getReservation, moveItem } from '../src/reservations';
import { searchOffers } from '../src/website/offers';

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

const FROM = '2026-11-10';
const TO = '2026-11-12';

/** Four rooms sold singly, as the pairs A+B and C+D, and as the whole property. */
async function property() {
  const h = await makeHotel({ rooms: { STD: 4 } });
  await setLinkedInventoryEnabled(h.ctx, { propertyId: h.propertyId, enabled: true });
  const [a, b, c, d] = h.roomTypes.STD!.roomIds as [string, string, string, string];
  const pairAB = await addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'AB', name: 'Rooms A and B', kind: 'fixed_combination', roomIds: [a, b] });
  const pairCD = await addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'CD', name: 'Rooms C and D', kind: 'fixed_combination', roomIds: [c, d] });
  const whole = await addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'ALL', name: 'Whole property', kind: 'buyout', roomIds: [a, b, c, d] });
  return { h, a, b, c, d, pairAB, pairCD, whole };
}

const book = (h: TestHotel, productId: string, roomId?: string, from = FROM, to = TO) =>
  createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Guest' }, items: [{ productId, ratePlanId: h.planId, checkIn: from, checkOut: to, adults: 1, children: 0, roomId }], idempotencyKey: key() });

const availability = async (h: TestHotel, from = FROM, to = TO) => Object.fromEntries((await getProductAvailability(h.ctx, h.propertyId, from, to)).map((p) => [p.code, p]));

describe('F07 acceptance', () => {
  it('with A+B booked, A+B and the whole property close while C+D stays open', async () => {
    const { h, pairAB } = await property();
    await book(h, pairAB);
    const products = await availability(h);
    expect(products.AB!.sellable).toBe(false);
    expect(products.ALL!.sellable).toBe(false);
    expect(products.CD!.sellable).toBe(true);
  });

  it('explains exactly which room is in the way and why', async () => {
    const { h, b } = await property();
    await createMaintenanceBlock(h.ctx, { propertyId: h.propertyId, roomId: b, from: FROM, to: TO, reason: 'Paint' });
    const products = await availability(h);
    expect(products.AB!.sellable).toBe(false);
    expect(products.AB!.blockers).toEqual([{ roomNumber: expect.any(String), reason: 'maintenance' }]);
    expect(products.CD!.blockers).toEqual([]);
  });

  it('the feature can be left off: linked products cannot be created until it is on', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    await setLinkedInventoryEnabled(h.ctx, { propertyId: h.propertyId, enabled: false });
    await expect(code(addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'AB', name: 'Pair', kind: 'fixed_combination', roomIds: h.roomTypes.STD!.roomIds }))).resolves.toBe('linked_inventory_off');
  });

  it('rejects repeated rooms, empty sets and rooms from another hotel', async () => {
    const { h, a } = await property();
    const sister = await makeSister(h, { rooms: { STD: 1 } });
    await expect(code(addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'X', name: 'X', kind: 'fixed_combination', roomIds: [a, a] }))).resolves.toBe('invalid_linked_product');
    await expect(code(addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'X', name: 'X', kind: 'fixed_combination', roomIds: [] }))).resolves.toBe('invalid_linked_product');
    await expect(code(addLinkedProduct(h.ctx, { propertyId: h.propertyId, code: 'X', name: 'X', kind: 'fixed_combination', roomIds: [a, sister.roomTypes.STD!.roomIds[0]!] }))).resolves.toBe('invalid_linked_product');
  });

  it('lists each product with its rooms', async () => {
    const { h, whole } = await property();
    const products = await listLinkedProducts(h.ctx, h.propertyId);
    expect(products.find((p) => p.id === whole)!.rooms).toHaveLength(4);
  });

  it('a product with live bookings cannot be retired; one without can', async () => {
    const { h, pairAB, pairCD } = await property();
    await book(h, pairAB);
    await expect(code(deactivateLinkedProduct(h.ctx, { productId: pairAB }))).resolves.toBe('product_in_use');
    await deactivateLinkedProduct(h.ctx, { productId: pairCD });
    expect((await availability(h)).CD).toBeUndefined();
  });
});

describe('Entire Property Only', () => {
  const restricted = async () => {
    const setup = await property();
    const restriction = await setEntireOnly(setup.h.ctx, { propertyId: setup.h.propertyId, wholeProductId: setup.whole, from: FROM, to: TO, reason: 'Wedding enquiries only' });
    return { ...setup, restriction };
  };

  it('closes child products on those dates and leaves the whole property on sale', async () => {
    const { h } = await restricted();
    const products = await availability(h);
    expect(products.ALL!.sellable).toBe(true);
    expect(products.AB).toMatchObject({ sellable: false, entireOnly: true });
    expect(products.STD).toMatchObject({ sellable: false, entireOnly: true });
    expect((await availability(h, '2026-11-12', '2026-11-13')).STD).toMatchObject({ sellable: true, entireOnly: false });
  });

  it('refuses to sell a child at the desk, on the site, as a quote, a hold or a group', async () => {
    const { h, pairAB, whole } = await restricted();
    const std = h.roomTypes.STD!.productId;
    await expect(code(book(h, std))).resolves.toBe('entire_only');
    await expect(code(book(h, pairAB))).resolves.toBe('entire_only');
    await expect(code(createQuote(h.ctx, { propertyId: h.propertyId, productId: std, ratePlanId: h.planId, checkIn: FROM, checkOut: TO, adults: 1, children: 0 }))).resolves.toBe('entire_only');
    await expect(code(createGroupBlock(h.ctx, { propertyId: h.propertyId, name: 'G', contactName: 'C', roomTypeId: h.roomTypes.STD!.id, from: FROM, to: TO, quantity: 1, negotiatedNetMinor: 100_000, releaseOn: '2026-11-05' }))).resolves.toBe('entire_only');
    expect((await searchOffers(h.ctx, { propertyId: h.propertyId, checkIn: FROM, checkOut: TO, adults: 1, children: 0 })).offers).toEqual([]);
    await expect(code(book(h, whole))).resolves.toBe('ok');
  });

  it('a quote made before the switch cannot become a hold after it', async () => {
    const { h, whole } = await property();
    const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: FROM, checkOut: TO, adults: 1, children: 0 });
    await setEntireOnly(h.ctx, { propertyId: h.propertyId, wholeProductId: whole, from: FROM, to: TO, reason: 'Wedding' });
    await expect(code(createHold(h.ctx, { quoteId: quote.id }))).resolves.toBe('entire_only');
  });

  it('cancels nobody: existing child bookings stay, keep their rooms and block the whole property', async () => {
    const { h, whole } = await property();
    const existing = await book(h, h.roomTypes.STD!.productId);
    const result = await setEntireOnly(h.ctx, { propertyId: h.propertyId, wholeProductId: whole, from: FROM, to: TO, reason: 'Wedding' });
    expect(result.existingBookings).toBe(1);
    const detail = await getReservation(h.ctx, existing.reservationId);
    expect(detail.status).toBe('confirmed');
    expect(detail.items[0]!.rooms).toHaveLength(1);
    expect((await availability(h)).ALL).toMatchObject({ sellable: false, blockedBy: ['reservation'] });
    await expect(reconcileInventory(h.ctx, h.propertyId)).resolves.toEqual([]);
    await cancelReservation(h.ctx, { reservationId: existing.reservationId, expectedVersion: detail.version, reason: 'Moved' });
    expect((await availability(h)).ALL!.sellable).toBe(true);
  });

  it('an existing stay cannot be extended into restricted dates', async () => {
    const { h, whole } = await property();
    const existing = await book(h, h.roomTypes.STD!.productId, undefined, '2026-11-08', '2026-11-10');
    await setEntireOnly(h.ctx, { propertyId: h.propertyId, wholeProductId: whole, from: FROM, to: TO, reason: 'Wedding' });
    const detail = await getReservation(h.ctx, existing.reservationId);
    await expect(code(moveItem(h.ctx, { itemId: detail.items[0]!.id, expectedVersion: detail.items[0]!.version, checkOut: '2026-11-11' }))).resolves.toBe('entire_only');
    await expect(code(moveItem(h.ctx, { itemId: detail.items[0]!.id, expectedVersion: detail.items[0]!.version, checkOut: '2026-11-09' }))).resolves.toBe('ok');
  });

  it('a channel booking is still accepted, because the channel already sold it', async () => {
    const h = await makeHotel({ rooms: { STD: 2, DLX: 1 } });
    const connection = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
    await addChannelMapping(h.ctx, { connectionId: connection.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
    await activateConnection(h.ctx, connection.id);
    await setLinkedInventoryEnabled(h.ctx, { propertyId: h.propertyId, enabled: true });
    const whole = await testAdmin().query<{ id: string }>(`INSERT INTO sellable_products (tenant_id, property_id, kind, code, name) VALUES ($1, $2, 'buyout', 'ALL', 'Whole') RETURNING id`, [h.tenantId, h.propertyId]);
    for (const roomId of h.roomTypes.STD!.roomIds) await testAdmin().query(`INSERT INTO product_resources (tenant_id, product_id, room_id) VALUES ($1, $2, $3)`, [h.tenantId, whole.rows[0]!.id, roomId]);
    await setEntireOnly(h.ctx, { propertyId: h.propertyId, wholeProductId: whole.rows[0]!.id, from: FROM, to: TO, reason: 'Wedding' });
    await expect(ingestChannelEvent(h.ctx, { connectionId: connection.id, eventKey: key(), externalReservationId: 'CH-1', sourceRevision: 1, kind: 'new', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: FROM, checkOut: TO, adults: 1, children: 0, guestName: 'OTA', nightlyMinor: 100_000 } })).resolves.toMatchObject({ status: 'processed' });

    const adapter = new SimulatedChannelAdapter();
    await queueAvailability(h.ctx, { propertyId: h.propertyId, from: FROM, to: TO });
    await processOutbox(h.ctx, h.propertyId);
    await dispatchPublications(h.ctx, h.propertyId, () => adapter);
    expect(adapter.lastAvailability('R', FROM)).toMatchObject({ available: 0, stopSell: true });
  });

  it('lifting it reopens sales, and it only ever targets a whole-property product of this hotel', async () => {
    const { h, pairAB, restriction, whole } = await restricted();
    const sister = await makeSister(h, { rooms: { STD: 1 } });
    await expect(code(setEntireOnly(h.ctx, { propertyId: h.propertyId, wholeProductId: pairAB, from: FROM, to: TO, reason: 'x' }))).resolves.toBe('invalid_linked_product');
    await expect(code(setEntireOnly(h.ctx, { propertyId: sister.propertyId, wholeProductId: whole, from: FROM, to: TO, reason: 'x' }))).resolves.toBe('not_found');
    await expect(code(setEntireOnly(h.ctx, { propertyId: h.propertyId, wholeProductId: whole, from: TO, to: FROM, reason: 'x' }))).resolves.toBe('invalid_dates');
    expect(await listEntireOnly(h.ctx, h.propertyId)).toHaveLength(1);
    await removeEntireOnly(h.ctx, { restrictionId: restriction.id, reason: 'Enquiry fell through' });
    expect(await listEntireOnly(h.ctx, h.propertyId)).toEqual([]);
    await expect(code(book(h, h.roomTypes.STD!.productId))).resolves.toBe('ok');
  });
});
