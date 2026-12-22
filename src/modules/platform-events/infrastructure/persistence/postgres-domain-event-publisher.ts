import { sql } from 'drizzle-orm';
import type { DomainEvent, DomainEventPublisher } from '../../../../shared/domain/domain-event.ts';
import { transactionOf } from '../../../../shared/database/transaction-scope.ts';
import type { SubscriptionRegistry } from '../../application/consumer-registry.ts';
import { assertValidDomainEvent } from '../../domain/event-rules.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Transactional outbox on PostgreSQL (ADR-016). Writes through the producer's open transaction:
 * the event and its consumptions commit or roll back with the business change. Publishing an
 * idempotency key that already exists stores nothing and fans out nothing (producer retries).
 */
export function createPostgresDomainEventPublisher(deps: {
  readonly registry: SubscriptionRegistry;
}): DomainEventPublisher {
  const { registry } = deps;

  async function publishOne(event: DomainEvent, tx: ReturnType<typeof transactionOf>) {
    const requestId =
      event.requestId !== null && UUID.test(event.requestId) ? event.requestId : null;
    const inserted = await tx.execute<{ id: number }>(sql`
      INSERT INTO events.outbox_events
        (event_type, event_version, aggregate_type, aggregate_id, idempotency_key, payload,
         actor_user_id, request_id)
      VALUES (${event.type}, ${event.version}, ${event.aggregateType}, ${event.aggregateId},
              ${event.idempotencyKey}, ${JSON.stringify(event.payload)}::jsonb,
              ${event.actorUserId}, ${requestId}::uuid)
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id
    `);
    const eventId = inserted.rows[0]?.id;
    if (eventId === undefined) return;

    const consumers = registry.consumerCodesFor(event.type);
    if (consumers.length === 0) return;
    await tx.execute(sql`
      INSERT INTO events.event_consumptions (event_id, consumer_code)
      VALUES ${sql.join(
        consumers.map((code) => sql`(${eventId}, ${code})`),
        sql`, `,
      )}
      ON CONFLICT (event_id, consumer_code) DO NOTHING
    `);
  }

  return {
    async publish(scope, events) {
      // Validate everything first: a malformed event aborts before anything is written.
      for (const event of events) assertValidDomainEvent(event);
      if (events.length === 0) return;
      const tx = transactionOf(scope);
      for (const event of events) await publishOne(event, tx);
    },
  };
}
