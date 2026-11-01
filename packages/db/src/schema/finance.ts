import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { PayerType, PaymentMethod } from '@stayops/domain';
import { properties } from './access';
import { companies, reservationItems, reservations } from './reservations';
import { createdAt, instant, localDate, money, oneOf, pk, propertyRef, rawCheck, tenantFk, tenantRef } from './helpers';

export const accounts = pgTable(
  'accounts',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    type: text('type').$type<'asset' | 'liability' | 'equity' | 'revenue' | 'expense'>().notNull(),
  },
  (t) => [
    unique('accounts_tenant_id_uq').on(t.tenantId, t.id),
    unique('accounts_code_uq').on(t.tenantId, t.propertyId, t.code),
    tenantFk('accounts_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('accounts_type_ck', t.type, ['asset', 'liability', 'equity', 'revenue', 'expense']),
  ],
);

/** Append-only. Balance and immutability are enforced by triggers and revoked grants. */
export const journalEntries = pgTable(
  'journal_entries',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    postingKey: text('posting_key').notNull(),
    sourceType: text('source_type').notNull(),
    sourceId: uuid('source_id').notNull(),
    serviceDate: localDate('service_date').notNull(),
    businessDate: localDate('business_date').notNull(),
    memo: text('memo').notNull().default(''),
    reversesEntryId: uuid('reverses_entry_id'),
    currency: text('currency').notNull(),
    postedAt: instant('posted_at').notNull(),
    postedBy: text('posted_by').notNull(),
  },
  (t) => [
    unique('journal_entries_tenant_id_uq').on(t.tenantId, t.id),
    unique('journal_entries_posting_key_uq').on(t.tenantId, t.postingKey),
    tenantFk('journal_entries_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    index('journal_entries_date_idx').on(t.tenantId, t.propertyId, t.businessDate),
  ],
);

export const journalLines = pgTable(
  'journal_lines',
  {
    id: pk(),
    tenantId: tenantRef(),
    entryId: uuid('entry_id').notNull(),
    accountId: uuid('account_id').notNull(),
    debitMinor: money('debit_minor').notNull().default(0),
    creditMinor: money('credit_minor').notNull().default(0),
  },
  (t) => [
    tenantFk('journal_lines_entry_fk', t.tenantId, t.entryId, journalEntries.tenantId, journalEntries.id),
    tenantFk('journal_lines_account_fk', t.tenantId, t.accountId, accounts.tenantId, accounts.id),
    index('journal_lines_entry_idx').on(t.tenantId, t.entryId),
    index('journal_lines_account_idx').on(t.tenantId, t.accountId),
    rawCheck(
      'journal_lines_one_side_ck',
      sql`(${t.debitMinor} > 0 and ${t.creditMinor} = 0) or (${t.creditMinor} > 0 and ${t.debitMinor} = 0)`,
    ),
  ],
);

/** Effective-dated rules. Rates live only in configuration, never in code. */
export const taxRules = pgTable(
  'tax_rules',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    category: text('category').notNull(),
    label: text('label').notNull(),
    effectiveFrom: localDate('effective_from').notNull(),
    effectiveTo: localDate('effective_to'),
    inclusive: boolean('inclusive').notNull().default(false),
    minRateMinor: money('min_rate_minor').notNull().default(0),
    maxRateMinor: money('max_rate_minor'),
    components: jsonb('components').notNull(),
    /** Must be replaced by accountant-approved rules before production. */
    verifiedBy: text('verified_by'),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk('tax_rules_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    index('tax_rules_lookup_idx').on(t.tenantId, t.propertyId, t.category, t.effectiveFrom),
  ],
);

