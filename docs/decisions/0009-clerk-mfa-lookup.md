# ADR 0009: With Clerk as the identity provider, MFA is checked through Clerk's API

**Status:** implemented and tested against a local fake of Clerk's API, 1 December 2026. Not yet switched on in production; Auth0 is still the live provider.

Extends ADR 0005. Sign-in stays standard OIDC; only where MFA proof comes from changes.

## Context

The owner wants to replace Auth0 with Clerk. ADR 0005 already allows any OIDC provider, and Clerk works as one: a test sign-in through a Clerk OAuth application on 1 December 2026 completed the authorization code flow with PKCE, and its ID token verified.

That ID token carried `sub`, `email`, `email_verified`, `iss`, `aud`, `auth_time`, `sid`, `rat`, `exp`, `iat`, `jti`, `nonce` and `at_hash`, and no `amr`, `acr` or `fva`. Clerk's discovery document lists no MFA claim either. ADR 0005 grants owner, manager and accountant sessions only when the ID token proves MFA, so with Clerk those roles could never sign in, and no choice of claim name would change that.

## Decision

**Ask Clerk.** With `OIDC_MFA_SOURCE=clerk`, when a sign-in's roles need MFA and the token does not prove it, the API asks Clerk's Backend API (`GET /v1/users/{sub}`, with `CLERK_SECRET_KEY`) whether the person has a second factor turned on (`two_factor_enabled`). Clerk asks for that second factor at every sign-in once it is on, so a yes means it was used. StayOps keeps enforcing the TRD's rule itself, rather than trusting a setting in Clerk's dashboard.

**Only when needed.** Roles that do not need MFA never trigger the call, so an outage at Clerk cannot stop the front desk.

**Refuse rather than guess.** If Clerk cannot answer (network failure, timeout after 5 seconds, any status other than 200 or 404), the sign-in is refused with the "sign-in service unavailable" message and no session is made. A person Clerk does not know (404) counts as having no second factor.

**The default is unchanged.** Without `OIDC_MFA_SOURCE`, MFA proof still comes from `amr` or `acr` in the token, as in ADR 0005.

## Consequences

- One more secret: `CLERK_SECRET_KEY`, only when `OIDC_MFA_SOURCE=clerk`. `CLERK_API_URL` must use https; a loopback address is allowed only outside production, for tests.
- What is proven is that the person has a second factor that Clerk enforces at sign-in, not a fact recorded in this particular token. This relies on Clerk always asking for the second factor once it is on.
- MFA in Clerk is a paid (Pro) feature for a production instance. The owner decides on that before go-live.
- Clerk's discovery document has no `end_session_endpoint`. Signing out ends the StayOps session, but the Clerk session stays, so the next sign-in may not ask for a password. ADR 0005's sign-out already handles a provider without one.
- Switching providers changes every linked subject (`oidc|<issuer>|<sub>`), so existing staff must be linked again with `npm run auth:link`.

## Testing

`test-support/clerk-test-api.ts` is a labelled local fake of Clerk's user endpoint. `apps/api/test/auth-oidc-clerk.test.ts` covers a manager with and without a second factor, a person Clerk does not know, Clerk failing, and a role that needs no MFA. Passing against the fake is not certification against Clerk.

On 1 December 2026 the same code (`clerkSecondFactorOn`) was also run once against the live Clerk development instance with its secret key, after a real sign-in through the OAuth application: it returned `true` for a user with an authenticator app, and the user was `false` before the app was added.

## Going live

The owner chose to go live on Clerk's development instance for now, as production runs today on an Auth0 development tenant. A Clerk production instance needs DNS records on stayops.co.in and Clerk's paid plan for MFA, and is a later, separately approved step. Linked subjects move one person at a time: someone whose link still names the old issuer cannot sign in until `npm run auth:link` links them to Clerk.
