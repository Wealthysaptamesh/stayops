import { schema, withTenant, type Tx } from '@stayops/db';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { closeFence } from '../close-fence';
import type { Ctx } from '../context';
import { conflict, invalid, notFound } from '../errors';
import { audit, emit, rowsOf } from '../support';

/** Most hotels never need linked rooms, so the feature stays out of the way until someone turns it on. */
export async function setLinkedInventoryEnabled(ctx: Ctx, input: { propertyId: string; enabled: boolean }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    if (!input.enabled) {
      const [existing] = await tx.select({ id: schema.sellableProducts.id }).from(schema.sellableProducts).where(and(eq(schema.sellableProducts.propertyId, input.propertyId), eq(schema.sellableProducts.active, true), inArray(schema.sellableProducts.kind, ['fixed_combination', 'buyout']))).limit(1);
      if (existing) throw conflict('linked_products_exist', 'Retire the linked products before turning this off');
    }
    await tx.update(schema.properties).set({ linkedInventoryEnabled: input.enabled }).where(eq(schema.properties.id, input.propertyId));
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'property.linked_inventory', entityType: 'property', entityId: input.propertyId, summary: { enabled: input.enabled } });
  });
}

export async function isLinkedInventoryEnabled(ctx: Ctx, propertyId: string): Promise<boolean> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [property] = await tx.select({ enabled: schema.properties.linkedInventoryEnabled }).from(schema.properties).where(eq(schema.properties.id, propertyId));
    return property?.enabled ?? false;
  });
}

/** A flat set of physical rooms. Recursive dependencies do not exist in this model. */
export async function addLinkedProduct(
  ctx: Ctx,
  input: { propertyId: string; code: string; name: string; kind: 'fixed_combination' | 'buyout'; roomIds: string[] },
): Promise<string> {
  const unique = new Set(input.roomIds);
  if (!input.roomIds.length) throw invalid('invalid_linked_product', 'A linked product needs at least one room');
  if (unique.size !== input.roomIds.length) throw invalid('invalid_linked_product', 'A room can appear only once in a linked product');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [property] = await tx.select({ enabled: schema.properties.linkedInventoryEnabled }).from(schema.properties).where(eq(schema.properties.id, input.propertyId));
    if (!property) throw notFound('Property');
    if (!property.enabled) throw invalid('linked_inventory_off', 'Turn on linked rooms for this hotel first');
    const found = await tx
      .select({ id: schema.rooms.id })
      .from(schema.rooms)
      .where(and(eq(schema.rooms.propertyId, input.propertyId), inArray(schema.rooms.id, input.roomIds)));
    if (found.length !== input.roomIds.length) {
      throw invalid('invalid_linked_product', 'Every room in a linked product must belong to this property');
    }
    const mapped = await tx
      .select({ id: schema.channelMappings.id })
      .from(schema.channelMappings)
      .innerJoin(schema.rooms, eq(schema.rooms.roomTypeId, schema.channelMappings.roomTypeId))
      .where(inArray(schema.rooms.id, input.roomIds))
      .limit(1);
    if (mapped.length) throw invalid('invalid_linked_product', 'One of these rooms is sold through a pooled channel mapping. Remove that mapping first.');
    const [existing] = await tx
      .select({ id: schema.sellableProducts.id })
      .from(schema.sellableProducts)
      .where(and(eq(schema.sellableProducts.propertyId, input.propertyId), eq(schema.sellableProducts.code, input.code)));
    if (existing) throw invalid('invalid_linked_product', `A product with code ${input.code} already exists`);
    const [product] = await tx
      .insert(schema.sellableProducts)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, kind: input.kind, code: input.code, name: input.name })
      .returning({ id: schema.sellableProducts.id });
    const productId = product?.id as string;
    await tx.insert(schema.productResources).values(input.roomIds.map((roomId) => ({ tenantId: ctx.tenantId, productId, roomId })));
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'product.create', entityType: 'sellable_product', entityId: productId, summary: { code: input.code, rooms: input.roomIds.length } });
    return productId;
  });
}

export interface LinkedProductView {
  id: string;
  code: string;
  name: string;
  kind: string;
  rooms: Array<{ id: string; number: string }>;
}

