import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.ts';
import {
  createConsumerSet,
  createEventDispatcher,
  createEventWorker,
  createPinoEventProcessingLog,
  createPostgresEventConsumptionRepository,
  createPurgeEvents,
  type EventConsumer,
  type EventSubscription,
  type EventWorker,
} from '../modules/platform-events/index.ts';
import { createPostgresSessionActivity } from '../modules/auth/index.ts';
import {
  createFcmPushProvider,
  createPinoPushDeliveryLog,
  createPostgresPushDeliveryRepository,
  createPushDelivery,
  type PushProvider,
} from '../modules/notifications/index.ts';
import { createPostgresConnection, type Database } from '../shared/database/postgres.ts';
import { abortableSleep } from '../shared/resilience/abortable-sleep.ts';
import {
  createEventConsumers,
  createPlatformSubscriptionRegistry,
  EVENT_SUBSCRIPTIONS,
} from './event-subscriptions.ts';

/** Upper bound of purge batches per run (ADR-016 retention). */
const MAX_PURGE_BATCHES = 20;

export interface WorkerContainer {
  readonly worker: EventWorker;
  /** Codes of the consumers this worker runs, for the startup log. */
  readonly consumerCodes: readonly string[];
  /** Whether the push delivery job runs (ADR-020). */
  readonly pushEnabled: boolean;
  /** Releases the pool. Call after `worker.stop()`. */
  dispose(): Promise<void>;
}

/**
 * Composition root of the worker process (ADR-017). Transversal: it only knows the Observers
 * declared in event-subscriptions.ts; no feature logic lives here. Tests may pass their own
 * subscriptions and consumers.
 */
export function createWorkerContainer(options: {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly subscriptions?: readonly EventSubscription[];
  readonly consumers?: (db: Database) => readonly EventConsumer[];
  /** Replaces FCM (tests). Only used when push is enabled. */
  readonly pushProvider?: PushProvider;
}): WorkerContainer {
  const { config, logger } = options;
  const postgres = createPostgresConnection({
    config: config.database,
    applicationName: `${config.app.name}-worker`,
    logger,
  });
  const registry = createPlatformSubscriptionRegistry(options.subscriptions ?? EVENT_SUBSCRIPTIONS);
  const consumers = createConsumerSet(
    registry,
    options.consumers?.(postgres.db) ??
      createEventConsumers(postgres.db, { pushEnabled: config.push.enabled }),
  );
  const repository = createPostgresEventConsumptionRepository(postgres.db);
  const clock = { now: () => new Date() };
  const log = createPinoEventProcessingLog(logger);
  const { worker: settings, events: retention } = config;

  const dispatcher = createEventDispatcher({
    repository,
    consumers,
    settings: {
      batchSize: settings.batchSize,
      concurrency: settings.concurrency,
      leaseMs: settings.leaseMs,
      retryBaseMs: settings.retryBaseMs,
      retryMaxMs: settings.retryMaxMs,
    },
    clock,
    random: Math.random,
    newLockToken: randomUUID,
    log,
  });
  const purge = createPurgeEvents({
    repository,
    clock,
    settings: {
      processedDays: retention.retentionProcessedDays,
      failedDays: retention.retentionFailedDays,
      batchSize: settings.purgeBatchSize,
      maxBatches: MAX_PURGE_BATCHES,
    },
  });

  const push = createPushJob({
    config,
    logger,
    db: postgres.db,
    provider: options.pushProvider,
    clock,
  });
  // One loop for both jobs: events first (they create deliveries), then push.
  const jobs = {
    async runOnce() {
      const events = await dispatcher.runOnce();
      const sent = push === null ? null : await push.delivery.runOnce();
      return { ...events, saturated: events.saturated || (sent?.saturated ?? false) };
    },
  };

  return {
    worker: createEventWorker({
      dispatcher: jobs,
      purge,
      settings: {
        pollIntervalMs: settings.pollIntervalMs,
        purgeIntervalMs: settings.purgeIntervalMs,
        maxErrorBackoffMs: settings.maxErrorBackoffMs,
      },
      clock,
      wait: abortableSleep,
      log,
    }),
    consumerCodes: consumers.map((consumer) => consumer.code),
    pushEnabled: push !== null,
    dispose: async () => {
      await push?.dispose();
      await postgres.close();
    },
  };
}

/** The push delivery job (ADR-020), or null while push is disabled. */
function createPushJob(options: {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly db: Database;
  readonly provider: PushProvider | undefined;
  readonly clock: { now(): Date };
}) {
  const { config, logger, db, clock } = options;
  const settings = config.push;
  if (!settings.enabled) return null;
  let fcm: ReturnType<typeof createFcmPushProvider> | null = null;
  let provider = options.provider;
  if (provider === undefined) {
    if (settings.firebaseProjectId === null || settings.credentialsPath === null) {
      // Prevented by pushConfigIssues at startup.
      throw new Error(
        'Push is enabled without FIREBASE_PROJECT_ID or GOOGLE_APPLICATION_CREDENTIALS.',
      );
    }
    fcm = createFcmPushProvider({
      projectId: settings.firebaseProjectId,
      credentialsPath: settings.credentialsPath,
      appName: `${config.app.name}-push`,
    });
    provider = fcm.provider;
  }
  return {
    delivery: createPushDelivery({
      deliveries: createPostgresPushDeliveryRepository(db),
      sessions: createPostgresSessionActivity(db),
      provider,
      settings: {
        batchSize: settings.batchSize,
        concurrency: settings.concurrency,
        leaseMs: config.worker.leaseMs,
        maxAttempts: settings.maxAttempts,
        retryBaseMs: config.worker.retryBaseMs,
        retryMaxMs: config.worker.retryMaxMs,
      },
      clock,
      random: Math.random,
      newLockToken: randomUUID,
      log: createPinoPushDeliveryLog(logger),
    }),
    dispose: async () => {
      await fcm?.dispose();
    },
  };
}
