import { randomUUID } from 'node:crypto';
import { Body, Controller, ForbiddenException, Get, Inject, NotFoundException, Param, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import { SimulatedPaymentGateway, type PaymentEvent } from '@stayops/adapters';
import * as c from '@stayops/contracts';
import { schema, withTenant } from '@stayops/db';
import * as s from '@stayops/services';
import { and, asc, eq } from 'drizzle-orm';
import type { Request } from 'express';
import { CONFIG, IdPipe, Public, type ApiConfig, type AuthedRequest } from './access';

/** Tenant context comes only from a verified, published host. Anything the browser claims about a tenant is ignored. */
@Public()
@Controller('v1/public')
export class PublicController {
  private readonly gateway: SimulatedPaymentGateway;

  constructor(@Inject(CONFIG) private readonly config: ApiConfig) {
    this.gateway = new SimulatedPaymentGateway(config.simulatorPaymentSecret);
  }

  private async site(req: Request) {
    const host = req.headers['x-site-host'];
    if (typeof host !== 'string') throw new NotFoundException('This site was not found');
    const resolved = await s.resolveSiteHost(this.config.db, host);
    if (!resolved) throw new NotFoundException('This site was not found');
    return { ...resolved, ctx: s.makeCtx(this.config, resolved.tenantId, 'guest:website') };
  }

  @Get('site')
  async getSite(@Req() req: Request) {
    const { ctx, siteId, propertyId } = await this.site(req);
    const { content } = await s.getPublishedSiteContent(ctx, siteId);
    return withTenant(ctx.db, ctx.tenantId, async (tx) => {
      const [property] = await tx.select({ name: schema.properties.name, checkInTime: schema.properties.checkInTime, checkOutTime: schema.properties.checkOutTime, currency: schema.properties.currency, timezone: schema.properties.timezone, address: schema.properties.address }).from(schema.properties).where(eq(schema.properties.id, propertyId));
      const rooms = await tx.select({ name: schema.roomTypes.name, description: schema.roomTypes.description, maxOccupancy: schema.roomTypes.maxOccupancy }).from(schema.roomTypes).where(eq(schema.roomTypes.propertyId, propertyId)).orderBy(asc(schema.roomTypes.sortOrder));
      const [state] = await tx.select({ businessDate: schema.propertyCloseState.businessDate }).from(schema.propertyCloseState).where(eq(schema.propertyCloseState.propertyId, propertyId));
      return { hotel: property, content, rooms, businessDate: state?.businessDate, paymentsSimulated: true };
    });
  }

  @Get('search')
  async search(@Req() req: Request, @Query() query: unknown) {
    const { ctx, propertyId } = await this.site(req);
    return s.searchOffers(ctx, { propertyId, ...c.publicSearchSchema.parse(query) });
  }

  @Post('quotes')
  async quote(@Req() req: Request, @Body() body: unknown) {
    const { ctx, propertyId } = await this.site(req);
    return s.createQuote(ctx, { propertyId, ...c.publicQuoteSchema.parse(body) });
  }

  @Get('quotes/:id')
  async getQuote(@Req() req: Request, @Param('id', IdPipe) id: string) {
    const { ctx, propertyId } = await this.site(req);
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

  @Post('bookings')
  async book(@Req() req: Request, @Body() body: unknown) {
    const { ctx, siteId } = await this.site(req);
    return s.startDirectBooking(ctx, { siteId, ...c.publicBookingSchema.parse(body), gateway: this.gateway });
  }

  /** Reads server state. Reaching a confirmation URL cannot change it. */
  @Get('bookings/:id')
  async status(@Req() req: Request, @Param('id', IdPipe) id: string) {
    const { ctx, propertyId } = await this.site(req);
    return s.getBookingStatus(ctx, id, propertyId);
  }

  /** Stands in for a hosted gateway page. Goes through the same event handling as a signed webhook. */
  @Post('simulator/pay')
  async simulatePayment(@Req() req: Request, @Body() body: unknown) {
    if (this.config.production) throw new ForbiddenException('The payment simulator is not available here');
    const { ctx, propertyId } = await this.site(req);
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

  @Post('events')
  async event(@Req() req: Request, @Body() body: unknown) {
    const { ctx, siteId } = await this.site(req);
    return s.recordWebEvent(ctx, { siteId, ...c.publicEventSchema.parse(body) });
  }
}

/** Provider-authenticated intake. The signature is checked against the raw bytes before anything is parsed. */
@Public()
@Controller('v1/webhooks')
export class WebhooksController {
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
