import { expect, test } from '@playwright/test';
import { signIn } from './helpers';

test.describe('group blocks', () => {
  test('reception adds a guest to a block and the counts move', async ({ page }) => {
    await signIn(page, 'reception');
    await page.goto('/reservations/groups');
    await expect(page.getByRole('heading', { name: 'Sharma wedding party (synthetic)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Block rooms' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Add a guest' }).click();
    await page.getByLabel('Guest name').fill('Playwright Rao');
    await page.getByRole('button', { name: 'Add guest' }).click();
    await expect(page.getByRole('link', { name: 'Playwright Rao' })).toBeVisible();
  });
});

test.describe('attendance', () => {
  test('a housekeeper clocks in and out from their own screen', async ({ page }) => {
    await signIn(page, 'housekeeper');
    await page.goto('/staff');
    await page.getByRole('button', { name: 'Clock in' }).click();
    await expect(page.getByRole('button', { name: 'Clock out' })).toBeVisible();
    await expect(page.getByText(/^Clocked in since/)).toBeVisible();
  });

  test('a manager sees the sheet, with flags, and decides a correction', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/operations/staff');
    await expect(page.getByRole('table', { name: /attendance/i })).toBeVisible();
    await expect(page.getByText('Late').first()).toBeVisible();
    await expect(page.getByText('Left in a hurry and forgot to clock out')).toBeVisible();
    await page.getByRole('button', { name: 'Approve' }).first().click();
    await expect(page.getByText('Left in a hurry and forgot to clock out')).toHaveCount(0);
  });
});

test.describe('stock and purchases', () => {
  test('recording an issue changes the balance and explains itself in history', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/operations/stock');
    const row = page.getByRole('row', { name: /Bed sheet/ });
    await expect(row).toContainText('40 piece');
    await row.getByRole('button', { name: 'Record' }).click();
    await page.getByLabel(/Quantity/).fill('3');
    await page.getByRole('button', { name: 'Record', exact: true }).last().click();
    await expect(row).toContainText('37 piece');
    await row.getByRole('button', { name: 'History' }).click();
    await expect(page.getByText('Issued')).toBeVisible();
  });

  test('order, refused self-approval, approval by someone else, receipt and bill', async ({ page, browser }) => {
    await signIn(page, 'manager');
    await page.goto('/operations/purchases');
    await page.getByRole('button', { name: 'New order' }).click();
    await page.getByLabel('Quantity').fill('5');
    await page.getByLabel('Each (₹)').fill('100');
    await page.getByRole('button', { name: 'Send for approval' }).click();
    const row = page.getByRole('row', { name: /₹500/ }).first();
    await expect(row).toContainText('Awaiting approval');
    await row.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByText('Someone other than the requester must approve this order')).toBeVisible();

    const accountantContext = await browser.newContext();
    const accountant = await accountantContext.newPage();
    await signIn(accountant, 'accountant');
    await accountant.goto('/operations/purchases');
    await accountant.getByRole('row', { name: /₹500/ }).first().getByRole('button', { name: 'Approve' }).click();
    await expect(accountant.getByRole('row', { name: /₹500/ }).first()).toContainText('Approved');

    await page.reload();
    await page.getByRole('row', { name: /₹500/ }).first().getByRole('button', { name: 'Receive' }).click();
    await page.getByRole('button', { name: 'Record receipt' }).click();
    await expect(page.getByText('Receipts and bills that do not match')).toBeVisible();

    await accountant.goto('/finance/bills');
    await accountant.getByRole('button', { name: 'Record bill' }).click();
    await accountant.getByLabel('Supplier', { exact: true }).selectOption({ label: 'Rajasthan Linen Co (synthetic)' });
    await accountant.getByLabel('Against a purchase order').selectOption({ index: 1 });
    await accountant.getByLabel('Supplier invoice number').fill('RLC-1042');
    await accountant.getByLabel('Amount before tax (₹)').fill('500');
    await accountant.getByRole('button', { name: 'Record bill' }).last().click();
    await expect(accountant.getByText('This looks like a repeat')).toBeVisible();
    await accountant.getByLabel('Why this is not a duplicate').fill('Supplier reused the number, confirmed by phone');
    await accountant.getByRole('button', { name: 'Record bill' }).last().click();
    await expect(accountant.getByText('Repeated number').first()).toBeVisible();
    await accountantContext.close();
  });

  test('a cash bill payment asks for a shift, a bank one goes through', async ({ page }) => {
    await signIn(page, 'accountant');
    await page.goto('/finance/bills');
    const row = page.getByRole('row', { name: /Pink City Pest Control/ });
    await expect(row).toContainText('days late');
    await row.getByRole('button', { name: 'Pay' }).click();
    await page.getByLabel('Amount (₹)').fill('100');
    await page.getByLabel('Paid from').selectOption('cash');
    await page.getByRole('button', { name: 'Record payment' }).click();
    await expect(page.getByText('Open a cash shift before paying from cash')).toBeVisible();
    await page.getByLabel('Paid from').selectOption('bank');
    await page.getByRole('button', { name: 'Record payment' }).click();
    await expect(page.getByText('Open a cash shift before paying from cash')).toHaveCount(0);
  });
});

