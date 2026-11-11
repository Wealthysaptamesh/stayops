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
- **Prices**: each night keeps the price the channel sold it for (`nightsMinor`). When every Channex room tax is marked
  `is_inclusive`, that price is treated as gross and the hotel's tax rule splits it into net and tax. A mixture of
  inclusive and exclusive room taxes is handed to a person rather than priced by guesswork. A night with no price, or a booking
  in another currency than the hotel's, goes to a person as an exception. A revision that cannot be read at all also
  goes to a person, with its raw data minus card details, and is acknowledged so it cannot block the feed.
- **Setup**: `connectChannex` creates the Channex property, room types and public rate plans through the API so they
  map from the start, records the connection with the Channex property ID (`channel_connections.external_ref`,
  migration 0007), and queues a 500-day full sync. Corporate and group plans never go to channels. Rate plans are
  priced per room at base occupancy; extra-person supplements are not sent yet. `scripts/channex-connect.ts` runs it
  and refuses Channex's live server without `--live-approved`.

## Staging findings, 11 November 2026

- On the free staging property `03af519b-10a6-49d0-bcd2-0a5f1cbdd0b9`, four room/rate mappings and a 500-day
  publication were created. All four mapped rates and availabilities read back exactly for 12 November 2026.
- Staging `date_to` is inclusive: a one-day availability range for 1 April 2027 changed 1 and 2 April, but not
  3 April. The baseline was restored and verified. Publication still sends one value per date.
- A synthetic booking with `rooms[].days` totalling INR 6,000 and `taxes[].is_inclusive: true` arrived through the
  revision feed. The original code added the hotel's 12% tax again, recording INR 6,720. The revised parser marks
  that price as tax-inclusive; a modification to INR 6,100 then recorded INR 6,100 gross and INR 653.57 tax.
- Channex Booking CRS assigned a new `booking_room_id` on modification and cancellation. StayOps treated the
  modification as a replacement: it cancelled the old room reservation and created a new one. The final cancellation
  cancelled all room reservations. A redundant cancellation of an already cancelled room initially opened an
  exception; cancellation is now idempotent, and that synthetic exception was resolved and its event retried as stale.
  The feed had zero unacknowledged revisions after the check.

## Open questions

- Multi-room bookings without `booking_room_id`: rooms are then keyed by position, which a reorder would confuse.
- Whether stable room matching across Channex Booking CRS replacements is possible. Current behavior cancels the
  previous reservation and creates another when the room ID changes, preserving inventory but changing its StayOps ID.

## Not done

- A host for the worker. Nothing goes to or comes from Channex in Production until it runs somewhere.
- Channex certification (14 test cases on staging, then a review), and the owner's authorization to go live.
- Webhooks as a faster trigger, behind a public, signature-checked entry point.
- A daily full sync, and a screen to connect a hotel; today it is the operator script.
