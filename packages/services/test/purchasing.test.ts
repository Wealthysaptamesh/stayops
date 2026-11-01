import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import {
  addStockItem,
  addSupplier,
  createPurchaseOrder,
  decidePurchaseOrder,
  listPurchasingExceptions,
  payBill,
  payablesAging,
  receiveGoods,
  recordBill,
  recordStockMovement,
  reverseStockMovement,
  stockBalances,
  stockHistory,
} from '../src/purchasing';
import { ledgerBalances, trialBalance } from '../src/ledger';
import { createProperty } from '../src/property';
import { salesReport } from '../src/reports';

afterAll(closeTestDb);

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

const QTY = 1000; // Thousandths of a unit.

async function setup() {
  const h = await makeHotel();
  const supplier = await addSupplier(h.ctx, { propertyId: h.propertyId, name: 'Linen House' });
  const towels = await addStockItem(h.ctx, { propertyId: h.propertyId, name: 'Bath towel', unit: 'piece', category: 'Linen', reorderLevelMilli: 20 * QTY });
  return { h, supplierId: supplier.id, towels: towels.id };
}

const order = (h: TestHotel, supplierId: string, itemId: string, qty = 10) =>
  createPurchaseOrder(h.ctx, { propertyId: h.propertyId, supplierId, lines: [{ itemId, quantityMilli: qty * QTY, unitCostMinor: 50_000 }], idempotencyKey: key() });

describe('property boundaries', () => {
  it('a purchase order cannot include an item from another hotel in the same group', async () => {
    const { h, supplierId } = await setup();
    const sister = await createProperty(h.ctx, { name: 'Sister hotel', legalName: 'Sister Hotel Pvt Ltd', businessDate: '2026-11-02' });
    const foreign = await addStockItem(h.ctx, { propertyId: sister, name: 'Other towel', unit: 'piece' });
    await expect(code(order(h, supplierId, foreign.id))).resolves.toBe('not_found');
  });
});

describe('profit report', () => {
  it('a service bill counts as an expense, and goods bought for stock do not', async () => {
    const { h, supplierId, towels } = await setup();
    await recordBill(h.ctx, { propertyId: h.propertyId, supplierId, invoiceNumber: 'PEST-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Pest control', netMinor: 150_000, taxMinor: 0, idempotencyKey: key() });
    const o = await order(h, supplierId, towels);
    await decidePurchaseOrder({ ...h.ctx, actor: 'user:approver' }, { orderId: o.id, approve: true });
    await receiveGoods(h.ctx, { orderId: o.id, lines: [{ orderLineId: o.lineIds[0]!, quantityMilli: 10 * QTY }], idempotencyKey: key() });
    await recordBill(h.ctx, { propertyId: h.propertyId, supplierId, orderId: o.id, invoiceNumber: 'LIN-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Linen', netMinor: 500_000, taxMinor: 0, idempotencyKey: key() });
    const r = await salesReport(h.ctx, { propertyId: h.propertyId, from: '2026-11-02', to: '2026-11-03' });
    expect(r.expensesMinor).toBe(150_000);
    expect(r.profitCoverageNote).toMatch(/stock/i);
  });
});

