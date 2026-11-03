# Response headers and limits

## Pages

`src/proxy.ts` in each web app sets a Content Security Policy with a new nonce on every request. `next.config.ts` sets the rest on every response.

| Header | Value |
|---|---|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' 'nonce-…' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` |
| `X-Frame-Options` | `DENY` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Permissions-Policy` | Camera, microphone, geolocation and payment off |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains`, only with `STAYOPS_HTTPS=true` |

`STAYOPS_HTTPS=true` also adds `upgrade-insecure-requests`. Development adds `'unsafe-eval'` and `ws:`, which the framework needs for error overlays and hot reload.

**Known limit:** `style-src` allows inline styles. Server rendering writes `style` attributes, and the hotel's brand colour uses one, so removing this needs design work. An injected style cannot run script, but it could change how a page looks.

**What the nonce stops, and what it does not.** Markup injected into a rendered page cannot run a script, and inline event handlers do not run. Both have browser tests in `e2e/security.spec.ts`. Under `'strict-dynamic'`, though, code already running in the page may add more scripts, which is how the framework loads its chunks. A compromised dependency is therefore not contained by this policy.

Every page renders per request so that it can carry a nonce. The staff app's root layout forces this. A nonce cannot be built into a static page.

## API

Every response carries `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-site` and `Cache-Control: no-store`. HSTS is added in production. `X-Powered-By` is off.

## Rate limits

Each kind of request has its own budget per minute, per client and per tenant, in `apps/api/src/rate-limit.ts`. A flood of searches cannot use up anyone's sign-ins. Counts are shared through Redis, and fall back to per-process counting if Redis fails.

| Kind | Per client | Per tenant |
|---|---|---|
| Public reads | 300 | 6,000 |
| Quotes | 30 | 600 |
| Bookings | 10 | 120 |
| Simulated payment | 20 | 240 |
| Analytics events | 60 | 3,000 |
| Sign-in | 20 | Not applicable |
| Webhooks | 600 | Not applicable |
| Signed-in staff, per session | 1,200 | 12,000 |

These are starting values chosen without production traffic. Review them against real use.

**Client address.** The API follows `X-Forwarded-For` only through addresses in `TRUSTED_PROXIES`, which is required in production. Anything else is ignored, so changing the header buys no new budget. Both web apps pass the header on.

**Deployment requirement.** Next.js keeps an `X-Forwarded-For` header sent by a client if it finds one. The web apps must therefore sit behind an edge or load balancer that sets this header itself. Without one, a client talking straight to a web app could claim other addresses and escape its per-client limit. The per-tenant limit still applies.

## Unpaid holds

A website visitor may hold 3 rooms at once, and unpaid website holds may tie up half of a hotel's rooms in total. A refused visitor sees a plain reason and no room is taken. Visitors are stored only as a keyed hash of their address. Holds made at the desk do not count.

**Known limit:** someone with many addresses can still tie up half a hotel, or every room of a small type, for 10 minutes at a time. A bot check on the booking step is the next measure, and it needs a provider.
