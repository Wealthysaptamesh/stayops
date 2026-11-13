import { connect } from '@stayops/db';
import { FixedClock, systemClock } from '@stayops/domain';
import { channelAdaptersFrom, redisConnectionFrom } from '@stayops/services';
import { Redis } from 'ioredis';
import { createApp } from './app';
import { loadApiEnvironment } from './config';
import { RedisRateLimiter } from './rate-limit';
import { startupTimings } from './startup-timing';

// Static imports have all loaded by the time this line runs, so the process's age is the time spent loading code.
const codeMs = process.uptime() * 1000;
let mark = performance.now();
const lap = () => {
  const now = performance.now();
  const elapsed = now - mark;
  mark = now;
  return elapsed;
};

const env = loadApiEnvironment(process.env);

const { db } = await connect(env.databaseUrl, env.databasePoolMax);
const databaseMs = lap();
// A fixed clock exists for labelled demonstrations and browser tests only.
const clock = !env.production && process.env.STAYOPS_FIXED_NOW ? new FixedClock(new Date(process.env.STAYOPS_FIXED_NOW)) : systemClock;
const rateLimiter = env.redisUrl ? new RedisRateLimiter(new Redis({ ...redisConnectionFrom(env.redisUrl), maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false })) : undefined;

const app = await createApp({
  db,
  clock,
  sessionSecret: env.sessionSecret,
  identityProvider: env.identityProvider,
  simulatorPaymentSecret: env.simulatorPaymentSecret,
  allowedOrigins: env.allowedOrigins,
  production: env.production,
  https: env.https,
  paymentProvider: env.paymentProvider,
  oidc: env.oidc,
  trustedProxies: env.trustedProxies,
  rateLimiter,
  rateLimitScale: env.rateLimitScale,
  holdLimits: env.holdLimits,
  ...(env.scheduledPass ? { scheduledPass: env.scheduledPass, channelAdapters: channelAdaptersFrom(process.env) } : {}),
  ...(env.aiosell ? { aiosell: env.aiosell } : {}),
});
if (env.scheduledPass) console.log('Background work runs when the signed scheduler calls /v1/internal/cycle.');
if (env.aiosell) console.log('Aiosell bookings are received at /v1/channels/aiosell/<connection>/reservations.');
const appMs = lap();
await app.listen(env.port, env.host);
const listenMs = lap();
console.log(`StayOps API listening on http://${env.host}:${env.port}`);
console.log(startupTimings({ codeMs, databaseMs, appMs, listenMs }));
