import { NextResponse, type NextRequest } from 'next/server';
import { startPath } from '../../../lib/sign-in-path';
import { AUTO_SIGN_IN_COOKIE, nextAutoAttempt } from '../auto-sign-in';

/**
 * The sign-in page sends people here to start signing in without a click. A page cannot set cookies, so this route
 * counts the try, then leaves for the identity provider. Past the limit it sends them back to the page with its button.
 */
export function GET(request: NextRequest) {
  const returnTo = request.nextUrl.searchParams.get('returnTo');
  const attempt = nextAutoAttempt(request.cookies.get(AUTO_SIGN_IN_COOKIE)?.value, Math.floor(Date.now() / 1000));
  if (attempt === null) {
    const stopped = new URL('/sign-in', request.url);
    stopped.searchParams.set('error', 'loop');
    if (returnTo) stopped.searchParams.set('returnTo', returnTo);
    return NextResponse.redirect(stopped, 302);
  }
  const response = NextResponse.redirect(new URL(startPath(returnTo), request.url), 302);
  response.cookies.set(AUTO_SIGN_IN_COOKIE, attempt.value, { maxAge: attempt.maxAge, httpOnly: true, sameSite: 'lax', secure: process.env.STAYOPS_HTTPS === 'true', path: '/sign-in' });
  return response;
}
