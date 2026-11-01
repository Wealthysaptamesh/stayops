import type { Tx } from '@stayops/db';
import { sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { notFound } from './errors';
import { rowsOf } from './support';

/**
 * Take this first in any transaction that changes reservations or money. Many mutators share it; day-close
 * finalization takes it exclusively. A mutator that waited behind a finalization reads the new business date,
 * so its work lands in the next open period instead of slipping into a finalized snapshot.
 */
export async function closeFence(tx: Tx, ctx: Ctx, propertyId: string): Promise<{ businessDate: string }> {
  const [row] = rowsOf<{ business_date: string }>(
    await tx.execute(sql`SELECT business_date FROM property_close_state
      WHERE tenant_id = ${ctx.tenantId}::uuid AND property_id = ${propertyId}::uuid FOR SHARE`),
  );
  if (!row) throw notFound('Property');
  return { businessDate: row.business_date };
}

/** Records that an input to the open business date changed, advancing the close watermark. */
export async function recordCloseInput(
  tx: Tx,
  ctx: Ctx,
  input: { propertyId: string; businessDate: string; sourceType: string; sourceId: string },
): Promise<void> {
  await tx.execute(sql`INSERT INTO close_input_changes (tenant_id, property_id, business_date, source_type, source_id, at)
    VALUES (${ctx.tenantId}::uuid, ${input.propertyId}::uuid, ${input.businessDate}::date, ${input.sourceType},
            ${input.sourceId}::uuid, ${ctx.clock.now()})`);
}
