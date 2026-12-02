/**
 * The sign-in page starts signing in by itself, so opening the app goes straight through the identity provider. It
 * stops to show itself after a refusal, after signing out, and when automatic tries keep coming back here: a sign-in
 * that never sticks must not loop. See docs/decisions/0010-google-sign-in.md.
 */

/**
 * Counts automatic tries as `<count>.<first try, in Unix seconds>`. The window runs from the first try and does not
 * restart with each one, so tries minutes apart never add up to a stop.
 */
export const AUTO_SIGN_IN_COOKIE = 'stayops_auto_sign_in';
export const AUTO_SIGN_IN_LIMIT = 2;
export const AUTO_SIGN_IN_WINDOW_S = 120;

/**
 * The cookie for this try and how long it lasts, or null once the limit is reached inside the window. A missing or
 * unreadable value, a window that has passed, or a first try in the future all start a new count.
 */
export function nextAutoAttempt(cookie: string | undefined, nowSeconds: number): { value: string; maxAge: number } | null {
  const [countText = '', firstText = ''] = (cookie ?? '').split('.');
  const count = Number.parseInt(countText, 10);
  const first = Number.parseInt(firstText, 10);
  const counting = count > 0 && first <= nowSeconds && nowSeconds - first < AUTO_SIGN_IN_WINDOW_S;
  if (!counting) return { value: `1.${nowSeconds}`, maxAge: AUTO_SIGN_IN_WINDOW_S };
  if (count >= AUTO_SIGN_IN_LIMIT) return null;
  return { value: `${count + 1}.${first}`, maxAge: first + AUTO_SIGN_IN_WINDOW_S - nowSeconds };
}

export function shouldStartAutomatically(params: { mode: string; error?: string | undefined; signed_out?: string | undefined }): boolean {
  return params.mode === 'oidc' && !params.error && !params.signed_out;
}
