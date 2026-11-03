import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { BookingSource, ClaimOwnerType, PayerType, ReservationStatus } from '@stayops/domain';
import { properties } from './access';
import { roomTypes, rooms, sellableProducts } from './hotel';
import { ratePlans } from './pricing';
import { createdAt, instant, localDate, money, oneOf, pk, propertyRef, rawCheck, tenantFk, tenantRef } from './helpers';

export const guests = pgTable(
  'guests',
  {
    id: pk(),
    tenantId: tenantRef(),
    fullName: text('full_name').notNull(),
    phone: text('phone'),
    email: text('email'),
    createdAt: createdAt(),
  },
  (t) => [unique('guests_tenant_id_uq').on(t.tenantId, t.id)],
);

export const companies = pgTable(
  'companies',
  {
    id: pk(),
    tenantId: tenantRef(),
    kind: text('kind').$type<'company' | 'agent' | 'ota'>().notNull().default('company'),
    name: text('name').notNull(),
    taxRegistration: text('tax_registration'),
    creditLimitMinor: money('credit_limit_minor'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('companies_tenant_id_uq').on(t.tenantId, t.id),
    oneOf('companies_kind_ck', t.kind, ['company', 'agent', 'ota']),
  ],
);

const RESERVATION_STATUSES = ['held', 'confirmed', 'checked_in', 'checked_out', 'cancelled', 'no_show'];

export const reservations = pgTable(
  'reservations',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    code: text('code').notNull(),
    status: text('status').$type<ReservationStatus>().notNull(),
    /** Whether confirmed demand is physically secured. An OTA reservation can be confirmed yet unallocated. */
    allocationStatus: text('allocation_status')
      .$type<'allocated' | 'unallocated' | 'amendment_allocation_conflict'>()
      .notNull()
      .default('allocated'),
    source: text('source').$type<BookingSource>().notNull(),
    leadSource: text('lead_source'),
    externalRef: text('external_ref'),
    connectionId: uuid('connection_id'),
    sourceRevision: integer('source_revision'),
    /** Rooming-list link. No foreign key: the block table is defined in a later module and this is informational. */
    groupBlockId: uuid('group_block_id'),
    guestId: uuid('guest_id').notNull(),
    payerType: text('payer_type').$type<PayerType>().notNull().default('guest'),
    companyId: uuid('company_id'),
    notes: text('notes').notNull().default(''),
    policySnapshot: jsonb('policy_snapshot').notNull().default({}),
    currency: text('currency').notNull(),
    bookedTotalMinor: money('booked_total_minor').notNull().default(0),
    bookedAt: instant('booked_at').notNull(),
    bookedBusinessDate: localDate('booked_business_date').notNull(),
    cancelledAt: instant('cancelled_at'),
    cancelledBusinessDate: localDate('cancelled_business_date'),
    cancellationReason: text('cancellation_reason'),
    createdBy: text('created_by').notNull(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('reservations_tenant_id_uq').on(t.tenantId, t.id),
    unique('reservations_code_uq').on(t.tenantId, t.propertyId, t.code),
    tenantFk('reservations_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('reservations_guest_fk', t.tenantId, t.guestId, guests.tenantId, guests.id),
    tenantFk('reservations_company_fk', t.tenantId, t.companyId, companies.tenantId, companies.id),
    uniqueIndex('reservations_external_uq')
      .on(t.tenantId, t.connectionId, t.externalRef)
      .where(sql`${t.externalRef} is not null`),
    index('reservations_status_idx').on(t.tenantId, t.propertyId, t.status),
    oneOf('reservations_status_ck', t.status, RESERVATION_STATUSES),
    oneOf('reservations_allocation_ck', t.allocationStatus, [
      'allocated',
      'unallocated',
      'amendment_allocation_conflict',
    ]),
    oneOf('reservations_source_ck', t.source, ['ota', 'website', 'walk_in', 'phone', 'whatsapp', 'corporate', 'agent', 'other']),
    oneOf('reservations_payer_ck', t.payerType, ['guest', 'company', 'agent', 'ota']),
  ],
);

export const reservationItems = pgTable(
  'reservation_items',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    reservationId: uuid('reservation_id').notNull(),
    productId: uuid('product_id').notNull(),
    roomTypeId: uuid('room_type_id'),
    ratePlanId: uuid('rate_plan_id').notNull(),
    checkIn: localDate('check_in').notNull(),
    checkOut: localDate('check_out').notNull(),
    adults: integer('adults').notNull().default(1),
    children: integer('children').notNull().default(0),
    status: text('status').$type<ReservationStatus>().notNull(),
    /** Guest-promised or checked-in assignments must never be moved by the allocator. */
    assignmentFixed: boolean('assignment_fixed').notNull().default(false),
    /** Contractual request from the source. Differs from check_in/check_out during an amendment conflict. */
    requestedCheckIn: localDate('requested_check_in'),
    requestedCheckOut: localDate('requested_check_out'),
    actualCheckInAt: instant('actual_check_in_at'),
    actualCheckOutAt: instant('actual_check_out_at'),
    actualDeparture: localDate('actual_departure'),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    unique('reservation_items_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('items_reservation_fk', t.tenantId, t.reservationId, reservations.tenantId, reservations.id),
    tenantFk('items_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('items_product_fk', t.tenantId, t.productId, sellableProducts.tenantId, sellableProducts.id),
    tenantFk('items_room_type_fk', t.tenantId, t.roomTypeId, roomTypes.tenantId, roomTypes.id),
    tenantFk('items_plan_fk', t.tenantId, t.ratePlanId, ratePlans.tenantId, ratePlans.id),
    index('items_reservation_idx').on(t.tenantId, t.reservationId),
    index('items_stay_idx').on(t.tenantId, t.propertyId, t.checkIn, t.checkOut),
    oneOf('items_status_ck', t.status, RESERVATION_STATUSES),
    rawCheck('items_dates_ck', sql`${t.checkOut} > ${t.checkIn}`),
    rawCheck('items_guests_ck', sql`${t.adults} >= 1 and ${t.children} >= 0`),
  ],
);

/** History of which physical room served which part of a stay. */
export const assignmentSegments = pgTable(
  'assignment_segments',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    itemId: uuid('item_id').notNull(),
    roomId: uuid('room_id').notNull(),
    fromDate: localDate('from_date').notNull(),
    toDate: localDate('to_date').notNull(),
    endedAt: instant('ended_at'),
    createdAt: createdAt(),
  },
  (t) => [
    tenantFk('segments_item_fk', t.tenantId, t.itemId, reservationItems.tenantId, reservationItems.id),
    tenantFk('segments_room_fk', t.tenantId, t.roomId, rooms.tenantId, rooms.id),
    index('segments_item_idx').on(t.tenantId, t.itemId),
  ],
);

/** The physical guard: at most one occupying owner per room night, across every sales path. */
export const roomNightClaims = pgTable(
  'room_night_claims',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    roomId: uuid('room_id').notNull(),
    stayDate: localDate('stay_date').notNull(),
    ownerType: text('owner_type').$type<ClaimOwnerType>().notNull(),
    ownerId: uuid('owner_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('room_night_claims_uq').on(t.tenantId, t.propertyId, t.roomId, t.stayDate),
    tenantFk('claims_room_fk', t.tenantId, t.roomId, rooms.tenantId, rooms.id),
    tenantFk('claims_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    index('claims_owner_idx').on(t.tenantId, t.ownerType, t.ownerId),
    index('claims_date_idx').on(t.tenantId, t.propertyId, t.stayDate),
    oneOf('claims_owner_ck', t.ownerType, ['reservation_item', 'hold', 'maintenance', 'group_block']),
  ],
);

/** Lock anchor and count projection per room type and date. Never the source of truth over claims. */
export const inventoryDays = pgTable(
  'inventory_days',
  {
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    roomTypeId: uuid('room_type_id').notNull(),
    stayDate: localDate('stay_date').notNull(),
    capacity: integer('capacity').notNull().default(0),
    outOfOrder: integer('out_of_order').notNull().default(0),
    committed: integer('committed').notNull().default(0),
    holds: integer('holds').notNull().default(0),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    primaryKey({ name: 'inventory_days_pk', columns: [t.tenantId, t.propertyId, t.roomTypeId, t.stayDate] }),
    tenantFk('inventory_days_type_fk', t.tenantId, t.roomTypeId, roomTypes.tenantId, roomTypes.id),
    tenantFk('inventory_days_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
  ],
);

export const maintenanceBlocks = pgTable(
  'maintenance_blocks',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    roomId: uuid('room_id').notNull(),
    fromDate: localDate('from_date').notNull(),
    toDate: localDate('to_date').notNull(),
    reason: text('reason').notNull(),
    status: text('status').$type<'active' | 'released'>().notNull().default('active'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    releasedAt: instant('released_at'),
  },
  (t) => [
    unique('maintenance_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('maintenance_room_fk', t.tenantId, t.roomId, rooms.tenantId, rooms.id),
    tenantFk('maintenance_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('maintenance_status_ck', t.status, ['active', 'released']),
    rawCheck('maintenance_dates_ck', sql`${t.toDate} > ${t.fromDate}`),
  ],
);

export const inventoryHolds = pgTable(
  'inventory_holds',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    productId: uuid('product_id').notNull(),
    quoteId: uuid('quote_id'),
    fromDate: localDate('from_date').notNull(),
    toDate: localDate('to_date').notNull(),
    status: text('status').$type<'active' | 'consumed' | 'expired' | 'released'>().notNull().default('active'),
    expiresAt: instant('expires_at').notNull(),
    /** Keyed hash of the address of an anonymous website visitor. Null for a hold made at the desk. Never the address itself. */
    clientKey: text('client_key'),
    createdAt: createdAt(),
  },
  (t) => [
    index('holds_anonymous_idx').on(t.tenantId, t.propertyId, t.status, t.expiresAt),
    unique('holds_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('holds_product_fk', t.tenantId, t.productId, sellableProducts.tenantId, sellableProducts.id),
    tenantFk('holds_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('holds_status_ck', t.status, ['active', 'consumed', 'expired', 'released']),
  ],
);

/** Scheduled but unearned money. Posting creates a folio charge; replays reuse the same identity. */
export const chargeScheduleLines = pgTable(
  'charge_schedule_lines',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    itemId: uuid('item_id').notNull(),
    serviceDate: localDate('service_date').notNull(),
    componentId: text('component_id').notNull().default('room'),
    baseMinor: money('base_minor').notNull(),
    supplementMinor: money('supplement_minor').notNull().default(0),
    netMinor: money('net_minor').notNull(),
    taxMinor: money('tax_minor').notNull(),
    grossMinor: money('gross_minor').notNull(),
    taxSnapshot: jsonb('tax_snapshot').notNull(),
    status: text('status').$type<'scheduled' | 'posted' | 'cancelled'>().notNull().default('scheduled'),
    scheduleVersion: integer('schedule_version').notNull().default(1),
    postedChargeId: uuid('posted_charge_id'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('schedule_line_uq').on(t.tenantId, t.itemId, t.serviceDate, t.componentId),
    tenantFk('schedule_item_fk', t.tenantId, t.itemId, reservationItems.tenantId, reservationItems.id),
    index('schedule_date_idx').on(t.tenantId, t.propertyId, t.serviceDate, t.status),
    oneOf('schedule_status_ck', t.status, ['scheduled', 'posted', 'cancelled']),
  ],
);
