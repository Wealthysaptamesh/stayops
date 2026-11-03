import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { connect, schema, withTenant, type DbHandle } from '../packages/db/src/index';
import { FixedClock } from '../packages/domain/src/index';
import type { Ctx } from '../packages/services/src/context';
import { addRoomType, createProperty, setRateRange, addTaxRule } from '../packages/services/src/property';
import pg from 'pg';

export const FIXED_NOW = '2026-11-02T06:30:00Z'; // 12:00 IST
export const BUSINESS_DATE = '2026-11-02';

let handle: DbHandle | undefined;
let adminPool: pg.Pool | undefined;

export async function testDb(): Promise<DbHandle> {
  handle ??= await connect(process.env.TEST_DATABASE_URL as string, 24);
  return handle;
}

export function testAdmin(): pg.Pool {
  adminPool ??= new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL, max: 4 });
  return adminPool;
}

export async function closeTestDb(): Promise<void> {
  await handle?.close();
  await adminPool?.end();
  handle = undefined;
  adminPool = undefined;
}

export async function createTenant(name = 'Test Tenant'): Promise<string> {
  const { rows } = await testAdmin().query<{ id: string }>(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [name]);
  return (rows[0] as { id: string }).id;
}

export interface TestHotel {
  ctx: Ctx;
  clock: FixedClock;
  tenantId: string;
  propertyId: string;
  planId: string;
  corporatePlanId: string;
  roomTypes: Record<string, { id: string; productId: string; roomIds: string[] }>;
}

export interface HotelOptions {
  rooms?: Record<string, number>;
  ratesMinor?: Record<string, number>;
  businessDate?: string;
  rateDays?: number;
}

/**
 * A hotel with synthetic tax rates. The rates exist only to exercise arithmetic;
 * they are not statements about current GST law.
 */
export async function makeHotel(opts: HotelOptions = {}): Promise<TestHotel> {
  const { db } = await testDb();
  const clock = new FixedClock(new Date(FIXED_NOW));
  const tenantId = await createTenant();
  const ctx: Ctx = { db, clock, tenantId, actor: 'user:test-manager', correlationId: randomUUID() };
  return buildProperty(ctx, clock, opts);
}

/** A second hotel in the same tenant, for checking that a grant or an ID on one never reaches the other. */
export function makeSister(h: TestHotel, opts: HotelOptions = {}): Promise<TestHotel> {
  return buildProperty(h.ctx, h.clock, opts);
}

export async function buildProperty(ctx: Ctx, clock: FixedClock, opts: HotelOptions): Promise<TestHotel> {
  const { db, tenantId } = ctx;
  const businessDate = opts.businessDate ?? BUSINESS_DATE;
  const propertyId = await createProperty(ctx, { name: 'Test Hotel', legalName: 'Test Hotel Pvt Ltd', businessDate });
  await withTenant(db, tenantId, (tx) => tx.update(schema.properties).set({ linkedInventoryEnabled: true }).where(eq(schema.properties.id, propertyId)));
  await addTaxRule(ctx, {
    propertyId,
    category: 'room',
    label: 'Synthetic test rate',
    effectiveFrom: '2020-01-01',
    inclusive: false,
    components: [
      { code: 'CGST', rateBp: 600 },
      { code: 'SGST', rateBp: 600 },
    ],
  });
  await addTaxRule(ctx, {
    propertyId,
    category: 'addon',
    label: 'Synthetic test rate',
    effectiveFrom: '2020-01-01',
    inclusive: false,
    components: [
      { code: 'CGST', rateBp: 900 },
      { code: 'SGST', rateBp: 900 },
    ],
  });
  const [planId, corporatePlanId] = await withTenant(db, tenantId, async (tx) => {
    const [plan] = await tx
      .insert(schema.ratePlans)
      .values({ tenantId, propertyId, code: 'BAR', name: 'Best Available' })
      .returning({ id: schema.ratePlans.id });
    const [corp] = await tx
      .insert(schema.ratePlans)
      .values({ tenantId, propertyId, code: 'CORP', name: 'Corporate', kind: 'corporate', protected: true })
      .returning({ id: schema.ratePlans.id });
    return [plan?.id as string, corp?.id as string];
  });

  const roomTypes: TestHotel['roomTypes'] = {};
  const spec = opts.rooms ?? { STD: 2 };
  let floor = 1;
  for (const [code, count] of Object.entries(spec)) {
    const created = await addRoomType(ctx, {
      propertyId,
      code,
      name: code,
      rooms: Array.from({ length: count }, (_, i) => `${floor}${String(i + 1).padStart(2, '0')}`),
    });
    roomTypes[code] = created;
    const rate = opts.ratesMinor?.[code] ?? 300_000;
    const days = opts.rateDays ?? 40;
    await setRateRange(ctx, { propertyId, roomTypeId: created.id, ratePlanId: planId, from: businessDate, days, amountMinor: rate });
    await setRateRange(ctx, { propertyId, roomTypeId: created.id, ratePlanId: corporatePlanId, from: businessDate, days, amountMinor: Math.round(rate * 0.8) });
    floor++;
  }
  return { ctx, clock, tenantId, propertyId, planId, corporatePlanId, roomTypes };
}

export function key(): string {
  return randomUUID();
}
