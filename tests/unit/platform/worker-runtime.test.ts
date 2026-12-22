import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { createPlatformSubscriptionRegistry } from '../../../src/bootstrap/event-subscriptions.ts';
import { createWorkerContainer } from '../../../src/bootstrap/worker-container.ts';
import { workerConfigIssues } from '../../../src/config/worker.ts';
import type { Claim } from '../../../src/modules/platform-events/application/ports/event-ports.ts';
import { createPinoEventProcessingLog } from '../../../src/modules/platform-events/infrastructure/pino-event-processing-log.ts';
import type { Transaction } from '../../../src/shared/database/serializable.ts';
import {
  transactionOf,
  TransactionScopeError,
  withTransactionScope,
} from '../../../src/shared/database/transaction-scope.ts';
import { buildTestConfig } from '../../helpers/test-config.ts';

describe('worker configuration', () => {
  it('has safe defaults that pass the worker checks', () => {
    const config = buildTestConfig();
    expect(config.worker).toEqual({
      pollIntervalMs: 2_000,
      batchSize: 20,
      concurrency: 4,
      leaseMs: 60_000,
      retryBaseMs: 1_000,
      retryMaxMs: 300_000,
      maxErrorBackoffMs: 60_000,
      purgeIntervalMs: 3_600_000,
      purgeBatchSize: 1_000,
    });
    expect(config.events).toEqual({ retentionProcessedDays: 30, retentionFailedDays: 90 });
    expect(workerConfigIssues(config)).toEqual([]);
  });

  it('reads every variable', () => {
    const config = buildTestConfig({
      WORKER_POLL_INTERVAL_MS: '500',
      WORKER_BATCH_SIZE: '50',
      WORKER_CONCURRENCY: '2',
      WORKER_LEASE_MS: '120000',
      WORKER_RETRY_BASE_MS: '200',
      WORKER_RETRY_MAX_MS: '2000',
      WORKER_MAX_ERROR_BACKOFF_MS: '5000',
      WORKER_PURGE_INTERVAL_MS: '60000',
      WORKER_PURGE_BATCH_SIZE: '10',
      EVENTS_RETENTION_PROCESSED_DAYS: '7',
      EVENTS_RETENTION_FAILED_DAYS: '14',
    });
    expect(config.worker.batchSize).toBe(50);
    expect(config.worker.leaseMs).toBe(120_000);
    expect(config.events.retentionFailedDays).toBe(14);
  });

  it('rejects out-of-range values like any other variable', () => {
    expect(() => buildTestConfig({ WORKER_BATCH_SIZE: '0' })).toThrow('WORKER_BATCH_SIZE');
    expect(() => buildTestConfig({ WORKER_LEASE_MS: '10' })).toThrow('WORKER_LEASE_MS');
  });

  it('relates the worker to the database settings without affecting the API', () => {
    // The API still starts with these values; only the worker refuses them.
    const config = buildTestConfig({
      WORKER_CONCURRENCY: '10',
      DATABASE_POOL_MAX: '10',
      DATABASE_STATEMENT_TIMEOUT_MS: '60000',
      WORKER_RETRY_BASE_MS: '5000',
      WORKER_RETRY_MAX_MS: '1000',
      EVENTS_RETENTION_PROCESSED_DAYS: '60',
      EVENTS_RETENTION_FAILED_DAYS: '30',
    });
    expect(workerConfigIssues(config).map((issue) => issue.split(':')[0])).toEqual([
      'WORKER_CONCURRENCY',
      'WORKER_LEASE_MS',
      'WORKER_RETRY_MAX_MS',
      'EVENTS_RETENTION_FAILED_DAYS',
    ]);
  });
});

