import 'reflect-metadata';
import { Module, type DynamicModule, type INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import { AccessGuard, CONFIG, paymentProviderOf, RATE_LIMITER, type ApiConfig } from './access';
import { AuthController, DevAuthController, OIDC_SERVICE, OidcController } from './auth.controller';
import { ApiExceptionFilter } from './errors';
import { AiosellController } from './aiosell.controller';
import { InternalController } from './internal.controller';
import { OidcService } from './oidc';
import { PropertyController } from './property.controller';
import { PublicController, SimulatorController, SimulatorWebhooksController } from './public.controller';
import { MemoryRateLimiter } from './rate-limit';

const SIMULATED = 'simulated';
const OIDC = 'oidc';

@Module({})
class AppModule {
  static forRoot(config: ApiConfig): DynamicModule {
    const simulators = paymentProviderOf(config) === 'simulator';
    const oidc = config.identityProvider === OIDC ? new OidcService(config.oidc as NonNullable<ApiConfig['oidc']>, config.sessionSecret) : null;
    return {
      module: AppModule,
      // What is not registered cannot be reached. The account picker and the simulators exist only where they are allowed.
      controllers: [
        AuthController,
        PropertyController,
        PublicController,
        ...(config.identityProvider === SIMULATED ? [DevAuthController] : []),
        ...(oidc ? [OidcController] : []),
        ...(simulators ? [SimulatorController, SimulatorWebhooksController] : []),
        // The scheduled pass exists only where a scheduler's signing keys are configured.
        ...(config.scheduledPass ? [InternalController] : []),
        // Aiosell's booking address exists only where its shared secret is configured.
        ...(config.aiosell ? [AiosellController] : []),
      ],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: OIDC_SERVICE, useValue: oidc },
        { provide: RATE_LIMITER, useValue: config.rateLimiter ?? new MemoryRateLimiter() },
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
      ],
    };
  }
}

const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];

/** The production check depends on NODE_ENV being set. This one holds on a server where somebody forgot. */
export function assertSafeBinding(host: string, identityProvider: string, paymentProvider: string = 'none'): void {
  if (LOOPBACK.includes(host)) return;
  if (identityProvider === SIMULATED) throw new Error(`Refusing to listen on ${host} with simulated identity. See docs/decisions/0003-identity-simulator.md`);
  if (paymentProvider === 'simulator') throw new Error(`Refusing to listen on ${host} with the payment simulator. See docs/simulators.md`);
}

/** For an API that only ever answers with JSON. The web apps set their own policy for pages. */
function securityHeaders(config: ApiConfig) {
  return (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    res.setHeader('Cache-Control', 'no-store');
    if (config.https) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

export async function createApp(config: ApiConfig): Promise<INestApplication> {
  if (config.identityProvider !== SIMULATED && config.identityProvider !== OIDC) {
    throw new Error(`Identity provider "${config.identityProvider}" has no adapter. See docs/decisions/0005-identity-and-sessions.md`);
  }
  if (config.identityProvider === OIDC && !config.oidc) throw new Error('The oidc identity provider needs its settings. See docs/decisions/0005-identity-and-sessions.md');
  // Simulated identity signs anyone in by name. It must never answer on a production deployment.
  if (config.production && config.identityProvider === SIMULATED) {
    throw new Error('Refusing to start in production with simulated identity. See docs/decisions/0003-identity-simulator.md');
  }
  if (config.production && paymentProviderOf(config) === 'simulator') {
    throw new Error('Refusing to start in production with the payment simulator. See docs/simulators.md');
  }
  if (config.production && config.oidc?.allowInsecureIssuer) throw new Error('Refusing to start in production with an insecure identity provider address');
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), { rawBody: true, logger: ['error', 'warn'] });
  // X-Forwarded-For counts only through these addresses. Anyone else claiming to be a proxy is ignored.
  app.set('trust proxy', config.trustedProxies ?? ['loopback']);
  app.disable('x-powered-by');
  app.use(securityHeaders(config));
  // Room for a cutover file. Webhooks and everything else stay far below this.
  app.useBodyParser('json', { limit: '5mb' });
  app.use(cookieParser());
  app.enableCors({ origin: config.allowedOrigins, credentials: true });
  return app;
}
