import { createHash, timingSafeEqual } from 'node:crypto';
import { Controller, HttpCode, Inject, NotFoundException, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import * as s from '@stayops/services';
import { CONFIG, IdPipe, Public, Rate, type ApiConfig, type AuthedRequest } from './access';

/** Compares through a hash, so neither the length nor the content of the secret leaks through timing. */
function sameSecret(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** The Basic Auth user StayOps gives Aiosell for booking posts. The password is AIOSELL_WEBHOOK_SECRET. */
export const AIOSELL_WEBHOOK_USER = 'aiosell';

/** The `user:password` an `Authorization: Basic ...` header carries, or null for anything else. */
function basicLogin(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const m = /^Basic\s+([A-Za-z0-9+/]+={0,2})\s*$/i.exec(header);
  return m ? Buffer.from(m[1]!, 'base64').toString('utf8') : null;
}

/**
 * Bookings from Aiosell, the channel manager. Aiosell posts each booking its channels take to the address the hotel
 * gives it: https://app.stayops.co.in/api/channels/aiosell/<connection id>/reservations, which the staff app forwards
 * to this protected API. Aiosell signs the post with HTTP Basic Auth (apidocs.aiosell.com), so the call must carry
 * the user "aiosell" and the password AIOSELL_WEBHOOK_SECRET. Registered only when that secret is set.
 * See docs/decisions/0008-aiosell.md.
 */
@Public()
@Rate('webhook')
@Controller('v1/channels/aiosell')
export class AiosellController {
  constructor(@Inject(CONFIG) private readonly config: ApiConfig) {}

  @Post(':connectionId/reservations')
  @HttpCode(200)
  async reservation(@Req() req: AuthedRequest, @Param('connectionId', IdPipe) connectionId: string) {
    const secret = this.config.aiosell?.webhookSecret;
    if (!secret) throw new NotFoundException();
    const login = basicLogin(req.headers.authorization);
    if (login === null || !sameSecret(login, `${AIOSELL_WEBHOOK_USER}:${secret}`)) throw new UnauthorizedException('Not from Aiosell');
    const connection = await s.resolveConnection(this.config.db, connectionId);
    if (!connection) throw new NotFoundException('Unknown connection');
    const ctx = s.makeCtx(this.config, connection.tenantId, `integration:${connectionId}`);
    const { message } = await s.receiveAiosellBooking(ctx, { connectionId, rawBody: req.rawBody?.toString('utf8') ?? '' });
    return { success: true, message };
  }
}
