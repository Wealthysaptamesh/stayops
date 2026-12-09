import { randomUUID } from 'node:crypto';
import { schema, withTenant, type Tx } from '@stayops/db';
import { computeTax, selectTaxRule, type PaymentMethod, type TaxResult } from '@stayops/domain';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { closeFence, recordCloseInput } from './close-fence';
import { conflict, DomainError, invalid, notFound } from './errors';
import { ACCOUNTS, postJournal, taxAccountCode } from './ledger';
import { loadTaxRules } from './quotes';
import { audit, emit, idempotent, rowsOf } from './support';
import { invoicePdf } from './invoice-pdf';
import { isGstin, requireTaxConfigured } from './tax-settings';

type Folio = typeof schema.folios.$inferSelect;

export async function lockFolio(tx: Tx, folioId: string): Promise<Folio> {
  const [folio] = await tx.select().from(schema.folios).where(eq(schema.folios.id, folioId)).for('update');
  if (!folio) throw notFound('Folio');
  return folio;
}

export async function currencyOf(tx: Tx, propertyId: string): Promise<string> {
  const [p] = await tx.select({ currency: schema.properties.currency }).from(schema.properties).where(eq(schema.properties.id, propertyId));
  return p?.currency as string;
}

function receivableAccount(payerType: Folio['payerType']): string {
  if (payerType === 'ota') return ACCOUNTS.otaReceivable;
  if (payerType === 'company' || payerType === 'agent') return ACCOUNTS.companyReceivable;
  return ACCOUNTS.guestReceivable;
}

export interface ChargeInput {
  folio: Folio;
  chargeKey: string;
  kind: 'room' | 'addon' | 'policy' | 'adjustment' | 'reversal' | 'opening';
  componentId?: string;
  sourceLineId?: string;
  itemId?: string;
  description: string;
  serviceDate: string;
  businessDate: string;
  tax: TaxResult;
  revenueAccount: string;
  reversesChargeId?: string;
}

/** Posts a charge under its stable identity. Replaying the same identity posts nothing and returns null. */
export async function postChargeTx(tx: Tx, ctx: Ctx, input: ChargeInput): Promise<string | null> {
  const { folio, tax } = input;
  if (input.kind === 'room') await requireTaxConfigured(tx, folio.propertyId);
  const sign = tax.grossMinor < 0 ? -1 : 1;
  const side = (amount: number) => (sign > 0 ? { credit: amount } : { debit: amount });
  const contra = (amount: number) => (sign > 0 ? { debit: amount } : { credit: amount });
  const chargeId = randomUUID();
  const journal = await postJournal(tx, ctx, {
    propertyId: folio.propertyId,
    postingKey: `charge:${input.chargeKey}`,
    sourceType: 'folio_charge',
    sourceId: chargeId,
    serviceDate: input.serviceDate,
    businessDate: input.businessDate,
    memo: input.description,
    currency: await currencyOf(tx, folio.propertyId),
    lines: [
      { account: receivableAccount(folio.payerType), ...contra(Math.abs(tax.grossMinor)) },
      { account: input.revenueAccount, ...side(Math.abs(tax.netMinor)) },
      ...tax.components.map((c) => ({ account: taxAccountCode(c.code), ...side(Math.abs(c.amountMinor)) })),
    ],
  });
  if (!journal.created) return null;
  await tx.insert(schema.folioCharges).values({
    id: chargeId,
    tenantId: ctx.tenantId,
    propertyId: folio.propertyId,
    folioId: folio.id,
    itemId: input.itemId,
    chargeKey: input.chargeKey,
    kind: input.kind,
    componentId: input.componentId,
    sourceLineId: input.sourceLineId,
    description: input.description,
    serviceDate: input.serviceDate,
    businessDate: input.businessDate,
    netMinor: tax.netMinor,
    taxMinor: tax.taxMinor,
    grossMinor: tax.grossMinor,
    taxSnapshot: tax,
    reversesChargeId: input.reversesChargeId,
    journalEntryId: journal.id,
    postedAt: ctx.clock.now(),
    postedBy: ctx.actor,
  });
  await tx.update(schema.folios).set({ version: sql`${schema.folios.version} + 1` }).where(eq(schema.folios.id, folio.id));
  return chargeId;
}

/**
 * Applies unallocated money to open charges, oldest first, and releases allocations when a charge is reduced.
 * Allocation moves deposit liability to receivable. It never creates a second cash entry.
 */
