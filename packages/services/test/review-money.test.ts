import { afterAll, describe, expect, it } from 'vitest';
import { SimulatedPaymentGateway } from '@stayops/adapters';
import { schema, withTenant } from '@stayops/db';
import { eq } from 'drizzle-orm';
import { closeTestDb, key, makeHotel, testAdmin, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import { correctNightlyRate, issueCreditNote, adjustCharge, reverseCharge } from '../src/adjustments';
import { attendanceSheet, decideCorrection, recordPunch, requestCorrection } from '../src/attendance';
import { getCloseSnapshot, runDayClose } from '../src/day-close';
import { activateConnection, addChannelMapping, createConnection, ingestChannelEvent } from '../src/distribution';
import { createExpense, decideExpense } from '../src/expenses';
import { closeShift, collectPayment, completeRefund, failRefund, getFolio, openShift, postAddon, recordCashDrop, requestRefund, reviewShift } from '../src/folio';
import { createGroupBlock, pickupGroupRoom } from '../src/groups';
import { ACCOUNTS, ledgerBalances } from '../src/ledger';
import { addStockItem, addSupplier, createPurchaseOrder, decidePurchaseOrder, payBill, receiveGoods, recordBill, stockBalances } from '../src/purchasing';
import { salesReport } from '../src/reports';
import { cancelReservation, createReservation, getReservation } from '../src/reservations';
import { openReceivables, recordSettlement } from '../src/settlements';
import { checkIn, checkOut } from '../src/stay';
import { handlePaymentEvent, startDirectBooking } from '../src/website/booking';
import { createQuote } from '../src/quotes';
import { createSite } from '../src/website/sites';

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

const settled = (p: Promise<unknown>) => Promise.race([p.then(() => 'done', () => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))]);

const OPEN = '2026-11-02';
const other = (h: TestHotel) => ({ ...h.ctx, actor: 'user:someone-else' });

const book = (h: TestHotel, checkOutDate = '2026-11-03', extra: Record<string, unknown> = {}) =>
  createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Guest' }, items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: OPEN, checkOut: checkOutDate, adults: 1, children: 0 }], idempotencyKey: key(), ...extra });

const addon = (h: TestHotel, folioId: string, netMinor: number) => postAddon(h.ctx, { folioId, sourceLineId: key(), description: 'Laundry', netMinor, serviceDate: OPEN });

const service = async (h: TestHotel, netMinor: number) => {
  const supplier = await addSupplier(h.ctx, { propertyId: h.propertyId, name: 'Pest Co' });
  return recordBill(h.ctx, { propertyId: h.propertyId, supplierId: supplier.id, invoiceNumber: `INV-${key().slice(0, 6)}`, billDate: OPEN, dueDate: '2026-11-30', category: 'Pest control', netMinor, taxMinor: 0, idempotencyKey: key() });
};

