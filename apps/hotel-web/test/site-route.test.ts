// One guest deployment serves every hotel. On a shared booking host each hotel lives at its own path
// (book.stayops.co.in/<hotel>); on a hotel's own domain it lives at the root. The address the API resolves must come
// only from the host and path the browser asked for, never from a header the browser sends.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../src/app/api/public/[...path]/route';
import { sitePath, siteRoute } from '../src/lib/site-route';
import { proxy } from '../src/proxy';

const SHARED = ['book.example.com'];

describe('which hotel a request is for', () => {
  it('uses the whole host on a hotel’s own domain', () => {
    expect(siteRoute('Lakeview.example.com', '/search', SHARED)).toEqual({ address: 'lakeview.example.com', base: '', pathname: '/search' });
  });

  it('uses the first path segment on a shared booking host, and serves the rest of the path', () => {
    expect(siteRoute('book.example.com', '/lakeview/search', SHARED)).toEqual({ address: 'book.example.com/lakeview', base: '/lakeview', pathname: '/search' });
    expect(siteRoute('book.example.com', '/lakeview', SHARED)).toEqual({ address: 'book.example.com/lakeview', base: '/lakeview', pathname: '/' });
    expect(siteRoute('book.example.com', '/lakeview/', SHARED)).toEqual({ address: 'book.example.com/lakeview', base: '/lakeview', pathname: '/' });
    expect(siteRoute('book.example.com', '/lakeview/api/public/site', SHARED)).toEqual({ address: 'book.example.com/lakeview', base: '/lakeview', pathname: '/api/public/site' });
  });

  it('lower-cases the hotel’s path, as addresses are stored', () => {
    expect(siteRoute('BOOK.example.com', '/LakeView/search', SHARED)).toMatchObject({ address: 'book.example.com/lakeview', base: '/lakeview' });
  });

  it('leaves the bare shared host, and anything that is not a hotel path, to resolve to no hotel', () => {
    expect(siteRoute('book.example.com', '/', SHARED)).toEqual({ address: 'book.example.com', base: '', pathname: '/' });
    expect(siteRoute('book.example.com', '/not_a_hotel/search', SHARED)).toEqual({ address: 'book.example.com', base: '', pathname: '/not_a_hotel/search' });
  });

  it('builds links inside the hotel’s own path', () => {
    expect(sitePath('/lakeview', '/')).toBe('/lakeview');
    expect(sitePath('/lakeview', '/search?adults=2')).toBe('/lakeview/search?adults=2');
    expect(sitePath('', '/')).toBe('/');
    expect(sitePath('', '/pay/1')).toBe('/pay/1');
  });
});

describe('the guest site middleware', () => {
  beforeEach(() => vi.stubEnv('SHARED_SITE_HOSTS', 'book.example.com'));
  afterEach(() => vi.unstubAllEnvs());

  const run = (url: string, headers: Record<string, string> = {}) => proxy(new NextRequest(url, { headers: { host: new URL(url).host, ...headers } }));

  it('serves a hotel’s path from the shared pages and passes its address on', () => {
    const res = run('https://book.example.com/lakeview/search?adults=2');
    expect(new URL(res.headers.get('x-middleware-rewrite') as string).pathname).toBe('/search');
    expect(new URL(res.headers.get('x-middleware-rewrite') as string).search).toBe('?adults=2');
    expect(res.headers.get('x-middleware-request-x-site-address')).toBe('book.example.com/lakeview');
    expect(res.headers.get('x-middleware-request-x-site-base')).toBe('/lakeview');
  });

  it('replaces any address or base a visitor sends', () => {
    const shared = run('https://book.example.com/lakeview/api/public/site', { 'x-site-address': 'other.example.com', 'x-site-base': '/other' });
    expect(shared.headers.get('x-middleware-request-x-site-address')).toBe('book.example.com/lakeview');
    expect(shared.headers.get('x-middleware-request-x-site-base')).toBe('/lakeview');
    const own = run('https://lakeview.example.com/api/public/site', { 'x-site-address': 'book.example.com/other' });
    expect(own.headers.get('x-middleware-request-x-site-address')).toBe('lakeview.example.com');
    expect(own.headers.get('x-middleware-request-x-site-base')).toBe('');
  });

  it('gives pages a script policy, and leaves the API proxy without one', () => {
    expect(run('https://book.example.com/lakeview').headers.get('content-security-policy')).toMatch(/script-src 'self' 'nonce-/);
    expect(run('https://book.example.com/lakeview/api/public/site').headers.get('content-security-policy')).toBeNull();
  });

  it('serves City Crown’s marketing page and assets while retaining the booking flow', () => {
    vi.stubEnv('SHARED_SITE_HOSTS', 'book.stayops.co.in');
    const home = run('https://book.stayops.co.in/citycrown');
    expect(new URL(home.headers.get('x-middleware-rewrite') as string).pathname).toBe('/citycrown/index.html');
    expect(home.headers.get('content-security-policy')).toContain("script-src 'self'");
    const asset = run('https://book.stayops.co.in/citycrown/assets/index.js');
    expect(asset.headers.get('x-middleware-rewrite')).toBeNull();
    const booking = run('https://book.stayops.co.in/citycrown/availability');
    expect(new URL(booking.headers.get('x-middleware-rewrite') as string).pathname).toBe('/availability');
    const otherHotel = run('https://book.stayops.co.in/other');
    expect(new URL(otherHotel.headers.get('x-middleware-rewrite') as string).pathname).toBe('/');
  });
});

describe('the API proxy', () => {
  const sent: Array<Record<string, string>> = [];
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
      sent.push({ ...(init.headers as Record<string, string>) });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('asks the API for the hotel at the address the middleware set', async () => {
    const request = new NextRequest('https://book.example.com/api/public/site', { headers: { host: 'book.example.com', 'x-site-address': 'book.example.com/lakeview' } });
    await GET(request, { params: Promise.resolve({ path: ['site'] }) });
    expect(sent[0]?.['X-Site-Host']).toBe('book.example.com/lakeview');
  });
});
