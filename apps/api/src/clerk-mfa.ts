/**
 * Clerk's ID tokens carry no MFA claim (no amr, acr or fva; checked against a real Clerk instance on 1 December 2026).
 * So when Clerk is the provider, MFA is checked by asking Clerk's Backend API whether the person has a second factor
 * turned on. Clerk asks for that second factor at every sign-in once it is on, so a yes means it was used.
 * See docs/decisions/0009-clerk-mfa-lookup.md.
 */
export interface ClerkMfaSettings {
  /** https://api.clerk.com in production. A loopback address only in tests. */
  apiUrl: string;
  /** Clerk's secret key (sk_...). Never logged. */
  secretKey: string;
}

/** Clerk could not give an answer. The sign-in is refused rather than guessed. */
export class MfaLookupUnavailableError extends Error {}

const TIMEOUT_MS = 5000;

export async function clerkSecondFactorOn(settings: ClerkMfaSettings, userId: string): Promise<boolean> {
  let res: Response;
  try {
    res = await fetch(`${settings.apiUrl.replace(/\/$/, '')}/v1/users/${encodeURIComponent(userId)}`, {
      headers: { Authorization: `Bearer ${settings.secretKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new MfaLookupUnavailableError('Clerk could not be reached to check MFA');
  }
  // A person Clerk does not know has no second factor there.
  if (res.status === 404) return false;
  if (!res.ok) throw new MfaLookupUnavailableError(`Clerk answered ${res.status} to the MFA check`);
  const body = (await res.json().catch(() => null)) as { two_factor_enabled?: unknown } | null;
  return body?.two_factor_enabled === true;
}