export const folios = pgTable(
  'folios',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    reservationId: uuid('reservation_id').notNull(),
    label: text('label').notNull().default('Guest'),
    payerType: text('payer_type').$type<PayerType>().notNull(),
    companyId: uuid('company_id'),
    status: text('status').$type<'open' | 'closed'>().notNull().default('open'),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    unique('folios_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('folios_reservation_fk', t.tenantId, t.reservationId, reservations.tenantId, reservations.id),
    tenantFk('folios_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('folios_company_fk', t.tenantId, t.companyId, companies.tenantId, companies.id),
    index('folios_reservation_idx').on(t.tenantId, t.reservationId),
    oneOf('folios_status_ck', t.status, ['open', 'closed']),
    oneOf('folios_payer_ck', t.payerType, ['guest', 'company', 'agent', 'ota']),
  ],
);

/** Append-only. charge_key is the stable identity shared by checkout and day close. */
export const folioCharges = pgTable(
  'folio_charges',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    folioId: uuid('folio_id').notNull(),
    itemId: uuid('item_id'),
    chargeKey: text('charge_key').notNull(),
    kind: text('kind').$type<'room' | 'addon' | 'policy' | 'adjustment' | 'reversal' | 'opening'>().notNull(),
    componentId: text('component_id'),
    sourceLineId: uuid('source_line_id'),
    description: text('description').notNull(),
    serviceDate: localDate('service_date').notNull(),
    businessDate: localDate('business_date').notNull(),
    netMinor: money('net_minor').notNull(),
    taxMinor: money('tax_minor').notNull(),
    grossMinor: money('gross_minor').notNull(),
    taxSnapshot: jsonb('tax_snapshot').notNull(),
    reversesChargeId: uuid('reverses_charge_id'),
    journalEntryId: uuid('journal_entry_id').notNull(),
    postedAt: instant('posted_at').notNull(),
    postedBy: text('posted_by').notNull(),
  },
  (t) => [
    unique('folio_charges_tenant_id_uq').on(t.tenantId, t.id),
    unique('folio_charges_key_uq').on(t.tenantId, t.chargeKey),
    uniqueIndex('folio_charges_recurring_uq')
      .on(t.tenantId, t.itemId, t.serviceDate, t.componentId)
      .where(sql`${t.componentId} is not null and ${t.reversesChargeId} is null`),
    tenantFk('folio_charges_folio_fk', t.tenantId, t.folioId, folios.tenantId, folios.id),
    tenantFk('folio_charges_item_fk', t.tenantId, t.itemId, reservationItems.tenantId, reservationItems.id),
    tenantFk('folio_charges_journal_fk', t.tenantId, t.journalEntryId, journalEntries.tenantId, journalEntries.id),
    index('folio_charges_folio_idx').on(t.tenantId, t.folioId),
    index('folio_charges_date_idx').on(t.tenantId, t.propertyId, t.businessDate),
  ],
);

export const cashShifts = pgTable(
  'cash_shifts',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    openedBy: text('opened_by').notNull(),
    status: text('status').$type<'open' | 'closed' | 'reviewed'>().notNull().default('open'),
    businessDate: localDate('business_date').notNull(),
    openingFloatMinor: money('opening_float_minor').notNull(),
    expectedMinor: money('expected_minor'),
    countedMinor: money('counted_minor'),
    varianceMinor: money('variance_minor'),
    openedAt: instant('opened_at').notNull(),
    closedAt: instant('closed_at'),
    reviewedBy: text('reviewed_by'),
    reviewNote: text('review_note'),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('cash_shifts_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('cash_shifts_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    uniqueIndex('cash_shifts_one_open_uq')
      .on(t.tenantId, t.propertyId, t.openedBy)
      .where(sql`${t.status} = 'open'`),
    oneOf('cash_shifts_status_ck', t.status, ['open', 'closed', 'reviewed']),
  ],
);

export const paymentIntents = pgTable(
  'payment_intents',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    provider: text('provider').notNull(),
    merchantRef: text('merchant_ref').notNull(),
    providerOrderId: text('provider_order_id').notNull(),
    quoteId: uuid('quote_id'),
    holdId: uuid('hold_id'),
    reservationId: uuid('reservation_id'),
    amountMinor: money('amount_minor').notNull(),
    currency: text('currency').notNull(),
    status: text('status')
      .$type<'created' | 'captured' | 'failed' | 'paid_unallocated' | 'refund_pending' | 'refunded'>()
      .notNull()
      .default('created'),
    guestDraft: jsonb('guest_draft').notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    unique('payment_intents_tenant_id_uq').on(t.tenantId, t.id),
    unique('payment_intents_order_uq').on(t.provider, t.providerOrderId),
    tenantFk('payment_intents_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('payment_intents_status_ck', t.status, [
      'created',
      'captured',
      'failed',
      'paid_unallocated',
      'refund_pending',
      'refunded',
    ]),
  ],
);

