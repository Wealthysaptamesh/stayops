import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { closeTestDb, testDb } from '../../../test-support/fixtures';
import { safeErrorLog, safeErrorMessage } from '../src/safe-error';

afterAll(closeTestDb);

const guestEmail = 'priya.sharma@example.test';
const guestPhone = '+91 98765 43210';

describe('what reaches a log', () => {
  it('a real failed statement loses its parameters and the value Postgres quotes', async () => {
    const { db } = await testDb();
    let failure: unknown;
    try {
      await db.execute(sql`SELECT ${guestEmail}::uuid, ${guestPhone}::date`);
    } catch (err) {
      failure = err;
    }
    expect(failure).toBeDefined();
    expect(String((failure as Error).message)).toContain(guestEmail);
    for (const text of [safeErrorMessage(failure), safeErrorLog(failure)]) {
      expect(text).toContain('22P02');
      expect(text).not.toContain(guestEmail);
      expect(text).not.toContain('98765');
    }
  });

  it('keeps the SQL text, which has no values, for finding the fault', async () => {
    const { db } = await testDb();
    const failure = await db.execute(sql`SELECT ${guestEmail}::uuid AS guest_lookup`).catch((err: unknown) => err);
    expect(safeErrorLog(failure)).toContain('guest_lookup');
  });

  it('masks contact details in any other message', () => {
    const text = safeErrorMessage(new Error(`Could not message ${guestEmail} on ${guestPhone}`));
    expect(text).not.toContain(guestEmail);
    expect(text).not.toContain('98765');
    expect(text).toContain('<email>');
    expect(text).toContain('<number>');
  });

  it('masks credentials in a connection address', () => {
    const text = safeErrorMessage(new Error('connect failed for postgres://stayops_app:hunter2hunter2@db.internal:5432/stayops'));
    expect(text).not.toContain('hunter2');
    expect(text).toContain('db.internal');
  });

  it('keeps stack frames but not the message at the top of the stack', () => {
    const err = new Error(`failed for ${guestEmail}`);
    const text = safeErrorLog(err);
    expect(text).toContain('safe-error.test');
    expect(text).not.toContain(guestEmail);
  });

  it('copes with something that is not an error', () => {
    expect(safeErrorMessage('plain text')).toContain('plain text');
    expect(safeErrorMessage(undefined)).toContain('Error');
    expect(safeErrorLog(null)).toContain('Error');
  });
});
