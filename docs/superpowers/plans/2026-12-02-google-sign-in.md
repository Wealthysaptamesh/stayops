# Google Sign-In Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Opening app.stayops.co.in takes a signed-out person straight through Google and into the app, with no StayOps sign-in screen, and Auth0 is gone.

**Architecture:** Google becomes the OpenID Connect provider in place of Auth0. The existing provider-neutral flow (ADR 0005, `apps/api/src/oidc.ts`) stays. The manager app's `/sign-in` page starts sign-in on its own instead of showing a button. It shows a page only after a refusal, after sign-out, or when a loop guard trips. Google's own browser session makes the round trip invisible. A login-hint cookie skips Google's account chooser. The cutover is config plus a relink of two owners, so it can be reversed in minutes until Auth0 is deleted.

**Tech Stack:** NestJS API, openid-client 6.8.8, Next.js 16.4.6 manager-web, Vitest, Vercel (team "tradevisor", projects stayops-api and stayops-manager), Google Cloud project `stayops-identity`.

**Spec:** the decision in this conversation, 2 December 2026: "Google sign-in directly, auto-redirect (no sign-in page), Google silent sign-in, remembered devices", then remove Auth0. ADR 0005 (`docs/decisions/0005-identity-and-sessions.md`) is the design this plan extends. Task 3 writes ADR 0010, which records this decision.

## Global Constraints

- PR #22 (remove Clerk) is merged before Task 1 starts. Branch `feat/google-sign-in` from the updated `main`.
- `OIDC_ISSUER` is exactly `https://accounts.google.com`, with no trailing slash. Subjects are `oidc|https://accounts.google.com|<sub>`.
- Redirect URI is exactly `https://app.stayops.co.in/api/auth/oidc/callback`. Locally it is `http://localhost:3000/api/auth/oidc/callback`.
- Scope stays `openid email profile`. Never request a sensitive scope, which would need Google verification.
- Session limits do not change: 12 hours absolute and 4 hours idle (`packages/services/src/sessions.ts`).
- No secret in chat, logs, shell output, screenshots, PRs or git. Secrets go to `.env` locally and to Vercel through the CLI's stdin. Never echo them.
- Before overwriting any secret, record how to get the old value back.
- Production database is read-only, except the owner-approved relink in Task 6.
- Ask the owner's approval at the moment of each of these, even though the plan lists them:
  - production deploy;
  - Vercel env change;
  - production relink;
  - publishing the Google consent screen;
  - deleting any OAuth client, Auth0 application or tenant.
- Keep Vercel Authentication on stayops-api. Do not change DNS. No force push. No direct push to main.
- Commit as saptamesh khedkar. Never stage `.config/`, `.agents/`, `.claude/skills/` or `skills-lock.json`.
- Never sign the user out without consent. Never type a password, OTP or 2FA code. The user does those in the browser.
- Do not edit `docs/source/`.

## Review Focus

1. **Redirect loop.** Google succeeds, but the app still gets 401, for example from a blocked cookie or clock skew. After 2 automatic tries in 120 seconds, `/sign-in` must stop and show a button with a message. Test: Task 2, "allows two tries in a short time, then stops" and "shows the button instead of looping".
2. **Returning to `/sign-in` after signing in.** A `returnTo` of `/sign-in...` would start another sign-in. The API must send that person to `/`. Test: Task 1, "never returns to the sign-in page".
3. **Shared front-desk computer.** After sign-out the next person must not be signed straight back in as the last person. `/sign-in?signed_out=1` never auto-starts, and sign-out deletes the login hint. Tests: Task 1, "forgets the account on sign-out"; Task 2, "stays on the page after signing out".
4. **Wrong Google account chosen.** The callback refuses with `not_linked`. The page must show the refusal and not try again. Test: Task 2, "stops to show a refusal". Task 1, "a refused sign-in leaves no hint", keeps the wrong account from being suggested next time.
5. **Issuer string drift.** Auth0's issuer ended in `/`, and Google's does not. A mismatch makes every subject unknown. Task 5 proves it locally before production. In Task 6, link with the same string Vercel holds.

---

