#!/usr/bin/env node
/* global process, console */
// Creates or rotates the secrets in the local, untracked .env. It prints setting names and never a value.
//   node scripts/local-secrets.mjs init     creates .env from .env.example with new random values
//   node scripts/local-secrets.mjs rotate   replaces them in .env and in the running Postgres container
// Staging and production do not use this file or this script. See docs/SECRETS.md.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');
const template = path.join(root, '.env.example');
const command = process.argv[2];

// Hex needs no escaping in a URL, a shell, SQL or a Redis argument.
const random = () => randomBytes(32).toString('hex');

function fresh() {
  const owner = random();
  const app = random();
  const redis = random();
  return {
    POSTGRES_PASSWORD: owner,
    DATABASE_ADMIN_URL: `postgres://stayops_owner:${owner}@localhost:54329/stayops`,
    DATABASE_URL: `postgres://stayops_app:${app}@localhost:54329/stayops`,
    STAYOPS_APP_DB_PASSWORD: app,
    REDIS_PASSWORD: redis,
    REDIS_URL: `redis://:${redis}@localhost:63790`,
    SESSION_SECRET: random(),
    SIMULATOR_PAYMENT_SECRET: random(),
  };
}

/** Rewrites only the named settings. Comments, order and every other setting stay as they are. */
function apply(text, values) {
  const seen = new Set();
  const lines = text.split(/\r?\n/).map((line) => {
    const name = /^([A-Z0-9_]+)=/.exec(line)?.[1];
    if (!name || !(name in values)) return line;
    seen.add(name);
    return `${name}=${values[name]}`;
  });
  for (const [name, value] of Object.entries(values)) if (!seen.has(name)) lines.push(`${name}=${value}`);
  return lines.join('\n');
}

/** The SQL goes in on stdin, so the new password is never on a command line. */
function setDatabasePasswords(values) {
  // Compose insists on these while reading its file, even for a lookup, and an older .env may not have them yet.
  const lookup = { ...process.env, POSTGRES_PASSWORD: 'unused', REDIS_PASSWORD: 'unused' };
  const container = execFileSync('docker', ['compose', 'ps', '-q', 'postgres'], { cwd: root, encoding: 'utf8', env: lookup }).trim();
  if (!container) throw new Error('The Postgres container is not running. Start it with npm run infra:up, then rotate again.');
  const sql = `ALTER ROLE stayops_owner PASSWORD '${values.POSTGRES_PASSWORD}';\nALTER ROLE stayops_app PASSWORD '${values.STAYOPS_APP_DB_PASSWORD}';\n`;
  execFileSync('docker', ['exec', '-i', container, 'psql', '-q', '-U', 'stayops_owner', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], { input: sql, stdio: ['pipe', 'ignore', 'inherit'] });
}

const names = (values) => Object.keys(values).join(', ');

if (command === 'init') {
  if (existsSync(envFile)) {
    console.log('.env already exists. Use npm run secrets:rotate to replace its secrets.');
    process.exit(0);
  }
  const values = fresh();
  writeFileSync(envFile, apply(readFileSync(template, 'utf8'), values), { mode: 0o600 });
  console.log(`Created .env with new random values for: ${names(values)}`);
} else if (command === 'rotate') {
  if (!existsSync(envFile)) throw new Error('.env does not exist. Run npm run secrets:init.');
  const values = fresh();
  // Database first: if it fails, .env still matches what the database accepts.
  setDatabasePasswords(values);
  writeFileSync(envFile, apply(readFileSync(envFile, 'utf8'), values), { mode: 0o600 });
  console.log(`Rotated: ${names(values)}`);
  console.log('Next: docker compose up -d --wait, then restart the API and worker. Every signed-in session is now invalid.');
} else {
  console.error('Usage: node scripts/local-secrets.mjs init|rotate');
  process.exit(1);
}
