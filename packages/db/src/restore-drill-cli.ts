import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRestoreDrill } from './restore-drill';

const adminUrl = process.env.DATABASE_ADMIN_URL;
if (!adminUrl) throw new Error('DATABASE_ADMIN_URL is not set');

// TRD: proposed recovery time objective of four hours.
const report = await runRestoreDrill({ sourceAdminUrl: adminUrl, targetDatabase: 'stayops_restore_drill', targetSeconds: 4 * 3600 });
const folder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../docs/evidence');
mkdirSync(folder, { recursive: true });
const file = path.join(folder, `restore-drill-${report.startedAt.slice(0, 10)}.json`);
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
console.log(`${report.passed ? 'PASSED' : 'FAILED'} in ${report.durationSeconds}s, ${report.dumpBytes} bytes dumped`);
for (const c of report.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: source ${c.source}, restored ${c.restored}`);
console.log(`Report: ${file}`);
if (!report.passed) process.exitCode = 1;
