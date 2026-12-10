import { z } from 'zod';

/** A date on the calendar. The pattern alone lets 2026-13-45 reach the database and rolls 30 February into March. */
export function isLocalDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const localDate = z.string().refine(isLocalDate, 'Use a date in YYYY-MM-DD format');
const uuid = z.uuid();
const minor = z.number().int('Use whole paise');
const positiveMinor = minor.positive('Must be more than zero');

/**
 * The most one payment, refund or cash movement may be: ₹1 crore. A 10 to 100 room hotel does not take more in one
 * go, and a typing slip of a few extra digits must not reach the ledger. Larger sums are recorded in parts.
 */
export const MAX_PAYMENT_MINOR = 1_00_00_000_00;
const paymentMinor = positiveMinor.max(MAX_PAYMENT_MINOR, `One payment can be at most ₹${(MAX_PAYMENT_MINOR / 100).toLocaleString('en-IN')}. Record larger amounts in parts.`);
const nonEmpty = z.string().trim().min(1, 'This is required');
const idempotencyKey = z.string().min(8).max(200);

/** Synthetic accounts for the labelled development sign-in. They exist only in seeded local data. */
export const DEMO_ACCOUNTS = [
  { subject: 'demo:manager', name: 'Meera Joshi', role: 'Hotel manager', hotel: 'The Saffron Courtyard', home: '/today' },
  { subject: 'demo:reception', name: 'Arjun Nair', role: 'Reception and cashier', hotel: 'The Saffron Courtyard', home: '/today' },
  { subject: 'demo:housekeeper', name: 'Sunita Devi', role: 'Housekeeping', hotel: 'The Saffron Courtyard', home: '/staff' },
  { subject: 'demo:revenue', name: 'Kabir Sethi', role: 'Revenue manager', hotel: 'The Saffron Courtyard', home: '/revenue' },
  { subject: 'demo:accountant', name: 'Neha Bansal', role: 'Accountant', hotel: 'The Saffron Courtyard', home: '/finance' },
  { subject: 'demo:owner', name: 'Anaya Kapoor', role: 'Owner', hotel: 'The Saffron Courtyard', home: '/today' },
  { subject: 'demo:neem-manager', name: 'Imran Qureshi', role: 'Hotel manager', hotel: 'Neem Tree Residency (second tenant)', home: '/today' },
] as const;

export const BOOKING_SOURCES = ['ota', 'website', 'walk_in', 'phone', 'whatsapp', 'corporate', 'agent', 'other'] as const;
export const PAYMENT_METHODS = ['cash', 'upi', 'bank_transfer', 'gateway', 'card_terminal'] as const;

export const devSignInSchema = z.object({ subject: nonEmpty });

/**
 * A price a night set by hand for one booking, in paise, instead of the rate card. Staff routes only, and only for a
 * role that may set prices. Tax is still added from the hotel's tax rules. At most ₹10,00,000 a night.
 */
export const nightlyRateMinor = z.number('Enter the price a night as an amount').int('Enter the price a night in whole paise').min(1, 'The price a night must be more than zero').max(100_000_000, 'The price a night can be at most ₹10,00,000');

export const quoteSchema = z.object({
  productId: uuid,
  ratePlanId: uuid,
  checkIn: localDate,
  checkOut: localDate,
  adults: z.number().int().min(1).max(40),
  children: z.number().int().min(0).max(40).default(0),
  nightlyRateMinor: nightlyRateMinor.optional(),
});

export const createReservationSchema = z.object({
  source: z.enum(BOOKING_SOURCES),
  guest: z.object({ fullName: nonEmpty.max(200), phone: z.string().trim().max(40).optional(), email: z.email().optional().or(z.literal('').transform(() => undefined)) }),
  payerType: z.enum(['guest', 'company', 'agent', 'ota']).default('guest'),
  companyId: uuid.optional(),
  leadSource: z.string().trim().max(200).optional(),
  notes: z.string().max(2000).optional(),
  status: z.enum(['held', 'confirmed']).default('confirmed'),
  items: z
    .array(
      z.object({
        productId: uuid,
        ratePlanId: uuid,
        checkIn: localDate,
        checkOut: localDate,
        adults: z.number().int().min(1).max(40),
        children: z.number().int().min(0).max(40).default(0),
        roomId: uuid.optional(),
        fixedAssignment: z.boolean().optional(),
        nightlyRateMinor: nightlyRateMinor.optional(),
      }),
    )
    .min(1, 'Add at least one room'),
  idempotencyKey,
});

export const moveItemSchema = z.object({
  expectedVersion: z.number().int(),
  checkIn: localDate.optional(),
  checkOut: localDate.optional(),
  roomId: uuid.optional(),
  fixedAssignment: z.boolean().optional(),
});

