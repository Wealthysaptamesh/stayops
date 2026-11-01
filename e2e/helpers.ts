import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

export async function signIn(page: Page, subject: 'manager' | 'reception' | 'housekeeper' | 'revenue' | 'accountant' | 'owner' | 'neem-manager'): Promise<void> {
  const res = await page.request.post('http://localhost:3000/api/auth/dev-sign-in', { data: { subject: `demo:${subject}` }, headers: { Origin: 'http://localhost:3000' } });
  expect(res.ok()).toBeTruthy();
}

/** WCAG 2.2 A and AA rules. Serious and critical findings fail the test. */
export async function expectAccessible(page: Page, label: string): Promise<void> {
  // Next streams metadata, so after a client navigation the title lands just after the content.
  await expect(page).toHaveTitle(/.+/);
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const summary = serious.map((v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
  expect(summary, `${label} accessibility`).toEqual([]);
}

export async function expectNoHorizontalScroll(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `${label} should not scroll sideways`).toBeLessThanOrEqual(1);
}