export async function listLinkedProducts(ctx: Ctx, propertyId: string): Promise<LinkedProductView[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const products = await tx
      .select()
      .from(schema.sellableProducts)
      .where(and(eq(schema.sellableProducts.propertyId, propertyId), eq(schema.sellableProducts.active, true), inArray(schema.sellableProducts.kind, ['fixed_combination', 'buyout'])))
      .orderBy(asc(schema.sellableProducts.kind), asc(schema.sellableProducts.code));
    const resources = rowsOf<{ product_id: string; id: string; number: string }>(
      await tx.execute(sql`SELECT pr.product_id, r.id, r.number FROM product_resources pr JOIN rooms r ON r.tenant_id = pr.tenant_id AND r.id = pr.room_id
        WHERE pr.tenant_id = ${ctx.tenantId}::uuid AND r.property_id = ${propertyId}::uuid ORDER BY r.number`),
    );
    return products.map((p) => ({ id: p.id, code: p.code, name: p.name, kind: p.kind, rooms: resources.filter((r) => r.product_id === p.id).map((r) => ({ id: r.id, number: r.number })) }));
  });
}

/** A product is never edited under existing commitments. It can only be retired once nothing depends on it. */
export async function deactivateLinkedProduct(ctx: Ctx, input: { productId: string }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [product] = await tx.select().from(schema.sellableProducts).where(eq(schema.sellableProducts.id, input.productId)).for('update');
    if (!product) throw notFound('Product');
    if (product.kind === 'room_type') throw invalid('invalid_linked_product', 'This is not a linked product');
    const [use] = rowsOf<{ n: number }>(
      await tx.execute(sql`SELECT
        (SELECT count(*) FROM reservation_items WHERE tenant_id = ${ctx.tenantId}::uuid AND product_id = ${product.id}::uuid AND status IN ('held', 'confirmed', 'checked_in'))
        + (SELECT count(*) FROM inventory_holds WHERE tenant_id = ${ctx.tenantId}::uuid AND product_id = ${product.id}::uuid AND status = 'active')
        + (SELECT count(*) FROM sales_restrictions WHERE tenant_id = ${ctx.tenantId}::uuid AND whole_product_id = ${product.id}::uuid AND active) AS n`),
    );
    if ((use?.n ?? 0) > 0) throw conflict('product_in_use', 'Bookings, holds or an Entire Property Only period still use this product');
    await tx.update(schema.sellableProducts).set({ active: false }).where(eq(schema.sellableProducts.id, product.id));
    await audit(tx, ctx, { propertyId: product.propertyId, action: 'product.retire', entityType: 'sellable_product', entityId: product.id, summary: { code: product.code } });
  });
}

/**
 * Stops selling the parts of a whole-property product on these dates. It frees nothing and cancels nobody: rooms
 * already booked stay booked, and they keep the whole property closed until they are gone.
 */
export async function setEntireOnly(ctx: Ctx, input: { propertyId: string; wholeProductId: string; from: string; to: string; reason: string }): Promise<{ id: string; existingBookings: number }> {
  if (input.to <= input.from) throw invalid('invalid_dates', 'The end date must be after the start date');
  if (!input.reason.trim()) throw invalid('reason_required', 'Say why sales are being restricted');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    await closeFence(tx, ctx, input.propertyId);
    const [product] = await tx.select().from(schema.sellableProducts).where(and(eq(schema.sellableProducts.id, input.wholeProductId), eq(schema.sellableProducts.propertyId, input.propertyId)));
    if (!product) throw notFound('Product');
    if (product.kind !== 'buyout') throw invalid('invalid_linked_product', 'Only a whole-property product can be sold on its own');
    const [row] = await tx
      .insert(schema.salesRestrictions)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, wholeProductId: product.id, fromDate: input.from, toDate: input.to, reason: input.reason, createdBy: ctx.actor })
      .returning({ id: schema.salesRestrictions.id });
    const id = row?.id as string;
    const [booked] = rowsOf<{ n: number }>(
      await tx.execute(sql`SELECT count(DISTINCT c.owner_id) AS n FROM room_night_claims c JOIN product_resources pr ON pr.tenant_id = c.tenant_id AND pr.room_id = c.room_id
        WHERE c.tenant_id = ${ctx.tenantId}::uuid AND pr.product_id = ${product.id}::uuid AND c.owner_type = 'reservation_item' AND c.stay_date >= ${input.from}::date AND c.stay_date < ${input.to}::date`),
    );
    await emit(tx, ctx, { propertyId: input.propertyId, type: 'inventory.changed', aggregateId: id, payload: { from: input.from, to: input.to, productId: product.id } });
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'sales.entire_only', entityType: 'sales_restriction', entityId: id, summary: { from: input.from, to: input.to, product: product.code, existingBookings: booked?.n ?? 0 }, reason: input.reason });
    return { id, existingBookings: booked?.n ?? 0 };
  });
}

