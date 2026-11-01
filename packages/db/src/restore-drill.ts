import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export interface DrillCheck {
  name: string;
  source: string;
  restored: string;
  ok: boolean;
}

export interface RestoreReport {
  passed: boolean;
  sourceDatabase: string;
  targetDatabase: string;
  startedAt: string;
  durationSeconds: number;
  targetSeconds: number;
  dumpBytes: number;
  checks: DrillCheck[];
  note: string;
}

const STATS: Record<string, string> = {
  room_night_claims: `SELECT count(*)::text AS v FROM room_night_claims`,
  journal_totals: `SELECT COALESCE(SUM(debit_minor), 0)::text || '/' || COALESCE(SUM(credit_minor), 0)::text AS v FROM journal_lines`,
  outbox_events: `SELECT count(*)::text || '/' || count(*) FILTER (WHERE dispatched_at IS NULL)::text AS v FROM outbox_events`,
  folio_charges: `SELECT count(*)::text || '/' || COALESCE(SUM(gross_minor), 0)::text AS v FROM folio_charges`,
  payments: `SELECT count(*)::text || '/' || COALESCE(SUM(amount_minor), 0)::text AS v FROM payments`,
  unbalanced_entries: `SELECT count(*)::text AS v FROM (SELECT entry_id FROM journal_lines GROUP BY entry_id HAVING SUM(debit_minor) <> SUM(credit_minor)) x`,
  duplicate_claims: `SELECT count(*)::text AS v FROM (SELECT room_id, stay_date FROM room_night_claims GROUP BY room_id, stay_date HAVING count(*) > 1) x`,
  row_security: `SELECT count(*)::text AS v FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity`,
  immutable_triggers: `SELECT count(*)::text AS v FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE '%\\_immutable'`,
};

/** These must be zero in any healthy database, as well as equal between source and restore. */
const MUST_BE_ZERO = new Set(['unbalanced_entries', 'duplicate_claims']);

function run(command: string, args: string[], stdin?: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: repoRoot, stdio: [stdin ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr?.on('data', (d: Buffer) => {
      errors += d.toString();
    });
    if (stdin && child.stdin) stdin.pipe(child.stdin);
    child.on('error', reject);
    child.on('close', (status) => (status === 0 ? resolve() : reject(new Error(`${command} ${args[3] ?? ''} failed: ${errors.slice(0, 500)}`))));
  });
}

/**
 * Takes a real dump of a consistent snapshot, restores it into a separate database and proves it matches. The figures
 * compared with are read from the same snapshot, so traffic on the source during the drill cannot blur the result.
 */
export async function runRestoreDrill(input: { sourceAdminUrl: string; targetDatabase: string; targetSeconds: number; keep?: boolean }): Promise<RestoreReport> {
  if (!/_restore_drill(_\w+)?$/.test(input.targetDatabase)) throw new Error(`Refusing to restore into "${input.targetDatabase}": the target must be a dedicated drill database`);
  const url = new URL(input.sourceAdminUrl);
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error(`Refusing to run a drill against ${url.hostname}`);
  const sourceDb = url.pathname.slice(1);
  const user = decodeURIComponent(url.username);
  const startedAt = new Date();
  const clock = process.hrtime.bigint();

  const maintenance = new URL(input.sourceAdminUrl);
  maintenance.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: maintenance.toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${input.targetDatabase} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${input.targetDatabase}`);

  const source = new pg.Client({ connectionString: input.sourceAdminUrl });
  await source.connect();
  const target = new URL(input.sourceAdminUrl);
  target.pathname = `/${input.targetDatabase}`;
  const restored = new pg.Client({ connectionString: target.toString() });

  const collect = async (client: pg.Client) => {
    const out: Record<string, string> = {};
    for (const [name, query] of Object.entries(STATS)) out[name] = ((await client.query<{ v: string }>(query)).rows[0] as { v: string }).v;
    return out;
  };

  let dumpBytes = 0;
  try {
    await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = ((await source.query<{ s: string }>('SELECT pg_export_snapshot() AS s')).rows[0] as { s: string }).s;
    const before = await collect(source);

    const dump = spawn('docker', ['compose', 'exec', '-T', 'postgres', 'pg_dump', '-U', user, '-d', sourceDb, '-Fc', `--snapshot=${snapshot}`], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    let dumpErrors = '';
    dump.stderr.on('data', (d: Buffer) => {
      dumpErrors += d.toString();
    });
    dump.stdout.on('data', (d: Buffer) => {
      dumpBytes += d.length;
    });
    const dumped = new Promise<void>((resolve, reject) => {
      dump.on('error', reject);
      dump.on('close', (status) => (status === 0 ? resolve() : reject(new Error(`pg_dump failed: ${dumpErrors.slice(0, 500)}`))));
    });
    await Promise.all([run('docker', ['compose', 'exec', '-T', 'postgres', 'pg_restore', '-U', user, '-d', input.targetDatabase, '--exit-on-error'], dump.stdout), dumped]);
    await source.query('COMMIT');

    await restored.connect();
    const after = await collect(restored);
    await restored.end();

    const checks: DrillCheck[] = Object.keys(STATS).map((name) => ({
      name,
      source: before[name] as string,
      restored: after[name] as string,
      ok: before[name] === after[name] && (!MUST_BE_ZERO.has(name) || after[name] === '0') && (name !== 'row_security' || after[name] !== '0'),
    }));
    const journal = (after.journal_totals as string).split('/');
    const balanced = journal[0] === journal[1];
    checks.push({ name: 'journal_debits_equal_credits', source: before.journal_totals as string, restored: after.journal_totals as string, ok: balanced });
    const durationSeconds = Number(process.hrtime.bigint() - clock) / 1e9;
    return {
      passed: checks.every((c) => c.ok) && durationSeconds <= input.targetSeconds,
      sourceDatabase: sourceDb,
      targetDatabase: input.targetDatabase,
      startedAt: startedAt.toISOString(),
      durationSeconds: Math.round(durationSeconds * 10) / 10,
      targetSeconds: input.targetSeconds,
      dumpBytes,
      checks,
      note: 'Local Docker Postgres, restored on the same server. This proves the procedure and reconciliation, not recovery time or data loss on production infrastructure, which need a drill there.',
    };
  } finally {
    await source.end().catch(() => undefined);
    await restored.end().catch(() => undefined);
    if (!input.keep) await admin.query(`DROP DATABASE IF EXISTS ${input.targetDatabase} WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }
}
