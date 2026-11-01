import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, key, makeHotel, type TestHotel } from '../../../test-support/fixtures';
import { DomainError } from '../src/errors';
import {
  closeShift,
  collectPayment,
  completeRefund,
  failRefund,
  getFolio,
  openShift,
  postAddon,
  recordCashDrop,
  requestRefund,
  reviewShift,
} from '../src/folio';
import { ledgerBalances, trialBalance } from '../src/ledger';
import { createReservation } from '../src/reservations';
import { createExpense, decideExpense } from '../src/expenses';

afterAll(closeTestDb);

const booking = async (h: TestHotel, extra: Record<string, unknown> = {}) =>
  createReservation(h.ctx, {
    propertyId: h.propertyId,
    source: 'phone',
    guest: { fullName: 'Asha Rao' },
    items: [{ productId: h.roomTypes.STD!.productId, ratePlanId: h.planId, checkIn: '2026-11-02', checkOut: '2026-11-04', adults: 2, children: 0 }],
    idempotencyKey: key(),
    ...extra,
  });

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof DomainError) return e.code;
    throw e;
  }
};

describe('payments', () => {
  it('records a deposit as a liability, never as revenue', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 200_000, reference: 'UTR123', idempotencyKey: key() });
    const b = await ledgerBalances(h.ctx, h.propertyId);
    expect(b['1010']).toBe(200_000);
    expect(b['2100']).toBe(-200_000);
    expect(b['4000'] ?? 0).toBe(0);
    const f = await getFolio(h.ctx, r.folioId);
    expect(f).toMatchObject({ chargesMinor: 0, paymentsMinor: 200_000, balanceMinor: -200_000, unallocatedMinor: 200_000 });
  });

  it('a duplicate submit creates one receipt', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    const body = { folioId: r.folioId, method: 'upi' as const, amountMinor: 100_000, reference: 'X', idempotencyKey: key() };
    await Promise.all([collectPayment(h.ctx, body), collectPayment(h.ctx, body)]);
    expect((await getFolio(h.ctx, r.folioId)).payments).toHaveLength(1);
  });

  it('requires an open cash shift for cash', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await expect(code(collectPayment(h.ctx, { folioId: r.folioId, method: 'cash', amountMinor: 100, idempotencyKey: key() }))).resolves.toBe('shift_required');
  });

  it('rejects non-positive amounts', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await expect(code(collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 0, idempotencyKey: key() }))).resolves.toBe('invalid_amount');
  });

  it('applies a deposit to a posted charge without creating a second cash entry', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 50_000, idempotencyKey: key() });
    await postAddon(h.ctx, { folioId: r.folioId, sourceLineId: randomUUID(), description: 'Laundry', netMinor: 100_000, serviceDate: '2026-11-02' });
    const b = await ledgerBalances(h.ctx, h.propertyId);
    expect(b['1010']).toBe(50_000);
    expect(b['2100'] ?? 0).toBe(0);
    expect(b['4010']).toBe(-100_000);
    expect(b['1100']).toBe(118_000 - 50_000);
    const f = await getFolio(h.ctx, r.folioId);
    expect(f).toMatchObject({ chargesMinor: 118_000, paymentsMinor: 50_000, balanceMinor: 68_000, unallocatedMinor: 0 });
  });
});

describe('T22 add-on identity', () => {
  it('posts two legitimate same-type add-ons and ignores a replay of either', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    const a = randomUUID();
    const b = randomUUID();
    const add = (sourceLineId: string) => postAddon(h.ctx, { folioId: r.folioId, sourceLineId, description: 'Airport transfer', netMinor: 100_000, serviceDate: '2026-11-02' });
    await add(a);
    await add(b);
    await add(a);
    await add(b);
    const f = await getFolio(h.ctx, r.folioId);
    expect(f.charges).toHaveLength(2);
    expect(f.chargesMinor).toBe(236_000);
    expect((await ledgerBalances(h.ctx, h.propertyId))['4010']).toBe(-200_000);
  });

  it('refuses to post without a tax rule for the category', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await expect(
      code(postAddon(h.ctx, { folioId: r.folioId, sourceLineId: randomUUID(), category: 'spa', description: 'Spa', netMinor: 100, serviceDate: '2026-11-02' })),
    ).resolves.toBe('tax_rule_missing');
  });
});

