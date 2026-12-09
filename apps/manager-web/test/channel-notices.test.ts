import { describe, expect, it } from 'vitest';
import { channelNotices } from '../src/lib/channel-notices';

describe('channel warnings', () => {
  it('shows nothing for a real connection that is live', () => {
    expect(channelNotices([{ displayName: 'Aiosell', state: 'live', simulated: false }])).toEqual({ noLiveChannel: false, simulators: [] });
  });

  it('names a simulator, and says no live channel when it is the only one', () => {
    expect(channelNotices([{ displayName: 'Simulated OTA', state: 'live', simulated: true }])).toEqual({ noLiveChannel: true, simulators: ['Simulated OTA'] });
  });

  it('says no live channel when the real one is not live', () => {
    expect(channelNotices([{ displayName: 'Aiosell', state: 'degraded', simulated: false }]).noLiveChannel).toBe(true);
  });

  it('says no live channel when there are no connections', () => {
    expect(channelNotices([])).toEqual({ noLiveChannel: true, simulators: [] });
  });
});
