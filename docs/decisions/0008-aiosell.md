# 0008: Aiosell as the channel manager for a single hotel

Date: 13 November 2026. Status: accepted by the owner (Aiosell chosen); connector built and merged, not yet tested against
Aiosell. A trial account exists; StayOps is not yet registered as an Aiosell partner.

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

1. How calls to Aiosell are authenticated, and the partner ID that replaces `sample-pms` in their examples. Aiosell has
   to register StayOps as a partner first (see the findings below).
2. Whether Aiosell can send an `Authorization` header to the booking address. Partly answered: a Reservation Out link
   can carry an auth key ("Key-Type" and "Key value"). Still open: whether "Key-Type" is the header name, so that
   `Authorization: Bearer <secret>` arrives as sent. If it can only call a plain URL, the secret must move into the
   address, which then appears in Vercel's request logs, so that needs its own decision.
3. Whether `endDate` is inclusive, and the limits on dates per call and calls per minute.
4. Whether nightly `sellRate` is before or after tax, how retries and ordering of booking posts work, and what status
   and body they expect on refusal.
5. How a modification identifies the original booking, and whether rooms carry a stable ID.
6. Whether a test hotel exists. Every documented endpoint is on `live.aiosell.com`.
7. Whether the API fee (₹800 a month or US$10 on their page) applies to a single hotel with its own PMS.
8. Whether room and rate plan codes are case-sensitive, and whether a rate sent to a hotel's single-occupancy plan also
   sets its double-occupancy plan (see "Codes" below).

## Findings from the trial account (13 November 2026)

Read from the trial panel and the code of its pages.

- **No self-service API access.** The panel's menus have no API key, partner ID or webhook setting, and Aiosell offers
  no self-service sign-up. Partner links live on a page outside the menus, "Configure"
  (`live.aiosell.com/#!/aioconnect/<hotel id>`), which loads Aiosell Connect from
  `connect.aiosell.com/cm/configure/<hotel id>`.
- **How a link is set up.** Each link names a partner, Aiosell's hotel ID, a hotel code and a base URL, and is set per
  operation. StayOps needs Inventory In and Rate In (StayOps to Aiosell) and Reservation Out (Aiosell to StayOps); there
  are about 25 operations in all, including Reservation Pull, No Show and PMS status events.
- **Authentication on a link** is one of: basic auth (username and password), an auth key ("Key-Type" and
  "Key value"), or OAuth (client ID, client secret, issuer). So Aiosell can send a credential with each booking post.
- **The partner ID is the partner's name in Aiosell's partner list.** A new link can only choose a partner Aiosell has
  registered, and adding a partner is done on Aiosell's side. StayOps is not registered, so no partner ID or key exists
  yet. Neither the panel nor the help centre says how a PMS authenticates when it calls
  `live.aiosell.com/api/v2/cm/update/<partner>`; the help-centre articles show only `sample-pms` and say the PMS
  shares its booking address "with Aiosell team".
- **Aiosell's admin API is not for StayOps.** The panel's pages call `live.aiosell.com/api/v1/rms/...` and
  `/api/v2/cm/config...` with the signed-in user's session. That is Aiosell's own admin interface, not a partner API;
  StayOps must not call it.
- **Rooms.** The trial was created with one room type, "12", holding rooms 121 to 123. It now has City Crown's three
  types, named with StayOps' codes: `DXAC` (Deluxe AC, rooms 101 to 104), `CLNA` (Classic Non-AC, 201 and 202) and
  `CLAC` (Classic AC, 203 to 208), each for one to four guests. Rooms 121 to 123 were deleted. Aiosell does not let a
  room type be renamed, deleted, or set to zero rooms, so "12" is switched off rather than removed.
- **Codes.** Aiosell derives its codes from the room type name and makes one rate plan per occupancy and meal plan:
  room `dxac`, rate plans `dxac-s-ep` (single, room only) and `dxac-d-ep` (double, room only), and the same for `clna`
  and `clac`. StayOps has one rate plan, `BAR`, with no extra-guest charges, so `connectAiosell` as written would send
  room `DXAC` and rate plan `DXAC-BAR`, which Aiosell does not have. Before connecting, `connectAiosell` must map each
  room type to Aiosell's lowercase room code and `BAR` to Aiosell's room-only plans, once Aiosell confirms question 8.

Next step: ask Aiosell to register StayOps as a PMS partner with Inventory In, Rate In and Reservation Out for City
Crown, using an auth key on Reservation Out, and to say how StayOps authenticates its own calls.

## Consequences

- Passing the tests in `packages/adapters/test/aiosell.test.ts` and `apps/api/test/aiosell-webhook.test.ts` shows the
  connector does what the documentation describes. It is not a check against Aiosell itself; that needs their
  credentials and, ideally, a test hotel.
- Booking posts reach a cold API in about 9 seconds (`docs/production/BACKGROUND_JOBS.md`); if Aiosell's timeout is
  shorter, it must retry, and the hash keeps a retried booking from being stored twice.
- Channex stays in the codebase for when StayOps serves enough hotels for its platform fee to make sense.
