import { describe, expect, it } from 'vitest';
import { ConfigurationError, loadConfig } from '../../../src/config/env.ts';
import { BASE_TEST_ENV } from '../../helpers/test-config.ts';

function issuesOf(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigurationError) return error.issues;
    throw error;
  }
  throw new Error('Expected the configuration to be rejected');
}

const PRODUCTION_ENV = {
  APP_ENV: 'production',
  DATABASE_URL: 'postgres://app@db.example.com:5432/app',
};

describe('loadConfig', () => {
  it('applies safe defaults for a minimal environment', () => {
    const config = loadConfig({ APP_ENV: 'local', DATABASE_URL: 'postgres://u@localhost/db' });

    expect(config.server).toEqual({
      host: '0.0.0.0',
      port: 3000,
      trustProxy: false,
      bodyLimitBytes: 1_048_576,
      shutdownTimeoutMs: 20_000,
    });
    expect(config.api).toEqual({ v1Prefix: '/api/v1', docsEnabled: true });
    expect(config.database.sslMode).toBe('verify-full');
    expect(config.database.poolMax).toBe(10);
    expect(config.security.cors.allowedOrigins).toEqual([]);
    expect(config.security.rateLimit).toEqual({ enabled: true, max: 300, windowMs: 60_000 });
  });

  it('returns a deeply immutable object', () => {
    const config = loadConfig(BASE_TEST_ENV);

    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.security.cors.allowedOrigins)).toBe(true);
    expect(() => {
      (config.server as { port: number }).port = 1;
    }).toThrow(TypeError);
  });

  it('treats empty variables as unset', () => {
    const config = loadConfig({ ...BASE_TEST_ENV, PORT: '', CORS_ALLOWED_ORIGINS: '  ' });
    expect(config.server.port).toBe(3000);
    expect(config.security.cors.allowedOrigins).toEqual([]);
  });

  it('parses lists, booleans and proxy hop counts', () => {
    const config = loadConfig({
      ...BASE_TEST_ENV,
      CORS_ALLOWED_ORIGINS: 'https://a.example.com, http://localhost:5173',
      RATE_LIMIT_ENABLED: 'false',
      TRUST_PROXY: '2',
    });
    expect(config.security.cors.allowedOrigins).toEqual([
      'https://a.example.com',
      'http://localhost:5173',
    ]);
    expect(config.security.rateLimit.enabled).toBe(false);
    expect(config.server.trustProxy).toBe(2);
  });

  it('requires APP_ENV and DATABASE_URL', () => {
    const issues = issuesOf({});
    expect(issues.some((issue) => issue.startsWith('APP_ENV:'))).toBe(true);
    expect(issues.some((issue) => issue.startsWith('DATABASE_URL:'))).toBe(true);
  });

  it.each([
    ['PORT', '70000'],
    ['PORT', 'abc'],
    ['RATE_LIMIT_ENABLED', 'yes'],
    ['LOG_LEVEL', 'verbose'],
    ['TRUST_PROXY', 'maybe'],
    ['API_V1_PREFIX', 'api/v1/'],
    ['DATABASE_URL', 'mysql://u@localhost/db'],
  ])('rejects invalid %s=%s', (name, value) => {
    expect(issuesOf({ ...BASE_TEST_ENV, [name]: value }).join('\n')).toContain(`${name}:`);
  });

  it.each(['*', 'https://app.example.com/', 'https://*.example.com', 'app.example.com'])(
    'rejects CORS origin %s',
    (origin) => {
      expect(issuesOf({ ...BASE_TEST_ENV, CORS_ALLOWED_ORIGINS: origin }).join()).toContain(
        'CORS_ALLOWED_ORIGINS:',
      );
    },
  );

  it('rejects sslmode inside DATABASE_URL so DATABASE_SSL_MODE cannot be bypassed', () => {
    const issues = issuesOf({
      ...BASE_TEST_ENV,
      DATABASE_URL: 'postgres://u@localhost/db?sslmode=disable',
    });
    expect(issues.join()).toContain('DATABASE_URL: must not contain "sslmode"');
  });

  it('never echoes values in error messages, since they may be secrets', () => {
    const secret = 'postgres://admin:S3cr3t-P4ss@db/app?sslmode=disable';
    const error = (() => {
      try {
        loadConfig({ ...BASE_TEST_ENV, DATABASE_URL: secret, PORT: 'S3cr3t-P4ss' });
      } catch (caught) {
        return caught as Error;
      }
      throw new Error('Expected the configuration to be rejected');
    })();
    expect(error.message).not.toContain('S3cr3t-P4ss');
  });

  describe('hardened environments (staging, production)', () => {
    it('turns API docs off unless explicitly enabled', () => {
      expect(loadConfig(PRODUCTION_ENV).api.docsEnabled).toBe(false);
      expect(loadConfig({ ...PRODUCTION_ENV, API_DOCS_ENABLED: 'true' }).api.docsEnabled).toBe(
        true,
      );
    });

    it.each([
      ['LOG_FORMAT', 'pretty'],
      ['DATABASE_SSL_MODE', 'require'],
      ['DATABASE_SSL_MODE', 'disable'],
      ['CORS_ALLOWED_ORIGINS', 'http://app.example.com'],
    ])('rejects %s=%s', (name, value) => {
      expect(issuesOf({ ...PRODUCTION_ENV, [name]: value }).join()).toContain(`${name}:`);
    });

    it('accepts a correct production configuration', () => {
      const config = loadConfig({
        ...PRODUCTION_ENV,
        APP_ENV: 'staging',
        CORS_ALLOWED_ORIGINS: 'https://app.example.com',
      });
      expect(config.app.environment).toBe('staging');
    });
  });
});