export async function rebalanceAllocations(tx: Tx, ctx: Ctx, folio: Folio, businessDate: string): Promise<void> {
  const charges = rowsOf<{ id: string; gross_minor: number; allocated: number; service_date: string; reverses_charge_id: string | null }>(
    await tx.execute(sql`
      SELECT c.id, c.gross_minor, c.service_date, c.reverses_charge_id, COALESCE(SUM(a.amount_minor), 0) AS allocated
      FROM folio_charges c LEFT JOIN payment_allocations a ON a.tenant_id = c.tenant_id AND a.charge_id = c.id
      WHERE c.tenant_id = ${ctx.tenantId}::uuid AND c.folio_id = ${folio.id}::uuid
      GROUP BY c.id, c.gross_minor, c.service_date, c.reverses_charge_id, c.posted_at ORDER BY c.posted_at, c.id`),
  );
  // A correction nets against the charge it corrects. Reversing an unpaid charge must not free money paid on another.
  const families = new Map<string, { chargeId: string; serviceDate: string; remaining: number }>();
  for (const charge of charges) {
    const root = charge.reverses_charge_id ?? charge.id;
    const family = families.get(root) ?? { chargeId: root, serviceDate: charge.service_date, remaining: 0 };
    family.remaining += charge.gross_minor - charge.allocated;
    families.set(root, family);
  }
  const payments = rowsOf<{ id: string; amount_minor: number; allocated: number; refunded: number; received_at: string }>(
    await tx.execute(sql`
      SELECT p.id, p.amount_minor, p.received_at,
        (SELECT COALESCE(SUM(a.amount_minor), 0) FROM payment_allocations a WHERE a.tenant_id = p.tenant_id AND a.payment_id = p.id) AS allocated,
        (SELECT COALESCE(SUM(r.amount_minor), 0) FROM refunds r WHERE r.tenant_id = p.tenant_id AND r.payment_id = p.id AND r.status IN ('pending', 'completed')) AS refunded
      FROM payments p WHERE p.tenant_id = ${ctx.tenantId}::uuid AND p.folio_id = ${folio.id}::uuid
      ORDER BY p.received_at, p.id`),
  );
  const open = payments.map((p) => ({ id: p.id, free: p.amount_minor - p.allocated - p.refunded, allocated: p.allocated }));
  const currency = await currencyOf(tx, folio.propertyId);
  const receivable = receivableAccount(folio.payerType);

  const allocation = async (paymentId: string, chargeId: string, serviceDate: string, amount: number) => {
    const id = randomUUID();
    const journal = await postJournal(tx, ctx, {
      propertyId: folio.propertyId,
      postingKey: `alloc:${id}`,
      sourceType: 'payment_allocation',
      sourceId: id,
      serviceDate,
      businessDate,
      memo: amount > 0 ? 'Payment applied to charge' : 'Allocation released after charge reduction',
      currency,
      lines:
        amount > 0
          ? [{ account: ACCOUNTS.guestDeposits, debit: amount }, { account: receivable, credit: amount }]
          : [{ account: receivable, debit: -amount }, { account: ACCOUNTS.guestDeposits, credit: -amount }],
    });
    await tx.insert(schema.paymentAllocations).values({
      id,
      tenantId: ctx.tenantId,
      propertyId: folio.propertyId,
      paymentId,
      chargeId,
      amountMinor: amount,
      journalEntryId: journal.id,
    });
  };

  // Releases first, so money freed by a correction can pay any charge still open, whatever order they were posted in.
  for (const family of families.values()) {
    for (const p of [...open].reverse()) {
      if (family.remaining >= 0) break;
      const give = Math.min(-family.remaining, p.allocated);
      if (give <= 0) continue;
      await allocation(p.id, family.chargeId, family.serviceDate, -give);
      p.free += give;
      p.allocated -= give;
      family.remaining += give;
    }
  }
  for (const family of families.values()) {
    for (const p of open) {
      if (family.remaining <= 0) break;
      const take = Math.min(family.remaining, p.free);
      if (take <= 0) continue;
      await allocation(p.id, family.chargeId, family.serviceDate, take);
      p.free -= take;
      p.allocated += take;
      family.remaining -= take;
    }
  }
}

export interface AddonInput {
  folioId: string;
  /** Identity of this purchase line. Two purchases have two IDs; a replay reuses one. */
  sourceLineId: string;
  description: string;
  netMinor: number;
  serviceDate: string;
  category?: string;
}

