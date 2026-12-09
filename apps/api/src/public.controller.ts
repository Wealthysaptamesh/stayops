import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Inject, NotFoundException, Param, Post, Query, Req, Res, UnauthorizedException } from '@nestjs/common';
import { SimulatedPaymentGateway, type PaymentEvent, type PaymentGatewayAdapter } from '@stayops/adapters';
import * as c from '@stayops/contracts';
import { schema, withTenant } from '@stayops/db';
import * as s from '@stayops/services';
import { and, asc, eq } from 'drizzle-orm';
import type { Response } from 'express';
import { CONFIG, DEFAULT_HOLD_LIMITS, IdPipe, paymentProviderOf, Public, Rate, RATE_LIMITER, tooManyRequests, type ApiConfig, type AuthedRequest } from './access';
import { RATE_POLICY, type RateLimiter } from './rate-limit';

/** Resolves the site from the verified host, then counts the request against that tenant's budget. */
async function resolveSite(config: ApiConfig, limiter: RateLimiter, req: AuthedRequest, res: Response) {
  const host = req.headers['x-site-host'];
  if (typeof host !== 'string') throw new NotFoundException('This site was not found');
  const resolved = await s.resolveSiteHost(config.db, host);
  if (!resolved) throw new NotFoundException('This site was not found');
  const rateClass = req.rateClass ?? 'public-read';
  if (!(await limiter.hit(`${rateClass}:t:${resolved.tenantId}`, Math.ceil(RATE_POLICY[rateClass].tenant * (config.rateLimitScale ?? 1))))) throw tooManyRequests(res);
  return { ...resolved, ctx: s.makeCtx(config, resolved.tenantId, 'guest:website') };
}

/** Tenant context comes only from a verified, published host. Anything the browser claims about a tenant is ignored. */
@Public()
@Controller('v1/public')
export class PublicController {
  private readonly gateway: PaymentGatewayAdapter | null;

  constructor(
    @Inject(CONFIG) private readonly config: ApiConfig,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {
    // Only the simulator exists. Without it there is nothing to take a payment with, and booking says so.
    this.gateway = paymentProviderOf(config) === 'simulator' ? new SimulatedPaymentGateway(config.simulatorPaymentSecret) : null;
  }

  private site(req: AuthedRequest, res: Response) {
    return resolveSite(this.config, this.limiter, req, res);
  }

  @Get('site')
  async getSite(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const { ctx, siteId, propertyId } = await this.site(req, res);
    const { content } = await s.getPublishedSiteContent(ctx, siteId);
    return withTenant(ctx.db, ctx.tenantId, async (tx) => {
      const [property] = await tx.select({ name: schema.properties.name, checkInTime: schema.properties.checkInTime, checkOutTime: schema.properties.checkOutTime, currency: schema.properties.currency, timezone: schema.properties.timezone, address: schema.properties.address }).from(schema.properties).where(eq(schema.properties.id, propertyId));
      const rooms = await tx.select({ name: schema.roomTypes.name, description: schema.roomTypes.description, maxOccupancy: schema.roomTypes.maxOccupancy }).from(schema.roomTypes).where(eq(schema.roomTypes.propertyId, propertyId)).orderBy(asc(schema.roomTypes.sortOrder));
      const [state] = await tx.select({ businessDate: schema.propertyCloseState.businessDate }).from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, propertyId));
      // live: a real gateway; simulated: the development simulator; unavailable: no gateway, so guests pay at the hotel.
      const onlinePayment = !this.gateway ? 'unavailable' : this.gateway.simulated ? 'simulated' : 'live';
      return { hotel: property, content, rooms, businessDate: state?.businessDate, paymentsSimulated: this.gateway?.simulated ?? false, onlinePayment };
    });
  }

  @Get('search')
  async search(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Query() query: unknown) {
    const { ctx, propertyId } = await this.site(req, res);
    return s.searchOffers(ctx, { propertyId, ...c.publicSearchSchema.parse(query) });
  }

  @Rate('public-quote')
  @Post('quotes')
  async quote(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    const { ctx, propertyId } = await this.site(req, res);
    return s.createPublicQuote(ctx, { propertyId, ...c.publicQuoteSchema.parse(body) });
  }

  @Get('quotes/:id')
  async getQuote(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Param('id', IdPipe) id: string) {
    const { ctx, propertyId } = await this.site(req, res);
    return withTenant(ctx.db, ctx.tenantId, async (tx) => {
      const [quote] = await tx.select().from(schema.quotes).where(and(eq(schema.quotes.id, id), eq(schema.quotes.propertyId, propertyId)));
      if (!quote) throw new NotFoundException('This price is no longer available');
      const [product] = await tx.select({ name: schema.sellableProducts.name }).from(schema.sellableProducts).where(eq(schema.sellableProducts.id, quote.productId));
      const nights = quote.breakdown as s.PricedNight[];
      return {
        id: quote.id,
        name: product?.name,
        checkIn: quote.checkIn,
        checkOut: quote.checkOut,
        adults: quote.adults,
        children: quote.children,
        totalMinor: quote.totalMinor,
        netMinor: nights.reduce((sum, n) => sum + n.netMinor, 0),
        taxMinor: nights.reduce((sum, n) => sum + n.taxMinor, 0),
        currency: quote.currency,
        expiresAt: quote.expiresAt,
        expired: quote.expiresAt <= ctx.clock.now(),
        nights: nights.map((n) => ({ date: n.stayDate, netMinor: n.netMinor, taxMinor: n.taxMinor, grossMinor: n.grossMinor })),
      };
    });
  }

  @Rate('public-book')
  @Post('bookings')
  async book(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    const { ctx, siteId } = await this.site(req, res);
    const input = c.publicBookingSchema.parse(body);
    if (!this.gateway) throw new s.DomainError('payments_unavailable', 'Online payment is not available yet. Please call the hotel to book.', 503);
    const limits = this.config.holdLimits ?? DEFAULT_HOLD_LIMITS;
    return s.startDirectBooking(ctx, { siteId, ...input, gateway: this.gateway, visitor: { clientKey: req.clientKey, maxActiveHolds: limits.perClient, maxShareOfRooms: limits.shareOfRooms } });
  }

  /** Reads server state. Reaching a confirmation URL cannot change it. */
  @Get('bookings/:id')
  async status(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Param('id', IdPipe) id: string) {
    const { ctx, propertyId } = await this.site(req, res);
    return s.getBookingStatus(ctx, id, propertyId);
  }

  @Rate('public-event')
  @Post('events')
  async event(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    const { ctx, siteId } = await this.site(req, res);
    return s.recordWebEvent(ctx, { siteId, ...c.publicEventSchema.parse(body) });
  }
}