### Task 1: API: no return to sign-in, and a remembered login hint

**Files:**
- Modify: `apps/api/src/oidc.ts`. Change `safeReturnPath` and `begin`. Add `providerSubject` to the result of `finish`. Add exports.
- Modify: `apps/api/src/auth.controller.ts`:
  - `OidcController.start` reads the hint;
  - `callback` sets it after a session is created;
  - `signOut` and `signOutEverywhere` clear it.
- Test: `apps/api/test/auth-oidc.test.ts`

**Interfaces:**
- Produces:
  - `export const LOGIN_HINT_COOKIE = 'stayops_login_hint'`;
  - `export const LOGIN_HINT_MS = 180 * 24 * 60 * 60_000`;
  - `export function safeLoginHint(value: unknown): string | undefined`. It accepts `/^[\w.@|-]{1,255}$/` only.
  - `OidcService.begin(returnTo: unknown, now: number, loginHint?: string)`. It adds `login_hint` only when given.
  - `VerifiedLogin.providerSubject: string`, the raw `sub`.
  - `safeReturnPath` also maps `/^\/sign-in(?:[/?#]|$)/` to `/`.
- The hint cookie uses `baseCookie(config)` with `maxAge: LOGIN_HINT_MS`. It is set only on the success path, next to `setSessionCookie`.

- [ ] **Step 1: Write the failing tests.** Add them to `auth-oidc.test.ts`. Reuse its `signIn` and `linkUser`. Do sign-out the same way as the existing test "sign-out ends the session on the server".

```ts
describe('returning after sign-in', () => {
  it('never returns to the sign-in page, which would start another sign-in', async () => {
    const user = await linkUser('reception');
    for (const path of ['/sign-in', '/sign-in?error=failed', '/sign-in/continue']) {
      expect((await signIn({ sub: user.sub }, path)).location).toBe(`${APP_BASE}/`);
    }
    expect(safeReturnPath('/sign-ins')).toBe('/sign-ins');
  });
});

describe('remembering who signed in on this browser', () => {
  const hintOf = (location: string) => new URL(location).searchParams.get('login_hint');
  it('asks the provider for the same account next time', async () => {
    const user = await linkUser('reception');
    const { agent } = await signIn({ sub: user.sub });
    expect(hintOf((await agent.get('/v1/auth/oidc/start').expect(302)).headers.location)).toBe(user.sub);
  });
  it('gives no hint to a browser that never signed in', async () => {
    expect(hintOf((await request(server).get('/v1/auth/oidc/start').expect(302)).headers.location)).toBeNull();
  });
  it('a refused sign-in leaves no hint', async () => {
    const { agent } = await signIn({ sub: `sub-unlinked-${randomUUID()}` });
    expect(hintOf((await agent.get('/v1/auth/oidc/start').expect(302)).headers.location)).toBeNull();
  });
  it('forgets the account on sign-out, so a shared computer can switch', async () => {
    const user = await linkUser('reception');
    const { agent } = await signIn({ sub: user.sub });
    // sign out exactly as the existing sign-out test does, then:
    expect(hintOf((await agent.get('/v1/auth/oidc/start').expect(302)).headers.location)).toBeNull();
  });
  it('ignores a hint that is not a plain identifier', async () => {
    const started = await request(server).get('/v1/auth/oidc/start').set('Cookie', `${LOGIN_HINT_COOKIE}=${encodeURIComponent('a b<x>')}`).expect(302);
    expect(hintOf(started.headers.location)).toBeNull();
  });
});
```

- [ ] **Step 2: Run them. They should fail.**
  - Run: `npx vitest run apps/api/test/auth-oidc.test.ts`
  - Expected: the sign-in-path case gets `${APP_BASE}/sign-in`, the hint cases get `null` where a sub is expected, and `LOGIN_HINT_COOKIE` is not exported.

- [ ] **Step 3: Implement the interfaces above.**

- [ ] **Step 4: Run the file again, then the whole suite.**
  - Run: `npx vitest run apps/api/test/auth-oidc.test.ts`, then `npm test` and `npm run typecheck`.
  - Expected: all pass.

