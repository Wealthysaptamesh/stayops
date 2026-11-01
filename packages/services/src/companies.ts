import { schema, withTenant } from '@stayops/db';
import { asc } from 'drizzle-orm';
import type { Ctx } from './context';

export async function createCompany(ctx: Ctx, input: { name: string; kind: 'company' | 'agent' | 'ota'; taxRegistration?: string; creditLimitMinor?: number }): Promise<{ id: string }> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    const [row] = await tx.insert(schema.companies).values({ tenantId: ctx.tenantId, ...input }).returning({ id: schema.companies.id });
    return { id: row?.id as string };
  });
}

export async function listCompanies(ctx: Ctx) {
  return withTenant(ctx.db, ctx.tenantId, (tx) => tx.select().from(schema.companies).orderBy(asc(schema.companies.name)));
}
