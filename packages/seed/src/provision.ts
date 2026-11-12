/**
 * Creates one real hotel from a file its owner fills in. It is meant for a production database, so it writes no
 * reservation, no guest and no synthetic person, it refuses anything that looks like demo data, and every tax rate
 * comes from the file: none is built in. The owner is linked to the identity provider. There is no way yet to add
 * staff from the app; see docs/production/READINESS.md, blocker B5.
 */
import { safeErrorMessage, schema, withTenant, type Database } from '@stayops/db';
import { eq } from 'drizzle-orm';
import type { Clock } from '@stayops/domain';
import * as s from '@stayops/services';
import type pg from 'pg';

export interface ProvisionTaxRule {
  category: 'room' | 'addon';
  label: string;
  effectiveFrom: string;
  inclusive: boolean;
  minRateMinor?: number;
  maxRateMinor?: number;
  components: Array<{ code: string; rateBp: number }>;
}

export interface ProvisionRoomType {
  code: string;
  name: string;
  description: string;
  rooms: string[];
  baseOccupancy: number;
  maxOccupancy: number;
  /** The starting nightly rate in minor units, set for every day in `rateDays`. Revenue changes it afterwards. */
  rateMinor: number;
}

export interface ProvisionInput {
  tenantName: string;
  /** `checkInTime` and `checkOutTime` are HH:MM, local to the hotel. Left out, they stay 14:00 and 11:00. */
  property: { name: string; legalName: string; address: string; businessDate: string; timezone?: string; currency?: string; checkInTime?: string; checkOutTime?: string };
  taxRules: ProvisionTaxRule[];
  roomTypes: ProvisionRoomType[];
  rateDays: number;
  /** `issuer` exactly as the API's OIDC_ISSUER, and `subject` the provider's user ID. */
  owner: { email: string; displayName: string; issuer: string; subject: string };
  site?: { slug: string; host: string; content: Record<string, unknown> };
}

export interface ProvisionResult {
  tenantId: string;
  propertyId: string;
  ownerUserId: string;
  siteId?: string;
}

/** Marks the seed and the test fixtures use. None belongs in a real hotel's records. */
const SYNTHETIC = /synthetic|example\.test|\bdemo[.:]/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function refuseSynthetic(value: unknown, path: string): void {
  if (typeof value === 'string' && SYNTHETIC.test(value)) throw new Error(`${path} looks like synthetic or example data, which must never reach a real database`);
  if (Array.isArray(value)) value.forEach((item, i) => refuseSynthetic(item, `${path}[${i}]`));
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) refuseSynthetic(item, path ? `${path}.${key}` : key);
}