export async function postAddon(ctx: Ctx, input: AddonInput): Promise<{ posted: boolean; chargeId: string | null }> {
  if (!Number.isInteger(input.netMinor) || input.netMinor <= 0) throw invalid('invalid_amount', 'Amount must be a positive whole number of paise');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.folios.propertyId }).from(schema.folios).where(eq(schema.folios.id, input.folioId));
    if (!peek) throw notFound('Folio');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const folio = await lockFolio(tx, input.folioId);
    if (folio.status !== 'open') throw conflict('folio_closed', 'This bill is final. Corrections need a credit note.');
    const category = input.category ?? 'addon';
    const rule = selectTaxRule(await loadTaxRules(tx, ctx, folio.propertyId), category, input.serviceDate, input.netMinor);
    if (!rule) throw invalid('tax_rule_missing', `No tax rule is configured for ${category} on ${input.serviceDate}`);
    const chargeId = await postChargeTx(tx, ctx, {
      folio,
      chargeKey: `addon:${input.sourceLineId}`,
      kind: 'addon',
      sourceLineId: input.sourceLineId,
      description: input.description,
      serviceDate: input.serviceDate,
      businessDate,
      tax: computeTax(input.netMinor, rule),
      revenueAccount: ACCOUNTS.addonRevenue,
    });
    if (chargeId) {
      await rebalanceAllocations(tx, ctx, folio, businessDate);
      await recordCloseInput(tx, ctx, { propertyId: folio.propertyId, businessDate, sourceType: 'folio_charge', sourceId: chargeId });
      await audit(tx, ctx, { propertyId: folio.propertyId, action: 'folio.addon', entityType: 'folio_charge', entityId: chargeId, summary: { description: input.description, netMinor: input.netMinor } });
    }
    return { posted: Boolean(chargeId), chargeId };
  });
}

const RECEIPT_ACCOUNT: Partial<Record<PaymentMethod, string>> = {
  cash: ACCOUNTS.cash,
  upi: ACCOUNTS.bank,
  bank_transfer: ACCOUNTS.bank,
  gateway: ACCOUNTS.gatewayClearing,
  card_terminal: ACCOUNTS.gatewayClearing,
  // Only recorded by settlements. The cash side is posted once on the settlement itself.
  ota_collected: ACCOUNTS.settlementClearing,
  company_credit: ACCOUNTS.settlementClearing,
};

/** Settlement money reached the bank through the settlement entry, so that is where a refund of it comes from. */
const REFUND_ACCOUNT: Partial<Record<PaymentMethod, string>> = { ...RECEIPT_ACCOUNT, ota_collected: ACCOUNTS.bank, company_credit: ACCOUNTS.bank };

export async function openShiftFor(tx: Tx, ctx: Ctx, propertyId: string) {
  const [shift] = await tx
    .select()
    .from(schema.cashShifts)
    .where(and(eq(schema.cashShifts.propertyId, propertyId), eq(schema.cashShifts.openedBy, ctx.actor), eq(schema.cashShifts.status, 'open')));
  return shift;
}

export interface RecordPaymentInput {
  folio: Folio;
  method: PaymentMethod;
  amountMinor: number;
  businessDate: string;
  reference?: string;
  provider?: string;
  providerPaymentId?: string;
  paymentIntentId?: string;
}

/** Receipts always credit guest deposits first. Earned revenue is recognized only when charges post. */
export async function recordPaymentTx(tx: Tx, ctx: Ctx, input: RecordPaymentInput): Promise<string> {
  const { folio } = input;
  const account = RECEIPT_ACCOUNT[input.method];
  if (!account) throw invalid('invalid_method', `${input.method} is not a receipt method`);
  let shiftId: string | undefined;
  if (input.method === 'cash') {
    const shift = await openShiftFor(tx, ctx, folio.propertyId);
    if (!shift) throw invalid('shift_required', 'Open a cash shift before collecting cash');
    shiftId = shift.id;
  }
  const paymentId = randomUUID();
  const journal = await postJournal(tx, ctx, {
    propertyId: folio.propertyId,
    postingKey: `payment:${paymentId}`,
    sourceType: 'payment',
    sourceId: paymentId,
    serviceDate: input.businessDate,
    businessDate: input.businessDate,
    memo: `${input.method} receipt`,
    currency: await currencyOf(tx, folio.propertyId),
    lines: [
      { account, debit: input.amountMinor },
      { account: ACCOUNTS.guestDeposits, credit: input.amountMinor },
    ],
  });
  await tx.insert(schema.payments).values({
    id: paymentId,
    tenantId: ctx.tenantId,
    propertyId: folio.propertyId,
    folioId: folio.id,
    paymentIntentId: input.paymentIntentId,
    method: input.method,
    reference: input.reference,
    provider: input.provider,
    providerPaymentId: input.providerPaymentId,
    amountMinor: input.amountMinor,
    currency: await currencyOf(tx, folio.propertyId),
    shiftId,
    businessDate: input.businessDate,
    receivedAt: ctx.clock.now(),
    journalEntryId: journal.id,
    createdBy: ctx.actor,
  });
  await tx.update(schema.folios).set({ version: sql`${schema.folios.version} + 1` }).where(eq(schema.folios.id, folio.id));
  await rebalanceAllocations(tx, ctx, folio, input.businessDate);
  await recordCloseInput(tx, ctx, { propertyId: folio.propertyId, businessDate: input.businessDate, sourceType: 'payment', sourceId: paymentId });
  await emit(tx, ctx, { propertyId: folio.propertyId, type: 'payment.captured', aggregateId: paymentId, payload: { folioId: folio.id, method: input.method, amountMinor: input.amountMinor } });
  await audit(tx, ctx, { propertyId: folio.propertyId, action: 'payment.collect', entityType: 'payment', entityId: paymentId, summary: { method: input.method, amountMinor: input.amountMinor, reference: input.reference } });
  return paymentId;
}

