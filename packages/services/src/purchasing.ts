import { schema, withTenant, type Tx } from '@stayops/db';
import { diffDays, roundHalfUpDiv } from '@stayops/domain';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence, recordCloseInput } from './close-fence';
import { conflict, DomainError, invalid, notFound } from './errors';
import { currencyOf, openShiftFor } from './folio';
import { ACCOUNTS, postJournal } from './ledger';
import { audit, emit, idempotent, rowsOf } from './support';

const MILLI = 1000;
const lineValue = (quantityMilli: number, unitCostMinor: number) => roundHalfUpDiv(quantityMilli * unitCostMinor, MILLI);

export async function addSupplier(ctx: Ctx, input: { propertyId: string; name: string; taxRegistration?: string; phone?: string }): Promise<{ id: string }> {
  if (!input.name.trim()) throw invalid('name_required', 'Enter the supplier name');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx.insert(schema.suppliers).values({ tenantId: ctx.tenantId, ...input }).returning({ id: schema.suppliers.id });
    return { id: row?.id as string };
  });
}

export async function addStockItem(ctx: Ctx, input: { propertyId: string; name: string; unit: string; category?: string; reorderLevelMilli?: number }): Promise<{ id: string }> {
  if (!input.name.trim()) throw invalid('name_required', 'Enter the item name');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx.insert(schema.stockItems).values({ tenantId: ctx.tenantId, ...input }).returning({ id: schema.stockItems.id });
    return { id: row?.id as string };
  });
}

export async function listSuppliers(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, (tx) => tx.select().from(schema.suppliers).where(eq(schema.suppliers.propertyId, propertyId)).orderBy(asc(schema.suppliers.name)));
}

type ManualKind = 'opening' | 'receipt' | 'issue' | 'return' | 'wastage' | 'adjustment';

async function onHand(tx: Tx, ctx: Ctx, itemId: string): Promise<number> {
  const [row] = rowsOf<{ qty: number }>(await tx.execute(sql`SELECT COALESCE(SUM(quantity_milli), 0) AS qty FROM stock_movements WHERE tenant_id = ${ctx.tenantId}::uuid AND item_id = ${itemId}::uuid`));
  return row?.qty ?? 0;
}

async function lockItem(tx: Tx, itemId: string) {
  const [item] = await tx.select().from(schema.stockItems).where(eq(schema.stockItems.id, itemId)).for('update');
  if (!item) throw notFound('Stock item');
  return item;
}

/** Every change to stock is a new row. The balance is only ever the sum of them. */
export async function recordStockMovement(ctx: Ctx, input: { itemId: string; kind: ManualKind; quantityMilli: number; department?: string; reason?: string }): Promise<{ id: string }> {
  if (!Number.isInteger(input.quantityMilli) || input.quantityMilli === 0) throw invalid('invalid_quantity', 'Enter a quantity');
  if (input.kind === 'receipt') throw invalid('use_goods_receipt', 'Stock arrives through a goods receipt, so it stays tied to its purchase order');
  const outward = input.kind === 'issue' || input.kind === 'wastage';
  const inward = input.kind === 'opening' || input.kind === 'return';
  if ((outward && input.quantityMilli > 0) || (inward && input.quantityMilli < 0)) throw invalid('invalid_quantity', `A ${input.kind} moves stock the other way`);
  if (['adjustment', 'wastage', 'opening'].includes(input.kind) && !input.reason?.trim()) throw invalid('reason_required', 'Say why this changed');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const item = await lockItem(tx, input.itemId);
    if ((await onHand(tx, ctx, item.id)) + input.quantityMilli < 0) throw conflict('insufficient_stock', `There is not enough ${item.name} on hand`);
    const [row] = await tx
      .insert(schema.stockMovements)
      .values({ tenantId: ctx.tenantId, propertyId: item.propertyId, itemId: item.id, kind: input.kind, quantityMilli: input.quantityMilli, department: input.department, reason: input.reason, createdBy: ctx.actor, at: ctx.clock.now() })
      .returning({ id: schema.stockMovements.id });
    return { id: row?.id as string };
  });
}