describe('cash in the drawer ties to the ledger', () => {
  it('money leaving the drawer lowers expected cash and the ledger exactly once', async () => {
    const h = await makeHotel();
    const r = await book(h);
    const shift = await openShift(h.ctx, { propertyId: h.propertyId, openingFloatMinor: 500_000 });
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'cash', amountMinor: 100_000, idempotencyKey: key() });
    const expense = await createExpense(h.ctx, { propertyId: h.propertyId, category: 'Supplies', description: 'Bulbs', netMinor: 30_000, paidVia: 'cash' });
    await decideExpense(other(h), { expenseId: expense.id, approve: true });
    const bill = await service(h, 50_000);
    await payBill(h.ctx, { billId: bill.id, amountMinor: 20_000, method: 'cash', idempotencyKey: key() });

    const closed = await closeShift(h.ctx, { shiftId: shift.id, countedMinor: 550_000 });
    expect(closed.varianceMinor).toBe(0);
    await reviewShift(other(h), { shiftId: shift.id, note: '' });
    expect((await ledgerBalances(h.ctx, h.propertyId))[ACCOUNTS.cash]).toBe(50_000);
  });

  it('cash cannot be spent without an open shift to take it from', async () => {
    const h = await makeHotel();
    await expect(code(createExpense(h.ctx, { propertyId: h.propertyId, category: 'Supplies', description: 'Bulbs', netMinor: 30_000, paidVia: 'cash' }))).resolves.toBe('shift_required');
    const bill = await service(h, 50_000);
    await expect(code(payBill(h.ctx, { billId: bill.id, amountMinor: 20_000, method: 'cash', idempotencyKey: key() }))).resolves.toBe('shift_required');
    await expect(code(payBill(h.ctx, { billId: bill.id, amountMinor: 20_000, method: 'bank', idempotencyKey: key() }))).resolves.toBe('ok');
  });

  it('a payout needs a reason and reaches the ledger; a safe drop does not', async () => {
    const h = await makeHotel();
    const shift = await openShift(h.ctx, { propertyId: h.propertyId, openingFloatMinor: 500_000 });
    await expect(code(recordCashDrop(h.ctx, { shiftId: shift.id, amountMinor: 10_000, kind: 'payout' }))).resolves.toBe('reason_required');
    await recordCashDrop(h.ctx, { shiftId: shift.id, amountMinor: 10_000, kind: 'payout', note: 'Courier' });
    await recordCashDrop(h.ctx, { shiftId: shift.id, amountMinor: 100_000, note: 'Safe drop' });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger[ACCOUNTS.cash]).toBe(-10_000);
    expect(ledger[ACCOUNTS.operatingExpense]).toBe(10_000);
    const closed = await closeShift(h.ctx, { shiftId: shift.id, countedMinor: 390_000 });
    expect(closed.varianceMinor).toBe(0);
  });

  it('only the cashier or a reviewer can move cash on, or close, a shift', async () => {
    const h = await makeHotel();
    const shift = await openShift(h.ctx, { propertyId: h.propertyId, openingFloatMinor: 500_000 });
    await expect(code(recordCashDrop(other(h), { shiftId: shift.id, amountMinor: 1_000 }))).resolves.toBe('not_your_shift');
    await expect(code(closeShift(other(h), { shiftId: shift.id, countedMinor: 500_000 }))).resolves.toBe('not_your_shift');
    await expect(code(closeShift(other(h), { shiftId: shift.id, countedMinor: 500_000, canManageOthers: true }))).resolves.toBe('ok');
  });

  it('a bill cannot go on account with nobody to owe it', async () => {
    const h = await makeHotel();
    await expect(code(book(h, '2026-11-03', { payerType: 'company' }))).resolves.toBe('company_required');
    await expect(code(book(h, '2026-11-03', { payerType: 'agent' }))).resolves.toBe('company_required');
    await expect(code(book(h, '2026-11-03', { payerType: 'ota' }))).resolves.toBe('ota_requires_channel');
  });
});

