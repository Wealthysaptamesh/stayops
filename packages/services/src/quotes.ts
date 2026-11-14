import { schema, withTenant, type Tx } from '@stayops/db';
import { computeTax, eachNight, selectTaxRule, type TaxComponent, type TaxResult, type TaxRule } from '@stayops/domain';
import { and, eq, gte, inArray, lt } from 'drizzle-orm';
import type { Ctx } from './context';
import { invalid, notFound } from './errors';
import { loadProperty } from './property';
import { loadProduct, type ProductInfo } from './inventory/allocator';
import { assertNotEntireOnly } from './inventory/linked';

export interface PricedNight {
  stayDate: string;
  baseMinor: number;
  supplementMinor: number;
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
  tax: TaxResult;
}

export async function loadTaxRules(tx: Tx, ctx: Ctx, propertyId: string): Promise<TaxRule[]> {
  const rows = await tx.select().from(schema.taxRules).where(and(eq(schema.taxRules.tenantId, ctx.tenantId), eq(schema.taxRules.propertyId, propertyId)));
  return rows.map((r) => ({
    id: r.id,
    category: r.category,
    effectiveFrom: r.effectiveFrom,
    effectiveTo: r.effectiveTo,
    inclusive: r.inclusive,
    minRateMinor: r.minRateMinor,
    maxRateMinor: r.maxRateMinor,
    components: r.components as TaxComponent[],
  }));
}

/** A hand-set price a night must be a positive whole number of paise; anything else is refused before pricing. */
export function assertNightlyRate(nightlyRateMinor: number | undefined): void {
  if (nightlyRateMinor === undefined) return;
  if (!Number.isSafeInteger(nightlyRateMinor) || nightlyRateMinor <= 0) throw invalid('invalid_amount', 'The price a night must be a positive whole amount');
}

/**
 * Prices each night from current rates. Linked products price as the sum of their constituent rooms.
 * `nightlyRateMinor`, set by hand for one booking, replaces the rate card and any extra-guest charge for every night:
 * it is the whole room price a night before tax. Tax still comes from the hotel's tax rules. The rate card is untouched.
 */
export async function priceStay(
  tx: Tx,
  ctx: Ctx,
  input: { propertyId: string; product: ProductInfo; ratePlanId: string; checkIn: string; checkOut: string; adults: number; children: number; nights?: string[]; nightlyRateMinor?: number },
): Promise<PricedNight[]> {
  assertNightlyRate(input.nightlyRateMinor);
  const { product } = input;
  const nights = input.nights ?? eachNight(input.checkIn, input.checkOut);
  const typeCounts = new Map<string, number>();
  if (product.kind === 'room_type') {
    typeCounts.set(product.roomTypeId as string, 1);
  } else {
    const rooms = await tx
      .select({ roomTypeId: schema.rooms.roomTypeId })
      .from(schema.rooms)
      .where(inArray(schema.rooms.id, product.requiredRoomIds.length ? product.requiredRoomIds : ['00000000-0000-0000-0000-000000000000']));
    for (const r of rooms) typeCounts.set(r.roomTypeId, (typeCounts.get(r.roomTypeId) ?? 0) + 1);
  }
  const typeIds = [...typeCounts.keys()];
  const roomCount = [...typeCounts.values()].reduce((a, b) => a + b, 0);
  const sorted = [...nights].sort();
  const rates = await tx
    .select()
    .from(schema.rateDays)
    .where(
      and(
        eq(schema.rateDays.ratePlanId, input.ratePlanId),
        inArray(schema.rateDays.roomTypeId, typeIds),
        gte(schema.rateDays.stayDate, sorted[0] as string),
        lt(schema.rateDays.stayDate, input.checkOut > (sorted.at(-1) as string) ? input.checkOut : (sorted.at(-1) as string) + 'z'),
      ),
    );
  const types = await tx.select().from(schema.roomTypes).where(inArray(schema.roomTypes.id, typeIds));
  const supplements = await tx
    .select()
    .from(schema.occupancySupplements)
    .where(and(eq(schema.occupancySupplements.ratePlanId, input.ratePlanId), inArray(schema.occupancySupplements.roomTypeId, typeIds)));

  const maxGuests = types.reduce((s, t) => s + t.maxOccupancy * (typeCounts.get(t.id) ?? 0), 0);
  if (input.adults + input.children > maxGuests) {
    throw invalid('over_capacity', `This room sleeps at most ${maxGuests} guests`);
  }
  const baseGuests = types.reduce((s, t) => s + t.baseOccupancy * (typeCounts.get(t.id) ?? 0), 0);
  const extraAdults = Math.max(0, input.adults - baseGuests);
  const extraChildren = Math.max(0, input.adults + input.children - baseGuests - extraAdults);
  const supplement = supplements[0];
  const custom = input.nightlyRateMinor;
  const supplementMinor = custom !== undefined ? 0 : (supplement?.extraAdultMinor ?? 0) * extraAdults + (supplement?.extraChildMinor ?? 0) * extraChildren;

  const taxRules = await loadTaxRules(tx, ctx, input.propertyId);
  return nights.map((stayDate) => {
    let baseMinor = custom ?? 0;
    if (custom === undefined) {
      for (const [typeId, count] of typeCounts) {
        const rate = rates.find((r) => r.roomTypeId === typeId && r.stayDate === stayDate);
        if (!rate) throw invalid('rate_missing', `No rate is set for ${stayDate}`);
        baseMinor += rate.amountMinor * count;
      }
    }
    const amount = baseMinor + supplementMinor;
    const rule = selectTaxRule(taxRules, 'room', stayDate, Math.round(amount / Math.max(1, roomCount)));
    if (!rule) throw invalid('tax_rule_missing', `No tax rule is configured for room charges on ${stayDate}`);
    const tax = computeTax(amount, rule);
    return { stayDate, baseMinor, supplementMinor, netMinor: tax.netMinor, taxMinor: tax.taxMinor, grossMinor: tax.grossMinor, tax };
  });
}

