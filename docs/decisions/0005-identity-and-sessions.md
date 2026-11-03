# ADR 0005: OIDC identity, server-side sessions and MFA from the provider

**Status:** implemented and tested against a local test issuer, 2 November 2026. **No real identity provider is connected.** The owner has not selected one, and no credentials exist.

Replaces the "HMAC-signed cookie" part of ADR 0003. Simulated identity from that ADR remains for local development, more tightly gated.

## Decisions

**Standard OIDC, not one vendor's SDK.** The API runs the authorization code flow with PKCE through `openid-client`, and checks state, nonce, issuer, audience, expiry and the ID token signature. The signature check is switched on explicitly, because the library otherwise trusts TLS to the token endpoint. Any OIDC provider works, including the TRD's candidate, Clerk.

**The provider proves who someone is. Local records decide what they can do.** A subject is stored as `oidc|<issuer>|<sub>` and must already be linked to a StayOps user with `npm run auth:link`. Nobody is created at sign-in, and an email match never grants access. Memberships and grants are read on every request, as before. A provider subject can never equal a `demo:` account.

**Sessions live on the server.** The cookie holds 32 random bytes. `auth_sessions` stores only an HMAC of them, keyed by `SESSION_SECRET`, so a database read cannot produce a working cookie and rotating the secret ends every session. Sessions last 12 hours at most and end after 4 idle hours. Signing out revokes the row, so a copied cookie stops working on its next request. Users can list their sessions, revoke one, or sign out everywhere.

**MFA comes from the provider, and StayOps enforces that it happened.** StayOps stores no passwords and no second factors. Roles in `OIDC_MFA_ROLES`, by default owner, manager and accountant as the TRD's finance and owner rule requires, get no session unless the ID token proves MFA through `amr` or `acr`. The check runs at sign-in and again on each property request, because a role can be raised while a session is open.

**The account picker exists only where it is allowed.** Its route is not registered unless identity is simulated. Simulated identity refuses `NODE_ENV=production` and any non-loopback address, and `IDENTITY_PROVIDER` has no default. The page shows the picker only when the API reports simulated mode and the build is not production. The demonstration accounts reach the browser only as a prop from that server decision, so a production bundle holds none.

**Cookies.** Always `HttpOnly` and `SameSite=Lax`. In production also `Secure` with the `__Host-` prefix.

## What this does not do

- Tenant choice: a person in two tenants gets the first membership, as before. There is no switcher.
- SCIM or automatic deprovisioning. Disabling a membership in StayOps takes effect at once. Disabling someone at the provider stops new sign-ins, but an open session runs until it ends. Back-channel logout is not implemented.
- A person cannot be invited through the product. Linking is a command-line step until the onboarding screens exist.
- Verification against a real provider's `amr` values. Providers report MFA differently, so `OIDC_MFA_AMR` and `OIDC_MFA_ACR` must be set and tested when one is chosen. With the default, a provider that does not send `amr: ["mfa"]` locks out every role that needs MFA, which is the safe way to fail.

## Testing

`test-support/oidc-test-issuer.ts` is a labelled local issuer that signs in whoever a test names. It exists so the flow can be exercised without an account. Passing against it is not certification of any provider.