describe('refunds and allocations leave the right balance', () => {
  it('money reserved for a pending refund does not settle a bill', async () => {
    const h = await makeHotel();
    const r = await book(h);
    const { paymentId } = await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 336_000, idempotencyKey: key() });
    const refund = await requestRefund(h.ctx, { paymentId, amountMinor: 100_000, reason: 'Overpaid' });
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    const inHouse = await getReservation(h.ctx, r.reservationId);
    await expect(code(checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: inHouse.version, disposition: 'settled', departure: '2026-11-03' }))).resolves.toBe('balance_due');
    await failRefund(h.ctx, { refundId: refund.id, error: 'Guest asked to keep it on the bill' });
    await expect(code(checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: inHouse.version, disposition: 'settled', departure: '2026-11-03' }))).resolves.toBe('ok');
  });

  it('reversing an unpaid charge frees no money from a paid one', async () => {
    const h = await makeHotel();
    const r = await book(h);
    await addon(h, r.folioId, 100_000);
    h.clock.set('2026-11-02T07:00:00Z');
    const b = await addon(h, r.folioId, 50_000);
    h.clock.set('2026-11-02T07:30:00Z');
    const { paymentId } = await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 118_000, idempotencyKey: key() });
    h.clock.set('2026-11-02T08:00:00Z');
    await reverseCharge(h.ctx, { chargeId: b.chargeId!, reason: 'Wrong room' });
    const f = await getFolio(h.ctx, r.folioId);
    expect(f.balanceMinor).toBe(0);
    expect(f.unallocatedMinor).toBe(0);
    await expect(code(requestRefund(h.ctx, { paymentId, amountMinor: 59_000, reason: 'Refund' }))).resolves.toBe('refund_exceeds_credit');
    // The reversal nets against the unpaid charge, so the paid charge's allocation never moved.
    const { rows } = await testAdmin().query(`SELECT 1 FROM payment_allocations WHERE payment_id = $1`, [paymentId]);
    expect(rows).toHaveLength(1);
  });

  it('reversing a paid charge does free its money', async () => {
    const h = await makeHotel();
    const r = await book(h);
    const a = await addon(h, r.folioId, 100_000);
    const { paymentId } = await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 118_000, idempotencyKey: key() });
    await reverseCharge(h.ctx, { chargeId: a.chargeId!, reason: 'Wrong room' });
    expect((await getFolio(h.ctx, r.folioId)).unallocatedMinor).toBe(118_000);
    await expect(code(requestRefund(h.ctx, { paymentId, amountMinor: 118_000, reason: 'Refund' }))).resolves.toBe('ok');
  });

  it('two refunds of a stranded payment cannot both reserve it', async () => {
    const h = await makeHotel({ rooms: { STD: 2 } });
    const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `s-${h.tenantId.slice(0, 8)}`, merchantRef: `m-${h.tenantId.slice(0, 8)}`, content: {} });
    const quote = await createQuote(h.ctx, { propertyId: h.propertyId, productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: OPEN, checkOut: '2026-11-03', adults: 1, children: 0 });
    const b = await startDirectBooking(h.ctx, { siteId: site.id, quoteId: quote.id, guest: { fullName: 'Web' }, gateway: new SimulatedPaymentGateway('s') });
    await testAdmin().query(`UPDATE property_close_state SET business_date = '2026-11-03' WHERE property_id = $1`, [h.propertyId]);
    await handlePaymentEvent(h.ctx, { type: 'payment.captured', providerPaymentId: 'stranded', providerOrderId: b.providerOrderId, merchantRef: b.merchantRef, amountMinor: b.amountMinor, currency: b.currency });
    const { rows } = await testAdmin().query<{ payment_id: string; id: string }>(`SELECT r.id, r.payment_id FROM refunds r WHERE r.property_id = $1`, [h.propertyId]);
    await failRefund(h.ctx, { refundId: rows[0]!.id, error: 'Retry through another route' });
    const paymentId = rows[0]!.payment_id;
    // A stranded payment has no bill to lock, so requests must queue on the payment itself.
    const holder = await testAdmin().connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`refund:${paymentId}`]);
    const first = code(requestRefund(h.ctx, { paymentId, amountMinor: b.amountMinor, reason: 'Stranded' }));
    await expect(settled(first)).resolves.toBe('waiting');
    await holder.query('COMMIT');
    holder.release();
    const second = code(requestRefund(h.ctx, { paymentId, amountMinor: b.amountMinor, reason: 'Stranded' }));
    expect([await first, await second].sort()).toEqual(['ok', 'refund_exceeds_credit']);
  });

  it('completing a refund waits for whoever holds the bill', async () => {
    const h = await makeHotel();
    const r = await book(h);
    const { paymentId } = await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 50_000, idempotencyKey: key() });
    const refund = await requestRefund(h.ctx, { paymentId, amountMinor: 50_000, reason: 'Overpaid' });
    const holder = await testAdmin().connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM folios WHERE id = $1 FOR UPDATE', [r.folioId]);
    const pending = completeRefund(h.ctx, { refundId: refund.id });
    await expect(settled(pending)).resolves.toBe('waiting');
    await holder.query('COMMIT');
    holder.release();
    await pending;
  });
});

