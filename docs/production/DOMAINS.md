# Domains and DNS: stayops.co.in

Live since 10 November 2026; see "Cutover" below. DNS is hosted at GoDaddy (`ns75.domaincontrol.com`, `ns76.domaincontrol.com`).
Vercel team `tradevisor` (Hobby). Nothing here is cleared for commercial use while the team is on Hobby.

## Target

| Name | Serves | Vercel project | How |
|---|---|---|---|
| `stayops.co.in` | Redirect to `https://app.stayops.co.in` (owner's choice until a public site exists) | `stayops-manager` | Domain redirect, 308 |
| `www.stayops.co.in` | Same redirect | `stayops-manager` | Domain redirect, 308 |
| `app.stayops.co.in` | Staff application | `stayops-manager` | Production domain |
| `book.stayops.co.in` | Guest booking sites. Each hotel at its own path: `book.stayops.co.in/<hotel>` | `stayops-guest` | Production domain, `SHARED_SITE_HOSTS=book.stayops.co.in` |
| `api.stayops.co.in` | Backend API | `stayops-api` | Production domain. Vercel Authentication stays on every deployment and domain (`"all"`). Only the two web apps reach it, with the bypass secret, server to server |
| `platform.stayops.co.in` | Reserved for platform administration. No record is created until that app exists, so nothing dangles | none | none |

A hotel that wants its own domain keeps working as before: point it at `stayops-guest` and register the host for
its site. Shared-host paths and own domains can both point at one site.

## How a hotel's path works

- `apps/hotel-web/src/lib/site-route.ts` reads the first path segment on a host listed in `SHARED_SITE_HOSTS`, and
  the middleware (`apps/hotel-web/src/proxy.ts`) serves `/<hotel>/rest` from the shared page at `/rest`.
- The middleware sets `x-site-address` (`book.stayops.co.in/<hotel>`) on every request and overwrites whatever the
  browser sent. The API resolves only that address, through `app_resolve_site_host`, exactly as it resolves a domain:
  verified and published, or nothing.
- An address is registered only by provisioning (`packages/seed/src/provision.ts`, field `site.host`). No route lets a
  hotel register one. `addSiteDomain` accepts a host with at most one lower-case path segment.
- The bare `book.stayops.co.in` names no hotel and says so.

## DNS records at GoDaddy

Record the current zone before changing anything (section "Before"). Values are the ones Vercel recommended for
these domains on 10 November (`/v6/domains/<name>/config`).

| Type | Name | Value | Replaces |
|---|---|---|---|
| A | `@` | `216.198.79.1` | GoDaddy parking: `15.197.148.33`, `3.33.130.190` |
| A | `@` | `64.29.17.1` | as above |
| CNAME | `www` | `202e0e0151471692.vercel-dns-017.com` | `www` CNAME to `@` |
| CNAME | `app` | `202e0e0151471692.vercel-dns-017.com` | nothing |
| CNAME | `book` | `44565924a533256a.vercel-dns-017.com` | nothing |
| CNAME | `api` | `4130fc77b6794d7f.vercel-dns-017.com` | nothing |

Vercel also accepts the older generic values (`76.76.21.21`, `cname.vercel-dns.com`).

No MX or TXT records existed on 10 November, so no mail is affected. If GoDaddy domain forwarding is switched on,
turn it off, or it overrides the apex record.

## Order of the cutover

1. Add the five domains to the Vercel projects. They show "invalid configuration" until DNS changes; nothing that
   works today changes.
2. Save the GoDaddy zone as it is, then add the records above.
3. Wait for Vercel to verify each domain and issue its certificate.
4. Auth0 application `stayops`: add `https://app.stayops.co.in/api/auth/oidc/callback` to Allowed Callback URLs,
   `https://app.stayops.co.in/sign-in` to Allowed Logout URLs, and `https://app.stayops.co.in` to Allowed Web
   Origins. Keep the `vercel.app` entries until step 7 is verified.
5. `stayops-api` Production variables: `APP_BASE_URL=https://app.stayops.co.in`, and `MANAGER_WEB_URL` lists
   `https://app.stayops.co.in` and `https://stayops-manager.vercel.app`. `stayops-guest` Production:
   `SHARED_SITE_HOSTS=book.stayops.co.in`. Redeploy both.
6. Redirect `stayops-manager.vercel.app` to `https://app.stayops.co.in`, because a sign-in started on one host
   cannot finish on another.
7. Verify: sign-in reaches Auth0 with the `app` callback, the API answers through the staff app, the API's own domain
   refuses an anonymous request, and `book.stayops.co.in/<hotel>` shows the hotel.

## Cutover, 10 November 2026

Done in the order above, with the owner's approval of each DNS change. GoDaddy asked for a code from the owner's
app for each save; the owner entered every code.

| Step | Result |
|---|---|
| Vercel domains | All five attached; Vercel reports each correctly configured |
| GoDaddy | `A @` changed from Parked to `216.198.79.1`, second `A @` `64.29.17.1` added, `www` CNAME changed, `app`, `book`, `api` CNAMEs added. Read back from `ns75.domaincontrol.com`: all as intended, `_dmarc` unchanged |
| Auth0 | `app.stayops.co.in` callback, logout and web origin added; the `vercel.app` and Preview entries kept |
| API Production | `APP_BASE_URL=https://app.stayops.co.in`; `MANAGER_WEB_URL` lists `app.stayops.co.in` and `stayops-manager.vercel.app`. Redeployed as `dpl_9PMrL941rQbDowyBudKpVvFLWfaz` |
| Old staff address | `stayops-manager.vercel.app` redirects 308 to `app.stayops.co.in`, path kept |

Checked live afterwards:

| Address | Result |
|---|---|
| `https://stayops.co.in/`, `https://www.stayops.co.in/` | 308 to `https://app.stayops.co.in/`, path kept |
| `https://app.stayops.co.in/today` | Signed out: sent to `/sign-in`. Sign-in goes to Auth0 with callback `https://app.stayops.co.in/api/auth/oidc/callback`, and Auth0 shows its login page (no callback mismatch) |
| `https://app.stayops.co.in/api/auth/config` | `{"mode":"oidc"}`; signed-out session 401 |
| `https://api.stayops.co.in/`, `https://stayops-api.vercel.app/` | 302 to Vercel login: protected |
| `https://book.stayops.co.in/` | "This hotel site was not found": correct, no hotel is provisioned. `/<hotel>/api/public/site` answers `not_found` the same way |
| TLS | Valid certificates on all five names; HSTS, CSP and frame headers on the staff app |

Rollback points: API Production before the change `dpl_J6bBvxcDw8ZJmA3MsJ1jgLH5hJmu`; staff `dpl_zpHnxuPSTpuNrmtGQWLL4m8n6onE`;
guest `dpl_HhpvnrAsbkY2iK8cboMMoH97sZNk`.

## Production runs the real hotel (12 November 2026)

Hotel City Crown (CROWMPEAK PVT LTD, Nashik) is provisioned on the Neon `production` branch, and the API's
Production `DATABASE_URL` points there. Production no longer reads the demo `preview` branch.

- 12 rooms in three types: Classic Non-AC (201, 202) at ₹1,700, Classic AC (203 to 208) at ₹2,000, Deluxe AC
  (101 to 104) at ₹2,500, each for 2 guests and up to 4. Prices set for 12 November 2026 to 11 November 2027.
- Check-in 12:00, check-out 11:00. Room tax: one 0% rule, "No GST charged (owner's instruction, 12 November 2026)".
  Change it, effective-dated, when the CA says GST applies.
- Owner: the owner's Google sign-in. Booking site: `https://book.stayops.co.in/citycrown`, phone 0253 411 0556.
- Checked live: the booking site shows the hotel without a demo banner, and a 2-night search for 2 adults offers all
  three types at ₹3,400, ₹4,000 and ₹5,000. The demo site `/saffron` now says it was not found.
- API Production deployment: `dpl_28eReNPHoHbkvmm8CXTCFSAERy67`. The one before it,
  `dpl_FqrBEj4DhcbxYWaDTJNeUgDfYCuy`, still reads the demo data and is the instant rollback.
- Not yet set: the extra-bed charge for a 3rd and 4th guest. Not yet checked: the owner's own sign-in on the real data.
- The source file `hotel.production.json` is git-ignored and stays on the owner's computer.

## Rollback

- DNS: restore the saved zone. The `vercel.app` addresses keep working throughout, so the apps stay reachable.
- Vercel: Instant Rollback to the previous Production deployment of the project.
- API variables: set `APP_BASE_URL` back to `https://stayops-manager.vercel.app` and remove the `vercel.app`
  redirect, in that order.

## Before

The GoDaddy zone as read on 10 November 2026, before any change. Restore exactly this to roll back DNS.

| Type | Name | Data | TTL |
|---|---|---|---|
| A | `@` | Parked (GoDaddy parking; resolved to `15.197.148.33`, `3.33.130.190`) | 600 seconds |
| NS | `@` | `ns75.domaincontrol.com.` | 1 hour |
| NS | `@` | `ns76.domaincontrol.com.` | 1 hour |
| CNAME | `www` | `stayops.co.in.` | 1 hour |
| CNAME | `_domainconnect` | `_domainconnect.gd.domaincontrol.com.` | 1 hour |
| SOA | `@` | Primary nameserver `ns75.domaincontrol.com.` | 1 hour |
| TXT | `_dmarc` | `v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:dmarc_rua@onsecureserver.net;` | 1 hour |

No domain forwarding was set. The NS, SOA, `_domainconnect` and `_dmarc` records are left as they are.

The registration expires on 4 November 2027 and auto-renew is off. Turning it on is the owner's decision.
