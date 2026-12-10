import { expect, test } from '@playwright/test';
import { expectAccessible, signIn } from './helpers';

test.describe('core operating loop', () => {
  test('book, check in, charge, collect, check out, clean, inspect', async ({ page }) => {
    const guest = `E2E Walkin ${Date.now()}`;
    await signIn(page, 'manager');
    await page.goto('/today');
    await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();

    await page.getByRole('button', { name: 'New booking' }).click();
    const drawer = page.getByRole('dialog', { name: 'New booking' });
    await expect(drawer).toBeVisible();
    await drawer.getByLabel('Room type or product').selectOption({ label: 'Terrace Room' });
    await expect(drawer.getByText(/Includes .* tax/)).toBeVisible();
    await drawer.getByLabel('Guest name').fill(guest);
    await drawer.getByLabel('Phone').fill('+91 90000 11111');
    await drawer.getByRole('button', { name: 'Create booking' }).click();

    await expect(page.getByRole('heading', { name: guest })).toBeVisible();
    await expect(page.getByText('Confirmed').first()).toBeVisible();

    await page.getByRole('button', { name: 'Check in' }).click();
    const checkIn = page.getByRole('dialog', { name: /Check in/ });
    await checkIn.getByRole('button', { name: 'Check in' }).click();
    await expect(page.getByText('In house').first()).toBeVisible();

    await page.getByRole('button', { name: 'Add charge' }).click();
    const charge = page.getByRole('dialog', { name: 'Add charge' });
    await charge.getByLabel('What was it for').fill('Laundry');
    await charge.getByLabel('Amount before tax').fill('500');
    await charge.getByRole('button', { name: 'Post charge' }).click();
    await expect(page.getByRole('cell', { name: 'Laundry', exact: true })).toBeVisible();

    // Checkout refuses until the balance is collected, then explains the amount.
    await page.getByRole('button', { name: 'Check out' }).click();
    const checkOut = page.getByRole('dialog', { name: /Check out/ });
    await expect(checkOut.getByText('Balance due', { exact: true })).toBeVisible();
    await expect(checkOut.getByRole('button', { name: 'Check out' })).toBeDisabled();
    await checkOut.getByRole('button', { name: 'Collect', exact: true }).click();

    const payment = page.getByRole('dialog', { name: 'Collect payment' });
    await expect(payment.getByLabel('Amount')).not.toHaveValue('');
    await payment.getByLabel('Amount').fill(await unpostedAwareAmount(page));
    await payment.getByLabel('Reference').fill('UTR-E2E');
    await payment.getByRole('button', { name: 'Record payment' }).click();
    await expect(page.getByRole('cell', { name: 'UTR-E2E' })).toBeVisible();

    await page.getByRole('button', { name: 'Check out' }).click();
    const finalOut = page.getByRole('dialog', { name: /Check out/ });
    await finalOut.getByRole('button', { name: 'Check out' }).click();
    await expect(page.getByText('Checked out').first()).toBeVisible();
    await expect(page.getByText(/Invoice/)).toBeVisible();
    await expect(page.getByText('Final. Corrections need a credit note.')).toBeVisible();

    const room = await page.locator('dd .tabular').first().textContent();

    await page.goto('/operations');
    const task = page.getByRole('listitem').filter({ hasText: `Room ${room}` }).first();
    await expect(task).toBeVisible();
    await task.getByRole('button', { name: 'Start cleaning' }).click();
    await page.getByRole('listitem').filter({ hasText: `Room ${room}` }).first().getByRole('button', { name: 'Mark clean' }).click();
    await page.getByRole('listitem').filter({ hasText: `Room ${room}` }).first().getByRole('button', { name: 'Inspected, ready' }).click();
    await expect(page.getByText(`Room ${room}`, { exact: true })).toHaveCount(0, { timeout: 15_000 });
  });

  test('an empty guest name is stopped in the form and focus goes to the field', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/reservations');
    await page.getByRole('button', { name: 'New booking' }).click();
    const drawer = page.getByRole('dialog', { name: 'New booking' });
    await drawer.getByLabel('Phone').fill('+91 90000 22222');
    await drawer.getByRole('button', { name: 'Create booking' }).click();
    await expect(drawer.getByLabel('Guest name')).toBeFocused();
    await expect(drawer.getByLabel('Phone')).toHaveValue('+91 90000 22222');
  });

  test('lost response then retry: the server processed it, the guest sees one booking and nothing typed is lost', async ({ page }) => {
    const guest = `E2E Retry ${Date.now()}`;
    await signIn(page, 'manager');
    await page.goto('/reservations');
    await page.getByRole('button', { name: 'New booking' }).click();
    const drawer = page.getByRole('dialog', { name: 'New booking' });
    await drawer.getByLabel('Check-in').fill(futureDate(40));
    await drawer.getByLabel('Check-out').fill(futureDate(41));
    await drawer.getByLabel('Guest name').fill(guest);

    let forwarded = 0;
    await page.route('**/api/properties/*/reservations', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      forwarded++;
      // The server does the work, then the connection drops before the browser hears back.
      await route.fetch();
      await route.abort('connectionreset');
    }, { times: 1 });

    await drawer.getByRole('button', { name: 'Create booking' }).click();
    await expect(drawer.getByText('The booking was not created')).toBeVisible();
    await expect(drawer.getByLabel('Guest name')).toHaveValue(guest);
    expect(forwarded).toBe(1);

    await drawer.getByRole('button', { name: 'Create booking' }).click();
    await expect(page.getByRole('heading', { name: guest })).toBeVisible();

    await page.goto(`/reservations?search=${encodeURIComponent(guest)}`);
    await expect(page.getByRole('link', { name: guest })).toHaveCount(1);
  });
});

