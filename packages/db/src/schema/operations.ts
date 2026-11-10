import { bigserial, boolean, index, integer, jsonb, pgTable, primaryKey, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { HousekeepingStatus, RoomCondition } from '@stayops/domain';
import { memberships, properties } from './access';
import { rooms } from './hotel';
import { reservationItems, reservations } from './reservations';
import { createdAt, instant, localDate, oneOf, pk, propertyRef, tenantFk, tenantRef } from './helpers';

export const housekeepingTasks = pgTable(
  'housekeeping_tasks',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    roomId: uuid('room_id').notNull(),
    kind: text('kind').$type<'turnaround' | 'stayover' | 'request'>().notNull(),
    status: text('status').$type<HousekeepingStatus>().notNull().default('dirty'),
    priority: text('priority').$type<'normal' | 'urgent'>().notNull().default('normal'),
    assigneeMembershipId: uuid('assignee_membership_id'),
    assigneeLabel: text('assignee_label'),
    /** One checkout creates one task, however many times the event is replayed. */
    sourceKey: text('source_key'),
    notes: text('notes').notNull().default(''),
    dueBy: instant('due_by'),
    assignedAt: instant('assigned_at'),
    acknowledgedAt: instant('acknowledged_at'),
    escalatedAt: instant('escalated_at'),
    completedAt: instant('completed_at'),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    unique('hk_tasks_tenant_id_uq').on(t.tenantId, t.id),
    uniqueIndex('hk_tasks_source_uq')
      .on(t.tenantId, t.sourceKey)
      .where(sql`${t.sourceKey} is not null`),
    tenantFk('hk_tasks_room_fk', t.tenantId, t.roomId, rooms.tenantId, rooms.id),
    tenantFk('hk_tasks_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('hk_tasks_assignee_fk', t.tenantId, t.assigneeMembershipId, memberships.tenantId, memberships.id),
    index('hk_tasks_status_idx').on(t.tenantId, t.propertyId, t.status),
    oneOf('hk_tasks_status_ck', t.status, ['dirty', 'assigned', 'cleaning', 'clean', 'inspected']),
    oneOf('hk_tasks_kind_ck', t.kind, ['turnaround', 'stayover', 'request']),
    oneOf('hk_tasks_priority_ck', t.priority, ['normal', 'urgent']),
  ],
);

export const roomConditionEvents = pgTable(
  'room_condition_events',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    roomId: uuid('room_id').notNull(),
    fromCondition: text('from_condition').$type<RoomCondition>().notNull(),
    toCondition: text('to_condition').$type<RoomCondition>().notNull(),
    taskId: uuid('task_id'),
    actor: text('actor').notNull(),
    at: instant('at').notNull(),
  },
  (t) => [tenantFk('condition_events_room_fk', t.tenantId, t.roomId, rooms.tenantId, rooms.id)],
);

/** Delivery of a message about a task. Separate from whether the task was accepted. */
export const notifications = pgTable(
  'notifications',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    kind: text('kind').notNull(),
    taskId: uuid('task_id'),
    recipientMembershipId: uuid('recipient_membership_id'),
    recipientRole: text('recipient_role'),
    channel: text('channel').$type<'in_app' | 'push' | 'email' | 'whatsapp' | 'sms'>().notNull().default('in_app'),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    status: text('status').$type<'queued' | 'sent' | 'delivered' | 'failed'>().notNull().default('queued'),
    error: text('error'),
    createdAt: createdAt(),
    sentAt: instant('sent_at'),
    readAt: instant('read_at'),
  },
  (t) => [
    tenantFk('notifications_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('notifications_task_fk', t.tenantId, t.taskId, housekeepingTasks.tenantId, housekeepingTasks.id),
    index('notifications_status_idx').on(t.tenantId, t.status),
    oneOf('notifications_status_ck', t.status, ['queued', 'sent', 'delivered', 'failed']),
    oneOf('notifications_channel_ck', t.channel, ['in_app', 'push', 'email', 'whatsapp', 'sms']),
  ],
);