const object = (value: unknown, path: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path} must be an object`);
  return value as Record<string, unknown>;
};
const text = (value: unknown, path: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.includes('REPLACE_ME')) throw new Error(`${path} must be filled in`);
  return value.trim();
};
const whole = (value: unknown, path: string, min = 0): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) throw new Error(`${path} must be a whole number of at least ${min}`);
  return value;
};
const date = (value: unknown, path: string): string => {
  const v = text(value, path);
  if (!DATE.test(v)) throw new Error(`${path} must be a date written YYYY-MM-DD`);
  return v;
};
const clock24 = (value: unknown, path: string): string => {
  const v = text(value, path);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new Error(`${path} must be a time written HH:MM, from 00:00 to 23:59`);
  return v;
};
const list = (value: unknown, path: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`${path} must be a list`);
  return value;
};

/** Checks a hotel file and returns it typed. Throws on the first problem, naming the field. */
export function readProvisionInput(raw: unknown): ProvisionInput {
  refuseSynthetic(raw, '');
  const file = object(raw, 'The file');
  const property = object(file.property, 'property');
  const owner = object(file.owner, 'owner');

  const taxRules = list(file.taxRules, 'taxRules').map((item, i): ProvisionTaxRule => {
    const rule = object(item, `taxRules[${i}]`);
    const category = text(rule.category, `taxRules[${i}].category`);
    if (category !== 'room' && category !== 'addon') throw new Error(`taxRules[${i}].category must be room or addon`);
    if (typeof rule.inclusive !== 'boolean') throw new Error(`taxRules[${i}].inclusive must be true or false`);
    const components = list(rule.components, `taxRules[${i}].components`).map((c, j) => {
      const component = object(c, `taxRules[${i}].components[${j}]`);
      return { code: text(component.code, `taxRules[${i}].components[${j}].code`), rateBp: whole(component.rateBp, `taxRules[${i}].components[${j}].rateBp`) };
    });
    if (!components.length) throw new Error(`taxRules[${i}] needs at least one component`);
    return {
      category,
      label: text(rule.label, `taxRules[${i}].label`),
      effectiveFrom: date(rule.effectiveFrom, `taxRules[${i}].effectiveFrom`),
      inclusive: rule.inclusive,
      ...(rule.minRateMinor === undefined ? {} : { minRateMinor: whole(rule.minRateMinor, `taxRules[${i}].minRateMinor`) }),
      ...(rule.maxRateMinor === undefined ? {} : { maxRateMinor: whole(rule.maxRateMinor, `taxRules[${i}].maxRateMinor`) }),
      components,
    };
  });
  if (!taxRules.some((r) => r.category === 'room')) throw new Error('At least one room tax rule is required. Tax rates come only from configuration, so none is assumed');

  const seen = new Set<string>();
  const roomTypes = list(file.roomTypes, 'roomTypes').map((item, i): ProvisionRoomType => {
    const type = object(item, `roomTypes[${i}]`);
    const rooms = list(type.rooms, `roomTypes[${i}].rooms`).map((r, j) => text(r, `roomTypes[${i}].rooms[${j}]`));
    if (!rooms.length) throw new Error(`roomTypes[${i}] needs at least one room`);
    for (const room of rooms) {
      if (seen.has(room)) throw new Error(`Room ${room} appears twice`);
      seen.add(room);
    }
    const baseOccupancy = whole(type.baseOccupancy, `roomTypes[${i}].baseOccupancy`, 1);
    const maxOccupancy = whole(type.maxOccupancy, `roomTypes[${i}].maxOccupancy`, baseOccupancy);
    return { code: text(type.code, `roomTypes[${i}].code`), name: text(type.name, `roomTypes[${i}].name`), description: typeof type.description === 'string' ? type.description : '', rooms, baseOccupancy, maxOccupancy, rateMinor: whole(type.rateMinor, `roomTypes[${i}].rateMinor`, 1) };
  });
  if (!roomTypes.length) throw new Error('roomTypes needs at least one room type');

  const issuer = text(owner.issuer, 'owner.issuer');
  if (!issuer.startsWith('https://')) throw new Error('owner.issuer must be the https issuer, exactly as OIDC_ISSUER');
  const email = text(owner.email, 'owner.email');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('owner.email must be an email address');

  let site: ProvisionInput['site'];
  if (file.site !== undefined) {
    const raw = object(file.site, 'site');
    site = { slug: text(raw.slug, 'site.slug'), host: text(raw.host, 'site.host').toLowerCase(), content: object(raw.content ?? {}, 'site.content') };
  }

  return {
    tenantName: text(file.tenantName, 'tenantName'),
    property: {
      name: text(property.name, 'property.name'),
      legalName: text(property.legalName, 'property.legalName'),
      address: text(property.address, 'property.address'),
      businessDate: date(property.businessDate, 'property.businessDate'),
      ...(property.timezone === undefined ? {} : { timezone: text(property.timezone, 'property.timezone') }),
      ...(property.currency === undefined ? {} : { currency: text(property.currency, 'property.currency') }),
      ...(property.checkInTime === undefined ? {} : { checkInTime: clock24(property.checkInTime, 'property.checkInTime') }),
      ...(property.checkOutTime === undefined ? {} : { checkOutTime: clock24(property.checkOutTime, 'property.checkOutTime') }),
    },
    taxRules,
    roomTypes,
    rateDays: whole(file.rateDays, 'rateDays', 1),
    owner: { email, displayName: text(owner.displayName, 'owner.displayName'), issuer, subject: text(owner.subject, 'owner.subject') },
    ...(site ? { site } : {}),
  };
}

/** Runs as the database owner for the rows row security keeps from the runtime role, as the seed does. */
export async function provisionTenant(deps: { db: Database; admin: pg.Pool; clock: Clock }, raw: ProvisionInput): Promise<ProvisionResult> {
  const input = readProvisionInput(raw);
  const { admin } = deps;
  // The same form the API looks up at sign-in (externalSubject in apps/api/src/oidc.ts).
  const subject = `oidc|${input.owner.issuer}|${input.owner.subject}`;

  const exists = await admin.query(`SELECT 1 FROM tenants WHERE name = $1`, [input.tenantName]);
  if (exists.rowCount) throw new Error(`A tenant named "${input.tenantName}" already exists. Nothing was changed.`);
  const person = await admin.query(`SELECT 1 FROM user_identities WHERE external_subject = $1 OR lower(email) = lower($2)`, [subject, input.owner.email]);
  if (person.rowCount) throw new Error('That owner already exists, by sign-in or by email. Nothing was changed.');

  const { rows } = await admin.query<{ id: string }>(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [input.tenantName]);
  const tenantId = (rows[0] as { id: string }).id;
  try {
    const ctx = s.makeCtx({ db: deps.db, clock: deps.clock }, tenantId, 'system:provision');
    const { checkInTime, checkOutTime, ...property } = input.property;
    const propertyId = await s.createProperty(ctx, property);
    if (checkInTime || checkOutTime) {
      await withTenant(deps.db, tenantId, (tx) =>
        tx
          .update(schema.properties)
          .set({ ...(checkInTime ? { checkInTime } : {}), ...(checkOutTime ? { checkOutTime } : {}) })
          .where(eq(schema.properties.id, propertyId)),
      );
    }
    for (const rule of input.taxRules) await s.addTaxRule(ctx, { propertyId, ...rule });
    const planId = await withTenant(deps.db, tenantId, async (tx) => {
      const [plan] = await tx.insert(schema.ratePlans).values({ tenantId, propertyId, code: 'BAR', name: 'Best available rate' }).returning({ id: schema.ratePlans.id });
      return plan?.id as string;
    });
    let sortOrder = 0;
    for (const type of input.roomTypes) {
      const created = await s.addRoomType(ctx, { propertyId, code: type.code, name: type.name, description: type.description, rooms: type.rooms, baseOccupancy: type.baseOccupancy, maxOccupancy: type.maxOccupancy, sortOrder: sortOrder++ });
      await s.setRateRange(ctx, { propertyId, roomTypeId: created.id, ratePlanId: planId, from: input.property.businessDate, days: input.rateDays, amountMinor: type.rateMinor });
    }

    const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, $2, $3) RETURNING id`, [subject, input.owner.email, input.owner.displayName]);
    const ownerUserId = (users[0] as { id: string }).id;
    const { rows: members } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [tenantId, ownerUserId]);
    await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, 'owner')`, [tenantId, (members[0] as { id: string }).id, propertyId]);

    let siteId: string | undefined;
    if (input.site) {
      // No payment provider is connected. The merchant is recorded once onboarding is approved.
      const site = await s.createSite(ctx, { propertyId, slug: input.site.slug, merchantRef: 'unassigned', content: input.site.content });
      await s.addSiteDomain(ctx, { siteId: site.id, host: input.site.host, verified: true });
      await s.publishSite(ctx, { siteId: site.id, version: site.version });
      siteId = site.id;
    }
    return { tenantId, propertyId, ownerUserId, ...(siteId ? { siteId } : {}) };
  } catch (err) {
    throw new Error(`Provisioning stopped partway for tenant ${tenantId}. Remove that tenant before trying again. Cause: ${safeErrorMessage(err)}`, { cause: err });
  }
}
