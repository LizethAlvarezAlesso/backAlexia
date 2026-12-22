import { sql } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';
import { withTransactionScope } from '../../../../shared/database/transaction-scope.ts';
import type {
  Claim,
  EventConsumptionRepository,
  StoredEvent,
} from '../../application/ports/event-ports.ts';
import { LEASE_EXPIRED } from '../../domain/event-rules.ts';

/** Upper bound of rows recovered per tick, so recovery never becomes one huge statement. */
const RECOVERY_BATCH = 500;

interface ClaimRow extends Record<string, unknown> {
  consumption_id: number;
  consumer_code: string;
  attempt_count: number;
  max_attempts: number;
  lock_token: string;
  event_id: number;
  event_type: string;
  event_version: number;
  aggregate_type: string;
  aggregate_id: number | null;
  payload: unknown;
  actor_user_id: number | null;
  request_id: string | null;
  occurred_at: Date | string;
}

function toPayload(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toClaim(row: ClaimRow): Claim {
  const event: StoredEvent = {
    id: row.event_id,
    type: row.event_type,
    version: row.event_version,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    payload: toPayload(row.payload),
    actorUserId: row.actor_user_id,
    requestId: row.request_id,
    occurredAt: new Date(row.occurred_at),
  };
  return {
    consumptionId: row.consumption_id,
    consumerCode: row.consumer_code,
    attempt: row.attempt_count,
    maxAttempts: row.max_attempts,
    lockToken: row.lock_token,
    event,
  };
}

/** Thrown inside the completion transaction to roll it back when the lease is gone. */
class LeaseLost extends Error {
  override readonly name = 'LeaseLost';
}

/**
 * Consumption progress on PostgreSQL (ADR-016/017). Every state change is conditioned on the
 * lease (`lock_token`), so a worker that lost its lease can never overwrite another one's work.
 * Lease checks use clock_timestamp(): now() is frozen at the start of a transaction.
 */
export function createPostgresEventConsumptionRepository(db: Database): EventConsumptionRepository {
  return {
    async recoverExpiredLeases() {
      const result = await db.execute<{ id: number }>(sql`
        UPDATE events.event_consumptions c
        SET status = CASE WHEN c.attempt_count >= c.max_attempts THEN 'FAILED' ELSE 'PENDING' END,
            next_attempt_at = clock_timestamp(),
            locked_until = NULL,
            lock_token = NULL,
            last_error_code = ${LEASE_EXPIRED}
        WHERE c.id IN (
          SELECT id FROM events.event_consumptions
          WHERE status = 'PROCESSING' AND locked_until <= clock_timestamp()
          ORDER BY locked_until
          LIMIT ${RECOVERY_BATCH}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING c.id
      `);
      return result.rows.length;
    },

    async claim({ consumerCode, limit, leaseMs, lockToken }) {
      const result = await db.execute<ClaimRow>(sql`
        WITH candidates AS (
          SELECT id FROM events.event_consumptions
          WHERE consumer_code = ${consumerCode}
            AND status = 'PENDING'
            AND next_attempt_at <= clock_timestamp()
            AND attempt_count < max_attempts
          ORDER BY next_attempt_at, id
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        ), claimed AS (
          UPDATE events.event_consumptions c
          SET status = 'PROCESSING',
              attempt_count = c.attempt_count + 1,
              locked_until = clock_timestamp() + ${leaseMs}::int * interval '1 millisecond',
              lock_token = ${lockToken}::uuid
          FROM candidates
          WHERE c.id = candidates.id
          RETURNING c.id, c.consumer_code, c.attempt_count, c.max_attempts, c.lock_token, c.event_id
        )
        SELECT claimed.id AS consumption_id, claimed.consumer_code, claimed.attempt_count,
               claimed.max_attempts, claimed.lock_token::text AS lock_token, e.id AS event_id,
               e.event_type, e.event_version, e.aggregate_type, e.aggregate_id, e.payload,
               e.actor_user_id, e.request_id::text AS request_id, e.occurred_at
        FROM claimed JOIN events.outbox_events e ON e.id = claimed.event_id
        ORDER BY claimed.id
      `);
      return result.rows.map(toClaim);
    },

    async complete(claim, work) {
      try {
        await db.transaction(async (tx) => {
          await withTransactionScope(tx, work);
          const marked = await tx.execute<{ id: number }>(sql`
            UPDATE events.event_consumptions
            SET status = 'PROCESSED', processed_at = clock_timestamp(),
                locked_until = NULL, lock_token = NULL, last_error_code = NULL
            WHERE id = ${claim.consumptionId}
              AND lock_token = ${claim.lockToken}::uuid
              AND status = 'PROCESSING'
              AND locked_until > clock_timestamp()
            RETURNING id
          `);
          if (marked.rows.length === 0) throw new LeaseLost();
        });
        return 'PROCESSED';
      } catch (error) {
        if (error instanceof LeaseLost) return 'LEASE_LOST';
        throw error;
      }
    },

    async fail(claim, { errorCode, retryAt }) {
      const status = retryAt === null ? 'FAILED' : 'PENDING';
      const result = await db.execute<{ id: number }>(sql`
        UPDATE events.event_consumptions
        SET status = ${status},
            next_attempt_at = COALESCE(${retryAt?.toISOString() ?? null}::timestamptz, next_attempt_at),
            locked_until = NULL,
            lock_token = NULL,
            last_error_code = ${errorCode}
        WHERE id = ${claim.consumptionId}
          AND lock_token = ${claim.lockToken}::uuid
          AND status = 'PROCESSING'
        RETURNING id
      `);
      return result.rows.length > 0;
    },

    async purge({ processedBefore, failedBefore, batchSize }) {
      const result = await db.execute<{ id: number }>(sql`
        WITH doomed AS (
          SELECT e.id FROM events.outbox_events e
          WHERE (
              e.occurred_at < ${processedBefore.toISOString()}::timestamptz
              AND NOT EXISTS (SELECT 1 FROM events.event_consumptions c
                              WHERE c.event_id = e.id AND c.status <> 'PROCESSED')
            ) OR (
              e.occurred_at < ${failedBefore.toISOString()}::timestamptz
              AND NOT EXISTS (SELECT 1 FROM events.event_consumptions c
                              WHERE c.event_id = e.id AND c.status IN ('PENDING', 'PROCESSING'))
            )
          ORDER BY e.id
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM events.outbox_events e USING doomed WHERE e.id = doomed.id
        RETURNING e.id
      `);
      return result.rows.length;
    },
  };
}
