/**
 * Platform domain events (ADR-016). Pure types: producers depend on these abstractions only and
 * never on the module that stores or consumes the events.
 */

/** A fact that already happened, published in the same transaction as the change it describes. */
export interface DomainEvent {
  /** `<area>.<entity>.<verb>` in lower snake case, e.g. `iam.user_roles.changed`. */
  readonly type: string;
  /** Version of the payload shape; bump it on a non-additive change. */
  readonly version: number;
  /** Kind of entity the event is about, e.g. `auth.user`. */
  readonly aggregateType: string;
  readonly aggregateId: number | null;
  /**
   * Stable key chosen by the producer (e.g. `<type>:<audit event id>`): publishing the same key
   * twice stores one event, so a retried transaction never duplicates it.
   */
  readonly idempotencyKey: string;
  /** Immutable snapshot of the fact: ids and the minimum data consumers need. No secrets. */
  readonly payload: Readonly<Record<string, unknown>>;
  readonly actorUserId: number | null;
  readonly requestId: string | null;
}

declare const transactionScopeBrand: unique symbol;

/**
 * Opaque handle of an open database transaction. Application code passes it along without
 * knowing what it is; only the database adapter can create or open one, so an event cannot be
 * published outside a transaction.
 */
export interface TransactionScope {
  readonly [transactionScopeBrand]: true;
}

/** Port: records events inside the producer's transaction (transactional outbox). */
export interface DomainEventPublisher {
  publish(scope: TransactionScope, events: readonly DomainEvent[]): Promise<void>;
}
