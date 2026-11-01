import { expect, test } from '@playwright/test';
import { signIn } from './helpers';

// Visual review aid. Writes screens to test-results/shots for a person to look at; asserts only that they rendered.
// caret: 'initial' stops Playwright injecting a style that the Next.js dev overlay reports as a hydration mismatch.
test.describe('@shots', () => {
  for (const path of ['today', 'calendar', 'reservations', 'revenue', 'operations', 'finance/day-close', 'finance/cash-desk', 'reports', 'website', 'settings/channels', 'reservations/groups', 'operations/staff', 'operations/stock', 'operations/purchases', 'finance/bills', 'finance/settlements', 'settings/import', 'settings/linked-rooms']) {
    test(`capture ${path}`, async ({ page }, info) => {
      await signIn(page, 'manager');
      await page.goto(`/${path}`);
      await expect(page.locator('main h1').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      await page.screenshot({ path: `playwright-shots/${info.project.name}-${path.replace('/', '-')}.png`, caret: 'initial' });
    });
  }

  test('capture reservation detail', async ({ page }, info) => {
    await signIn(page, 'manager');
    await page.goto('/reservations?status=checked_in');
    const link = page.locator('main table a[href^="/reservations/"]:visible, main ul a[href^="/reservations/"]:visible').first();
    await link.click();
    await expect(page.getByRole('heading', { name: 'Nightly schedule' })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await page.screenshot({ path: `playwright-shots/${info.project.name}-reservation.png`, fullPage: true, caret: 'initial' });
  });

  test('capture hotel site', async ({ page }, info) => {
    await page.goto('http://localhost:3001');
    const decline = page.getByRole('button', { name: 'Decline' });
    if (await decline.isVisible()) await decline.click();
    await page.screenshot({ path: `playwright-shots/${info.project.name}-site-home.png`, fullPage: true, caret: 'initial' });
    await page.getByRole('button', { name: 'Check availability' }).click();
    await expect(page.getByRole('heading', { name: 'Available rooms' })).toBeVisible();
    await page.screenshot({ path: `playwright-shots/${info.project.name}-site-search.png`, fullPage: true, caret: 'initial' });
  });
});
