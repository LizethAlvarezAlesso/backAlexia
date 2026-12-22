import type { EventDispatcher } from './dispatch-events.ts';
import type { Clock, EventProcessingLog } from './ports/event-ports.ts';
import type { PurgeEvents } from './purge-events.ts';

export interface WorkerLoopSettings {
  readonly pollIntervalMs: number;
  readonly purgeIntervalMs: number;
  /** Ceiling of the pause after consecutive failed ticks (database down...). */
  readonly maxErrorBackoffMs: number;
}

export interface EventWorker {
  /** Starts the loop; the promise settles once the worker has stopped. Idempotent. */
  start(): Promise<void>;
  /** Stops claiming, waits for the in-flight tick to finish. Idempotent. */
  stop(): Promise<void>;
}

/**
 * The worker loop (ADR-017): dispatch until there is no more due work, then wait the poll
 * interval; purge on its own interval. A failing tick (database unavailable) is logged and retried
 * with a growing pause instead of crashing the process. `wait` must resolve early when the signal
 * aborts.
 */
export function createEventWorker(deps: {
  readonly dispatcher: EventDispatcher;
  readonly purge: PurgeEvents;
  readonly settings: WorkerLoopSettings;
  readonly clock: Clock;
  readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly log: EventProcessingLog;
}): EventWorker {
  const { dispatcher, purge, settings, clock, wait, log } = deps;
  const controller = new AbortController();
  let running: Promise<void> | undefined;

  async function loop(): Promise<void> {
    const { signal } = controller;
    // A function, not the property: TypeScript would narrow `signal.aborted` across awaits.
    const stopped = () => signal.aborted;
    let nextPurgeAt = clock.now().getTime();
    let consecutiveFailures = 0;
    while (!stopped()) {
      let saturated = false;
      try {
        saturated = (await dispatcher.runOnce()).saturated;
        consecutiveFailures = 0;
      } catch (error) {
        consecutiveFailures += 1;
        log.tickFailed(error);
      }
      if (!stopped() && clock.now().getTime() >= nextPurgeAt) {
        try {
          const purged = await purge.runOnce();
          if (purged > 0) log.purged(purged);
          nextPurgeAt = clock.now().getTime() + settings.purgeIntervalMs;
        } catch (error) {
          log.tickFailed(error);
        }
      }
      if (stopped()) break;
      if (consecutiveFailures > 0) {
        const backoff = settings.pollIntervalMs * 2 ** Math.min(consecutiveFailures, 10);
        await wait(Math.min(backoff, settings.maxErrorBackoffMs), signal);
      } else if (!saturated) {
        await wait(settings.pollIntervalMs, signal);
      }
    }
  }

  return {
    start() {
      running ??= loop();
      return running;
    },
    async stop() {
      controller.abort();
      await running;
    },
  };
}
