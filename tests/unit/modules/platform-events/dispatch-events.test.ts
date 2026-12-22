import { describe, expect, it, vi } from 'vitest';
import { createEventDispatcher } from '../../../../src/modules/platform-events/application/dispatch-events.ts';
import {
  EventHandlingError,
  type Claim,
  type CompletionResult,
  type EventConsumer,
  type EventConsumptionRepository,
  type EventProcessingLog,
  type FailureUpdate,
} from '../../../../src/modules/platform-events/application/ports/event-ports.ts';
import type { TransactionScope } from '../../../../src/shared/domain/domain-event.ts';

const NOW = new Date('2026-12-22T10:00:00.000Z');
const SETTINGS = {
  batchSize: 3,
  concurrency: 2,
  leaseMs: 60_000,
  retryBaseMs: 1_000,
  retryMaxMs: 60_000,
};
const SCOPE = {} as TransactionScope;

const claimOf = (id: number, consumerCode: string, attempt = 1, maxAttempts = 5): Claim => ({
  consumptionId: id,
  consumerCode,
  attempt,
  maxAttempts,
  lockToken: `token-${String(id)}`,
  event: {
    id: 100 + id,
    type: 'a.b',
    version: 1,
    aggregateType: 'thing',
    aggregateId: id,
    payload: {},
    actorUserId: null,
    requestId: null,
    occurredAt: NOW,
  },
});

/** In-memory repository: queued claims per consumer, records completions and failures. */
function fakeRepository(options: {
  readonly claims?: Record<string, Claim[]>;
  readonly recovered?: number;
  readonly completion?: (claim: Claim) => CompletionResult;
  readonly failAccepted?: boolean;
}) {
  const failures: { claim: Claim; update: FailureUpdate }[] = [];
  const lockTokens: string[] = [];
  const repository = {
    recoverExpiredLeases: vi.fn(() => Promise.resolve(options.recovered ?? 0)),
    claim: vi.fn(
      ({ consumerCode, limit, lockToken }: Parameters<EventConsumptionRepository['claim']>[0]) => {
        lockTokens.push(lockToken);
        return Promise.resolve((options.claims?.[consumerCode] ?? []).slice(0, limit));
      },
    ),
    complete: vi.fn(async (claim: Claim, work: (scope: TransactionScope) => Promise<void>) => {
      await work(SCOPE);
      return options.completion?.(claim) ?? 'PROCESSED';
    }),
    fail: vi.fn((claim: Claim, update: FailureUpdate) => {
      failures.push({ claim, update });
      return Promise.resolve(options.failAccepted ?? true);
    }),
    purge: vi.fn(() => Promise.resolve(0)),
  } satisfies EventConsumptionRepository;
  return { repository, failures, lockTokens };
}

function fakeLog() {
  return {
    leasesRecovered: vi.fn(),
    processed: vi.fn(),
    retryScheduled: vi.fn(),
    failed: vi.fn(),
    leaseLost: vi.fn(),
    purged: vi.fn(),
    tickFailed: vi.fn(),
  } satisfies EventProcessingLog;
}

function consumer(code: string, handle: EventConsumer['handle']): EventConsumer {
  return { code, subscribesTo: ['a.b'], handle };
}

function dispatcher(
  repository: EventConsumptionRepository,
  consumers: readonly EventConsumer[],
  log = fakeLog(),
) {
  let token = 0;
  return createEventDispatcher({
    repository,
    consumers,
    settings: SETTINGS,
    clock: { now: () => NOW },
    random: () => 0,
    newLockToken: () => {
      token += 1;
      return `lock-${String(token)}`;
    },
    log,
  });
}