export const payments = pgTable(
  'payments',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    folioId: uuid('folio_id'),
    paymentIntentId: uuid('payment_intent_id'),
    method: text('method').$type<PaymentMethod>().notNull(),
    reference: text('reference'),
    provider: text('provider'),
    providerPaymentId: text('provider_payment_id'),
    amountMinor: money('amount_minor').notNull(),
    currency: text('currency').notNull(),
    shiftId: uuid('shift_id'),
    businessDate: localDate('business_date').notNull(),
    receivedAt: instant('received_at').notNull(),
    journalEntryId: uuid('journal_entry_id').notNull(),
    createdBy: text('created_by').notNull(),
  },
  (t) => [
    unique('payments_tenant_id_uq').on(t.tenantId, t.id),
    uniqueIndex('payments_provider_uq')
      .on(t.tenantId, t.provider, t.providerPaymentId)
      .where(sql`${t.providerPaymentId} is not null`),
    tenantFk('payments_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('payments_folio_fk', t.tenantId, t.folioId, folios.tenantId, folios.id),
    tenantFk('payments_shift_fk', t.tenantId, t.shiftId, cashShifts.tenantId, cashShifts.id),
    tenantFk('payments_journal_fk', t.tenantId, t.journalEntryId, journalEntries.tenantId, journalEntries.id),
    index('payments_folio_idx').on(t.tenantId, t.folioId),
    index('payments_date_idx').on(t.tenantId, t.propertyId, t.businessDate),
    rawCheck('payments_amount_ck', sql`${t.amountMinor} > 0`),
    oneOf('payments_method_ck', t.method, ['cash', 'upi', 'bank_transfer', 'gateway', 'card_terminal', 'ota_collected', 'company_credit']),
  ],
);

export const paymentAllocations = pgTable(
  'payment_allocations',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    paymentId: uuid('payment_id').notNull(),
    chargeId: uuid('charge_id').notNull(),
    amountMinor: money('amount_minor').notNull(),
    journalEntryId: uuid('journal_entry_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk('allocations_payment_fk', t.tenantId, t.paymentId, payments.tenantId, payments.id),
    tenantFk('allocations_charge_fk', t.tenantId, t.chargeId, folioCharges.tenantId, folioCharges.id),
    tenantFk('allocations_journal_fk', t.tenantId, t.journalEntryId, journalEntries.tenantId, journalEntries.id),
    index('allocations_payment_idx').on(t.tenantId, t.paymentId),
    index('allocations_charge_idx').on(t.tenantId, t.chargeId),
    // Negative releases an earlier allocation when a charge is reduced. Never edits the original row.
    rawCheck('allocations_amount_ck', sql`${t.amountMinor} <> 0`),
  ],
);

export const refunds = pgTable(
  'refunds',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    paymentId: uuid('payment_id').notNull(),
    amountMinor: money('amount_minor').notNull(),
    reason: text('reason').notNull(),
    status: text('status').$type<'pending' | 'completed' | 'failed'>().notNull().default('pending'),
    approvedBy: text('approved_by').notNull(),
    providerRef: text('provider_ref'),
    shiftId: uuid('shift_id'),
    journalEntryId: uuid('journal_entry_id'),
    businessDate: localDate('business_date'),
    createdAt: createdAt(),
    completedAt: instant('completed_at'),
  },
  (t) => [
    unique('refunds_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('refunds_payment_fk', t.tenantId, t.paymentId, payments.tenantId, payments.id),
    tenantFk('refunds_shift_fk', t.tenantId, t.shiftId, cashShifts.tenantId, cashShifts.id),
    oneOf('refunds_status_ck', t.status, ['pending', 'completed', 'failed']),
    rawCheck('refunds_amount_ck', sql`${t.amountMinor} > 0`),
  ],
);

