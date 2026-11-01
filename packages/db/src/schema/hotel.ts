import { boolean, integer, pgTable, primaryKey, text, unique, uuid } from 'drizzle-orm/pg-core';
import type { RoomCondition } from '@stayops/domain';
import { properties } from './access';
import { createdAt, localDate, oneOf, pk, propertyRef, tenantFk, tenantRef } from './helpers';

/** Authoritative open business date. Row lock is the close fence: mutators FOR SHARE, finalizer FOR UPDATE. */
export const propertyCloseState = pgTable(
  'property_close_state',
  {
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    businessDate: localDate('business_date').notNull(),
    lastClosedDate: localDate('last_closed_date'),
  },
  (t) => [
    primaryKey({ name: 'property_close_state_pk', columns: [t.tenantId, t.propertyId] }),
    tenantFk('close_state_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
  ],
);

export const roomTypes = pgTable(
  'room_types',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    baseOccupancy: integer('base_occupancy').notNull().default(2),
    maxOccupancy: integer('max_occupancy').notNull().default(3),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    unique('room_types_tenant_id_uq').on(t.tenantId, t.id),
    unique('room_types_code_uq').on(t.tenantId, t.propertyId, t.code),
    tenantFk('room_types_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
  ],
);

export const rooms = pgTable(
  'rooms',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    roomTypeId: uuid('room_type_id').notNull(),
    number: text('number').notNull(),
    floor: text('floor').notNull().default(''),
    zone: text('zone').notNull().default(''),
    active: boolean('active').notNull().default(true),
    /** Operational cleanliness. Commercial availability is independent of this. */
    condition: text('condition').$type<RoomCondition>().notNull().default('ready'),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    unique('rooms_tenant_id_uq').on(t.tenantId, t.id),
    unique('rooms_number_uq').on(t.tenantId, t.propertyId, t.number),
    tenantFk('rooms_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('rooms_type_fk', t.tenantId, t.roomTypeId, roomTypes.tenantId, roomTypes.id),
    oneOf('rooms_condition_ck', t.condition, ['dirty', 'cleaning', 'clean', 'ready']),
  ],
);

/** A thing sold. Linked products are a flat set of physical rooms; they never add capacity. */
export const sellableProducts = pgTable(
  'sellable_products',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    kind: text('kind').$type<'room_type' | 'fixed_combination' | 'buyout'>().notNull(),
    roomTypeId: uuid('room_type_id'),
    code: text('code').notNull(),
    name: text('name').notNull(),
    active: boolean('active').notNull().default(true),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    unique('products_tenant_id_uq').on(t.tenantId, t.id),
    unique('products_code_uq').on(t.tenantId, t.propertyId, t.code),
    tenantFk('products_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('products_room_type_fk', t.tenantId, t.roomTypeId, roomTypes.tenantId, roomTypes.id),
    oneOf('products_kind_ck', t.kind, ['room_type', 'fixed_combination', 'buyout']),
  ],
);

export const productResources = pgTable(
  'product_resources',
  {
    tenantId: tenantRef(),
    productId: uuid('product_id').notNull(),
    roomId: uuid('room_id').notNull(),
  },
  (t) => [
    primaryKey({ name: 'product_resources_pk', columns: [t.tenantId, t.productId, t.roomId] }),
    tenantFk('product_resources_product_fk', t.tenantId, t.productId, sellableProducts.tenantId, sellableProducts.id),
    tenantFk('product_resources_room_fk', t.tenantId, t.roomId, rooms.tenantId, rooms.id),
  ],
);
