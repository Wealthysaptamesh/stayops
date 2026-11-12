# Free hosting plan: moving off Vercel Hobby

Written 11 November 2026. Status: the server setup is built and tested on a local Docker host (`deploy/`, see
`deploy/README.md`); waiting for the owner's Oracle Cloud account.

## Why move

Vercel's Hobby plan is for personal, non-commercial use; anything used for financial gain needs Pro
([fair use guidelines](https://vercel.com/docs/limits/fair-use-guidelines)). A real hotel taking paying guests is
commercial, even when only its staff use StayOps. Pro is US$20 a month. The owner cannot spend that now, so StayOps
moves to free hosting that does not forbid business use.

## Recommendation: one Oracle Cloud "Always Free" server

| | |
|---|---|
| Server | One Ampere A1 (ARM) virtual machine, Ubuntu 24.04. Reported 2026 free allowance: 2 CPUs and 12 GB memory in total ([Oracle](https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm), [report of the cut](https://infoq.com/news/2026/07/oracle-cloud-free-tier-limits/)) |
| Region | Mumbai or Hyderabad, chosen at sign-up and permanent |
| Cost | ₹0 within the Always Free limits. Oracle asks for a card to confirm identity |
| Terms | Oracle offers Always Free services for unlimited time and does not forbid business use; its FAQ says production may outgrow the free limits ([Oracle FAQ](https://www.oracle.com/cloud/free/faq/)) |

StayOps needs about 2 GB of memory in total (two web apps, the API, the worker, Postgres, Redis, a web server), so
12 GB leaves room for builds and a staging copy. No dependency needs anything specific to x86.

### What runs on it (Docker Compose)

| Service | Role | Reachable from the internet |
|---|---|---|
| `caddy` | Web server: HTTPS certificates (Let's Encrypt, automatic), `app`, `book`, apex and `www` redirect | Ports 80 and 443 only |
| `manager-web` | Staff app | Through Caddy |
| `hotel-web` | Guest booking sites, `SHARED_SITE_HOSTS=book.stayops.co.in` | Through Caddy |
| `api` | API | **No.** Private network only |
| `worker` | Background jobs every 3 seconds, always on | No |
| `postgres` | Postgres 18, data on the server's disk | No |
| `redis` | Rate limits and the worker's queue | No |

### Security, replacing Vercel Authentication

Vercel Authentication stops strangers reaching the API. On the server the API has no public address at all: only the
two web apps can reach it, over the private Docker network. That is stronger, and the bypass secret is no longer
needed. Also:

- Firewall open on 80 and 443 only, plus SSH with keys only (no passwords), ideally limited to the owner's address.
- Automatic security updates. Secrets in a root-only settings file on the server, never in Git.
- `TRUSTED_PROXIES` set to the private network, so visitors' addresses still reach the rate limiter.

### Database

Postgres runs on the server instead of Neon. Neon's free plan gives 100 compute-hours a month per project and sleeps
after 5 idle minutes ([Neon](https://neon.com/faqs/free-plan-limits-and-quotas)). An always-on worker would keep it
awake all month (about 182 hours at the smallest size), past that limit. On the server there is no such limit.

- Nightly `pg_dump` to Oracle Object Storage (Always Free), kept 30 days, plus a copy the owner downloads weekly.
- A restore drill on a copy each month (closes blocker B8).
- The real hotel starts here: migrations, then the provisioning tool with the owner's details and the CA's GST rules.
  The demo hotels stay on Neon `preview` for testing.

### Deploys and rollback

- GitHub Actions keeps running the tests (free minutes are enough). After a merge to `main` passes, it connects to the
  server over SSH with a deploy key, builds the images there, runs migrations, and restarts the services.
- Each release keeps the previous images, so `deploy.sh rollback` returns to the last version in under a minute.
- Previews: a staging copy on the same server at `staging.stayops.co.in`, with synthetic data.

## Cutover, with a way back at every step

1. **Owner:** create the Oracle Cloud account and choose Mumbai or Hyderabad. Decide on Pay As You Go (below).
2. **Me:** create the server, harden it, and install Docker. Add Dockerfiles for the two web apps (the API already has
   one), the Compose file, the Caddy configuration, the deploy workflow and the backup job, each tested first.
3. **Owner approves** two temporary DNS records at GoDaddy, `new-app` and `new-book`, pointing at the server, and their
   Auth0 sign-in addresses. Everything is tested there while Vercel keeps serving the live site.
4. **Real hotel:** load it into the server's database once the owner sends its details.
5. **Switch:** with the owner's approval, point `app`, `book`, `@` and `www` at the server. Vercel stays deployed, so
   switching the records back is the rollback. GoDaddy records use a 10-minute to 1-hour TTL.
6. **After two quiet weeks:** delete the QStash schedule and stop the Vercel projects.

## Risks, stated plainly

- **Idle reclamation.** Oracle may reclaim an Always Free server it considers idle over 7 days. A small hotel's server
  will look idle. Upgrading the account to Pay As You Go removes that rule and still costs nothing within the free
  limits; it needs the card on file, and a budget alert at ₹1 warns before any charge. Recommended.
- **Capacity.** Free ARM servers are often "out of capacity" in busy regions; creating one can take several tries.
- **The allowance can change.** Oracle cut it in 2026. Backups and a written rebuild script mean a move to a small paid
  server (roughly ₹400 to ₹800 a month) takes hours, not days.
- **One server, no Oracle support** on the free tier. If it fails, StayOps is down until it is rebuilt from backup.
- **Upkeep is ours.** Updates, disk space and backups are monitored, not handled by a platform.

## Right now, before the move

The free QStash schedule called every 2 minutes, which could keep the Neon database awake all month and use up its
100 compute-hours mid-month. On 12 November 2026 it was changed to every 10 minutes, so the database can sleep between
calls (`docs/production/BACKGROUND_JOBS.md`). Production now reads the Neon `production` branch. Check usage in the
Neon console. If it is still climbing past about 3 hours a day, slow the schedule further or make the move.

## Alternatives considered

| Option | Why not |
|---|---|
| Vercel Pro | US$20 a month; the simplest if money allows |
| Render free | Services sleep after 15 minutes, so the first visit waits 30 to 60 seconds; 512 MB |
| Cloudflare free | Fine for the web apps, but the API would need rewriting for Workers |
| Google Cloud free VM | 1 GB of memory and US regions only |
| Small paid server | ₹400 to ₹800 a month; the fallback if Oracle's free tier stops fitting |

## Effort

- **Me:** about one to two days of engineering, all tested before the switch.
- **Owner:** about an hour: Oracle sign-up, two DNS approvals, and the hotel's details.
