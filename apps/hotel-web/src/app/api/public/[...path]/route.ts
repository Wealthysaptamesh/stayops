import { NextResponse, type NextRequest } from 'next/server';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';

/** Same-origin proxy. The site host comes from this request's Host header, never from anything the page sends. */
async function forward(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const host = request.headers.get('host') ?? '';
  const search = request.nextUrl.search;
  try {
    const res = await fetch(`${API_URL}/v1/public/${path.join('/')}${search}`, {
      method: request.method,
      headers: { 'Content-Type': 'application/json', 'X-Site-Host': host },
      body: request.method === 'GET' ? undefined : await request.text(),
      cache: 'no-store',
    });
    return new NextResponse(await res.text(), { status: res.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: { code: 'unavailable', message: 'Booking is temporarily unavailable. Please try again shortly.' } }, { status: 503 });
  }
}

export const GET = forward;
export const POST = forward;
