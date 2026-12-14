import { loadConfig, type AppConfig } from '../../src/config/env.ts';

/** Minimal valid environment for tests. No real database is contacted unless a test does so. */
export const BASE_TEST_ENV: Readonly<Record<string, string>> = {
  APP_ENV: 'testing',
  APP_NAME: 'enterprise-platform-api-test',
  APP_VERSION: '0.0.0-test',
  DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/test',
  DATABASE_SSL_MODE: 'disable',
  LOG_LEVEL: 'silent',
};

export function buildTestConfig(overrides: Readonly<Record<string, string>> = {}): AppConfig {
  return loadConfig({ ...BASE_TEST_ENV, ...overrides });
}
