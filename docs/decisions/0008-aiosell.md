# 0008: Aiosell as the channel manager for a single hotel

Date: 13 November 2026. Status: accepted by the owner (Aiosell chosen); connector built, not yet tested against Aiosell.

## Context

Hotel City Crown, the first real hotel, needs MakeMyTrip, Goibibo, Booking.com, Agoda and Airbnb. Channex (ADR 0007)
is built and works on its staging server, but its pricing page lists a US$130 monthly platform fee plus US$7 per hotel,
about US$137 a month for one hotel, and the page itself advises a single hotel to buy a channel manager directly.
Aiosell is an Indian channel manager whose pricing page lists Basic CM at ₹1,200 a month for 11 to 30 rooms
(another table on the same page says US$15 or US$20), a ₹3,500 one-time setup fee and a 15-day trial. It publishes a
PMS API (support.aiosell.com, "API Documentation") and a guide for enabling it on MakeMyTrip and Goibibo.
Prices were read on 13 November 2026 and must be confirmed in writing.

## Decision

- `packages/adapters/src/aiosell.ts` implements `ChannelAdapter`. The queue, supersede, retry and duplicate-booking
  logic in `distribution.ts` is unchanged; the connector only translates, as Channex's does.
- **Out**: availability to `POST /update/<partner id>`, rates to `POST /update-rates/<partner id>`, under
  `https://live.aiosell.com/api/v2/cm`. One update per date (start and end on the same date), because the
  documentation does not say whether `endDate` is inclusive. A stopped date is sent as availability 0. Rates go in
  rupees (`amountMinor / 100`). At most 31 dates per call. A call is accepted only when Aiosell answers 2xx with
  `"success": true`; anything else is `failed` and retried on the existing backoff, which is safe because updates set
  values.
- **In**: Aiosell posts each booking to an address the PMS gives it. StayOps gives
  `https://app.stayops.co.in/api/channels/aiosell/<connection id>/reservations`, which the staff app forwards to the
  protected API (`apps/api/src/aiosell.controller.ts`). The call must carry `Authorization: Bearer <AIOSELL_WEBHOOK_SECRET>`;
  the route is registered only when that secret is set. The connection ID resolves the tenant through the existing
  `app_resolve_connection` lookup; a body whose `hotelCode` is not the connection's is refused as not found.
- Aiosell sends no revision ID, so a delivery's revision is the SHA-256 of its exact body. A repeated delivery is
  stored once; any change is a new revision, numbered after the last one stored for that room, as for Channex.
  The booking key is `<channel>:<bookingId>`; rooms are keyed by position. A booking is applied as soon as it is
  stored, so the room stops selling elsewhere without waiting for the next scheduled pass; if applying fails it stays
  received and the next pass applies it.
- **Prices**: nightly `sellRate` values become the night prices. When the booking carries tax, prices that add up to
  `amountAfterTax` are treated as tax-inclusive and the hotel's tax rule splits them; prices that add up to
  `amountBeforeTax` are net. Anything else goes to a person as an exception, with the guest's address and contact
  details left out of what is kept.
- **Setup**: `connectAiosell` (`scripts/aiosell-connect.ts`) records the connection with Aiosell's hotel code, maps each
  room type by its code and each public rate plan as `<room code>-<plan code>`, and queues 365 days. Aiosell's PMS API
  has no calls that create rooms or plans, so the script prints the codes for Aiosell's team to map. Aiosell has only
  a live server, so the script always requires `--live-approved`.
- **Settings**: `AIOSELL_PARTNER_ID` turns the connector on; `AIOSELL_BASE_URL` may only be the documented live
  address; `AIOSELL_API_KEY` with `AIOSELL_API_KEY_HEADER` carries whatever credential Aiosell issues;
  `AIOSELL_WEBHOOK_SECRET` (at least 32 characters) turns on the booking address. All are secrets or settings for the
  secret manager, never a tracked file.

## Open questions for Aiosell (to settle before going live)

1. How calls to Aiosell are authenticated, and the partner ID that replaces `sample-pms` in their examples.
2. Whether Aiosell can send an `Authorization` header to the booking address. If it can only call a plain URL, the
   secret must move into the address, which then appears in Vercel's request logs, so that needs its own decision.
3. Whether `endDate` is inclusive, and the limits on dates per call and calls per minute.
4. Whether nightly `sellRate` is before or after tax, how retries and ordering of booking posts work, and what status
   and body they expect on refusal.
5. How a modification identifies the original booking, and whether rooms carry a stable ID.
6. Whether a test hotel exists. Every documented endpoint is on `live.aiosell.com`.
7. Whether the API fee (₹800 a month or US$10 on their page) applies to a single hotel with its own PMS.

## Consequences

- Passing the tests in `packages/adapters/test/aiosell.test.ts` and `apps/api/test/aiosell-webhook.test.ts` shows the
  connector does what the documentation describes. It is not a check against Aiosell itself; that needs their
  credentials and, ideally, a test hotel.
- Booking posts reach a cold API in about 9 seconds (`docs/production/BACKGROUND_JOBS.md`); if Aiosell's timeout is
  shorter, it must retry, and the hash keeps a retried booking from being stored twice.
- Channex stays in the codebase for when StayOps serves enough hotels for its platform fee to make sense.
