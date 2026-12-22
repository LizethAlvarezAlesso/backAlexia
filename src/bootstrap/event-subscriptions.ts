import { createPostgresAccessHolderDirectory } from '../modules/auth/index.ts';
import {
  createNotificationEventConsumer,
  createPostgresNotificationRepository,
  createPostgresPushOutbox,
  IN_APP_NOTIFICATIONS_SUBSCRIPTION,
} from '../modules/notifications/index.ts';
import type { DomainEventPublisher } from '../shared/domain/domain-event.ts';
import type { Database } from '../shared/database/postgres.ts';
import {
  createPostgresDomainEventPublisher,
  createSubscriptionRegistry,
  type EventConsumer,
  type EventSubscription,
  type SubscriptionRegistry,
} from '../modules/platform-events/index.ts';

/**
 * Who observes which platform event (ADR-016). The API builds the publisher from this list (to
 * fan an event out to its consumers) and the worker builds its consumers against it, so both
 * processes of one deployment always agree. Add a subscription and its consumer together.
 */
export const EVENT_SUBSCRIPTIONS: readonly EventSubscription[] = [
  IN_APP_NOTIFICATIONS_SUBSCRIPTION,
];

export function createPlatformSubscriptionRegistry(
  subscriptions: readonly EventSubscription[] = EVENT_SUBSCRIPTIONS,
): SubscriptionRegistry {
  return createSubscriptionRegistry(subscriptions);
}

/** Publisher injected into producer repositories (composition root only). */
export function createDomainEventPublisher(registry: SubscriptionRegistry): DomainEventPublisher {
  return createPostgresDomainEventPublisher({ registry });
}

/** The worker's Observers, one per entry of EVENT_SUBSCRIPTIONS. */
export function createEventConsumers(
  _db: Database,
  options: { readonly pushEnabled?: boolean } = {},
): readonly EventConsumer[] {
  // Every adapter writes through the consumption's transaction scope, not through the pool.
  return [
    createNotificationEventConsumer({
      notifications: createPostgresNotificationRepository(),
      directory: createPostgresAccessHolderDirectory(),
      // Without push, nothing is queued (deliveries would wait for a sender that never runs).
      ...(options.pushEnabled === true ? { push: createPostgresPushOutbox() } : {}),
    }),
  ];
}
