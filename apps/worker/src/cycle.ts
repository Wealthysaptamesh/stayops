import type { ChannelAdapter } from '@stayops/adapters';
import type { Database } from '@stayops/db';
import type { Clock } from '@stayops/domain';
import {
  deliverInAppNotifications,
  dispatchPublications,
  escalateUnacknowledged,
  expireGroupBlocks,
  listTenantProperties,
  makeCtx,
  processOutbox,
  processReceivedChannelEvents,
  requeueDueFailures,
  sweepAllExpiredHolds,
  tenantsWithWork,
} from '@stayops/services';

export interface CycleDeps {
  db: Database;
  clock: Clock;
  adapterFor: (connection: { id: string; provider: string }) => ChannelAdapter;
  onlyTenants?: string[];
}

export interface CycleSummary {
  tenants: number;
  properties: number;
  outbox: number;
  inbound: number;
  published: number;
  errors: string[];
}

/**
 * One pass of background work. Every step runs in an explicit tenant context, and a failure in one
 * property is recorded and does not stop the others. Each step is idempotent, so a repeated pass is safe.
 */
export async function runCycle(deps: CycleDeps): Promise<CycleSummary> {
  const summary: CycleSummary = { tenants: 0, properties: 0, outbox: 0, inbound: 0, published: 0, errors: [] };
  const tenants = deps.onlyTenants ?? (await tenantsWithWork(deps.db));
  for (const tenantId of tenants) {
    summary.tenants++;
    const ctx = makeCtx(deps, tenantId, 'system:worker');
    let properties: Array<{ id: string }>;
    try {
      properties = await listTenantProperties(ctx);
    } catch (err) {
      summary.errors.push(`tenant ${tenantId}: ${(err as Error).message}`);
      continue;
    }
    for (const property of properties) {
      summary.properties++;
      // Each step stands alone: a problem applying inbound events must not stop availability going out.
      const step = async (fn: () => Promise<number | void>): Promise<number> => {
        try {
          return (await fn()) ?? 0;
        } catch (err) {
          summary.errors.push(`property ${property.id}: ${(err as Error).message}`);
          return 0;
        }
      };
      summary.inbound += await step(() => processReceivedChannelEvents(ctx, property.id));
      await step(() => sweepAllExpiredHolds(ctx, property.id));
      await step(() => expireGroupBlocks(ctx, property.id));
      summary.outbox += await step(() => processOutbox(ctx, property.id));
      await step(() => requeueDueFailures(ctx, property.id));
      summary.published += await step(() => dispatchPublications(ctx, property.id, deps.adapterFor));
      await step(() => deliverInAppNotifications(ctx, property.id));
      await step(() => escalateUnacknowledged(ctx, property.id));
    }
  }
  return summary;
}
