import { createHash } from 'node:crypto';
import { schema, type Tx } from '@stayops/db';
import { sql } from 'drizzle-orm';
import type { Ctx } from './context';
import { invalid, notFound } from './errors';

export function rowsOf<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

/** Passes a JS array as one bound parameter rather than expanding it into a value list. */
export const arrayParam = (values: readonly string[]) => sql.param(values);

export interface EventInput {
  propertyId: string;
  type: string;
  aggregateId: string;
  aggregateVersion?: number;
  payload?: Record<string, unknown>;
}

/** Writes an event in the same transaction as the change it describes. */
export async function emit(tx: Tx, ctx: Ctx, e: EventInput): Promise<void> {
  await tx.insert(schema.outboxEvents).values({
    tenantId: ctx.tenantId,
    propertyId: e.propertyId,
    type: e.type,
    aggregateId: e.aggregateId,
    aggregateVersion: e.aggregateVersion ?? 1,
    payload: e.payload ?? {},
    occurredAt: ctx.clock.now(),
    correlationId: ctx.correlationId,
  });
}

export interface AuditInput {
  propertyId?: string;
  action: string;
  entityType: string;
  entityId: string;
  summary?: Record<string, unknown>;
  reason?: string;
}

export async function audit(tx: Tx, ctx: Ctx, a: AuditInput): Promise<void> {
  await tx.insert(schema.auditLog).values({
    tenantId: ctx.tenantId,
    propertyId: a.propertyId,
    actor: ctx.actor,
    action: a.action,
    entityType: a.entityType,
    entityId: a.entityId,
    summary: a.summary ?? {},
    reason: a.reason,
    correlationId: ctx.correlationId,
    at: ctx.clock.now(),
  });
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, stable(v)]),
    );
  }
  return value;
}

export function hashRequest(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(body))).digest('hex');
}

/**
 * Exactly-once effect for a key within a transaction. A concurrent duplicate blocks on the unique key until
 * the first commits, then reads its stored response. If the first rolled back, the duplicate proceeds.
 */
export async function idempotent<T>(tx: Tx, ctx: Ctx, operation: string, key: string, body: unknown, fn: () => Promise<T>): Promise<T> {
  if (!key) throw invalid('idempotency_key_required', 'An idempotency key is required for this operation');
  const scope = `${operation}:${ctx.actor}`;
  const requestHash = hashRequest(body);
  const inserted = await tx.execute(sql`
    INSERT INTO idempotency_keys (tenant_id, scope, key, request_hash, response)
    VALUES (${ctx.tenantId}::uuid, ${scope}, ${key}, ${requestHash}, 'null'::jsonb)
    ON CONFLICT DO NOTHING RETURNING key`);
  if (!inserted.rowCount) {
    const [existing] = rowsOf<{ request_hash: string; response: T }>(
      await tx.execute(sql`SELECT request_hash, response FROM idempotency_keys
        WHERE tenant_id = ${ctx.tenantId}::uuid AND scope = ${scope} AND key = ${key}`),
    );
    if (!existing) throw notFound('Idempotency record');
    if (existing.request_hash !== requestHash) {
      throw invalid('idempotency_key_reused', 'This idempotency key was already used with a different request');
    }
    return existing.response;
  }
  const result = await fn();
  await tx.execute(sql`UPDATE idempotency_keys SET response = ${JSON.stringify(result ?? null)}::jsonb
    WHERE tenant_id = ${ctx.tenantId}::uuid AND scope = ${scope} AND key = ${key}`);
  return result;
}
