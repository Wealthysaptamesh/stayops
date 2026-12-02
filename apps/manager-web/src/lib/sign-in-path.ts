/**
 * Where the manager app sends someone to sign in, and back again afterwards. The API checks every return path itself
 * (safeReturnPath in apps/api/src/oidc.ts); this is the browser's half, so a bad path is dropped before it is sent.
 */

/** After signing out, the sign-in page stays put instead of signing straight back in. */
export const SIGNED_OUT_PATH = '/sign-in?signed_out=1';

const START = '/api/auth/oidc/start';

let signingOut = false;

/**
 * Called as sign-out begins. From then on a request that fails because the session just ended must not send the
 * person to sign in: that would start a new sign-in and put the same person straight back in.
 */
export function startSigningOut(): void {
  signingOut = true;
}

export function signInRedirectAllowed(): boolean {
  return !signingOut;
}

/** The API's rule: a path on this site, never one that a browser would read as another site. */
function sameSitePath(value: string | null | undefined): string | null {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\r\n]/.test(value)) return null;
  return value;
}

/** For a page that finds its session gone: sign in, then come back here. */
export function signInPath(location: { pathname: string; search: string }): string {
  const path = `${location.pathname}${location.search}`;
  return path === '/' ? '/sign-in' : `/sign-in?returnTo=${encodeURIComponent(path)}`;
}

/** The API route that leaves for the identity provider. */
export function startPath(returnTo?: string | null): string {
  const path = sameSitePath(returnTo);
  return path ? `${START}?returnTo=${encodeURIComponent(path)}` : START;
}
