# Domains and DNS: stayops.co.in

Status on 10 November 2026. DNS is hosted at GoDaddy (`ns75.domaincontrol.com`, `ns76.domaincontrol.com`).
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

## Rollback

- DNS: restore the saved zone. The `vercel.app` addresses keep working throughout, so the apps stay reachable.
- Vercel: Instant Rollback to the previous Production deployment of the project.
- API variables: set `APP_BASE_URL` back to `https://stayops-manager.vercel.app` and remove the `vercel.app`
  redirect, in that order.

## Before

Filled in when the zone is read at GoDaddy.
