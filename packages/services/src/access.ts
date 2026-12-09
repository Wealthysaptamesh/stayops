import { randomUUID } from 'node:crypto';
import { schema, withTenant, type Database } from '@stayops/db';
import type { Clock, Role } from '@stayops/domain';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { notFound } from './errors';
import { rowsOf } from './support';

export interface SessionIdentity {
  userId: string;
  email: string;
  displayName: string;
}

export async function findIdentity(db: Database, subject: string): Promise<SessionIdentity | null> {
  const result = await db.execute(sql`SELECT user_id, email, display_name FROM app_find_identity(${subject})`);
  const [row] = rowsOf<{ user_id: string; email: string; display_name: string }>(result);
  return row ? { userId: row.user_id, email: row.email, displayName: row.display_name } : null;
}

export interface MembershipRow {
  tenantId: string;
  membershipId: string;
  tenantName: string;
  tenantStatus: string;
}

export async function listMemberships(db: Database, userId: string): Promise<MembershipRow[]> {
  const result = await db.execute(sql`SELECT tenant_id, membership_id, tenant_name, tenant_status FROM app_list_memberships(${userId}::uuid)`);
  return rowsOf<{ tenant_id: string; membership_id: string; tenant_name: string; tenant_status: string }>(result).map((r) => ({ tenantId: r.tenant_id, membershipId: r.membership_id, tenantName: r.tenant_name, tenantStatus: r.tenant_status }));
}

export interface PropertyGrant {
  propertyId: string;
  propertyName: string;
  role: Role;
  timezone: string;
  currency: string;
  businessDate: string;
  /** When the hotel's day turns over, local time, e.g. 04:00. */
  cutoverTime: string;
}

/** Local grants are authoritative on every request. A valid login or tenant identifier alone grants nothing. */
export async function loadGrants(db: Database, tenantId: string, membershipId: string): Promise<PropertyGrant[]> {
  return withTenant(db, tenantId, async (tx) => {
    const [membership] = await tx.select().from(schema.memberships).where(and(eq(schema.memberships.id, membershipId), eq(schema.memberships.status, 'active')));
    if (!membership) return [];
    const rows = rowsOf<{ property_id: string; name: string; role: Role; timezone: string; currency: string; business_date: string; cutover_time: string }>(
      await tx.execute(sql`
        SELECT g.property_id, p.name, g.role, p.timezone, p.currency, s.business_date, p.cutover_time
        FROM property_grants g
        JOIN properties p ON p.tenant_id = g.tenant_id AND p.id = g.property_id
        JOIN property_close_state s ON s.tenant_id = g.tenant_id AND s.property_id = g.property_id
        WHERE g.tenant_id = ${tenantId}::uuid AND g.membership_id = ${membershipId}::uuid
        ORDER BY p.name`),
    );
    return rows.map((r) => ({ propertyId: r.property_id, propertyName: r.name, role: r.role, timezone: r.timezone, currency: r.currency, businessDate: String(r.business_date).slice(0, 10), cutoverTime: String(r.cutover_time).slice(0, 5) }));
  });
}

export async function loadDisplayName(db: Database, tenantId: string, userId: string): Promise<string | null> {
  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx.select({ displayName: schema.userIdentities.displayName }).from(schema.userIdentities).where(eq(schema.userIdentities.id, userId));
    return row?.displayName ?? null;
  });
}

export type ScopedResource = 'reservation' | 'item' | 'folio' | 'payment' | 'refund' | 'shift' | 'expense' | 'task' | 'room' | 'rate_day' | 'batch' | 'exception' | 'connection' | 'publication' | 'maintenance' | 'site' | 'charge' | 'invoice' | 'group' | 'correction' | 'stock_item' | 'stock_movement' | 'purchase_order' | 'bill' | 'import' | 'product' | 'restriction';

