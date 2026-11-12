import { randomUUID } from 'node:crypto';
import { FixedClock } from '@stayops/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeTestDb, testAdmin, testDb } from '../../../test-support/fixtures';
import { resolveSiteHost } from '../../services/src/access';
import { getToday } from '../../services/src/views';
import { makeCtx } from '../../services/src/access';
import { schema, withTenant, type Database } from '@stayops/db';
import { provisionTenant, readProvisionInput, type ProvisionInput } from '../src/provision';

const clock = new FixedClock(new Date('2026-11-20T06:30:00Z'));
let db: Database;

const ISSUER = 'https://id.example.com/';

/** A hotel described the way an owner would. The rates and tax values here are test inputs, not real ones. */
function hotel(overrides: Partial<ProvisionInput> = {}): ProvisionInput {
  const tag = randomUUID().slice(0, 8);
  return {
    tenantName: `Lakeview Inn ${tag}`,
    property: { name: `Lakeview Inn ${tag}`, legalName: `Lakeview Hospitality LLP ${tag}`, address: '12 Lake Road, Udaipur', businessDate: '2026-11-20' },
    taxRules: [{ category: 'room', label: 'Room GST from the accountant', effectiveFrom: '2026-01-01', inclusive: false, components: [{ code: 'CGST', rateBp: 250 }, { code: 'SGST', rateBp: 250 }] }],
    roomTypes: [
      { code: 'STD', name: 'Standard', description: 'Queen bed', rooms: ['1', '2', '3'], baseOccupancy: 2, maxOccupancy: 3, rateMinor: 250_000 },
      { code: 'DLX', name: 'Deluxe', description: 'King bed', rooms: ['10', '11'], baseOccupancy: 2, maxOccupancy: 3, rateMinor: 400_000 },
    ],
    rateDays: 30,
    owner: { email: `owner-${tag}@lakeview.in`, displayName: 'Owner Name', issuer: ISSUER, subject: `auth0|${tag}` },
    ...overrides,
  };
}

const one = async <T>(sql: string, params: unknown[]): Promise<T> => (await testAdmin().query(sql, params)).rows[0] as T;

beforeAll(async () => {
  db = (await testDb()).db;
});

afterAll(closeTestDb);

