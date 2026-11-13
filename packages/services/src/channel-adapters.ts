/**
 * Which connector each channel connection uses. Shared by the always-on worker and by the API's scheduled pass.
 * A connection for a provider that is not installed fails visibly, rather than silently publishing nowhere.
 *
 * Channex needs CHANNEX_BASE_URL and CHANNEX_API_KEY: https://staging.channex.io/api/v1 for testing, and
 * https://app.channex.io/api/v1 only after Channex certification and the owner's authorization to publish live.
 */
import { AiosellChannelAdapter, AiosellClient, ChannexChannelAdapter, ChannexClient, ChannexRateLimiter, SimulatedChannelAdapter, type ChannelAdapter } from '@stayops/adapters';
import type { ChannelConnection } from './distribution';

const CHANNEX_URL = /^https:\/\/(staging|app)\.channex\.io\/api\/v1\/?$/;
/** Aiosell documents one server, its live one. There is no published test server. */
const AIOSELL_URL = /^https:\/\/live\.aiosell\.com\/api\/v2\/cm\/?$/;
const AIOSELL_DEFAULT_URL = 'https://live.aiosell.com/api/v2/cm';

interface AdapterSettings {
  CHANNEX_BASE_URL?: string;
  CHANNEX_API_KEY?: string;
  /** The path segment Aiosell assigns to StayOps as a PMS partner. Aiosell is off without it. */
  AIOSELL_PARTNER_ID?: string;
  AIOSELL_BASE_URL?: string;
  /** Aiosell's documentation names no authentication scheme. When Aiosell issues a key, these say which header carries it. */
  AIOSELL_API_KEY?: string;
  AIOSELL_API_KEY_HEADER?: string;
}

function aiosellClientFrom(env: AdapterSettings): AiosellClient | null {
  const partnerId = env.AIOSELL_PARTNER_ID?.trim();
  if (!partnerId) return null;
  const baseUrl = env.AIOSELL_BASE_URL?.trim() || AIOSELL_DEFAULT_URL;
  if (!AIOSELL_URL.test(baseUrl)) throw new Error(`AIOSELL_BASE_URL must be ${AIOSELL_DEFAULT_URL}`);
  const key = env.AIOSELL_API_KEY?.trim();
  const header = env.AIOSELL_API_KEY_HEADER?.trim();
  if (key && !header) throw new Error('AIOSELL_API_KEY is set without AIOSELL_API_KEY_HEADER, the header Aiosell reads it from');
  return new AiosellClient({ baseUrl, partnerId, ...(key && header ? { headers: { [header]: key } } : {}) });
}

export interface ChannelAdapters {
  adapterFor: (connection: ChannelConnection) => ChannelAdapter;
  /** Which providers are installed, for a startup line. Names no credential. */
  description: string;
}

export function channelAdaptersFrom(env: AdapterSettings): ChannelAdapters {
  const simulator = new SimulatedChannelAdapter();
  const url = env.CHANNEX_BASE_URL;
  if (url && !CHANNEX_URL.test(url)) throw new Error('CHANNEX_BASE_URL must be https://staging.channex.io/api/v1 or https://app.channex.io/api/v1');
  const channex = url && env.CHANNEX_API_KEY ? new ChannexClient({ baseUrl: url, apiKey: env.CHANNEX_API_KEY }) : null;
  const aiosell = aiosellClientFrom(env);
  // One limiter for the process, so Channex's per-property allowance holds across passes.
  const limiter = new ChannexRateLimiter();
  return {
    description: `simulator${channex && url ? `, Channex at ${new URL(url).host}` : ''}${aiosell ? ', Aiosell at live.aiosell.com' : ''}`,
    adapterFor(c) {
      if (c.provider === simulator.provider) return simulator;
      if (c.provider === 'channex') {
        if (!channex) throw new Error('Channex is not configured: set CHANNEX_BASE_URL and CHANNEX_API_KEY');
        if (!c.externalRef) throw new Error(`Connection ${c.id} has no Channex property ID`);
        return new ChannexChannelAdapter(channex, c.externalRef, limiter);
      }
      if (c.provider === 'aiosell') {
        if (!aiosell) throw new Error('Aiosell is not configured: set AIOSELL_PARTNER_ID');
        if (!c.externalRef) throw new Error(`Connection ${c.id} has no Aiosell hotel code`);
        return new AiosellChannelAdapter(aiosell, c.externalRef);
      }
      throw new Error(`No adapter is installed for provider "${c.provider}"`);
    },
  };
}