export interface CollectInput {
  folioId: string;
  method: PaymentMethod;
  amountMinor: number;
  reference?: string;
  idempotencyKey: string;
}

export async function collectPayment(ctx: Ctx, input: CollectInput): Promise<{ paymentId: string }> {
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) throw invalid('invalid_amount', 'Amount must be a positive whole number of paise');
  const { idempotencyKey, ...body } = input;
  return withTenant(ctx.db, ctx.tenantId, (tx) =>
    idempotent(tx, ctx, 'payment.collect', idempotencyKey, body, async () => {
      const [peek] = await tx.select({ propertyId: schema.folios.propertyId }).from(schema.folios).where(eq(schema.folios.id, input.folioId));
      if (!peek) throw notFound('Folio');
      const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
      const folio = await lockFolio(tx, input.folioId);
      if (folio.status !== 'open') throw conflict('folio_closed', 'This bill is final');
      const paymentId = await recordPaymentTx(tx, ctx, { folio, method: input.method, amountMinor: input.amountMinor, reference: input.reference, businessDate });
      return { paymentId };
    }),
  );
}

export async function requestRefund(ctx: Ctx, input: { paymentId: string; amountMinor: number; reason: string }): Promise<{ id: string }> {
  if (!input.reason.trim()) throw invalid('reason_required', 'A reason is required');
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) throw invalid('invalid_amount', 'Amount must be a positive whole number of paise');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [payment] = await tx.select().from(schema.payments).where(eq(schema.payments.id, input.paymentId));
    if (!payment) throw notFound('Payment');
    await closeFence(tx, ctx, payment.propertyId);
    if (payment.folioId) await lockFolio(tx, payment.folioId);
    // A payment stranded with no bill has no folio to lock, and payment rows are append-only, so this serializes requests.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`refund:${payment.id}`}))`);
    const [used] = rowsOf<{ allocated: number; refunded: number }>(
      await tx.execute(sql`SELECT
        (SELECT COALESCE(SUM(amount_minor), 0) FROM payment_allocations WHERE tenant_id = ${ctx.tenantId}::uuid AND payment_id = ${payment.id}::uuid) AS allocated,
        (SELECT COALESCE(SUM(amount_minor), 0) FROM refunds WHERE tenant_id = ${ctx.tenantId}::uuid AND payment_id = ${payment.id}::uuid AND status IN ('pending', 'completed')) AS refunded`),
    );
    const free = payment.amountMinor - (used?.allocated ?? 0) - (used?.refunded ?? 0);
    if (input.amountMinor > free) throw invalid('refund_exceeds_credit', 'Only unapplied money on this payment can be refunded', { availableMinor: free });
    const [refund] = await tx
      .insert(schema.refunds)
      .values({ tenantId: ctx.tenantId, propertyId: payment.propertyId, paymentId: payment.id, amountMinor: input.amountMinor, reason: input.reason, approvedBy: ctx.actor })
      .returning({ id: schema.refunds.id });
    const id = refund?.id as string;
    await audit(tx, ctx, { propertyId: payment.propertyId, action: 'refund.request', entityType: 'refund', entityId: id, summary: { amountMinor: input.amountMinor }, reason: input.reason });
    return { id };
  });
}

/** Only a completed refund reduces cash. A pending one reserves the credit and touches no ledger balance. */
export async function completeRefund(ctx: Ctx, input: { refundId: string; providerRef?: string }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.refunds.propertyId, paymentId: schema.refunds.paymentId }).from(schema.refunds).where(eq(schema.refunds.id, input.refundId));
    if (!peek) throw notFound('Refund');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const [payment] = await tx.select().from(schema.payments).where(eq(schema.payments.id, peek.paymentId));
    if (!payment) throw notFound('Payment');
    if (payment.folioId) await lockFolio(tx, payment.folioId);
    const [refund] = await tx.select().from(schema.refunds).where(eq(schema.refunds.id, input.refundId)).for('update');
    if (!refund) throw notFound('Refund');
    if (refund.status === 'completed') return;
    if (refund.status !== 'pending') throw invalid('invalid_state', 'Only a pending refund can complete');
    const shift = payment.method === 'cash' ? await openShiftFor(tx, ctx, refund.propertyId) : undefined;
    if (payment.method === 'cash' && !shift) throw invalid('shift_required', 'Open a cash shift before paying out a cash refund');
    const journal = await postJournal(tx, ctx, {
      propertyId: refund.propertyId,
      postingKey: `refund:${refund.id}`,
      sourceType: 'refund',
      sourceId: refund.id,
      serviceDate: businessDate,
      businessDate,
      memo: refund.reason,
      currency: payment.currency,
      lines: [
        { account: ACCOUNTS.guestDeposits, debit: refund.amountMinor },
        { account: REFUND_ACCOUNT[payment.method] as string, credit: refund.amountMinor },
      ],
    });
    await tx
      .update(schema.refunds)
      .set({ status: 'completed', providerRef: input.providerRef, journalEntryId: journal.id, businessDate, completedAt: ctx.clock.now(), shiftId: shift?.id })
      .where(eq(schema.refunds.id, refund.id));
    await recordCloseInput(tx, ctx, { propertyId: refund.propertyId, businessDate, sourceType: 'refund', sourceId: refund.id });
    await audit(tx, ctx, { propertyId: refund.propertyId, action: 'refund.complete', entityType: 'refund', entityId: refund.id, summary: { providerRef: input.providerRef } });
  });
}