describe('provisioning a real hotel', () => {
  it('creates the property, rooms, rates and the given tax rules, and no reservations', async () => {
    const input = hotel();
    const result = await provisionTenant({ db, admin: testAdmin(), clock }, input);
    const today = await getToday(makeCtx({ db, clock }, result.tenantId, 'user:verify'), result.propertyId);
    expect(today.rooms.total).toBe(5);
    expect(today.property).toMatchObject({ currency: 'INR', timezone: 'Asia/Kolkata' });
    const counts = await one<{ rates: number; taxes: number; reservations: number }>(
      `SELECT (SELECT count(*)::int FROM rate_days WHERE property_id = $1) AS rates,
              (SELECT count(*)::int FROM tax_rules WHERE property_id = $1) AS taxes,
              (SELECT count(*)::int FROM reservations WHERE property_id = $1) AS reservations`,
      [result.propertyId],
    );
    expect(counts).toEqual({ rates: 2 * 30, taxes: 1, reservations: 0 });
    const tax = await one<{ components: unknown }>(`SELECT components FROM tax_rules WHERE property_id = $1`, [result.propertyId]);
    expect(tax.components).toEqual(input.taxRules[0]?.components);
  });

  it('makes the owner the only person, linked to the identity provider', async () => {
    const input = hotel();
    const result = await provisionTenant({ db, admin: testAdmin(), clock }, input);
    const owner = await one<{ subject: string; role: string; people: number }>(
      `SELECT u.external_subject AS subject, g.role, (SELECT count(*)::int FROM memberships WHERE tenant_id = $1) AS people
         FROM user_identities u JOIN memberships m ON m.user_id = u.id JOIN property_grants g ON g.membership_id = m.id
        WHERE m.tenant_id = $1`,
      [result.tenantId],
    );
    expect(owner).toEqual({ subject: `oidc|${ISSUER}|${input.owner.subject}`, role: 'owner', people: 1 });
  });

  it('publishes the guest site on the given host when one is asked for', async () => {
    const host = `lakeview-${randomUUID().slice(0, 8)}.example.com`;
    const result = await provisionTenant({ db, admin: testAdmin(), clock }, hotel({ site: { slug: `lakeview-${randomUUID().slice(0, 8)}`, host, content: { heading: 'Lakeview Inn' } } }));
    expect(await resolveSiteHost(db, host)).toMatchObject({ tenantId: result.tenantId, propertyId: result.propertyId });
  });

  it('puts two hotels on one shared booking host at their own paths, and keeps each to its own data', async () => {
    const shared = `book-${randomUUID().slice(0, 8)}.example.com`;
    const a = await provisionTenant({ db, admin: testAdmin(), clock }, hotel({ site: { slug: `alpha-${randomUUID().slice(0, 8)}`, host: `${shared}/alpha`, content: { heading: 'Alpha' } } }));
    const b = await provisionTenant({ db, admin: testAdmin(), clock }, hotel({ site: { slug: `beta-${randomUUID().slice(0, 8)}`, host: `${shared}/beta`, content: { heading: 'Beta' } } }));

    expect(await resolveSiteHost(db, `${shared}/alpha`)).toMatchObject({ tenantId: a.tenantId, propertyId: a.propertyId });
    expect(await resolveSiteHost(db, `${shared}/beta`)).toMatchObject({ tenantId: b.tenantId, propertyId: b.propertyId });

    // Under row security, hotel A's context sees only hotel A, and asking for hotel B's property finds nothing.
    const seen = await withTenant(db, a.tenantId, (tx) => tx.select({ id: schema.properties.id }).from(schema.properties));
    expect(seen.map((p) => p.id)).toEqual([a.propertyId]);
    const rooms = await withTenant(db, a.tenantId, (tx) => tx.select({ id: schema.rooms.id }).from(schema.rooms));
    expect(rooms).toHaveLength(5);
    await expect(getToday(makeCtx({ db, clock }, a.tenantId, 'user:verify'), b.propertyId)).rejects.toThrow();

    // Each owner belongs to their own hotel only.
    const grants = await one<{ a: number; b: number }>(
      `SELECT (SELECT count(*)::int FROM memberships WHERE user_id = $1) AS a, (SELECT count(*)::int FROM memberships WHERE user_id = $2) AS b`,
      [a.ownerUserId, b.ownerUserId],
    );
    expect(grants).toEqual({ a: 1, b: 1 });
  });

  it('sets the hotel’s check-in and check-out times when the file gives them', async () => {
    const input = hotel();
    const result = await provisionTenant({ db, admin: testAdmin(), clock }, { ...input, property: { ...input.property, checkInTime: '12:00', checkOutTime: '11:00' } });
    const times = await one<{ check_in: string; check_out: string }>(`SELECT check_in_time::text AS check_in, check_out_time::text AS check_out FROM properties WHERE id = $1`, [result.propertyId]);
    expect(times).toEqual({ check_in: '12:00:00', check_out: '11:00:00' });
  });

  it('refuses to provision the same hotel twice, and changes nothing the second time', async () => {
    const input = hotel();
    await provisionTenant({ db, admin: testAdmin(), clock }, input);
    await expect(provisionTenant({ db, admin: testAdmin(), clock }, { ...input, owner: { ...input.owner, subject: 'auth0|other' } })).rejects.toThrow(/already exists/);
    const tenants = await one<{ n: number }>(`SELECT count(*)::int AS n FROM tenants WHERE name = $1`, [input.tenantName]);
    expect(tenants.n).toBe(1);
  });
});

describe('reading a hotel file', () => {
  const valid = () => JSON.parse(JSON.stringify(hotel())) as Record<string, unknown>;

  it('accepts a complete hotel', () => {
    expect(readProvisionInput(valid()).roomTypes).toHaveLength(2);
  });

  it('refuses a hotel with no tax rule, since rates come only from configuration', () => {
    expect(() => readProvisionInput({ ...valid(), taxRules: [] })).toThrow(/tax rule/);
  });

  it('refuses a placeholder left in the file', () => {
    const file = valid();
    (file.taxRules as Array<{ components: Array<{ rateBp: unknown }> }>)[0]!.components[0]!.rateBp = 'REPLACE_ME';
    expect(() => readProvisionInput(file)).toThrow(/rateBp/);
  });

  it('refuses synthetic or example data, which must never reach a real database', () => {
    expect(() => readProvisionInput({ ...valid(), tenantName: 'The Saffron Courtyard (synthetic demo)' })).toThrow(/synthetic/);
    expect(() => readProvisionInput({ ...valid(), owner: { ...(valid().owner as object), email: 'demo.owner@example.test' } })).toThrow(/synthetic/);
  });

  it('refuses a check-in or check-out time that is not HH:MM', () => {
    expect(() => readProvisionInput({ ...valid(), property: { ...(valid().property as object), checkInTime: 'noon' } })).toThrow(/checkInTime/);
    expect(() => readProvisionInput({ ...valid(), property: { ...(valid().property as object), checkOutTime: '25:00' } })).toThrow(/checkOutTime/);
  });

  it('refuses a room number used twice', () => {
    const file = valid();
    (file.roomTypes as Array<{ rooms: string[] }>)[1]!.rooms = ['1'];
    expect(() => readProvisionInput(file)).toThrow(/room 1/i);
  });
});