async function otaOwed(h: TestHotel, externalRef = 'OTA-1') {
  const c = await createConnection(h.ctx, { propertyId: h.propertyId, provider: 'simulator', displayName: 'Sim' });
  await addChannelMapping(h.ctx, { connectionId: c.id, roomTypeId: h.roomTypes.STD!.id, ratePlanId: h.planId, productId: h.roomTypes.STD!.productId, externalRoomId: 'R', externalRateId: 'P' });
  await activateConnection(h.ctx, c.id);
  await ingestChannelEvent(h.ctx, { connectionId: c.id, eventKey: key(), externalReservationId: externalRef, sourceRevision: 1, kind: 'new', stay: { externalRoomId: 'R', externalRateId: 'P', checkIn: OPEN, checkOut: '2026-11-03', adults: 1, children: 0, guestName: 'OTA Guest', nightlyMinor: 1_000_000 } });
  const [row] = await withTenant(h.ctx.db, h.tenantId, (tx) => tx.select().from(schema.reservations).where(eq(schema.reservations.externalRef, externalRef)));
  await checkIn(h.ctx, { reservationId: row!.id, expectedVersion: row!.version, canOverride: false });
  const inHouse = await getReservation(h.ctx, row!.id);
  await checkOut(h.ctx, { reservationId: row!.id, expectedVersion: inHouse.version, disposition: 'transfer_to_ar', departure: '2026-11-03' });
  const [owed] = await openReceivables(h.ctx, { propertyId: h.propertyId, payerType: 'ota' });
  return owed!;
}

const settle = (h: TestHotel, owed: { folioId: string; balanceMinor: number }, commissionMinor: number) =>
  recordSettlement(h.ctx, { propertyId: h.propertyId, payerType: 'ota', payerName: 'Simulated OTA', reference: `R-${key().slice(0, 6)}`, receivedMinor: owed.balanceMinor - commissionMinor, commissionMinor, receivedOn: OPEN, matches: [{ folioId: owed.folioId, amountMinor: owed.balanceMinor }], idempotencyKey: key() });

describe('reports count what actually happened', () => {
  it('collections show what arrived, and commission reaches expenses and profit', async () => {
    const h = await makeHotel();
    const owed = await otaOwed(h);
    await settle(h, owed, 150_000);
    const r = await salesReport(h.ctx, { propertyId: h.propertyId, from: OPEN, to: '2026-11-03' });
    expect(r.collectionsNetMinor).toBe(owed.balanceMinor - 150_000);
    expect(r.commissionsMinor).toBe(150_000);
    expect(r.expensesMinor).toBe(150_000);
    await runDayClose(h.ctx, { propertyId: h.propertyId, businessDate: OPEN, waivers: {} });
    const snapshot = await getCloseSnapshot(h.ctx, h.propertyId, OPEN);
    expect(snapshot.collectionsNetMinor).toBe(owed.balanceMinor - 150_000);
  });

  it('refunding settlement money takes it from the bank, not the clearing account', async () => {
    const h = await makeHotel();
    const owed = await otaOwed(h);
    await settle(h, owed, 0);
    const f = await getFolio(h.ctx, owed.folioId);
    await issueCreditNote(h.ctx, { invoiceId: f.invoices[0]!.id, netMinor: 100_000, reason: 'Goodwill', idempotencyKey: key() });
    const refund = await requestRefund(h.ctx, { paymentId: f.payments[0]!.id, amountMinor: 112_000, reason: 'Goodwill' });
    await completeRefund(h.ctx, { refundId: refund.id });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger[ACCOUNTS.settlementClearing] ?? 0).toBe(0);
    expect(ledger[ACCOUNTS.bank]).toBe(owed.balanceMinor - 112_000);
  });
});