export async function failRefund(ctx: Ctx, input: { refundId: string; error: string }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.refunds.propertyId }).from(schema.refunds).where(eq(schema.refunds.id, input.refundId));
    if (!peek) throw notFound('Pending refund');
    await closeFence(tx, ctx, peek.propertyId);
    const [refund] = await tx
      .update(schema.refunds)
      .set({ status: 'failed' })
      .where(and(eq(schema.refunds.id, input.refundId), eq(schema.refunds.status, 'pending')))
      .returning();
    if (!refund) throw notFound('Pending refund');
    await audit(tx, ctx, { propertyId: refund.propertyId, action: 'refund.fail', entityType: 'refund', entityId: refund.id, reason: input.error });
  });
}

export interface FolioView {
  id: string;
  propertyId: string;
  reservationId: string;
  status: 'open' | 'closed';
  payerType: string;
  version: number;
  currency: string;
  chargesMinor: number;
  paymentsMinor: number;
  refundsMinor: number;
  pendingRefundsMinor: number;
  balanceMinor: number;
  unallocatedMinor: number;
  charges: Array<{ id: string; kind: string; description: string; serviceDate: string; businessDate: string; netMinor: number; taxMinor: number; grossMinor: number; postedAt: Date; postedBy: string; reversesChargeId: string | null }>;
  payments: Array<{ id: string; method: string; reference: string | null; amountMinor: number; businessDate: string; receivedAt: Date; provider: string | null; unallocatedMinor: number }>;
  refunds: Array<{ id: string; paymentId: string; amountMinor: number; status: string; reason: string }>;
  invoices: Array<{ id: string; number: string; kind: string; totalMinor: number; issuedAt: Date; snapshot: Record<string, unknown> }>;
}

export async function getFolioTx(tx: Tx, ctx: Ctx, folioId: string): Promise<FolioView> {
  const [folio] = await tx.select().from(schema.folios).where(eq(schema.folios.id, folioId));
  if (!folio) throw notFound('Folio');
  const charges = await tx.select().from(schema.folioCharges).where(eq(schema.folioCharges.folioId, folioId)).orderBy(asc(schema.folioCharges.serviceDate), asc(schema.folioCharges.postedAt));
  const payments = await tx.select().from(schema.payments).where(eq(schema.payments.folioId, folioId)).orderBy(asc(schema.payments.receivedAt));
  const paymentIds = payments.map((p) => p.id);
  const refunds = paymentIds.length ? await tx.select().from(schema.refunds).where(sql`${schema.refunds.paymentId} = ANY(${sql.param(paymentIds)}::uuid[])`) : [];
  const allocations = paymentIds.length ? await tx.select().from(schema.paymentAllocations).where(sql`${schema.paymentAllocations.paymentId} = ANY(${sql.param(paymentIds)}::uuid[])`) : [];
  const invoices = await tx.select().from(schema.invoices).where(eq(schema.invoices.folioId, folioId)).orderBy(asc(schema.invoices.issuedAt), desc(schema.invoices.kind), asc(schema.invoices.number));
  const chargesMinor = charges.reduce((s, c) => s + c.grossMinor, 0);
  const paymentsMinor = payments.reduce((s, p) => s + p.amountMinor, 0);
  const refundsMinor = refunds.filter((r) => r.status === 'completed').reduce((s, r) => s + r.amountMinor, 0);
  const pendingRefundsMinor = refunds.filter((r) => r.status === 'pending').reduce((s, r) => s + r.amountMinor, 0);
  const paymentViews = payments.map((p) => {
    const allocated = allocations.filter((a) => a.paymentId === p.id).reduce((s, a) => s + a.amountMinor, 0);
    const refunded = refunds.filter((r) => r.paymentId === p.id && r.status !== 'failed').reduce((s, r) => s + r.amountMinor, 0);
    return { id: p.id, method: p.method, reference: p.reference, amountMinor: p.amountMinor, businessDate: p.businessDate, receivedAt: p.receivedAt, provider: p.provider, unallocatedMinor: p.amountMinor - allocated - refunded };
  });
  return {
    id: folio.id,
    propertyId: folio.propertyId,
    reservationId: folio.reservationId,
    status: folio.status,
    payerType: folio.payerType,
    version: folio.version,
    currency: await currencyOf(tx, folio.propertyId),
    chargesMinor,
    paymentsMinor,
    refundsMinor,
    pendingRefundsMinor,
    balanceMinor: chargesMinor - paymentsMinor + refundsMinor,
    unallocatedMinor: paymentViews.reduce((s, p) => s + p.unallocatedMinor, 0),
    charges: charges.map((c) => ({ id: c.id, kind: c.kind, description: c.description, serviceDate: c.serviceDate, businessDate: c.businessDate, netMinor: c.netMinor, taxMinor: c.taxMinor, grossMinor: c.grossMinor, postedAt: c.postedAt, postedBy: c.postedBy, reversesChargeId: c.reversesChargeId })),
    payments: paymentViews,
    refunds: refunds.map((r) => ({ id: r.id, paymentId: r.paymentId, amountMinor: r.amountMinor, status: r.status, reason: r.reason })),
    invoices: invoices.map((i) => ({ id: i.id, number: i.number, kind: i.kind, totalMinor: i.totalMinor, issuedAt: i.issuedAt, snapshot: i.snapshot as Record<string, unknown> })),
  };
}

