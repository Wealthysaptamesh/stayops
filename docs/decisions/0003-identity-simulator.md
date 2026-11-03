# ADR 0003: Simulated identity until a managed OIDC provider is contracted

**Status:** accepted for local development only, 31 October 2026. Partly replaced on 2 November 2026 by [ADR 0005](0005-identity-and-sessions.md): sessions are no longer signed cookies, an OIDC adapter exists, and the simulator also refuses any non-loopback address.

The TRD names a managed OIDC provider, with Clerk Organizations as the candidate. No credentials exist, and the owner has not selected a provider.

**Decision:** a labelled development sign-in issues an HMAC-signed session cookie for a seeded user. It runs only when `IDENTITY_PROVIDER=simulated`, and the API refuses to start with any other value until a real adapter exists. Local `memberships` and `property_grants` are authoritative in both modes, as the TRD requires, so replacing identity does not change authorization.

**Consequence:** MFA for privileged access is not implemented. This must not reach a live pilot.
