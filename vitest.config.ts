import { defineConfig } from 'vitest/config';
import { testDatabaseUrls } from './test-support/database-urls';

const urls = testDatabaseUrls();

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/api/test/**/*.test.ts', 'apps/worker/test/**/*.test.ts', 'apps/hotel-web/test/**/*.test.ts', 'apps/manager-web/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/.next/**'],
    globalSetup: ['./test-support/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: 'forks',
    env: {
      TEST_DATABASE_URL: urls.app,
      TEST_DATABASE_ADMIN_URL: urls.admin,
      // Not credentials: these sign nothing outside a test process, and the production checks would refuse them.
      SESSION_SECRET: 'test-session-secret',
      SIMULATOR_PAYMENT_SECRET: 'test-simulator-secret',
    },
  },
});