export async function getFolio(ctx: Ctx, folioId: string): Promise<FolioView> {
  return withTenant(ctx.db, ctx.tenantId, (tx) => getFolioTx(tx, ctx, folioId));
}

/** GST services accounting code for accommodation, food and beverage services, printed on every invoice line. */
export const HOTEL_SAC = '9963';

export async function issueInvoiceTx(tx: Tx, ctx: Ctx, folio: Folio, businessDate: string, opts: { buyerGstin?: string | null } = {}): Promise<{ id: string; number: string }> {
  const buyerGstin = opts.buyerGstin?.trim().toUpperCase() || null;
  if (buyerGstin && !isGstin(buyerGstin)) throw invalid('gstin_invalid', "The guest's GSTIN must be 15 characters, exactly as on their registration certificate.");
  const [seq] = rowsOf<{ next_number: number }>(
    await tx.execute(sql`INSERT INTO invoice_sequences (tenant_id, property_id, series, next_number)
      VALUES (${ctx.tenantId}::uuid, ${folio.propertyId}::uuid, 'INV', 2)
      ON CONFLICT (tenant_id, property_id, series) DO UPDATE SET next_number = invoice_sequences.next_number + 1
      RETURNING next_number`),
  );
  const number = `INV-${String((seq?.next_number as number) - 1).padStart(6, '0')}`;
  const view = await getFolioTx(tx, ctx, folio.id);
  const [property] = await tx.select().from(schema.properties).where(eq(schema.properties.id, folio.propertyId));
  const [reservation] = await tx.select().from(schema.reservations).where(eq(schema.reservations.id, folio.reservationId));
  const [guest] = await tx.select().from(schema.guests).where(eq(schema.guests.id, reservation?.guestId as string));
  const taxSplit = new Map<string, number>();
  const charges = await tx.select().from(schema.folioCharges).where(eq(schema.folioCharges.folioId, folio.id));
  const lineTax = new Map<string, TaxResult['components']>();
  for (const c of charges) {
    const parts = (c.taxSnapshot as TaxResult).components;
    lineTax.set(c.id, parts);
    for (const part of parts) taxSplit.set(part.code, (taxSplit.get(part.code) ?? 0) + part.amountMinor);
  }
  const snapshot = {
    seller: { legalName: property?.legalName, taxRegistration: property?.taxRegistration, gstStatus: property?.gstStatus, address: property?.address },
    buyer: { name: guest?.fullName, payerType: folio.payerType, gstin: buyerGstin },
    sac: HOTEL_SAC,
    reservationCode: reservation?.code,
    currency: view.currency,
    lines: view.charges.map((c) => ({ description: c.description, serviceDate: c.serviceDate, sac: HOTEL_SAC, netMinor: c.netMinor, taxMinor: c.taxMinor, grossMinor: c.grossMinor, tax: lineTax.get(c.id) ?? [] })),
    netMinor: view.charges.reduce((s, c) => s + c.netMinor, 0),
    taxMinor: view.charges.reduce((s, c) => s + c.taxMinor, 0),
    grossMinor: view.chargesMinor,
    taxSplit: Object.fromEntries(taxSplit),
    paymentsMinor: view.paymentsMinor,
    refundsMinor: view.refundsMinor,
    balanceMinor: view.balanceMinor,
  };
  const [invoice] = await tx
    .insert(schema.invoices)
    .values({ tenantId: ctx.tenantId, propertyId: folio.propertyId, folioId: folio.id, number, snapshot, totalMinor: view.chargesMinor, issuedAt: ctx.clock.now(), businessDate, issuedBy: ctx.actor })
    .returning({ id: schema.invoices.id });
  return { id: invoice?.id as string, number };
}