const TABLE: Record<ScopedResource, string> = {
  reservation: 'reservations',
  item: 'reservation_items',
  folio: 'folios',
  payment: 'payments',
  refund: 'refunds',
  shift: 'cash_shifts',
  expense: 'expenses',
  task: 'housekeeping_tasks',
  room: 'rooms',
  rate_day: 'rate_days',
  batch: 'bulk_batches',
  exception: 'allocation_exceptions',
  connection: 'channel_connections',
  publication: 'channel_publications',
  maintenance: 'maintenance_blocks',
  site: 'sites',
  charge: 'folio_charges',
  invoice: 'invoices',
  group: 'group_blocks',
  correction: 'attendance_corrections',
  stock_item: 'stock_items',
  stock_movement: 'stock_movements',
  purchase_order: 'purchase_orders',
  bill: 'supplier_bills',
  import: 'import_batches',
  product: 'sellable_products',
  restriction: 'sales_restrictions',
};

/**
 * Row security isolates tenants. This enforces the narrower property grant: a resource in another property of
 * the same tenant reports as not found, so a grant on one hotel never reaches another.
 */
export async function assertInProperty(ctx: Ctx, resource: ScopedResource, id: string, propertyId: string): Promise<void> {
  const table = TABLE[resource];
  const [row] = await withTenant(ctx.db, ctx.tenantId, async (tx) =>
    rowsOf<{ property_id: string }>(await tx.execute(sql`SELECT property_id FROM ${sql.identifier(table)} WHERE tenant_id = ${ctx.tenantId}::uuid AND id = ${id}::uuid`)),
  );
  if (!row || row.property_id !== propertyId) throw notFound('That record');
}

export interface PropertyCatalog {
  roomTypes: Array<{ id: string; code: string; name: string; baseOccupancy: number; maxOccupancy: number }>;
  rooms: Array<{ id: string; number: string; roomTypeId: string; condition: string; floor: string; zone: string }>;
  products: Array<{ id: string; kind: string; code: string; name: string; roomTypeId: string | null }>;
  ratePlans: Array<{ id: string; code: string; name: string; kind: string; protected: boolean }>;
  companies: Array<{ id: string; name: string; kind: string }>;
  staff: Array<{ membershipId: string; displayName: string; role: string }>;
}

export async function getCatalog(ctx: Ctx, propertyId: string): Promise<PropertyCatalog> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const roomTypes = await tx.select().from(schema.roomTypes).where(eq(schema.roomTypes.propertyId, propertyId)).orderBy(asc(schema.roomTypes.sortOrder), asc(schema.roomTypes.code));
    const rooms = await tx.select().from(schema.rooms).where(and(eq(schema.rooms.propertyId, propertyId), eq(schema.rooms.active, true))).orderBy(asc(schema.rooms.number));
    const products = await tx.select().from(schema.sellableProducts).where(and(eq(schema.sellableProducts.propertyId, propertyId), eq(schema.sellableProducts.active, true))).orderBy(asc(schema.sellableProducts.code));
    const ratePlans = await tx.select().from(schema.ratePlans).where(and(eq(schema.ratePlans.propertyId, propertyId), eq(schema.ratePlans.active, true))).orderBy(asc(schema.ratePlans.code));
    const companies = await tx.select().from(schema.companies).orderBy(asc(schema.companies.name));
    const staff = rowsOf<{ membership_id: string; display_name: string; role: string }>(
      await tx.execute(sql`SELECT g.membership_id, u.display_name, g.role FROM property_grants g
        JOIN memberships m ON m.tenant_id = g.tenant_id AND m.id = g.membership_id
        JOIN user_identities u ON u.id = m.user_id
        WHERE g.tenant_id = ${ctx.tenantId}::uuid AND g.property_id = ${propertyId}::uuid AND m.status = 'active' ORDER BY u.display_name`),
    );
    return {
      roomTypes: roomTypes.map((t) => ({ id: t.id, code: t.code, name: t.name, baseOccupancy: t.baseOccupancy, maxOccupancy: t.maxOccupancy })),
      rooms: rooms.map((r) => ({ id: r.id, number: r.number, roomTypeId: r.roomTypeId, condition: r.condition, floor: r.floor, zone: r.zone })),
      // Ordinary room types first, in the hotel's order. Linked products follow, so the default is the common case.
      products: products
        .map((p) => ({ id: p.id, kind: p.kind, code: p.code, name: p.name, roomTypeId: p.roomTypeId, order: p.kind === 'room_type' ? roomTypes.findIndex((t) => t.id === p.roomTypeId) : 1_000 }))
        .sort((a, b) => a.order - b.order || a.code.localeCompare(b.code))
        .map(({ order: _order, ...p }) => p),
      ratePlans: ratePlans.map((p) => ({ id: p.id, code: p.code, name: p.name, kind: p.kind, protected: p.protected })),
      companies: companies.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
      staff: staff.map((s) => ({ membershipId: s.membership_id, displayName: s.display_name, role: s.role })),
    };
  });
}

