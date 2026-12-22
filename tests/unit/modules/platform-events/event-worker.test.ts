import { describe, expect, it, vi } from 'vitest';
import type {
  DispatchSummary,
  EventDispatcher,
} from '../../../../src/modules/platform-events/application/dispatch-events.ts';
import { createEventWorker } from '../../../../src/modules/platform-events/application/event-worker.ts';
import type { EventProcessingLog } from '../../../../src/modules/platform-events/application/ports/event-ports.ts';
import { createPurgeEvents } from '../../../../src/modules/platform-events/application/purge-events.ts';
import type { PurgeEvents } from '../../../../src/modules/platform-events/application/purge-events.ts';
import { abortableSleep } from '../../../../src/shared/resilience/abortable-sleep.ts';

const SETTINGS = { pollIntervalMs: 1_000, purgeIntervalMs: 10_000, maxErrorBackoffMs: 30_000 };

const summary = (overrides: Partial<DispatchSummary> = {}): DispatchSummary => ({
  recovered: 0,
  claimed: 0,
  processed: 0,
  retried: 0,
  failed: 0,
  leaseLost: 0,
  saturated: false,
  ...overrides,
});

function fakeLog() {
  // Mocks typed as functions (not methods) so expectations can read them; checked against the port.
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

/**
 * Drives the loop with a fake clock: `wait` advances time and records the pause, and the test
 * stops the worker after a given number of ticks.
 */
function harness(options: {
  readonly ticks: readonly (DispatchSummary | Error)[];
  readonly purged?: readonly (number | Error)[];
}) {
  let now = 0;
  const waits: number[] = [];
  const purgeRuns: number[] = [];
  const log = fakeLog();
  const ticks = [...options.ticks];
  const purges = [...(options.purged ?? [])];
  let stop: () => Promise<void> = () => Promise.resolve();

  const dispatcher = {
    runOnce: vi.fn(() => {
      const next = ticks.shift();
      if (ticks.length === 0) void stop();
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? summary());
    }),
  } satisfies EventDispatcher;
  const purge: PurgeEvents = {
    runOnce: () => {
      purgeRuns.push(now);
      const next = purges.shift() ?? 0;
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
  };
  const worker = createEventWorker({
    dispatcher,
    purge,
    settings: SETTINGS,
    clock: { now: () => new Date(now) },
    wait: (ms) => {
      waits.push(ms);
      now += ms;
      return Promise.resolve();
    },
    log,
  });
  stop = () => worker.stop();
  return { worker, waits, purgeRuns, log, dispatcher };
}

describe('event worker loop', () => {
  it('waits the poll interval when idle and continues at once while saturated', async () => {
    const { worker, waits } = harness({
      ticks: [summary({ saturated: true }), summary(), summary({ saturated: true }), summary()],
    });
    await worker.start();
    // Saturated ticks do not wait; the last tick stops the worker before waiting.
    expect(waits).toEqual([1_000]);
  });

  it('backs off exponentially after failed ticks and resets after a good one', async () => {
    const down = new Error('database unavailable');
    const { worker, waits, log } = harness({
      ticks: [down, down, down, down, down, down, summary(), summary()],
    });
    await worker.start();
    expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 1_000]);
    expect(log.tickFailed).toHaveBeenCalledTimes(6);
  });

  it('purges at start and then on its own interval, logging what it deleted', async () => {
    const ticks = Array.from({ length: 13 }, () => summary());
    const { worker, purgeRuns, log } = harness({ ticks, purged: [3, 0] });
    await worker.start();
    expect(purgeRuns).toEqual([0, 10_000]);
    expect(log.purged).toHaveBeenCalledWith(3);
    expect(log.purged).toHaveBeenCalledTimes(1);
  });

  it('logs a failed purge and keeps dispatching', async () => {
    const { worker, log, dispatcher } = harness({
      ticks: [summary(), summary()],
      purged: [new Error('lock timeout')],
    });
    await worker.start();
    expect(log.tickFailed).toHaveBeenCalledTimes(1);
    expect(dispatcher.runOnce).toHaveBeenCalledTimes(2);
  });

  it('start and stop are idempotent; stop waits for the running tick', async () => {
    let release: () => void = () => undefined;
    const dispatcher: EventDispatcher = {
      runOnce: () =>
        new Promise((resolve) => {
          release = () => {
            resolve(summary());
          };
        }),
    };
    const worker = createEventWorker({
      dispatcher,
      purge: { runOnce: () => Promise.resolve(0) },
      settings: SETTINGS,
      clock: { now: () => new Date(0) },
      wait: abortableSleep,
      log: fakeLog(),
    });
    const running = worker.start();
    expect(worker.start()).toBe(running);
    await Promise.resolve();
    const stopping = worker.stop();
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(stopped).toBe(false);
    release();
    await stopping;
    await running;
    await expect(worker.stop()).resolves.toBeUndefined();
  });

  it('stop before start resolves immediately', async () => {
    const worker = createEventWorker({
      dispatcher: { runOnce: () => Promise.resolve(summary()) },
      purge: { runOnce: () => Promise.resolve(0) },
      settings: SETTINGS,
      clock: { now: () => new Date(0) },
      wait: abortableSleep,
      log: fakeLog(),
    });
    await expect(worker.stop()).resolves.toBeUndefined();
  });
});

describe('abortableSleep', () => {
  it('resolves early when aborted and immediately when already aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const sleeping = abortableSleep(10_000, controller.signal);
    controller.abort();
    await sleeping;
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect(abortableSleep(10_000, controller.signal)).resolves.toBeUndefined();
  });

  it('waits the given time when not aborted', async () => {
    await expect(abortableSleep(1, new AbortController().signal)).resolves.toBeUndefined();
  });
});

describe('purge of platform events', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('computes both cut-offs and deletes batch after batch until one comes back short', async () => {
    const purge = vi
      .fn()
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce(4);
    const repository = {
      recoverExpiredLeases: vi.fn(),
      claim: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
      purge,
    };
    const total = await createPurgeEvents({
      repository,
      clock: { now: () => new Date(100 * DAY) },
      settings: { processedDays: 30, failedDays: 90, batchSize: 10, maxBatches: 5 },
    }).runOnce();

    expect(total).toBe(24);
    expect(purge).toHaveBeenCalledTimes(3);
    expect(purge).toHaveBeenCalledWith({
      processedBefore: new Date(70 * DAY),
      failedBefore: new Date(10 * DAY),
      batchSize: 10,
    });
  });

  it('stops after the maximum number of batches', async () => {
    const purge = vi.fn().mockResolvedValue(10);
    const repository = {
      recoverExpiredLeases: vi.fn(),
      claim: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
      purge,
    };
    const total = await createPurgeEvents({
      repository,
      clock: { now: () => new Date(100 * DAY) },
      settings: { processedDays: 30, failedDays: 90, batchSize: 10, maxBatches: 2 },
    }).runOnce();
    expect(total).toBe(20);
    expect(purge).toHaveBeenCalledTimes(2);
  });
});
