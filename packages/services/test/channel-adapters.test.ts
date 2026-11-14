// Which connector a channel connection gets. Shared by the worker and the API's scheduled pass, so both behave alike.
import { AiosellChannelAdapter, ChannexChannelAdapter } from '@stayops/adapters';
import { describe, expect, it } from 'vitest';
import { channelAdaptersFrom } from '../src/channel-adapters';
import type { ChannelConnection } from '../src/distribution';

const connection = (over: Partial<ChannelConnection>): ChannelConnection => ({
  id: 'c-1', tenantId: 't', propertyId: 'p', provider: 'simulator', displayName: 'x', state: 'live', simulated: true, lastSuccessAt: null, lastError: null, externalRef: null, version: 1, createdAt: new Date(), ...over,
});

describe('choosing a channel connector', () => {
  it('gives the simulator to a simulated connection', () => {
    expect(channelAdaptersFrom({}).adapterFor(connection({})).provider).toBe('simulator');
  });

  it('gives a Channex connection its own property, when Channex is configured', () => {
    const { adapterFor, description } = channelAdaptersFrom({ CHANNEX_BASE_URL: 'https://staging.channex.io/api/v1', CHANNEX_API_KEY: 'test-key' });
    expect(adapterFor(connection({ provider: 'channex', externalRef: 'chx-1' }))).toBeInstanceOf(ChannexChannelAdapter);
    expect(description).toBe('simulator, Channex at staging.channex.io');
  });

  it('fails visibly for Channex without settings, without a property, and for an unknown provider', () => {
    expect(() => channelAdaptersFrom({}).adapterFor(connection({ provider: 'channex', externalRef: 'chx-1' }))).toThrow(/not configured/);
    expect(() => channelAdaptersFrom({ CHANNEX_BASE_URL: 'https://staging.channex.io/api/v1', CHANNEX_API_KEY: 'k' }).adapterFor(connection({ provider: 'channex' }))).toThrow(/no Channex property/);
    expect(() => channelAdaptersFrom({}).adapterFor(connection({ provider: 'booking.com' }))).toThrow(/No adapter is installed/);
  });

  const aiosell = { AIOSELL_PARTNER_ID: 'stayops', AIOSELL_USERNAME: 'stayops', AIOSELL_PASSWORD: 'test-only' };

  it('gives an Aiosell connection its own hotel code, when Aiosell is configured', () => {
    const { adapterFor, description } = channelAdaptersFrom(aiosell);
    expect(adapterFor(connection({ provider: 'aiosell', externalRef: 'CITYCROWN' }))).toBeInstanceOf(AiosellChannelAdapter);
    expect(description).toBe('simulator, Aiosell at live.aiosell.com');
  });

  it('fails visibly for Aiosell without settings or a hotel code, and refuses missing credentials or another address', () => {
    expect(() => channelAdaptersFrom({}).adapterFor(connection({ provider: 'aiosell', externalRef: 'CITYCROWN' }))).toThrow(/Aiosell is not configured/);
    expect(() => channelAdaptersFrom(aiosell).adapterFor(connection({ provider: 'aiosell' }))).toThrow(/no Aiosell hotel code/);
    // Aiosell signs every call with Basic Auth, so a partner ID without both halves of the login is a mistake.
    expect(() => channelAdaptersFrom({ AIOSELL_PARTNER_ID: 'stayops' })).toThrow(/AIOSELL_USERNAME and AIOSELL_PASSWORD/);
    expect(() => channelAdaptersFrom({ AIOSELL_PARTNER_ID: 'stayops', AIOSELL_USERNAME: 'stayops' })).toThrow(/AIOSELL_USERNAME and AIOSELL_PASSWORD/);
    expect(() => channelAdaptersFrom({ ...aiosell, AIOSELL_BASE_URL: 'https://example.com/api/v2/cm' })).toThrow(/AIOSELL_BASE_URL/);
  });

  it('refuses a Channex address that is not one of its two API servers', () => {
    expect(() => channelAdaptersFrom({ CHANNEX_BASE_URL: 'https://example.com/api/v1', CHANNEX_API_KEY: 'k' })).toThrow(/CHANNEX_BASE_URL/);
  });
});
