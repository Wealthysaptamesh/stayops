import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { devSignInSchema } from '@stayops/contracts';
import { can, PERMISSIONS, type Role } from '@stayops/domain';
import { findIdentity, listMemberships, loadDisplayName, loadGrants } from '@stayops/services';
import type { Response } from 'express';
import { CONFIG, Public, SESSION_COOKIE, type ApiConfig, type AuthedRequest } from './access';
import { signSession } from './session';

const SESSION_HOURS = 12;

/** Development identity only. See ADR 0003. Local grants stay authoritative when a real provider replaces this. */
@Controller('v1/auth')
export class AuthController {
  constructor(@Inject(CONFIG) private readonly config: ApiConfig) {}

  @Public()
  @Post('dev-sign-in')
  async devSignIn(@Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const { subject } = devSignInSchema.parse(body);
    const identity = await findIdentity(this.config.db, subject);
    if (!identity) throw new UnauthorizedException('That account does not exist');
    const [membership] = await listMemberships(this.config.db, identity.userId);
    if (!membership) throw new UnauthorizedException('That account has no active hotel');
    const exp = this.config.clock.now().getTime() + SESSION_HOURS * 3_600_000;
    const token = signSession({ userId: identity.userId, tenantId: membership.tenantId, membershipId: membership.membershipId, exp }, this.config.sessionSecret);
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: Boolean(this.config.production), maxAge: SESSION_HOURS * 3_600_000, path: '/' });
    return { ok: true };
  }

  @Post('sign-out')
  @HttpCode(200)
  signOut(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  }

  @Get('session')
  async session(@Req() req: AuthedRequest) {
    const memberships = await listMemberships(this.config.db, req.session.userId);
    const tenant = memberships.find((m) => m.tenantId === req.session.tenantId);
    const grants = await loadGrants(this.config.db, req.session.tenantId, req.session.membershipId);
    return {
      userId: req.session.userId,
      displayName: await loadDisplayName(this.config.db, req.session.tenantId, req.session.userId),
      tenant: tenant ? { id: tenant.tenantId, name: tenant.tenantName, status: tenant.tenantStatus } : null,
      identityProvider: this.config.identityProvider,
      properties: grants.map((g) => ({ ...g, permissions: PERMISSIONS.filter((p) => can(g.role as Role, p)) })),
    };
  }
}