export function makeCtx(deps: { db: Database; clock: Clock }, tenantId: string, actor: string, correlationId?: string): Ctx {
  return { db: deps.db, clock: deps.clock, tenantId, actor, correlationId: correlationId ?? randomUUID() };
}

/** Finance screens. Cash desk state for the current cashier plus recent activity. */
export async function getCashDesk(ctx: Ctx, propertyId: string) {
  const { expectedCash } = await import('./folio');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [mine] = await tx.select().from(schema.cashShifts).where(and(eq(schema.cashShifts.propertyId, propertyId), eq(schema.cashShifts.openedBy, ctx.actor), eq(schema.cashShifts.status, 'open')));
    const expectedMinor = mine ? await expectedCash(tx, ctx, mine.id, mine.openingFloatMinor) : null;
    const shifts = await tx.select().from(schema.cashShifts).where(eq(schema.cashShifts.propertyId, propertyId)).orderBy(sql`${schema.cashShifts.openedAt} DESC`).limit(30);
    const recent = rowsOf<{ id: string; method: string; amount_minor: number; reference: string | null; received_at: string; code: string | null; guest: string | null }>(
      await tx.execute(sql`
        SELECT p.id, p.method, p.amount_minor, p.reference, p.received_at, r.code, g.full_name AS guest
        FROM payments p LEFT JOIN folios f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
        LEFT JOIN reservations r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
        LEFT JOIN guests g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE p.tenant_id = ${ctx.tenantId}::uuid AND p.property_id = ${propertyId}::uuid ORDER BY p.received_at DESC LIMIT 40`),
    );
    const pendingRefunds = rowsOf<{ id: string; amount_minor: number; reason: string; payment_id: string; code: string | null }>(
      await tx.execute(sql`SELECT x.id, x.amount_minor, x.reason, x.payment_id, r.code FROM refunds x
        JOIN payments p ON p.tenant_id = x.tenant_id AND p.id = x.payment_id
        LEFT JOIN folios f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
        LEFT JOIN reservations r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
        WHERE x.tenant_id = ${ctx.tenantId}::uuid AND x.property_id = ${propertyId}::uuid AND x.status = 'pending' ORDER BY x.created_at`),
    );
    return {
      myShift: mine ? { id: mine.id, openingFloatMinor: mine.openingFloatMinor, openedAt: mine.openedAt, expectedMinor, businessDate: mine.businessDate } : null,
      shifts: shifts.map((s) => ({ id: s.id, openedBy: s.openedBy, status: s.status, businessDate: s.businessDate, openingFloatMinor: s.openingFloatMinor, expectedMinor: s.expectedMinor, countedMinor: s.countedMinor, varianceMinor: s.varianceMinor, reviewNote: s.reviewNote, openedAt: s.openedAt, closedAt: s.closedAt })),
      recentPayments: recent.map((p) => ({ id: p.id, method: p.method, amountMinor: p.amount_minor, reference: p.reference, receivedAt: p.received_at, code: p.code, guest: p.guest })),
      pendingRefunds: pendingRefunds.map((r) => ({ id: r.id, amountMinor: r.amount_minor, reason: r.reason, paymentId: r.payment_id, code: r.code })),
    };
  });
}

export async function listExpenses(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, (tx) => tx.select().from(schema.expenses).where(eq(schema.expenses.propertyId, propertyId)).orderBy(sql`${schema.expenses.createdAt} DESC`).limit(100));
}

