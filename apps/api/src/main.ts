import { connect } from '@stayops/db';
import { FixedClock, systemClock } from '@stayops/domain';
import { channelAdaptersFrom, redisConnectionFrom } from '@stayops/services';
import { Redis } from 'ioredis';
import { createApp } from './app';
import { loadApiEnvironment } from './config';
import { RedisRateLimiter } from './rate-limit';

const env = loadApiEnvironment(process.env);

const { db } = await connect(env.databaseUrl, env.databasePoolMax);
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
});
if (env.scheduledPass) console.log('Background work runs when the signed scheduler calls /v1/internal/cycle.');
await app.listen(env.port, env.host);
console.log(`StayOps API listening on http://${env.host}:${env.port}`);
