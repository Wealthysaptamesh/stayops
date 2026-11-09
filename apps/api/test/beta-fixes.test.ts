import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { MAX_PAYMENT_MINOR } from '@stayops/contracts';
import type { Role } from '@stayops/domain';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { closeTestDb, key, makeHotel, testAdmin, testDb, type TestHotel } from '../../../test-support/fixtures';
import { createReservation } from '../../../packages/services/src/reservations';

/** Regressions from the beta test of 4 November 2026. See docs/beta/2026-11-04-beta-test-report.md. */
let app: INestApplication;
let server: Parameters<typeof request>[0];
let h: TestHotel;
let folioId: string;
const agents: Partial<Record<Role, ReturnType<typeof request.agent>>> = {};

async function signIn(role: Role) {
  const admin = testAdmin();
  const subject = `test:${role}:${randomUUID()}`;
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [subject, `${role}@example.test`, role]);
  const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [h.tenantId, users[0]!.id]);
  await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, $4)`, [h.tenantId, members[0]!.id, h.propertyId, role]);
  const agent = request.agent(server);
  await agent.post('/v1/auth/dev-sign-in').send({ subject }).expect(201);
  return agent;
}

beforeAll(async () => {
  const { db } = await testDb();
  h = await makeHotel({ rooms: { STD: 2 } });
  app = await createApp({ db, clock: h.clock, sessionSecret: 'test-session-secret', identityProvider: 'simulated', simulatorPaymentSecret: 'test-simulator-secret', allowedOrigins: ['http://localhost:3000'], rateLimitScale: 1000 });
  await app.init();
  server = app.getHttpServer();
  agents.reception = await signIn('reception');
  agents.manager = await signIn('manager');
  const r = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'walk_in', guest: { fullName: 'Ceiling Guest' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-04', adults: 2, children: 0 }], idempotencyKey: key() });
  folioId = r.folioId;
});

afterAll(async () => {
  await app.close();
  await closeTestDb();
});

const pay = (amountMinor: number) => agents.reception!.post(`/v1/properties/${h.propertyId}/folios/${folioId}/payments`).send({ method: 'upi', amountMinor, reference: 'ceiling test', idempotencyKey: key() });
const fieldsOf = (res: { body: { error?: { fields?: Array<{ path: string; message: string }> } } }) => res.body.error?.fields ?? [];

describe('one payment has a ceiling', () => {
  it('is ₹1 crore, written once in the shared contract', () => {
    expect(MAX_PAYMENT_MINOR).toBe(1_00_00_000_00);
  });

  it('refuses the ₹10 trillion payment the beta test recorded, and says why', async () => {
    const res = await pay(1_000_000_000_000_000).expect(422);
    const field = fieldsOf(res).find((f) => f.path === 'amountMinor');
    expect(field?.message).toMatch(/at most ₹1,00,00,000/);
  });

  it('refuses one paisa over the ceiling', async () => {
    await pay(MAX_PAYMENT_MINOR + 1).expect(422);
  });

  it('still takes a payment at the ceiling, which can be a real advance for a large group', async () => {
    await pay(MAX_PAYMENT_MINOR).expect(201);
  });

  it('applies to refunds and to cash drops as well', async () => {
    // Both routes check the record belongs to the property first, so these are real ones.
    const paid = await pay(10_000).expect(201);
    const refund = await agents.manager!.post(`/v1/properties/${h.propertyId}/payments/${paid.body.paymentId}/refunds`).send({ amountMinor: MAX_PAYMENT_MINOR + 1, reason: 'ceiling test' }).expect(422);
    expect(fieldsOf(refund).map((f) => f.path)).toContain('amountMinor');
    const shift = await agents.reception!.post(`/v1/properties/${h.propertyId}/shifts`).send({ openingFloatMinor: 0 }).expect(201);
    const drop = await agents.reception!.post(`/v1/properties/${h.propertyId}/shifts/${shift.body.id}/drops`).send({ amountMinor: MAX_PAYMENT_MINOR + 1 }).expect(422);
    expect(fieldsOf(drop).map((f) => f.path)).toContain('amountMinor');
  });
});
