# 0007: Real channel partners through Channex

Date: 10 November 2026. Status: accepted by the owner (Channex chosen; worker host decided later).

## Context

Booking.com, Expedia, Agoda, Airbnb and MakeMyTrip give live API access only to certified connectivity partners, and a
new system waits a long time for that. Channex is a channel manager built for property-management systems. It has an
open REST API, a free staging server, and it already reaches those OTAs. StayOps connects to Channex once and Channex
carries rates, availability and bookings to and from each channel. Each hotel's OTA logins stay in Channex, never in
StayOps; StayOps holds one platform API key.

## Decision

- `packages/adapters/src/channex.ts` implements `ChannelAdapter` for Channex. The tested queue, supersede, retry and
  duplicate-booking logic in `distribution.ts` is unchanged; the connector only translates.
- **Out**: rates go to `POST /restrictions` as integer minor units (Channex accepts them), availability to
  `POST /availability`, one value per date. Channex does not document whether `date_to` is inclusive, so ranges are
  not used. A stopped date is sent as availability 0. Channex applies updates asynchronously and returns task IDs,
  so an update is `accepted`, never `confirmed`. Values Channex refuses inside an accepted call are kept on the
  publication as its last error. 429, 5xx, timeouts and validation errors are `failed` and retried on the existing
  backoff: Channex updates set values, so a retry is safe. A limiter keeps to Channex's 10 calls a minute per
  property for each kind.
- **In**: bookings are polled from the booking revision feed, oldest first, every 30 seconds per hotel, by the worker.
  Webhooks are optional in Channex certification, and the API is behind Vercel Authentication, so no public endpoint
  is opened yet. Each room of a revision is stored as an inbound event before the revision is acknowledged, so a
  crash between the two only makes Channex offer it again; the event key stores it once. Channex revision IDs carry no
  order, so each room's revision is numbered after the last one stored for it, under the same advisory lock that
  applying takes. A room a later revision leaves out is cancelled. Guest contact details are stored before the
  acknowledgement, because Channex masks them after it (from 16 November 2026).
- **Prices**: each night keeps the price the channel sold it for (`nightsMinor`). A night with no price, or a booking
  in another currency than the hotel's, goes to a person as an exception. A revision that cannot be read at all also
  goes to a person, with its raw data minus card details, and is acknowledged so it cannot block the feed.
- **Setup**: `connectChannex` creates the Channex property, room types and public rate plans through the API so they
  map from the start, records the connection with the Channex property ID (`channel_connections.external_ref`,
  migration 0007), and queues a 500-day full sync. Corporate and group plans never go to channels. Rate plans are
  priced per room at base occupancy; extra-person supplements are not sent yet. `scripts/channex-connect.ts` runs it
  and refuses Channex's live server without `--live-approved`.

## Open questions, to settle on Channex staging

- Whether `rooms[].days` amounts include taxes. Channex's examples show inclusive taxes inside the amount. StayOps
  applies the hotel's own tax rule to each night, so a hotel with exclusive GST rules may need the amounts adjusted.
- Whether `date_to` is inclusive. Until then, one value per date.
- Multi-room bookings without `booking_room_id`: rooms are then keyed by position, which a reorder would confuse.

## Not done

- A host for the worker. Nothing goes to or comes from Channex in Production until it runs somewhere.
- Channex certification (14 test cases on staging, then a review), and the owner's authorization to go live.
- Webhooks as a faster trigger, behind a public, signature-checked entry point.
- A daily full sync, and a screen to connect a hotel; today it is the operator script.
