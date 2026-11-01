import { schema, withTenant } from '@stayops/db';
import { diffDays } from '@stayops/domain';
import { and, asc, eq } from 'drizzle-orm';
import type { Ctx } from '../context';
import { DomainError, invalid } from '../errors';
import { getProductAvailability } from '../inventory/availability';
import { loadProduct } from '../inventory/allocator';
import { loadProperty } from '../property';
import { priceStay } from '../quotes';

export interface Offer {
  productId: string;
  ratePlanId: string;
  name: string;
  description: string;
  maxOccupancy: number;
  available: number;
  nights: number;
  netMinor: number;
  taxMinor: number;
  totalMinor: number;
  nightly: Array<{ date: string; netMinor: number; taxMinor: number; grossMinor: number }>;
}

const MAX_STAY_NIGHTS = 30;

/** Read-only search for the public site. Uses the same availability as the desk; a quote is created only on selection. */
export async function searchOffers(ctx: Ctx, input: { propertyId: string; checkIn: string; checkOut: string; adults: number; children: number }): Promise<{ offers: Offer[]; currency: string }> {
  const nights = diffDays(input.checkIn, input.checkOut);
  if (nights <= 0) throw invalid('invalid_dates', 'Check-out must be after check-in');
  if (nights > MAX_STAY_NIGHTS) throw invalid('invalid_dates', `Online bookings are limited to ${MAX_STAY_NIGHTS} nights. Please call the hotel.`);
  const availability = await getProductAvailability(ctx, input.propertyId, input.checkIn, input.checkOut);
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const property = await loadProperty(tx, ctx, input.propertyId);
    const [state] = await tx.select().from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, input.propertyId));
    if (input.checkIn < (state?.businessDate as string)) throw invalid('invalid_dates', 'Check-in cannot be in the past');
    const [plan] = await tx.select().from(schema.ratePlans).where(and(eq(schema.ratePlans.propertyId, input.propertyId), eq(schema.ratePlans.kind, 'public'), eq(schema.ratePlans.active, true))).orderBy(asc(schema.ratePlans.code)).limit(1);
    if (!plan) return { offers: [], currency: property.currency };
    const offers: Offer[] = [];
    for (const a of availability) {
      if (!a.sellable || a.kind !== 'room_type') continue;
      const product = await loadProduct(tx, ctx, a.productId);
      const [type] = await tx.select().from(schema.roomTypes).where(eq(schema.roomTypes.id, product.roomTypeId as string));
      if (!type || input.adults + input.children > type.maxOccupancy) continue;
      try {
        const priced = await priceStay(tx, ctx, { propertyId: input.propertyId, product, ratePlanId: plan.id, checkIn: input.checkIn, checkOut: input.checkOut, adults: input.adults, children: input.children });
        offers.push({
          productId: a.productId,
          ratePlanId: plan.id,
          name: type.name,
          description: type.description,
          maxOccupancy: type.maxOccupancy,
          available: a.unitsAvailable,
          nights,
          netMinor: priced.reduce((s, n) => s + n.netMinor, 0),
          taxMinor: priced.reduce((s, n) => s + n.taxMinor, 0),
          totalMinor: priced.reduce((s, n) => s + n.grossMinor, 0),
          nightly: priced.map((n) => ({ date: n.stayDate, netMinor: n.netMinor, taxMinor: n.taxMinor, grossMinor: n.grossMinor })),
        });
      } catch (err) {
        // A date with no published rate or tax rule is simply not offered online.
        if (!(err instanceof DomainError)) throw err;
      }
    }
    return { offers: offers.sort((x, y) => x.totalMinor - y.totalMinor), currency: property.currency };
  });
}
