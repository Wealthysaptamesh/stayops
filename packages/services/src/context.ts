import type { Database } from '@stayops/db';
import type { Clock } from '@stayops/domain';

/** Everything a domain operation needs. Tenant context is established from verified identity by the caller. */
export interface Ctx {
  db: Database;
  clock: Clock;
  tenantId: string;
  /** `user:<id>`, `integration:<connection>`, `system:<job>` or `guest:website`. */
  actor: string;
  correlationId: string;
}
