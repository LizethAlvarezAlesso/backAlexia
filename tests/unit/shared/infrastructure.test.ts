import { describe, expect, it, vi } from 'vitest';
import { runShutdownSteps } from '../../../src/bootstrap/shutdown.ts';
import { buildPoolConfig } from '../../../src/shared/database/postgres.ts';
import { buildLoggerOptions, REDACTED_PATHS } from '../../../src/shared/observability/logger.ts';
import { withTimeout } from '../../../src/shared/resilience/with-timeout.ts';
import { buildTestConfig } from '../../helpers/test-config.ts';

describe('withTimeout', () => {
  it('returns the result of an operation that finishes in time', async () => {
    await expect(
      withTimeout(
        () => Promise.resolve(42),
        50,
        () => new Error('late'),
      ),
    ).resolves.toBe(42);
  });

  it('rejects with the timeout error and aborts the operation', async () => {
    let signal: AbortSignal | undefined;
    const result = withTimeout(
      (received) => {
        signal = received;
        return new Promise(() => undefined);
      },
      10,
      () => new Error('late'),
    );

    await expect(result).rejects.toThrow('late');
    expect(signal?.aborted).toBe(true);
  });

  it('propagates the operation error', async () => {
    await expect(
      withTimeout(
        () => Promise.reject(new Error('failed')),
        50,
        () => new Error('late'),
      ),
    ).rejects.toThrow('failed');
  });
});

describe('buildPoolConfig', () => {
  const poolFor = (sslMode: string) =>
    buildPoolConfig({
      config: buildTestConfig({ DATABASE_SSL_MODE: sslMode, DATABASE_POOL_MAX: '7' }).database,
      applicationName: 'api',
    });

  it('verifies certificates with verify-full', () => {
    expect(poolFor('verify-full').ssl).toEqual({ rejectUnauthorized: true });
  });

  it('encrypts without verification with require', () => {
    expect(poolFor('require').ssl).toEqual({ rejectUnauthorized: false });
  });

  it('uses plain TCP with disable', () => {
    expect(poolFor('disable').ssl).toBe(false);
  });

  it('bounds connections, statements and idle transactions', () => {
    const pool = poolFor('disable');
    expect(pool).toMatchObject({
      max: 7,
      application_name: 'api',
      statement_timeout: 30_000,
      idle_in_transaction_session_timeout: 30_000,
      connectionTimeoutMillis: 10_000,
    });
  });
});

describe('logger options', () => {
  it('identifies the service and redacts credentials', () => {
    const options = buildLoggerOptions(buildTestConfig({ LOG_LEVEL: 'warn' }));

    expect(options.level).toBe('warn');
    expect(options.base).toEqual({
      service: 'enterprise-platform-api-test',
      version: '0.0.0-test',
      environment: 'testing',
    });
    expect(REDACTED_PATHS).toEqual(
      expect.arrayContaining(['req.headers.authorization', 'req.headers.cookie', '*.password']),
    );
    expect(options.transport).toBeUndefined();
  });

  it('uses the pretty transport only when asked to', () => {
    const options = buildLoggerOptions(buildTestConfig({ LOG_FORMAT: 'pretty' }));
    expect(options.transport).toMatchObject({ target: 'pino-pretty' });
  });
});

describe('runShutdownSteps', () => {
  it('runs every step in order even if one fails, and reports the failure', async () => {
    const order: string[] = [];
    const logger = { info: vi.fn(), error: vi.fn() };

    const succeeded = await runShutdownSteps(
      [
        {
          name: 'http-server',
          close: () => {
            order.push('http-server');
            return Promise.reject(new Error('already closed'));
          },
        },
        {
          name: 'database',
          close: () => {
            order.push('database');
            return Promise.resolve();
          },
        },
      ],
      logger,
    );

    expect(order).toEqual(['http-server', 'database']);
    expect(succeeded).toBe(false);
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it('succeeds when every step closes cleanly', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const succeeded = await runShutdownSteps(
      [{ name: 'database', close: () => Promise.resolve() }],
      logger,
    );
    expect(succeeded).toBe(true);
  });
});
