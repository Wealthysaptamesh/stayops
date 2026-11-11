export interface ChannelCapabilities {
  rates: boolean;
  availability: boolean;
  stopSell: boolean;
  reservationRevisions: boolean;
  /** Whether the provider can report that a change is applied, not merely accepted. */
  confirmsApplied: boolean;
  sharedResourceProducts: boolean;
}

export interface RatePush {
  externalRoomId: string;
  externalRateId: string;
  date: string;
  amountMinor: number;
}

export interface AvailabilityPush {
  externalRoomId: string;
  date: string;
  available: number;
  stopSell: boolean;
}

/** `warnings` lists values the provider refused while it accepted the rest, so they are not lost. */
export type PublishResult =
  | { state: 'accepted' | 'confirmed'; warnings?: string[] }
  | { state: 'failed'; error: string }
  | { state: 'unknown'; error: string };

/** One room of a provider booking, priced night by night in minor units. */
export interface InboundRoom {
  /** Stable within the booking across revisions. */
  key: string;
  externalRoomId: string;
  externalRateId: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  guestName: string;
  nightsMinor: Record<string, number>;
  /** Channex room prices already contain all reported taxes. */
  pricesIncludeTax?: boolean;
}

/** One revision of a provider booking, as the provider reported it. A newer revision replaces the whole booking. */
export interface InboundRevision {
  revisionId: string;
  bookingId: string;
  status: 'new' | 'modified' | 'cancelled';
  currency: string;
  otaName: string | null;
  otaReservationCode: string | null;
  guest: { name: string; email?: string; phone?: string };
  rooms: InboundRoom[];
  /** Set when the revision could not be read. It then goes to a person, with `raw` as the provider sent it. */
  problem?: string;
  raw?: unknown;
}

/** One provider's operations. Nothing here pretends a provider can do something it reported it cannot. */
export interface ChannelAdapter {
  readonly provider: string;
  readonly simulated: boolean;
  capabilities(): ChannelCapabilities;
  publishRates(items: readonly RatePush[]): Promise<PublishResult>;
  publishAvailability(items: readonly AvailabilityPush[]): Promise<PublishResult>;
  /** Revisions not yet acknowledged, oldest first. Only for a provider that is polled for bookings. */
  pullReservations?(): Promise<InboundRevision[]>;
  /** Confirms a revision is stored, so the provider stops offering it. Call only after it is durably received. */
  acknowledge?(revisionId: string): Promise<void>;
}

/**
 * Test double for exercising partial failure and replay. It is not a connection to any OTA, and passing
 * against it says nothing about certification with a real provider.
 */
export class SimulatedChannelAdapter implements ChannelAdapter {
  readonly provider = 'simulator';
  readonly simulated = true;
  publishCalls = 0;
  private readonly rates = new Map<string, number>();
  private readonly availability = new Map<string, { available: number; stopSell: boolean }>();
  private readonly queue: PublishResult[] = [];
  private readonly confirmsApplied: boolean;

  constructor(options: { confirmsApplied?: boolean } = {}) {
    this.confirmsApplied = options.confirmsApplied ?? true;
  }

  capabilities(): ChannelCapabilities {
    return { rates: true, availability: true, stopSell: true, reservationRevisions: true, confirmsApplied: this.confirmsApplied, sharedResourceProducts: false };
  }

  failNext(error: string): void {
    this.queue.push({ state: 'failed', error });
  }

  unknownNext(error = 'Provider did not respond'): void {
    this.queue.push({ state: 'unknown', error });
  }

  private outcome(): PublishResult {
    this.publishCalls++;
    return this.queue.shift() ?? { state: this.confirmsApplied ? 'confirmed' : 'accepted' };
  }

  async publishRates(items: readonly RatePush[]): Promise<PublishResult> {
    const result = this.outcome();
    if (result.state === 'accepted' || result.state === 'confirmed') {
      for (const i of items) this.rates.set(`${i.externalRoomId}|${i.externalRateId}|${i.date}`, i.amountMinor);
    }
    return result;
  }

  async publishAvailability(items: readonly AvailabilityPush[]): Promise<PublishResult> {
    const result = this.outcome();
    if (result.state === 'accepted' || result.state === 'confirmed') {
      for (const i of items) this.availability.set(`${i.externalRoomId}|${i.date}`, { available: i.available, stopSell: i.stopSell });
    }
    return result;
  }

  lastRate(room: string, rate: string, date: string): number | undefined {
    return this.rates.get(`${room}|${rate}|${date}`);
  }

  lastAvailability(room: string, date: string): { available: number; stopSell: boolean } | undefined {
    return this.availability.get(`${room}|${date}`);
  }
}