export async function reverseStockMovement(ctx: Ctx, input: { movementId: string; reason: string }): Promise<{ id: string }> {
  if (!input.reason.trim()) throw invalid('reason_required', 'Say why this is being reversed');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [original] = await tx.select().from(schema.stockMovements).where(eq(schema.stockMovements.id, input.movementId));
    if (!original) throw notFound('Stock movement');
    const item = await lockItem(tx, original.itemId);
    const [already] = await tx.select({ id: schema.stockMovements.id }).from(schema.stockMovements).where(eq(schema.stockMovements.reversesMovementId, original.id));
    if (already) throw conflict('already_reversed', 'This movement has already been reversed');
    if ((await onHand(tx, ctx, item.id)) - original.quantityMilli < 0) throw conflict('insufficient_stock', `Reversing this would leave negative ${item.name}`);
    const [row] = await tx
      .insert(schema.stockMovements)
      .values({ tenantId: ctx.tenantId, propertyId: original.propertyId, itemId: original.itemId, kind: 'reversal', quantityMilli: -original.quantityMilli, reason: input.reason, reversesMovementId: original.id, createdBy: ctx.actor, at: ctx.clock.now() })
      .returning({ id: schema.stockMovements.id });
    await audit(tx, ctx, { propertyId: original.propertyId, action: 'stock.reverse', entityType: 'stock_movement', entityId: original.id, reason: input.reason });
    return { id: row?.id as string };
  });
}

export interface StockBalance {
  id: string;
  name: string;
  unit: string;
  category: string;
  onHandMilli: number;
  reorderLevelMilli: number;
  belowReorder: boolean;
}

export async function stockBalances(ctx: Ctx, propertyId: string): Promise<StockBalance[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = rowsOf<{ id: string; name: string; unit: string; category: string; reorder_level_milli: number; qty: number }>(
      await tx.execute(sql`
        SELECT i.id, i.name, i.unit, i.category, i.reorder_level_milli, COALESCE(SUM(m.quantity_milli), 0) AS qty
        FROM stock_items i LEFT JOIN stock_movements m ON m.tenant_id = i.tenant_id AND m.item_id = i.id
        WHERE i.tenant_id = ${ctx.tenantId}::uuid AND i.property_id = ${propertyId}::uuid AND i.active
        GROUP BY i.id ORDER BY i.category, i.name`),
    );
    return rows.map((r) => ({ id: r.id, name: r.name, unit: r.unit, category: r.category, onHandMilli: r.qty, reorderLevelMilli: r.reorder_level_milli, belowReorder: r.reorder_level_milli > 0 && r.qty <= r.reorder_level_milli }));
  });
}

export async function stockHistory(ctx: Ctx, itemId: string) {
  return withTenant(ctx.db, ctx.tenantId, (tx) => tx.select().from(schema.stockMovements).where(eq(schema.stockMovements.itemId, itemId)).orderBy(asc(schema.stockMovements.seq)).limit(500));
}

export interface PurchaseOrderInput {
  propertyId: string;
  supplierId: string;
  lines: Array<{ itemId: string; quantityMilli: number; unitCostMinor: number }>;
  notes?: string;
  idempotencyKey: string;
}