describe('refunds', () => {
  it('a pending refund does not reduce cash; completing it does; failure restores the credit', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 100_000, idempotencyKey: key() });
    const paymentId = (await getFolio(h.ctx, r.folioId)).payments[0]!.id;

    const pending = await requestRefund(h.ctx, { paymentId, amountMinor: 40_000, reason: 'Overpaid' });
    expect((await ledgerBalances(h.ctx, h.propertyId))['1010']).toBe(100_000);
    expect((await getFolio(h.ctx, r.folioId)).unallocatedMinor).toBe(60_000);

    await completeRefund(h.ctx, { refundId: pending.id, providerRef: 'RF1' });
    expect((await ledgerBalances(h.ctx, h.propertyId))['1010']).toBe(60_000);
    expect((await getFolio(h.ctx, r.folioId))).toMatchObject({ paymentsMinor: 100_000, refundsMinor: 40_000, balanceMinor: -60_000 });

    const second = await requestRefund(h.ctx, { paymentId, amountMinor: 10_000, reason: 'Goodwill' });
    await failRefund(h.ctx, { refundId: second.id, error: 'Bank rejected' });
    expect((await ledgerBalances(h.ctx, h.propertyId))['1010']).toBe(60_000);
    expect((await getFolio(h.ctx, r.folioId)).unallocatedMinor).toBe(60_000);
  });

  it('a failed refund cannot later be completed, so cash is never reduced by it', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 100_000, idempotencyKey: key() });
    const paymentId = (await getFolio(h.ctx, r.folioId)).payments[0]!.id;
    const refund = await requestRefund(h.ctx, { paymentId, amountMinor: 10_000, reason: 'Goodwill' });
    await failRefund(h.ctx, { refundId: refund.id, error: 'Rejected' });
    await expect(code(completeRefund(h.ctx, { refundId: refund.id }))).resolves.toBe('invalid_state');
    expect((await ledgerBalances(h.ctx, h.propertyId))['1010']).toBe(100_000);
  });

  it('completing a refund twice reduces cash once', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 100_000, idempotencyKey: key() });
    const paymentId = (await getFolio(h.ctx, r.folioId)).payments[0]!.id;
    const refund = await requestRefund(h.ctx, { paymentId, amountMinor: 10_000, reason: 'Goodwill' });
    await completeRefund(h.ctx, { refundId: refund.id });
    await completeRefund(h.ctx, { refundId: refund.id });
    expect((await ledgerBalances(h.ctx, h.propertyId))['1010']).toBe(90_000);
  });

  it('cannot refund more than the unallocated credit', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 100_000, idempotencyKey: key() });
    const paymentId = (await getFolio(h.ctx, r.folioId)).payments[0]!.id;
    await expect(code(requestRefund(h.ctx, { paymentId, amountMinor: 100_001, reason: 'x' }))).resolves.toBe('refund_exceeds_credit');
  });
});

describe('cash shifts', () => {
  it('reconciles float, collections and drops, then records variance for review', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    const shift = await openShift(h.ctx, { propertyId: h.propertyId, openingFloatMinor: 500_000 });
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'cash', amountMinor: 200_000, idempotencyKey: key() });
    await recordCashDrop(h.ctx, { shiftId: shift.id, amountMinor: 100_000, note: 'Safe drop' });
    const closed = await closeShift(h.ctx, { shiftId: shift.id, countedMinor: 590_000 });
    expect(closed).toMatchObject({ expectedMinor: 600_000, countedMinor: 590_000, varianceMinor: -10_000, status: 'closed' });
    await expect(code(reviewShift(h.ctx, { shiftId: shift.id, note: '' }))).resolves.toBe('reason_required');
    const reviewed = await reviewShift(h.ctx, { shiftId: shift.id, note: 'Counted twice, short by ₹100' });
    expect(reviewed.status).toBe('reviewed');
    expect((await ledgerBalances(h.ctx, h.propertyId))['5900']).toBe(10_000);
  });

  it('allows one open shift per cashier', async () => {
    const h = await makeHotel();
    await openShift(h.ctx, { propertyId: h.propertyId, openingFloatMinor: 0 });
    await expect(code(openShift(h.ctx, { propertyId: h.propertyId, openingFloatMinor: 0 }))).resolves.toBe('shift_already_open');
  });
});

describe('T12 ledger fixtures', () => {
  it('stays balanced across deposit, charge, expense and refund', async () => {
    const h = await makeHotel();
    const r = await booking(h);
    await collectPayment(h.ctx, { folioId: r.folioId, method: 'upi', amountMinor: 300_000, idempotencyKey: key() });
    await postAddon(h.ctx, { folioId: r.folioId, sourceLineId: randomUUID(), description: 'Dinner', netMinor: 100_000, serviceDate: '2026-11-02' });
    const expense = await createExpense(h.ctx, { propertyId: h.propertyId, category: 'Utilities', description: 'Diesel', netMinor: 250_000, paidVia: 'bank' });
    await decideExpense(h.ctx, { expenseId: expense.id, approve: true });
    const tb = await trialBalance(h.ctx, h.propertyId);
    expect(tb.totalDebitMinor).toBe(tb.totalCreditMinor);
    expect(tb.totalDebitMinor).toBeGreaterThan(0);
  });

  it('expense approval posts once; unapproved expense posts nothing', async () => {
    const h = await makeHotel();
    await openShift(h.ctx, { propertyId: h.propertyId, openingFloatMinor: 500_000 });
    const e = await createExpense(h.ctx, { propertyId: h.propertyId, category: 'Repairs', description: 'Plumber', netMinor: 100_000, paidVia: 'cash' });
    expect((await ledgerBalances(h.ctx, h.propertyId))['5100'] ?? 0).toBe(0);
    await decideExpense(h.ctx, { expenseId: e.id, approve: true });
    await expect(code(decideExpense(h.ctx, { expenseId: e.id, approve: true }))).resolves.toBe('invalid_state');
    expect((await ledgerBalances(h.ctx, h.propertyId))['5100']).toBe(100_000);
  });
});
