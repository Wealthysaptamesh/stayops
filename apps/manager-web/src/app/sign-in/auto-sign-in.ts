/**
 * The sign-in page starts signing in by itself, so opening the app goes straight through the identity provider. It
 * stops to show itself after a refusal, after signing out, and when automatic tries keep coming back here: a sign-in
 * that never sticks must not loop. See docs/decisions/0010-google-sign-in.md.
 */

/** Counts automatic tries. Short-lived, so a normal sign-in hours later starts afresh. */
export const AUTO_SIGN_IN_COOKIE = 'stayops_auto_sign_in';
export const AUTO_SIGN_IN_LIMIT = 2;
export const AUTO_SIGN_IN_WINDOW_S = 120;

/** The number of this try, or null once the limit is reached. A missing or unreadable count is no tries yet. */
export function nextAutoAttempt(cookie: string | undefined): number | null {
  const tried = Number.parseInt(cookie ?? '', 10);
  const count = Number.isFinite(tried) && tried > 0 ? tried : 0;
  return count >= AUTO_SIGN_IN_LIMIT ? null : count + 1;
}

export function shouldStartAutomatically(params: { mode: string; error?: string | undefined; signed_out?: string | undefined }): boolean {
  return params.mode === 'oidc' && !params.error && !params.signed_out;
}
