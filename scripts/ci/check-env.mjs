#!/usr/bin/env node
/* global process, console, URL */
// CI only. Checks the .env that npm run secrets:init has just made on a runner, then masks its values in the job log.
// Every address must name this runner's own Postgres or Redis on localhost, every secret must be freshly random, and
// nothing in the job environment may override them. Prints setting names and never a value. See docs/CI.md.
import { readFileSync } from 'node:fs';

if (process.env.CI !== 'true') {
  console.error('This check is for CI runners only. Locally, use npm run secrets:init.');
  process.exit(1);
}

const env = Object.fromEntries(
  readFileSync('.env', 'utf8')
    .split(/\r?\n/)
    .filter((line) => /^[A-Z0-9_]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]),
);

const RANDOM = /^[0-9a-f]{64}$/;
const SECRETS = ['POSTGRES_PASSWORD', 'STAYOPS_APP_DB_PASSWORD', 'REDIS_PASSWORD', 'SESSION_SECRET', 'SIMULATOR_PAYMENT_SECRET'];
const ADDRESSES = {
  DATABASE_ADMIN_URL: { protocol: 'postgres:', user: 'stayops_owner', port: '54329', path: '/stayops', secret: 'POSTGRES_PASSWORD' },
  DATABASE_URL: { protocol: 'postgres:', user: 'stayops_app', port: '54329', path: '/stayops', secret: 'STAYOPS_APP_DB_PASSWORD' },
  REDIS_URL: { protocol: 'redis:', user: '', port: '63790', path: '', secret: 'REDIS_PASSWORD' },
};

// Mask first, so that nothing printed later can show a value, even by mistake.
for (const name of [...SECRETS, ...Object.keys(ADDRESSES)]) if (env[name]) console.log(`::add-mask::${env[name]}`);

const problems = [];
// Node and the test setup let the process environment win over .env, so an address set there would skip this check.
for (const name of [...Object.keys(ADDRESSES), 'TEST_DATABASE_URL', 'TEST_DATABASE_ADMIN_URL']) {
  if (process.env[name]) problems.push(`${name} is set in the job environment. CI must use only the .env it made`);
}
if (process.env.NODE_ENV === 'production') problems.push('NODE_ENV is production');
for (const name of SECRETS) if (!RANDOM.test(env[name] ?? '')) problems.push(`${name} is not a fresh random value`);
for (const [name, want] of Object.entries(ADDRESSES)) {
  let url;
  try {
    url = new URL(env[name] ?? '');
  } catch {
    problems.push(`${name} is not a valid address`);
    continue;
  }
  const local = url.protocol === want.protocol && url.hostname === 'localhost' && url.port === want.port && url.pathname === want.path && !url.search && !url.hash;
  const credentials = decodeURIComponent(url.username) === want.user && decodeURIComponent(url.password) === env[want.secret];
  if (!local) problems.push(`${name} does not point at this runner's own service`);
  if (!credentials) problems.push(`${name} does not use the ${want.secret} made for this run`);
}
if (env.IDENTITY_PROVIDER !== 'simulated') problems.push('IDENTITY_PROVIDER must be simulated in CI');
if (env.PAYMENT_PROVIDER !== 'simulator') problems.push('PAYMENT_PROVIDER must be the labelled simulator in CI');
for (const name of Object.keys(env).filter((key) => key.startsWith('OIDC_') && env[key])) problems.push(`${name} must not be set in CI`);

if (problems.length) {
  for (const problem of problems) console.log(`::error::${problem}`);
  process.exit(1);
}
console.log(`.env checked: ${Object.keys(ADDRESSES).length} addresses on this runner's own services and ${SECRETS.length} random secrets, all masked.`);
