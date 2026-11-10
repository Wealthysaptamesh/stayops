// Many hotels share one booking host, each at its own path: book.example.com/<hotel>. The address is still the only
// thing that names a tenant, so a path must resolve exactly like a domain does, and nothing looser.
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, makeHotel } from '../../../test-support/fixtures';
import { resolveSiteHost } from '../src/access';
import { addSiteDomain, createSite, publishSite } from '../src/website/sites';

afterAll(closeTestDb);

async function publishedSite() {
  const h = await makeHotel();
  const site = await createSite(h.ctx, { propertyId: h.propertyId, slug: `hotel-${randomUUID().slice(0, 8)}`, merchantRef: 'unassigned', content: {} });
  await publishSite(h.ctx, { siteId: site.id, version: site.version });
  return { h, siteId: site.id };
}

describe('site addresses on a shared booking host', () => {
  it('resolves each hotel by its own path, and the bare shared host to nobody', async () => {
    const shared = `book-${randomUUID().slice(0, 8)}.example.com`;
    const a = await publishedSite();
    const b = await publishedSite();
    await addSiteDomain(a.h.ctx, { siteId: a.siteId, host: `${shared}/alpha`, verified: true });
    await addSiteDomain(b.h.ctx, { siteId: b.siteId, host: `${shared}/beta`, verified: true });

    expect(await resolveSiteHost(a.h.ctx.db, `${shared}/alpha`)).toMatchObject({ tenantId: a.h.tenantId, propertyId: a.h.propertyId });
    expect(await resolveSiteHost(a.h.ctx.db, `${shared}/beta`)).toMatchObject({ tenantId: b.h.tenantId, propertyId: b.h.propertyId });
    expect(await resolveSiteHost(a.h.ctx.db, shared)).toBeNull();
    expect(await resolveSiteHost(a.h.ctx.db, `${shared}/gamma`)).toBeNull();
  });

  it('stores an address in lower case, so a capitalised path finds the same hotel', async () => {
    const shared = `book-${randomUUID().slice(0, 8)}.example.com`;
    const a = await publishedSite();
    await addSiteDomain(a.h.ctx, { siteId: a.siteId, host: `${shared.toUpperCase()}/Alpha`, verified: true });
    expect(await resolveSiteHost(a.h.ctx.db, `${shared}/ALPHA`)).toMatchObject({ tenantId: a.h.tenantId });
  });

  it('refuses a path another hotel already uses', async () => {
    const shared = `book-${randomUUID().slice(0, 8)}.example.com`;
    const a = await publishedSite();
    const b = await publishedSite();
    await addSiteDomain(a.h.ctx, { siteId: a.siteId, host: `${shared}/alpha`, verified: true });
    await expect(addSiteDomain(b.h.ctx, { siteId: b.siteId, host: `${shared}/alpha`, verified: true })).rejects.toMatchObject({ code: 'host_taken' });
  });

  it('refuses anything but a host with at most one simple path segment', async () => {
    const a = await publishedSite();
    for (const host of ['book.example.com/a/b', 'book.example.com/', 'book.example.com/a b', 'book.example.com/a_b', 'book.example.com/../x', 'book.example.com?x=1']) {
      await expect(addSiteDomain(a.h.ctx, { siteId: a.siteId, host }), host).rejects.toMatchObject({ code: 'invalid_host' });
    }
  });
});