export async function openShift(ctx: Ctx, input: { propertyId: string; openingFloatMinor: number }): Promise<{ id: string }> {
  if (!Number.isInteger(input.openingFloatMinor) || input.openingFloatMinor < 0) throw invalid('invalid_amount', 'Opening float cannot be negative');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const { businessDate } = await closeFence(tx, ctx, input.propertyId);
    if (await openShiftFor(tx, ctx, input.propertyId)) throw conflict('shift_already_open', 'You already have an open cash shift');
    const [shift] = await tx
      .insert(schema.cashShifts)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, openedBy: ctx.actor, businessDate, openingFloatMinor: input.openingFloatMinor, openedAt: ctx.clock.now() })
      .returning({ id: schema.cashShifts.id });
    const id = shift?.id as string;
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'shift.open', entityType: 'cash_shift', entityId: id, summary: { openingFloatMinor: input.openingFloatMinor } });
    return { id };
  });
}

/** A cashier answers for their own drawer. A reviewer can step in, for example to close a shift someone left open. */
function assertOwnShift(ctx: Ctx, shift: { openedBy: string }, canManageOthers?: boolean): void {
  if (shift.openedBy !== ctx.actor && !canManageOthers) throw new DomainError('not_your_shift', 'This is another cashier’s shift', 403);
}

/**
 * A drop moves cash from the drawer to the safe, so the ledger does not change. A payout leaves the business, so it
 * needs a reason and posts as an expense, or the ledger would keep counting cash that has gone.
 */
export async function recordCashDrop(ctx: Ctx, input: { shiftId: string; amountMinor: number; note?: string; kind?: 'drop' | 'payout'; canManageOthers?: boolean }): Promise<void> {
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) throw invalid('invalid_amount', 'Amount must be positive');
  const kind = input.kind ?? 'drop';
  if (kind === 'payout' && !input.note?.trim()) throw invalid('reason_required', 'Say what this cash was paid out for');
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.cashShifts.propertyId }).from(schema.cashShifts).where(eq(schema.cashShifts.id, input.shiftId));
    if (!peek) throw notFound('Shift');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const [shift] = await tx.select().from(schema.cashShifts).where(eq(schema.cashShifts.id, input.shiftId)).for('update');
    if (!shift) throw notFound('Shift');
    assertOwnShift(ctx, shift, input.canManageOthers);
    if (shift.status !== 'open') throw invalid('invalid_state', 'This shift is not open');
    const [movement] = await tx.insert(schema.cashMovements).values({ tenantId: ctx.tenantId, shiftId: shift.id, kind, amountMinor: input.amountMinor, note: input.note ?? '', createdBy: ctx.actor }).returning({ id: schema.cashMovements.id });
    if (kind === 'payout') {
      await postJournal(tx, ctx, {
        propertyId: shift.propertyId,
        postingKey: `cash-payout:${movement?.id}`,
        sourceType: 'cash_movement',
        sourceId: movement?.id as string,
        serviceDate: businessDate,
        businessDate,
        memo: input.note as string,
        currency: await currencyOf(tx, shift.propertyId),
        lines: [
          { account: ACCOUNTS.operatingExpense, debit: input.amountMinor },
          { account: ACCOUNTS.cash, credit: input.amountMinor },
        ],
      });
      await recordCloseInput(tx, ctx, { propertyId: shift.propertyId, businessDate, sourceType: 'cash_movement', sourceId: movement?.id as string });
    }
    await audit(tx, ctx, { propertyId: shift.propertyId, action: kind === 'payout' ? 'shift.payout' : 'shift.drop', entityType: 'cash_shift', entityId: shift.id, summary: { amountMinor: input.amountMinor }, reason: input.note });
  });
}

/** Everything that went through this drawer, so its count and the ledger's cash account can be compared honestly. */
export async function expectedCash(tx: Tx, ctx: Ctx, shiftId: string, openingFloatMinor: number): Promise<number> {
  const [row] = rowsOf<{ collected: number; refunded: number; moved: number; expenses: number; bills: number }>(
    await tx.execute(sql`SELECT
      (SELECT COALESCE(SUM(amount_minor), 0) FROM payments WHERE tenant_id = ${ctx.tenantId}::uuid AND shift_id = ${shiftId}::uuid AND method = 'cash') AS collected,
      (SELECT COALESCE(SUM(amount_minor), 0) FROM refunds WHERE tenant_id = ${ctx.tenantId}::uuid AND shift_id = ${shiftId}::uuid AND status = 'completed') AS refunded,
      (SELECT COALESCE(SUM(amount_minor), 0) FROM cash_movements WHERE tenant_id = ${ctx.tenantId}::uuid AND shift_id = ${shiftId}::uuid) AS moved,
      (SELECT COALESCE(SUM(net_minor + tax_minor), 0) FROM expenses WHERE tenant_id = ${ctx.tenantId}::uuid AND shift_id = ${shiftId}::uuid AND status <> 'rejected') AS expenses,
      (SELECT COALESCE(SUM(amount_minor), 0) FROM bill_payments WHERE tenant_id = ${ctx.tenantId}::uuid AND shift_id = ${shiftId}::uuid) AS bills`),
  );
  return openingFloatMinor + (row?.collected ?? 0) - (row?.refunded ?? 0) - (row?.moved ?? 0) - (row?.expenses ?? 0) - (row?.bills ?? 0);
}

