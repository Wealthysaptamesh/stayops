// On Vercel the API sits behind Deployment Protection. The guest site's server reaches it with a bypass secret, which
// must travel only on server-to-server requests: never in a response, and never when the variable is unset.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '../src/app/api/public/[...path]/route';
import { publicGet } from '../src/lib/server';

vi.mock('next/headers', () => ({ headers: async () => new Headers({ host: 'guest.example.test', 'x-forwarded-for': '203.0.113.7' }) }));

const BYPASS = 'not-a-real-bypass-value';
const sent: Array<{ url: string; headers: Record<string, string> }> = [];

beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      sent.push({ url, headers: { ...(init.headers as Record<string, string>) } });
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const proxied = () => GET(new NextRequest('https://guest.example.test/api/public/site', { headers: { host: 'guest.example.test' } }), { params: Promise.resolve({ path: ['site'] }) });

describe('guest site calls to a protected API', () => {
  it('sends the bypass secret upstream from the booking proxy, and never back to the browser', async () => {
    vi.stubEnv('STAYOPS_API_BYPASS_SECRET', BYPASS);
    const res = await proxied();
    expect(sent[0]?.headers['x-vercel-protection-bypass']).toBe(BYPASS);
    expect(sent[0]?.headers['X-Site-Host']).toBe('guest.example.test');
    expect([...res.headers.values()].join(' ')).not.toContain(BYPASS);
    expect(await res.text()).not.toContain(BYPASS);
  });

  it('sends the bypass secret from server-rendered pages too', async () => {
    vi.stubEnv('STAYOPS_API_BYPASS_SECRET', BYPASS);
    await publicGet('/site');
    expect(sent[0]?.headers['x-vercel-protection-bypass']).toBe(BYPASS);
    expect(sent[0]?.headers['X-Forwarded-For']).toBe('203.0.113.7');
  });

  it('sends no bypass header when the secret is not set', async () => {
    vi.stubEnv('STAYOPS_API_BYPASS_SECRET', '');
    await proxied();
    await publicGet('/site');
    expect(sent).toHaveLength(2);
    for (const call of sent) expect(Object.keys(call.headers).map((k) => k.toLowerCase())).not.toContain('x-vercel-protection-bypass');
  });
});
