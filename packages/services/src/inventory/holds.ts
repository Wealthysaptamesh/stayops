import { schema, withTenant, type Tx } from '@stayops/db';
import { and, eq, lte } from 'drizzle-orm';
import type { Ctx } from '../context';
import { conflict, invalid, notFound } from '../errors';
import { loadProperty } from '../property';
import { emit } from '../support';
import { allocate, loadProduct, releaseClaims } from './allocator';
import { assertNotEntireOnly } from './linked';

export interface HoldResult {
  id: string;
  expiresAt: Date;
  roomIds: string[];
}

export async function createHoldTx(tx: Tx, ctx: Ctx, input: { quoteId: string; clientKey?: string }): Promise<HoldResult> {
  const [quote] = await tx.select().from(schema.quotes).where(eq(schema.quotes.id, input.quoteId));
  if (!quote) throw notFound('Quote');
  const now = ctx.clock.now();
  if (quote.expiresAt <= now) throw conflict('quote_expired', 'This price has expired. Please search again.');
  const property = await loadProperty(tx, ctx, quote.propertyId);
  const [state] = await tx.select({ businessDate: schema.propertyCloseState.businessDate }).from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, quote.propertyId));
  if (state && quote.checkIn < state.businessDate) throw invalid('invalid_dates', 'This check-in date has passed. Please search again.');
  await assertNotEntireOnly(tx, ctx, quote.propertyId, quote.productId, quote.checkIn, quote.checkOut);
  const expiresAt = new Date(now.getTime() + property.holdTtlMinutes * 60_000);
  const [hold] = await tx
    .insert(schema.inventoryHolds)
    .values({
      tenantId: ctx.tenantId,
      propertyId: quote.propertyId,
      productId: quote.productId,
      quoteId: quote.id,
      fromDate: quote.checkIn,
      toDate: quote.checkOut,
      expiresAt,
      clientKey: input.clientKey,
    })
    .returning({ id: schema.inventoryHolds.id });
  const id = hold?.id as string;
  const product = await loadProduct(tx, ctx, quote.productId);
  const roomIds = await allocate(tx, ctx, {
    propertyId: quote.propertyId,
    product,
    from: quote.checkIn,
    to: quote.checkOut,
    owner: { type: 'hold', id },
  });
  await emit(tx, ctx, { propertyId: quote.propertyId, type: 'inventory.changed', aggregateId: id, payload: { from: quote.checkIn, to: quote.checkOut, productId: quote.productId } });
  return { id, expiresAt, roomIds };
}

/** Holds have a fixed TTL. An open payment page never extends one. */
export async function createHold(ctx: Ctx, input: { quoteId: string }): Promise<HoldResult> {
  return withTenant(ctx.db, ctx.tenantId, (tx) => createHoldTx(tx, ctx, input));
}

/** Frees rooms behind every lapsed hold and republishes those dates, without waiting for another sale to touch them. */
export async function sweepAllExpiredHolds(ctx: Ctx, propertyId: string): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const expired = await tx
      .update(schema.inventoryHolds)
      .set({ status: 'expired' })
      .where(and(eq(schema.inventoryHolds.propertyId, propertyId), eq(schema.inventoryHolds.status, 'active'), lte(schema.inventoryHolds.expiresAt, ctx.clock.now())))
      .returning();
    for (const hold of expired) {
      await releaseClaims(tx, ctx, hold.propertyId, { type: 'hold', id: hold.id });
      await emit(tx, ctx, { propertyId: hold.propertyId, type: 'inventory.changed', aggregateId: hold.id, payload: { from: hold.fromDate, to: hold.toDate, productId: hold.productId } });
    }
    return expired.length;
  });
}

export async function releaseHold(ctx: Ctx, holdId: string): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [hold] = await tx
      .update(schema.inventoryHolds)
      .set({ status: 'released' })
      .where(and(eq(schema.inventoryHolds.id, holdId), eq(schema.inventoryHolds.status, 'active')))
      .returning();
    if (!hold) return;
    await releaseClaims(tx, ctx, hold.propertyId, { type: 'hold', id: hold.id });
    await emit(tx, ctx, { propertyId: hold.propertyId, type: 'inventory.changed', aggregateId: hold.id, payload: { from: hold.fromDate, to: hold.toDate, productId: hold.productId } });
  });
}
