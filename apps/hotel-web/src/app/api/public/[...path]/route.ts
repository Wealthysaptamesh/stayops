import { NextResponse, type NextRequest } from 'next/server';
import { upstreamHeaders } from '../../../../lib/upstream';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';

/** Same-origin proxy. The site host comes from this request's Host header, never from anything the page sends. */
async function forward(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  // The API also refuses this. A production build should not even offer the way there.
  if (process.env.NODE_ENV === 'production' && path[0] === 'simulator') return NextResponse.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 });
  // The middleware sets this on every request, overwriting anything the browser sent. The host is only a fallback.
  const host = request.headers.get('x-site-address') ?? request.headers.get('host') ?? '';
  const search = request.nextUrl.search;
  // Without this every guest looks like one client to the API, and one guest's limit becomes everyone's.
  const forwardedFor = request.headers.get('x-forwarded-for');
  try {
    const res = await fetch(`${API_URL}/v1/public/${path.join('/')}${search}`, {
      method: request.method,
      headers: { 'Content-Type': 'application/json', ...upstreamHeaders(host, forwardedFor) },
      body: request.method === 'GET' ? undefined : await request.text(),
      cache: 'no-store',
    });
    const retryAfter = res.headers.get('retry-after');
    return new NextResponse(await res.text(), { status: res.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(retryAfter ? { 'Retry-After': retryAfter } : {}) } });
  } catch {
    return NextResponse.json({ error: { code: 'unavailable', message: 'Booking is temporarily unavailable. Please try again shortly.' } }, { status: 503 });
  }
}

export const GET = forward;
export const POST = forward;