describe('stock', () => {
  it('the balance is the sum of movements, and history explains it', async () => {
    const { h, towels } = await setup();
    await recordStockMovement(h.ctx, { itemId: towels, kind: 'opening', quantityMilli: 30 * QTY, reason: 'Count on go-live' });
    await recordStockMovement(h.ctx, { itemId: towels, kind: 'issue', quantityMilli: -5 * QTY, department: 'Housekeeping' });
    await recordStockMovement(h.ctx, { itemId: towels, kind: 'wastage', quantityMilli: -1 * QTY, reason: 'Torn' });
    const [row] = await stockBalances(h.ctx, h.propertyId);
    expect(row).toMatchObject({ name: 'Bath towel', onHandMilli: 24 * QTY, belowReorder: false });
    expect((await stockHistory(h.ctx, towels)).map((m) => m.kind)).toEqual(['opening', 'issue', 'wastage']);
  });

  it('flags items at or under their reorder level', async () => {
    const { h, towels } = await setup();
    await recordStockMovement(h.ctx, { itemId: towels, kind: 'opening', quantityMilli: 20 * QTY, reason: 'Count' });
    expect((await stockBalances(h.ctx, h.propertyId))[0]!.belowReorder).toBe(true);
  });

  it('a correction is a reversal entry, and the original stays', async () => {
    const { h, towels } = await setup();
    await recordStockMovement(h.ctx, { itemId: towels, kind: 'opening', quantityMilli: 30 * QTY, reason: 'Count' });
    const wrong = await recordStockMovement(h.ctx, { itemId: towels, kind: 'issue', quantityMilli: -5 * QTY });
    await reverseStockMovement(h.ctx, { movementId: wrong.id, reason: 'Issued to the wrong item' });
    expect((await stockBalances(h.ctx, h.propertyId))[0]!.onHandMilli).toBe(30 * QTY);
    expect((await stockHistory(h.ctx, towels)).map((m) => m.kind)).toEqual(['opening', 'issue', 'reversal']);
    await expect(code(reverseStockMovement(h.ctx, { movementId: wrong.id, reason: 'again' }))).resolves.toBe('already_reversed');
  });

  it('movements cannot be edited, even by the owner role', async () => {
    const { h, towels } = await setup();
    const m = await recordStockMovement(h.ctx, { itemId: towels, kind: 'opening', quantityMilli: QTY, reason: 'Count' });
    await expect(testAdmin().query(`UPDATE stock_movements SET quantity_milli = 5 WHERE id = $1`, [m.id])).rejects.toThrow(/append-only/);
  });

  it('refuses to issue more than is on hand, and enforces the direction of each kind', async () => {
    const { h, towels } = await setup();
    await expect(code(recordStockMovement(h.ctx, { itemId: towels, kind: 'issue', quantityMilli: -QTY }))).resolves.toBe('insufficient_stock');
    await expect(code(recordStockMovement(h.ctx, { itemId: towels, kind: 'issue', quantityMilli: QTY }))).resolves.toBe('invalid_quantity');
    await expect(code(recordStockMovement(h.ctx, { itemId: towels, kind: 'receipt', quantityMilli: QTY }))).resolves.toBe('use_goods_receipt');
  });

  it('an adjustment needs a reason', async () => {
    const { h, towels } = await setup();
    await expect(code(recordStockMovement(h.ctx, { itemId: towels, kind: 'adjustment', quantityMilli: QTY }))).resolves.toBe('reason_required');
  });
});

describe('purchase orders', () => {
  it('requires approval, and a person cannot approve their own order', async () => {
    const { h, supplierId, towels } = await setup();
    const po = await order(h, supplierId, towels);
    expect(po.status).toBe('pending_approval');
    await expect(code(receiveGoods(h.ctx, { orderId: po.id, lines: [{ orderLineId: po.lineIds[0] as string, quantityMilli: QTY }], idempotencyKey: key() }))).resolves.toBe('order_not_approved');
    await expect(code(decidePurchaseOrder(h.ctx, { orderId: po.id, approve: true }))).resolves.toBe('cannot_approve_own_order');
    await decidePurchaseOrder({ ...h.ctx, actor: 'user:other-manager' }, { orderId: po.id, approve: true });
  });

  it('numbers orders in sequence and replays safely', async () => {
    const { h, supplierId, towels } = await setup();
    const body = { propertyId: h.propertyId, supplierId, lines: [{ itemId: towels, quantityMilli: QTY, unitCostMinor: 100 }], idempotencyKey: key() };
    const a = await createPurchaseOrder(h.ctx, body);
    const again = await createPurchaseOrder(h.ctx, body);
    const b = await order(h, supplierId, towels);
    expect(again.id).toBe(a.id);
    expect(a.number).toBe('PO-000001');
    expect(b.number).toBe('PO-000002');
  });
});

async function approved(h: TestHotel, supplierId: string, itemId: string, qty = 10) {
  const po = await order(h, supplierId, itemId, qty);
  await decidePurchaseOrder({ ...h.ctx, actor: 'user:approver' }, { orderId: po.id, approve: true });
  return po;
}