describe('corrections', () => {
  const finalBill = async (h: TestHotel) => {
    const r = await book(h);
    await addon(h, r.folioId, 100_000);
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 336_000 + 118_000, idempotencyKey: key() });
    const inHouse = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: inHouse.version, disposition: 'settled', departure: '2026-11-03' });
    return getFolio(h.ctx, r.folioId);
  };

  it('a credit bigger than one charge splits across charges, each at its own account and tax', async () => {
    const h = await makeHotel();
    const f = await finalBill(h);
    const note = await issueCreditNote(h.ctx, { invoiceId: f.invoices[0]!.id, netMinor: 350_000, reason: 'Goodwill', idempotencyKey: key() });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger[ACCOUNTS.roomRevenue]).toBe(0);
    expect(ledger[ACCOUNTS.addonRevenue]).toBe(-50_000);
    const after = await getFolio(h.ctx, f.id);
    const invoice = after.invoices.find((i) => i.id === note.id)!;
    expect(invoice.snapshot).toMatchObject({ netMinor: 350_000, taxMinor: 36_000 + 9_000 });
  });

  it('a credit can name the charge it is for', async () => {
    const h = await makeHotel();
    const f = await finalBill(h);
    const laundry = f.charges.find((c) => c.kind === 'addon')!;
    await issueCreditNote(h.ctx, { invoiceId: f.invoices[0]!.id, chargeId: laundry.id, netMinor: 40_000, reason: 'Stain', idempotencyKey: key() });
    const ledger = await ledgerBalances(h.ctx, h.propertyId);
    expect(ledger[ACCOUNTS.addonRevenue]).toBe(-60_000);
    expect(ledger[ACCOUNTS.roomRevenue]).toBe(-300_000);
  });

  it('a charge reversed, adjusted back up and reversed again ends at zero', async () => {
    const h = await makeHotel();
    const r = await book(h);
    const a = await addon(h, r.folioId, 100_000);
    await reverseCharge(h.ctx, { chargeId: a.chargeId!, reason: 'Wrong' });
    await adjustCharge(h.ctx, { chargeId: a.chargeId!, deltaNetMinor: 40_000, reason: 'Partly right', idempotencyKey: key() });
    await reverseCharge(h.ctx, { chargeId: a.chargeId!, reason: 'Wrong after all' });
    expect((await getFolio(h.ctx, r.folioId)).charges.reduce((s, c) => s + c.netMinor, 0)).toBe(0);
  });

  it('a rate correction waits for whoever holds the bill before touching the night', async () => {
    const h = await makeHotel();
    const r = await book(h);
    const holder = await testAdmin().connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM folios WHERE id = $1 FOR UPDATE', [r.folioId]);
    const pending = correctNightlyRate(h.ctx, { itemId: r.itemIds[0]!, serviceDate: OPEN, netMinor: 250_000, reason: 'Agreed rate' });
    await expect(settled(pending)).resolves.toBe('waiting');
    await expect(testAdmin().query(`SELECT 1 FROM charge_schedule_lines WHERE item_id = $1 FOR UPDATE NOWAIT`, [r.itemIds[0]])).resolves.toBeDefined();
    await holder.query('COMMIT');
    holder.release();
    await pending;
  });
});

