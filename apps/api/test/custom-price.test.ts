import 'reflect-metadata';
// Setting a booking's price by hand is a pricing decision, so it needs the pricing permission (owner and manager).
// Reception can still book at the rate card. A request asking for a custom price without that permission is refused
// as a whole, so nothing is quoted or booked.
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { closeTestDb, makeHotel, testAdmin, testDb, type TestHotel } from '../../../test-support/fixtures';
import type { Role } from '../../../packages/domain/src/index';

let app: INestApplication;
let server: Parameters<typeof request>[0];

async function addUser(h: TestHotel, role: Role) {
  const admin = testAdmin();
  const subject = `test:${role}:${randomUUID()}`;
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [subject, `${role}@example.test`, role]);
  const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [h.tenantId, users[0]!.id]);
  await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, $4)`, [h.tenantId, members[0]!.id, h.propertyId, role]);
  const agent = request.agent(server);
  await agent.post('/v1/auth/dev-sign-in').send({ subject }).expect(201);
  return agent;
}

const at = (h: TestHotel) => `/v1/properties/${h.propertyId}`;
const stay = (h: TestHotel) => ({ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-03', adults: 2, children: 0 });
const booking = (h: TestHotel, extra: Record<string, unknown> = {}) => ({ source: 'phone', guest: { fullName: 'Asha Rao' }, items: [{ ...stay(h), ...extra }], idempotencyKey: randomUUID() });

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

describe('a custom booking price over the API', () => {
  it('lets a manager quote and book at a price of their own', async () => {
    const h = await makeHotel();
    const manager = await addUser(h, 'manager');
    const quote = await manager.post(`${at(h)}/quotes`).send({ ...stay(h), nightlyRateMinor: 180_000 }).expect(201);
    expect(quote.body.nights[0].baseMinor).toBe(180_000);
    const created = await manager.post(`${at(h)}/reservations`).send(booking(h, { nightlyRateMinor: 180_000 })).expect(201);
    expect(created.body.totalMinor).toBe(quote.body.totalMinor);
  });

  it('refuses a custom price from reception, and creates nothing, while reception still books at the rate card', async () => {
    const h = await makeHotel();
    const reception = await addUser(h, 'reception');
    await reception.post(`${at(h)}/quotes`).send({ ...stay(h), nightlyRateMinor: 100 }).expect(403);
    await reception.post(`${at(h)}/reservations`).send(booking(h, { nightlyRateMinor: 100 })).expect(403);
    const { rows } = await testAdmin().query(`SELECT count(*)::int AS n FROM reservations WHERE property_id = $1`, [h.propertyId]);
    expect(rows[0].n).toBe(0);
    const normal = await reception.post(`${at(h)}/reservations`).send(booking(h)).expect(201);
    expect(normal.body.totalMinor).toBeGreaterThan(300_000);
  });

  it('refuses a price that is not a positive whole number of paise', async () => {
    const h = await makeHotel();
    const manager = await addUser(h, 'manager');
    // This API answers a request that fails validation with 422.
    for (const bad of [0, -1, 99.5, '1000']) await manager.post(`${at(h)}/quotes`).send({ ...stay(h), nightlyRateMinor: bad }).expect(422);
  });
});
