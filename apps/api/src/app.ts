import 'reflect-metadata';
import { Module, type DynamicModule, type INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AccessGuard, CONFIG, type ApiConfig } from './access';
import { AuthController } from './auth.controller';
import { ApiExceptionFilter } from './errors';
import { PropertyController } from './property.controller';
import { PublicController, WebhooksController } from './public.controller';

@Module({})
class AppModule {
  static forRoot(config: ApiConfig): DynamicModule {
    return {
      module: AppModule,
      controllers: [AuthController, PropertyController, PublicController, WebhooksController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
      ],
    };
  }
}

export async function createApp(config: ApiConfig): Promise<INestApplication> {
  if (config.identityProvider !== 'simulated') {
    throw new Error(`Identity provider "${config.identityProvider}" has no adapter yet. See docs/decisions/0003-identity-simulator.md`);
  }
  // Simulated identity signs anyone in by name. It must never answer on a production deployment.
  if (config.production) {
    throw new Error('Refusing to start in production with simulated identity. See docs/decisions/0003-identity-simulator.md');
  }
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config), { rawBody: true, logger: ['error', 'warn'] });
  // Room for a cutover file. Webhooks and everything else stay far below this.
  app.useBodyParser('json', { limit: '5mb' });
  app.use(cookieParser());
  app.enableCors({ origin: config.allowedOrigins, credentials: true });
  return app;
}
