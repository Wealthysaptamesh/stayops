import { expect, test } from '@playwright/test';
import { signIn } from './helpers';

/** A manager can set a booking's price a night by hand at the desk; reception books at the rate card. */
const rupees = (text: string) => Number((/₹([\d,]+\.\d\d)/.exec(text)?.[1] ?? 'NaN').replace(/,/g, ''));

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

test.describe('a booking price set by hand', () => {
  test('a manager books at their own price, and the guest owes exactly what the drawer showed', async ({ page }) => {
    const guest = `Custom Price ${Date.now()}`;
    await signIn(page, 'manager');
    await page.goto('/today');
    await page.getByRole('button', { name: 'New booking' }).click();
    const drawer = page.getByRole('dialog', { name: 'New booking' });
    await expect(drawer.getByText(/Includes .* tax/)).toBeVisible();
    // Other browser tests fill tonight's rooms. Sixty days out is free, and a price set by hand needs no rate card there.
    const checkIn = addDays(await drawer.getByLabel('Check-in').inputValue(), 60);
    await drawer.getByLabel('Check-in').fill(checkIn);
    await drawer.getByLabel('Check-out').fill(addDays(checkIn, 1));

    await drawer.getByLabel('Your price a night (₹)').fill('1234');
    await expect(drawer.getByText('Your price, ₹1,234.00 a night.', { exact: false })).toBeVisible();
    const total = rupees(await drawer.locator('[aria-live="polite"] .tabular.text-base').innerText());
    // One night at ₹1,234 plus the hotel's tax: at least the price, and not the rate card.
    expect(total).toBeGreaterThanOrEqual(1234);

    await drawer.getByLabel('Your price a night (₹)').fill('abc');
    await expect(drawer.getByText('Enter an amount, for example 1500')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create booking' })).toBeDisabled();
    await drawer.getByLabel('Your price a night (₹)').fill('1234');

    await drawer.getByLabel('Guest name').fill(guest);
    await page.getByRole('button', { name: 'Create booking' }).click();
    await expect(page.getByRole('heading', { name: guest })).toBeVisible();

    await page.getByRole('button', { name: 'Collect payment' }).click();
    const payment = page.getByRole('dialog', { name: 'Collect payment' });
    expect(rupees(await payment.getByText(/^Still to pay ₹/).innerText())).toBe(total);
  });

  test('reception does not see the price field', async ({ page }) => {
    await signIn(page, 'reception');
    await page.goto('/today');
    await page.getByRole('button', { name: 'New booking' }).click();
    const drawer = page.getByRole('dialog', { name: 'New booking' });
    await expect(drawer.getByText(/Includes .* tax/)).toBeVisible();
    await expect(drawer.getByLabel('Your price a night (₹)')).toHaveCount(0);
  });
});