test.describe('settlements', () => {
  test('a settlement cannot be recorded until it adds up', async ({ page }) => {
    await signIn(page, 'accountant');
    await page.goto('/finance/settlements');
    await expect(page.getByText('SIM-REMIT-001')).toBeVisible();
    await page.getByRole('button', { name: 'Record settlement' }).click();
    await page.getByLabel(/^Name/).fill('Simulated OTA');
    await page.getByLabel('Remittance reference').fill('E2E-REMIT');
    const bills = page.getByRole('group', { name: 'Bills this pays' }).getByRole('checkbox');
    await expect(bills.first()).toBeVisible();
    await bills.first().check();
    const submit = page.getByRole('button', { name: 'Record settlement' }).last();
    await expect(submit).toBeDisabled();
    await expect(page.getByText(/not matched to a bill|more matched than received/)).toBeVisible();
    const amount = await page.getByRole('group', { name: 'Bills this pays' }).getByLabel('Amount (₹)').first().inputValue();
    await page.getByLabel('In the bank (₹)').fill(amount);
    await expect(page.getByText('Adds up')).toBeVisible();
    await submit.click();
    await expect(page.getByText('E2E-REMIT')).toBeVisible();
  });
});

test.describe('corrections on a bill', () => {
  test('a manager reverses a charge and the original stays visible', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/reservations?status=checked_in');
    await page.getByRole('table').getByRole('link').first().click();
    await page.getByRole('button', { name: 'Add charge' }).click();
    await page.getByLabel('What was it for').fill('Minibar by mistake');
    await page.getByLabel('Amount before tax (₹)').fill('250');
    await page.getByRole('button', { name: 'Post charge' }).click();
    await page.getByRole('button', { name: 'Correct Minibar by mistake' }).click();
    await page.getByLabel('Reason').fill('Wrong room');
    await page.getByRole('button', { name: 'Post correction' }).click();
    await expect(page.getByRole('cell', { name: 'Minibar by mistake', exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Reversal: Minibar by mistake' })).toBeVisible();
  });

  test('reception has no correction controls', async ({ page }) => {
    await signIn(page, 'reception');
    await page.goto('/reservations?status=checked_in');
    await page.getByRole('table').getByRole('link').first().click();
    await expect(page.getByRole('heading', { name: 'Bill' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Correct/ })).toHaveCount(0);
  });
});

test.describe('linked rooms', () => {
  test('Entire Property Only closes the sets and lifts cleanly, with reasons shown', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/settings/linked-rooms');
    await expect(page.getByText('Whole Terrace Floor').first()).toBeVisible();
    await page.getByRole('button', { name: 'Set dates' }).click();
    await page.getByLabel('Reason').fill('Terrace wedding enquiry');
    await page.getByRole('button', { name: 'Set dates' }).last().click();
    await expect(page.getByText('Whole Terrace Floor only')).toBeVisible();
    const closed = page.getByRole('listitem').filter({ hasText: 'Family Pair 401 and 402' }).last();
    await expect(closed).toContainText(/Closed/);
    await page.getByRole('button', { name: 'Reopen sales' }).click();
    await page.getByLabel('Reason').fill('Enquiry fell through');
    await page.getByRole('button', { name: 'Reopen sales' }).last().click();
    await expect(page.getByText('No dates are restricted.')).toBeVisible();
  });
});

test.describe('import', () => {
  const upload = (page: import('@playwright/test').Page, name: string, text: string) => page.getByLabel('CSV file').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });

  test('a bookings file shows every rejected row with a reason, then replays as nothing new', async ({ page }) => {
    const file = 'external_ref,guest_name,phone,email,room_type,rate_plan,check_in,check_out,adults,children,nightly_net,source\nE2E-1,Imported Guest,,,STD,BAR,2027-03-10,2027-03-11,2,0,3000,phone\nE2E-2,Bad Type,,,NOPE,BAR,2027-03-10,2027-03-11,2,0,3000,phone\n';
    await signIn(page, 'manager');
    await page.goto('/settings/import');
    await upload(page, 'bookings.csv', file);
    await page.getByRole('button', { name: 'Check this file' }).click();
    await expect(page.getByText(/Room type "NOPE" is not set up here/)).toBeVisible();
    await page.getByRole('button', { name: 'Import 1 rows' }).click();
    await expect(page.getByText('1 imported')).toBeVisible();
    await page.reload();
    await upload(page, 'bookings.csv', file);
    await page.getByRole('button', { name: 'Check this file' }).click();
    await expect(page.getByRole('cell', { name: /Already imported/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Nothing to import' })).toBeDisabled();
  });

  test('opening balances wait for a total that matches', async ({ page }) => {
    await signIn(page, 'accountant');
    await page.goto('/settings/import');
    await page.getByLabel('What is in it').selectOption('opening_balances');
    await upload(page, 'balances.csv', 'external_ref,payer_name,payer_type,amount,reference\nOB-E2E,Ravi Das,guest,800,Folio 991\n');
    await page.getByRole('button', { name: 'Check this file' }).click();
    const importButton = page.getByRole('button', { name: 'Import 1 rows' });
    await expect(importButton).toBeDisabled();
    await page.getByLabel(/Approved total/).fill('700');
    await importButton.click();
    await expect(page.getByText('The file does not add up to the approved total')).toBeVisible();
    await page.getByLabel(/Approved total/).fill('800');
    await importButton.click();
    await expect(page.getByText('1 imported')).toBeVisible();
  });

  test('an imported balance shows in the list and opens, with no stay to show', async ({ page }) => {
    await signIn(page, 'manager');
    await page.goto('/reservations?search=Ravi%20Das');
    const row = page.getByRole('row', { name: /Ravi Das/ });
    await expect(row).toContainText('Opening balance');
    await row.getByRole('link').first().click();
    await expect(page.getByRole('heading', { name: 'Ravi Das' })).toBeVisible();
    await expect(page.getByText('This is a balance brought over from the previous system')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Collect payment' })).toBeVisible();
  });
});

test.describe('roles reach only what they should', () => {
  test('an accountant reaches stock and purchases, and lands past the cleaning board', async ({ page }) => {
    await signIn(page, 'accountant');
    await page.goto('/operations');
    await expect(page).toHaveURL(/\/operations\/stock/);
    await expect(page.getByRole('link', { name: 'Housekeeping' })).toHaveCount(0);
  });

  test('a housekeeper sees no finance or purchasing', async ({ page }) => {
    await signIn(page, 'housekeeper');
    const res = await page.request.get('http://localhost:3000/api/auth/session');
    const session = (await res.json()) as { properties: Array<{ propertyId: string }> };
    const base = `http://localhost:3000/api/properties/${session.properties[0]!.propertyId}`;
    for (const path of ['payables', 'purchase-orders', 'settlements', 'attendance/sheet?from=2026-01-01&to=2026-01-02']) {
      expect((await page.request.get(`${base}/${path}`)).status(), path).toBe(403);
    }
  });
});
