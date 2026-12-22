// Public interface of the platform-events module: transactional outbox and Observer consumers
// (ADR-016), processed by the worker (ADR-017). Other code imports from here, never from its
// folders. The publisher port itself lives in src/shared/domain/domain-event.ts.
export type {
  Claim,
  Clock,
  EventConsumer,
  EventConsumptionRepository,
  EventProcessingLog,
  EventSubscription,
  StoredEvent,
} from './application/ports/event-ports.ts';
export { EventHandlingError } from './application/ports/event-ports.ts';
export { InvalidDomainEventError, retryDelayMs } from './domain/event-rules.ts';

// Use cases (wired in src/bootstrap).
export {
  createConsumerSet,
  createSubscriptionRegistry,
  InvalidSubscriptionError,
  type SubscriptionRegistry,
} from './application/consumer-registry.ts';
export {
  createEventDispatcher,
  type DispatchSettings,
  type DispatchSummary,
  type EventDispatcher,
} from './application/dispatch-events.ts';
export {
  createPurgeEvents,
  type PurgeEvents,
  type RetentionSettings,
} from './application/purge-events.ts';
export {
  createEventWorker,
  type EventWorker,
  type WorkerLoopSettings,
} from './application/event-worker.ts';

// Adapters.
export { createPostgresDomainEventPublisher } from './infrastructure/persistence/postgres-domain-event-publisher.ts';
export { createPostgresEventConsumptionRepository } from './infrastructure/persistence/event-consumption.repository.ts';
export { createPinoEventProcessingLog } from './infrastructure/pino-event-processing-log.ts';
