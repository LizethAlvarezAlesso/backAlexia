import { z } from 'zod';
import type { DatabaseConfig } from './database.ts';
import { integerFromString } from './parsers.ts';

/** Background worker and platform events (ADR-016, ADR-017). */
export interface WorkerConfig {
  /** Pause between ticks when there is no due work. */
  readonly pollIntervalMs: number;
  /** Consumptions claimed per consumer and tick. */
  readonly batchSize: number;
  /** Claims handled in parallel; each holds one database connection while it runs. */
  readonly concurrency: number;
  /** How long a claim belongs to this worker; a consumer must finish within it. */
  readonly leaseMs: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
  /** Ceiling of the pause after consecutive failed ticks (database unavailable...). */
  readonly maxErrorBackoffMs: number;
  readonly purgeIntervalMs: number;
  readonly purgeBatchSize: number;
}

export interface EventsConfig {
  /** Days an event whose consumptions are all processed is kept. */
  readonly retentionProcessedDays: number;
  /** Days an event with a failed consumption is kept, for diagnosis. */
  readonly retentionFailedDays: number;
}

export const workerEnvSchema = z.object({
  WORKER_POLL_INTERVAL_MS: integerFromString({ min: 100, max: 60_000 }).default(2_000),
  WORKER_BATCH_SIZE: integerFromString({ min: 1, max: 500 }).default(20),
  WORKER_CONCURRENCY: integerFromString({ min: 1, max: 32 }).default(4),
  WORKER_LEASE_MS: integerFromString({ min: 5_000, max: 900_000 }).default(60_000),
  WORKER_RETRY_BASE_MS: integerFromString({ min: 100, max: 600_000 }).default(1_000),
  WORKER_RETRY_MAX_MS: integerFromString({ min: 1_000, max: 86_400_000 }).default(300_000),
  WORKER_MAX_ERROR_BACKOFF_MS: integerFromString({ min: 1_000, max: 600_000 }).default(60_000),
  WORKER_PURGE_INTERVAL_MS: integerFromString({ min: 60_000, max: 86_400_000 }).default(3_600_000),
  WORKER_PURGE_BATCH_SIZE: integerFromString({ min: 10, max: 10_000 }).default(1_000),
  EVENTS_RETENTION_PROCESSED_DAYS: integerFromString({ min: 1, max: 3_650 }).default(30),
  EVENTS_RETENTION_FAILED_DAYS: integerFromString({ min: 1, max: 3_650 }).default(90),
});

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function toWorkerConfig(env: WorkerEnv): WorkerConfig {
  return {
    pollIntervalMs: env.WORKER_POLL_INTERVAL_MS,
    batchSize: env.WORKER_BATCH_SIZE,
    concurrency: env.WORKER_CONCURRENCY,
    leaseMs: env.WORKER_LEASE_MS,
    retryBaseMs: env.WORKER_RETRY_BASE_MS,
    retryMaxMs: env.WORKER_RETRY_MAX_MS,
    maxErrorBackoffMs: env.WORKER_MAX_ERROR_BACKOFF_MS,
    purgeIntervalMs: env.WORKER_PURGE_INTERVAL_MS,
    purgeBatchSize: env.WORKER_PURGE_BATCH_SIZE,
  };
}

export function toEventsConfig(env: WorkerEnv): EventsConfig {
  return {
    retentionProcessedDays: env.EVENTS_RETENTION_PROCESSED_DAYS,
    retentionFailedDays: env.EVENTS_RETENTION_FAILED_DAYS,
  };
}

/**
 * Rules that relate the worker to the database settings. Checked only by the worker entry point
 * (src/worker.ts), so a worker setting can never stop the API from starting.
 */
export function workerConfigIssues(config: {
  readonly worker: WorkerConfig;
  readonly events: EventsConfig;
  readonly database: Pick<DatabaseConfig, 'poolMax' | 'statementTimeoutMs'>;
}): string[] {
  const { worker, events, database } = config;
  const issues: string[] = [];
  if (worker.concurrency >= database.poolMax) {
    issues.push(
      'WORKER_CONCURRENCY: must be lower than DATABASE_POOL_MAX (claims and lease recovery need a connection too)',
    );
  }
  if (worker.leaseMs <= database.statementTimeoutMs) {
    issues.push('WORKER_LEASE_MS: must be greater than DATABASE_STATEMENT_TIMEOUT_MS');
  }
  if (worker.retryMaxMs < worker.retryBaseMs) {
    issues.push('WORKER_RETRY_MAX_MS: must not be lower than WORKER_RETRY_BASE_MS');
  }
  if (events.retentionFailedDays < events.retentionProcessedDays) {
    issues.push(
      'EVENTS_RETENTION_FAILED_DAYS: must not be lower than EVENTS_RETENTION_PROCESSED_DAYS',
    );
  }
  return issues;
}