- [ ] **Step 5: Commit.**

```bash
git add apps/api/src/oidc.ts apps/api/src/auth.controller.ts apps/api/test/auth-oidc.test.ts
git commit -m "Remember the signed-in account as a login hint, and never return to the sign-in page after signing in"
```

### Task 2: Manager app: start sign-in automatically

**Files:**
- Create: `apps/manager-web/src/lib/sign-in-path.ts`. It holds pure functions and is safe for client components.
- Create: `apps/manager-web/src/app/sign-in/auto-sign-in.ts`. It holds the guard constants and the decision functions. A Next.js `route.ts` may export only route fields, so they cannot live there.
- Create: `apps/manager-web/src/app/sign-in/continue/route.ts`
- Modify: `apps/manager-web/src/app/sign-in/page.tsx`:
  - redirect when `shouldStartAutomatically`;
  - signed-out copy;
  - the `loop` refusal;
  - the button's `href` comes from `startPath(returnTo)`.
- Modify: `apps/manager-web/src/lib/session.tsx:86` and `apps/manager-web/src/lib/api.ts:39`. Each uses `signInPath(window.location)`.
- Modify: `apps/manager-web/src/components/shell.tsx:158` and `apps/manager-web/src/app/staff/page.tsx:47`. The fallback after sign-out becomes `SIGNED_OUT_PATH`.
- Test: `apps/manager-web/test/sign-in-flow.test.ts`

**Interfaces:**
- Consumes: the API's `GET /v1/auth/oidc/start?returnTo=` (reached as `/api/auth/oidc/start`), and Task 1's guarantee that a `/sign-in` return path becomes `/`.
- Produces, in `sign-in-path.ts`:
  - `signInPath(location: { pathname: string; search: string }): string` gives `/sign-in?returnTo=<encoded path+search>`, or plain `/sign-in` from `/`.
  - `startPath(returnTo?: string | null): string` gives `/api/auth/oidc/start`, adding `?returnTo=` only for a same-site path. It applies the same `/`, not `//`, no `\` and no newline rule as the API's `safeReturnPath`.
  - `SIGNED_OUT_PATH = '/sign-in?signed_out=1'`
- Produces, in `auto-sign-in.ts`:
  - `AUTO_SIGN_IN_COOKIE = 'stayops_auto_sign_in'`, `AUTO_SIGN_IN_LIMIT = 2` and `AUTO_SIGN_IN_WINDOW_S = 120`;
  - `nextAutoAttempt(cookie: string | undefined): number | null`. It returns `null` at the limit. A missing or non-numeric value counts as 0.
  - `shouldStartAutomatically(params: { mode: string; error?: string; signed_out?: string }): boolean`. It returns true only for mode `oidc` with neither of the other two.
- The route `GET(request: NextRequest)` does one of two things:
  - **Under the limit:** it returns 302 to `startPath(returnTo)`. It also sets the cookie to the new count, with `Max-Age=AUTO_SIGN_IN_WINDOW_S`, httpOnly, sameSite lax, `secure` when `STAYOPS_HTTPS === 'true'`, and path `/sign-in`.
  - **At the limit:** it returns 302 to `/sign-in?error=loop`, plus `&returnTo=` when one was given.
- New refusal copy, `REFUSALS.loop`: "Automatic sign-in did not finish. Please use the button below."
- Signed-out copy:
  - heading "You are signed out";
  - button "Sign in again".
- Leave the page's visuals as they are.

- [ ] **Step 1: Write the failing tests.**

```ts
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
    expect(nextAutoAttempt(undefined)).toBe(1);
    expect(nextAutoAttempt('1')).toBe(2);
    expect(nextAutoAttempt('2')).toBeNull();
    expect(nextAutoAttempt('junk')).toBe(1);
  });
});

