import { afterAll, describe, expect, it } from 'vitest';
import { connect } from '../src/index';
import { closeTestDb, testAdmin } from '../../../test-support/fixtures';

afterAll(closeTestDb);

describe('database connections', () => {
  it('survives the database dropping an idle connection, as a failover or restart does', async () => {
    const handle = await connect(process.env.TEST_DATABASE_URL as string, 2);
    const { rows } = await handle.pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await testAdmin().query('SELECT pg_terminate_backend($1)', [rows[0]!.pid]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(handle.pool.query('SELECT 1 AS ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] });
    await handle.close();
  });
});
