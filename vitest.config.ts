import { defineConfig } from 'vitest/config';

/**
 * Two projects:
 *  - unit: no external processes; HTTP behaviour is exercised with app.inject().
 *  - integration: real PostgreSQL through Testcontainers (needs a Docker engine).
 */
export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Process entry points are exercised by the container smoke test, and persistence adapters
      // (SQL against a real PostgreSQL) by tests/integration, not by unit tests.
      exclude: [
        'src/main.ts',
        'src/worker.ts',
        'src/migrate.ts',
        'src/create-user.ts',
        'src/modules/*/infrastructure/persistence/**',
      ],
      reporter: ['text', 'html', 'lcov'],
      thresholds: { lines: 80, functions: 80, branches: 80, statements: 80 },
    },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          testTimeout: 60_000,
          hookTimeout: 180_000,
          // Containers are expensive: run integration files one after another.
          fileParallelism: false,
        },
      },
    ],
  },
});
