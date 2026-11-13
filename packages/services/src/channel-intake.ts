/**
 * Bookings from a provider that is polled for them, such as Channex. Each revision is stored, per room, before it is
 * acknowledged, so a crash between the two only makes the provider offer it again, and the event key stops it being
 * stored twice. Applying the stored events is left to processReceivedChannelEvents, as for every other source.
 *
 * A provider's revision IDs carry no order, but its feed is read oldest first. So each room's revision is numbered
 * after the last one stored for that room, and the existing rule (a newer revision always wins) holds.
 */
import { aiosellRevision, type ChannelAdapter, type InboundRevision, type InboundRoom } from '@stayops/adapters';
import { safeErrorMessage, schema, withTenant, type Tx } from '@stayops/db';
import { and, desc, eq, inArray, like, sql } from 'drizzle-orm';
import { processReceivedChannelEvents } from './access';
import type { Ctx } from './context';
import { openException, receiveChannelEventTx, type ChannelStay } from './distribution';
import { notFound } from './errors';

/** Connections whose bookings are still read. A paused connection stops publishing, never receiving. */
const RECEIVING = ['live', 'degraded', 'paused', 'validating'] as const;

export interface PullResult {
  received: number;
  acknowledged: number;
  errors: string[];
}

type Connection = typeof schema.channelConnections.$inferSelect;

const roomRef = (bookingId: string, key: string) => `${bookingId}:${key}`;

function stayOf(revision: InboundRevision, room: InboundRoom): ChannelStay {
  const nights = Object.values(room.nightsMinor);
  return {
    externalRoomId: room.externalRoomId,
    externalRateId: room.externalRateId,
    checkIn: room.checkIn,
    checkOut: room.checkOut,
    adults: room.adults,
    children: room.children,
    guestName: room.guestName,
    nightlyMinor: nights[0] ?? 0,
    nightsMinor: room.nightsMinor,
    ...(room.pricesIncludeTax ? { pricesIncludeTax: true } : {}),
    currency: revision.currency,
    ...(revision.guest.email ? { guestEmail: revision.guest.email } : {}),
    ...(revision.guest.phone ? { guestPhone: revision.guest.phone } : {}),
    ...(revision.otaName ? { otaName: revision.otaName } : {}),
    ...(revision.otaReservationCode ? { otaReservationCode: revision.otaReservationCode } : {}),
  };
}

/** Stores one room's event, numbered after the last revision stored for that room. Returns true if it was new. */
async function storeRoom(tx: Tx, ctx: Ctx, connection: Connection, revision: InboundRevision, ref: string, kind: 'new' | 'modified' | 'cancelled', stay: ChannelStay): Promise<boolean> {
  // The same lock processChannelEvent takes for this booking, so numbering and applying never interleave.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${connection.id}:${ref}`}))`);
  const eventKey = `${revision.revisionId}:${ref}`;
  const [seen] = await tx.select({ id: schema.inboundEvents.id }).from(schema.inboundEvents).where(and(eq(schema.inboundEvents.connectionId, connection.id), eq(schema.inboundEvents.eventKey, eventKey)));
  if (seen) return false;
  const [last] = await tx
    .select({ revision: schema.inboundEvents.sourceRevision })
    .from(schema.inboundEvents)
    .where(and(eq(schema.inboundEvents.connectionId, connection.id), eq(schema.inboundEvents.externalReservationId, ref)))
    .orderBy(desc(schema.inboundEvents.sourceRevision))
    .limit(1);
  const result = await receiveChannelEventTx(tx, ctx, { connectionId: connection.id, eventKey, externalReservationId: ref, sourceRevision: (last?.revision ?? 0) + 1, kind, stay });
  return result.status === 'received';
}

/** The last stay stored for each room of a booking, so a room a new revision leaves out can be cancelled. */
async function knownRooms(tx: Tx, connectionId: string, bookingId: string): Promise<Map<string, ChannelStay>> {
  const rows = await tx
    .select({ ref: schema.inboundEvents.externalReservationId, payload: schema.inboundEvents.payload })
    .from(schema.inboundEvents)
    .where(and(eq(schema.inboundEvents.connectionId, connectionId), like(schema.inboundEvents.externalReservationId, `${bookingId.replace(/[\\%_]/g, '\\$&')}:%`)))
    .orderBy(schema.inboundEvents.sourceRevision);
  const known = new Map<string, ChannelStay>();
  for (const row of rows) known.set(row.ref, row.payload as ChannelStay);
  return known;
}

