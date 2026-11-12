/**
 * One pass of background work for every hotel: channel bookings in, expired holds and group blocks, the outbox,
 * channel publishing, staff notifications and escalation, old sign-in sessions. The always-on worker
 * (apps/worker) runs it every 3 seconds; on hosting without one, the API runs it when the signed scheduler calls
 * (apps/api/src/internal.controller.ts). Each step is idempotent, so a repeated or overlapping pass is safe.
 */
import type { ChannelAdapter } from '@stayops/adapters';
import { safeErrorMessage, type Database } from '@stayops/db';
import type { Clock } from '@stayops/domain';
import { deliverInAppNotifications, listTenantProperties, makeCtx, processReceivedChannelEvents, tenantsWithWork } from './access';
import { pullChannelBookings } from './channel-intake';
import { dispatchPublications, processOutbox, requeueDueFailures, type ChannelConnection } from './distribution';
import { expireGroupBlocks } from './groups';
import { escalateUnacknowledged } from './housekeeping';
import { sweepAllExpiredHolds } from './inventory/holds';
import { pruneAuthSessions } from './sessions';

const HOUR_MS = 3_600_000;
/** How often a property's polled providers (Channex) are asked for bookings. Their booking API allows 100 calls a minute per key. */
const PULL_EVERY_MS = 30_000;
const lastSessionPrune = new Map<string, number>();
const lastPull = new Map<string, number>();

export interface CycleDeps {
  db: Database;
  clock: Clock;
  adapterFor: (connection: ChannelConnection) => ChannelAdapter;
  onlyTenants?: string[];
}

/** The steps of a pass, in the order they run. Their times show where a slow pass spends it. */
const STEPS = ['tenants', 'properties', 'pull', 'inbound', 'holds', 'groups', 'outbox', 'requeue', 'publish', 'notify', 'escalate'] as const;
export type CycleStep = (typeof STEPS)[number];

export interface CycleSummary {
  tenants: number;
  properties: number;
  outbox: number;
  inbound: number;
  published: number;
  errors: string[];
  /** Milliseconds spent in each step, added up over every tenant and property. Contains no hotel detail. */
  stepMs: Record<CycleStep, number>;
}

/**
 * One pass of background work. Every step runs in an explicit tenant context, and a failure in one
 * property is recorded and does not stop the others. Each step is idempotent, so a repeated pass is safe.
 */
export async function runCycle(deps: CycleDeps): Promise<CycleSummary> {
  const stepMs = Object.fromEntries(STEPS.map((name) => [name, 0])) as Record<CycleStep, number>;
  const summary: CycleSummary = { tenants: 0, properties: 0, outbox: 0, inbound: 0, published: 0, errors: [], stepMs };
  // Wall-clock time, not the injected clock: a test's fixed clock never moves.
  const timed = async <T>(name: CycleStep, fn: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      stepMs[name] += Math.round(performance.now() - start);
    }
  };
  const tenants = deps.onlyTenants ?? (await timed('tenants', () => tenantsWithWork(deps.db)));
  for (const tenantId of tenants) {
    summary.tenants++;
    const ctx = makeCtx(deps, tenantId, 'system:worker');
    let properties: Array<{ id: string }>;
    try {
      properties = await timed('properties', async () => {
        const found = await listTenantProperties(ctx);
        const now = deps.clock.now().getTime();
        if (now - (lastSessionPrune.get(tenantId) ?? 0) >= HOUR_MS) {
          lastSessionPrune.set(tenantId, now);
          await pruneAuthSessions(ctx);
        }
        return found;
      });
    } catch (err) {
      summary.errors.push(`tenant ${tenantId}: ${safeErrorMessage(err)}`);
      continue;
    }
    for (const property of properties) {
      summary.properties++;
      // Each step stands alone: a problem applying inbound events must not stop availability going out.
      const step = async (name: CycleStep, fn: () => Promise<number | void>): Promise<number> => {
        try {
          return (await timed(name, fn)) ?? 0;
        } catch (err) {
          summary.errors.push(`property ${property.id}: ${safeErrorMessage(err)}`);
          return 0;
        }
      };
      const now = deps.clock.now().getTime();
      if (now - (lastPull.get(property.id) ?? -Infinity) >= PULL_EVERY_MS) {
        lastPull.set(property.id, now);
        await step('pull', async () => {
          const pulled = await pullChannelBookings(ctx, property.id, deps.adapterFor);
          if (pulled.errors.length) throw new Error(pulled.errors.join('; '));
        });
      }
      summary.inbound += await step('inbound', () => processReceivedChannelEvents(ctx, property.id));
      await step('holds', () => sweepAllExpiredHolds(ctx, property.id));
      await step('groups', () => expireGroupBlocks(ctx, property.id));
      summary.outbox += await step('outbox', () => processOutbox(ctx, property.id));
      await step('requeue', () => requeueDueFailures(ctx, property.id));
      summary.published += await step('publish', () => dispatchPublications(ctx, property.id, deps.adapterFor));
      await step('notify', () => deliverInAppNotifications(ctx, property.id));
      await step('escalate', () => escalateUnacknowledged(ctx, property.id));
    }
  }
  return summary;
}
