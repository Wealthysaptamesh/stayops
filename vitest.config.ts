import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/api/test/**/*.test.ts', 'apps/worker/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/.next/**'],
    globalSetup: ['./test-support/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: 'forks',
    env: {
      TEST_DATABASE_URL: 'postgres://stayops_app:REPLACE_ME@localhost:54329/stayops_test',
      TEST_DATABASE_ADMIN_URL: 'postgres://stayops_owner:REPLACE_ME@localhost:54329/stayops_test',
      SESSION_SECRET: 'test-session-secret',
      SIMULATOR_PAYMENT_SECRET: 'test-simulator-secret',
    },
  },
});