async function storeRevision(ctx: Ctx, connection: Connection, revision: InboundRevision): Promise<number> {
  return withTenant(ctx.db, ctx.tenantId, async (tx) => {
    if (revision.problem) {
      await openException(tx, ctx, {
        propertyId: connection.propertyId,
        kind: 'intake_failed',
        detail: { provider: connection.provider, revisionId: revision.revisionId, bookingId: revision.bookingId, otaName: revision.otaName, otaReservationCode: revision.otaReservationCode, error: revision.problem, raw: revision.raw ?? null },
      });
      return 0;
    }
    let stored = 0;
    const kind = revision.status;
    const present = new Set<string>();
    for (const room of revision.rooms) {
      const ref = roomRef(revision.bookingId, room.key);
      present.add(ref);
      if (await storeRoom(tx, ctx, connection, revision, ref, kind, stayOf(revision, room))) stored++;
    }
    // A room the provider no longer lists is no longer booked. A cancelled booking cancels every room it had.
    for (const [ref, stay] of await knownRooms(tx, connection.id, revision.bookingId)) {
      if (present.has(ref)) continue;
      if (await storeRoom(tx, ctx, connection, revision, ref, 'cancelled', stay)) stored++;
    }
    return stored;
  });
}

/** The answers Aiosell's documentation shows a PMS giving. */
const AIOSELL_REPLY = { new: 'Reservation Updated Successfully', modified: 'Reservation Modified Successfully', cancelled: 'Reservation Cancelled Successfully' } as const;

/**
 * A booking Aiosell posted to this hotel's connection. It is stored exactly as a polled revision is, so a repeated
 * delivery is stored once, then applied at once, so the room stops selling on other channels without waiting for the
 * next scheduled pass. If applying fails, the booking stays received and the next pass applies it.
 * A body that names another hotel is refused as if this connection did not exist.
 */
export async function receiveAiosellBooking(ctx: Ctx, input: { connectionId: string; rawBody: string }): Promise<{ stored: number; message: string }> {
  const [connection] = await withTenant(ctx.db, ctx.tenantId, (tx) => tx.select().from(schema.channelConnections).where(eq(schema.channelConnections.id, input.connectionId)));
  if (!connection || connection.provider !== 'aiosell' || !connection.externalRef) throw notFound('Connection');
  let named: unknown = connection.externalRef;
  try {
    named = (JSON.parse(input.rawBody) as { hotelCode?: unknown } | null)?.hotelCode;
  } catch {
    // Not JSON: it cannot name a hotel, and it is kept for a person as an unreadable booking.
  }
  if (named === undefined || named === null || String(named) !== connection.externalRef) throw notFound('Connection');
  const revision = aiosellRevision(input.rawBody);
  const stored = await storeRevision(ctx, connection, revision);
  try {
    await processReceivedChannelEvents(ctx, connection.propertyId);
  } catch (err) {
    console.error(`Aiosell booking stored; applying it waits for the next pass: ${safeErrorMessage(err)}`);
  }
  return { stored, message: AIOSELL_REPLY[revision.status] };
}

/**
 * Reads every waiting booking revision for this hotel's polled connections, stores it, then acknowledges it.
 * A revision that could not be read goes to a person as an exception, and is acknowledged so it cannot block the rest.
 */
export async function pullChannelBookings(ctx: Ctx, propertyId: string, adapterFor: (connection: Connection) => ChannelAdapter): Promise<PullResult> {
  const result: PullResult = { received: 0, acknowledged: 0, errors: [] };
  const connections = await withTenant(ctx.db, ctx.tenantId, (tx) =>
    tx.select().from(schema.channelConnections).where(and(eq(schema.channelConnections.propertyId, propertyId), inArray(schema.channelConnections.state, [...RECEIVING]))),
  );
  for (const connection of connections) {
    const adapter = adapterFor(connection);
    if (!adapter.pullReservations || !adapter.acknowledge) continue;
    let revisions: InboundRevision[];
    try {
      revisions = await adapter.pullReservations();
    } catch (err) {
      result.errors.push(`connection ${connection.id}: ${(err as Error).message}`);
      continue;
    }
    for (const revision of revisions) {
      try {
        result.received += await storeRevision(ctx, connection, revision);
      } catch (err) {
        // Not acknowledged: the provider offers it again, and it is retried on the next pull.
        result.errors.push(`revision ${revision.revisionId}: ${(err as Error).message}`);
        continue;
      }
      try {
        await adapter.acknowledge(revision.revisionId);
        result.acknowledged++;
      } catch (err) {
        result.errors.push(`revision ${revision.revisionId}: ${(err as Error).message}`);
      }
    }
  }
  return result;
}