describe('goods receipts and bills', () => {
  it('a receipt adds stock and records what is owed, without counting it as an expense', async () => {
    const { h, supplierId, towels } = await setup();
    const po = await approved(h, supplierId, towels);
    await receiveGoods(h.ctx, { orderId: po.id, lines: [{ orderLineId: po.lineIds[0] as string, quantityMilli: 10 * QTY }], idempotencyKey: key() });
    expect((await stockBalances(h.ctx, h.propertyId))[0]!.onHandMilli).toBe(10 * QTY);
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1400']).toBe(500_000);
    expect(ledger['2010']).toBe(-500_000);
    expect(ledger['5100'] ?? 0).toBe(0);
  });

  it('a bill alone does not mean goods were received', async () => {
    const { h, supplierId, towels } = await setup();
    const po = await approved(h, supplierId, towels);
    await recordBill(h.ctx, { propertyId: h.propertyId, supplierId, orderId: po.id, invoiceNumber: 'INV-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Linen', netMinor: 500_000, taxMinor: 0, idempotencyKey: key() });
    expect((await stockBalances(h.ctx, h.propertyId))[0]!.onHandMilli).toBe(0);
    const exceptions = await listPurchasingExceptions(h.ctx, h.propertyId);
    expect(exceptions.find((e) => e.kind === 'billed_not_received')).toMatchObject({ orderId: po.id, billedMinor: 500_000, receivedMinor: 0 });
  });

  it('receipt plus bill does not double-count the purchase', async () => {
    const { h, supplierId, towels } = await setup();
    const po = await approved(h, supplierId, towels);
    await receiveGoods(h.ctx, { orderId: po.id, lines: [{ orderLineId: po.lineIds[0] as string, quantityMilli: 10 * QTY }], idempotencyKey: key() });
    await recordBill(h.ctx, { propertyId: h.propertyId, supplierId, orderId: po.id, invoiceNumber: 'INV-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Linen', netMinor: 500_000, taxMinor: 60_000, idempotencyKey: key() });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1400']).toBe(500_000);
    expect(ledger['2010'] ?? 0).toBe(0);
    expect(ledger['1300']).toBe(60_000);
    expect(ledger['2000']).toBe(-560_000);
    expect(ledger['5100'] ?? 0).toBe(0);
    expect(await listPurchasingExceptions(h.ctx, h.propertyId)).toEqual([]);
    const tb = await trialBalance(h.ctx, h.propertyId);
    expect(tb.totalDebitMinor).toBe(tb.totalCreditMinor);
  });

  it('bill then receipt ends in the same ledger position', async () => {
    const { h, supplierId, towels } = await setup();
    const po = await approved(h, supplierId, towels);
    await recordBill(h.ctx, { propertyId: h.propertyId, supplierId, orderId: po.id, invoiceNumber: 'INV-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Linen', netMinor: 500_000, taxMinor: 60_000, idempotencyKey: key() });
    await receiveGoods(h.ctx, { orderId: po.id, lines: [{ orderLineId: po.lineIds[0] as string, quantityMilli: 10 * QTY }], idempotencyKey: key() });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['1400']).toBe(500_000);
    expect(ledger['2010'] ?? 0).toBe(0);
    expect(ledger['2000']).toBe(-560_000);
  });

  it('a service bill with no order is an expense and moves no stock', async () => {
    const { h, supplierId } = await setup();
    await recordBill(h.ctx, { propertyId: h.propertyId, supplierId, invoiceNumber: 'SVC-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Plumbing', netMinor: 100_000, taxMinor: 0, idempotencyKey: key() });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['5100']).toBe(100_000);
    expect(ledger['2000']).toBe(-100_000);
    expect(await stockBalances(h.ctx, h.propertyId)).toEqual([expect.objectContaining({ onHandMilli: 0 })]);
  });

  it('partial receipts and over-receipt are visible as exceptions', async () => {
    const { h, supplierId, towels } = await setup();
    const po = await approved(h, supplierId, towels);
    await receiveGoods(h.ctx, { orderId: po.id, lines: [{ orderLineId: po.lineIds[0] as string, quantityMilli: 4 * QTY }], idempotencyKey: key() });
    await recordBill(h.ctx, { propertyId: h.propertyId, supplierId, orderId: po.id, invoiceNumber: 'INV-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Linen', netMinor: 500_000, taxMinor: 0, idempotencyKey: key() });
    const [exception] = await listPurchasingExceptions(h.ctx, h.propertyId);
    expect(exception).toMatchObject({ kind: 'billed_not_received', billedMinor: 500_000, receivedMinor: 200_000 });
    await expect(code(receiveGoods(h.ctx, { orderId: po.id, lines: [{ orderLineId: po.lineIds[0] as string, quantityMilli: 7 * QTY }], idempotencyKey: key() }))).resolves.toBe('over_receipt');
  });

  it('a duplicate invoice number for one supplier is flagged, not silently posted twice', async () => {
    const { h, supplierId } = await setup();
    const mk = (k: string) => recordBill(h.ctx, { propertyId: h.propertyId, supplierId, invoiceNumber: 'DUP-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Repairs', netMinor: 100_000, taxMinor: 0, idempotencyKey: k });
    await mk(key());
    await expect(code(mk(key()))).resolves.toBe('duplicate_invoice');
    expect((await ledgerBalances(h.ctx, h.propertyId))['5100']).toBe(100_000);
    await expect(code(recordBill(h.ctx, { propertyId: h.propertyId, supplierId, invoiceNumber: 'DUP-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Repairs', netMinor: 100_000, taxMinor: 0, confirmDuplicate: 'Supplier really reused the number', idempotencyKey: key() }))).resolves.toBe('ok');
  });

  it('the same invoice number from a different supplier is fine', async () => {
    const { h, supplierId } = await setup();
    const other = await addSupplier(h.ctx, { propertyId: h.propertyId, name: 'Other' });
    const mk = (s: string) => recordBill(h.ctx, { propertyId: h.propertyId, supplierId: s, invoiceNumber: 'X-1', billDate: '2026-11-02', dueDate: '2026-11-30', category: 'Repairs', netMinor: 100, taxMinor: 0, idempotencyKey: key() });
    await mk(supplierId);
    await expect(code(mk(other.id))).resolves.toBe('ok');
  });
});