/** Exceptions a human must resolve: oversales, fragmentation, amendment conflicts, paid-unallocated money. */
export const allocationExceptions = pgTable(
  'allocation_exceptions',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    reservationId: uuid('reservation_id'),
    itemId: uuid('item_id'),
    paymentIntentId: uuid('payment_intent_id'),
    kind: text('kind')
      .$type<'oversale' | 'fragmentation' | 'amendment_conflict' | 'paid_unallocated' | 'intake_failed'>()
      .notNull(),
    status: text('status').$type<'open' | 'resolved'>().notNull().default('open'),
    detail: jsonb('detail').notNull().default({}),
    resolution: text('resolution'),
    resolvedBy: text('resolved_by'),
    resolvedAt: instant('resolved_at'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('allocation_exceptions_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('exceptions_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    tenantFk('exceptions_reservation_fk', t.tenantId, t.reservationId, reservations.tenantId, reservations.id),
    tenantFk('exceptions_item_fk', t.tenantId, t.itemId, reservationItems.tenantId, reservationItems.id),
    index('exceptions_open_idx').on(t.tenantId, t.propertyId, t.status),
    oneOf('exceptions_kind_ck', t.kind, ['oversale', 'fragmentation', 'amendment_conflict', 'paid_unallocated', 'intake_failed']),
    oneOf('exceptions_status_ck', t.status, ['open', 'resolved']),
  ],
);

export const channelConnections = pgTable(
  'channel_connections',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    provider: text('provider').notNull(),
    displayName: text('display_name').notNull(),
    state: text('state')
      .$type<'disconnected' | 'authorizing' | 'mapping_required' | 'validating' | 'live' | 'degraded' | 'paused'>()
      .notNull()
      .default('disconnected'),
    /** True for simulator connections. Never presented as a certified live integration. */
    simulated: boolean('simulated').notNull().default(true),
    lastSuccessAt: instant('last_success_at'),
    lastError: text('last_error'),
    /** The provider's own ID for this hotel, such as the Channex property UUID. Null for the simulator. */
    externalRef: text('external_ref'),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
  },
  (t) => [
    unique('channel_connections_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('connections_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('connections_state_ck', t.state, ['disconnected', 'authorizing', 'mapping_required', 'validating', 'live', 'degraded', 'paused']),
  ],
);

export const channelMappings = pgTable(
  'channel_mappings',
  {
    id: pk(),
    tenantId: tenantRef(),
    connectionId: uuid('connection_id').notNull(),
    roomTypeId: uuid('room_type_id').notNull(),
    ratePlanId: uuid('rate_plan_id').notNull(),
    productId: uuid('product_id').notNull(),
    externalRoomId: text('external_room_id').notNull(),
    externalRateId: text('external_rate_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('channel_mappings_external_uq').on(t.tenantId, t.connectionId, t.externalRoomId, t.externalRateId),
    tenantFk('mappings_connection_fk', t.tenantId, t.connectionId, channelConnections.tenantId, channelConnections.id),
  ],
);

export const inboundEvents = pgTable(
  'inbound_events',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    connectionId: uuid('connection_id').notNull(),
    eventKey: text('event_key').notNull(),
    externalReservationId: text('external_reservation_id').notNull(),
    sourceRevision: integer('source_revision').notNull(),
    kind: text('kind').$type<'new' | 'modified' | 'cancelled'>().notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').$type<'received' | 'processed' | 'stale' | 'failed'>().notNull().default('received'),
    error: text('error'),
    receivedAt: instant('received_at').notNull(),
    processedAt: instant('processed_at'),
  },
  (t) => [
    unique('inbound_events_key_uq').on(t.tenantId, t.connectionId, t.eventKey),
    tenantFk('inbound_connection_fk', t.tenantId, t.connectionId, channelConnections.tenantId, channelConnections.id),
    oneOf('inbound_kind_ck', t.kind, ['new', 'modified', 'cancelled']),
    oneOf('inbound_status_ck', t.status, ['received', 'processed', 'stale', 'failed']),
  ],
);

export const channelPublications = pgTable(
  'channel_publications',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    connectionId: uuid('connection_id').notNull(),
    kind: text('kind').$type<'rates' | 'availability'>().notNull(),
    /** Coalesces conflicting updates so a stale retry cannot overwrite a newer desired state. */
    subjectKey: text('subject_key').notNull(),
    payload: jsonb('payload').notNull(),
    desiredVersion: integer('desired_version').notNull().default(1),
    state: text('state')
      .$type<'queued' | 'accepted' | 'confirmed' | 'failed' | 'unknown' | 'superseded'>()
      .notNull()
      .default('queued'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    nextAttemptAt: instant('next_attempt_at'),
    createdAt: createdAt(),
    updatedAt: instant('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('channel_publications_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('publications_connection_fk', t.tenantId, t.connectionId, channelConnections.tenantId, channelConnections.id),
    tenantFk('publications_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    index('publications_state_idx').on(t.tenantId, t.propertyId, t.state),
    oneOf('publications_state_ck', t.state, ['queued', 'accepted', 'confirmed', 'failed', 'unknown', 'superseded']),
  ],
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: pk(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    type: text('type').notNull(),
    schemaVersion: integer('schema_version').notNull().default(1),
    aggregateId: uuid('aggregate_id').notNull(),
    aggregateVersion: integer('aggregate_version').notNull().default(1),
    payload: jsonb('payload').notNull().default({}),
    occurredAt: instant('occurred_at').notNull(),
    correlationId: text('correlation_id').notNull(),
    dispatchedAt: instant('dispatched_at'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
  },
  (t) => [index('outbox_pending_idx').on(t.tenantId, t.seq).where(sql`${t.dispatchedAt} is null`)],
);

export const processedEvents = pgTable(
  'processed_events',
  {
    tenantId: tenantRef(),
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    processedAt: instant('processed_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'processed_events_pk', columns: [t.tenantId, t.consumer, t.eventId] })],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    tenantId: tenantRef(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    response: jsonb('response').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ name: 'idempotency_keys_pk', columns: [t.tenantId, t.scope, t.key] })],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: uuid('property_id'),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    summary: jsonb('summary').notNull().default({}),
    reason: text('reason'),
    correlationId: text('correlation_id'),
    at: instant('at').notNull(),
  },
  (t) => [index('audit_entity_idx').on(t.tenantId, t.entityType, t.entityId)],
);

/** Append-only change log for the close watermark. Mutators insert without contending on a counter row. */
export const closeInputChanges = pgTable(
  'close_input_changes',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    businessDate: localDate('business_date').notNull(),
    sourceType: text('source_type').notNull(),
    sourceId: uuid('source_id').notNull(),
    at: instant('at').notNull(),
  },
  (t) => [index('close_input_lookup_idx').on(t.tenantId, t.propertyId, t.businessDate, t.id)],
);
