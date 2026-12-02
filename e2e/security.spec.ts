import { expect, test, type Page } from '@playwright/test';
import { signIn } from './helpers';

const site = 'http://localhost:3001';
const staff = 'http://localhost:3000';

/** Server-rendered controls appear before React attaches to them, and input before that moment is lost. */
const hydrated = (page: Page, selector: string) => page.waitForFunction((s) => { const el = document.querySelector(s); return Boolean(el) && Object.keys(el as Element).some((k) => k.startsWith('__reactProps')); }, selector);

/** Records every page-level policy violation the browser reports. */
function watchViolations(page: Page): string[] {
  const seen: string[] = [];
  page.on('console', (message) => {
    if (/content security policy|refused to (execute|load|apply|connect)/i.test(message.text())) seen.push(message.text());
  });
  page.on('pageerror', (error) => {
    if (/content security policy/i.test(error.message)) seen.push(error.message);
  });
  return seen;
}

test.describe('content security policy', () => {
  for (const [name, url, needsStaff] of [
    ['guest home', `${site}/`, false],
    ['guest search', `${site}/search?checkIn=2027-02-15&checkOut=2027-02-17&adults=2&children=0`, false],
    ['staff sign-in', `${staff}/sign-in`, false],
    ['staff today', `${staff}/today`, true],
    ['staff calendar', `${staff}/calendar`, true],
    ['staff finance', `${staff}/finance/balances`, true],
  ] as Array<[string, string, boolean]>) {
    test(`${name} runs under a nonce policy with nothing blocked`, async ({ page }) => {
      if (needsStaff) await signIn(page, 'manager');
      const violations = watchViolations(page);
      const response = await page.goto(url);
      const policy = response?.headers()['content-security-policy'] ?? '';
      expect(policy).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
      expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("base-uri 'self'");
      expect(response?.headers()['x-frame-options']).toBe('DENY');
      expect(response?.headers()['x-content-type-options']).toBe('nosniff');
      expect(response?.headers()['referrer-policy']).toBe('strict-origin-when-cross-origin');
      await page.waitForLoadState('networkidle');
      expect(violations).toEqual([]);
    });
  }

  test('each page load gets its own nonce', async ({ page }) => {
    const nonceOf = async () => /'nonce-([^']+)'/.exec((await page.goto(`${site}/`))?.headers()['content-security-policy'] ?? '')?.[1];
    const first = await nonceOf();
    expect(first).toBeTruthy();
    expect(await nonceOf()).not.toBe(first);
  });

  test('a script that reaches the rendered page without the nonce does not run', async ({ page }) => {
    const violations = watchViolations(page);
    // What stored cross-site scripting looks like: markup in the HTML the server sends.
    await page.route(`${site}/`, async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace('</head>', '<script>window.__injected = true</script><script src="https://example.com/evil.js"></script></head>');
      await route.fulfill({ response, body });
    });
    await page.goto(`${site}/`);
    await expect(page.getByRole('button', { name: 'Check availability' })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __injected?: boolean }).__injected ?? false)).toBe(false);
    // One report for the inline script and one for the remote one. A page replayed through route.fulfill counts as
    // non-local to Chromium, so it cannot load its own chunks here. The tests above and below cover those running.
    expect(violations.filter((v) => /inline script/i.test(v))).toHaveLength(1);
    expect(violations.filter((v) => v.includes('example.com/evil.js'))).toHaveLength(1);
  });

  test('an inline event handler added to the page does not run', async ({ page }) => {
    await page.goto(`${site}/`);
    const ran = await page.evaluate(async () => {
      const holder = document.createElement('div');
      holder.innerHTML = '<img src="data:," onerror="window.__handler = true"><img src="/nope.png" onerror="window.__handler = true">';
      document.body.append(holder);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return (window as unknown as { __handler?: boolean }).__handler ?? false;
    });
    expect(ran).toBe(false);
  });

  test('a page cannot be framed by another site', async ({ page }) => {
    const response = await page.goto(`${staff}/sign-in`);
    expect(response?.headers()['x-frame-options']).toBe('DENY');
    expect(response?.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  test('the booking flow still works under the policy', async ({ page }) => {
    const violations = watchViolations(page);
    await page.goto(`${site}/search?checkIn=2027-02-15&checkOut=2027-02-17&adults=2&children=0`);
    await hydrated(page, 'main ul button');
    await page.getByRole('button', { name: 'Select room: Courtyard Standard' }).click();
    // A first visit on a cold development build has to compile the route.
    await expect(page).toHaveURL(/\/book\//, { timeout: 30_000 });
    await hydrated(page, 'main form button[type=submit]');
    await page.getByLabel('Full name').fill('Policy Check Guest');
    await page.getByLabel('Mobile number').fill('+91 90000 00040');
    await page.getByLabel('Email').fill('policy@example.com');
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await expect(page).toHaveURL(/\/pay\//, { timeout: 30_000 });
    await page.getByRole('button', { name: 'Simulate successful payment' }).click();
    await expect(page.getByRole('heading', { name: 'Your stay is confirmed' })).toBeVisible({ timeout: 30_000 });
    expect(violations).toEqual([]);
  });
});

test.describe('many hotels on one booking host', () => {
  const book = 'http://book.localhost:3001';

  test('each hotel answers at its own path, and the bare host names no hotel', async ({ page }) => {
    await page.goto(`${book}/saffron`);
    await expect(page.getByRole('link', { name: 'The Saffron Courtyard' })).toHaveAttribute('href', '/saffron');
    await page.goto(`${book}/neem`);
    await expect(page.getByRole('link', { name: 'Neem Tree Residency' })).toHaveAttribute('href', '/neem');
    await page.goto(`${book}/`);
    await expect(page.getByRole('heading', { name: 'This hotel site was not found' })).toBeVisible();
  });

  test('a guest books a whole stay without leaving the hotel’s path', async ({ page }) => {
    await page.goto(`${book}/saffron/search?checkIn=2027-02-20&checkOut=2027-02-22&adults=2&children=0`);
    await hydrated(page, 'main ul button');
    await page.getByRole('button', { name: 'Select room: Courtyard Standard' }).click();
    await expect(page).toHaveURL(new RegExp(`^${book}/saffron/book/`), { timeout: 30_000 });
    await hydrated(page, 'main form button[type=submit]');
    await page.getByLabel('Full name').fill('Path Check Guest');
    await page.getByLabel('Mobile number').fill('+91 90000 00041');
    await page.getByLabel('Email').fill('path@example.com');
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await expect(page).toHaveURL(new RegExp(`^${book}/saffron/pay/`), { timeout: 30_000 });
    await page.getByRole('button', { name: 'Simulate successful payment' }).click();
    await expect(page).toHaveURL(new RegExp(`^${book}/saffron/confirmation/`), { timeout: 30_000 });
    await expect(page.getByRole('heading', { name: 'Your stay is confirmed' })).toBeVisible({ timeout: 30_000 });
  });

  test('a booking made at one hotel’s path cannot be read at another’s, and a header cannot pick the hotel', async ({ page }) => {
    // Node cannot resolve *.localhost, the browser can, so these requests go from the page.
    await page.goto(`${book}/saffron`);
    const result = await page.evaluate(async () => {
      const json = (r: Response) => r.json();
      const search = await fetch('/saffron/api/public/search?checkIn=2027-02-24&checkOut=2027-02-25&adults=2&children=0').then(json);
      const offer = search.offers[0];
      const post = (path: string, body: unknown) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(json);
      const quote = await post('/saffron/api/public/quotes', { productId: offer.productId, ratePlanId: offer.ratePlanId, checkIn: '2027-02-24', checkOut: '2027-02-25', adults: 2, children: 0 });
      const booking = await post('/saffron/api/public/bookings', { quoteId: quote.id, guest: { fullName: 'Isolation Check Guest', phone: '+91 90000 00042', email: 'isolation@example.com' } });
      const status = (path: string, headers: Record<string, string> = {}) => fetch(path, { headers }).then((r) => r.status);
      const spoof = { 'x-site-address': 'book.localhost:3001/saffron', 'x-site-base': '/saffron' };
      return {
        own: await status(`/saffron/api/public/bookings/${booking.paymentIntentId}`),
        other: await status(`/neem/api/public/bookings/${booking.paymentIntentId}`),
        spoofed: await status(`/neem/api/public/bookings/${booking.paymentIntentId}`, spoof),
        spoofedSite: (await fetch('/neem/api/public/site', { headers: spoof }).then(json)).hotel.name,
      };
    });
    expect(result).toEqual({ own: 200, other: 404, spoofed: 404, spoofedSite: 'Neem Tree Residency' });
  });
});

test.describe('sessions in the browser', () => {
  test('the session cookie cannot be read by scripts', async ({ page, context }) => {
    await signIn(page, 'manager');
    await page.goto(`${staff}/today`);
    const cookie = (await context.cookies()).find((c) => c.name === 'stayops_session');
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe('Lax');
    expect(cookie?.path).toBe('/');
    expect(await page.evaluate(() => document.cookie)).not.toContain('stayops_session');
  });

  test('signing out ends the session, so a copied cookie is useless', async ({ page, context }) => {
    await signIn(page, 'manager');
    await page.goto(`${staff}/today`);
    const copied = (await context.cookies()).find((c) => c.name === 'stayops_session')?.value;
    expect(copied).toBeTruthy();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/sign-in/);
    const replay = await page.request.get(`${staff}/api/auth/session`, { headers: { Cookie: `stayops_session=${copied}` } });
    expect(replay.status()).toBe(401);
  });

  // Sign-in brings the person back to the page they were on, so the address carries it. See ADR 0010.
  test('a signed-out visitor to a staff page is taken to sign in', async ({ page }) => {
    for (const path of ['/', '/today', '/staff']) {
      await page.goto(`${staff}${path}`);
      await expect(page).toHaveURL((url) => url.origin === new URL(staff).origin && url.pathname === '/sign-in' && [null, '/today', '/staff'].includes(url.searchParams.get('returnTo')));
    }
  });

  test('a staff page with an ended session takes the person to sign in', async ({ page, context }) => {
    await context.addCookies([{ name: 'stayops_session', value: 'ended-session', url: staff }]);
    await page.goto(`${staff}/today`);
    await expect(page).toHaveURL(`${staff}/sign-in?returnTo=%2Ftoday`);
  });

  test('the development picker says what it is', async ({ page }) => {
    await page.goto(`${staff}/sign-in`);
    await expect(page.getByText('Development sign-in')).toBeVisible();
    await expect(page.getByText('Meera Joshi')).toBeVisible();
  });
});