describe('purchasing edge cases', () => {
  const approved = async (h: TestHotel, unitCostMinor = 50_000) => {
    const supplier = await addSupplier(h.ctx, { propertyId: h.propertyId, name: 'Linen' });
    const item = await addStockItem(h.ctx, { propertyId: h.propertyId, name: 'Towel', unit: 'piece' });
    const order = await createPurchaseOrder(h.ctx, { propertyId: h.propertyId, supplierId: supplier.id, lines: [{ itemId: item.id, quantityMilli: 10_000, unitCostMinor }], idempotencyKey: key() });
    await decidePurchaseOrder(other(h), { orderId: order.id, approve: true });
    return { supplier, item, order };
  };

  it('the same line sent twice in one receipt cannot exceed the order', async () => {
    const h = await makeHotel();
    const { order } = await approved(h);
    const line = { orderLineId: order.lineIds[0]!, quantityMilli: 6_000 };
    await expect(code(receiveGoods(h.ctx, { orderId: order.id, lines: [line, line], idempotencyKey: key() }))).resolves.toBe('over_receipt');
  });

  it('a bill cannot be recorded against an order that was rejected', async () => {
    const h = await makeHotel();
    const supplier = await addSupplier(h.ctx, { propertyId: h.propertyId, name: 'Linen' });
    const item = await addStockItem(h.ctx, { propertyId: h.propertyId, name: 'Towel', unit: 'piece' });
    const order = await createPurchaseOrder(h.ctx, { propertyId: h.propertyId, supplierId: supplier.id, lines: [{ itemId: item.id, quantityMilli: 1_000, unitCostMinor: 100 }], idempotencyKey: key() });
    await decidePurchaseOrder(other(h), { orderId: order.id, approve: false });
    await expect(code(recordBill(h.ctx, { propertyId: h.propertyId, supplierId: supplier.id, orderId: order.id, invoiceNumber: 'X-1', billDate: OPEN, dueDate: '2026-11-30', category: 'Linen', netMinor: 100, taxMinor: 0, idempotencyKey: key() }))).resolves.toBe('order_not_approved');
  });

  it('free goods can be received', async () => {
    const h = await makeHotel();
    const { order } = await approved(h, 0);
    await receiveGoods(h.ctx, { orderId: order.id, lines: [{ orderLineId: order.lineIds[0]!, quantityMilli: 10_000 }], idempotencyKey: key() });
    expect((await stockBalances(h.ctx, h.propertyId))[0]!.onHandMilli).toBe(10_000);
  });
});