export async function removeEntireOnly(ctx: Ctx, input: { restrictionId: string; reason: string }): Promise<void> {
  if (!input.reason.trim()) throw invalid('reason_required', 'Say why sales are reopening');
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.salesRestrictions.propertyId }).from(schema.salesRestrictions).where(eq(schema.salesRestrictions.id, input.restrictionId));
    if (!peek) throw notFound('Restriction');
    await closeFence(tx, ctx, peek.propertyId);
    const [row] = await tx.update(schema.salesRestrictions).set({ active: false }).where(and(eq(schema.salesRestrictions.id, input.restrictionId), eq(schema.salesRestrictions.active, true))).returning();
    if (!row) throw conflict('invalid_state', 'This has already been lifted');
    await emit(tx, ctx, { propertyId: row.propertyId, type: 'inventory.changed', aggregateId: row.id, payload: { from: row.fromDate, to: row.toDate, productId: row.wholeProductId } });
    await audit(tx, ctx, { propertyId: row.propertyId, action: 'sales.entire_only_lifted', entityType: 'sales_restriction', entityId: row.id, reason: input.reason });
  });
}

export async function listEntireOnly(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = await tx
      .select({ id: schema.salesRestrictions.id, from: schema.salesRestrictions.fromDate, to: schema.salesRestrictions.toDate, reason: schema.salesRestrictions.reason, productName: schema.sellableProducts.name })
      .from(schema.salesRestrictions)
      .innerJoin(schema.sellableProducts, eq(schema.sellableProducts.id, schema.salesRestrictions.wholeProductId))
      .where(and(eq(schema.salesRestrictions.propertyId, propertyId), eq(schema.salesRestrictions.active, true)))
      .orderBy(asc(schema.salesRestrictions.fromDate));
    return rows;
  });
}

/** New sales only. Commitments that already exist, and bookings a channel has already sold, are never refused here. */
export async function assertNotEntireOnly(tx: Tx, ctx: Ctx, propertyId: string, productId: string, from: string, to: string): Promise<void> {
  const [hit] = rowsOf<{ name: string }>(
    await tx.execute(sql`
      SELECT p.name FROM sales_restrictions s JOIN sellable_products p ON p.tenant_id = s.tenant_id AND p.id = s.whole_product_id
      WHERE s.tenant_id = ${ctx.tenantId}::uuid AND s.property_id = ${propertyId}::uuid AND s.active
        AND s.whole_product_id <> ${productId}::uuid AND s.from_date < ${to}::date AND s.to_date > ${from}::date
        AND EXISTS (
          SELECT 1 FROM product_resources whole
          WHERE whole.tenant_id = s.tenant_id AND whole.product_id = s.whole_product_id AND whole.room_id IN (
            SELECT pr.room_id FROM product_resources pr WHERE pr.tenant_id = s.tenant_id AND pr.product_id = ${productId}::uuid
            UNION
            SELECT r.id FROM rooms r JOIN sellable_products own ON own.tenant_id = r.tenant_id AND own.room_type_id = r.room_type_id
            WHERE r.tenant_id = s.tenant_id AND own.id = ${productId}::uuid AND own.kind = 'room_type'))
      LIMIT 1`),
  );
  if (hit) throw conflict('entire_only', `On these dates this hotel is selling ${hit.name} only`);
}
