import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, index, integer, jsonb, pgTable, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { memberships, properties } from './access';
import { roomTypes, sellableProducts } from './hotel';
import { folios, journalEntries, payments } from './finance';
import { companies } from './reservations';
import { createdAt, instant, localDate, money, oneOf, pk, propertyRef, rawCheck, tenantFk, tenantRef } from './helpers';

/** Quantities are integer thousandths of a unit, so stock is never a floating-point number. */
const quantity = (name: string) => bigint(name, { mode: 'number' });

export const groupBlocks = pgTable(
  'group_blocks',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    name: text('name').notNull(),
    contactName: text('contact_name').notNull(),
    companyId: uuid('company_id'),
    roomTypeId: uuid('room_type_id').notNull(),
    ratePlanId: uuid('rate_plan_id').notNull(),
    fromDate: localDate('from_date').notNull(),
    toDate: localDate('to_date').notNull(),
    quantity: integer('quantity').notNull(),
    negotiatedNetMinor: money('negotiated_net_minor').notNull(),
    releaseOn: localDate('release_on').notNull(),
    status: text('status').$type<'open' | 'released'>().notNull().default('open'),
    releaseReason: text('release_reason'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('group_blocks_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('group_blocks_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('group_blocks_type_fk', t.tenantId, t.roomTypeId, roomTypes.tenantId, roomTypes.id),
    tenantFk('group_blocks_company_fk', t.tenantId, t.companyId, companies.tenantId, companies.id),
    index('group_blocks_status_idx').on(t.tenantId, t.propertyId, t.status),
    oneOf('group_blocks_status_ck', t.status, ['open', 'released']),
    rawCheck('group_blocks_quantity_ck', sql`${t.quantity} > 0`),
    rawCheck('group_blocks_dates_ck', sql`${t.toDate} > ${t.fromDate}`),
  ],
);

export const staffShifts = pgTable(
  'staff_shifts',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    membershipId: uuid('membership_id').notNull(),
    /** The date the shift starts. An overnight shift belongs to this date. */
    startDate: localDate('start_date').notNull(),
    startsAt: instant('starts_at').notNull(),
    endsAt: instant('ends_at').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('staff_shifts_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('shifts_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('shifts_membership_fk', t.tenantId, t.membershipId, memberships.tenantId, memberships.id),
    index('shifts_lookup_idx').on(t.tenantId, t.propertyId, t.startDate),
    rawCheck('shifts_times_ck', sql`${t.endsAt} > ${t.startsAt}`),
  ],
);

/** Append-only. Corrections are a separate overlay, so the raw record of what happened survives. */
export const attendancePunches = pgTable(
  'attendance_punches',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    membershipId: uuid('membership_id').notNull(),
    action: text('action').$type<'in' | 'out'>().notNull(),
    at: instant('at').notNull(),
    source: text('source').$type<'self' | 'kiosk'>().notNull(),
    recordedBy: text('recorded_by').notNull(),
  },
  (t) => [
    unique('attendance_punches_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('punches_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('punches_membership_fk', t.tenantId, t.membershipId, memberships.tenantId, memberships.id),
    index('punches_lookup_idx').on(t.tenantId, t.propertyId, t.at),
    oneOf('punches_action_ck', t.action, ['in', 'out']),
    oneOf('punches_source_ck', t.source, ['self', 'kiosk']),
  ],
);

export const attendanceCorrections = pgTable(
  'attendance_corrections',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    membershipId: uuid('membership_id').notNull(),
    punchId: uuid('punch_id'),
    action: text('action').$type<'in' | 'out'>().notNull(),
    correctedAt: instant('corrected_at').notNull(),
    reason: text('reason').notNull(),
    status: text('status').$type<'pending' | 'approved' | 'rejected'>().notNull().default('pending'),
    requestedBy: text('requested_by').notNull(),
    decidedBy: text('decided_by'),
    decidedAt: instant('decided_at'),
    decisionNote: text('decision_note'),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk('corrections_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('corrections_membership_fk', t.tenantId, t.membershipId, memberships.tenantId, memberships.id),
    tenantFk('corrections_punch_fk', t.tenantId, t.punchId, attendancePunches.tenantId, attendancePunches.id),
    oneOf('corrections_action_ck', t.action, ['in', 'out']),
    oneOf('corrections_status_ck', t.status, ['pending', 'approved', 'rejected']),
  ],
);

export const suppliers = pgTable(
  'suppliers',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    name: text('name').notNull(),
    taxRegistration: text('tax_registration'),
    phone: text('phone'),
    createdAt: createdAt(),
  },
  (t) => [unique('suppliers_tenant_id_uq').on(t.tenantId, t.id), tenantFk('suppliers_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id)],
);

export const stockItems = pgTable(
  'stock_items',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    name: text('name').notNull(),
    category: text('category').notNull().default('Consumables'),
    unit: text('unit').notNull(),
    reorderLevelMilli: quantity('reorder_level_milli').notNull().default(0),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    unique('stock_items_tenant_id_uq').on(t.tenantId, t.id),
    unique('stock_items_name_uq').on(t.tenantId, t.propertyId, t.name),
    tenantFk('stock_items_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
  ],
);

/** Append-only. The balance is always the sum of these, so history always explains it. */
export const stockMovements = pgTable(
  'stock_movements',
  {
    id: pk(),
    /** History order, independent of clock resolution. */
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    itemId: uuid('item_id').notNull(),
    kind: text('kind').$type<'opening' | 'receipt' | 'issue' | 'return' | 'wastage' | 'adjustment' | 'reversal'>().notNull(),
    quantityMilli: quantity('quantity_milli').notNull(),
    unitCostMinor: money('unit_cost_minor'),
    department: text('department'),
    reason: text('reason'),
    sourceType: text('source_type'),
    sourceId: uuid('source_id'),
    reversesMovementId: uuid('reverses_movement_id'),
    createdBy: text('created_by').notNull(),
    at: instant('at').notNull(),
  },
  (t) => [
    unique('stock_movements_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('movements_item_fk', t.tenantId, t.itemId, stockItems.tenantId, stockItems.id),
    tenantFk('movements_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    index('movements_item_idx').on(t.tenantId, t.itemId, t.at),
    oneOf('movements_kind_ck', t.kind, ['opening', 'receipt', 'issue', 'return', 'wastage', 'adjustment', 'reversal']),
    rawCheck('movements_quantity_ck', sql`${t.quantityMilli} <> 0`),
  ],
);

export const purchaseOrders = pgTable(
  'purchase_orders',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    supplierId: uuid('supplier_id').notNull(),
    number: text('number').notNull(),
    status: text('status').$type<'pending_approval' | 'approved' | 'rejected' | 'closed'>().notNull(),
    totalMinor: money('total_minor').notNull(),
    notes: text('notes').notNull().default(''),
    requestedBy: text('requested_by').notNull(),
    decidedBy: text('decided_by'),
    createdAt: createdAt(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('purchase_orders_tenant_id_uq').on(t.tenantId, t.id),
    unique('purchase_orders_number_uq').on(t.tenantId, t.propertyId, t.number),
    tenantFk('po_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('po_supplier_fk', t.tenantId, t.supplierId, suppliers.tenantId, suppliers.id),
    oneOf('po_status_ck', t.status, ['pending_approval', 'approved', 'rejected', 'closed']),
  ],
);

export const purchaseOrderLines = pgTable(
  'purchase_order_lines',
  {
    id: pk(),
    tenantId: tenantRef(),
    orderId: uuid('order_id').notNull(),
    itemId: uuid('item_id').notNull(),
    quantityMilli: quantity('quantity_milli').notNull(),
    unitCostMinor: money('unit_cost_minor').notNull(),
  },
  (t) => [
    unique('po_lines_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('po_lines_order_fk', t.tenantId, t.orderId, purchaseOrders.tenantId, purchaseOrders.id),
    tenantFk('po_lines_item_fk', t.tenantId, t.itemId, stockItems.tenantId, stockItems.id),
  ],
);

export const goodsReceipts = pgTable(
  'goods_receipts',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    orderId: uuid('order_id').notNull(),
    businessDate: localDate('business_date').notNull(),
    note: text('note').notNull().default(''),
    journalEntryId: uuid('journal_entry_id'),
    receivedBy: text('received_by').notNull(),
    receivedAt: instant('received_at').notNull(),
  },
  (t) => [
    unique('goods_receipts_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('receipts_order_fk', t.tenantId, t.orderId, purchaseOrders.tenantId, purchaseOrders.id),
    tenantFk('receipts_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('receipts_journal_fk', t.tenantId, t.journalEntryId, journalEntries.tenantId, journalEntries.id),
  ],
);

export const goodsReceiptLines = pgTable(
  'goods_receipt_lines',
  {
    id: pk(),
    tenantId: tenantRef(),
    receiptId: uuid('receipt_id').notNull(),
    orderLineId: uuid('order_line_id').notNull(),
    quantityMilli: quantity('quantity_milli').notNull(),
  },
  (t) => [
    tenantFk('receipt_lines_receipt_fk', t.tenantId, t.receiptId, goodsReceipts.tenantId, goodsReceipts.id),
    tenantFk('receipt_lines_po_line_fk', t.tenantId, t.orderLineId, purchaseOrderLines.tenantId, purchaseOrderLines.id),
    rawCheck('receipt_lines_quantity_ck', sql`${t.quantityMilli} > 0`),
  ],
);

export const supplierBills = pgTable(
  'supplier_bills',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    supplierId: uuid('supplier_id').notNull(),
    orderId: uuid('order_id'),
    invoiceNumber: text('invoice_number').notNull(),
    billDate: localDate('bill_date').notNull(),
    dueDate: localDate('due_date').notNull(),
    category: text('category').notNull(),
    netMinor: money('net_minor').notNull(),
    taxMinor: money('tax_minor').notNull().default(0),
    attachmentRef: text('attachment_ref'),
    /** A second bill with the same number for this supplier is flagged for review, not silently accepted. */
    duplicateOfBillId: uuid('duplicate_of_bill_id'),
    journalEntryId: uuid('journal_entry_id').notNull(),
    businessDate: localDate('business_date').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('supplier_bills_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('bills_supplier_fk', t.tenantId, t.supplierId, suppliers.tenantId, suppliers.id),
    tenantFk('bills_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('bills_order_fk', t.tenantId, t.orderId, purchaseOrders.tenantId, purchaseOrders.id),
    tenantFk('bills_journal_fk', t.tenantId, t.journalEntryId, journalEntries.tenantId, journalEntries.id),
    index('bills_supplier_idx').on(t.tenantId, t.supplierId, t.invoiceNumber),
    rawCheck('bills_amount_ck', sql`${t.netMinor} > 0 and ${t.taxMinor} >= 0`),
  ],
);

export const billPayments = pgTable(
  'bill_payments',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    billId: uuid('bill_id').notNull(),
    amountMinor: money('amount_minor').notNull(),
    method: text('method').$type<'cash' | 'bank'>().notNull(),
    /** The drawer cash came out of, when it did. */
    shiftId: uuid('shift_id'),
    reference: text('reference'),
    businessDate: localDate('business_date').notNull(),
    journalEntryId: uuid('journal_entry_id').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk('bill_payments_bill_fk', t.tenantId, t.billId, supplierBills.tenantId, supplierBills.id),
    tenantFk('bill_payments_journal_fk', t.tenantId, t.journalEntryId, journalEntries.tenantId, journalEntries.id),
    index('bill_payments_bill_idx').on(t.tenantId, t.billId),
    oneOf('bill_payments_method_ck', t.method, ['cash', 'bank']),
    rawCheck('bill_payments_amount_ck', sql`${t.amountMinor} > 0`),
  ],
);

export const settlements = pgTable(
  'settlements',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    payerType: text('payer_type').$type<'ota' | 'company' | 'agent'>().notNull(),
    payerName: text('payer_name').notNull(),
    reference: text('reference').notNull(),
    receivedMinor: money('received_minor').notNull(),
    commissionMinor: money('commission_minor').notNull().default(0),
    otherDeductionsMinor: money('other_deductions_minor').notNull().default(0),
    receivedOn: localDate('received_on').notNull(),
    businessDate: localDate('business_date').notNull(),
    journalEntryId: uuid('journal_entry_id').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('settlements_tenant_id_uq').on(t.tenantId, t.id),
    unique('settlements_reference_uq').on(t.tenantId, t.propertyId, t.payerType, t.reference),
    tenantFk('settlements_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('settlements_journal_fk', t.tenantId, t.journalEntryId, journalEntries.tenantId, journalEntries.id),
    oneOf('settlements_payer_ck', t.payerType, ['ota', 'company', 'agent']),
  ],
);

export const settlementMatches = pgTable(
  'settlement_matches',
  {
    id: pk(),
    tenantId: tenantRef(),
    settlementId: uuid('settlement_id').notNull(),
    folioId: uuid('folio_id').notNull(),
    amountMinor: money('amount_minor').notNull(),
    paymentId: uuid('payment_id').notNull(),
  },
  (t) => [
    tenantFk('matches_settlement_fk', t.tenantId, t.settlementId, settlements.tenantId, settlements.id),
    tenantFk('matches_folio_fk', t.tenantId, t.folioId, folios.tenantId, folios.id),
    tenantFk('matches_payment_fk', t.tenantId, t.paymentId, payments.tenantId, payments.id),
    rawCheck('matches_amount_ck', sql`${t.amountMinor} > 0`),
  ],
);

export const importBatches = pgTable(
  'import_batches',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    kind: text('kind').$type<'reservations' | 'opening_balances'>().notNull(),
    status: text('status').$type<'previewed' | 'committed'>().notNull(),
    fileHash: text('file_hash').notNull(),
    summary: jsonb('summary').notNull().default({}),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    committedAt: instant('committed_at'),
  },
  (t) => [
    unique('import_batches_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('import_batches_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('import_batches_kind_ck', t.kind, ['reservations', 'opening_balances']),
    oneOf('import_batches_status_ck', t.status, ['previewed', 'committed']),
  ],
);

export const importRows = pgTable(
  'import_rows',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    batchId: uuid('batch_id').notNull(),
    rowNumber: integer('row_number').notNull(),
    externalRef: text('external_ref'),
    status: text('status').$type<'valid' | 'rejected' | 'duplicate' | 'imported'>().notNull(),
    reason: text('reason'),
    payload: jsonb('payload').notNull(),
    resultId: uuid('result_id'),
  },
  (t) => [
    tenantFk('import_rows_batch_fk', t.tenantId, t.batchId, importBatches.tenantId, importBatches.id),
    index('import_rows_batch_idx').on(t.tenantId, t.batchId),
    // Replay safety: one source reference imports once per property and kind of record.
    uniqueIndex('import_rows_imported_uq').on(t.tenantId, t.propertyId, t.externalRef).where(sql`${t.status} = 'imported'`),
    oneOf('import_rows_status_ck', t.status, ['valid', 'rejected', 'duplicate', 'imported']),
  ],
);

/** Dated sale rules on linked products. Entire-only pauses child products without cancelling anyone. */
export const salesRestrictions = pgTable(
  'sales_restrictions',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    wholeProductId: uuid('whole_product_id').notNull(),
    fromDate: localDate('from_date').notNull(),
    toDate: localDate('to_date').notNull(),
    reason: text('reason').notNull(),
    active: boolean('active').notNull().default(true),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk('restrictions_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('restrictions_product_fk', t.tenantId, t.wholeProductId, sellableProducts.tenantId, sellableProducts.id),
    index('restrictions_lookup_idx').on(t.tenantId, t.propertyId, t.active),
    rawCheck('restrictions_dates_ck', sql`${t.toDate} > ${t.fromDate}`),
  ],
);