describe('attendance record', () => {
  const member = async (h: TestHotel) => {
    const admin = testAdmin();
    const { rows: users } = await admin.query<{ id: string }>(`INSERT INTO user_identities (external_subject, email, display_name) VALUES ($1, 'a@example.test', 'Staff') RETURNING id`, [`test:${key()}`]);
    const { rows: m } = await admin.query<{ id: string }>(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2) RETURNING id`, [h.tenantId, users[0]!.id]);
    await admin.query(`INSERT INTO property_grants (tenant_id, membership_id, property_id, role) VALUES ($1, $2, $3, 'staff')`, [h.tenantId, m[0]!.id, h.propertyId]);
    return m[0]!.id;
  };
  const sheet = (h: TestHotel) => attendanceSheet(h.ctx, { propertyId: h.propertyId, from: OPEN, to: '2026-11-03' });

  it('when a punch was corrected twice, the correction approved last stands', async () => {
    const h = await makeHotel();
    const m = await member(h);
    h.clock.set('2026-11-02T03:30:00Z');
    const punch = await recordPunch(h.ctx, { propertyId: h.propertyId, membershipId: m, action: 'in', source: 'self' });
    const first = await requestCorrection(h.ctx, { propertyId: h.propertyId, membershipId: m, punchId: punch.id, action: 'in', correctedAt: new Date('2026-11-02T03:00:00Z'), reason: 'One' });
    const second = await requestCorrection(h.ctx, { propertyId: h.propertyId, membershipId: m, punchId: punch.id, action: 'in', correctedAt: new Date('2026-11-02T02:45:00Z'), reason: 'Two' });
    h.clock.set('2026-11-02T05:00:00Z');
    await decideCorrection(h.ctx, { correctionId: second.id, approve: true });
    h.clock.set('2026-11-02T05:10:00Z');
    await decideCorrection(h.ctx, { correctionId: first.id, approve: true });
    expect((await sheet(h))[0]!.firstIn?.toISOString()).toBe('2026-11-02T03:00:00.000Z');
  });

  it('a day with a missing punch reports no hours rather than part of them', async () => {
    const h = await makeHotel();
    const m = await member(h);
    h.clock.set('2026-11-02T03:30:00Z');
    await recordPunch(h.ctx, { propertyId: h.propertyId, membershipId: m, action: 'in', source: 'self' });
    h.clock.set('2026-11-02T05:30:00Z');
    await recordPunch(h.ctx, { propertyId: h.propertyId, membershipId: m, action: 'in', source: 'self' });
    h.clock.set('2026-11-02T06:30:00Z');
    await recordPunch(h.ctx, { propertyId: h.propertyId, membershipId: m, action: 'out', source: 'self' });
    const [row] = await sheet(h);
    expect(row!.flags).toContain('missing_clock_out');
    expect(row!.workedMinutes).toBeNull();
  });
});

describe('smaller rules', () => {
  it('a group pickup respects what the room sleeps', async () => {
    const h = await makeHotel();
    const { id } = await createGroupBlock(h.ctx, { propertyId: h.propertyId, name: 'G', contactName: 'C', roomTypeId: h.roomTypes.STD!.id, from: '2026-11-10', to: '2026-11-11', quantity: 1, negotiatedNetMinor: 100_000, releaseOn: '2026-11-05' });
    await expect(code(pickupGroupRoom(h.ctx, { blockId: id, guest: { fullName: 'Big party' }, adults: 30, children: 0, idempotencyKey: key() }))).resolves.toBe('over_capacity');
  });

  it('an early departure fee is charged once per checkout, however many rooms', async () => {
    const h = await makeHotel();
    const item = { productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: OPEN, checkOut: '2026-11-05', adults: 1, children: 0 };
    const r = await createReservation(h.ctx, { propertyId: h.propertyId, source: 'phone', guest: { fullName: 'Two rooms' }, payerType: 'company', companyId: await company(h), items: [item, item], idempotencyKey: key() });
    await checkIn(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, canOverride: false });
    const inHouse = await getReservation(h.ctx, r.reservationId);
    await checkOut(h.ctx, { reservationId: r.reservationId, expectedVersion: inHouse.version, disposition: 'transfer_to_ar', departure: '2026-11-03', earlyDepartureCharge: { netMinor: 50_000, reason: 'Early departure' } });
    expect((await getFolio(h.ctx, r.folioId)).charges.filter((c) => c.kind === 'policy')).toHaveLength(1);
  });

  it('settlements, bills, receipts and close inputs are append-only for the application', async () => {
    const { rows } = await testAdmin().query<{ table_name: string }>(`SELECT table_name FROM information_schema.role_table_grants WHERE grantee = 'stayops_app' AND privilege_type IN ('UPDATE', 'DELETE') AND table_name = ANY($1)`, [['settlements', 'supplier_bills', 'goods_receipt_lines', 'close_input_changes']]);
    expect(rows).toEqual([]);
  });

  it('cancelling waits for the inventory lock before touching any claim', async () => {
    const h = await makeHotel();
    const r = await book(h, '2026-11-04');
    const holder = await testAdmin().connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT 1 FROM inventory_days WHERE property_id = $1 FOR UPDATE`, [h.propertyId]);
    const pending = cancelReservation(h.ctx, { reservationId: r.reservationId, expectedVersion: r.version, reason: 'Changed plans' });
    await expect(settled(pending)).resolves.toBe('waiting');
    await expect(testAdmin().query(`SELECT 1 FROM room_night_claims WHERE owner_id = $1 FOR UPDATE NOWAIT`, [r.itemIds[0]])).resolves.toBeDefined();
    await holder.query('COMMIT');
    holder.release();
    await pending;
  });
});

async function company(h: TestHotel): Promise<string> {
  const { rows } = await testAdmin().query<{ id: string }>(`INSERT INTO companies (tenant_id, name) VALUES ($1, 'Acme') RETURNING id`, [h.tenantId]);
  return rows[0]!.id;
}
