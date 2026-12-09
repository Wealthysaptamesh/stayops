// Migration 0008 strips the word "null" or "undefined" that some channels sent for a missing name part.
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTestDb, makeHotel, testAdmin } from '../../../test-support/fixtures';

const migration = readFileSync(new URL('../migrations/0008_strip_null_guest_names.sql', import.meta.url), 'utf8');

afterAll(async () => {
  await closeTestDb();
});

describe('cleaning guest names stored with a literal null', () => {
  it('drops the placeholder words, leaves other names alone, and changes nothing when run again', async () => {
    const h = await makeHotel({ rooms: { STD: 1 } });
    const admin = testAdmin();
    const names = ['Asha Rao null', 'null Kiran Das', 'NULL', 'Ravi undefined Shah', 'Nullah Annulla'];
    const ids: string[] = [];
    for (const name of names) {
      const { rows } = await admin.query<{ id: string }>(`INSERT INTO guests (tenant_id, full_name) VALUES ($1, $2) RETURNING id`, [h.tenantId, name]);
      ids.push(rows[0]!.id);
    }
    const read = async () => (await admin.query<{ id: string; full_name: string }>(`SELECT id, full_name FROM guests WHERE id = ANY($1)`, [ids])).rows.reduce<Record<string, string>>((m, r) => ({ ...m, [r.id]: r.full_name }), {});

    await admin.query(migration);
    const once = await read();
    expect(ids.map((id) => once[id])).toEqual(['Asha Rao', 'Kiran Das', 'Guest', 'Ravi Shah', 'Nullah Annulla']);

    await admin.query(migration);
    expect(await read()).toEqual(once);
  });
});
