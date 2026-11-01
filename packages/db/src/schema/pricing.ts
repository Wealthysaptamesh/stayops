import { boolean, index, integer, jsonb, pgTable, primaryKey, text, unique, uuid } from 'drizzle-orm/pg-core';
import { properties } from './access';
import { roomTypes, sellableProducts } from './hotel';
import { createdAt, instant, localDate, money, oneOf, pk, propertyRef, tenantFk, tenantRef } from './helpers';

export const ratePlans = pgTable(
  'rate_plans',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    kind: text('kind').$type<'public' | 'corporate' | 'group'>().notNull().default('public'),
    /** Protected plans are never touched by bulk edits or pricing rules. */
    protected: boolean('protected').notNull().default(false),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    unique('rate_plans_tenant_id_uq').on(t.tenantId, t.id),
    unique('rate_plans_code_uq').on(t.tenantId, t.propertyId, t.code),
    tenantFk('rate_plans_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('rate_plans_kind_ck', t.kind, ['public', 'corporate', 'group']),
  ],
);

export const rateDays = pgTable(
  'rate_days',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    roomTypeId: uuid('room_type_id').notNull(),
    ratePlanId: uuid('rate_plan_id').notNull(),
    stayDate: localDate('stay_date').notNull(),
    amountMinor: money('amount_minor').notNull(),
    locked: boolean('locked').notNull().default(false),
    version: integer('version').notNull().default(1),
    updatedAt: instant('updated_at').notNull().defaultNow(),
    lastBatchId: uuid('last_batch_id'),
  },
  (t) => [
    unique('rate_days_tenant_id_uq').on(t.tenantId, t.id),
    unique('rate_days_cell_uq').on(t.tenantId, t.propertyId, t.roomTypeId, t.ratePlanId, t.stayDate),
    tenantFk('rate_days_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('rate_days_room_type_fk', t.tenantId, t.roomTypeId, roomTypes.tenantId, roomTypes.id),
    tenantFk('rate_days_plan_fk', t.tenantId, t.ratePlanId, ratePlans.tenantId, ratePlans.id),
  ],
);

export const rateGuardrails = pgTable(
  'rate_guardrails',
  {
    tenantId: tenantRef(),
    roomTypeId: uuid('room_type_id').notNull(),
    ratePlanId: uuid('rate_plan_id').notNull(),
    floorMinor: money('floor_minor').notNull(),
    ceilingMinor: money('ceiling_minor').notNull(),
  },
  (t) => [
    primaryKey({ name: 'rate_guardrails_pk', columns: [t.tenantId, t.roomTypeId, t.ratePlanId] }),
    tenantFk('rate_guardrails_type_fk', t.tenantId, t.roomTypeId, roomTypes.tenantId, roomTypes.id),
    tenantFk('rate_guardrails_plan_fk', t.tenantId, t.ratePlanId, ratePlans.tenantId, ratePlans.id),
  ],
);

/** Per-guest-count supplements. Distinct from occupancy-percentage filters on bulk edits. */
export const occupancySupplements = pgTable(
  'occupancy_supplements',
  {
    tenantId: tenantRef(),
    roomTypeId: uuid('room_type_id').notNull(),
    ratePlanId: uuid('rate_plan_id').notNull(),
    extraAdultMinor: money('extra_adult_minor').notNull().default(0),
    extraChildMinor: money('extra_child_minor').notNull().default(0),
  },
  (t) => [
    primaryKey({ name: 'occupancy_supplements_pk', columns: [t.tenantId, t.roomTypeId, t.ratePlanId] }),
    tenantFk('occupancy_supplements_type_fk', t.tenantId, t.roomTypeId, roomTypes.tenantId, roomTypes.id),
    tenantFk('occupancy_supplements_plan_fk', t.tenantId, t.ratePlanId, ratePlans.tenantId, ratePlans.id),
  ],
);