/** Registered only when the payment simulator is allowed, which is never in production. Not registered means not found. */
@Public()
@Controller('v1/public')
export class SimulatorController {
  constructor(
    @Inject(CONFIG) private readonly config: ApiConfig,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  /** Stands in for a hosted gateway page. Goes through the same event handling as a signed webhook. */
  @Rate('public-pay')
  @Post('simulator/pay')
  async simulatePayment(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    const { ctx, propertyId } = await resolveSite(this.config, this.limiter, req, res);
    const input = c.simulatorPaySchema.parse(body);
    const intent = await withTenant(ctx.db, ctx.tenantId, async (tx) => (await tx.select().from(schema.paymentIntents).where(and(eq(schema.paymentIntents.id, input.paymentIntentId), eq(schema.paymentIntents.propertyId, propertyId))))[0]);
    if (!intent) throw new NotFoundException('Booking not found');
    return s.handlePaymentEvent(ctx, {
      type: input.outcome === 'captured' ? 'payment.captured' : 'payment.failed',
      providerPaymentId: `pay_sim_${randomUUID()}`,
      providerOrderId: intent.providerOrderId,
      merchantRef: intent.merchantRef,
      amountMinor: intent.amountMinor,
      currency: intent.currency,
    });
  }
}

/**
 * Provider-authenticated intake. The signature is checked against the raw bytes before anything is parsed.
 * Only simulators exist, so this is registered only where they are allowed. A real provider brings its own secret per connection.
 */
@Public()
@Rate('webhook')
@Controller('v1/webhooks')
export class SimulatorWebhooksController {
  private readonly gateway: SimulatedPaymentGateway;

  constructor(@Inject(CONFIG) private readonly config: ApiConfig) {
    this.gateway = new SimulatedPaymentGateway(config.simulatorPaymentSecret);
  }

  /** A scope binds the signature to one destination, so a signed event cannot be replayed at another connection. */
  private verified(req: AuthedRequest, scope?: string): string {
    const raw = req.rawBody?.toString('utf8') ?? '';
    const signature = req.headers['x-signature'];
    if (typeof signature !== 'string' || !this.gateway.verify(scope ? `${scope}.${raw}` : raw, signature)) throw new UnauthorizedException('Invalid signature');
    return raw;
  }

  @Post('payments/:provider')
  async payment(@Req() req: AuthedRequest, @Param('provider') provider: string) {
    if (provider !== this.gateway.provider) throw new NotFoundException('Unknown provider');
    const event = JSON.parse(this.verified(req)) as PaymentEvent;
    const order = await s.resolvePaymentOrder(this.config.db, provider, event.providerOrderId);
    if (!order) throw new NotFoundException('Unknown order');
    return s.handlePaymentEvent(s.makeCtx(this.config, order.tenantId, `integration:${provider}`), event);
  }

  @Post('channels/:connectionId')
  async channel(@Req() req: AuthedRequest, @Param('connectionId', IdPipe) connectionId: string) {
    const body = c.channelEventSchema.parse(JSON.parse(this.verified(req, connectionId)));
    const connection = await s.resolveConnection(this.config.db, connectionId);
    if (!connection) throw new NotFoundException('Unknown connection');
    // Durable receipt, then acknowledge. The worker applies it, so a slow allocation never holds the provider's request.
    return s.receiveChannelEvent(s.makeCtx(this.config, connection.tenantId, `integration:${connectionId}`), { connectionId, ...body });
  }
}
