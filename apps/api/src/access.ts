import { randomUUID } from 'node:crypto';
import { ForbiddenException, HttpException, Inject, Injectable, NotFoundException, SetMetadata, UnauthorizedException, type CanActivate, type ExecutionContext, type PipeTransform } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Database } from '@stayops/db';
import { can, type Clock, type Permission, type Role } from '@stayops/domain';
import { findAuthSession, loadGrants, makeCtx, type AuthSession, type Ctx, type PropertyGrant } from '@stayops/services';
import type { Request, Response } from 'express';
import type { OidcSettings } from './oidc';
import { clientKeyFor, RATE_POLICY, type RateClass, type RateLimiter } from './rate-limit';

export interface ApiConfig {
  db: Database;
  clock: Clock;
  /** Keys the session token hash and the sign-in transaction cookie. */
  sessionSecret: string;
  identityProvider: string;
  simulatorPaymentSecret: string;
  allowedOrigins: string[];
  production?: boolean;
  /** Defaults to the simulator in development and to none in production. */
  paymentProvider?: 'simulator' | 'none';
  oidc?: OidcSettings;
  /** Addresses allowed to set X-Forwarded-For, in Express `trust proxy` form. Defaults to loopback. */
  trustedProxies?: string[];
  rateLimiter?: RateLimiter;
  /** Multiplies every limit. Test runs raise it because one machine makes all their requests. */
  rateLimitScale?: number;
  holdLimits?: { perClient: number; shareOfRooms: number };
  /** The deployment is served over HTTPS, so browsers should be told to insist on it. */
  https?: boolean;
  /**
   * A scheduler (Upstash QStash) runs background work through POST /v1/internal/cycle. `destinationUrl` is the
   * public address QStash calls, which its signature names. `onlyTenants` limits a pass, for tests.
   */
  scheduledPass?: { signingKeys: string[]; destinationUrl: string; onlyTenants?: string[] };
  /** Channel connectors for the scheduled pass. Defaults to the simulator only. */
  channelAdapters?: import('@stayops/services').ChannelAdapters;
  /** Aiosell posts bookings to /v1/channels/aiosell/:connectionId/reservations with this shared secret. */
  aiosell?: { webhookSecret: string };
}

export const CONFIG = Symbol('CONFIG');
export const RATE_LIMITER = Symbol('RATE_LIMITER');

/** `__Host-` makes the browser refuse the cookie unless it is Secure, on this exact host, for the whole site. */
export const sessionCookieName = (config: Pick<ApiConfig, 'production'>) => (config.production ? '__Host-stayops_session' : 'stayops_session');

export const paymentProviderOf = (config: Pick<ApiConfig, 'paymentProvider' | 'production'>) => config.paymentProvider ?? (config.production ? 'none' : 'simulator');

export const DEFAULT_HOLD_LIMITS = { perClient: 3, shareOfRooms: 0.5 };

const PUBLIC = 'stayops:public';
const PERMISSION = 'stayops:permission';
const RATE_CLASS = 'stayops:rate-class';

/** No session required. Public routes establish tenant context only from a verified host or a signed webhook. */
export const Public = () => SetMetadata(PUBLIC, true);
export const Perm = (permission: Permission) => SetMetadata(PERMISSION, permission);
export const Rate = (rateClass: RateClass) => SetMetadata(RATE_CLASS, rateClass);

export interface AuthedRequest extends Request {
  session: AuthSession;
  grants: PropertyGrant[];
  grant: PropertyGrant;
  ctx: Ctx;
  rawBody?: Buffer;
  rateClass?: RateClass;
  clientKey: string;
}

export const tooManyRequests = (res: Response | undefined) => {
  res?.setHeader('Retry-After', '60');
  return new HttpException('Too many requests. Please wait a moment and try again.', 429);
};

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(CONFIG) private readonly config: ApiConfig,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  private limit(rateClass: RateClass, side: 'client' | 'tenant') {
    return Math.ceil(RATE_POLICY[rateClass][side] * (this.config.rateLimitScale ?? 1));
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const res = context.switchToHttp().getResponse<Response>();
    const targets = [context.getHandler(), context.getClass()];
    // req.ip follows X-Forwarded-For only through addresses named in `trust proxy`. See createApp.
    req.clientKey = clientKeyFor(req.ip, this.config.sessionSecret);

    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) {
      const rateClass = this.reflector.getAllAndOverride<RateClass>(RATE_CLASS, targets) ?? 'public-read';
      req.rateClass = rateClass;
      if (!(await this.limiter.hit(`${rateClass}:c:${req.clientKey}`, this.limit(rateClass, 'client')))) throw tooManyRequests(res);
      return true;
    }

    // Cookies are SameSite=Lax; a state change from an unexpected browser origin is refused as well.
    const origin = req.headers.origin;
    if (req.method !== 'GET' && origin && !this.config.allowedOrigins.includes(origin)) throw new ForbiddenException('Origin not allowed');

    const session = await findAuthSession(this.config, req.cookies?.[sessionCookieName(this.config)], this.config.sessionSecret);
    if (!session) throw new UnauthorizedException('Please sign in');
    // Grants are read fresh on every request, so a disabled membership loses access immediately.
    const grants = await loadGrants(this.config.db, session.tenantId, session.membershipId);
    if (!grants.length) throw new UnauthorizedException('Please sign in');
    if (!(await this.limiter.hit(`staff:c:${session.sessionId}`, this.limit('staff', 'client'))) || !(await this.limiter.hit(`staff:t:${session.tenantId}`, this.limit('staff', 'tenant')))) throw tooManyRequests(res);
    req.session = session;
    req.grants = grants;
    req.ctx = makeCtx(this.config, session.tenantId, `user:${session.userId}`, typeof req.headers['x-correlation-id'] === 'string' ? req.headers['x-correlation-id'] : randomUUID());

    const propertyId = req.params?.propertyId as string | undefined;
    if (propertyId) {
      const grant = grants.find((g) => g.propertyId === propertyId);
      // Same answer for a sibling property and another tenant's property: existence is not disclosed.
      if (!grant) throw new ForbiddenException('You do not have access to this property');
      // Checked here as well as at sign-in, because a role can be raised while a session is open.
      if (this.config.oidc?.mfaRoles.includes(grant.role as Role) && !session.mfa) throw new ForbiddenException('This role needs multi-factor sign-in. Please sign in again.');
      req.grant = grant;
      const permission = this.reflector.getAllAndOverride<Permission>(PERMISSION, targets);
      if (permission && !can(grant.role as Role, permission)) throw new ForbiddenException('You do not have permission to do this');
    }
    return true;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A malformed ID is simply not found. It never reaches SQL as a value that raises a database error. */
export class IdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!UUID.test(value)) throw new NotFoundException('That record was not found');
    return value;
  }
}
