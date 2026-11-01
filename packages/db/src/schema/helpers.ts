import { sql, type SQL } from 'drizzle-orm';
import {
  bigint,
  check,
  date,
  foreignKey,
  timestamp,
  uuid,
  type AnyPgColumn,
  type PgColumn,
} from 'drizzle-orm/pg-core';

export const pk = () => uuid('id').primaryKey().defaultRandom();
export const tenantRef = () => uuid('tenant_id').notNull();
export const propertyRef = () => uuid('property_id').notNull();
/** Integer minor units (paise). Never floating point. */
export const money = (name: string) => bigint(name, { mode: 'number' });
/** Explicit local calendar date in the property's timezone: YYYY-MM-DD. */
export const localDate = (name: string) => date(name, { mode: 'string' });
/** UTC instant. */
export const instant = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
export const createdAt = () => instant('created_at').notNull().defaultNow();

export function oneOf(name: string, column: PgColumn, values: readonly string[]) {
  const list = values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ');
  return check(name, sql`${column} in (${sql.raw(list)})`);
}

/** Composite FK that makes cross-tenant references impossible at the database level. */
export function tenantFk(
  name: string,
  tenantColumn: AnyPgColumn,
  column: AnyPgColumn,
  parentTenant: AnyPgColumn,
  parentId: AnyPgColumn,
) {
  return foreignKey({ name, columns: [tenantColumn, column], foreignColumns: [parentTenant, parentId] });
}

export function rawCheck(name: string, expr: SQL) {
  return check(name, expr);
}