/** Immutable quote: the price a guest or clerk was shown. */
export const quotes = pgTable(
  'quotes',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    productId: uuid('product_id').notNull(),
    ratePlanId: uuid('rate_plan_id').notNull(),
    checkIn: localDate('check_in').notNull(),
    checkOut: localDate('check_out').notNull(),
    adults: integer('adults').notNull(),
    children: integer('children').notNull().default(0),
    breakdown: jsonb('breakdown').notNull(),
    totalMinor: money('total_minor').notNull(),
    currency: text('currency').notNull(),
    expiresAt: instant('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('quotes_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('quotes_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('quotes_product_fk', t.tenantId, t.productId, sellableProducts.tenantId, sellableProducts.id),
    tenantFk('quotes_plan_fk', t.tenantId, t.ratePlanId, ratePlans.tenantId, ratePlans.id),
  ],
);

export const bulkBatches = pgTable(
  'bulk_batches',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    status: text('status').$type<'previewed' | 'committed' | 'expired' | 'rolled_back'>().notNull(),
    operation: jsonb('operation').notNull(),
    scope: jsonb('scope').notNull(),
    scopeHash: text('scope_hash').notNull(),
    rollbackOf: uuid('rollback_of'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    expiresAt: instant('expires_at').notNull(),
    committedAt: instant('committed_at'),
    committedBy: text('committed_by'),
  },
  (t) => [
    unique('bulk_batches_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('bulk_batches_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('bulk_batches_status_ck', t.status, ['previewed', 'committed', 'expired', 'rolled_back']),
  ],
);

export const bulkCellChanges = pgTable(
  'bulk_cell_changes',
  {
    id: pk(),
    tenantId: tenantRef(),
    batchId: uuid('batch_id').notNull(),
    rateDayId: uuid('rate_day_id').notNull(),
    roomTypeId: uuid('room_type_id').notNull(),
    ratePlanId: uuid('rate_plan_id').notNull(),
    stayDate: localDate('stay_date').notNull(),
    beforeMinor: money('before_minor').notNull(),
    afterMinor: money('after_minor').notNull(),
    baselineVersion: integer('baseline_version').notNull(),
    appliedVersion: integer('applied_version'),
    /** Set when this cell is shown in the preview but will not be changed. */
    excludedReason: text('excluded_reason'),
    clamped: text('clamped'),
  },
  (t) => [
    tenantFk('bulk_cells_batch_fk', t.tenantId, t.batchId, bulkBatches.tenantId, bulkBatches.id),
    tenantFk('bulk_cells_rate_day_fk', t.tenantId, t.rateDayId, rateDays.tenantId, rateDays.id),
    index('bulk_cells_batch_idx').on(t.tenantId, t.batchId),
  ],
);

/** Dated, location-scoped, verified. Never assumed to repeat on the same Gregorian date. */
export const eventCalendarEntries = pgTable(
  'event_calendar_entries',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    name: text('name').notNull(),
    location: text('location').notNull(),
    fromDate: localDate('from_date').notNull(),
    toDate: localDate('to_date').notNull(),
    factorBp: integer('factor_bp').notNull(),
    source: text('source').notNull(),
    verifiedBy: text('verified_by'),
    /** Synthetic fixtures stay labelled so they are never mistaken for verified festival dates. */
    synthetic: boolean('synthetic').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [tenantFk('events_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id)],
);

export const pricingRuleSets = pgTable(
  'pricing_rule_sets',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    version: integer('version').notNull(),
    active: boolean('active').notNull().default(true),
    /** weekday factors (0=Sun..6=Sat), seasons, lead-time and occupancy steps as configured by the property. */
    config: jsonb('config').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('pricing_rule_sets_version_uq').on(t.tenantId, t.propertyId, t.version),
    tenantFk('pricing_rule_sets_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
  ],
);

export const recommendations = pgTable(
  'recommendations',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    roomTypeId: uuid('room_type_id').notNull(),
    ratePlanId: uuid('rate_plan_id').notNull(),
    stayDate: localDate('stay_date').notNull(),
    currentMinor: money('current_minor').notNull(),
    suggestedMinor: money('suggested_minor').notNull(),
    computationMode: text('computation_mode').$type<'rules'>().notNull().default('rules'),
    ruleSetVersion: integer('rule_set_version').notNull(),
    inputs: jsonb('inputs').notNull(),
    reasons: jsonb('reasons').notNull(),
    status: text('status').$type<'pending' | 'approved' | 'rejected' | 'superseded'>().notNull().default('pending'),
    decidedBy: text('decided_by'),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk('recommendations_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    index('recommendations_lookup_idx').on(t.tenantId, t.propertyId, t.stayDate),
    oneOf('recommendations_status_ck', t.status, ['pending', 'approved', 'rejected', 'superseded']),
  ],
);
