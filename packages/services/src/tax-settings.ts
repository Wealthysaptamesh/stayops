import { schema, withTenant, type Tx } from '@stayops/db';
import type { TaxComponent } from '@stayops/domain';
import { and, eq, gte, isNull, lt, or, sql } from 'drizzle-orm';
import { closeFence } from './close-fence';
import type { Ctx } from './context';
import { invalid, notFound } from './errors';
import { audit } from './support';

/**
 * A property's GST setup: whether it is registered, its GSTIN, and the room tax slabs by nightly tariff. The rates are
 * the owner's configuration, never assumed by code. While the status is unset, room charges are refused.
 */
export type GstStatus = 'unset' | 'registered' | 'not_registered';

/** One slab: room tariffs from `fromMinor` up to, but not including, `belowMinor` (null for no upper limit). */
export interface RoomTaxSlab {
  fromMinor: number;
  belowMinor: number | null;
  /** Total GST in basis points, split equally into CGST and SGST. */
  rateBp: number;
  /** Shown on rules and invoices, for example that input tax credit is not claimed at this rate. */
  note?: string;
}

export interface TaxSettings {
  gstStatus: GstStatus;
  gstin: string | null;
  businessDate: string;
  /** Room slabs in force on the business date. */
  roomSlabs: RoomTaxSlab[];
}

/** 15 characters: state code, PAN, entity number, Z, check character. */
const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** Whether a value has the shape of a GSTIN. It does not prove the registration exists. */
export const isGstin = (value: string) => GSTIN.test(value);

export function validateSlabs(slabs: RoomTaxSlab[]): string | null {
  if (!slabs.length) return 'Add at least one tax rate.';
  if (slabs[0]!.fromMinor !== 0) return 'The first rate must start from ₹0.';
  for (let i = 0; i < slabs.length; i++) {
    const s = slabs[i]!;
    if (!Number.isInteger(s.rateBp) || s.rateBp < 0 || s.rateBp > 10_000) return 'Each rate must be between 0% and 100%.';
    const last = i === slabs.length - 1;
    if (last && s.belowMinor !== null) return 'The last rate must have no upper limit.';
    if (!last && (s.belowMinor === null || s.belowMinor <= s.fromMinor)) return 'Each upper limit must be above where that rate starts.';
    if (!last && slabs[i + 1]!.fromMinor !== s.belowMinor) return 'Rates must follow on with no gap or overlap.';
  }
  return null;
}

/** Total rate split into CGST and SGST halves. Rooms are taxed where the hotel is, so the supply is intra-state. */
function components(rateBp: number): TaxComponent[] {
  const cgst = Math.floor(rateBp / 2);
  return [{ code: 'CGST', rateBp: cgst }, { code: 'SGST', rateBp: rateBp - cgst }];
}

const percent = (bp: number) => `${(bp / 100).toFixed(bp % 100 ? 2 : 0)}%`;

export async function getTaxSettings(ctx: Ctx, propertyId: string): Promise<TaxSettings> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [property] = await tx.select().from(schema.properties).where(eq(schema.properties.id, propertyId));
    if (!property) throw notFound('Property');
    const [state] = await tx.select().from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, propertyId));
    const date = state?.businessDate ?? '';
    const rules = await tx
      .select()
      .from(schema.taxRules)
      .where(and(eq(schema.taxRules.propertyId, propertyId), eq(schema.taxRules.category, 'room'), sql`${schema.taxRules.effectiveFrom} <= ${date}::date`, or(isNull(schema.taxRules.effectiveTo), sql`${schema.taxRules.effectiveTo} > ${date}::date`)));
    const roomSlabs = rules
      .sort((a, b) => a.minRateMinor - b.minRateMinor)
      .map((r) => ({ fromMinor: r.minRateMinor, belowMinor: r.maxRateMinor === null ? null : r.maxRateMinor + 1, rateBp: (r.components as TaxComponent[]).reduce((n, c) => n + c.rateBp, 0), note: r.label }));
    return { gstStatus: property.gstStatus as GstStatus, gstin: property.taxRegistration, businessDate: date, roomSlabs };
  });
}

/**
 * Sets GST from the open business date onwards. Rules already in force end the day before, so nights already priced
 * or posted keep the tax they were given. Nothing posted is rewritten.
 */
export async function setTaxSettings(
  ctx: Ctx,
  input: { propertyId: string; gstStatus: 'registered' | 'not_registered'; gstin?: string | null; roomSlabs?: RoomTaxSlab[] },
): Promise<TaxSettings> {
  const gstin = input.gstin?.trim().toUpperCase() || null;
  if (input.gstStatus === 'registered') {
    if (!gstin || !GSTIN.test(gstin)) throw invalid('gstin_invalid', 'Enter the 15-character GSTIN exactly as on the registration certificate.');
    const problem = validateSlabs(input.roomSlabs ?? []);
    if (problem) throw invalid('tax_slabs_invalid', problem);
  }
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const { businessDate } = await closeFence(tx, ctx, input.propertyId);
    const room = and(eq(schema.taxRules.propertyId, input.propertyId), eq(schema.taxRules.category, 'room'));
    // Rules that started before today end today. Rules set for today or later have not applied to any posted night,
    // and are replaced.
    await tx.update(schema.taxRules).set({ effectiveTo: businessDate }).where(and(room, lt(schema.taxRules.effectiveFrom, businessDate), or(isNull(schema.taxRules.effectiveTo), sql`${schema.taxRules.effectiveTo} > ${businessDate}::date`)));
    await tx.delete(schema.taxRules).where(and(room, gte(schema.taxRules.effectiveFrom, businessDate)));
    const slabs: RoomTaxSlab[] = input.gstStatus === 'registered' ? (input.roomSlabs as RoomTaxSlab[]) : [{ fromMinor: 0, belowMinor: null, rateBp: 0, note: 'Not GST registered' }];
    for (const slab of slabs) {
      await tx.insert(schema.taxRules).values({
        tenantId: ctx.tenantId,
        propertyId: input.propertyId,
        category: 'room',
        label: slab.note?.trim() || `GST ${percent(slab.rateBp)} on room tariff`,
        effectiveFrom: businessDate,
        inclusive: false,
        minRateMinor: slab.fromMinor,
        maxRateMinor: slab.belowMinor === null ? null : slab.belowMinor - 1,
        components: input.gstStatus === 'registered' ? components(slab.rateBp) : [{ code: 'GST', rateBp: 0 }],
        verifiedBy: ctx.actor,
      });
    }
    await tx
      .update(schema.properties)
      .set({ gstStatus: input.gstStatus, ...(input.gstStatus === 'registered' ? { taxRegistration: gstin } : {}) })
      .where(eq(schema.properties.id, input.propertyId));
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'property.tax_settings', entityType: 'property', entityId: input.propertyId, summary: { gstStatus: input.gstStatus, gstin, effectiveFrom: businessDate, slabs } });
  });
  return getTaxSettings(ctx, input.propertyId);
}

/** Room charges are refused until the owner has said whether GST applies, so tax is never zero by accident. */
export async function requireTaxConfigured(tx: Tx, propertyId: string): Promise<void> {
  const [property] = await tx.select({ gstStatus: schema.properties.gstStatus }).from(schema.properties).where(eq(schema.properties.id, propertyId));
  if (property?.gstStatus === 'unset') throw invalid('tax_not_configured', 'Set up GST in Settings, Taxes before room charges can be posted.');
}
