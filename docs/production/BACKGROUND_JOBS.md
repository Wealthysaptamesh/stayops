# Background jobs without a paid server

StayOps has background work that must run on its own: channel bookings in, rates and availability out, expired
group blocks, the outbox, staff notifications and escalation, and old sign-in sessions. Locally the worker
(`apps/worker`) runs it every 3 seconds. In Production there is no always-on server, so a free scheduler calls the
API and the API runs the same pass (`packages/services/src/cycle.ts`).

## How it works

1. Upstash QStash calls `https://app.stayops.co.in/api/internal/cycle` every 10 minutes (schedule
   `scd_4y5BMSCrB9u8LqEdSgE9kEFQdpdn`, cron `*/10 * * * *`). It was every 2 minutes until 12 November 2026; see
   "Why every 10 minutes".
2. The staff app forwards the call to the protected API, as it does every `/api/…` call.
3. The API checks the call's `Upstash-Signature`: an HS256 JWT signed with the QStash current or next signing key,
   naming that exact address, not expired, and carrying the SHA-256 of the body. Anything else gets 401.
4. The API runs one pass and answers with counts only (`tenants`, `properties`, `outbox`, `inbound`, `published`,
   `errors`). Errors go to the API log.

The route exists only when `QSTASH_CURRENT_SIGNING_KEY` is set (`apps/api/src/internal.controller.ts`).

## Cost

Nothing. The QStash free plan allows 1,000 calls a day; every 10 minutes is 144. A failed call that QStash retries
counts again, so a run of failures could reach the daily limit; QStash then answers 429 until the next day, and the
site itself keeps working. Upstash, Neon, Auth0 and Vercel Hobby are all on free plans.

## Setting it up (owner)

Two steps in your Upstash account, one in Vercel. Do not paste the keys into chat.

1. **Signing keys.** In the Upstash console, open QStash. Copy the *Current Signing Key* and the *Next Signing Key*.
2. **Vercel.** In the `stayops-api` project, Settings, Environment Variables, add for **Production** only, both
   marked Sensitive:
   - `QSTASH_CURRENT_SIGNING_KEY` = the current signing key
   - `QSTASH_NEXT_SIGNING_KEY` = the next signing key

   Then redeploy the API's Production deployment, or ask for it to be redeployed.
3. **Schedule.** In QStash, Schedules, create one:
   - Destination: `https://app.stayops.co.in/api/internal/cycle`
   - Cron: `*/10 * * * *` (every 10 minutes)
   - Method: `POST`, body `{}`

It can take up to a minute for a new schedule to start.

## Checking it runs

- An unsigned call is refused: `curl -X POST https://app.stayops.co.in/api/internal/cycle` answers 401.
- QStash's logs show each call and its status, 200 when the pass ran.
- The API's runtime log shows `POST /v1/internal/cycle` every 10 minutes.

## Why every 10 minutes

Neon's free plan gives 100 compute-hours a month and suspends the database when they run out, until the next
month. The database sleeps after 5 idle minutes. Each call starts the API, and the API queries the database at
start-up, so a call every 2 minutes kept the database awake all day: about 720 hours a month, or about 180
compute-hours at the smallest size (0.25). A call every 10 minutes lets it sleep for about half of each interval. Staff using the app also keep it awake while they work.
Watch usage in the Neon console (project, Usage). If it still climbs past about 3 hours a day, slow the schedule
further or move to the server in `docs/production/FREE_HOSTING_PLAN.md`.

## Limits compared with the worker

- Every 10 minutes instead of every 3 seconds. Expired holds are unaffected: they stop counting at once. A
  housekeeping notification or a channel update can wait up to 10 minutes.
- Two passes overlapping is safe: each step is idempotent and takes its own row locks.
- When a paid always-on host is chosen later, run `apps/worker` there and delete the QStash schedule.