export const cashMovements = pgTable(
  'cash_movements',
  {
    id: pk(),
    tenantId: tenantRef(),
    shiftId: uuid('shift_id').notNull(),
    kind: text('kind').$type<'drop' | 'payout'>().notNull(),
    amountMinor: money('amount_minor').notNull(),
    note: text('note').notNull().default(''),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk('cash_movements_shift_fk', t.tenantId, t.shiftId, cashShifts.tenantId, cashShifts.id),
    oneOf('cash_movements_kind_ck', t.kind, ['drop', 'payout']),
    rawCheck('cash_movements_amount_ck', sql`${t.amountMinor} > 0`),
  ],
);

export const invoiceSequences = pgTable(
  'invoice_sequences',
  {
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    series: text('series').notNull(),
    nextNumber: integer('next_number').notNull().default(1),
  },
  (t) => [
    primaryKey({ name: 'invoice_sequences_pk', columns: [t.tenantId, t.propertyId, t.series] }),
    tenantFk('invoice_sequences_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
  ],
);

export const invoices = pgTable(
  'invoices',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    folioId: uuid('folio_id').notNull(),
    number: text('number').notNull(),
    kind: text('kind').$type<'invoice' | 'credit_note'>().notNull().default('invoice'),
    referencesInvoiceId: uuid('references_invoice_id'),
    snapshot: jsonb('snapshot').notNull(),
    totalMinor: money('total_minor').notNull(),
    issuedAt: instant('issued_at').notNull(),
    businessDate: localDate('business_date').notNull(),
    issuedBy: text('issued_by').notNull(),
  },
  (t) => [
    unique('invoices_number_uq').on(t.tenantId, t.propertyId, t.number),
    tenantFk('invoices_folio_fk', t.tenantId, t.folioId, folios.tenantId, folios.id),
    tenantFk('invoices_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('invoices_kind_ck', t.kind, ['invoice', 'credit_note']),
  ],
);

export const expenses = pgTable(
  'expenses',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    category: text('category').notNull(),
    description: text('description').notNull(),
    vendorName: text('vendor_name'),
    netMinor: money('net_minor').notNull(),
    taxMinor: money('tax_minor').notNull().default(0),
    paidVia: text('paid_via').$type<'cash' | 'bank' | 'payable'>().notNull(),
    /** The drawer cash came out of, when it did. */
    shiftId: uuid('shift_id'),
    receiptRef: text('receipt_ref'),
    status: text('status').$type<'pending_approval' | 'approved' | 'rejected'>().notNull(),
    approvedBy: text('approved_by'),
    serviceDate: localDate('service_date').notNull(),
    businessDate: localDate('business_date').notNull(),
    journalEntryId: uuid('journal_entry_id'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('expenses_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('expenses_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('expenses_status_ck', t.status, ['pending_approval', 'approved', 'rejected']),
    oneOf('expenses_paid_via_ck', t.paidVia, ['cash', 'bank', 'payable']),
  ],
);

export const dayCloseRuns = pgTable(
  'day_close_runs',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    businessDate: localDate('business_date').notNull(),
    status: text('status').$type<'validating' | 'posting' | 'reconciling' | 'closed' | 'failed'>().notNull(),
    inputWatermark: money('input_watermark'),
    checks: jsonb('checks').notNull().default([]),
    waivers: jsonb('waivers').notNull().default({}),
    progress: jsonb('progress').notNull().default({}),
    error: text('error'),
    startedBy: text('started_by').notNull(),
    startedAt: instant('started_at').notNull(),
    finishedAt: instant('finished_at'),
  },
  (t) => [
    unique('day_close_runs_tenant_id_uq').on(t.tenantId, t.id),
    unique('day_close_runs_date_uq').on(t.tenantId, t.propertyId, t.businessDate),
    tenantFk('day_close_runs_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('day_close_runs_status_ck', t.status, ['validating', 'posting', 'reconciling', 'closed', 'failed']),
  ],
);

/** Immutable sign-off. Later corrections post to open periods and reference this date. */
export const dayCloseSnapshots = pgTable(
  'day_close_snapshots',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    businessDate: localDate('business_date').notNull(),
    runId: uuid('run_id').notNull(),
    snapshot: jsonb('snapshot').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('day_close_snapshots_date_uq').on(t.tenantId, t.propertyId, t.businessDate),
    tenantFk('snapshots_run_fk', t.tenantId, t.runId, dayCloseRuns.tenantId, dayCloseRuns.id),
    tenantFk('snapshots_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
  ],
);
