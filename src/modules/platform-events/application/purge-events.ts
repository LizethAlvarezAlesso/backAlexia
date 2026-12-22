import type { Clock, EventConsumptionRepository } from './ports/event-ports.ts';

export interface RetentionSettings {
  readonly processedDays: number;
  readonly failedDays: number;
  readonly batchSize: number;
  /** Upper bound of batches per run, so one run never monopolises the worker. */
  readonly maxBatches: number;
}

export interface PurgeEvents {
  runOnce(): Promise<number>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Retention of the outbox (ADR-016): deletes in batches, oldest first. */
export function createPurgeEvents(deps: {
  readonly repository: EventConsumptionRepository;
  readonly clock: Clock;
  readonly settings: RetentionSettings;
}): PurgeEvents {
  const { repository, clock, settings } = deps;
  return {
    async runOnce() {
      const now = clock.now().getTime();
      const criteria = {
        processedBefore: new Date(now - settings.processedDays * DAY_MS),
        failedBefore: new Date(now - settings.failedDays * DAY_MS),
        batchSize: settings.batchSize,
      };
      let total = 0;
      for (let batch = 0; batch < settings.maxBatches; batch += 1) {
        const deleted = await repository.purge(criteria);
        total += deleted;
        if (deleted < settings.batchSize) break;
      }
      return total;
    },
  };
}