export async function createPurchaseOrder(ctx: Ctx, input: PurchaseOrderInput): Promise<{ id: string; number: string; status: string; totalMinor: number; lineIds: string[] }> {
  if (!input.lines.length) throw invalid('no_lines', 'Add at least one item');
  for (const line of input.lines) {
    if (!Number.isInteger(line.quantityMilli) || line.quantityMilli <= 0 || !Number.isInteger(line.unitCostMinor) || line.unitCostMinor < 0) throw invalid('invalid_line', 'Each line needs a quantity and a price');
  }
  const { idempotencyKey, ...body } = input;
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'purchase_order.create', idempotencyKey, body, async () => {
      const [supplier] = await tx.select().from(schema.suppliers).where(and(eq(schema.suppliers.id, input.supplierId), eq(schema.suppliers.propertyId, input.propertyId)));
      if (!supplier) throw notFound('Supplier');
      const items = await tx.select({ id: schema.stockItems.id }).from(schema.stockItems).where(and(eq(schema.stockItems.propertyId, input.propertyId), sql`${schema.stockItems.id} = ANY(${sql.param(input.lines.map((l) => l.itemId))}::uuid[])`));
      if (input.lines.some((l) => !items.some((i) => i.id === l.itemId))) throw notFound('Stock item');
      const [seq] = rowsOf<{ next_number: number }>(
        await tx.execute(sql`INSERT INTO invoice_sequences (tenant_id, property_id, series, next_number) VALUES (${ctx.tenantId}::uuid, ${input.propertyId}::uuid, 'PO', 2)
          ON CONFLICT (tenant_id, property_id, series) DO UPDATE SET next_number = invoice_sequences.next_number + 1 RETURNING next_number`),
      );
      const number = `PO-${String((seq?.next_number as number) - 1).padStart(6, '0')}`;
      const totalMinor = input.lines.reduce((s, l) => s + lineValue(l.quantityMilli, l.unitCostMinor), 0);
      const [order] = await tx
        .insert(schema.purchaseOrders)
        .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, supplierId: supplier.id, number, status: 'pending_approval', totalMinor, notes: input.notes ?? '', requestedBy: ctx.actor })
        .returning({ id: schema.purchaseOrders.id });
      const id = order?.id as string;
      const lines = await tx.insert(schema.purchaseOrderLines).values(input.lines.map((l) => ({ tenantId: ctx.tenantId, orderId: id, ...l }))).returning({ id: schema.purchaseOrderLines.id });
      await audit(tx, ctx, { propertyId: input.propertyId, action: 'purchase_order.create', entityType: 'purchase_order', entityId: id, summary: { number, totalMinor } });
      return { id, number, status: 'pending_approval', totalMinor, lineIds: lines.map((l) => l.id) };
    }),
  );
}

/** Separation of duties: whoever asked to spend the money does not approve it. */
export async function decidePurchaseOrder(ctx: Ctx, input: { orderId: string; approve: boolean; note?: string }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [order] = await tx.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, input.orderId)).for('update');
    if (!order) throw notFound('Purchase order');
    if (order.status !== 'pending_approval') throw conflict('invalid_state', 'This order has already been decided');
    if (input.approve && order.requestedBy === ctx.actor) throw new DomainError('cannot_approve_own_order', 'Someone other than the requester must approve this order', 403);
    await tx.update(schema.purchaseOrders).set({ status: input.approve ? 'approved' : 'rejected', decidedBy: ctx.actor, version: sql`${schema.purchaseOrders.version} + 1` }).where(eq(schema.purchaseOrders.id, order.id));
    await audit(tx, ctx, { propertyId: order.propertyId, action: input.approve ? 'purchase_order.approve' : 'purchase_order.reject', entityType: 'purchase_order', entityId: order.id, reason: input.note });
  });
}

