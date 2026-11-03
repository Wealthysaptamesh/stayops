import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedPaymentGateway } from '@stayops/adapters';
import { closeTestDb, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { createHold } from '../src/inventory/holds';
import { getRoomTypeAvailability } from '../src/inventory/availability';
import { createQuote } from '../src/quotes';
import { createAuthSession, findAuthSession, hashSessionToken, listUserSessions, pruneAuthSessions, revokeAuthSession, revokeUserSessions, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS } from '../src/sessions';
import { handlePaymentEvent, startDirectBooking, type AnonymousVisitor } from '../src/website/booking';
import { createSite } from '../src/website/sites';

afterAll(closeTestDb);

const secret = 'test-session-secret';
const gateway = new SimulatedPaymentGateway('test-simulator-secret');
const CHECK_IN = '2026-11-10';
const CHECK_OUT = '2026-11-12';

async function member(h: TestHotel) {
  const admin = testAdmin();
  const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES (gen_random_uuid()::text, 'u@example.test', 'U') RETURNING id`);
  const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [h.tenantId, users[0]!.id]);
  return { userId: users[0]!.id, membershipId: members[0]!.id };
}

const open = (h: TestHotel, m: { userId: string; membershipId: string }, over: { secret?: string } = {}) => createAuthSession(h.ctx, { tenantId: h.tenantId, ...m, provider: 'simulated', mfa: false, secret: over.secret ?? secret });

describe('sessions', () => {
  it('a new token finds its session, and an unknown one finds nothing', async () => {
    const h = await makeHotel();
    const m = await member(h);
    const { token, sessionId } = await open(h, m);
    expect((await findAuthSession(h.ctx, token, secret))?.sessionId).toBe(sessionId);
    expect(await findAuthSession(h.ctx, 'unknown', secret)).toBeNull();
    expect(await findAuthSession(h.ctx, undefined, secret)).toBeNull();
  });

  it('changing the secret ends every session', async () => {
    const h = await makeHotel();
    const { token } = await open(h, await member(h));
    expect(await findAuthSession(h.ctx, token, 'a-rotated-secret')).toBeNull();
  });

  it('the stored hash cannot be presented as a token', async () => {
    const h = await makeHotel();
    const { token } = await open(h, await member(h));
    expect(await findAuthSession(h.ctx, hashSessionToken(token, secret), secret)).toBeNull();
  });

  it('a revoked session stops at once, and another user cannot revoke it', async () => {
    const h = await makeHotel();
    const m = await member(h);
    const other = await member(h);
    const { token, sessionId } = await open(h, m);
    expect(await revokeAuthSession(h.ctx, { sessionId, userId: other.userId, reason: 'x' })).toBe(false);
    expect(await findAuthSession(h.ctx, token, secret)).not.toBeNull();
    expect(await revokeAuthSession(h.ctx, { sessionId, userId: m.userId, reason: 'x' })).toBe(true);
    expect(await findAuthSession(h.ctx, token, secret)).toBeNull();
    expect(await revokeAuthSession(h.ctx, { sessionId, userId: m.userId, reason: 'x' })).toBe(false);
  });

  it('a session belonging to another tenant cannot be revoked from here', async () => {
    const a = await makeHotel();
    const b = await makeHotel();
    const m = await member(a);
    const { token, sessionId } = await open(a, m);
    expect(await revokeAuthSession(b.ctx, { sessionId, userId: m.userId, reason: 'x' })).toBe(false);
    expect(await revokeUserSessions(b.ctx, { userId: m.userId, reason: 'x' })).toBe(0);
    expect(await listUserSessions(b.ctx, m.userId)).toEqual([]);
    expect(await findAuthSession(a.ctx, token, secret)).not.toBeNull();
  });

  it('expires after the absolute limit even when in use', async () => {
    const h = await makeHotel();
    const { token } = await open(h, await member(h));
    const stepMinutes = 180;
    const steps = Math.floor(SESSION_ABSOLUTE_MS / 60_000 / stepMinutes) - 1;
    for (let i = 0; i < steps; i++) {
      h.clock.advanceMinutes(stepMinutes);
      expect(await findAuthSession(h.ctx, token, secret)).not.toBeNull();
    }
    h.clock.advanceMinutes(stepMinutes + 1);
    expect(await findAuthSession(h.ctx, token, secret)).toBeNull();
  });

  it('expires when left idle, and use keeps it alive', async () => {
    const h = await makeHotel();
    const { token } = await open(h, await member(h));
    h.clock.advanceMinutes(SESSION_IDLE_MS / 60_000 - 1);
    expect(await findAuthSession(h.ctx, token, secret)).not.toBeNull();
    h.clock.advanceMinutes(SESSION_IDLE_MS / 60_000 - 1);
    expect(await findAuthSession(h.ctx, token, secret)).not.toBeNull();
    h.clock.advanceMinutes(SESSION_IDLE_MS / 60_000 + 1);
    expect(await findAuthSession(h.ctx, token, secret)).toBeNull();
  });

  it('prunes only long-expired rows', async () => {
    const h = await makeHotel();
    const m = await member(h);
    const { sessionId } = await open(h, m);
    expect(await pruneAuthSessions(h.ctx)).toBe(0);
    await testAdmin().query(`UPDATE auth_sessions SET expires_at = '2000-01-01' WHERE id = $1`, [sessionId]);
    await open(h, m);
    expect(await pruneAuthSessions(h.ctx)).toBe(1);
    expect(await listUserSessions(h.ctx, m.userId)).toHaveLength(1);
  });
});

describe('unpaid website holds', () => {
  async function setUp(rooms: number) {
    const h = await makeHotel({ rooms: { STD: rooms } });
    const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `site-${h.tenantId.slice(0, 8)}`, merchantRef: `merchant-${h.tenantId.slice(0, 8)}`, content: {} });
    const quote = () => createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: CHECK_IN, checkOut: CHECK_OUT, adults: 2, children: 0 });
    const hold = async (visitor: AnonymousVisitor) => startDirectBooking(h.ctx, { siteId: site.id, quoteId: (await quote()).id, guest: { fullName: 'Web' }, gateway, visitor });
    return { h, site, quote, hold };
  }
  const visitor = (clientKey: string, maxActiveHolds = 2, maxShareOfRooms = 1): AnonymousVisitor => ({ clientKey, maxActiveHolds, maxShareOfRooms });
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'ok';
    } catch (e) {
      if (e instanceof DomainError) return `${e.status} ${e.code}`;
      throw e;
    }
  };
  const left = async (h: TestHotel) => Math.min(...(await getRoomTypeAvailability(h.ctx, h.propertyId, CHECK_IN, CHECK_OUT)).filter((d) => d.roomTypeId === h.roomTypes.STD!.id).map((d) => d.available));

  it('caps one visitor, leaves other visitors alone, and takes no room when refusing', async () => {
    const { h, hold } = await setUp(6);
    await hold(visitor('a'));
    await hold(visitor('a'));
    expect(await code(hold(visitor('a')))).toBe('429 too_many_holds');
    expect(await left(h)).toBe(4);
    expect(await code(hold(visitor('b')))).toBe('ok');
  });

  it('a burst from one visitor cannot slip past the cap', async () => {
    const { h, hold } = await setUp(8);
    const results = await Promise.all(Array.from({ length: 6 }, () => code(hold(visitor('burst')))));
    expect(results.filter((r) => r === 'ok')).toHaveLength(2);
    expect(results.filter((r) => r === '429 too_many_holds')).toHaveLength(4);
    expect(await left(h)).toBe(6);
  });

  it('caps the hotel as a whole, when the addresses are many', async () => {
    const { h, hold } = await setUp(4);
    await hold(visitor('one', 9, 0.5));
    await hold(visitor('two', 9, 0.5));
    expect(await code(hold(visitor('three', 9, 0.5)))).toBe('429 holds_busy');
    expect(await left(h)).toBe(2);
  });

  it('a finished booking stops counting', async () => {
    const { hold, h } = await setUp(4);
    const first = await hold(visitor('payer', 1));
    expect(await code(hold(visitor('payer', 1)))).toBe('429 too_many_holds');
    await handlePaymentEvent(h.ctx, { type: 'payment.captured', providerPaymentId: 'pay_cap', providerOrderId: first.providerOrderId, merchantRef: first.merchantRef, amountMinor: first.amountMinor, currency: first.currency });
    expect(await code(hold(visitor('payer', 1)))).toBe('ok');
  });

  it('a lapsed hold stops counting', async () => {
    const { h, hold } = await setUp(4);
    await hold(visitor('lapse', 1));
    h.clock.advanceMinutes(15);
    expect(await code(hold(visitor('lapse', 1)))).toBe('ok');
  });

  it('repeat submits of one quote still continue the same attempt under the cap', async () => {
    const { site, quote, h } = await setUp(4);
    const q = await quote();
    const submit = () => startDirectBooking(h.ctx, { siteId: site.id, quoteId: q.id, guest: { fullName: 'Web' }, gateway, visitor: visitor('repeat', 1) });
    const first = await submit();
    expect((await submit()).paymentIntentId).toBe(first.paymentIntentId);
  });

  it('holds made at the desk do not count', async () => {
    const { h, hold, quote } = await setUp(4);
    await createHold(h.ctx, { quoteId: (await quote()).id });
    await createHold(h.ctx, { quoteId: (await quote()).id });
    expect(await code(hold(visitor('guest', 1, 0.25)))).toBe('ok');
  });

  it('stores a key for the visitor, never an address', async () => {
    const { h, hold } = await setUp(2);
    const b = await hold(visitor('keyed-hash-value'));
    const { rows } = await testAdmin().query<{ client_key: string }>(`SELECT client_key FROM inventory_holds WHERE id = $1`, [b.holdId]);
    expect(rows[0]!.client_key).toBe('keyed-hash-value');
    expect(h.tenantId).toBeTruthy();
  });
});
