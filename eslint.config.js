import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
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
  { files: ['src/**/*.{ts,tsx}'], ...reactHooks.configs.flat.recommended },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // azure-devops-extension-api: its types only (the widget contracts, #150). Its REST clients
      // default to an api-version Azure DevOps Server refuses, and it is a dev dependency.
      // The core rule counts type imports too: not even the REST clients' types.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'azure-devops-extension-api/*/*Client',
                'azure-devops-extension-api/Common',
                'azure-devops-extension-api/Common/*',
              ],
              message:
                'The REST clients of azure-devops-extension-api are not used: requests go through the wasm bridge.',
            },
          ],
        },
      ],
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['azure-devops-extension-api', 'azure-devops-extension-api/*'],
              allowTypeImports: true,
              message: 'Import only types from azure-devops-extension-api (`import type`).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/**/*.test.ts', 'src/domain/testData.ts'],
    rules: { '@typescript-eslint/no-non-null-assertion': 'off' },
  },
  { files: ['public/*.js'], languageOptions: { sourceType: 'script', globals: globals.browser } },
  { files: ['eslint.config.js', 'vite.config.ts'], languageOptions: { globals: globals.node } },
);
