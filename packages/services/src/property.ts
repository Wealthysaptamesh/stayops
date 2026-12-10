import { schema, withTenant, type Tx } from '@stayops/db';
import { addDays, type TaxComponent } from '@stayops/domain';
import { and, eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { notFound } from './errors';

/**
 * Starting chart for the operational subledger. The accountant's approved chart replaces this before production.
 */
export const STANDARD_ACCOUNTS: ReadonlyArray<{ code: string; name: string; type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense' }> = [
  { code: '1000', name: 'Cash on hand', type: 'asset' },
  { code: '1010', name: 'Bank', type: 'asset' },
  { code: '1020', name: 'Gateway clearing', type: 'asset' },
  { code: '1025', name: 'Settlement clearing', type: 'asset' },
  { code: '1100', name: 'Guest receivable', type: 'asset' },
  { code: '1110', name: 'Company and agent receivable', type: 'asset' },
  { code: '1120', name: 'OTA receivable', type: 'asset' },
  { code: '1300', name: 'Input tax credit', type: 'asset' },
  { code: '1400', name: 'Stock on hand', type: 'asset' },
  { code: '2000', name: 'Vendor payable', type: 'liability' },
  { code: '2010', name: 'Goods received, not yet billed', type: 'liability' },
  { code: '2100', name: 'Guest deposits', type: 'liability' },
  { code: '3000', name: 'Opening balance equity', type: 'equity' },
  { code: '4000', name: 'Room revenue', type: 'revenue' },
  { code: '4010', name: 'Add-on revenue', type: 'revenue' },
  { code: '4020', name: 'Cancellation and no-show revenue', type: 'revenue' },
  { code: '5000', name: 'OTA commission', type: 'expense' },
  { code: '5100', name: 'Operating expense', type: 'expense' },
  { code: '5110', name: 'Gateway fees', type: 'expense' },
  { code: '5900', name: 'Cash over and short', type: 'expense' },
];

export async function createProperty(
  ctx: Ctx,
  input: { name: string; legalName: string; businessDate: string; timezone?: string; currency?: string; address?: string; requiresInspection?: boolean },
): Promise<string> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [p] = await tx
      .insert(schema.properties)
      .values({
        tenantId: ctx.tenantId,
        name: input.name,
        legalName: input.legalName,
        timezone: input.timezone ?? 'Asia/Kolkata',
        currency: input.currency ?? 'INR',
        address: input.address ?? '',
        requiresInspection: input.requiresInspection ?? true,
      })
      .returning({ id: schema.properties.id });
    const propertyId = p?.id as string;
    await tx.insert(schema.propertyCloseState).values({ tenantId: ctx.tenantId, propertyId, businessDate: input.businessDate });
    await tx.insert(schema.accounts).values(STANDARD_ACCOUNTS.map((a) => ({ ...a, tenantId: ctx.tenantId, propertyId })));
    return propertyId;
  });
}

export async function addRoomType(
  ctx: Ctx,
  input: { propertyId: string; code: string; name: string; rooms: string[]; description?: string; baseOccupancy?: number; maxOccupancy?: number; sortOrder?: number },
): Promise<{ id: string; productId: string; roomIds: string[] }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [type] = await tx
      .insert(schema.roomTypes)
      .values({
        tenantId: ctx.tenantId,
        propertyId: input.propertyId,
        code: input.code,
        name: input.name,
        description: input.description ?? '',
        baseOccupancy: input.baseOccupancy ?? 2,
        maxOccupancy: input.maxOccupancy ?? 3,
        sortOrder: input.sortOrder ?? 0,
      })
      .returning({ id: schema.roomTypes.id });
    const id = type?.id as string;
    const created = await tx
      .insert(schema.rooms)
      .values(input.rooms.map((number) => ({ tenantId: ctx.tenantId, propertyId: input.propertyId, roomTypeId: id, number })))
      .returning({ id: schema.rooms.id });
    const [product] = await tx
      .insert(schema.sellableProducts)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, kind: 'room_type', roomTypeId: id, code: input.code, name: input.name })
      .returning({ id: schema.sellableProducts.id });
    return { id, productId: product?.id as string, roomIds: created.map((r) => r.id) };
  });
}

export async function setRateRange(
  ctx: Ctx,
  input: { propertyId: string; roomTypeId: string; ratePlanId: string; from: string; days: number; amountMinor: number },
): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const values = Array.from({ length: input.days }, (_, i) => ({
      tenantId: ctx.tenantId,
      propertyId: input.propertyId,
      roomTypeId: input.roomTypeId,
      ratePlanId: input.ratePlanId,
      stayDate: addDays(input.from, i),
      amountMinor: input.amountMinor,
    }));
    await tx
      .insert(schema.rateDays)
      .values(values)
      .onConflictDoUpdate({
        target: [schema.rateDays.tenantId, schema.rateDays.propertyId, schema.rateDays.roomTypeId, schema.rateDays.ratePlanId, schema.rateDays.stayDate],
        set: { amountMinor: input.amountMinor, version: sql`${schema.rateDays.version} + 1`, updatedAt: ctx.clock.now() },
      });
  });
}

export async function addTaxRule(
  ctx: Ctx,
  input: { propertyId: string; category: string; label: string; effectiveFrom: string; effectiveTo?: string; inclusive: boolean; components: TaxComponent[]; minRateMinor?: number; maxRateMinor?: number },
): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await tx.insert(schema.taxRules).values({
      tenantId: ctx.tenantId,
      propertyId: input.propertyId,
      category: input.category,
      label: input.label,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo,
      inclusive: input.inclusive,
      components: input.components,
      minRateMinor: input.minRateMinor ?? 0,
      maxRateMinor: input.maxRateMinor,
    });
    // A room rule decides the GST status of a property that has none yet: a rate above zero means registered.
    if (input.category === 'room') {
      const status = input.components.some((c) => c.rateBp > 0) ? 'registered' : 'not_registered';
      await tx.update(schema.properties).set({ gstStatus: status }).where(and(eq(schema.properties.id, input.propertyId), eq(schema.properties.gstStatus, 'unset')));
    }
  });
}

export async function setOccupancySupplement(
  ctx: Ctx,
  input: { roomTypeId: string; ratePlanId: string; extraAdultMinor: number; extraChildMinor: number },
): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx
      .insert(schema.occupancySupplements)
      .values({ tenantId: ctx.tenantId, ...input })
      .onConflictDoUpdate({
        target: [schema.occupancySupplements.tenantId, schema.occupancySupplements.roomTypeId, schema.occupancySupplements.ratePlanId],
        set: { extraAdultMinor: input.extraAdultMinor, extraChildMinor: input.extraChildMinor },
      }),
  );
}

/** A property outside the current tenant is invisible, so it reports as not found rather than leaking its existence. */
export async function loadProperty(tx: Tx, _ctx: Ctx, propertyId: string) {
  const [p] = await tx.select().from(schema.properties).where(sql`${schema.properties.id} = ${propertyId}`);
  if (!p) throw notFound('Property');
  return p;
}
