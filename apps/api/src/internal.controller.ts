import { Controller, HttpCode, Inject, Post, Req, UnauthorizedException } from '@nestjs/common';
import * as s from '@stayops/services';
import { CONFIG, Public, Rate, type ApiConfig, type AuthedRequest } from './access';
import { verifyQStashSignature } from './qstash';

/**
 * Background work without a paid always-on server. Upstash QStash calls this on a schedule, through the staff app
 * (https://app.stayops.co.in/api/internal/cycle, which forwards to the protected API), and the API runs one pass of
 * the same cycle the worker runs. Only a call signed by QStash runs it. Registered only when signing keys are set.
 * See docs/production/BACKGROUND_JOBS.md.
 */
@Public()
@Rate('webhook')
@Controller('v1/internal')
export class InternalController {
  private readonly adapters: s.ChannelAdapters;

  constructor(@Inject(CONFIG) private readonly config: ApiConfig) {
    this.adapters = config.channelAdapters ?? s.channelAdaptersFrom({});
  }

  @Post('cycle')
  @HttpCode(200)
  async cycle(@Req() req: AuthedRequest) {
    const pass = this.config.scheduledPass;
    if (!pass) throw new UnauthorizedException('No scheduler is configured');
    const token = req.headers['upstash-signature'];
    const check = verifyQStashSignature({
      token: typeof token === 'string' ? token : undefined,
      rawBody: req.rawBody?.toString('utf8') ?? '',
      destinationUrl: pass.destinationUrl,
      keys: pass.signingKeys,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    if (!check.ok) throw new UnauthorizedException(check.reason);
    const summary = await s.runCycle({ db: this.config.db, clock: this.config.clock, adapterFor: this.adapters.adapterFor, ...(pass.onlyTenants ? { onlyTenants: pass.onlyTenants } : {}) });
    for (const error of summary.errors) console.error(`Scheduled pass: ${error}`);
    // Counts only. Errors stay in the log, so the scheduler records nothing about any hotel.
    return { tenants: summary.tenants, properties: summary.properties, outbox: summary.outbox, inbound: summary.inbound, published: summary.published, errors: summary.errors.length };
  }
}