describe('the continue route', () => {
  it('starts sign-in and counts the try', async () => {
    const res = await GET(new NextRequest('http://localhost:3000/sign-in/continue?returnTo=%2Frooms'));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`http://localhost:3000${START}?returnTo=%2Frooms`);
    expect(res.cookies.get(AUTO_SIGN_IN_COOKIE)?.value).toBe('1');
  });
  it('shows the button instead of looping', async () => {
    const res = await GET(new NextRequest('http://localhost:3000/sign-in/continue?returnTo=%2Frooms', { headers: { cookie: `${AUTO_SIGN_IN_COOKIE}=2` } }));
    expect(res.headers.get('location')).toBe('http://localhost:3000/sign-in?error=loop&returnTo=%2Frooms');
  });
});
```

- [ ] **Step 2: Run them. They should fail.**
  - Run: `npx vitest run apps/manager-web/test/sign-in-flow.test.ts`
  - Expected: it fails because the modules cannot be resolved.

- [ ] **Step 3: Implement the two modules and the route.**

- [ ] **Step 4: Change the call sites.**
  - **Page:** call `redirect()` from `next/navigation` to `/sign-in/continue` (with `?returnTo=` when given) when `shouldStartAutomatically({ mode, error, signed_out })`.
  - **401 handlers:** they use `signInPath(window.location)`.
  - **Sign-out sites:** they use `SIGNED_OUT_PATH`.
  - Leave the "Go to sign in" link in `session.tsx:112` as `/sign-in`. A person clicks it, and the guard bounds it.

- [ ] **Step 5: Run the file, then the suite, typecheck and the browser tests.**
  - Run: `npx vitest run apps/manager-web/test/sign-in-flow.test.ts`, then `npm test`, `npm run typecheck` and `npm run test:e2e`.
  - Expected: all pass. The e2e tests use simulated identity, which never auto-starts.

- [ ] **Step 6: Commit.**

```bash
git add apps/manager-web/src/lib/sign-in-path.ts apps/manager-web/src/app/sign-in apps/manager-web/src/lib/session.tsx apps/manager-web/src/lib/api.ts apps/manager-web/src/components/shell.tsx apps/manager-web/src/app/staff/page.tsx apps/manager-web/test/sign-in-flow.test.ts
git commit -m "Open the app straight through the identity provider, without a sign-in screen"
```

### Task 3: Google configuration and decision record

**Files:**
- Modify: `apps/api/src/config.ts:62`. `OIDC_MFA_ROLES=none` means no role needs MFA. Vercel will not store an empty value.
- Test: `apps/api/test/config.test.ts`
- Create: `docs/decisions/0010-google-sign-in.md`
- Modify:
  - `docs/SECRETS.md` (the OIDC row: Google values and the redirect URI);
  - `.env.example` (lines 33–44: a commented Google example, `OIDC_MFA_ROLES=none`);
  - `IMPLEMENTATION_STATUS.md` (any MFA or identity row: point to ADR 0010).

**Interfaces:**
- Produces: `OIDC_MFA_ROLES` takes `none`, which gives `[]`. `none` together with any role throws `OIDC_MFA_ROLES=none cannot be combined with roles`.

- [ ] **Step 1: Write the failing test.** Add it to `config.test.ts`. It uses that file's `production()` helper.

```ts
it('OIDC_MFA_ROLES=none lets every role sign in without MFA proof', () => {
  expect(loadApiEnvironment(production({ OIDC_MFA_ROLES: 'none' })).oidc?.mfaRoles).toEqual([]);
  expect(() => loadApiEnvironment(production({ OIDC_MFA_ROLES: 'none,owner' }))).toThrow('OIDC_MFA_ROLES=none cannot be combined with roles');
});
```

- [ ] **Step 2: Run it. It should fail.**
  - Run: `npx vitest run apps/api/test/config.test.ts`
  - Expected: it throws "OIDC_MFA_ROLES names unknown roles: none".

- [ ] **Step 3: Implement it.** Then write ADR 0010, with these sections:
  - **Context:** the client wants no sign-in step.
  - **Decision:**
    - Google is the direct provider, and the sign-in screen starts automatically.
    - The login-hint cookie stores the raw `sub`, not the email.
    - The loop guard allows 2 tries in 120 seconds.
    - Signed-out state.
  - **Deviation:** the TRD wants MFA for owner, manager and accountant. Google ID tokens carry no `amr`, so StayOps cannot prove MFA. `OIDC_MFA_ROLES=none`. Every linked person must turn on Google 2-Step Verification. StayOps can ask for it but cannot enforce it.
  - **Consequences:**
    - Every staff member needs a Google account.
    - A compromised Google account means StayOps access.
    - Google has no end-session endpoint, so StayOps sign-out leaves Google signed in.
  - **Rollback:** the steps in Task 6.

- [ ] **Step 4: Run the test, then the suite.**
  - Run: `npx vitest run apps/api/test/config.test.ts`, then `npm test`.
  - Expected: all pass.

- [ ] **Step 5: Commit.**

```bash
git add apps/api/src/config.ts apps/api/test/config.test.ts docs/decisions/0010-google-sign-in.md docs/SECRETS.md .env.example IMPLEMENTATION_STATUS.md
git commit -m "Use Google as the identity provider, and record why MFA is left to Google"
```

### Task 4: Ship the code while still on Auth0

The code is provider-neutral. After this deploy, production auto-redirects to Auth0 until Task 6 switches the provider.

- [ ] **Step 1:** `git push -u origin feat/google-sign-in`. Open a PR with the PR attribution line. Wait for CI to pass.
- [ ] **Step 2:** On the Vercel preview, which uses Auth0, check these:
  - Visiting `/` signed out lands on Auth0 with no StayOps page in between.
  - After sign-in you land on `/`.
  - Sign-out shows "You are signed out".
  - `/sign-in?error=failed` shows the refusal and does not move.
- [ ] **Step 3:** Ask the owner to merge, which deploys production. Then confirm production behaves as in Step 2.
- [ ] **Note (final review):** sign-out with Auth0 now returns to `/sign-in?signed_out=1`. Before the preview check, add `https://app.stayops.co.in/sign-in?signed_out=1` (and the preview's equivalent) to the Auth0 application's Allowed Logout URLs, with approval, or Auth0 refuses the logout redirect.