describe('event dispatcher', () => {
  it('recovers leases, then hands each claim to its consumer inside the completion', async () => {
    const handled: number[] = [];
    const log = fakeLog();
    const { repository, lockTokens } = fakeRepository({
      recovered: 2,
      claims: { first: [claimOf(1, 'first'), claimOf(2, 'first')], second: [claimOf(3, 'second')] },
    });
    const summary = await dispatcher(
      repository,
      [
        consumer('first', (event, scope) => {
          expect(scope).toBe(SCOPE);
          handled.push(event.id);
          return Promise.resolve();
        }),
        consumer('second', (event) => {
          handled.push(event.id);
          return Promise.resolve();
        }),
      ],
      log,
    ).runOnce();

    expect(summary).toEqual({
      recovered: 2,
      claimed: 3,
      processed: 3,
      retried: 0,
      failed: 0,
      leaseLost: 0,
      saturated: false,
    });
    expect(handled.sort()).toEqual([101, 102, 103]);
    expect(lockTokens).toEqual(['lock-1', 'lock-2']);
    expect(log.leasesRecovered).toHaveBeenCalledWith(2);
    expect(log.processed).toHaveBeenCalledTimes(3);
  });

  it('reports a full batch as saturated so the loop continues at once', async () => {
    const claims = [claimOf(1, 'c'), claimOf(2, 'c'), claimOf(3, 'c')];
    const { repository } = fakeRepository({ claims: { c: claims } });
    const summary = await dispatcher(repository, [
      consumer('c', () => Promise.resolve()),
    ]).runOnce();
    expect(summary.saturated).toBe(true);
  });

  it('never runs more claims at once than the configured concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    const claims = [claimOf(1, 'c'), claimOf(2, 'c'), claimOf(3, 'c')];
    const { repository } = fakeRepository({ claims: { c: claims } });
    await dispatcher(repository, [
      consumer('c', async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
      }),
    ]).runOnce();
    expect(peak).toBe(SETTINGS.concurrency);
  });

  it('schedules a retry with backoff for a retryable failure, storing only the code', async () => {
    const log = fakeLog();
    const { repository, failures } = fakeRepository({ claims: { c: [claimOf(1, 'c', 2)] } });
    const summary = await dispatcher(
      repository,
      [consumer('c', () => Promise.reject(new EventHandlingError('RECIPIENTS_UNAVAILABLE')))],
      log,
    ).runOnce();

    expect(summary.retried).toBe(1);
    // attempt 2, base 1 s, random 0 → half of 2 s.
    expect(failures[0]?.update).toEqual({
      errorCode: 'RECIPIENTS_UNAVAILABLE',
      retryAt: new Date(NOW.getTime() + 1_000),
    });
    expect(log.retryScheduled).toHaveBeenCalledWith(
      expect.objectContaining({ consumptionId: 1 }),
      'RECIPIENTS_UNAVAILABLE',
      new Date(NOW.getTime() + 1_000),
    );
  });

  it('records unknown errors as UNHANDLED_ERROR without their message', async () => {
    const { repository, failures } = fakeRepository({ claims: { c: [claimOf(1, 'c')] } });
    await dispatcher(repository, [
      consumer('c', () => Promise.reject(new Error('password=secret at db'))),
    ]).runOnce();
    expect(failures[0]?.update.errorCode).toBe('UNHANDLED_ERROR');
  });

  it('fails for good when the error is not retryable or attempts are exhausted', async () => {
    const log = fakeLog();
    const { repository, failures } = fakeRepository({
      claims: { a: [claimOf(1, 'a')], b: [claimOf(2, 'b', 5, 5)] },
    });
    const summary = await dispatcher(
      repository,
      [
        consumer('a', () =>
          Promise.reject(new EventHandlingError('INVALID_PAYLOAD', { retryable: false })),
        ),
        consumer('b', () => Promise.reject(new EventHandlingError('TEMPORARY'))),
      ],
      log,
    ).runOnce();

    expect(summary.failed).toBe(2);
    expect(failures.map((f) => f.update)).toEqual([
      { errorCode: 'INVALID_PAYLOAD', retryAt: null },
      { errorCode: 'TEMPORARY', retryAt: null },
    ]);
    expect(log.failed).toHaveBeenCalledTimes(2);
  });

  it('reports a lost lease on completion (the repository rolled the work back)', async () => {
    const log = fakeLog();
    const { repository } = fakeRepository({
      claims: { c: [claimOf(1, 'c')] },
      completion: () => 'LEASE_LOST',
    });
    const summary = await dispatcher(
      repository,
      [consumer('c', () => Promise.resolve())],
      log,
    ).runOnce();
    expect(summary.leaseLost).toBe(1);
    expect(log.leaseLost).toHaveBeenCalledTimes(1);
    expect(log.processed).not.toHaveBeenCalled();
  });

  it('reports a lost lease when the failure can no longer be recorded', async () => {
    const { repository } = fakeRepository({
      claims: { c: [claimOf(1, 'c')] },
      failAccepted: false,
    });
    const summary = await dispatcher(repository, [
      consumer('c', () => Promise.reject(new Error('boom'))),
    ]).runOnce();
    expect(summary).toMatchObject({ leaseLost: 1, retried: 0, failed: 0 });
  });

  it('keeps going with other consumers when one fails', async () => {
    const handled: string[] = [];
    const { repository } = fakeRepository({
      claims: { bad: [claimOf(1, 'bad')], good: [claimOf(2, 'good')] },
    });
    const summary = await dispatcher(repository, [
      consumer('bad', () => Promise.reject(new Error('x'))),
      consumer('good', () => {
        handled.push('good');
        return Promise.resolve();
      }),
    ]).runOnce();
    expect(handled).toEqual(['good']);
    expect(summary).toMatchObject({ processed: 1, retried: 1 });
  });
});
