// Turns the variables `neon env pull` wrote into the ones StayOps reads. Prints names only, never a value.
//   npm run neon:env -- [--from .env.neon] [--to .env.beta]
// The target keeps every other line it has, and keeps its runtime password so the role is not rotated by accident.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { appEnvFromNeon, mergeEnvText } from './neon-env';

const argument = (name: string, fallback: string) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 && process.argv[index + 1] ? (process.argv[index + 1] as string) : fallback;
};
const from = argument('from', '.env.neon');
const to = argument('to', '.env.beta');

// The local demo lives in .env and the template in .env.example. Neither may be pointed at a hosted database.
const target = path.basename(to);
if (!target.startsWith('.env.') || target === '.env.example') throw new Error(`Refusing to write ${to}. Use a .env.<name> file, which git ignores`);

const read = (file: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((line) => /^[A-Z0-9_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).replace(/^"(.*)"$/, '$1')]),
  );

if (!existsSync(from)) throw new Error(`${from} does not exist. Run neon env pull --file ${from} first`);
const existing = existsSync(to) ? read(to) : {};
const kept = (existing.STAYOPS_APP_DB_PASSWORD ?? '').length >= 32;
const password = kept ? (existing.STAYOPS_APP_DB_PASSWORD as string) : randomBytes(32).toString('hex');
const values = appEnvFromNeon(read(from), password);
writeFileSync(to, mergeEnvText(existsSync(to) ? readFileSync(to, 'utf8') : '', { ...values }), { mode: 0o600 });
console.log(`Wrote ${Object.keys(values).join(', ')} to ${to}. Values not shown. Runtime password ${kept ? 'kept' : 'generated'}.`);
