import { randomUUID } from 'node:crypto';
import { ForbiddenException, HttpException, Inject, Injectable, NotFoundException, SetMetadata, UnauthorizedException, type CanActivate, type ExecutionContext, type PipeTransform } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Database } from '@stayops/db';
import { can, type Clock, type Permission, type Role } from '@stayops/domain';
import { loadGrants, makeCtx, type Ctx, type PropertyGrant } from '@stayops/services';
import type { Request } from 'express';
import { verifySession, type SessionPayload } from './session';

export interface ApiConfig {
  db: Database;
  clock: Clock;
  sessionSecret: string;
  identityProvider: string;
  simulatorPaymentSecret: string;
  allowedOrigins: string[];
  production?: boolean;
}

export const CONFIG = Symbol('CONFIG');
export const SESSION_COOKIE = 'stayops_session';

const PUBLIC = 'stayops:public';
const PERMISSION = 'stayops:permission';

/** No session required. Public routes establish tenant context only from a verified host or a signed webhook. */
export const Public = () => SetMetadata(PUBLIC, true);
export const Perm = (permission: Permission) => SetMetadata(PERMISSION, permission);

export interface AuthedRequest extends Request {
  session: SessionPayload;
  grants: PropertyGrant[];
  grant: PropertyGrant;
  ctx: Ctx;
  rawBody?: Buffer;
}

const WINDOW_MS = 60_000;
const PUBLIC_LIMIT = 600;

@Injectable()
export class AccessGuard implements CanActivate {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(CONFIG) private readonly config: ApiConfig,
  ) {}

  private throttle(ip: string): void {
    const now = Date.now();
    const entry = this.hits.get(ip);
    if (!entry || entry.resetAt < now) {
      if (this.hits.size > 10_000) this.hits.clear();
      this.hits.set(ip, { count: 1, resetAt: now + WINDOW_MS });
      return;
    }
    entry.count++;
    if (entry.count > PUBLIC_LIMIT) throw new HttpException('Too many requests', 429);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) {
      this.throttle(req.ip ?? 'unknown');
      return true;
    }

    // Cookies are SameSite=Lax; a state change from an unexpected browser origin is refused as well.
    const origin = req.headers.origin;
    if (req.method !== 'GET' && origin && !this.config.allowedOrigins.includes(origin)) throw new ForbiddenException('Origin not allowed');

    const session = verifySession(req.cookies?.[SESSION_COOKIE], this.config.sessionSecret, this.config.clock.now().getTime());
    if (!session) throw new UnauthorizedException('Please sign in');
    // Grants are read fresh on every request, so a disabled membership loses access immediately.
    const grants = await loadGrants(this.config.db, session.tenantId, session.membershipId);
    if (!grants.length) throw new UnauthorizedException('Please sign in');
    req.session = session;
    req.grants = grants;
    req.ctx = makeCtx(this.config, session.tenantId, `user:${session.userId}`, typeof req.headers['x-correlation-id'] === 'string' ? req.headers['x-correlation-id'] : randomUUID());

    const propertyId = req.params?.propertyId as string | undefined;
    if (propertyId) {
      const grant = grants.find((g) => g.propertyId === propertyId);
      // Same answer for a sibling property and another tenant's property: existence is not disclosed.
      if (!grant) throw new ForbiddenException('You do not have access to this property');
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

export const DateParam = /^\d{4}-\d{2}-\d{2}$/;