export async function closeShift(ctx: Ctx, input: { shiftId: string; countedMinor: number; canManageOthers?: boolean }) {
  if (!Number.isInteger(input.countedMinor) || input.countedMinor < 0) throw invalid('invalid_amount', 'Counted cash cannot be negative');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [shift] = await tx.select().from(schema.cashShifts).where(eq(schema.cashShifts.id, input.shiftId)).for('update');
    if (!shift) throw notFound('Shift');
    assertOwnShift(ctx, shift, input.canManageOthers);
    if (shift.status !== 'open') throw invalid('invalid_state', 'This shift is already closed');
    const expectedMinor = await expectedCash(tx, ctx, shift.id, shift.openingFloatMinor);
    const [updated] = await tx
      .update(schema.cashShifts)
      .set({ status: 'closed', expectedMinor, countedMinor: input.countedMinor, varianceMinor: input.countedMinor - expectedMinor, closedAt: ctx.clock.now(), version: sql`${schema.cashShifts.version} + 1` })
      .where(eq(schema.cashShifts.id, shift.id))
      .returning();
    await audit(tx, ctx, { propertyId: shift.propertyId, action: 'shift.close', entityType: 'cash_shift', entityId: shift.id, summary: { expectedMinor, countedMinor: input.countedMinor } });
    return updated as typeof schema.cashShifts.$inferSelect;
  });
}

/** Manager sign-off. A variance needs a note and posts to cash over and short. */
export async function reviewShift(ctx: Ctx, input: { shiftId: string; note: string }) {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [peek] = await tx.select({ propertyId: schema.cashShifts.propertyId }).from(schema.cashShifts).where(eq(schema.cashShifts.id, input.shiftId));
    if (!peek) throw notFound('Shift');
    const { businessDate } = await closeFence(tx, ctx, peek.propertyId);
    const [shift] = await tx.select().from(schema.cashShifts).where(eq(schema.cashShifts.id, input.shiftId)).for('update');
    if (!shift) throw notFound('Shift');
    if (shift.status !== 'closed') throw invalid('invalid_state', 'Only a closed shift can be reviewed');
    const variance = shift.varianceMinor ?? 0;
    if (variance !== 0 && !input.note.trim()) throw invalid('reason_required', 'A cash variance needs a note');
    if (variance !== 0) {
      await postJournal(tx, ctx, {
        propertyId: shift.propertyId,
        postingKey: `shift-variance:${shift.id}`,
        sourceType: 'cash_shift',
        sourceId: shift.id,
        serviceDate: shift.businessDate,
        businessDate,
        memo: input.note,
        currency: await currencyOf(tx, shift.propertyId),
        lines:
          variance < 0
            ? [{ account: ACCOUNTS.cashOverShort, debit: -variance }, { account: ACCOUNTS.cash, credit: -variance }]
            : [{ account: ACCOUNTS.cash, debit: variance }, { account: ACCOUNTS.cashOverShort, credit: variance }],
      });
    }
    const [updated] = await tx
      .update(schema.cashShifts)
      .set({ status: 'reviewed', reviewedBy: ctx.actor, reviewNote: input.note, version: sql`${schema.cashShifts.version} + 1` })
      .where(eq(schema.cashShifts.id, shift.id))
      .returning();
    await audit(tx, ctx, { propertyId: shift.propertyId, action: 'shift.review', entityType: 'cash_shift', entityId: shift.id, summary: { varianceMinor: variance }, reason: input.note });
    return updated as typeof schema.cashShifts.$inferSelect;
  });
}

/** An issued invoice or credit note as a PDF, rendered from its stored snapshot. */
export async function getInvoicePdf(ctx: Ctx, invoiceId: string): Promise<{ filename: string; pdf: Buffer }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [invoice] = await tx.select().from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
    if (!invoice) throw notFound('Invoice');
    return { filename: `${invoice.number}.pdf`, pdf: invoicePdf({ number: invoice.number, kind: invoice.kind, issuedAt: invoice.issuedAt, businessDate: invoice.businessDate, snapshot: invoice.snapshot as Record<string, unknown> }) };
  });
}
