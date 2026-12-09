import { boolean, index, integer, text, time, unique, uuid, pgTable, primaryKey } from 'drizzle-orm/pg-core';
import { createdAt, instant, localDate, oneOf, pk, propertyRef, tenantFk, tenantRef } from './helpers';
import type { Role } from '@stayops/domain';

export const tenants = pgTable(
  'tenants',
  {
    id: pk(),
    name: text('name').notNull(),
    status: text('status').$type<'active' | 'read_only' | 'suspended'>().notNull().default('active'),
    createdAt: createdAt(),
  },
  (t) => [oneOf('tenants_status_ck', t.status, ['active', 'read_only', 'suspended'])],
);

/** Global identity. Tenant authority always comes from memberships and grants, never from identity alone. */
export const userIdentities = pgTable('user_identities', {
  id: pk(),
  externalSubject: text('external_subject').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull(),
  createdAt: createdAt(),
});

export const memberships = pgTable(
  'memberships',
  {
    id: pk(),
    tenantId: tenantRef().references(() => tenants.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => userIdentities.id),
    status: text('status').$type<'active' | 'disabled'>().notNull().default('active'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('memberships_tenant_id_uq').on(t.tenantId, t.id),
    unique('memberships_tenant_user_uq').on(t.tenantId, t.userId),
    oneOf('memberships_status_ck', t.status, ['active', 'disabled']),
  ],
);

/** A signed-in session. The cookie holds a random token and only its keyed hash is stored, so a database read cannot forge one. */
export const authSessions = pgTable(
  'auth_sessions',
  {
    id: pk(),
    tenantId: tenantRef().references(() => tenants.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => userIdentities.id),
    membershipId: uuid('membership_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    provider: text('provider').$type<'simulated' | 'oidc'>().notNull(),
    mfa: boolean('mfa').notNull().default(false),
    createdAt: createdAt(),
    lastSeenAt: instant('last_seen_at').notNull(),
    idleExpiresAt: instant('idle_expires_at').notNull(),
    expiresAt: instant('expires_at').notNull(),
    revokedAt: instant('revoked_at'),
    revokedReason: text('revoked_reason'),
  },
  (t) => [
    unique('auth_sessions_tenant_id_uq').on(t.tenantId, t.id),
    tenantFk('auth_sessions_membership_fk', t.tenantId, t.membershipId, memberships.tenantId, memberships.id),
    oneOf('auth_sessions_provider_ck', t.provider, ['simulated', 'oidc']),
    index('auth_sessions_user_idx').on(t.tenantId, t.userId),
  ],
);

export const properties = pgTable(
  'properties',
  {
    id: pk(),
    tenantId: tenantRef().references(() => tenants.id),
    name: text('name').notNull(),
    legalName: text('legal_name').notNull(),
    taxRegistration: text('tax_registration'),
    /** unset, registered or not_registered. Room charges are refused while unset. */
    gstStatus: text('gst_status').notNull().default('unset'),
    address: text('address').notNull().default(''),
    timezone: text('timezone').notNull().default('Asia/Kolkata'),
    currency: text('currency').notNull().default('INR'),
    cutoverTime: time('cutover_time').notNull().default('04:00'),
    checkInTime: time('check_in_time').notNull().default('14:00'),
    checkOutTime: time('check_out_time').notNull().default('11:00'),
    requiresInspection: boolean('requires_inspection').notNull().default(true),
    holdTtlMinutes: integer('hold_ttl_minutes').notNull().default(10),
    taskAckEscalationMinutes: integer('task_ack_escalation_minutes').notNull().default(30),
    linkedInventoryEnabled: boolean('linked_inventory_enabled').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [unique('properties_tenant_id_uq').on(t.tenantId, t.id)],
);

export const propertyGrants = pgTable(
  'property_grants',
  {
    id: pk(),
    tenantId: tenantRef(),
    membershipId: uuid('membership_id').notNull(),
    propertyId: propertyRef(),
    role: text('role').$type<Role>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('property_grants_uq').on(t.tenantId, t.membershipId, t.propertyId),
    tenantFk('property_grants_membership_fk', t.tenantId, t.membershipId, memberships.tenantId, memberships.id),
    tenantFk('property_grants_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('property_grants_role_ck', t.role, [
      'owner',
      'manager',
      'reception',
      'revenue',
      'housekeeper',
      'accountant',
      'staff',
      'support',
    ]),
  ],
);

export const supportAccessGrants = pgTable('support_access_grants', {
  id: pk(),
  tenantId: tenantRef().references(() => tenants.id),
  supportUserId: uuid('support_user_id')
    .notNull()
    .references(() => userIdentities.id),
  reason: text('reason').notNull(),
  grantedBy: text('granted_by').notNull(),
  expiresAt: instant('expires_at').notNull(),
  revokedAt: instant('revoked_at'),
  createdAt: createdAt(),
});

export const subscriptions = pgTable(
  'subscriptions',
  {
    tenantId: tenantRef().references(() => tenants.id),
    plan: text('plan').notNull(),
    status: text('status').$type<'trial' | 'active' | 'grace' | 'read_only' | 'ended'>().notNull(),
    roomLimit: integer('room_limit').notNull(),
    graceUntil: localDate('grace_until'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: 'subscriptions_pk', columns: [t.tenantId] }),
    oneOf('subscriptions_status_ck', t.status, ['trial', 'active', 'grace', 'read_only', 'ended']),
  ],
);

export const entitlements = pgTable(
  'entitlements',
  {
    tenantId: tenantRef().references(() => tenants.id),
    key: text('key').notNull(),
    enabled: boolean('enabled').notNull().default(true),
  },
  (t) => [primaryKey({ name: 'entitlements_pk', columns: [t.tenantId, t.key] })],
);
