import { boolean, index, integer, jsonb, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { properties } from './access';
import { createdAt, instant, oneOf, pk, propertyRef, tenantFk, tenantRef } from './helpers';

export const sites = pgTable(
  'sites',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    slug: text('slug').notNull(),
    status: text('status').$type<'draft' | 'published'>().notNull().default('draft'),
    publishedVersion: integer('published_version'),
    /** Hotel-owned merchant configuration reference. Never shared between tenants. */
    merchantRef: text('merchant_ref').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('sites_tenant_id_uq').on(t.tenantId, t.id),
    unique('sites_slug_uq').on(t.slug),
    tenantFk('sites_property_fk', t.tenantId, t.propertyId, properties.tenantId, properties.id),
    oneOf('sites_status_ck', t.status, ['draft', 'published']),
  ],
);

export const siteVersions = pgTable(
  'site_versions',
  {
    id: pk(),
    tenantId: tenantRef(),
    siteId: uuid('site_id').notNull(),
    version: integer('version').notNull(),
    content: jsonb('content').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('site_versions_uq').on(t.tenantId, t.siteId, t.version),
    tenantFk('site_versions_site_fk', t.tenantId, t.siteId, sites.tenantId, sites.id),
  ],
);

/** Host routing. The browser never supplies a tenant ID; only a verified host resolves to one. */
export const siteDomains = pgTable(
  'site_domains',
  {
    id: pk(),
    tenantId: tenantRef(),
    siteId: uuid('site_id').notNull(),
    host: text('host').notNull(),
    verifiedAt: instant('verified_at'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('site_domains_host_uq').on(t.host),
    tenantFk('site_domains_site_fk', t.tenantId, t.siteId, sites.tenantId, sites.id),
  ],
);

export const webEvents = pgTable(
  'web_events',
  {
    id: pk(),
    tenantId: tenantRef(),
    propertyId: propertyRef(),
    siteId: uuid('site_id').notNull(),
    /** Pseudonymous. Never a guest identity. */
    sessionId: text('session_id').notNull(),
    kind: text('kind').$type<'session' | 'search' | 'results' | 'checkout' | 'booking'>().notNull(),
    bookingRef: text('booking_ref'),
    campaign: jsonb('campaign').notNull().default({}),
    consent: boolean('consent').notNull(),
    at: instant('at').notNull(),
  },
  (t) => [
    tenantFk('web_events_site_fk', t.tenantId, t.siteId, sites.tenantId, sites.id),
    index('web_events_lookup_idx').on(t.tenantId, t.siteId, t.kind, t.at),
    oneOf('web_events_kind_ck', t.kind, ['session', 'search', 'results', 'checkout', 'booking']),
  ],
);