/** Goods in: stock rises and a liability for goods not yet billed appears. This is not an expense. */
export async function receiveGoods(ctx: Ctx, input: { orderId: string; lines: Array<{ orderLineId: string; quantityMilli: number }>; note?: string; idempotencyKey: string }): Promise<{ id: string }> {
  if (!input.lines.length) throw invalid('no_lines', 'Enter what was received');
  const { idempotencyKey, ...body } = input;
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'goods.receive', idempotencyKey, body, async () => {
      const [peek] = await tx.select({ propertyId: schema.purchaseOrders.propertyId }).from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, input.orderId));
      if (!peek) throw notFound('Purchase order');
      const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
      const [order] = await tx.select().from(schema.purchaseOrders).where(eq(schema.purchaseOrders.id, input.orderId)).for('update');
      if (!order) throw notFound('Purchase order');
      if (order.status !== 'approved') throw conflict('order_not_approved', 'Only an approved order can be received');
      const orderLines = await tx.select().from(schema.purchaseOrderLines).where(eq(schema.purchaseOrderLines.orderId, order.id));
      const received = rowsOf<{ order_line_id: string; qty: number }>(
        await tx.execute(sql`SELECT l.order_line_id, SUM(l.quantity_milli) AS qty FROM goods_receipt_lines l JOIN goods_receipts r ON r.tenant_id = l.tenant_id AND r.id = l.receipt_id
          WHERE r.tenant_id = ${ctx.tenantId}::uuid AND r.order_id = ${order.id}::uuid GROUP BY l.order_line_id`),
      );
      const [receipt] = await tx
        .insert(schema.goodsReceipts)
        .values({ tenantId: ctx.tenantId, propertyId: order.propertyId, orderId: order.id, businessDate, note: input.note ?? '', receivedBy: ctx.actor, receivedAt: ctx.clock.now() })
        .returning({ id: schema.goodsReceipts.id });
      const receiptId = receipt?.id as string;
      let value = 0;
      const thisReceipt = new Map<string, number>();
      for (const line of input.lines) {
        const orderLine = orderLines.find((l) => l.id === line.orderLineId);
        if (!orderLine) throw notFound('Order line');
        if (!Number.isInteger(line.quantityMilli) || line.quantityMilli <= 0) throw invalid('invalid_quantity', 'Enter a received quantity');
        const already = (received.find((r) => r.order_line_id === line.orderLineId)?.qty ?? 0) + (thisReceipt.get(line.orderLineId) ?? 0);
        if (already + line.quantityMilli > orderLine.quantityMilli) throw conflict('over_receipt', 'This is more than was ordered. Raise a new order for the extra.');
        thisReceipt.set(line.orderLineId, (thisReceipt.get(line.orderLineId) ?? 0) + line.quantityMilli);
        await tx.insert(schema.goodsReceiptLines).values({ tenantId: ctx.tenantId, receiptId, orderLineId: line.orderLineId, quantityMilli: line.quantityMilli });
        await lockItem(tx, orderLine.itemId);
        await tx.insert(schema.stockMovements).values({ tenantId: ctx.tenantId, propertyId: order.propertyId, itemId: orderLine.itemId, kind: 'receipt', quantityMilli: line.quantityMilli, unitCostMinor: orderLine.unitCostMinor, sourceType: 'goods_receipt', sourceId: receiptId, createdBy: ctx.actor, at: ctx.clock.now() });
        value += lineValue(line.quantityMilli, orderLine.unitCostMinor);
      }
      // Free goods move stock and owe nobody anything, so they have no entry to post.
      if (value > 0) {
        const journal = await postJournal(tx, ctx, {
          propertyId: order.propertyId,
          postingKey: `goods-receipt:${receiptId}`,
          sourceType: 'goods_receipt',
          sourceId: receiptId,
          serviceDate: businessDate,
          businessDate,
          memo: `Goods received against ${order.number}`,
          currency: await currencyOf(tx, order.propertyId),
          lines: [
            { account: ACCOUNTS.stock, debit: value },
            { account: ACCOUNTS.goodsNotBilled, credit: value },
          ],
        });
        await tx.update(schema.goodsReceipts).set({ journalEntryId: journal.id }).where(eq(schema.goodsReceipts.id, receiptId));
      }
      await recordCloseInput(tx, ctx, { propertyId: order.propertyId, businessDate, sourceType: 'goods_receipt', sourceId: receiptId });
      await emit(tx, ctx, { propertyId: order.propertyId, type: 'stock.received', aggregateId: receiptId, payload: { orderId: order.id } });
      await audit(tx, ctx, { propertyId: order.propertyId, action: 'goods.receive', entityType: 'goods_receipt', entityId: receiptId, summary: { order: order.number, valueMinor: value } });
      return { id: receiptId };
    }),
  );
}

export interface BillInput {
  propertyId: string;
  supplierId: string;
  orderId?: string;
  invoiceNumber: string;
  billDate: string;
  dueDate: string;
  category: string;
  netMinor: number;
  taxMinor: number;
  attachmentRef?: string;
  /** A reason to accept a repeated invoice number that is genuine. */
  confirmDuplicate?: string;
  idempotencyKey: string;
}

/**
 * Against an order it clears goods-not-billed, so receipt and bill never count the purchase twice.
 * Without an order it is a service expense and moves no stock.
 */
