import { NextResponse, type NextRequest } from 'next/server';
import { sharedHosts, siteRoute } from './lib/site-route';

/**
 * Runs on every request except static assets. It decides which hotel the request is for and passes that on in
 * x-site-address and x-site-base, always overwriting whatever the browser sent in those headers. On a shared booking
 * host it serves /<hotel>/rest from the shared page at /rest.
 *
 * Pages also get a fresh nonce, so only scripts this server rendered can run. Inline style attributes stay allowed,
 * because the hotel's brand colour and the framework's server rendering both use them. See docs/SECURITY_HEADERS.md.
 */
export function proxy(request: NextRequest) {
  const route = siteRoute(request.headers.get('host') ?? '', request.nextUrl.pathname, sharedHosts());
  const cityCrown = route.address === 'book.stayops.co.in/citycrown';
  const marketingHome = cityCrown && route.pathname === '/';
  const marketingAsset = cityCrown && route.pathname.startsWith('/assets/');
  const headers = new Headers(request.headers);
  headers.set('x-site-address', route.address);
  headers.set('x-site-base', route.base);

  const prefetch = request.headers.has('next-router-prefetch') || request.headers.get('purpose') === 'prefetch';
  const page = !route.pathname.startsWith('/api/') && !marketingAsset && !prefetch;
  let policy: string | null = null;
  if (page) {
    const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
    const dev = process.env.NODE_ENV === 'development';
    policy = marketingHome ? [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "img-src 'self' data:",
      "font-src 'self' https://fonts.gstatic.com",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      ...(process.env.STAYOPS_HTTPS === 'true' ? ['upgrade-insecure-requests'] : []),
    ].join('; ') : [
      "default-src 'self'",
      `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      `connect-src 'self'${dev ? ' ws:' : ''}`,
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      ...(process.env.STAYOPS_HTTPS === 'true' ? ['upgrade-insecure-requests'] : []),
    ].join('; ');
    if (!marketingHome) headers.set('x-nonce', nonce);
    headers.set('Content-Security-Policy', policy);
  }

  const response = marketingHome
    ? NextResponse.rewrite(new URL('/citycrown/index.html', request.url), { request: { headers } })
    : marketingAsset
      ? NextResponse.next({ request: { headers } })
    : route.base
    ? NextResponse.rewrite(new URL(`${route.pathname}${request.nextUrl.search}`, request.url), { request: { headers } })
    : NextResponse.next({ request: { headers } });
  if (policy) response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
