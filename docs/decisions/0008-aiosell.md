# 0008: Aiosell as the channel manager for a single hotel

Date: 13 November 2026, updated 14 November 2026. Status: accepted by the owner (Aiosell chosen). The connector is merged
and its rate, availability and code handling has been checked against Aiosell's sandbox hotel. The booking webhook works
on a Preview copy reachable from outside; Aiosell's own test of it is pending. A trial account exists; StayOps is not yet
registered as an Aiosell partner.

## Context

Hotel City Crown, the first real hotel, needs MakeMyTrip, Goibibo, Booking.com, Agoda and Airbnb. Channex (ADR 0007)
is built and works on its staging server, but its pricing page lists a US$130 monthly platform fee plus US$7 per hotel,
about US$137 a month for one hotel, and the page itself advises a single hotel to buy a channel manager directly.
Aiosell is an Indian channel manager whose pricing page lists Basic CM at ₹1,200 a month for 11 to 30 rooms
(another table on the same page says US$15 or US$20), a ₹3,500 one-time setup fee and a 15-day trial. It publishes a
PMS API (support.aiosell.com, "API Documentation", and since then a fuller site, apidocs.aiosell.com) and a guide for
enabling it on MakeMyTrip and Goibibo. Prices were read on 13 November 2026 and must be confirmed in writing.

## Decision

- `packages/adapters/src/aiosell.ts` implements `ChannelAdapter`. The queue, supersede, retry and duplicate-booking
  logic in `distribution.ts` is unchanged; the connector only translates, as Channex's does.
- **Out**: availability to `POST /update/<partner id>`, rates to `POST /update-rates/<partner id>`, under
  `https://live.aiosell.com/api/v2/cm`, each signed with HTTP Basic Auth. One update per date (start and end on the same
  date); `endDate` is documented as inclusive, so ranges would also work, but per-date updates keep each value
  explicit. A stopped date is sent as availability 0. Rates go in rupees (`amountMinor / 100`). At most 31 dates per
  call, so a year is twelve calls per kind, inside Aiosell's limit of 40 calls a minute per hotel. A call is accepted
  only when Aiosell answers 2xx with `"success": true` and no `warnings`: Aiosell answers "success" with a warning such
  as `INVALID_ROOM_CODE : DXAC`, and stores nothing, for a code it does not know. Anything else is `failed` and retried
  on the existing backoff, which is safe because updates set values. A wrong login is answered 400 "Authentication
  Required!", which is reported as refused credentials.
- **In**: Aiosell posts each booking to an address the PMS gives it. StayOps gives
  `https://app.stayops.co.in/api/channels/aiosell/<connection id>/reservations`, which the staff app forwards to the
  protected API (`apps/api/src/aiosell.controller.ts`). Aiosell signs the post with HTTP Basic Auth, so the call must
  carry the user `aiosell` and the password `AIOSELL_WEBHOOK_SECRET`; the route is registered only when that secret is
  set. The connection ID resolves the tenant through the existing `app_resolve_connection` lookup; a body whose
  `hotelCode` is not the connection's is refused as not found.
- **Card data**: a booking post may carry a `creditCard` block, encrypted by Aiosell, when the OTA shares the guest's
  card. StayOps takes no payment from it and never stores it, including in what it keeps for a person to check.
- Aiosell sends no revision ID, so a delivery's revision is the SHA-256 of its exact body. A repeated delivery is
  stored once; any change is a new revision, numbered after the last one stored for that room, as for Channex.
  The booking key is `<channel>:<bookingId>`; rooms are keyed by position. A booking is applied as soon as it is
  stored, so the room stops selling elsewhere without waiting for the next scheduled pass; if applying fails it stays
  received and the next pass applies it.
- **Prices**: nightly `sellRate` values become the night prices. When the booking carries tax, prices that add up to
  `amountAfterTax` are treated as tax-inclusive and the hotel's tax rule splits them; prices that add up to
  `amountBeforeTax` are net. Anything else goes to a person as an exception, with the guest's address and contact
  details left out of what is kept.
- **Setup**: `connectAiosell` (`scripts/aiosell-connect.ts`) reads the hotel's room and rate plan codes from Aiosell's
  property details call, records the connection with Aiosell's hotel code, maps each room type and public rate plan to
  those exact codes, and queues 365 days. Aiosell's codes are case-sensitive and Aiosell makes one rate plan per
  occupancy and meal plan (`dxac-s-ep`, `dxac-d-ep`), so StayOps never builds a code (`aiosell-codes.ts`): a room type
  matches the Aiosell room with the same code or name apart from case, and a StayOps plan goes to each Aiosell plan for
  its meal plan up to the room type's base occupancy, all at the same nightly rate. A hotel's only public plan is taken
  as room only (`ep`); with several, `--meal-plans BAR=ep,BB=cp` says which is which. Plans for more guests than the base
  occupancy are not sent, since they would need the extra-guest charge, and the script lists them. If any room type or
  plan has no match, nothing is recorded. Aiosell has only a live server, so the script always requires `--live-approved`.
- **Settings**: `AIOSELL_PARTNER_ID` turns the connector on and needs `AIOSELL_USERNAME` and `AIOSELL_PASSWORD`, the Basic
  Auth login Aiosell issues with it; `AIOSELL_BASE_URL` may only be the documented live address;
  `AIOSELL_WEBHOOK_SECRET` (at least 32 characters) turns on the booking address. All are secrets or settings for the
  secret manager, never a tracked file.

