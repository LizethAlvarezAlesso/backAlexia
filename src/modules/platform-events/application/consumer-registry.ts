import { isValidConsumerCode, isValidEventType } from '../domain/event-rules.ts';
import type { EventConsumer, EventSubscription } from './ports/event-ports.ts';

export class InvalidSubscriptionError extends Error {
  override readonly name = 'InvalidSubscriptionError';
}

/** Which consumers observe which event types (the Observer subject's list). */
export interface SubscriptionRegistry {
  readonly subscriptions: readonly EventSubscription[];
  /** Codes of the consumers subscribed to `eventType`, in declaration order. */
  consumerCodesFor(eventType: string): readonly string[];
}

/**
 * Validates and indexes the subscriptions. Duplicated codes or malformed types are programming
 * errors and stop the process at startup instead of losing events later.
 */
export function createSubscriptionRegistry(
  subscriptions: readonly EventSubscription[],
): SubscriptionRegistry {
  const byType = new Map<string, string[]>();
  const codes = new Set<string>();
  for (const subscription of subscriptions) {
    if (!isValidConsumerCode(subscription.code)) {
      throw new InvalidSubscriptionError(`Invalid consumer code "${subscription.code}".`);
    }
    if (codes.has(subscription.code)) {
      throw new InvalidSubscriptionError(`Duplicated consumer code "${subscription.code}".`);
    }
    codes.add(subscription.code);
    if (subscription.subscribesTo.length === 0) {
      throw new InvalidSubscriptionError(`Consumer "${subscription.code}" observes no event.`);
    }
    for (const type of new Set(subscription.subscribesTo)) {
      if (!isValidEventType(type)) {
        throw new InvalidSubscriptionError(`Invalid event type "${type}".`);
      }
      const list = byType.get(type) ?? [];
      list.push(subscription.code);
      byType.set(type, list);
    }
  }
  return {
    subscriptions: [...subscriptions],
    consumerCodesFor: (eventType) => byType.get(eventType) ?? [],
  };
}

/**
 * The worker's consumers must match the declared subscriptions one to one: a subscription without
 * a handler would leave consumptions pending forever, a handler without a subscription would
 * never receive anything.
 */
export function createConsumerSet(
  registry: SubscriptionRegistry,
  consumers: readonly EventConsumer[],
): readonly EventConsumer[] {
  const declared = new Map(registry.subscriptions.map((s) => [s.code, s]));
  const handled = new Set<string>();
  for (const consumer of consumers) {
    const subscription = declared.get(consumer.code);
    if (subscription === undefined) {
      throw new InvalidSubscriptionError(`Consumer "${consumer.code}" has no subscription.`);
    }
    if (handled.has(consumer.code)) {
      throw new InvalidSubscriptionError(`Duplicated consumer "${consumer.code}".`);
    }
    const expected = [...new Set(subscription.subscribesTo)].sort();
    const actual = [...new Set(consumer.subscribesTo)].sort();
    if (expected.join('|') !== actual.join('|')) {
      throw new InvalidSubscriptionError(
        `Consumer "${consumer.code}" observes other events than its subscription.`,
      );
    }
    handled.add(consumer.code);
  }
  const missing = [...declared.keys()].filter((code) => !handled.has(code));
  if (missing.length > 0) {
    throw new InvalidSubscriptionError(`Subscriptions without a consumer: ${missing.join(', ')}.`);
  }
  return [...consumers];
}
