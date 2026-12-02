# ADR 0010: Google as the identity provider, with no sign-in screen

**Status:** accepted on 2 December 2026. It extends ADR 0005, and it deviates from the TRD on MFA. See the Deviation section.

## Context

Hotel City Crown's owner wants app.stayops.co.in to open straight into the app, with no sign-in step. An app with no sign-in at all would let anyone who finds the address run the hotel. So someone still has to prove who they are, but they should never see it happen.

Auth0 sat between StayOps and Google. The owners signed in through Auth0's Google connection. Auth0 added a screen, a tenant to run, and a second place to look after a secret.

## Decision

**Google is the OIDC provider, directly.** `OIDC_ISSUER=https://accounts.google.com`, with no trailing slash. Subjects are `oidc|https://accounts.google.com|<sub>`. Google's `sub` is the same for every client, so an owner who used Auth0's Google connection (subject `...|google-oauth2|<n>`) has Google subject `<n>`. The flow is ADR 0005's, unchanged: authorization code with PKCE, and every check it lists.

**The sign-in page starts sign-in by itself.** With `IDENTITY_PROVIDER=oidc`, `/sign-in` redirects to `/sign-in/continue`, and that route redirects to the API's start. Google already knows the browser, so it returns at once. The person sees the app. The page shows itself only in three cases:

- **A refusal** (`?error=`): it is explained, and nothing retries it.
- **After signing out** (`?signed_out=1`): it stays put, because Google has no end-session endpoint and would sign the person straight back in. A shared front-desk computer must be able to change person.
- **When automatic sign-in keeps coming back** (`?error=loop`): `/sign-in/continue` counts tries in a cookie, `stayops_auto_sign_in`, that lasts 120 seconds. On the third try within that window it stops and shows the button. This stops a loop when sign-in succeeds but the session does not stick, for example when a cookie is blocked.

A page that finds its session gone sends the person to `/sign-in?returnTo=<where they were>`. The API never returns anyone to `/sign-in` itself, which would only sign in again.

**The browser remembers who last signed in.** After a successful sign-in the API sets `stayops_login_hint` to the raw Google `sub`, not the email address. The cookie is `HttpOnly`, lasts 180 days, and goes to Google as `login_hint`, so Google can skip its account chooser. It is only a hint: Google still decides who signs in. Signing out removes it. A value that is not a plain identifier is ignored.

**Sessions do not change.** They last 12 hours at most and end after 4 idle hours. A session that ends is replaced on the next page load without anyone noticing, as long as their Google session is alive.

## Deviation: MFA

The TRD requires MFA for owners, managers and accountants, and ADR 0005 enforces it from `amr` or `acr` in the ID token. Google's ID tokens carry neither, so StayOps cannot tell whether someone used 2-Step Verification. With the old setting every owner would be locked out. Production therefore sets `OIDC_MFA_ROLES=none`, a value added for this: Vercel will not store an empty value.

The MFA rule becomes a rule on Google accounts instead. Every person linked to StayOps must turn on Google 2-Step Verification. StayOps can ask for it but cannot check or enforce it. Returning to proven MFA needs a provider whose tokens say so, as Auth0's did.

## Consequences

- Every staff member needs a Google account. Linking is still `npm run auth:link`, with `--issuer https://accounts.google.com`.
- Anyone who gets into a linked Google account gets into StayOps. Google's own protections, including 2-Step Verification, now protect the hotel.
- Signing out of StayOps leaves the person signed in to Google.
- The Google OAuth client asks only for `openid email profile`, so publishing its consent screen needs no Google verification. Adding a logo or a sensitive scope would.

## Rollback

Until the Auth0 tenant is deleted, the switch can be reversed:

1. Set `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_MFA_*` back to the recorded Auth0 values, and copy the client secret again from the Auth0 dashboard.
2. Relink each owner to their recorded Auth0 subject.
3. Redeploy the API.

The code needs no change, because it is provider-neutral. Sessions open at the time keep working.
