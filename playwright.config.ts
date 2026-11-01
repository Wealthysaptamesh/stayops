import { defineConfig, devices } from '@playwright/test';

/**
 * Runs against the local stack with seeded synthetic data: `npm run db:reset && npm run db:seed`, then `npm run dev`.
 * Tests change that data, so reseed for a clean run.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir: './test-results',
  use: { baseURL: 'http://localhost:3000', screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } }, testIgnore: /mobile\.spec/ },
    { name: 'mobile', use: { ...devices['Pixel 7'] }, testMatch: /mobile\.spec|screenshots\.spec/ },
  ],
});
