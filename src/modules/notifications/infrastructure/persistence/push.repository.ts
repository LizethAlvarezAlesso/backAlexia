import { sql } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';
import { transactionOf } from '../../../../shared/database/transaction-scope.ts';
import type {
  ClaimedDelivery,
  DeviceRepository,
  PushDeliveryRepository,
  PushOutbox,
} from '../../application/ports/push-ports.ts';
import { PUSH_ERROR } from '../../domain/push.ts';

const intArray = (ids: readonly number[]) => `{${ids.join(',')}}`;

/** Devices on PostgreSQL. Every statement is scoped by the session user (ADR-020). */
export function createPostgresDeviceRepository(db: Database): DeviceRepository {
  return {
    register: ({ userId, sessionId, token, platform, label }) =>
      db.transaction(async (tx) => {
        // A token that belonged to someone else starts over for this person: its pending
        // deliveries (the previous owner's notifications) go away with the old row.
        await tx.execute(sql`
          DELETE FROM notifications.notification_devices WHERE token = ${token} AND user_id <> ${userId}
        `);
        await tx.execute(sql`
          INSERT INTO notifications.notification_devices (user_id, session_id, token, platform, label)
          VALUES (${userId}, ${sessionId}, ${token}, ${platform}, ${label})
          ON CONFLICT (token) DO UPDATE
            SET session_id = EXCLUDED.session_id, platform = EXCLUDED.platform,
                label = EXCLUDED.label, last_seen_at = now(), revoked_at = NULL
        `);
      }),

    unregister: (userId, token) =>
      db.transaction(async (tx) => {
        const revoked = await tx.execute<{ id: number }>(sql`
          UPDATE notifications.notification_devices SET revoked_at = now()
          WHERE token = ${token} AND user_id = ${userId} AND revoked_at IS NULL
          RETURNING id
        `);
        const deviceId = revoked.rows[0]?.id;
        if (deviceId === undefined) return;
        await tx.execute(sql`
          UPDATE notifications.notification_deliveries
          SET status = 'DISCARDED', last_error_code = 'DEVICE_REVOKED'
          WHERE device_id = ${deviceId} AND status = 'PENDING'
        `);
      }),
  };
}

/** Queues deliveries inside the consumer's transaction (scope). */
export function createPostgresPushOutbox(): PushOutbox {
  return {
    async enqueue(notificationId, recipientIds, scope) {
      if (recipientIds.length === 0) return 0;
      const result = await transactionOf(scope).execute<{ id: number }>(sql`
        INSERT INTO notifications.notification_deliveries (notification_id, device_id)
        SELECT ${notificationId}, d.id FROM notifications.notification_devices d
        WHERE d.user_id = ANY(${intArray(recipientIds)}::int[]) AND d.revoked_at IS NULL
        ON CONFLICT (notification_id, device_id) DO NOTHING
        RETURNING id
      `);
      return result.rows.length;
    },
  };
}

interface ClaimRow extends Record<string, unknown> {
  id: number;
  notification_id: number;
  session_id: number | null;
  token: string;
  title: string;
  body: string;
  attempts: number;
}

/** The push stage, same lease mechanics as platform events (ADR-017). */
export function createPostgresPushDeliveryRepository(db: Database): PushDeliveryRepository {
  return {
    async recoverExpiredLeases(maxAttempts) {
      const result = await db.execute<{ id: number }>(sql`
        UPDATE notifications.notification_deliveries
        SET status = CASE WHEN attempts >= ${maxAttempts} THEN 'FAILED' ELSE 'PENDING' END,
            last_error_code = CASE WHEN attempts >= ${maxAttempts} THEN ${PUSH_ERROR.LEASE_EXPIRED}
                                   ELSE last_error_code END,
            locked_until = NULL, lock_token = NULL, available_at = now()
        WHERE status = 'PROCESSING' AND locked_until < clock_timestamp()
        RETURNING id
      `);
      return result.rows.length;
    },

    async claim({ limit, leaseMs, lockToken }) {
      // A revoked device never receives: its deliveries were discarded at revocation, and the
      // join leaves out any that slipped in concurrently.
      const result = await db.execute<ClaimRow>(sql`
        WITH due AS (
          SELECT d.id FROM notifications.notification_deliveries d
          JOIN notifications.notification_devices dev ON dev.id = d.device_id AND dev.revoked_at IS NULL
          WHERE d.status = 'PENDING' AND d.available_at <= now()
          ORDER BY d.available_at, d.id
          LIMIT ${limit}
          FOR UPDATE OF d SKIP LOCKED
        ), claimed AS (
          UPDATE notifications.notification_deliveries d
          SET status = 'PROCESSING', attempts = d.attempts + 1, lock_token = ${lockToken}::uuid,
              locked_until = clock_timestamp() + ${leaseMs} * interval '1 millisecond'
          FROM due WHERE d.id = due.id
          RETURNING d.id, d.notification_id, d.device_id, d.attempts
        )
        SELECT c.id, c.notification_id, dev.session_id, dev.token, n.title, n.body, c.attempts
        FROM claimed c
        JOIN notifications.notification_devices dev ON dev.id = c.device_id
        JOIN notifications.notifications n ON n.id = c.notification_id
        ORDER BY c.id
      `);
      return result.rows.map((row): ClaimedDelivery => ({
        id: row.id,
        notificationId: row.notification_id,
        sessionId: row.session_id,
        token: row.token,
        title: row.title,
        body: row.body,
        attempts: row.attempts,
      }));
    },

    complete: (id, lockToken, outcome) =>
      db.transaction(async (tx) => {
        const mine = sql`id = ${id} AND status = 'PROCESSING' AND lock_token = ${lockToken}::uuid
          AND locked_until >= clock_timestamp()`;
        const updated = await tx.execute<{ device_id: number }>(
          outcome.kind === 'sent'
            ? sql`UPDATE notifications.notification_deliveries
                  SET status = 'SENT', sent_at = now(), last_error_code = NULL,
                      locked_until = NULL, lock_token = NULL
                  WHERE ${mine} RETURNING device_id`
            : outcome.kind === 'retry'
              ? sql`UPDATE notifications.notification_deliveries
                    SET status = 'PENDING', last_error_code = ${outcome.code},
                        available_at = ${outcome.availableAt.toISOString()}::timestamptz,
                        locked_until = NULL, lock_token = NULL
                    WHERE ${mine} RETURNING device_id`
              : sql`UPDATE notifications.notification_deliveries
                    SET status = ${outcome.kind === 'failed' ? 'FAILED' : 'DISCARDED'},
                        last_error_code = ${outcome.code}, locked_until = NULL, lock_token = NULL
                    WHERE ${mine} RETURNING device_id`,
        );
        const deviceId = updated.rows[0]?.device_id;
        if (deviceId === undefined) return false;
        if (outcome.kind === 'discarded' && outcome.revokeDevice) {
          await tx.execute(sql`
            UPDATE notifications.notification_devices SET revoked_at = now()
            WHERE id = ${deviceId} AND revoked_at IS NULL
          `);
          await tx.execute(sql`
            UPDATE notifications.notification_deliveries
            SET status = 'DISCARDED', last_error_code = ${PUSH_ERROR.TOKEN_INVALID}
            WHERE device_id = ${deviceId} AND status = 'PENDING'
          `);
        }
        return true;
      }),
  };
}