### Task 5: Prove Google end to end locally

- [ ] **Step 1:** Guide the user, in their browser, through Google Cloud project `stayops-identity`:
  - Go to APIs & Services, then Credentials, then Create OAuth client ID.
  - Choose Web application. Name it "StayOps local".
  - Add one redirect URI: `http://localhost:3000/api/auth/oidc/callback`.
- [ ] **Step 2:** The user pastes the client ID and secret into local `.env`. Also set:
  - `IDENTITY_PROVIDER=oidc`
  - `OIDC_ISSUER=https://accounts.google.com`
  - `APP_BASE_URL=http://localhost:3000`
  - `OIDC_MFA_ROLES=none`

  Nothing is echoed.
- [ ] **Step 3:** Run `npm run infra:up`, `npm run db:reset`, `npm run db:seed` and `npm run dev`. Open `http://localhost:3000/`.
  - Expected: it goes to Google, then to `/sign-in?error=not_linked`.
  - The API log has `Sign-in refused, not linked to any hotel: oidc|https://accounts.google.com|<sub>`. This confirms the issuer string.
- [ ] **Step 4:** Link that subject to a seeded owner against the local database:

  `npm run auth:link -- --email <seeded owner email> --issuer https://accounts.google.com --subject <sub>`

  Then open `/` again.
  - Expected: you land on the dashboard with no click.
- [ ] **Step 5:** Sign out.
  - Expected: "You are signed out".
  - "Sign in again" returns without Google's account chooser, because of the login hint.
- [ ] **Step 6:** Put `.env` back to `IDENTITY_PROVIDER=simulated`. Nothing to commit.

### Task 6: Cutover in production

Each step that changes production waits for the owner's "yes" in chat at that moment.

- [ ] **Step 1: Write the rollback record.** Create `E:\StayOps-private\auth0-rollback.md`, outside the repo. It holds no secrets:
  - Auth0 issuer `https://dev-ddk8udao3jbbpdus.us.auth0.com/`;
  - Auth0 client ID;
  - the `OIDC_MFA_*` values Vercel holds now;
  - both owners' current `external_subject`, from a read-only query on production.

  The Auth0 secret can be copied again from the Auth0 dashboard for as long as the tenant exists.
