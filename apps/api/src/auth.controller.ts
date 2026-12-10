import { Body, Controller, ForbiddenException, Get, HttpCode, Inject, NotFoundException, Param, Post, Query, Req, Res, UnauthorizedException } from '@nestjs/common';
import { devSignInSchema } from '@stayops/contracts';
import { safeErrorMessage } from '@stayops/db';
import { businessDateFor, can, diffDays, PERMISSIONS, type Role } from '@stayops/domain';
import { createAuthSession, findAuthSession, findIdentity, listMemberships, listUserSessions, loadDisplayName, loadGrants, makeCtx, revokeAuthSession, revokeUserSessions, SESSION_ABSOLUTE_MS } from '@stayops/services';
import type { CookieOptions, Request, Response } from 'express';
import { CONFIG, IdPipe, Public, Rate, sessionCookieName, type ApiConfig, type AuthedRequest } from './access';
import { LOGIN_HINT_COOKIE, LOGIN_HINT_MS, openTransaction, OidcService, safeLoginHint, TRANSACTION_COOKIE } from './oidc';

export const OIDC_SERVICE = Symbol('OIDC_SERVICE');

export const baseCookie = (config: Pick<ApiConfig, 'production'>): CookieOptions => ({ httpOnly: true, sameSite: 'lax', secure: Boolean(config.production), path: '/' });

const setSessionCookie = (res: Response, config: ApiConfig, token: string) => res.cookie(sessionCookieName(config), token, { ...baseCookie(config), maxAge: SESSION_ABSOLUTE_MS });

@Controller('v1/auth')
export class AuthController {
  constructor(
    @Inject(CONFIG) private readonly config: ApiConfig,
    @Inject(OIDC_SERVICE) private readonly oidc: OidcService | null,
  ) {}

  /** Lets the sign-in page offer the right thing. Says nothing about any account. */
  @Public()
  @Get('config')
  authConfig() {
    return { mode: this.config.identityProvider };
  }

  /**
   * The session is revoked on the server, so a copied cookie stops working now rather than when it expires. Public,
   * because a session that has already ended must still be able to sign out: otherwise the remembered account stays,
   * and the next person at a shared computer is signed in as the last one.
   */
  @Public()
  @Rate('sign-in')
  @Post('sign-out')
  @HttpCode(200)
  async signOut(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    // The guard checks this for signed-in routes. A public one has to do it itself.
    const origin = req.headers.origin;
    if (origin && !this.config.allowedOrigins.includes(origin)) throw new ForbiddenException('Origin not allowed');
    const session = await findAuthSession(this.config, req.cookies?.[sessionCookieName(this.config)], this.config.sessionSecret);
    if (session) {
      const ctx = makeCtx(this.config, session.tenantId, `user:${session.userId}`);
      await revokeAuthSession(ctx, { sessionId: session.sessionId, userId: session.userId, reason: 'Signed out' });
    }
    res.clearCookie(sessionCookieName(this.config), baseCookie(this.config));
    res.clearCookie(LOGIN_HINT_COOKIE, baseCookie(this.config));
    return { ok: true, logoutUrl: await this.oidc?.logoutUrl().catch(() => null) ?? null };
  }

  @Post('sign-out-everywhere')
  @HttpCode(200)
  async signOutEverywhere(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const revoked = await revokeUserSessions(req.ctx, { userId: req.session.userId, reason: 'Signed out everywhere' });
    res.clearCookie(sessionCookieName(this.config), baseCookie(this.config));
    res.clearCookie(LOGIN_HINT_COOKIE, baseCookie(this.config));
    return { ok: true, revoked };
  }

  @Get('sessions')
  async sessions(@Req() req: AuthedRequest) {
    const rows = await listUserSessions(req.ctx, req.session.userId);
    return rows.map((row) => ({ ...row, current: row.id === req.session.sessionId }));
  }

  @Post('sessions/:id/revoke')
  @HttpCode(200)
  async revoke(@Req() req: AuthedRequest, @Param('id', IdPipe) id: string) {
    if (!(await revokeAuthSession(req.ctx, { sessionId: id, userId: req.session.userId, reason: 'Revoked by the user' }))) throw new NotFoundException('That session was not found');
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
      mfa: req.session.mfa,
      // daysBehind: how many days the open business date trails the hotel's own date, cutover included. Above zero, the
      // day close has been missed and every screen says so.
      properties: grants.map((g) => ({ ...g, daysBehind: Math.max(0, diffDays(g.businessDate, businessDateFor(this.config.clock.now(), g.timezone, g.cutoverTime))), permissions: PERMISSIONS.filter((p) => can(g.role as Role, p)) })),
    };
  }
}

