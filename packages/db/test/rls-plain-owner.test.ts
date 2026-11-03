import { randomBytes, randomUUID } from 'node:crypto';
import { SimulatedPaymentGateway } from '@stayops/adapters';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FixedClock } from '../../domain/src/index';
import { findIdentity, listMemberships, loadGrants, resolveSiteHost } from '../../services/src/access';
import type { Ctx } from '../../services/src/context';
import { collectPayment } from '../../services/src/folio';
import { ledgerBalances } from '../../services/src/ledger';
import { createReservation } from '../../services/src/reservations';
import { createAuthSession, findAuthSession, listUserSessions, revokeUserSessions } from '../../services/src/sessions';
import { handlePaymentEvent, startDirectBooking } from '../../services/src/website/booking';
import { createQuote } from '../../services/src/quotes';
import { addSiteDomain, createSite, publishSite } from '../../services/src/website/sites';
import { buildProperty, FIXED_NOW, key, type TestHotel } from '../../../test-support/fixtures';
import { runMigrations } from '../src/admin';
import { connect, schema, withTenant, type DbHandle } from '../src/index';

/**
 * Local Postgres runs the owner as a superuser, which ignores row security entirely. Managed Postgres does not offer
 * that. This builds a throwaway database owned by a plain role and runs the real migrations and services against it.
 */
const DATABASE = 'stayops_test_plain_owner';
const OWNER = 'stayops_test_plain_owner_role';
const ownerPassword = randomBytes(24).toString('hex');
const superUrl = process.env.TEST_DATABASE_ADMIN_URL as string;
const appUrlBase = process.env.TEST_DATABASE_URL as string;

const urlFor = (base: string, database: string, user?: string, password?: string) => {
  const u = new URL(base);
  u.pathname = `/${database}`;
  if (user) u.username = user;
  if (password) u.password = password;
  return u.toString();
};

let dba: pg.Client;
let owner: pg.Pool;
let app: DbHandle;
let appRole: pg.Pool;

async function provisionTenant(name: string): Promise<{ hotel: TestHotel; ctx: Ctx; userId: string; membershipId: string; subject: string }> {
  const { rows: tenants } = await owner.query<{ id: string }>(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [name]);
  const tenantId = tenants[0]!.id;
  const clock = new FixedClock(new Date(FIXED_NOW));
  const ctx: Ctx = { db: app.db, clock, tenantId, actor: 'user:test', correlationId: randomUUID() };
  const hotel = await buildProperty(ctx, clock, { rooms: { STD: 2 } });
  const subject = `plain:${randomUUID()}`;
  const { rows: users } = await owner.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, 'u@example.test', 'U') RETURNING id`, [subject]);
  // Tenant data takes an explicit tenant context, for the owner as for everyone.
  const client = await owner.connect();
  let membershipId: string;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const { rows: members } = await client.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [tenantId, users[0]!.id]);
    membershipId = members[0]!.id;
    await client.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, 'manager')`, [tenantId, membershipId, hotel.propertyId]);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  return { hotel, ctx, userId: users[0]!.id, membershipId, subject };
}

let a: Awaited<ReturnType<typeof provisionTenant>>;
let b: Awaited<ReturnType<typeof provisionTenant>>;

beforeAll(async () => {
  dba = new pg.Client({ connectionString: urlFor(superUrl, 'postgres') });
  await dba.connect();
  await dba.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await dba.query(`DROP ROLE IF EXISTS ${OWNER}`);
  // What a managed provider gives you: can create roles and own a database, cannot bypass anything.
  await dba.query(`CREATE ROLE ${OWNER} LOGIN PASSWORD '${ownerPassword}' NOSUPERUSER NOBYPASSRLS CREATEROLE NOCREATEDB`);
  await dba.query(`CREATE DATABASE ${DATABASE} OWNER ${OWNER}`);
  // The two shared roles already exist on this server. On a fresh one the owner would create them and hold this anyway.
  await dba.query(`GRANT stayops_app TO ${OWNER} WITH ADMIN OPTION`);
  await dba.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stayops_lookup') THEN CREATE ROLE stayops_lookup NOLOGIN; END IF; END $$`);
  await dba.query(`GRANT stayops_lookup TO ${OWNER} WITH ADMIN OPTION, INHERIT FALSE`);

  const ownerUrl = urlFor(superUrl, DATABASE, OWNER, ownerPassword);
  await runMigrations(ownerUrl, decodeURIComponent(new URL(appUrlBase).password));
  owner = new pg.Pool({ connectionString: ownerUrl, max: 2 });
  app = await connect(urlFor(appUrlBase, DATABASE), 8);
  appRole = new pg.Pool({ connectionString: urlFor(appUrlBase, DATABASE), max: 2 });
  // Dropping this database at the end ends its connections. An idle one reporting that is not a test failure.
  for (const pool of [owner, appRole]) pool.on('error', () => undefined);
  a = await provisionTenant('Plain owner tenant A');
  b = await provisionTenant('Plain owner tenant B');
}, 120_000);

