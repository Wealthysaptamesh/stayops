import { expect, test } from '@playwright/test';
import { expectAccessible, expectNoHorizontalScroll, signIn } from './helpers';

test.describe('phone width', () => {
  test('T19 housekeeper works rooms with large buttons and sees no guest or money data', async ({ page }) => {
    await signIn(page, 'housekeeper');
    await page.goto('/staff');
    await expect(page.getByRole('heading', { name: 'My rooms' })).toBeVisible();
    await expect(page.getByText(/owes|₹|Balance/)).toHaveCount(0);
    const article = page.getByRole('article').first();
    await expect(article).toBeVisible();
    const button = article.getByRole('button', { name: /Start cleaning|Accept this room/ }).first();
    const box = await button.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    await expectNoHorizontalScroll(page, 'staff');
    await expectAccessible(page, 'staff');
  });

  test('housekeeper is sent to their own view, not a permission error', async ({ page }) => {
    await signIn(page, 'housekeeper');
    await page.goto('/today');
    await expect(page).toHaveURL(/\/staff/);
  });

  for (const path of ['/today', '/calendar', '/reservations', '/operations', '/finance/cash-desk', '/reports']) {
    test(`${path} fits a phone without sideways scrolling`, async ({ page }) => {
      await signIn(page, 'manager');
      await page.goto(path);
      await expect(page.locator('main h1').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      await expectNoHorizontalScroll(page, path);
    });
  }

  test('calendar becomes a readable agenda on a phone', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/calendar');
    await expect(page.getByRole('grid')).toBeHidden();
    await expect(page.getByRole('heading', { name: /Today/ }).first()).toBeVisible();
  });
});

test.describe('hotel website on a phone', () => {
  const site = 'http://localhost:3001';

  test('T16 books with analytics declined and shows a clear confirmation', async ({ page }) => {
    await page.goto(site);
    await expect(page.getByText('Demonstration site', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Decline' }).click();
    await expectNoHorizontalScroll(page, 'site home');
    await expectAccessible(page, 'site home');

    const events: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/events')) events.push(r.url());
    });

    await page.getByRole('button', { name: 'Check availability' }).click();
    await expect(page.getByRole('heading', { name: 'Available rooms' })).toBeVisible();
    await expectNoHorizontalScroll(page, 'site search');
    await expectAccessible(page, 'site search');
    await page.getByRole('button', { name: /^Select / }).first().click();

    await expect(page.getByRole('heading', { name: 'Your details' })).toBeVisible();
    await expect(page.getByText('Total')).toBeVisible();
    await page.getByLabel('Full name').fill('E2E Website Guest');
    await page.getByLabel('Mobile number').fill('+91 90000 33333');
    await page.getByLabel('Email').fill('e2e@example.test');
    await expectAccessible(page, 'site details');
    await page.getByRole('button', { name: 'Continue to payment' }).click();

    await expect(page.getByText('Simulated gateway')).toBeVisible();
    await expect(page.getByText(/Your room is held for/)).toBeVisible();
    await expectAccessible(page, 'site payment');
    await page.getByRole('button', { name: 'Simulate successful payment' }).click();

    await expect(page.getByRole('heading', { name: 'Your stay is confirmed' })).toBeVisible();
    await expect(page.getByText(/^SO-/)).toBeVisible();
    await expect(page.getByText('no stay will be provided', { exact: false }).first()).toBeVisible();
    expect(events).toEqual([]);
  });

  test('reaching the confirmation URL without paying does not confirm', async ({ page }) => {
    await page.goto(site);
    const declined = page.getByRole('button', { name: 'Decline' });
    if (await declined.isVisible()) await declined.click();
    await page.getByRole('button', { name: 'Check availability' }).click();
    await page.getByRole('button', { name: /^Select / }).first().click();
    await page.getByLabel('Full name').fill('E2E Unpaid');
    await page.getByLabel('Mobile number').fill('+91 90000 44444');
    await page.getByLabel('Email').fill('unpaid@example.test');
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await expect(page.getByText('Simulated gateway')).toBeVisible();
    const id = page.url().split('/').at(-1);
    await page.goto(`${site}/confirmation/${id}`);
    await expect(page.getByRole('heading', { name: 'Payment not received yet' })).toBeVisible();
  });

  test('a second hotel on its own host shows its own content', async ({ page }) => {
    await page.goto('http://neem.localhost:3001');
    await expect(page.getByRole('heading', { name: 'Neem Tree Residency', level: 1 })).toBeVisible();
    await expect(page.getByText('Saffron')).toHaveCount(0);
  });

  test('an unknown host gets a clear not-found page', async ({ page }) => {
    await page.goto('http://nowhere.localhost:3001');
    await expect(page.getByRole('heading', { name: 'This hotel site was not found' })).toBeVisible();
  });
});