- [ ] **Step 2: Work out the owners' Google subjects.** An owner subject of the form `oidc|https://dev-ddk8udao3jbbpdus.us.auth0.com/|google-oauth2|<n>` gives `oidc|https://accounts.google.com|<n>`. Google's `sub` is the same for every client. Any other form waits for that owner's first refused sign-in in Step 6.
- [ ] **Step 3: Create the production client.** The user creates OAuth client "StayOps manager" in `stayops-identity`, with redirect URI `https://app.stayops.co.in/api/auth/oidc/callback`.
- [ ] **Step 4: Publish the consent screen.** In Google Auth Platform, under Audience, choose "Publish app", with the owner's approval. Branding is app name "StayOps" with no logo, so no verification is needed.
- [ ] **Step 5: Change production env and redeploy.** This needs approval. In stayops-api's Production env:
  - set `OIDC_ISSUER=https://accounts.google.com`;
  - set `OIDC_CLIENT_ID`;
  - set `OIDC_CLIENT_SECRET`, from the user's clipboard through stdin;
  - set `OIDC_MFA_ROLES=none`;
  - set `OIDC_SELECT_ACCOUNT=true` (added by the final review's fix pass);
  - remove `OIDC_MFA_ACR` and `OIDC_MFA_AMR`.

  Then redeploy stayops-api. Open sessions keep working, because sessions do not depend on the provider.
- [ ] **Step 6: Relink the owners.** This needs approval. For each owner, run:

  `npm run auth:link -- --email <owner email> --issuer https://accounts.google.com --subject <n>`

  Supply production's `DATABASE_ADMIN_URL` through the shell environment, never written to `.env` or printed. For an owner without a Step 2 subject, open `/` as them, read the refused subject from the stayops-api log, then link it.
- [ ] **Step 7: Verify.** Each owner opens app.stayops.co.in in a fresh browser and lands in the app.
  - **Expected:** `auth_sessions` gains a row with provider `oidc`, from a read-only query.
  - **Rollback:** restore the Step 1 values and the Auth0 secret, relink to the recorded subjects, then redeploy.
- [ ] **Step 8: Tell the hotel owner.** Ask them to turn on Google 2-Step Verification for hotelcitycrownnsk@gmail.com. Give them the message text to send. Do not send it.

### Task 7: Remove Auth0

Start this only after both owners have used Google sign-in on their own devices for at least one full working day.

- [ ] **Step 1: Repoint Preview.** This needs approval.
  - In stayops-api's Preview env, read `APP_BASE_URL`, which is not secret.
  - Add `<APP_BASE_URL>/api/auth/oidc/callback` to "StayOps manager".
  - Set Preview's `OIDC_*` to the production Google values, the same way as Task 6 Step 5.
- [ ] **Step 2: Confirm the deletions one by one.** Each one cannot be undone:
  - in Auth0, delete application "stayops";
  - delete tenant `dev-ddk8udao3jbbpdus` (Settings, then Advanced);
  - in Google Cloud, delete the OAuth client "StayOps Auth0 Google";
  - delete `E:\StayOps-private\auth0-rollback.md`.
- [ ] **Step 3: Clean the docs.** `git grep -il auth0 -- . ':!docs/source'` lists these files:
  - `CODEX_HANDOFF.md`
  - `deploy/README.md`
  - `deploy/init-env.sh`
  - `docs/beta/CLAUDE_TAKEOVER_HANDOFF.md`
  - `docs/production/BACKGROUND_JOBS.md`
  - `docs/production/DOMAINS.md`
  - `docs/production/FREE_HOSTING_PLAN.md`
  - `docs/production/READINESS.md`
  - `packages/seed/test/provision.test.ts`

  In each, replace current-state Auth0 instructions with Google. Leave dated history as written. Change only the test's sample issuer string, and only if it names Auth0 as the current provider. Then run `npm test`.
- [ ] **Step 4: Ship the cleanup.** Update `docs/HANDOFF.md`. Commit "Remove Auth0 from setup documents", then push and open a PR.
