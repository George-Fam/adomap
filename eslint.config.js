import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'src-tauri/**',
      'target/**',
      'tools/**',
      '.claude/**',
      'node_modules/**',
      'dist/**',
      'src/api/generated/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ['src/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
    rules: { '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }] },
  },
  {
    files: ['src/**/*.test.ts', 'src/domain/testData.ts'],
    rules: { '@typescript-eslint/no-non-null-assertion': 'off' },
  },
  { files: ['public/*.js'], languageOptions: { sourceType: 'script', globals: globals.browser } },
  { files: ['eslint.config.js', 'vite.config.ts'], languageOptions: { globals: globals.node } },
);