export const cancelSchema = z.object({ expectedVersion: z.number().int(), reason: nonEmpty.max(500), noShow: z.boolean().optional() });
export const checkInSchema = z.object({ expectedVersion: z.number().int(), overrideReason: z.string().trim().max(500).optional() });
export const checkOutSchema = z.object({
  expectedVersion: z.number().int(),
  disposition: z.enum(['settled', 'transfer_to_ar']),
  departure: localDate.optional(),
  earlyDepartureCharge: z.object({ netMinor: positiveMinor, reason: nonEmpty.max(300) }).optional(),
  buyerGstin: z.string().trim().max(15).nullable().optional(),
});

export const collectPaymentSchema = z.object({
  method: z.enum(PAYMENT_METHODS),
  amountMinor: paymentMinor,
  reference: z.string().trim().max(120).optional(),
  idempotencyKey,
});
export const addonSchema = z.object({
  sourceLineId: uuid,
  description: nonEmpty.max(200),
  netMinor: positiveMinor,
  serviceDate: localDate,
  category: z.string().trim().max(50).optional(),
});
export const refundSchema = z.object({ amountMinor: paymentMinor, reason: nonEmpty.max(500) });
export const refundDecisionSchema = z.object({ outcome: z.enum(['completed', 'failed']), providerRef: z.string().max(120).optional(), error: z.string().max(500).optional() });

export const openShiftSchema = z.object({ openingFloatMinor: minor.nonnegative() });
export const cashDropSchema = z.object({ amountMinor: paymentMinor, note: z.string().max(300).optional(), kind: z.enum(['drop', 'payout']).optional() });
export const closeShiftSchema = z.object({ countedMinor: minor.nonnegative() });
export const reviewShiftSchema = z.object({ note: z.string().max(500) });

export const expenseSchema = z.object({
  category: nonEmpty.max(100),
  description: nonEmpty.max(300),
  vendorName: z.string().trim().max(200).optional(),
  netMinor: positiveMinor,
  taxMinor: minor.nonnegative().optional(),
  paidVia: z.enum(['cash', 'bank', 'payable']),
  receiptRef: z.string().max(200).optional(),
});
export const expenseDecisionSchema = z.object({ approve: z.boolean(), reason: z.string().max(300).optional() });

export const maintenanceSchema = z.object({ roomId: uuid, from: localDate, to: localDate, reason: nonEmpty.max(300) });

/** GST registration, GSTIN and room tax slabs. Amounts are paise; rates are basis points (500 = 5%). */
export const taxSettingsSchema = z.object({
  gstStatus: z.enum(['registered', 'not_registered']),
  gstin: z.string().trim().max(15).nullable().optional(),
  roomSlabs: z
    .array(z.object({ fromMinor: z.number().int().min(0), belowMinor: z.number().int().positive().nullable(), rateBp: z.number().int().min(0).max(10_000), note: z.string().trim().max(120).optional() }))
    .max(10)
    .optional(),
});

export const taskTransitionSchema = z.object({ expectedVersion: z.number().int(), status: z.enum(['dirty', 'assigned', 'cleaning', 'clean', 'inspected']) });
export const taskAssignSchema = z.object({ expectedVersion: z.number().int(), assigneeMembershipId: uuid.nullable().default(null), assigneeLabel: nonEmpty.max(120) });
export const taskCreateSchema = z.object({ roomId: uuid, kind: z.enum(['stayover', 'request']), notes: z.string().max(500).optional(), priority: z.enum(['normal', 'urgent']).optional() });

const bulkScope = z.object({
  roomTypeIds: z.array(uuid).optional(),
  ratePlanIds: z.array(uuid).optional(),
  from: localDate,
  to: localDate,
  weekdays: z.array(z.number().int().min(0).max(6)).optional(),
  minOccupancyBp: z.number().int().min(0).max(10_000).optional(),
  maxOccupancyBp: z.number().int().min(0).max(10_000).optional(),
});
export const bulkPreviewSchema = z.object({
  scope: bulkScope,
  operation: z.discriminatedUnion('type', [
    z.object({ type: z.literal('set'), valueMinor: positiveMinor }),
    z.object({ type: z.literal('add'), valueMinor: minor }),
    z.object({ type: z.literal('percent'), bp: z.number().int().min(-9000).max(30_000) }),
  ]),
});
export const bulkCommitSchema = z.object({ idempotencyKey });
export const rateCellSchema = z.object({ expectedVersion: z.number().int(), amountMinor: positiveMinor });
export const rateLockSchema = z.object({ locked: z.boolean() });
export const guardrailSchema = z.object({ roomTypeId: uuid, ratePlanId: uuid, floorMinor: positiveMinor, ceilingMinor: positiveMinor });
export const recommendationGenerateSchema = z.object({ ratePlanId: uuid, from: localDate, to: localDate });
export const recommendationApproveSchema = z.object({ ids: z.array(uuid).min(1), idempotencyKey });
export const ruleSetSchema = z.object({
  weekdayFactorsBp: z.array(z.number().int().min(1000).max(50_000)).length(7),
  seasons: z.array(z.object({ from: localDate, to: localDate, factorBp: z.number().int(), name: nonEmpty })).default([]),
  occupancySteps: z.array(z.object({ minOccupancyBp: z.number().int(), factorBp: z.number().int() })).default([]),
  leadTimeSteps: z.array(z.object({ minDaysOut: z.number().int(), factorBp: z.number().int() })).default([]),
});