export async function recordBill(ctx: Ctx, input: BillInput): Promise<{ id: string }> {
  if (!input.invoiceNumber.trim()) throw invalid('invoice_required', 'Enter the supplier invoice number');
  if (!Number.isInteger(input.netMinor) || input.netMinor <= 0 || !Number.isInteger(input.taxMinor) || input.taxMinor < 0) throw invalid('invalid_amount', 'Enter the bill amount');
  const { idempotencyKey, ...body } = input;
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'bill.record', idempotencyKey, body, async () => {
      const { businessDate } = await closeFence(tx, ctx, input.propertyId);
      const [supplier] = await tx.select().from(schema.suppliers).where(and(eq(schema.suppliers.id, input.supplierId), eq(schema.suppliers.propertyId, input.propertyId))).for('update');
      if (!supplier) throw notFound('Supplier');
      if (input.orderId) {
        const [order] = await tx.select().from(schema.purchaseOrders).where(and(eq(schema.purchaseOrders.id, input.orderId), eq(schema.purchaseOrders.propertyId, input.propertyId)));
        if (!order) throw notFound('Purchase order');
        if (order.status !== 'approved') throw conflict('order_not_approved', 'This order was not approved. Record the bill without it, or raise a new order.');
      }
      const [duplicate] = await tx.select({ id: schema.supplierBills.id }).from(schema.supplierBills).where(and(eq(schema.supplierBills.supplierId, supplier.id), eq(schema.supplierBills.invoiceNumber, input.invoiceNumber.trim())));
      if (duplicate && !input.confirmDuplicate?.trim()) throw conflict('duplicate_invoice', `${supplier.name} already has a bill numbered ${input.invoiceNumber}`, { billId: duplicate.id });

      const billId = crypto.randomUUID();
      const journal = await postJournal(tx, ctx, {
        propertyId: input.propertyId,
        postingKey: `bill:${billId}`,
        sourceType: 'supplier_bill',
        sourceId: billId,
        serviceDate: input.billDate,
        businessDate,
        memo: `${supplier.name} ${input.invoiceNumber}`,
        currency: await currencyOf(tx, input.propertyId),
        lines: [
          { account: input.orderId ? ACCOUNTS.goodsNotBilled : ACCOUNTS.operatingExpense, debit: input.netMinor },
          { account: ACCOUNTS.inputTax, debit: input.taxMinor },
          { account: ACCOUNTS.vendorPayable, credit: input.netMinor + input.taxMinor },
        ],
      });
      await tx.insert(schema.supplierBills).values({
        id: billId,
        tenantId: ctx.tenantId,
        propertyId: input.propertyId,
        supplierId: supplier.id,
        orderId: input.orderId,
        invoiceNumber: input.invoiceNumber.trim(),
        billDate: input.billDate,
        dueDate: input.dueDate,
        category: input.category,
        netMinor: input.netMinor,
        taxMinor: input.taxMinor,
        attachmentRef: input.attachmentRef,
        duplicateOfBillId: duplicate?.id,
        journalEntryId: journal.id,
        businessDate,
        createdBy: ctx.actor,
      });
      await recordCloseInput(tx, ctx, { propertyId: input.propertyId, businessDate, sourceType: 'supplier_bill', sourceId: billId });
      await audit(tx, ctx, { propertyId: input.propertyId, action: 'bill.record', entityType: 'supplier_bill', entityId: billId, summary: { supplier: supplier.name, invoiceNumber: input.invoiceNumber, totalMinor: input.netMinor + input.taxMinor, duplicate: Boolean(duplicate) }, reason: input.confirmDuplicate });
      return { id: billId };
    }),
  );
}

