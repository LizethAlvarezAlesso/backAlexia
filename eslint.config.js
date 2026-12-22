import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import boundaries from 'eslint-plugin-boundaries';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import { importX } from 'eslint-plugin-import-x';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * Architecture rules (enforced in the editor and in CI). See docs/architecture/overview.md.
 *
 *  Inside a module:   presentation ─┐
 *                     infrastructure ┴─> application ─> domain
 *  Between modules:   only through the other module's index.ts (its public interface).
 *  shared/:           never imports modules, plugins or bootstrap.
 *  domain/application: no framework or infrastructure libraries (see RESTRICTED_IN_CORE).
 */

const sameModule = { module: '{{ from.element.captured.module }}' };
const coreSharedAreas = { area: '(errors|domain|types|resilience|pagination)' };

/** Libraries that would couple business code to a framework or to infrastructure. */
const RESTRICTED_IN_CORE = [
  'fastify',
  'fastify-plugin',
  '@fastify/*',
  'typebox',
  'drizzle-orm',
  'drizzle-orm/*',
  'pg',
  'ioredis',
  'undici',
  'jose',
  'mssql',
  'tedious',
  'pino',
  '@azure/*',
  'firebase-admin',
  'firebase-admin/*',
  'powerbi-*',
];

export default tseslint.config(
  { ignores: ['dist', 'coverage', 'node_modules', 'drizzle'] },

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: globals.node,
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-import-type-side-effects': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-console': 'error',
      eqeqeq: ['error', 'always'],
    },
  },
  {
    files: ['**/*.js'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // Fastify plugins and route handlers are async by contract even when they do not await.
    files: ['src/plugins/**/*.ts', 'src/modules/*/presentation/**/*.ts'],
    rules: { '@typescript-eslint/require-await': 'off' },
  },

  // Dependency cycles anywhere in the source tree.
  {
    files: ['src/**/*.ts'],
    plugins: { 'import-x': importX },
    settings: {
      // Tells import-x how to parse the .ts files it follows while building the import graph.
      'import-x/extensions': importX.flatConfigs.typescript.settings['import-x/extensions'],
      'import-x/parsers': importX.flatConfigs.typescript.settings['import-x/parsers'],
      'import-x/resolver-next': [
        createTypeScriptImportResolver({
          project: './tsconfig.json',
        }),
      ],
    },
    rules: { 'import-x/no-cycle': 'error' },
  },

  // Layering and module boundaries.
  {
    files: ['src/**/*.ts'],
    plugins: { boundaries },
    settings: {
      'import/resolver': { typescript: { project: './tsconfig.json' } },
      'boundaries/elements': [
        { type: 'domain', pattern: 'src/modules/*/domain', capture: ['module'] },
        { type: 'application', pattern: 'src/modules/*/application', capture: ['module'] },
        { type: 'infrastructure', pattern: 'src/modules/*/infrastructure', capture: ['module'] },
        { type: 'presentation', pattern: 'src/modules/*/presentation', capture: ['module'] },
        { type: 'shared', pattern: 'src/shared/*', capture: ['area'] },
        { type: 'plugins', pattern: 'src/plugins' },
        { type: 'api', pattern: 'src/api' },
        { type: 'config', pattern: 'src/config' },
        { type: 'bootstrap', pattern: 'src/bootstrap' },
        // Declared after the layers: only files directly in a module root (its index.ts) or in
        // src/ itself (main.ts, app.ts, migrate.ts) fall into these two.
        { type: 'module-api', pattern: 'src/modules/*', capture: ['module'] },
        { type: 'entry', pattern: 'src' },
      ],
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          message:
            '{{ from.element.type }} must not depend on {{ to.element.type }}. See docs/architecture/overview.md#dependency-rules.',
          policies: [
            {
              from: { element: { type: 'module-api' } },
              allow: {
                to: {
                  element: {
                    types: ['domain', 'application', 'infrastructure', 'presentation'],
                    captured: sameModule,
                  },
                },
              },
            },
            {
              from: { element: { type: 'domain' } },
              allow: [
                { to: { element: { type: 'domain', captured: sameModule } } },
                {
                  to: { element: { type: 'shared', captured: { area: '(errors|domain|types)' } } },
                },
              ],
            },
            {
              from: { element: { type: 'application' } },
              allow: [
                { to: { element: { types: ['domain', 'application'], captured: sameModule } } },
                { to: { element: { type: 'module-api' } } },
                { to: { element: { type: 'shared', captured: coreSharedAreas } } },
              ],
            },
            {
              from: { element: { type: 'infrastructure' } },
              allow: [
                {
                  to: {
                    element: {
                      types: ['domain', 'application', 'infrastructure'],
                      captured: sameModule,
                    },
                  },
                },
                { to: { element: { types: ['module-api', 'shared', 'config'] } } },
              ],
            },
            {
              from: { element: { type: 'presentation' } },
              allow: [
                {
                  to: {
                    element: {
                      types: ['domain', 'application', 'presentation'],
                      captured: sameModule,
                    },
                  },
                },
                { to: { element: { types: ['module-api', 'shared', 'config'] } } },
              ],
            },
            {
              from: { element: { type: 'shared' } },
              allow: { to: { element: { types: ['shared', 'config'] } } },
            },
            {
              from: { element: { type: 'plugins' } },
              allow: { to: { element: { types: ['shared', 'config'] } } },
            },
            {
              from: { element: { type: 'api' } },
              allow: { to: { element: { types: ['module-api', 'shared', 'config'] } } },
            },
            {
              from: { element: { type: 'bootstrap' } },
              allow: {
                to: {
                  element: {
                    types: ['module-api', 'api', 'shared', 'config', 'bootstrap', 'entry'],
                  },
                },
              },
            },
            {
              from: { element: { type: 'entry' } },
              allow: {
                to: { element: { types: ['bootstrap', 'plugins', 'shared', 'config', 'entry'] } },
              },
            },
          ],
        },
      ],
    },
  },

  // The core of every module stays framework- and infrastructure-free.
  {
    files: [
      'src/modules/*/domain/**/*.ts',
      'src/modules/*/application/**/*.ts',
      'src/shared/domain/**/*.ts',
      'src/shared/errors/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: RESTRICTED_IN_CORE,
              message:
                'Domain and application code must not depend on frameworks or infrastructure. Define a port and implement it in infrastructure/.',
            },
          ],
        },
      ],
    },
  },

  // Only the configuration module reads the environment.
  {
    files: ['src/**/*.ts'],
    ignores: [
      'src/config/**',
      'src/main.ts',
      'src/worker.ts',
      'src/migrate.ts',
      'src/create-user.ts',
    ],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message: 'Read configuration from AppConfig instead.',
        },
      ],
    },
  },

  {
    files: ['tests/**/*.ts'],
    rules: {
      // Tests use non-null assertions on fixtures they just built.
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },

  prettier,
);
