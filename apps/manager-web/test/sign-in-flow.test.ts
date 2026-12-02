// The manager app opens straight through the identity provider. These pin where people are sent, and that the
// automatic start stops rather than looping when signing in does not stick. See docs/decisions/0010-google-sign-in.md.
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { AUTO_SIGN_IN_COOKIE, nextAutoAttempt, shouldStartAutomatically } from '../src/app/sign-in/auto-sign-in';
import { GET } from '../src/app/sign-in/continue/route';
import { signInPath, startPath } from '../src/lib/sign-in-path';

const START = '/api/auth/oidc/start';

describe('where a signed-out page sends someone', () => {
  it('brings them back to the page they were on', () => expect(signInPath({ pathname: '/reservations/abc', search: '?tab=folio' })).toBe('/sign-in?returnTo=%2Freservations%2Fabc%3Ftab%3Dfolio'));
  it('needs no return path from the home page', () => expect(signInPath({ pathname: '/', search: '' })).toBe('/sign-in'));
});

describe('starting sign-in', () => {
  it('passes the return path to the API', () => expect(startPath('/rooms')).toBe(`${START}?returnTo=%2Frooms`));
  it('drops a path to another site', () => {
    for (const bad of ['//evil.example', 'https://evil.example', '/\\evil.example']) expect(startPath(bad)).toBe(START);
  });
  it('starts plainly with no return path', () => expect(startPath(undefined)).toBe(START));
});

describe('automatic sign-in', () => {
  it('starts on its own when nothing went wrong', () => expect(shouldStartAutomatically({ mode: 'oidc' })).toBe(true));
  it('stops to show a refusal', () => expect(shouldStartAutomatically({ mode: 'oidc', error: 'not_linked' })).toBe(false));
  it('stays on the page after signing out', () => expect(shouldStartAutomatically({ mode: 'oidc', signed_out: '1' })).toBe(false));
  it('never starts with simulated identity or when sign-in is unavailable', () => {
    expect(shouldStartAutomatically({ mode: 'simulated' })).toBe(false);
    expect(shouldStartAutomatically({ mode: 'unavailable' })).toBe(false);
  });
  it('allows two tries in a short time, then stops', () => {
    expect(nextAutoAttempt(undefined, 1000)).toEqual({ value: '1.1000', maxAge: 120 });
    expect(nextAutoAttempt('1.1000', 1050)).toEqual({ value: '2.1000', maxAge: 70 });
    expect(nextAutoAttempt('2.1000', 1100)).toBeNull();
    expect(nextAutoAttempt('junk', 1000)).toEqual({ value: '1.1000', maxAge: 120 });
  });
  it('counts from the first try, so tries spread over minutes never add up to a stop', () => {
    expect(nextAutoAttempt('2.1000', 1120)).toEqual({ value: '1.1120', maxAge: 120 });
    expect(nextAutoAttempt('2.1000', 999)).toEqual({ value: '1.999', maxAge: 120 });
  });
});

describe('the continue route', () => {
  it('starts sign-in and counts the try', async () => {
    const res = await GET(new NextRequest('http://localhost:3000/sign-in/continue?returnTo=%2Frooms'));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`http://localhost:3000${START}?returnTo=%2Frooms`);
    expect(res.cookies.get(AUTO_SIGN_IN_COOKIE)?.value).toMatch(/^1\.\d+$/);
    expect(res.cookies.get(AUTO_SIGN_IN_COOKIE)).toMatchObject({ path: '/sign-in', httpOnly: true, sameSite: 'lax', maxAge: 120 });
  });
  it('shows the button instead of looping', async () => {
    const res = await GET(new NextRequest('http://localhost:3000/sign-in/continue?returnTo=%2Frooms', { headers: { cookie: `${AUTO_SIGN_IN_COOKIE}=2.${Math.floor(Date.now() / 1000)}` } }));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('http://localhost:3000/sign-in?error=loop&returnTo=%2Frooms');
  });
});
