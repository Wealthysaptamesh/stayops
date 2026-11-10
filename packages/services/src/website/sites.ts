import { schema, withTenant } from '@stayops/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Ctx } from '../context';
import { conflict, invalid, notFound } from '../errors';
import { audit, rowsOf } from '../support';

export async function createSite(ctx: Ctx, input: { propertyId: string; slug: string; merchantRef: string; content: Record<string, unknown> }): Promise<{ id: string; version: number }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [site] = await tx
      .insert(schema.sites)
      .values({ tenantId: ctx.tenantId, propertyId: input.propertyId, slug: input.slug, merchantRef: input.merchantRef })
      .returning({ id: schema.sites.id });
    const id = site?.id as string;
    await tx.insert(schema.siteVersions).values({ tenantId: ctx.tenantId, siteId: id, version: 1, content: input.content, createdBy: ctx.actor });
    await audit(tx, ctx, { propertyId: input.propertyId, action: 'site.create', entityType: 'site', entityId: id, summary: { slug: input.slug } });
    return { id, version: 1 };
  });
}

export async function saveSiteVersion(ctx: Ctx, input: { siteId: string; content: Record<string, unknown> }): Promise<{ version: number }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [site] = await tx.select().from(schema.sites).where(eq(schema.sites.id, input.siteId)).for('update');
    if (!site) throw notFound('Site');
    const [latest] = await tx.select({ version: schema.siteVersions.version }).from(schema.siteVersions).where(eq(schema.siteVersions.siteId, site.id)).orderBy(desc(schema.siteVersions.version)).limit(1);
    const version = (latest?.version ?? 0) + 1;
    await tx.insert(schema.siteVersions).values({ tenantId: ctx.tenantId, siteId: site.id, version, content: input.content, createdBy: ctx.actor });
    await audit(tx, ctx, { propertyId: site.propertyId, action: 'site.save', entityType: 'site', entityId: site.id, summary: { version } });
    return { version };
  });
}

/** Publishing or rolling back both point the live site at an existing immutable version. */
export async function publishSite(ctx: Ctx, input: { siteId: string; version: number }): Promise<void> {
  await withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [exists] = await tx.select({ version: schema.siteVersions.version }).from(schema.siteVersions).where(and(eq(schema.siteVersions.siteId, input.siteId), eq(schema.siteVersions.version, input.version)));
    if (!exists) throw notFound('Site version');
    const [site] = await tx.update(schema.sites).set({ status: 'published', publishedVersion: input.version }).where(eq(schema.sites.id, input.siteId)).returning();
    if (!site) throw notFound('Site');
    await audit(tx, ctx, { propertyId: site.propertyId, action: 'site.publish', entityType: 'site', entityId: site.id, summary: { version: input.version } });
  });
}

export async function addSiteDomain(ctx: Ctx, input: { siteId: string; host: string; verified?: boolean }): Promise<{ id: string; verificationToken: string }> {
  const host = input.host.trim().toLowerCase();
  // A hotel's own domain, or one path on a shared booking host (book.stayops.co.in/<hotel>). Nothing looser.
  if (!/^[a-z0-9.-]+(:\d+)?(\/[a-z0-9-]+)?$/.test(host)) throw invalid('invalid_host', 'That does not look like a valid domain');
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const taken = rowsOf<{ tenant_id: string }>(await tx.execute(sql`SELECT tenant_id FROM app_resolve_site_host(${host})`));
    if (taken.length) throw conflict('host_taken', 'That domain is already in use');
    const [row] = await tx
      .insert(schema.siteDomains)
      .values({ tenantId: ctx.tenantId, siteId: input.siteId, host, verifiedAt: input.verified ? ctx.clock.now() : null })
      .returning({ id: schema.siteDomains.id });
    return { id: row?.id as string, verificationToken: `stayops-verify=${row?.id}` };
  });
}

export async function getSite(ctx: Ctx, propertyId: string) {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [site] = await tx.select().from(schema.sites).where(eq(schema.sites.propertyId, propertyId));
    if (!site) return null;
    const versions = await tx.select().from(schema.siteVersions).where(eq(schema.siteVersions.siteId, site.id)).orderBy(desc(schema.siteVersions.version)).limit(20);
    const domains = await tx.select().from(schema.siteDomains).where(eq(schema.siteDomains.siteId, site.id));
    return { site, versions, domains };
  });
}

export async function getPublishedSiteContent(ctx: Ctx, siteId: string) {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [site] = await tx.select().from(schema.sites).where(eq(schema.sites.id, siteId));
    if (!site || site.status !== 'published' || site.publishedVersion === null) throw notFound('Site');
    const [version] = await tx.select().from(schema.siteVersions).where(and(eq(schema.siteVersions.siteId, siteId), eq(schema.siteVersions.version, site.publishedVersion)));
    return { site, content: (version?.content ?? {}) as Record<string, unknown> };
  });
}