export async function listAudit(ctx: Ctx, input: { propertyId: string; entityType?: string; entityId?: string; limit?: number }) {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const entity = and(input.entityType ? eq(schema.auditLog.entityType, input.entityType) : undefined, input.entityId ? eq(schema.auditLog.entityId, input.entityId) : undefined);
    // Changes of dates and room are recorded against the item, and they are part of the reservation's history.
    const items = input.entityType === 'reservation' && input.entityId ? await tx.select({ id: schema.reservationItems.id }).from(schema.reservationItems).where(eq(schema.reservationItems.reservationId, input.entityId)) : [];
    const scope = items.length ? or(entity, and(eq(schema.auditLog.entityType, 'reservation_item'), inArray(schema.auditLog.entityId, items.map((i) => i.id)))) : entity;
    return tx
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.propertyId, input.propertyId), scope))
      .orderBy(sql`${schema.auditLog.at} DESC`)
      .limit(input.limit ?? 50);
  });
}

export async function listNotifications(ctx: Ctx, input: { propertyId: string; limit?: number }) {
  return withTenant(ctx.db, ctx.tenantId, (tx) => tx.select().from(schema.notifications).where(eq(schema.notifications.propertyId, input.propertyId)).orderBy(sql`${schema.notifications.createdAt} DESC`).limit(input.limit ?? 30));
}

export async function listTenantProperties(ctx: Ctx): Promise<Array<{ id: string; name: string }>> {
  return withTenant(ctx.db, ctx.tenantId, (tx) => tx.select({ id: schema.properties.id, name: schema.properties.name }).from(schema.properties));
}

/** Marks queued in-app notifications delivered. Delivery state stays separate from task acceptance. */
export async function deliverInAppNotifications(ctx: Ctx, propertyId: string): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const rows = await tx
      .update(schema.notifications)
      .set({ status: 'sent', sentAt: ctx.clock.now() })
      .where(and(eq(schema.notifications.propertyId, propertyId), eq(schema.notifications.status, 'queued'), eq(schema.notifications.channel, 'in_app')))
      .returning({ id: schema.notifications.id });
    return rows.length;
  });
}

export async function processReceivedChannelEvents(ctx: Ctx, propertyId: string, limit = 50): Promise<number> {
  const { processChannelEvent } = await import('./distribution');
  const ids = await withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx.select({ id: schema.inboundEvents.id }).from(schema.inboundEvents).where(and(eq(schema.inboundEvents.propertyId, propertyId), eq(schema.inboundEvents.status, 'received'))).orderBy(asc(schema.inboundEvents.receivedAt)).limit(limit),
  );
  // One event that hits a database problem must not keep the ones behind it waiting.
  const errors: string[] = [];
  for (const { id } of ids) {
    try {
      await processChannelEvent(ctx, id);
    } catch (err) {
      errors.push(`event ${id}: ${(err as Error).message}`);
    }
  }
  if (errors.length) throw new Error(errors.join('; '));
  return ids.length;
}

export async function tenantsWithWork(db: Database): Promise<string[]> {
  return rowsOf<{ tenant_id: string }>(await db.execute(sql`SELECT tenant_id FROM app_tenants_with_work()`)).map((r) => r.tenant_id);
}

export async function resolveSiteHost(db: Database, host: string): Promise<{ tenantId: string; propertyId: string; siteId: string } | null> {
  const [row] = rowsOf<{ tenant_id: string; property_id: string; site_id: string }>(await db.execute(sql`SELECT tenant_id, property_id, site_id FROM app_resolve_site_host(${host})`));
  return row ? { tenantId: row.tenant_id, propertyId: row.property_id, siteId: row.site_id } : null;
}

export async function resolvePaymentOrder(db: Database, provider: string, orderId: string): Promise<{ tenantId: string; propertyId: string; paymentIntentId: string } | null> {
  const [row] = rowsOf<{ tenant_id: string; property_id: string; payment_intent_id: string }>(await db.execute(sql`SELECT tenant_id, property_id, payment_intent_id FROM app_resolve_payment_order(${provider}, ${orderId})`));
  return row ? { tenantId: row.tenant_id, propertyId: row.property_id, paymentIntentId: row.payment_intent_id } : null;
}

export async function resolveConnection(db: Database, connectionId: string): Promise<{ tenantId: string; propertyId: string } | null> {
  const [row] = rowsOf<{ tenant_id: string; property_id: string }>(await db.execute(sql`SELECT tenant_id, property_id FROM app_resolve_connection(${connectionId}::uuid)`));
  return row ? { tenantId: row.tenant_id, propertyId: row.property_id } : null;
}