/** Pays down a bill. It clears the payable and never records the expense a second time. */
export async function payBill(ctx: Ctx, input: { billId: string; amountMinor: number; method: 'cash' | 'bank'; reference?: string; idempotencyKey: string }): Promise<{ id: string }> {
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) throw invalid('invalid_amount', 'Enter the amount paid');
  const { idempotencyKey, ...body } = input;
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'bill.pay', idempotencyKey, body, async () => {
      const [peek] = await tx.select({ propertyId: schema.supplierBills.propertyId }).from(schema.supplierBills).where(eq(schema.supplierBills.id, input.billId));
      if (!peek) throw notFound('Bill');
      const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
      // Bills are append-only, so row locks are not available. This serializes payments against one bill.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`bill:${input.billId}`}))`);
      const [bill] = await tx.select().from(schema.supplierBills).where(eq(schema.supplierBills.id, input.billId));
      if (!bill) throw notFound('Bill');
      const [paid] = rowsOf<{ amount: number }>(await tx.execute(sql`SELECT COALESCE(SUM(amount_minor), 0) AS amount FROM bill_payments WHERE tenant_id = ${ctx.tenantId}::uuid AND bill_id = ${bill.id}::uuid`));
      const outstanding = bill.netMinor + bill.taxMinor - (paid?.amount ?? 0);
      if (input.amountMinor > outstanding) throw conflict('payment_exceeds_outstanding', 'This is more than is outstanding on the bill', { outstandingMinor: outstanding });
      const shift = input.method === 'cash' ? await openShiftFor(tx, ctx, bill.propertyId) : undefined;
      if (input.method === 'cash' && !shift) throw invalid('shift_required', 'Open a cash shift before paying from cash');
      const paymentId = crypto.randomUUID();
      const journal = await postJournal(tx, ctx, {
        propertyId: bill.propertyId,
        postingKey: `bill-payment:${paymentId}`,
        sourceType: 'bill_payment',
        sourceId: paymentId,
        serviceDate: businessDate,
        businessDate,
        memo: `Payment of ${bill.invoiceNumber}`,
        currency: await currencyOf(tx, bill.propertyId),
        lines: [
          { account: ACCOUNTS.vendorPayable, debit: input.amountMinor },
          { account: input.method === 'cash' ? ACCOUNTS.cash : ACCOUNTS.bank, credit: input.amountMinor },
        ],
      });
      await tx.insert(schema.billPayments).values({ id: paymentId, tenantId: ctx.tenantId, propertyId: bill.propertyId, billId: bill.id, amountMinor: input.amountMinor, method: input.method, shiftId: shift?.id, reference: input.reference, businessDate, journalEntryId: journal.id, createdBy: ctx.actor });
      await recordCloseInput(tx, ctx, { propertyId: bill.propertyId, businessDate, sourceType: 'bill_payment', sourceId: paymentId });
      await audit(tx, ctx, { propertyId: bill.propertyId, action: 'bill.pay', entityType: 'supplier_bill', entityId: bill.id, summary: { amountMinor: input.amountMinor, method: input.method } });
      return { id: paymentId };
    }),
  );
}

export interface PurchasingException {
  kind: 'billed_not_received' | 'received_not_billed';
  orderId: string;
  orderNumber: string;
  billedMinor: number;
  receivedMinor: number;
}

export async function listPurchasingExceptions(ctx: Ctx, propertyId: string): Promise<PurchasingException[]> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = rowsOf<{ id: string; number: string; billed: number; received: number }>(
      await tx.execute(sql`
        SELECT o.id, o.number,
          (SELECT COALESCE(SUM(b.net_minor), 0) FROM supplier_bills b WHERE b.tenant_id = o.tenant_id AND b.order_id = o.id) AS billed,
          (SELECT COALESCE(SUM(l.quantity_milli * pl.unit_cost_minor) / 1000, 0) FROM goods_receipts r
             JOIN goods_receipt_lines l ON l.tenant_id = r.tenant_id AND l.receipt_id = r.id
             JOIN purchase_order_lines pl ON pl.tenant_id = l.tenant_id AND pl.id = l.order_line_id
           WHERE r.tenant_id = o.tenant_id AND r.order_id = o.id) AS received
        FROM purchase_orders o WHERE o.tenant_id = ${ctx.tenantId}::uuid AND o.property_id = ${propertyId}::uuid AND o.status = 'approved'
        ORDER BY o.created_at`),
    );
    return rows
      .filter((r) => r.billed !== r.received)
      .map((r) => ({ kind: r.billed > r.received ? ('billed_not_received' as const) : ('received_not_billed' as const), orderId: r.id, orderNumber: r.number, billedMinor: r.billed, receivedMinor: Math.round(r.received) }));
  });
}

