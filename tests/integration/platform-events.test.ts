import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDomainEventPublisher,
  createPlatformSubscriptionRegistry,
} from '../../src/bootstrap/event-subscriptions.ts';
import { createWorkerContainer } from '../../src/bootstrap/worker-container.ts';
import type { AppConfig } from '../../src/config/env.ts';
import {
  createEventDispatcher,
  createPostgresEventConsumptionRepository,
  EventHandlingError,
  InvalidDomainEventError,
  type EventConsumer,
  type EventProcessingLog,
  type StoredEvent,
} from '../../src/modules/platform-events/index.ts';
import { runMigrations } from '../../src/shared/database/migrator.ts';
import {
  createPostgresConnection,
  type PostgresConnection,
} from '../../src/shared/database/postgres.ts';
import { OUTBOX_EVENT_IMMUTABLE, pgErrorCode } from '../../src/shared/database/serializable.ts';
import {
  transactionOf,
  withTransactionScope,
} from '../../src/shared/database/transaction-scope.ts';
import type { DomainEvent, TransactionScope } from '../../src/shared/domain/domain-event.ts';
import { buildTestConfig } from '../helpers/test-config.ts';
import { startTestDatabase, type TestDatabase } from '../helpers/test-database.ts';

/**
 * Platform events and worker against a real PostgreSQL (ADR-016/017): transactional publication,
 * idempotency, leases, concurrency between workers, retries and retention.
 */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const silentLogger = pino({ level: 'silent' });
const CONSUMER = 'tests.effects';
const EVENT_TYPE = 'tests.thing.happened';
const SUBSCRIPTIONS = [{ code: CONSUMER, subscribesTo: [EVENT_TYPE] }];
/** Effects table of the test consumer; lives in the events schema so cleanup drops it. */
const EFFECTS = 'events.test_effects';

let database: TestDatabase;
let config: AppConfig;
let connection: PostgresConnection;
let sqlClient: pg.Pool;

const registry = createPlatformSubscriptionRegistry(SUBSCRIPTIONS);
const publisher = createDomainEventPublisher(registry);

const silentLog: EventProcessingLog = {
  leasesRecovered: () => undefined,
  processed: () => undefined,
  retryScheduled: () => undefined,
  failed: () => undefined,
  leaseLost: () => undefined,
  purged: () => undefined,
  tickFailed: () => undefined,
};

const event = (key: string, payload: Record<string, unknown> = {}): DomainEvent => ({
  type: EVENT_TYPE,
  version: 1,
  aggregateType: 'tests.thing',
  aggregateId: 1,
  idempotencyKey: key,
  payload,
  actorUserId: null,
  requestId: randomUUID(),
});