export const dayCloseSchema = z.object({ businessDate: localDate, waivers: z.record(z.string(), z.string().trim().max(500)).default({}) });
export const exceptionResolveSchema = z.object({ action: z.enum(['allocate', 'keep_protected', 'cancel_reservation', 'retry_event', 'note']), note: nonEmpty.max(500) });

export const channelEventSchema = z.object({
  eventKey: nonEmpty.max(200),
  externalReservationId: nonEmpty.max(200),
  sourceRevision: z.number().int().min(1),
  kind: z.enum(['new', 'modified', 'cancelled']),
  stay: z.object({
    externalRoomId: nonEmpty,
    externalRateId: nonEmpty,
    checkIn: localDate,
    checkOut: localDate,
    adults: z.number().int().min(1),
    children: z.number().int().min(0).default(0),
    guestName: nonEmpty.max(200),
    nightlyMinor: positiveMinor,
  }).refine((s) => s.checkOut > s.checkIn, { message: 'Check-out must be after check-in', path: ['checkOut'] }),
});

export const siteContentSchema = z.object({
  heading: z.string().max(200).default(''),
  tagline: z.string().max(300).default(''),
  about: z.string().max(4000).default(''),
  address: z.string().max(300).default(''),
  phone: z.string().max(40).default(''),
  email: z.string().max(200).default(''),
  policies: z.string().max(4000).default(''),
  amenities: z.array(z.string().max(60)).max(30).default([]),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#174D40'),
  imageNote: z.string().max(200).optional(),
});
export const sitePublishSchema = z.object({ version: z.number().int().min(1) });

export const publicSearchSchema = z.object({
  checkIn: localDate,
  checkOut: localDate,
  adults: z.coerce.number().int().min(1).max(40),
  children: z.coerce.number().int().min(0).max(40).default(0),
});
export const publicQuoteSchema = z.object({ productId: uuid, ratePlanId: uuid, checkIn: localDate, checkOut: localDate, adults: z.number().int().min(1).max(40), children: z.number().int().min(0).max(40).default(0) });
export const publicBookingSchema = z.object({
  quoteId: uuid,
  guest: z.object({ fullName: nonEmpty.max(200), phone: z.string().trim().max(40).refine((v) => /^\+?[\d\s().-]+$/.test(v) && v.replace(/\D/g, '').length >= 6, 'Enter a phone number'), email: z.email('Enter a valid email address') }),
});
export const publicEventSchema = z.object({
  sessionId: z.string().min(8).max(100),
  kind: z.enum(['session', 'search', 'results', 'checkout', 'booking']),
  consent: z.boolean(),
  campaign: z.record(z.string(), z.string().max(120)).optional(),
  bookingRef: z.string().max(40).optional(),
});
export const simulatorPaySchema = z.object({ paymentIntentId: uuid, outcome: z.enum(['captured', 'failed']) });

export const chargeReverseSchema = z.object({ reason: nonEmpty.max(500) });
export const chargeAdjustSchema = z.object({ deltaNetMinor: minor, reason: nonEmpty.max(500), idempotencyKey });
export const nightlyRateSchema = z.object({ serviceDate: localDate, netMinor: positiveMinor, reason: nonEmpty.max(500), componentId: z.string().max(60).optional() });
export const creditNoteSchema = z.object({ chargeId: uuid.optional(), netMinor: positiveMinor, reason: nonEmpty.max(500), idempotencyKey });

