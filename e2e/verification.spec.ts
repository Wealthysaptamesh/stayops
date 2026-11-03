import { expect, test, type Page } from '@playwright/test';
import { expectAccessible, signIn } from './helpers';

/** Regressions from the end-to-end verification of 2 November 2026. See docs/VERIFICATION.md. */
const site = 'http://localhost:3001';
const CHECK_IN = '2027-01-18';
const CHECK_OUT = '2027-01-20';
const stay = `checkIn=${CHECK_IN}&checkOut=${CHECK_OUT}&adults=2&children=0`;

const courtyardLeft = async (page: Page): Promise<number> => {
  const res = await page.request.get(`${site}/api/public/search?${stay}`);
  const { offers } = (await res.json()) as { offers: Array<{ name: string; available: number }> };
  return offers.find((o) => o.name === 'Courtyard Standard')?.available ?? 0;
};

async function fillGuest(page: Page, name: string): Promise<void> {
  await page.goto(`${site}/search?${stay}`);
  await page.getByRole('button', { name: 'Select room: Courtyard Standard' }).click();
  await expect(page).toHaveURL(/\/book\//);
  await page.getByLabel('Full name').fill(name);
  await page.getByLabel('Mobile number').fill('+91 90000 00020');
  await page.getByLabel('Email').fill('verify@example.com');
}

async function bookOnline(page: Page, name: string): Promise<{ code: string; confirmation: string }> {
  await fillGuest(page, name);
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page).toHaveURL(/\/pay\//);
  await page.getByRole('button', { name: 'Simulate successful payment' }).click();
  await expect(page.getByRole('heading', { name: 'Your stay is confirmed' })).toBeVisible();
  const code = await page.getByText(/^SO-/).innerText();
  return { code, confirmation: page.url() };
}

test.describe('guest website', () => {
  test('a search link with nonsense in it still shows a usable page', async ({ page }) => {
    await page.goto(`${site}/search?checkIn=abc&checkOut=def&adults=x&children=y`);
    await expect(page.getByRole('alert').filter({ hasText: 'Those dates are not valid' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Check availability' })).toBeEnabled();
    await page.goto(`${site}/search?checkIn=2026-13-45&checkOut=2026-13-47&adults=2&children=0`);
    await expect(page.getByRole('alert').filter({ hasText: 'Those dates are not valid' })).toBeVisible();
  });

  test('a double click on continue holds one room', async ({ page }) => {
    const before = await courtyardLeft(page);
    await fillGuest(page, 'Double Click Guest');
    await page.getByRole('button', { name: 'Continue to payment' }).dblclick();
    await expect(page).toHaveURL(/\/pay\//);
    expect(await courtyardLeft(page)).toBe(before - 1);
  });

  test('going back and submitting again continues the same payment', async ({ page }) => {
    const before = await courtyardLeft(page);
    await fillGuest(page, 'Back Button Guest');
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await expect(page).toHaveURL(/\/pay\//);
    const first = page.url();
    await page.goBack();
    await expect(page).toHaveURL(/\/book\//);
    await page.getByLabel('Full name').fill('Back Button Guest');
    await page.getByLabel('Mobile number').fill('+91 90000 00020');
    await page.getByLabel('Email').fill('corrected@example.com');
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await expect(page).toHaveURL(first);
    expect(await courtyardLeft(page)).toBe(before - 1);
  });
});

test.describe('guest and desk agree', () => {
  test('a stay cancelled at the desk stops reading as confirmed to the guest', async ({ page }) => {
    const { code, confirmation } = await bookOnline(page, 'Cancelled By Desk');
    await signIn(page, 'manager');
    await page.goto(`/reservations?search=${code}`);
    await page.getByRole('link', { name: 'Cancelled By Desk' }).first().click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('dialog').getByLabel('Reason').fill('Guest called to cancel');
    await page.getByRole('button', { name: 'Cancel reservation' }).click();
    await expect(page.getByText(/credit to settle/)).toBeVisible();

    await page.goto(confirmation);
    await expect(page.getByRole('heading', { name: 'This booking was cancelled' })).toBeVisible();
    await expect(page.getByText('Your stay is confirmed')).toHaveCount(0);
    await expect(page.getByText(code)).toBeVisible();
    await expectAccessible(page, 'cancelled booking');
  });

  test('a change at the desk shows in history, and the extra night shows as owed', async ({ page }) => {
    const { code } = await bookOnline(page, 'Extended By Desk');
    await signIn(page, 'manager');
    await page.goto(`/reservations?search=${code}`);
    await page.getByRole('link', { name: 'Extended By Desk' }).first().click();
    await expect(page.getByText('Paid up')).toBeVisible();
    await page.getByRole('button', { name: 'Change stay' }).click();
    await page.getByRole('dialog').getByLabel('Check-out').fill('2027-01-21');
    await page.getByRole('button', { name: 'Save change' }).click();
    await expect(page.getByText('reservation move')).toBeVisible();
    await expect(page.getByText(/still to pay/)).toBeVisible();
    await page.reload();
    await expect(page.getByText('reservation move')).toBeVisible();
    await expect(page.getByText(/still to pay/)).toBeVisible();
  });
});