export interface QuoteResult {
  id: string;
  propertyId: string;
  productId: string;
  ratePlanId: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  /** Set when the price a night was set by hand instead of from the rate card. */
  nightlyRateMinor?: number;
  nights: PricedNight[];
  totalMinor: number;
  currency: string;
  expiresAt: Date;
}

const QUOTE_TTL_MINUTES = 30;

export async function createQuoteTx(
  tx: Tx,
  ctx: Ctx,
  input: { propertyId: string; productId: string; ratePlanId: string; checkIn: string; checkOut: string; adults: number; children: number; nightlyRateMinor?: number },
): Promise<QuoteResult> {
  if (input.checkOut <= input.checkIn) throw invalid('invalid_dates', 'Check-out must be after check-in');
  assertNightlyRate(input.nightlyRateMinor);
  const property = await loadProperty(tx, ctx, input.propertyId);
  const [state] = await tx.select({ businessDate: schema.propertyCloseState.businessDate }).from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, input.propertyId));
  if (state && input.checkIn < state.businessDate) throw invalid('invalid_dates', 'Check-in cannot be before the open business date');
  const [owned] = await tx.select({ id: schema.sellableProducts.id }).from(schema.sellableProducts).where(and(eq(schema.sellableProducts.id, input.productId), eq(schema.sellableProducts.propertyId, input.propertyId)));
  if (!owned) throw notFound('Product');
  const product = await loadProduct(tx, ctx, input.productId);
  const [plan] = await tx.select().from(schema.ratePlans).where(and(eq(schema.ratePlans.id, input.ratePlanId), eq(schema.ratePlans.propertyId, input.propertyId)));
  if (!plan) throw notFound('Rate plan');
  await assertNotEntireOnly(tx, ctx, input.propertyId, input.productId, input.checkIn, input.checkOut);
  const nights = await priceStay(tx, ctx, { ...input, product });
  const totalMinor = nights.reduce((s, n) => s + n.grossMinor, 0);
  const expiresAt = new Date(ctx.clock.now().getTime() + QUOTE_TTL_MINUTES * 60_000);
  const { nightlyRateMinor: _custom, ...stored } = input;
  const [q] = await tx
    .insert(schema.quotes)
    .values({ tenantId: ctx.tenantId, ...stored, breakdown: nights, totalMinor, currency: property.currency, expiresAt })
    .returning({ id: schema.quotes.id });
  return { id: q?.id as string, ...input, nights, totalMinor, currency: property.currency, expiresAt };
}

/** An immutable price. A later rate change cannot alter what this quote promised. */
export async function createQuote(ctx: Ctx, input: Parameters<typeof createQuoteTx>[2]): Promise<QuoteResult> {
  return withTenant(ctx.db, ctx.tenantId, (tx) => createQuoteTx(tx, ctx, input));
}