export const groupBlockSchema = z.object({
  name: nonEmpty.max(200),
  contactName: nonEmpty.max(200),
  companyId: uuid.optional(),
  roomTypeId: uuid,
  from: localDate,
  to: localDate,
  quantity: z.number().int().min(1).max(200),
  negotiatedNetMinor: positiveMinor,
  releaseOn: localDate,
});
export const groupPickupSchema = z.object({
  guest: z.object({ fullName: nonEmpty.max(200), phone: z.string().trim().max(40).optional(), email: z.email().optional().or(z.literal('').transform(() => undefined)) }),
  adults: z.number().int().min(1).max(40),
  children: z.number().int().min(0).max(40).default(0),
  idempotencyKey,
});
export const groupReleaseSchema = z.object({ reason: nonEmpty.max(500) });

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time in HH:MM format');
export const staffShiftSchema = z.object({ membershipId: uuid, startDate: localDate, startTime: clockTime, endTime: clockTime });
export const punchSchema = z.object({ action: z.enum(['in', 'out']) });
export const correctionSchema = z.object({
  membershipId: uuid.optional(),
  punchId: uuid.optional(),
  action: z.enum(['in', 'out']),
  correctedAt: z.iso.datetime({ offset: true }),
  reason: nonEmpty.max(500),
});
export const correctionDecisionSchema = z.object({ approve: z.boolean(), note: z.string().max(500).optional() });

const quantityMilli = z.number().int('Use whole thousandths of a unit');
export const supplierSchema = z.object({ name: nonEmpty.max(200), taxRegistration: z.string().trim().max(40).optional(), phone: z.string().trim().max(40).optional() });
export const stockItemSchema = z.object({ name: nonEmpty.max(200), unit: nonEmpty.max(30), category: z.string().trim().max(60).optional(), reorderLevelMilli: quantityMilli.nonnegative().optional() });
export const stockMovementSchema = z.object({
  kind: z.enum(['opening', 'issue', 'return', 'wastage', 'adjustment']),
  quantityMilli,
  department: z.string().trim().max(60).optional(),
  reason: z.string().trim().max(500).optional(),
});
export const stockReverseSchema = z.object({ reason: nonEmpty.max(500) });
export const purchaseOrderSchema = z.object({
  supplierId: uuid,
  lines: z.array(z.object({ itemId: uuid, quantityMilli: quantityMilli.positive(), unitCostMinor: minor.nonnegative() })).min(1, 'Add at least one item'),
  notes: z.string().max(500).optional(),
  idempotencyKey,
});
export const purchaseDecisionSchema = z.object({ approve: z.boolean(), note: z.string().max(500).optional() });
export const goodsReceiptSchema = z.object({
  lines: z.array(z.object({ orderLineId: uuid, quantityMilli: quantityMilli.positive() })).min(1, 'Enter what was received'),
  note: z.string().max(500).optional(),
  idempotencyKey,
});
export const billSchema = z.object({
  supplierId: uuid,
  orderId: uuid.optional(),
  invoiceNumber: nonEmpty.max(80),
  billDate: localDate,
  dueDate: localDate,
  category: nonEmpty.max(60),
  netMinor: positiveMinor,
  taxMinor: minor.nonnegative(),
  attachmentRef: z.string().max(200).optional(),
  confirmDuplicate: z.string().trim().max(300).optional(),
  idempotencyKey,
});
export const billPaymentSchema = z.object({ amountMinor: positiveMinor, method: z.enum(['cash', 'bank']), reference: z.string().trim().max(120).optional(), idempotencyKey });
export const settlementSchema = z.object({
  payerType: z.enum(['ota', 'company', 'agent']),
  payerName: nonEmpty.max(200),
  reference: nonEmpty.max(120),
  receivedMinor: minor.nonnegative(),
  commissionMinor: minor.nonnegative(),
  otherDeductionsMinor: minor.nonnegative().optional(),
  receivedOn: localDate,
  matches: z.array(z.object({ folioId: uuid, amountMinor: positiveMinor })).min(1, 'Match this settlement to at least one bill'),
  idempotencyKey,
});

export const linkedEnabledSchema = z.object({ enabled: z.boolean() });
export const linkedProductSchema = z.object({ code: nonEmpty.max(30), name: nonEmpty.max(120), kind: z.enum(['fixed_combination', 'buyout']), roomIds: z.array(uuid).min(1, 'Choose at least one room') });
export const entireOnlySchema = z.object({ wholeProductId: uuid, from: localDate, to: localDate, reason: nonEmpty.max(300) });
export const entireOnlyRemoveSchema = z.object({ reason: nonEmpty.max(300) });

export const importPreviewSchema = z.object({ kind: z.enum(['reservations', 'opening_balances']), csv: z.string().min(1, 'Choose a file').max(4_000_000, 'This file is too large'), connectionId: uuid.optional() });
export const importCommitSchema = z.object({ approvedControlTotalMinor: minor.nonnegative().optional() });

export type CreateReservationBody = z.infer<typeof createReservationSchema>;
export type BulkPreviewBody = z.infer<typeof bulkPreviewSchema>;
