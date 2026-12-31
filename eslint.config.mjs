import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dist-sandbox/**',
      '**/coverage/**',
      '**/test-results/**',
      '**/playwright-report/**',
      '.worktrees/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    files: ['apps/api/src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'dmdb',
              message: 'Never statically import dmdb; load it dynamically via DmdbModuleLoader (ADR 0003 §5).',
            },
          ],
          patterns: [
            {
              regex: '^dmdb/',
              message: 'Never statically import dmdb; load it dynamically via DmdbModuleLoader (ADR 0003 §5).',
            },
            {
              group: [
                '../../identity/**',
                '../../system/**',
                '../../data/**',
                '../../models/**',
                '../../agent/**',
                '../../pages/**',
                '../../mcp/**',
                '../identity/**',
                '../system/**',
                '../data/**',
                '../models/**',
                '../agent/**',
                '../pages/**',
                '../mcp/**',
              ],
              message: 'apps/api/src/core must not import business modules; use inverted hooks or DI tokens.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/api/src/core/{config,database}/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../http/*', '**/core/http/*'],
              message: 'core/config and core/database must not depend on core/http; extract shared helpers to core/security.',
            },
            {
              group: [
                '../../identity/**',
                '../../system/**',
                '../../data/**',
                '../../models/**',
                '../../agent/**',
                '../../pages/**',
                '../../mcp/**',
                '../identity/**',
                '../system/**',
                '../data/**',
                '../models/**',
                '../agent/**',
                '../pages/**',
                '../mcp/**',
              ],
              message: 'apps/api/src/core must not import business modules; use inverted hooks or DI tokens.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/api/src/system/**/*.ts', 'apps/api/src/data/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'dmdb',
              message: 'Never statically import dmdb; load it dynamically via DmdbModuleLoader (ADR 0003 §5).',
            },
          ],
          patterns: [
            {
              group: ['**/identity/*', '!**/identity/index.js'],
              message: 'Import identity symbols through its barrel (identity/index.js), or move neutral helpers to core/.',
            },
            {
              regex: '^dmdb/',
              message: 'Never statically import dmdb; load it dynamically via DmdbModuleLoader (ADR 0003 §5).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/**/*.{ts,tsx,mts,cts}', 'packages/**/*.{ts,tsx,mts,cts}'],
    ignores: ['apps/api/src/system/**/*.ts', 'apps/api/src/data/**/*.ts', 'apps/api/src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'dmdb',
              message: 'Never statically import dmdb; load it dynamically via DmdbModuleLoader (ADR 0003 §5).',
            },
          ],
          patterns: [
            {
              regex: '^dmdb/',
              message: 'Never statically import dmdb; load it dynamically via DmdbModuleLoader (ADR 0003 §5).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/shared/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'dmdb',
              message: 'Never statically import dmdb; load it dynamically via DmdbModuleLoader (ADR 0003 §5).',
            },
          ],
          patterns: [
            {
              group: ['**/apps/**', '@abi/api', '@abi/api/*', '@abi/web', '@abi/web/*', '@abi/e2e', '@abi/e2e/*'],
              message: 'packages/shared must not depend on apps/*.',
            },
            {
              regex: '^dmdb/',
              message: 'Never statically import dmdb; load it dynamically via DmdbModuleLoader (ADR 0003 §5).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/api/src/**/*.ts'],
    ignores: [
      '**/*.spec.ts',
      'apps/api/src/core/config/**/*.ts',
      'apps/api/src/core/database/migrate-cli.ts',
      'apps/api/src/models/eval/cli.ts',
    ],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message: 'Read environment variables through APP_CONFIG (core/config/app-config.ts) instead of process.env.',
        },
      ],
    },
  },
  {
    files: ['apps/api/src/**/*.ts'],
    ignores: ['**/*.spec.ts', 'apps/api/src/core/database/pg-helpers.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'FunctionDeclaration[id.name=/^(toIsoString|escapeLikePattern)$/]',
          message: 'Import toIsoString / escapeLikePattern from core/database/pg-helpers.js instead of redeclaring them locally.',
        },
        {
          selector: 'TSParameterProperty[decorators.length>0]:has(Decorator[expression.callee.name="Optional"]):has(TSTypeReference[typeName.name="AuthorizationService"])',
          message: 'Never mark AuthorizationService @Optional() in production code; authorization must fail closed.',
        },
        {
          selector: 'BinaryExpression[operator=/^(===|!==)$/][left.operator="typeof"][left.argument.property.name=/^(hasResourceAccess|getEffectivePermissions)$/]',
          message: 'Never guard AuthorizationService methods with typeof ... === "function" fallbacks in production code.',
        },
      ],
    },
  },
  {
    files: [
      'apps/api/src/**/*.ts',
      'apps/web/src/**/*.{ts,tsx}',
      'packages/shared/src/**/*.ts',
    ],
    ignores: ['**/*.spec.{ts,tsx}', '**/*.test.{ts,tsx}'],
    rules: {
      'no-console': 'error',
    },
  },
  {
    files: [
      'apps/api/src/**/*.ts',
      'apps/web/src/**/*.{ts,tsx}',
      'packages/shared/src/**/*.ts',
    ],
    ignores: ['**/*.spec.{ts,tsx}', '**/*.test.{ts,tsx}', '**/i18n/resources.ts'],
    rules: {
      'max-lines': ['warn', { max: 500, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
);