/** The account picker. Registered only with simulated identity, which refuses production and any non-loopback address. See ADR 0003. */
@Controller('v1/auth')
export class DevAuthController {
  constructor(@Inject(CONFIG) private readonly config: ApiConfig) {}

  @Public()
  @Rate('sign-in')
  @Post('dev-sign-in')
  async devSignIn(@Req() req: Request, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const origin = req.headers.origin;
    if (origin && !this.config.allowedOrigins.includes(origin)) throw new ForbiddenException('Origin not allowed');
    const { subject } = devSignInSchema.parse(body);
    const identity = await findIdentity(this.config.db, subject);
    if (!identity) throw new UnauthorizedException('That account does not exist');
    const [membership] = await listMemberships(this.config.db, identity.userId);
    if (!membership) throw new UnauthorizedException('That account has no active hotel');
    const { token } = await createAuthSession(this.config, { tenantId: membership.tenantId, userId: identity.userId, membershipId: membership.membershipId, provider: 'simulated', mfa: false, secret: this.config.sessionSecret });
    setSessionCookie(res, this.config, token);
    return { ok: true };
  }
}

/** Authorization code flow with PKCE. Local memberships and grants stay authoritative, so the provider proves only who someone is. */
@Controller('v1/auth/oidc')
export class OidcController {
  constructor(
    @Inject(CONFIG) private readonly config: ApiConfig,
    @Inject(OIDC_SERVICE) private readonly oidc: OidcService,
  ) {}

  private get appBase(): string {
    return (this.config.oidc as NonNullable<ApiConfig['oidc']>).appBaseUrl;
  }

  private refuse(res: Response, reason: string) {
    res.clearCookie(TRANSACTION_COOKIE, baseCookie(this.config));
    res.redirect(302, `${this.appBase}/sign-in?error=${reason}`);
  }

  @Public()
  @Rate('sign-in')
  @Get('start')
  async start(@Query('returnTo') returnTo: unknown, @Req() req: Request, @Res() res: Response) {
    try {
      const { url, sealed } = await this.oidc.begin(returnTo, this.config.clock.now().getTime(), safeLoginHint(req.cookies?.[LOGIN_HINT_COOKIE]));
      res.cookie(TRANSACTION_COOKIE, sealed, { ...baseCookie(this.config), maxAge: 10 * 60_000 });
      res.redirect(302, url);
    } catch (err) {
      console.error(`Sign-in could not start: ${safeErrorMessage(err)}`);
      this.refuse(res, 'unavailable');
    }
  }

  @Public()
  @Rate('sign-in')
  @Get('callback')
  async callback(@Req() req: Request, @Res() res: Response) {
    const transaction = openTransaction(req.cookies?.[TRANSACTION_COOKIE], this.config.sessionSecret, this.config.clock.now().getTime());
    if (!transaction) return this.refuse(res, 'expired');
    let login;
    try {
      login = await this.oidc.finish(req.originalUrl.split('?')[1] ?? '', transaction);
    } catch (err) {
      console.error(`Sign-in failed: ${safeErrorMessage(err)}`);
      return this.refuse(res, 'failed');
    }
    const identity = await findIdentity(this.config.db, login.subject);
    if (!identity) {
      // The provider's opaque subject is what scripts/link-identity.ts needs. Nothing else about the person is logged.
      console.warn(`Sign-in refused, not linked to any hotel: ${login.subject}`);
      return this.refuse(res, 'not_linked');
    }
    const [membership] = await listMemberships(this.config.db, identity.userId);
    if (!membership) return this.refuse(res, 'no_access');
    const grants = await loadGrants(this.config.db, membership.tenantId, membership.membershipId);
    if (!grants.length) return this.refuse(res, 'no_access');
    const mfaRoles = (this.config.oidc as NonNullable<ApiConfig['oidc']>).mfaRoles;
    if (grants.some((g) => mfaRoles.includes(g.role as Role)) && !login.mfa) {
      const ctx = makeCtx(this.config, membership.tenantId, `user:${identity.userId}`);
      console.warn(`Sign-in refused without MFA: ${ctx.actor}`);
      return this.refuse(res, 'mfa_required');
    }
    const { token } = await createAuthSession(this.config, { tenantId: membership.tenantId, userId: identity.userId, membershipId: membership.membershipId, provider: 'oidc', mfa: login.mfa, secret: this.config.sessionSecret });
    res.clearCookie(TRANSACTION_COOKIE, baseCookie(this.config));
    setSessionCookie(res, this.config, token);
    res.cookie(LOGIN_HINT_COOKIE, login.providerSubject, { ...baseCookie(this.config), maxAge: LOGIN_HINT_MS });
    res.redirect(302, `${this.appBase}${transaction.returnTo}`);
  }
}