/** Publishes inside a producer transaction that also writes a business row. */
async function publishWithBusinessChange(events: readonly DomainEvent[], fail = false) {
  await connection.db.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO events.test_business (note) VALUES ('change')`);
    await withTransactionScope(tx, (scope) => publisher.publish(scope, events));
    if (fail) throw new Error('business rule broken');
  });
}

/** Idempotent consumer: one effect row per event, whatever the number of deliveries. */
function effectsConsumer(calls: number[] = []): EventConsumer {
  return {
    ...SUBSCRIPTIONS[0]!,
    async handle(stored: StoredEvent, scope: TransactionScope) {
      calls.push(stored.id);
      await transactionOf(scope).execute(sql`
        INSERT INTO events.test_effects (event_id) VALUES (${stored.id})
        ON CONFLICT (event_id) DO NOTHING
      `);
    },
  };
}

function dispatcherWith(consumer: EventConsumer, overrides: { batchSize?: number } = {}) {
  return createEventDispatcher({
    repository: createPostgresEventConsumptionRepository(connection.db),
    consumers: [consumer],
    settings: {
      batchSize: overrides.batchSize ?? 50,
      concurrency: 4,
      leaseMs: 60_000,
      retryBaseMs: 1_000,
      retryMaxMs: 60_000,
    },
    clock: { now: () => new Date() },
    random: () => 0,
    newLockToken: randomUUID,
    log: silentLog,
  });
}

async function count(table: string, where = 'true'): Promise<number> {
  const result = await sqlClient.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
  );
  return result.rows[0]!.n;
}

beforeAll(async () => {
  database = await startTestDatabase();
  config = buildTestConfig({ DATABASE_URL: database.url, DATABASE_POOL_MAX: '12' });
  await runMigrations({
    config: config.database,
    migrationsFolder: MIGRATIONS_FOLDER,
    logger: silentLogger,
  });
  connection = createPostgresConnection({
    config: config.database,
    applicationName: 'platform-events-test',
    logger: silentLogger,
  });
  sqlClient = new pg.Pool({ connectionString: database.url });
  await sqlClient.query(`
    CREATE TABLE events.test_business (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, note text);
    CREATE TABLE ${EFFECTS} (event_id integer PRIMARY KEY);
  `);
});

afterAll(async () => {
  await sqlClient.query(`DROP TABLE IF EXISTS ${EFFECTS}, events.test_business`);
  await sqlClient.end();
  await connection.close();
  await database.stop();
});

beforeEach(async () => {
  await sqlClient.query(
    `TRUNCATE events.outbox_events, events.event_consumptions, ${EFFECTS}, events.test_business CASCADE`,
  );
});

describe('transactional publication', () => {
  it('stores the event and one consumption per subscriber with the business change', async () => {
    await publishWithBusinessChange([event('k-1', { thingId: 1 })]);
    const stored = await sqlClient.query<{
      event_type: string;
      payload: unknown;
      request_id: string | null;
    }>('SELECT event_type, payload, request_id FROM events.outbox_events');
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]).toMatchObject({ event_type: EVENT_TYPE, payload: { thingId: 1 } });
    expect(stored.rows[0]?.request_id).toMatch(/^[0-9a-f-]{36}$/);
    const consumptions = await sqlClient.query<{ consumer_code: string; status: string }>(
      'SELECT consumer_code, status FROM events.event_consumptions',
    );
    expect(consumptions.rows).toEqual([{ consumer_code: CONSUMER, status: 'PENDING' }]);
  });

  it('stores nothing when the business transaction rolls back', async () => {
    await expect(publishWithBusinessChange([event('k-1')], true)).rejects.toThrow(
      'business rule broken',
    );
    expect(await count('events.outbox_events')).toBe(0);
    expect(await count('events.event_consumptions')).toBe(0);
    expect(await count('events.test_business')).toBe(0);
  });

  it('absorbs producer retries through the idempotency key', async () => {
    await publishWithBusinessChange([event('same-key')]);
    await publishWithBusinessChange([event('same-key'), event('same-key')]);
    expect(await count('events.outbox_events')).toBe(1);
    expect(await count('events.event_consumptions')).toBe(1);
  });

  it('stores an event nobody observes without consumptions', async () => {
    await publishWithBusinessChange([{ ...event('k-1'), type: 'tests.nobody.listens' }]);
    expect(await count('events.outbox_events')).toBe(1);
    expect(await count('events.event_consumptions')).toBe(0);
  });

  it('rejects a malformed event before writing anything', async () => {
    await expect(
      publishWithBusinessChange([event('ok'), { ...event('bad'), type: 'Not A Type' }]),
    ).rejects.toThrow(InvalidDomainEventError);
    expect(await count('events.outbox_events')).toBe(0);
  });

  it('cannot publish outside an open transaction', async () => {
    let leaked: TransactionScope | undefined;
    await connection.db.transaction((tx) =>
      withTransactionScope(tx, (scope) => {
        leaked = scope;
        return Promise.resolve();
      }),
    );
    await expect(publisher.publish(leaked!, [event('late')])).rejects.toThrow(
      'The transaction scope is not open.',
    );
  });

  it('keeps events immutable and enforces the consumption invariants', async () => {
    await publishWithBusinessChange([event('k-1')]);
    const updated = sqlClient.query(`UPDATE events.outbox_events SET event_version = 2`);
    await expect(updated).rejects.toSatisfy(
      (error: unknown) => pgErrorCode(error) === OUTBOX_EVENT_IMMUTABLE,
    );
    await expect(
      sqlClient.query(`UPDATE events.event_consumptions SET status = 'PROCESSING'`),
    ).rejects.toThrow(/event_consumptions_lease_check/);
    await expect(
      sqlClient.query(`UPDATE events.event_consumptions SET last_error_code = 'oops: details'`),
    ).rejects.toThrow(/event_consumptions_last_error_code_check/);
  });
});

describe('processing', () => {
  it('runs the consumer and marks the consumption processed in one transaction', async () => {
    await publishWithBusinessChange([event('a'), event('b')]);
    const summary = await dispatcherWith(effectsConsumer()).runOnce();
    expect(summary).toMatchObject({ claimed: 2, processed: 2, retried: 0 });
    expect(await count(EFFECTS)).toBe(2);
    expect(await count('events.event_consumptions', `status = 'PROCESSED'`)).toBe(2);
    expect(
      await count(
        'events.event_consumptions',
        'processed_at IS NOT NULL AND lock_token IS NULL AND attempt_count = 1',
      ),
    ).toBe(2);
    // Nothing left to do.
    expect((await dispatcherWith(effectsConsumer()).runOnce()).claimed).toBe(0);
  });

  it('rolls the consumer effects back and schedules a retry when it fails', async () => {
    await publishWithBusinessChange([event('a')]);
    const failing: EventConsumer = {
      ...effectsConsumer(),
      async handle(stored, scope) {
        await effectsConsumer().handle(stored, scope);
        throw new EventHandlingError('DOWNSTREAM_BUSY');
      },
    };
    const summary = await dispatcherWith(failing).runOnce();
    expect(summary.retried).toBe(1);
    expect(await count(EFFECTS)).toBe(0);
    const row = await sqlClient.query<{ status: string; last_error_code: string; due: boolean }>(
      `SELECT status, last_error_code, next_attempt_at > now() AS due FROM events.event_consumptions`,
    );
    expect(row.rows[0]).toEqual({
      status: 'PENDING',
      last_error_code: 'DOWNSTREAM_BUSY',
      due: true,
    });
    // Not due yet: the next pass claims nothing.
    expect((await dispatcherWith(effectsConsumer()).runOnce()).claimed).toBe(0);
  });

  it('fails for good on a non-retryable error and stores only the code', async () => {
    await publishWithBusinessChange([event('a')]);
    await dispatcherWith({
      ...effectsConsumer(),
      handle: () => Promise.reject(new EventHandlingError('INVALID_PAYLOAD', { retryable: false })),
    }).runOnce();
    const row = await sqlClient.query<{ status: string; last_error_code: string }>(
      'SELECT status, last_error_code FROM events.event_consumptions',
    );
    expect(row.rows[0]).toEqual({ status: 'FAILED', last_error_code: 'INVALID_PAYLOAD' });
  });

  it('is idempotent when the same event is delivered again', async () => {
    await publishWithBusinessChange([event('a')]);
    const calls: number[] = [];
    await dispatcherWith(effectsConsumer(calls)).runOnce();
    // Simulate a redelivery (e.g. after a lost acknowledgement).
    await sqlClient.query(
      `UPDATE events.event_consumptions SET status = 'PENDING', processed_at = NULL`,
    );
    await dispatcherWith(effectsConsumer(calls)).runOnce();
    expect(calls).toHaveLength(2);
    expect(await count(EFFECTS)).toBe(1);
  });
});

describe('leases', () => {
  const repository = () => createPostgresEventConsumptionRepository(connection.db);

  it('rolls back the work of a worker whose lease expired', async () => {
    await publishWithBusinessChange([event('a')]);
    const [claim] = await repository().claim({
      consumerCode: CONSUMER,
      limit: 1,
      leaseMs: 1,
      lockToken: randomUUID(),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const result = await repository().complete(claim!, async (scope) => {
      await effectsConsumer().handle(claim!.event, scope);
    });
    expect(result).toBe('LEASE_LOST');
    expect(await count(EFFECTS)).toBe(0);
  });

  it('recovers expired leases and ignores the late worker', async () => {
    await publishWithBusinessChange([event('a')]);
    const [stale] = await repository().claim({
      consumerCode: CONSUMER,
      limit: 1,
      leaseMs: 1,
      lockToken: randomUUID(),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await repository().recoverExpiredLeases()).toBe(1);
    const recovered = await sqlClient.query<{ status: string; last_error_code: string }>(
      'SELECT status, last_error_code FROM events.event_consumptions',
    );
    expect(recovered.rows[0]).toEqual({ status: 'PENDING', last_error_code: 'LEASE_EXPIRED' });

    const [fresh] = await repository().claim({
      consumerCode: CONSUMER,
      limit: 1,
      leaseMs: 60_000,
      lockToken: randomUUID(),
    });
    expect(fresh!.attempt).toBe(2);
    // The first worker comes back late: its updates match no row.
    expect(await repository().fail(stale!, { errorCode: 'LATE', retryAt: null })).toBe(false);
    await expect(repository().complete(stale!, () => Promise.resolve())).resolves.toBe(
      'LEASE_LOST',
    );
    await expect(repository().complete(fresh!, () => Promise.resolve())).resolves.toBe('PROCESSED');
  });

  it('fails a consumption whose lease expires on its last attempt', async () => {
    await publishWithBusinessChange([event('a')]);
    await sqlClient.query('UPDATE events.event_consumptions SET max_attempts = 1');
    await repository().claim({
      consumerCode: CONSUMER,
      limit: 1,
      leaseMs: 1,
      lockToken: randomUUID(),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await repository().recoverExpiredLeases();
    expect(await count('events.event_consumptions', `status = 'FAILED'`)).toBe(1);
  });
});

describe('concurrency', () => {
  it('processes every event exactly once with several workers at the same time', async () => {
    const total = 300;
    await publishWithBusinessChange(
      Array.from({ length: total }, (_unused, index) => event(`bulk-${String(index)}`)),
    );
    const calls: number[] = [];
    const workers = Array.from({ length: 3 }, () =>
      dispatcherWith(effectsConsumer(calls), { batchSize: 25 }),
    );
    // Each worker keeps claiming until a pass comes back empty.
    await Promise.all(
      workers.map(async (worker) => {
        for (;;) {
          const summary = await worker.runOnce();
          if (summary.claimed === 0) break;
        }
      }),
    );
    expect(calls).toHaveLength(total);
    expect(new Set(calls).size).toBe(total);
    expect(await count(EFFECTS)).toBe(total);
    expect(await count('events.event_consumptions', `status = 'PROCESSED'`)).toBe(total);
  });
});

describe('retention', () => {
  /** Old events are inserted directly: the publisher always stamps now(). */
  async function oldEvent(key: string, daysAgo: number, status: string) {
    const inserted = await sqlClient.query<{ id: number }>(
      `INSERT INTO events.outbox_events (event_type, aggregate_type, idempotency_key, occurred_at)
       VALUES ($1, 'tests.thing', $2, now() - make_interval(days => $3)) RETURNING id`,
      [EVENT_TYPE, key, daysAgo],
    );
    const id = inserted.rows[0]!.id;
    if (status === 'NONE') return id;
    await sqlClient.query(
      `INSERT INTO events.event_consumptions (event_id, consumer_code, status, processed_at)
       VALUES ($1, $2, $3, CASE WHEN $3 = 'PROCESSED' THEN now() END)`,
      [id, CONSUMER, status],
    );
    return id;
  }

  it('deletes only events past their retention, in batches', async () => {
    const keep = [
      await oldEvent('recent-processed', 5, 'PROCESSED'),
      await oldEvent('old-pending', 200, 'PENDING'),
      await oldEvent('failed-within-90', 40, 'FAILED'),
    ];
    await oldEvent('old-processed', 40, 'PROCESSED');
    await oldEvent('old-unobserved', 40, 'NONE');
    await oldEvent('failed-past-90', 100, 'FAILED');

    const repository = createPostgresEventConsumptionRepository(connection.db);
    const DAY = 24 * 60 * 60 * 1000;
    const criteria = {
      processedBefore: new Date(Date.now() - 30 * DAY),
      failedBefore: new Date(Date.now() - 90 * DAY),
      batchSize: 2,
    };
    expect(await repository.purge(criteria)).toBe(2);
    expect(await repository.purge(criteria)).toBe(1);
    expect(await repository.purge(criteria)).toBe(0);

    const left = await sqlClient.query<{ id: number }>(
      'SELECT id FROM events.outbox_events ORDER BY id',
    );
    expect(left.rows.map((row) => row.id)).toEqual(keep);
    // Consumptions of deleted events went with them.
    expect(await count('events.event_consumptions')).toBe(3);
  });
});

describe('worker process composition', () => {
  it('starts, processes published events and stops gracefully', async () => {
    await publishWithBusinessChange([event('w-1'), event('w-2')]);
    const container = createWorkerContainer({
      config: buildTestConfig({
        DATABASE_URL: database.url,
        WORKER_POLL_INTERVAL_MS: '100',
      }),
      logger: silentLogger,
      subscriptions: SUBSCRIPTIONS,
      consumers: () => [effectsConsumer()],
    });
    const running = container.worker.start();
    for (let i = 0; i < 100 && (await count(EFFECTS)) < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await container.worker.stop();
    await running;
    await container.dispose();
    expect(await count(EFFECTS)).toBe(2);
    expect(await count('events.event_consumptions', `status = 'PROCESSED'`)).toBe(2);
  });
});
