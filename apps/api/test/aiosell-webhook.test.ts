import 'reflect-metadata';
// Aiosell posts each booking its channels take (MakeMyTrip, Booking.com, Agoda...) to an address the hotel gives it.
// That address is on the staff app, which forwards to this protected API. Only a call carrying the shared secret is
// read; the booking is stored once however often it is delivered, and booked straight away so the room stops selling
// elsewhere. A booking naming another hotel is refused as if the connection did not exist.
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { closeTestDb, makeHotel, testAdmin, testDb, type TestHotel } from '../../../test-support/fixtures';
import { activateConnection, addChannelMapping, createConnection } from '../../../packages/services/src/distribution';

// Built at run time, so the file holds nothing that looks like a credential. It signs nothing outside this test.
const SECRET = 'aiosell-test-only-'.padEnd(48, 'x');
const HOTEL = 'HOTEL-TEST';

let app: INestApplication;
let bare: INestApplication;
let h: TestHotel;
let connectionId: string;

const booking = (over: Record<string, unknown> = {}) => ({
  action: 'book',
  hotelCode: HOTEL,
  channel: 'MakeMyTrip',
  bookingId: `NH-${Math.random().toString(36).slice(2, 10)}`,
  cmBookingId: null,
  bookedOn: '2026-11-01 10:15:00',
  checkin: '2026-11-10',
  checkout: '2026-11-12',
  segment: 'OTA',
  specialRequests: '',
  pah: true,
  amount: { amountAfterTax: 5000, amountBeforeTax: 5000, tax: 0, currency: 'INR' },
  guest: { firstName: 'Test', lastName: 'Guest', email: 'test.guest@example.com', phone: '+910000000000', address: {} },
  rooms: [{ roomCode: 'STD', rateplanCode: 'STD-BAR', guestName: 'Test Guest', occupancy: { adults: 2, children: 0 }, prices: [{ date: '2026-11-10', sellRate: 2500 }, { date: '2026-11-11', sellRate: 2500 }] }],
  ...over,
});

// Aiosell signs each booking post with HTTP Basic Auth; StayOps gives it the user "aiosell" and the shared secret.
const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

const post = (target: INestApplication, body: unknown, secret: string | null = SECRET, id = connectionId, authorization?: string) => {
  const r = request(target.getHttpServer()).post(`/v1/channels/aiosell/${id}/reservations`).set('Content-Type', 'application/json');
  const header = authorization ?? (secret ? basic('aiosell', secret) : null);
  return (header ? r.set('Authorization', header) : r).send(JSON.stringify(body));
};

const one = async <T>(sql: string, params: unknown[]) => (await testAdmin().query(sql, params)).rows[0] as T;
// A channel booking's reservation carries the provider's booking and room as its external reference.
const reservationFor = (code: string) =>
  one<{ status: string; source: string } | undefined>(`SELECT status, source FROM reservations WHERE connection_id = $1 AND external_ref = $2`, [connectionId, `MakeMyTrip:${code}:0`]);

beforeAll(async () => {
  const { db } = await testDb();
  h = await makeHotel();
  const base = { db, clock: h.clock, sessionSecret: 'test-session-secret', identityProvider: 'simulated', simulatorPaymentSecret: 'test-simulator-secret', allowedOrigins: ['http://localhost:3000'], rateLimitScale: 1000 };
  app = await createApp({ ...base, aiosell: { webhookSecret: SECRET } });
  await app.init();
  bare = await createApp(base);
  await bare.init();
  const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'aiosell', displayName: 'Aiosell', simulated: false, externalRef: HOTEL });
  connectionId = c.id;
  await addChannelMapping(h.ctx, { connectionId, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'STD', externalRateId: 'STD-BAR' });
  await activateConnection(h.ctx, connectionId);
});

afterAll(async () => {
  await app.close();
  await bare.close();
  await closeTestDb();
});

describe('bookings Aiosell posts', () => {
  it('refuses a call without the shared secret, with another one, for another user, or not as Basic Auth', async () => {
    expect((await post(app, booking(), null)).status).toBe(401);
    expect((await post(app, booking(), 'someone-elses-secret')).status).toBe(401);
    expect((await post(app, booking(), SECRET, connectionId, basic('someone', SECRET))).status).toBe(401);
    expect((await post(app, booking(), SECRET, connectionId, `Bearer ${SECRET}`)).status).toBe(401);
    expect((await post(app, booking(), SECRET, connectionId, 'Basic not-base64!')).status).toBe(401);
  });

  it('books the room at once and answers as Aiosell expects', async () => {
    const body = booking();
    const res = await post(app, body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Reservation Updated Successfully' });
    expect(await reservationFor(body.bookingId)).toMatchObject({ status: 'confirmed', source: 'ota' });
  });

  it('stores a repeated delivery once', async () => {
    const body = booking();
    await post(app, body);
    expect((await post(app, body)).status).toBe(200);
    const events = await one<{ n: number }>(`SELECT count(*)::int AS n FROM inbound_events WHERE connection_id = $1 AND payload->>'otaReservationCode' = $2`, [connectionId, body.bookingId]);
    expect(events.n).toBe(1);
  });

  it('cancels the stay when Aiosell cancels the booking', async () => {
    const body = booking();
    await post(app, body);
    const res = await post(app, { action: 'cancel', hotelCode: HOTEL, channel: body.channel, bookingId: body.bookingId });
    expect(res.body).toEqual({ success: true, message: 'Reservation Cancelled Successfully' });
    expect((await reservationFor(body.bookingId))?.status).toBe('cancelled');
  });

  it('refuses a booking for another hotel, and an unknown connection, as not found', async () => {
    const body = booking({ hotelCode: 'SOMEONE-ELSE' });
    expect((await post(app, body)).status).toBe(404);
    expect(await reservationFor(body.bookingId)).toBeUndefined();
    expect((await post(app, booking(), SECRET, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('does not exist where no Aiosell secret is configured', async () => {
    expect((await post(bare, booking())).status).toBe(404);
  });
});
