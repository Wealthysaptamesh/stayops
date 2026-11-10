# Background jobs without a paid server

StayOps has background work that must run on its own: channel bookings in, rates and availability out, expired
group blocks, the outbox, staff notifications and escalation, and old sign-in sessions. Locally the worker
(`apps/worker`) runs it every 3 seconds. In Production there is no always-on server, so a free scheduler calls the
API and the API runs the same pass (`packages/services/src/cycle.ts`).

## How it works

1. Upstash QStash calls `https://app.stayops.co.in/api/internal/cycle` every 2 minutes.
2. The staff app forwards the call to the protected API, as it does every `/api/…` call.
3. The API checks the call's `Upstash-Signature`: an HS256 JWT signed with the QStash current or next signing key,
   naming that exact address, not expired, and carrying the SHA-256 of the body. Anything else gets 401.
4. The API runs one pass and answers with counts only (`tenants`, `properties`, `outbox`, `inbound`, `published`,
   `errors`). Errors go to the API log.

The route exists only when `QSTASH_CURRENT_SIGNING_KEY` is set (`apps/api/src/internal.controller.ts`).

## Cost

Nothing. The QStash free plan allows 1,000 calls a day; every 2 minutes is 720. A failed call that QStash retries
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
   - Cron: `*/2 * * * *` (every 2 minutes)
   - Method: `POST`, body `{}`

It can take up to a minute for a new schedule to start.

## Checking it runs

- An unsigned call is refused: `curl -X POST https://app.stayops.co.in/api/internal/cycle` answers 401.
- QStash's logs show each call and its status, 200 when the pass ran.
- The API's runtime log shows `POST /v1/internal/cycle` every 2 minutes.

## Limits compared with the worker

- Every 2 minutes instead of every 3 seconds. Expired holds are unaffected: they stop counting at once. A
  housekeeping notification or a channel update can wait up to 2 minutes.
- Two passes overlapping is safe: each step is idempotent and takes its own row locks.
- When a paid always-on host is chosen later, run `apps/worker` there and delete the QStash schedule.
