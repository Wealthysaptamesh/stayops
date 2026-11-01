import { connect } from '@stayops/db';
import { FixedClock, systemClock } from '@stayops/domain';
import { createApp } from './app';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const { db } = await connect(required('DATABASE_URL'), 20);
// A fixed clock exists for labelled demonstrations and browser tests only.
const clock = process.env.STAYOPS_FIXED_NOW ? new FixedClock(new Date(process.env.STAYOPS_FIXED_NOW)) : systemClock;

const app = await createApp({
  db,
  clock,
  sessionSecret: required('SESSION_SECRET'),
  identityProvider: process.env.IDENTITY_PROVIDER ?? 'simulated',
  simulatorPaymentSecret: required('SIMULATOR_PAYMENT_SECRET'),
  allowedOrigins: [process.env.MANAGER_WEB_URL ?? 'http://localhost:3000'],
  production: process.env.NODE_ENV === 'production',
});
const port = Number(process.env.API_PORT ?? 4000);
await app.listen(port);
console.log(`StayOps API listening on http://localhost:${port}`);
