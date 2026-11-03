import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { closeTestDb, makeHotel, testAdmin, testDb, type TestHotel } from '../../../test-support/fixtures';
import { createProperty } from '../../../packages/services/src/property';
import type { Role } from '../../../packages/domain/src/index';

let app: INestApplication;
let server: Parameters<typeof request>[0];

async function addUser(h: TestHotel, role: Role, properties: string[] = [h.propertyId]) {
  const admin = testAdmin();
  const subject = `test:${role}:${randomUUID()}`;
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [subject, `${role}@example.test`, role]);
  const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [h.tenantId, users[0]!.id]);
  const membershipId = members[0]!.id;
  for (const p of properties) await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, $4)`, [h.tenantId, membershipId, p, role]);
  const agent = request.agent(server);
  await agent.post('/v1/auth/dev-sign-in').send({ subject }).expect(201);
  return { membershipId, agent };
}

const at = (h: TestHotel) => `/v1/properties/${h.propertyId}`;
const groupBody = (h: TestHotel) => ({ name: 'Sharma Wedding', contactName: 'R. Sharma', roomTypeId: h.roomTypes.STD!.id, from: '2026-11-10', to: '2026-11-12', quantity: 2, negotiatedNetMinor: 250_000, releaseOn: '2026-11-05' });

beforeAll(async () => {
  const { db } = await testDb();
  const clock = (await makeHotel()).clock;
  app = await createApp({ db, clock, sessionSecret: 'test-session-secret', identityProvider: 'simulated', simulatorPaymentSecret: 'test-simulator-secret', allowedOrigins: ['http://localhost:3000'], rateLimitScale: 1000 });
  await app.init();
  server = app.getHttpServer();
});

afterAll(async () => {
  await app.close();
  await closeTestDb();
});

describe('attendance routes', () => {
  it('staff clock in as themselves, whatever the request says, and cannot read the sheet', async () => {
    const h = await makeHotel();
    const staff = await addUser(h, 'staff');
    const other = await addUser(h, 'staff');
    const punched = await staff.agent.post(`${at(h)}/attendance/punch`).send({ action: 'in', membershipId: other.membershipId }).expect(201);
    const mine = await staff.agent.get(`${at(h)}/attendance/me`).expect(200);
    expect(mine.body.punches[0].id).toBe(punched.body.id);
    const theirs = await other.agent.get(`${at(h)}/attendance/me`).expect(200);
    expect(theirs.body.punches).toEqual([]);
    await staff.agent.get(`${at(h)}/attendance/sheet?from=2026-11-02&to=2026-11-03`).expect(403);
  });

  it('staff can ask to correct only their own attendance, and someone else decides', async () => {
    const h = await makeHotel();
    const staff = await addUser(h, 'staff');
    const other = await addUser(h, 'staff');
    const manager = await addUser(h, 'manager');
    const correctedAt = '2026-11-02T03:30:00.000Z';
    await staff.agent.post(`${at(h)}/attendance/corrections`).send({ membershipId: other.membershipId, action: 'in', correctedAt, reason: 'Forgot' }).expect(403);
    const own = await staff.agent.post(`${at(h)}/attendance/corrections`).send({ action: 'in', correctedAt, reason: 'Forgot' }).expect(201);
    await staff.agent.post(`${at(h)}/attendance/corrections/${own.body.id}/decision`).send({ approve: true }).expect(403);
    await manager.agent.post(`${at(h)}/attendance/corrections/${own.body.id}/decision`).send({ approve: true }).expect(201);
    const csv = await manager.agent.get(`${at(h)}/attendance/sheet.csv?from=2026-11-02&to=2026-11-03`).expect(200);
    expect(csv.text).toContain('not a payroll calculation');
  });
});

describe('group routes', () => {
  it('reception picks up rooms but cannot create or release a block', async () => {
    const h = await makeHotel();
    const reception = await addUser(h, 'reception');
    const manager = await addUser(h, 'manager');
    await reception.agent.post(`${at(h)}/groups`).send(groupBody(h)).expect(403);
    const block = await manager.agent.post(`${at(h)}/groups`).send(groupBody(h)).expect(201);
    await reception.agent.post(`${at(h)}/groups/${block.body.id}/pickup`).send({ guest: { fullName: 'Asha Rao' }, adults: 2, idempotencyKey: randomUUID() }).expect(201);
    await reception.agent.post(`${at(h)}/groups/${block.body.id}/release`).send({ reason: 'No' }).expect(403);
    const list = await reception.agent.get(`${at(h)}/groups`).expect(200);
    expect(list.body[0]).toMatchObject({ blocked: 2, pickedUp: 1, unpicked: 1 });
  });
});

describe('purchasing routes', () => {
  it('whoever requested an order cannot approve it, and goods arrive only once approved', async () => {
    const h = await makeHotel();
    const manager = await addUser(h, 'manager');
    const accountant = await addUser(h, 'accountant');
    const reception = await addUser(h, 'reception');
    const supplier = await manager.agent.post(`${at(h)}/suppliers`).send({ name: 'Linen House' }).expect(201);
    const item = await manager.agent.post(`${at(h)}/stock/items`).send({ name: 'Bath towel', unit: 'piece', reorderLevelMilli: 5000 }).expect(201);
    await reception.agent.post(`${at(h)}/purchase-orders`).send({ supplierId: supplier.body.id, lines: [{ itemId: item.body.id, quantityMilli: 1000, unitCostMinor: 100 }], idempotencyKey: randomUUID() }).expect(403);
    const order = await manager.agent.post(`${at(h)}/purchase-orders`).send({ supplierId: supplier.body.id, lines: [{ itemId: item.body.id, quantityMilli: 10_000, unitCostMinor: 50_000 }], idempotencyKey: randomUUID() }).expect(201);
    const lines = [{ orderLineId: order.body.lineIds[0], quantityMilli: 10_000 }];
    await manager.agent.post(`${at(h)}/purchase-orders/${order.body.id}/receipts`).send({ lines, idempotencyKey: randomUUID() }).expect(409);
    const own = await manager.agent.post(`${at(h)}/purchase-orders/${order.body.id}/decision`).send({ approve: true }).expect(403);
    expect(own.body.error.code).toBe('cannot_approve_own_order');
    await accountant.agent.post(`${at(h)}/purchase-orders/${order.body.id}/decision`).send({ approve: true }).expect(201);
    await manager.agent.post(`${at(h)}/purchase-orders/${order.body.id}/receipts`).send({ lines, idempotencyKey: randomUUID() }).expect(201);
    const stock = await manager.agent.get(`${at(h)}/stock`).expect(200);
    expect(stock.body[0]).toMatchObject({ name: 'Bath towel', onHandMilli: 10_000, belowReorder: false });
  });

  it('a grant on one hotel does not reach stock or orders in another hotel of the same group', async () => {
    const h = await makeHotel();
    const sister = await createProperty(h.ctx, { name: 'Sister hotel', legalName: 'Sister Hotel Pvt Ltd', businessDate: '2026-11-02' });
    const group = await addUser(h, 'manager', [h.propertyId, sister]);
    const local = await addUser(h, 'manager');
    const item = await group.agent.post(`/v1/properties/${sister}/stock/items`).send({ name: 'Sister towel', unit: 'piece' }).expect(201);
    await local.agent.post(`/v1/properties/${sister}/stock/items`).send({ name: 'Nope', unit: 'piece' }).expect(403);
    await local.agent.post(`${at(h)}/stock/items/${item.body.id}/movements`).send({ kind: 'return', quantityMilli: 1000 }).expect(404);
    await local.agent.get(`${at(h)}/stock/items/${item.body.id}/history`).expect(404);
    const supplier = await local.agent.post(`${at(h)}/suppliers`).send({ name: 'Local supplier' }).expect(201);
    await local.agent.post(`${at(h)}/purchase-orders`).send({ supplierId: supplier.body.id, lines: [{ itemId: item.body.id, quantityMilli: 1000, unitCostMinor: 100 }], idempotencyKey: randomUUID() }).expect(404);
  });
});

describe('import routes', () => {
  const HEADER = 'external_ref,guest_name,phone,email,room_type,rate_plan,check_in,check_out,adults,children,nightly_net,source';

  it('takes a large cutover file, and reception cannot import', async () => {
    const h = await makeHotel();
    const manager = await addUser(h, 'manager');
    const reception = await addUser(h, 'reception');
    const rows = Array.from({ length: 1_500 }, (_, i) => `REF-${i},A guest with a reasonably long name for this row,+91 90000 00000,guest${i}@example.test,NOPE,BAR,2026-11-10,2026-11-12,2,0,3000,phone`);
    const csv = [HEADER, ...rows].join('\n');
    expect(csv.length).toBeGreaterThan(100_000);
    await reception.agent.post(`${at(h)}/imports/preview`).send({ kind: 'reservations', csv }).expect(403);
    const preview = await manager.agent.post(`${at(h)}/imports/preview`).send({ kind: 'reservations', csv }).expect(201);
    expect(preview.body.summary).toMatchObject({ total: 1_500, rejected: 1_500 });
  });

  it('a batch from one hotel cannot be read or committed through another', async () => {
    const h = await makeHotel();
    const sister = await createProperty(h.ctx, { name: 'Sister hotel', legalName: 'Sister Hotel Pvt Ltd', businessDate: '2026-11-02' });
    const manager = await addUser(h, 'manager', [h.propertyId, sister]);
    const preview = await manager.agent.post(`${at(h)}/imports/preview`).send({ kind: 'opening_balances', csv: 'external_ref,payer_name,payer_type,amount\nB-1,Ravi,guest,500' }).expect(201);
    await manager.agent.get(`/v1/properties/${sister}/imports/${preview.body.batchId}`).expect(404);
    await manager.agent.post(`/v1/properties/${sister}/imports/${preview.body.batchId}/commit`).send({ approvedControlTotalMinor: 50_000 }).expect(404);
    const refused = await manager.agent.post(`${at(h)}/imports/${preview.body.batchId}/commit`).send({});
    expect(refused.body.error.code).toBe('control_total_required');
    const done = await manager.agent.post(`${at(h)}/imports/${preview.body.batchId}/commit`).send({ approvedControlTotalMinor: 50_000 }).expect(201);
    expect(done.body).toMatchObject({ imported: 1, status: 'committed' });
  });
});

describe('linked room routes', () => {
  it('only a manager changes them, and another hotel cannot reach a product or restriction', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const sister = await createProperty(h.ctx, { name: 'Sister hotel', legalName: 'Sister Hotel Pvt Ltd', businessDate: '2026-11-02' });
    const manager = await addUser(h, 'manager', [h.propertyId, sister]);
    const reception = await addUser(h, 'reception');
    const body = { code: 'ALL', name: 'Whole property', kind: 'buyout', roomIds: h.roomTypes.STD!.roomIds };
    await reception.agent.post(`${at(h)}/linked-rooms/products`).send(body).expect(403);
    const created = await manager.agent.post(`${at(h)}/linked-rooms/products`).send(body).expect(201);
    const restriction = { wholeProductId: created.body.id, from: '2026-11-10', to: '2026-11-12', reason: 'Wedding' };
    await reception.agent.post(`${at(h)}/linked-rooms/entire-only`).send(restriction).expect(403);
    await manager.agent.post(`/v1/properties/${sister}/linked-rooms/entire-only`).send(restriction).expect(404);
    const set = await manager.agent.post(`${at(h)}/linked-rooms/entire-only`).send(restriction).expect(201);
    await manager.agent.post(`/v1/properties/${sister}/linked-rooms/entire-only/${set.body.id}/remove`).send({ reason: 'No' }).expect(404);
    await manager.agent.post(`/v1/properties/${sister}/linked-rooms/products/${created.body.id}/retire`).expect(404);
    const view = await reception.agent.get(`${at(h)}/linked-rooms`).expect(200);
    expect(view.body.entireOnly).toHaveLength(1);
  });
});

describe('boundaries across P1', () => {
  it('another tenant cannot reach any of these routes', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const outsider = await addUser(b, 'owner');
    for (const path of ['groups', 'stock', 'payables', 'settlements', 'attendance/me', 'purchase-orders']) await outsider.agent.get(`${at(a)}/${path}`).expect(403);
  });

  it('reception cannot correct charges or see settlements, and a settlement that does not add up is refused', async () => {
    const h = await makeHotel();
    const reception = await addUser(h, 'reception');
    const manager = await addUser(h, 'manager');
    await reception.agent.post(`${at(h)}/charges/${randomUUID()}/reverse`).send({ reason: 'Mistake' }).expect(403);
    await reception.agent.post(`${at(h)}/invoices/${randomUUID()}/credit-notes`).send({ netMinor: 100, reason: 'Mistake', idempotencyKey: randomUUID() }).expect(403);
    await manager.agent.post(`${at(h)}/charges/${randomUUID()}/reverse`).send({ reason: 'Mistake' }).expect(404);
    await reception.agent.get(`${at(h)}/settlements`).expect(403);
    const mismatch = await manager.agent.post(`${at(h)}/settlements`).send({ payerType: 'ota', payerName: 'OTA', reference: 'R1', receivedMinor: 100, commissionMinor: 0, receivedOn: '2026-11-02', matches: [{ folioId: randomUUID(), amountMinor: 200 }], idempotencyKey: randomUUID() });
    expect(mismatch.body.error.code).toBe('settlement_mismatch');
  });
});
