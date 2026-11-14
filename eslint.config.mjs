import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/.next/**', '**/dist/**', 'test-results/**', 'playwright-report/**', 'packages/db/migrations/**', '**/next-env.d.ts', 'DIAMOND_LIVING_DELIVERABLES/**', 'apps/hotel-web/public/citycrown/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_' }],
      'no-console': 'off',
    },
  },
  {
    // Next.js and tooling files run in Node.
    files: ['**/*.config.{ts,mjs}'],
    languageOptions: { globals: { process: 'readonly' } },
  },
);