describe('payables', () => {
  async function bill(h: TestHotel, supplierId: string, netMinor = 100_000, dueDate = '2026-11-30') {
    return recordBill(h.ctx, { propertyId: h.propertyId, supplierId, invoiceNumber: `B-${key()}`, billDate: '2026-11-02', dueDate, category: 'Repairs', netMinor, taxMinor: 0, idempotencyKey: key() });
  }

  it('payment reduces what is owed and does not create the expense again', async () => {
    const { h, supplierId } = await setup();
    const b = await bill(h, supplierId);
    await payBill(h.ctx, { billId: b.id, amountMinor: 40_000, method: 'bank', reference: 'NEFT1', idempotencyKey: key() });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger['5100']).toBe(100_000);
    expect(ledger['2000']).toBe(-60_000);
    expect(ledger['1010']).toBe(-40_000);
  });

  it('payment cannot silently exceed what is outstanding', async () => {
    const { h, supplierId } = await setup();
    const b = await bill(h, supplierId);
    await payBill(h.ctx, { billId: b.id, amountMinor: 80_000, method: 'bank', idempotencyKey: key() });
    await expect(code(payBill(h.ctx, { billId: b.id, amountMinor: 20_001, method: 'bank', idempotencyKey: key() }))).resolves.toBe('payment_exceeds_outstanding');
  });

  it('parallel payments cannot together overpay a bill', async () => {
    const { h, supplierId } = await setup();
    const b = await bill(h, supplierId);
    const results = await Promise.all(Array.from({ length: 4 }, () => code(payBill(h.ctx, { billId: b.id, amountMinor: 40_000, method: 'bank', idempotencyKey: key() }))));
    expect(results.filter((r) => r === 'ok')).toHaveLength(2);
    expect((await ledgerBalances(h.ctx, h.propertyId))['2000']).toBe(-20_000);
  });

  it('ages what is unpaid against the due date', async () => {
    const { h, supplierId } = await setup();
    await bill(h, supplierId, 100_000, '2026-11-30');
    await bill(h, supplierId, 200_000, '2026-10-20');
    const aging = await payablesAging(h.ctx, h.propertyId);
    expect(aging.totals).toMatchObject({ notDue: 100_000, d30: 200_000, d60: 0, d90: 0 });
    expect(aging.totalMinor).toBe(300_000);
    expect(aging.rows).toHaveLength(2);
  });
});
