/**
 * Which connector each channel connection uses. Shared by the always-on worker and by the API's scheduled pass.
 * A connection for a provider that is not installed fails visibly, rather than silently publishing nowhere.
 *
 * Channex needs CHANNEX_BASE_URL and CHANNEX_API_KEY: https://staging.channex.io/api/v1 for testing, and
 * https://app.channex.io/api/v1 only after Channex certification and the owner's authorization to publish live.
 */
import { ChannexChannelAdapter, ChannexClient, ChannexRateLimiter, SimulatedChannelAdapter, type ChannelAdapter } from '@stayops/adapters';
import type { ChannelConnection } from './distribution';

const CHANNEX_URL = /^https:\/\/(staging|app)\.channex\.io\/api\/v1\/?$/;

export interface ChannelAdapters {
  adapterFor: (connection: ChannelConnection) => ChannelAdapter;
  /** Which providers are installed, for a startup line. Names no credential. */
  description: string;
}

export function channelAdaptersFrom(env: { CHANNEX_BASE_URL?: string; CHANNEX_API_KEY?: string }): ChannelAdapters {
  const simulator = new SimulatedChannelAdapter();
  const url = env.CHANNEX_BASE_URL;
  if (url && !CHANNEX_URL.test(url)) throw new Error('CHANNEX_BASE_URL must be https://staging.channex.io/api/v1 or https://app.channex.io/api/v1');
  const channex = url && env.CHANNEX_API_KEY ? new ChannexClient({ baseUrl: url, apiKey: env.CHANNEX_API_KEY }) : null;
  // One limiter for the process, so Channex's per-property allowance holds across passes.
  const limiter = new ChannexRateLimiter();
  return {
    description: `simulator${channex && url ? `, Channex at ${new URL(url).host}` : ''}`,
    adapterFor(c) {
      if (c.provider === simulator.provider) return simulator;
      if (c.provider === 'channex') {
        if (!channex) throw new Error('Channex is not configured: set CHANNEX_BASE_URL and CHANNEX_API_KEY');
        if (!c.externalRef) throw new Error(`Connection ${c.id} has no Channex property ID`);
        return new ChannexChannelAdapter(channex, c.externalRef, limiter);
      }
      throw new Error(`No adapter is installed for provider "${c.provider}"`);
    },
  };
}