export async function listPurchaseOrders(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = rowsOf<{ id: string; number: string; status: string; total_minor: number; supplier_id: string; supplier: string; requested_by: string; created_at: string }>(
      await tx.execute(sql`SELECT o.id, o.number, o.status, o.total_minor, o.supplier_id, s.name AS supplier, o.requested_by, o.created_at FROM purchase_orders o JOIN suppliers s ON s.tenant_id = o.tenant_id AND s.id = o.supplier_id
        WHERE o.tenant_id = ${ctx.tenantId}::uuid AND o.property_id = ${propertyId}::uuid ORDER BY o.created_at DESC LIMIT 100`),
    );
    const lines = await tx
      .select({ line: schema.purchaseOrderLines, itemName: schema.stockItems.name, unit: schema.stockItems.unit })
      .from(schema.purchaseOrderLines)
      .innerJoin(schema.stockItems, eq(schema.stockItems.id, schema.purchaseOrderLines.itemId))
      .where(sql`${schema.purchaseOrderLines.orderId} = ANY(${sql.param(rows.map((r) => r.id))}::uuid[])`);
    const received = rowsOf<{ order_line_id: string; qty: number }>(
      await tx.execute(sql`SELECT l.order_line_id, SUM(l.quantity_milli) AS qty FROM goods_receipt_lines l JOIN goods_receipts r ON r.tenant_id = l.tenant_id AND r.id = l.receipt_id
        WHERE r.tenant_id = ${ctx.tenantId}::uuid AND r.property_id = ${propertyId}::uuid GROUP BY l.order_line_id`),
    );
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      status: r.status,
      totalMinor: r.total_minor,
      supplierId: r.supplier_id,
      supplier: r.supplier,
      requestedBy: r.requested_by,
      createdAt: new Date(r.created_at),
      lines: lines
        .filter((l) => l.line.orderId === r.id)
        .map((l) => ({ id: l.line.id, itemName: l.itemName, unit: l.unit, quantityMilli: l.line.quantityMilli, unitCostMinor: l.line.unitCostMinor, receivedMilli: received.find((x) => x.order_line_id === l.line.id)?.qty ?? 0 })),
    }));
  });
}

export interface PayableRow {
  billId: string;
  supplier: string;
  invoiceNumber: string;
  dueDate: string;
  totalMinor: number;
  paidMinor: number;
  outstandingMinor: number;
  daysOverdue: number;
  duplicate: boolean;
}

export async function payablesAging(ctx: Ctx, propertyId: string): Promise<{ rows: PayableRow[]; totals: { notDue: number; d30: number; d60: number; d90: number }; totalMinor: number }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [state] = await tx.select().from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, propertyId));
    const today = state?.businessDate as string;
    const raw = rowsOf<{ id: string; supplier: string; invoice_number: string; due_date: string; total: number; paid: number; duplicate_of_bill_id: string | null }>(
      await tx.execute(sql`
        SELECT b.id, s.name AS supplier, b.invoice_number, b.due_date, b.net_minor + b.tax_minor AS total, b.duplicate_of_bill_id,
          (SELECT COALESCE(SUM(p.amount_minor), 0) FROM bill_payments p WHERE p.tenant_id = b.tenant_id AND p.bill_id = b.id) AS paid
        FROM supplier_bills b JOIN suppliers s ON s.tenant_id = b.tenant_id AND s.id = b.supplier_id
        WHERE b.tenant_id = ${ctx.tenantId}::uuid AND b.property_id = ${propertyId}::uuid ORDER BY b.due_date`),
    );
    const rows: PayableRow[] = raw
      .filter((r) => r.total - r.paid > 0)
      .map((r) => {
        const due = String(r.due_date).slice(0, 10);
        return { billId: r.id, supplier: r.supplier, invoiceNumber: r.invoice_number, dueDate: due, totalMinor: r.total, paidMinor: r.paid, outstandingMinor: r.total - r.paid, daysOverdue: Math.max(0, diffDays(due, today)), duplicate: Boolean(r.duplicate_of_bill_id) };
      });
    const totals = { notDue: 0, d30: 0, d60: 0, d90: 0 };
    for (const r of rows) {
      const bucket = r.daysOverdue === 0 ? 'notDue' : r.daysOverdue <= 30 ? 'd30' : r.daysOverdue <= 60 ? 'd60' : 'd90';
      totals[bucket] += r.outstandingMinor;
    }
    return { rows, totals, totalMinor: rows.reduce((s, r) => s + r.outstandingMinor, 0) };
  });
}
