import { NextResponse, type NextRequest } from 'next/server';

/**
 * A fresh nonce for every page, so only scripts this server rendered can run. Inline style attributes stay allowed,
 * because the framework's server rendering and the interface libraries use them. See docs/SECURITY_HEADERS.md.
 */
export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname.startsWith('/api/')) {
    const bypass = process.env.STAYOPS_API_BYPASS_SECRET;
    const apiUrl = process.env.API_URL;
    if (bypass && apiUrl) {
      const destination = new URL(`/v1${request.nextUrl.pathname.slice(4)}`, apiUrl);
      destination.search = request.nextUrl.search;
      const headers = new Headers(request.headers);
      headers.set('x-vercel-protection-bypass', bypass);
      return NextResponse.rewrite(destination, { request: { headers } });
    }
    return NextResponse.next();
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const dev = process.env.NODE_ENV === 'development';
  const policy = [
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
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = {
  matcher: [
    '/api/:path*',
    { source: '/((?!api|_next/static|_next/image|favicon.ico).*)', missing: [{ type: 'header', key: 'next-router-prefetch' }, { type: 'header', key: 'purpose', value: 'prefetch' }] },
  ],
};