afterAll(async () => {
  await appRole?.end();
  await app?.close();
  await owner?.end();
  await dba.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await dba.query(`DROP ROLE IF EXISTS ${OWNER}`);
  await dba.end();
});

describe('the migrations under a plain owner', () => {
  it('ran with an owner that has no special powers', async () => {
    const { rows } = await owner.query<{ rolsuper: boolean; rolbypassrls: boolean }>(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('left every system lookup owned by the role that cannot log in', async () => {
    const { rows } = await owner.query<{ proname: string; owner: string }>(`SELECT p.proname, r.rolname AS owner FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.prosecdef`);
    expect(rows.length).toBeGreaterThanOrEqual(7);
    expect(new Set(rows.map((r) => r.owner))).toEqual(new Set(['stayops_lookup']));
    const { rows: role } = await owner.query<{ rolcanlogin: boolean; rolsuper: boolean; rolbypassrls: boolean }>(`SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'stayops_lookup'`);
    expect(role[0]).toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: false });
  });

  it('applied forced row security to every tenant table', async () => {
    const { rows } = await owner.query<{ relname: string }>(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN information_schema.columns i ON i.table_schema = n.nspname AND i.table_name = c.relname AND i.column_name = 'tenant_id'
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`);
    expect(rows).toEqual([]);
  });
});

describe('row security under a plain owner', () => {
  it('hides tenant data from the owner itself without a tenant context', async () => {
    for (const table of ['properties', 'memberships', 'reservations', 'auth_sessions', 'payment_intents', 'journal_lines']) {
      const { rows } = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      expect(rows[0]!.n, table).toBe(0);
    }
  });

  it('hides everything from the runtime role without a tenant context', async () => {
    for (const table of ['properties', 'memberships', 'reservations', 'auth_sessions', 'user_identities', 'tenants']) {
      const { rows } = await appRole.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      expect(rows[0]!.n, table).toBe(0);
    }
  });

  it('shows a tenant only its own rows', async () => {
    const seen = await withTenant(app.db, a.ctx.tenantId, (tx) => tx.select({ id: schema.properties.id, tenantId: schema.properties.tenantId }).from(schema.properties));
    expect(seen.map((p) => p.id)).toEqual([a.hotel.propertyId]);
    const memberships = await withTenant(app.db, a.ctx.tenantId, (tx) => tx.select({ id: schema.memberships.id }).from(schema.memberships));
    expect(memberships.map((m) => m.id)).toEqual([a.membershipId]);
  });

  it('refuses a write into another tenant', async () => {
    await expect(withTenant(app.db, a.ctx.tenantId, (tx) => tx.insert(schema.memberships).values({ tenantId: b.ctx.tenantId, userId: a.userId }))).rejects.toThrow();
  });

  it('cannot be switched to the lookup role, or to the owner, by the runtime role', async () => {
    await expect(appRole.query(`SET ROLE stayops_lookup`)).rejects.toThrow(/permission denied/);
    await expect(appRole.query(`SET ROLE ${OWNER}`)).rejects.toThrow(/permission denied/);
  });

  it('gives the lookup role nothing to write with', async () => {
    const client = await owner.connect();
    try {
      await client.query(`SET ROLE stayops_lookup`);
      await expect(client.query(`UPDATE user_identities SET email = 'x@example.test'`)).rejects.toThrow(/permission denied/);
      await expect(client.query(`DELETE FROM auth_sessions`)).rejects.toThrow(/permission denied/);
      await expect(client.query(`SELECT count(*) FROM journal_lines`)).rejects.toThrow(/permission denied/);
    } finally {
      await client.query(`RESET ROLE`);
      client.release();
    }
  });

  it('refuses the owner as a runtime role', async () => {
    await expect(connect(urlFor(superUrl, DATABASE, OWNER, ownerPassword), 1)).rejects.toThrow(/owns tables/);
  });
});

describe('the application under a plain owner', () => {
  it('finds an identity and its memberships before any tenant is known', async () => {
    const identity = await findIdentity(app.db, a.subject);
    expect(identity?.userId).toBe(a.userId);
    const memberships = await listMemberships(app.db, a.userId);
    expect(memberships.map((m) => m.tenantId)).toEqual([a.ctx.tenantId]);
    const grants = await loadGrants(app.db, a.ctx.tenantId, a.membershipId);
    expect(grants.map((g) => g.propertyId)).toEqual([a.hotel.propertyId]);
  });

  it('runs a session from sign-in to revocation, within its tenant', async () => {
    const deps = { db: app.db, clock: a.hotel.clock };
    const { token } = await createAuthSession(deps, { tenantId: a.ctx.tenantId, userId: a.userId, membershipId: a.membershipId, provider: 'oidc', mfa: true, secret: 's' });
    expect((await findAuthSession(deps, token, 's'))?.tenantId).toBe(a.ctx.tenantId);
    expect(await listUserSessions(b.ctx, a.userId)).toEqual([]);
    expect(await revokeUserSessions(b.ctx, { userId: a.userId, reason: 'x' })).toBe(0);
    expect(await findAuthSession(deps, token, 's')).not.toBeNull();
    expect(await revokeUserSessions(a.ctx, { userId: a.userId, reason: 'x' })).toBe(1);
    expect(await findAuthSession(deps, token, 's')).toBeNull();
  });

  it('routes a public host to its tenant', async () => {
    const host = `plain-${randomUUID().slice(0, 8)}.test`;
    const site = await createSite(a.ctx, { propertyId: a.hotel.propertyId, slug: host.replace(/[^a-z0-9]/g, '-'), merchantRef: `m-${host}`, content: {} });
    await addSiteDomain(a.ctx, { siteId: site.id, host, verified: true });
    await publishSite(a.ctx, { siteId: site.id, version: 1 });
    expect((await resolveSiteHost(app.db, host))?.tenantId).toBe(a.ctx.tenantId);
  });

  it('takes a booking and a payment with the ledger balanced and immutable', async () => {
    const { hotel } = a;
    const r = await createReservation(a.ctx, { propertyId: hotel.propertyId, source: 'phone', guest: { fullName: 'Plain Owner Guest' }, items: [{ productId: hotel.roomTypes.STD!.productId, ratePlanId: hotel.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 2, children: 0 }], idempotencyKey: key() });
    await collectPayment(a.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 100_000, idempotencyKey: key() });
    const balances = await ledgerBalances(a.ctx, hotel.propertyId);
    expect(Object.values(balances).reduce((sum, v) => sum + v, 0)).toBe(0);
    const refused = await withTenant(app.db, a.ctx.tenantId, (tx) => tx.execute(sql`UPDATE journal_lines SET debit_minor = 1`)).catch((err: { cause?: { code?: string } }) => err.cause?.code);
    expect(refused).toBe('42501');
    expect(await withTenant(app.db, b.ctx.tenantId, (tx) => tx.select({ id: schema.reservations.id }).from(schema.reservations))).toEqual([]);
  });

  it('completes a website booking through payment', async () => {
    const { hotel } = b;
    const site = await createSite(b.ctx, { propertyId: hotel.propertyId, slug: `plain-b-${randomUUID().slice(0, 8)}`, merchantRef: `merchant-${randomUUID().slice(0, 8)}`, content: {} });
    const quote = await createQuote(b.ctx, { propertyId: hotel.propertyId, productId: hotel.roomTypes.STD!.productId, ratePlanId: hotel.planId, checkIn: '2026-11-10', checkOut: '2026-11-12', adults: 2, children: 0 });
    const booking = await startDirectBooking(b.ctx, { siteId: site.id, quoteId: quote.id, guest: { fullName: 'Plain Web Guest' }, gateway: new SimulatedPaymentGateway('s') });
    const res = await handlePaymentEvent(b.ctx, { type: 'payment.captured', providerPaymentId: 'pay_plain', providerOrderId: booking.providerOrderId, merchantRef: booking.merchantRef, amountMinor: booking.amountMinor, currency: booking.currency });
    expect(res.outcome).toBe('confirmed');
  });
});