## Questions for Aiosell

Answered by apidocs.aiosell.com and the sandbox (14 November 2026):

1. Authentication: HTTP Basic Auth on every call, both ways. The partner ID and login are issued at onboarding; the
   sandbox uses partner `sample-pms` and a shared test login.
2. The booking post carries `Authorization: Basic <base64(user:pass)>`, which the PMS checks.
3. `endDate` is inclusive. The limit is 40 calls a minute per hotel, across all endpoints. No limit on dates per call is
   documented.
6. A sandbox hotel exists: `sandbox-pms`, with rooms `executive` and `suite`.
8. Codes are case-sensitive: `EXECUTIVE` is ignored where `executive` is applied. A rate sent to a single-occupancy plan
   does not set the double-occupancy plan, so each is sent.

Still open, before going live:

4. Whether nightly `sellRate` is before or after tax, how retries and ordering of booking posts work, and what status
   and body they expect on refusal.
5. How a modification identifies the original booking, and whether rooms carry a stable ID.
7. Whether the API fee (₹800 a month or US$10 on their page) applies to a single hotel with its own PMS.
9. The rate and inventory address Aiosell gives at onboarding. Its email says it will differ from the sandbox one, with
   the same payloads; `AIOSELL_BASE_URL` accepts only `https://live.aiosell.com/api/v2/cm` until that address is known.

## Sandbox test (14 November 2026)

Run with StayOps' own adapter against `sandbox-pms`, with the shared sandbox login kept outside the repository.

- Property details listed `executive` (25 rooms) and `suite` (5), each with `-s-ep`, `-d-ep`, `-s-cp` and `-d-cp` plans.
- Availability for 20 December 2026: `executive` 5 to 7 and `suite` 1 to 2, confirmed by Fetch Inventory.
- Rates for the same date: `executive-s-ep` 1300 to 1749, `executive-d-ep` 1300 to 1999 and `suite-d-ep` 500 to 2999,
  confirmed by Fetch Rates; the plans not sent kept their values.
- A minimum-stay restriction for `executive`, sent to `agoda`, was accepted. Fetch does not return restrictions, so it
  is checked only in the sandbox screen.
- `EXECUTIVE`, `no-such-room` and `executive-BAR` were each answered `"success": true` with an `INVALID_..._CODE`
  warning and stored nothing. The adapter now reports these as failed.
- A wrong login was answered 400 "Authentication Required!".
- A booking posted to StayOps: see the next section.

## Booking test on a Preview copy (14 November 2026)

- **Where.** The Vercel Preview copies of `stayops-manager` and `stayops-api`, which read the Neon `preview` branch (demo
  hotels only). City Crown is on the `production` branch, so a sandbox booking cannot hold one of its rooms.
- **Test hotel.** "Aiosell Sandbox Test", with three `EXECUTIVE` and two `SUITE` rooms and the plan `BAR`, connected to
  `sandbox-pms` (partner `sample-pms`) by `connectAiosell`, which mapped `executive-s-ep`, `executive-d-ep`,
  `suite-s-ep` and `suite-d-ep`. It was created through the services, because the provisioning tool refuses synthetic
  data by design.
- **Deployment.** The API Preview was deployed from `main` with `vercel deploy` from a `git archive` export, so no local
  `.env` file was uploaded, and the alias the Preview staff app forwards to (`API_URL`) points to it.
  `AIOSELL_WEBHOOK_SECRET` is set for Preview only, as a Sensitive value.
- **Reaching it.** Preview copies sit behind Vercel Authentication. Aiosell reaches the booking address with a separate
  Protection Bypass for Automation secret on `stayops-manager`, passed as the `x-vercel-protection-bypass` query
  parameter. The API still requires its own bypass, which the staff app adds, and the Basic Auth login.
- **Results, through the public address.** No login: 401. Aiosell's sample booking: 200 "Reservation Updated
  Successfully", stored once when sent twice, a confirmed OTA reservation holding its room-nights, with neither the card
  block nor the guest's address stored. Its cancellation: 200 "Reservation Cancelled Successfully", room-nights released.
- **Afterwards.** Delete the bypass secret made for Aiosell and the local file that holds the address and login. A
  booking on a plan the test hotel does not sell (breakfast, `-cp`) is accepted and goes to a person as an exception.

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
  room `DXAC` and rate plan `DXAC-BAR`, which Aiosell does not have. `connectAiosell` now reads the codes from Aiosell
  (see Setup above).

Next step: after the booking test, Aiosell registers StayOps as a partner and gives the partner ID, login and live
address. StayOps then connects City Crown with `scripts/aiosell-connect.ts`.

## Consequences

- Passing the tests in `packages/adapters/test/aiosell.test.ts` and `apps/api/test/aiosell-webhook.test.ts` shows the
  connector does what the documentation describes. Rates, availability, codes and login were also checked against
  Aiosell's sandbox; the booking post was not.
- The booking test must not reach City Crown's data: a sandbox booking would be a real reservation and hold a real room.
  It runs on the Preview copy described above.
- Booking posts reach a cold API in about 9 seconds (`docs/production/BACKGROUND_JOBS.md`); if Aiosell's timeout is
  shorter, it must retry, and the hash keeps a retried booking from being stored twice.
- Channex stays in the codebase for when StayOps serves enough hotels for its platform fee to make sense.
