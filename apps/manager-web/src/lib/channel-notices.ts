/**
 * Which warnings the Channels page shows. A real connection that is live needs no warning. A simulator is named as one,
 * because passing against it proves nothing about a real OTA.
 */
export interface ChannelForNotice {
  displayName: string;
  state: string;
  simulated: boolean;
}

export interface ChannelNotices {
  /** No real connection is live, so nothing reaches an OTA. */
  noLiveChannel: boolean;
  /** Display names of simulator connections, which reach no OTA. */
  simulators: string[];
}

export function channelNotices(connections: ChannelForNotice[]): ChannelNotices {
  return {
    noLiveChannel: !connections.some((c) => !c.simulated && c.state === 'live'),
    simulators: connections.filter((c) => c.simulated).map((c) => c.displayName),
  };
}
