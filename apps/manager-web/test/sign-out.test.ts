// Signing out ends the session, so any request still in flight comes back 401. That must not start a new sign-in,
// which would sign the same person straight back in. Its own file, because the hold is module state.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api';
import { startSigningOut } from '../src/lib/sign-in-path';

afterEach(() => vi.unstubAllGlobals());

describe('a request that finds its session gone', () => {
  it('sends the person to sign in, until sign-out has started', async () => {
    const assign = vi.fn();
    vi.stubGlobal('window', { location: { pathname: '/today', search: '', assign } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    await api('/properties/p1/today').catch(() => undefined);
    expect(assign).toHaveBeenCalledWith('/sign-in?returnTo=%2Ftoday');

    assign.mockClear();
    startSigningOut();
    await api('/properties/p1/today').catch(() => undefined);
    expect(assign).not.toHaveBeenCalled();
  });
});
