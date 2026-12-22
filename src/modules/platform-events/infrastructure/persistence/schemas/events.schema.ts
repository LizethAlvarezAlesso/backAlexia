import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Platform events (ADR-016): the transactional outbox and the progress of each consumer.
 * Created by drizzle/0006_platform_events.sql; the parts Drizzle cannot express are added in the
 * custom section of that migration and are not represented here:
 *  - foreign key outbox_events.actor_user_id -> auth.users(id) (auth.users belongs to the auth
 *    module and is not imported across module boundaries);
 *  - the trigger that makes outbox_events immutable and the updated_at trigger of
 *    event_consumptions (config.touch_updated_at()).
 */
export const eventsSchema = pgSchema('events');

const timestampTz = () => timestamp({ withTimezone: true });

export const outboxEvents = eventsSchema.table(
  'outbox_events',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    eventType: text().notNull(),
    eventVersion: integer().notNull().default(1),
    aggregateType: text().notNull(),
    aggregateId: integer(),
    idempotencyKey: text().notNull(),
    payload: jsonb()
      .notNull()
      .default(sql`'{}'::jsonb`),
    actorUserId: integer(),
    requestId: uuid(),
    occurredAt: timestampTz().notNull().defaultNow(),
  },
  (table) => [
    unique('outbox_events_idempotency_key_key').on(table.idempotencyKey),
    check(
      'outbox_events_event_type_check',
      sql`${table.eventType} ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$' AND length(${table.eventType}) <= 200`,
    ),
    check('outbox_events_event_version_check', sql`${table.eventVersion} > 0`),
    check(
      'outbox_events_aggregate_type_check',
      sql`${table.aggregateType} ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$' AND length(${table.aggregateType}) <= 200`,
    ),
    check(
      'outbox_events_aggregate_id_check',
      sql`${table.aggregateId} IS NULL OR ${table.aggregateId} > 0`,
    ),
    check(
      'outbox_events_idempotency_key_check',
      sql`btrim(${table.idempotencyKey}) <> '' AND length(${table.idempotencyKey}) <= 200`,
    ),
    check(
      'outbox_events_payload_check',
      sql`jsonb_typeof(${table.payload}) = 'object' AND pg_column_size(${table.payload}) <= 16384`,
    ),
    index('outbox_events_occurred_at_idx').on(table.occurredAt),
    index('outbox_events_type_occurred_at_idx').on(table.eventType, table.occurredAt.desc()),
  ],
);

export const eventConsumptions = eventsSchema.table(
  'event_consumptions',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    eventId: integer()
      .notNull()
      .references(() => outboxEvents.id, { onDelete: 'cascade' }),
    consumerCode: text().notNull(),
    status: text().notNull().default('PENDING'),
    attemptCount: integer().notNull().default(0),
    maxAttempts: integer().notNull().default(8),
    nextAttemptAt: timestampTz().notNull().defaultNow(),
    lockedUntil: timestampTz(),
    lockToken: uuid(),
    lastErrorCode: text(),
    processedAt: timestampTz(),
    createdAt: timestampTz().notNull().defaultNow(),
    updatedAt: timestampTz().notNull().defaultNow(),
  },
  (table) => [
    // Idempotent fan-out: one row per event and consumer. Also serves lookups by event.
    unique('event_consumptions_event_id_consumer_code_key').on(table.eventId, table.consumerCode),
    check(
      'event_consumptions_consumer_code_check',
      sql`${table.consumerCode} ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$' AND length(${table.consumerCode}) <= 200`,
    ),
    check(
      'event_consumptions_status_check',
      sql`${table.status} IN ('PENDING', 'PROCESSING', 'PROCESSED', 'FAILED')`,
    ),
    check(
      'event_consumptions_attempts_check',
      sql`${table.maxAttempts} > 0 AND ${table.attemptCount} >= 0 AND ${table.attemptCount} <= ${table.maxAttempts}`,
    ),
    check(
      'event_consumptions_lease_check',
      sql`(${table.status} = 'PROCESSING') = (${table.lockedUntil} IS NOT NULL AND ${table.lockToken} IS NOT NULL)
        AND (${table.status} = 'PROCESSING' OR (${table.lockedUntil} IS NULL AND ${table.lockToken} IS NULL))`,
    ),
    check(
      'event_consumptions_processed_check',
      sql`(${table.status} = 'PROCESSED') = (${table.processedAt} IS NOT NULL)`,
    ),
    check(
      'event_consumptions_last_error_code_check',
      sql`${table.lastErrorCode} IS NULL OR ${table.lastErrorCode} ~ '^[A-Z][A-Z0-9_]{0,99}$'`,
    ),
    // Claim: due rows of one consumer, oldest first.
    index('event_consumptions_claim_idx')
      .on(table.consumerCode, table.nextAttemptAt, table.id)
      .where(sql`${table.status} = 'PENDING'`),
    // Lease recovery.
    index('event_consumptions_lease_idx')
      .on(table.lockedUntil)
      .where(sql`${table.status} = 'PROCESSING'`),
    // Monitoring of failures.
    index('event_consumptions_failed_idx')
      .on(table.consumerCode, table.updatedAt)
      .where(sql`${table.status} = 'FAILED'`),
  ],
);