describe('transaction scope', () => {
  it('opens the transaction only while the work runs', async () => {
    const tx = Object.create(null) as Transaction;
    let leaked: Parameters<typeof transactionOf>[0] | undefined;
    const result = await withTransactionScope(tx, (scope) => {
      leaked = scope;
      expect(transactionOf(scope)).toBe(tx);
      return Promise.resolve('done');
    });
    expect(result).toBe('done');
    expect(() => transactionOf(leaked!)).toThrow(TransactionScopeError);
  });

  it('closes the scope when the work fails', async () => {
    let leaked: Parameters<typeof transactionOf>[0] | undefined;
    await expect(
      withTransactionScope(Object.create(null) as Transaction, (scope) => {
        leaked = scope;
        return Promise.reject(new Error('rollback'));
      }),
    ).rejects.toThrow('rollback');
    expect(() => transactionOf(leaked!)).toThrow('The transaction scope is not open.');
  });

  it('rejects a scope that never came from a transaction', () => {
    expect(() => transactionOf({} as Parameters<typeof transactionOf>[0])).toThrow(
      TransactionScopeError,
    );
  });
});

describe('worker composition', () => {
  it('builds the transversal worker with the declared subscriptions and releases the pool', async () => {
    const container = createWorkerContainer({
      config: buildTestConfig(),
      logger: pino({ level: 'silent' }),
    });
    expect(container.consumerCodes).toEqual(['notifications.in_app']);
    await container.worker.stop();
    await expect(container.dispose()).resolves.toBeUndefined();
  });

  it('accepts test subscriptions and consumers, and refuses mismatches at startup', async () => {
    const subscriptions = [{ code: 'tests.echo', subscribesTo: ['tests.thing.happened'] }];
    const container = createWorkerContainer({
      config: buildTestConfig(),
      logger: pino({ level: 'silent' }),
      subscriptions,
      consumers: () => [{ ...subscriptions[0]!, handle: () => Promise.resolve() }],
    });
    expect(container.consumerCodes).toEqual(['tests.echo']);
    await container.dispose();

    expect(() =>
      createWorkerContainer({
        config: buildTestConfig(),
        logger: pino({ level: 'silent' }),
        subscriptions,
        consumers: () => [],
      }),
    ).toThrow('Subscriptions without a consumer: tests.echo.');
  });

  it('the platform registry fans the phase 1 events out to the in-app notifications', () => {
    const registry = createPlatformSubscriptionRegistry();
    expect(registry.consumerCodesFor('iam.user_roles.changed')).toEqual(['notifications.in_app']);
    expect(registry.consumerCodesFor('tests.nobody.listens')).toEqual([]);
  });
});

describe('worker processing log', () => {
  const claim: Claim = {
    consumptionId: 5,
    consumerCode: 'notifications.in_app',
    attempt: 2,
    maxAttempts: 8,
    lockToken: '00000000-0000-4000-8000-000000000000',
    event: {
      id: 9,
      type: 'iam.user_roles.changed',
      version: 1,
      aggregateType: 'auth.user',
      aggregateId: 3,
      payload: { email: 'person@example.com' },
      actorUserId: 1,
      requestId: null,
      occurredAt: new Date(0),
    },
  };

  function capture() {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
        done();
      },
    });
    return { log: createPinoEventProcessingLog(pino({ level: 'info' }, stream)), lines };
  }

  it('logs identifiers and outcomes, never payloads or lock tokens', async () => {
    const { log, lines } = capture();
    log.processed(claim, 12);
    log.retryScheduled(claim, 'TEMPORARY', new Date(1_000));
    log.failed(claim, 'INVALID_PAYLOAD');
    log.leaseLost(claim);
    log.leasesRecovered(2);
    log.purged(40);
    log.tickFailed(new Error('database down'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(lines.map((line) => line['msg'])).toEqual([
      'Event processed',
      'Event processing failed; retry scheduled',
      'Event processing failed for good',
      'Event lease lost; changes rolled back',
      'Expired event leases recovered',
      'Expired platform events purged',
      'Worker tick failed',
    ]);
    expect(lines[0]).toMatchObject({
      event_id: 9,
      event_type: 'iam.user_roles.changed',
      consumer: 'notifications.in_app',
      attempt: 2,
      duration_ms: 12,
    });
    expect(lines[1]).toMatchObject({
      error_code: 'TEMPORARY',
      retry_at: '1970-01-01T00:00:01.000Z',
    });
    const everything = JSON.stringify(lines);
    expect(everything).not.toContain('person@example.com');
    expect(everything).not.toContain(claim.lockToken);
  });
});