function futureDate(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

/** The drawer suggests the posted balance. The room night posts at checkout, so collect the full previewed amount. */
async function unpostedAwareAmount(page: import('@playwright/test').Page): Promise<string> {
  const id = page.url().split('/').at(-1)?.split('?')[0];
  const sessionRes = await page.request.get('http://localhost:3000/api/auth/session');
  const session = await sessionRes.json();
  const propertyId = session.properties[0].propertyId;
  const res = await page.request.get(`http://localhost:3000/api/properties/${propertyId}/reservations/${id}/checkout-preview`);
  const preview = await res.json();
  return String(preview.balanceDueMinor / 100);
}

test.describe('calendar', () => {
  test('T19 keyboard booking without a pointer', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/calendar');
    const grid = page.getByRole('grid');
    await expect(grid).toBeVisible();
    await grid.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    // Move far enough ahead to find an empty cell on an empty row.
    for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expectAccessible(page, 'calendar');
  });

  test('counts physical rooms and shows a labelled source and status', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/calendar');
    await expect(page.getByRole('rowheader', { name: /^101/ })).toBeVisible();
    const firstBar = page.locator('[role=grid] button[title*="to"]').first();
    await expect(firstBar).toHaveAttribute('title', /(OTA|Website|Walk-in|Phone|WhatsApp|Corporate), (Confirmed|In house|Checked out)/);
    await expect(page.getByText('Room promised to guest')).toBeVisible();
  });
});

test.describe('bulk pricing', () => {
  test('previews exact changes, applies and undoes', async ({ page }) => {
    await signIn(page, 'revenue');
    await page.goto('/revenue');
    await expect(page.getByRole('heading', { name: 'Revenue' })).toBeVisible();
    await page.getByLabel(/Percent, use minus/).fill('5');
    await page.getByRole('button', { name: 'Preview changes' }).click();
    await expect(page.getByText(/prices will change/)).toBeVisible();
    await expect(page.getByRole('table', { name: 'Price changes to apply' })).toBeVisible();
    await page.getByRole('button', { name: /^Apply \d+ changes/ }).click();
    await expect(page.getByText(/prices changed/)).toBeVisible();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByText(/prices restored/)).toBeVisible();
  });

  test('labels suggestions as rules, not AI', async ({ page }) => {
    await signIn(page, 'revenue');
    await page.goto('/revenue');
    await expect(page.getByText('These are rules, not a trained AI model', { exact: false })).toBeVisible();
    await expect(page.getByText('Rule-based')).toBeVisible();
  });
});

test.describe('day close', () => {
  test('a manager cannot close past a failed check', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/finance/day-close');
    await expect(page.getByRole('heading', { name: 'Day close' })).toBeVisible();
    // Closing past a failed check is the owner's decision, so the manager gets no reason boxes.
    await expect(page.getByLabel(/^Reason to close/)).toHaveCount(0);
    if (await page.getByText('ask the owner', { exact: false }).count()) {
      await expect(page.getByRole('button', { name: /^Close \d/ })).toBeDisabled();
    }
  });

  test('shows checks, asks for reasons, closes and reports a reconciled snapshot', async ({ page }) => {
    await signIn(page, 'owner');
    await page.goto('/finance/day-close');
    await expect(page.getByRole('heading', { name: 'Day close' })).toBeVisible();
    const closeButton = page.getByRole('button', { name: /^Close \d/ });
    await expect(closeButton).toBeVisible();
    // A warning and each overdue item has its own box. Reasons need at least 10 characters.
    const reasons = page.getByLabel(/^Reason to close/);
    const count = await reasons.count();
    if (count > 0) {
      await expect(closeButton).toBeDisabled();
      for (let i = 0; i < count; i++) await reasons.nth(i).fill('E2E verification');
    }
    await expect(closeButton).toBeEnabled();
    await closeButton.click();
    await expect(page.getByText('Reconciled to ledger')).toBeVisible({ timeout: 45_000 });
    await expect(page.getByText('Saved as it was at close', { exact: false })).toBeVisible();
    await expectAccessible(page, 'day close');
  });
});

test.describe('role boundaries in the interface', () => {
  test('reception does not see revenue, reports or day close actions', async ({ page }) => {
    await signIn(page, 'reception');
    await page.goto('/today');
    const nav = page.getByRole('navigation', { name: 'Primary' });
    await expect(nav.getByRole('link', { name: 'Today' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Revenue' })).toHaveCount(0);
    await expect(nav.getByRole('link', { name: 'Reports' })).toHaveCount(0);
  });

  test('the second tenant sees only its own hotel', async ({ page }) => {
    await signIn(page, 'neem-manager');
    await page.goto('/today');
    await expect(page.getByText('Neem Tree Residency')).toBeVisible();
    await expect(page.getByText('Saffron')).toHaveCount(0);
    await page.goto('/reservations?search=Aarav');
    await expect(page.getByText('No reservations match that search')).toBeVisible();
  });
});

test.describe('accessibility of primary screens', () => {
  for (const path of ['/today', '/reservations', '/reservations/groups', '/revenue', '/operations', '/operations/staff', '/operations/stock', '/operations/purchases', '/operations/exceptions', '/finance/cash-desk', '/finance/balances', '/finance/settlements', '/finance/bills', '/finance/expenses', '/finance/ledger', '/reports', '/website', '/settings/channels', '/settings/linked-rooms', '/settings/import']) {
    test(`axe finds no serious issues on ${path}`, async ({ page }) => {
      await signIn(page, 'manager');
      await page.goto(path);
      await expect(page.locator('main h1').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      await expectAccessible(page, path);
    });
  }
});
