import { sql } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';
import { transactionOf } from '../../../../shared/database/transaction-scope.ts';
import type {
  InboxRepository,
  NotificationRepository,
} from '../../application/ports/notification-ports.ts';
import {
  NOTIFICATION_SEVERITIES,
  RECIPIENT_KINDS,
  type InboxItem,
  type NotificationSeverity,
  type NotificationTypeWithTargets,
  type RecipientKind,
} from '../../domain/notification.ts';

const isSeverity = (value: string): value is NotificationSeverity =>
  (NOTIFICATION_SEVERITIES as readonly string[]).includes(value);
const isKind = (value: string): value is RecipientKind =>
  (RECIPIENT_KINDS as readonly string[]).includes(value);
const severityOf = (value: string): NotificationSeverity => (isSeverity(value) ? value : 'INFO');

interface TypeRow extends Record<string, unknown> {
  id: number;
  code: string;
  event_type: string;
  severity: string;
  title_template: string;
  body_template: string;
  action_key: string | null;
  recipient_kind: string | null;
  target_id: number | null;
}

/**
 * Writes of the notifications Observer. Runs inside the consumption's transaction (scope), so the
 * notification, its inbox entries and the PROCESSED mark commit together (ADR-016).
 */
export function createPostgresNotificationRepository(): NotificationRepository {
  return {
    async typesForEvent(eventType, scope) {
      const result = await transactionOf(scope).execute<TypeRow>(sql`
        SELECT t.id, t.code, t.event_type, t.severity, t.title_template, t.body_template,
               t.action_key, rr.recipient_kind,
               COALESCE(rr.user_id, rr.role_id, rr.permission_id, rr.security_group_id) AS target_id
        FROM notifications.notification_types t
        LEFT JOIN notifications.notification_rules r
          ON r.notification_type_id = t.id AND r.is_active
        LEFT JOIN notifications.notification_rule_recipients rr ON rr.rule_id = r.id
        WHERE t.event_type = ${eventType} AND t.is_active
        ORDER BY t.id, rr.id
      `);
      const types = new Map<number, NotificationTypeWithTargets & { targets: RecipientTarget[] }>();
      for (const row of result.rows) {
        let type = types.get(row.id);
        if (type === undefined) {
          type = {
            id: row.id,
            code: row.code,
            eventType: row.event_type,
            severity: severityOf(row.severity),
            titleTemplate: row.title_template,
            bodyTemplate: row.body_template,
            actionKey: row.action_key,
            targets: [],
          };
          types.set(row.id, type);
        }
        if (row.recipient_kind !== null && isKind(row.recipient_kind)) {
          type.targets.push({ kind: row.recipient_kind, targetId: row.target_id });
        }
      }
      return [...types.values()];
    },

    async store(notification, recipientIds, scope) {
      const tx = transactionOf(scope);
      // Idempotent: a second delivery of the event finds the row and reuses it.
      const result = await tx.execute<{ id: number }>(sql`
        WITH inserted AS (
          INSERT INTO notifications.notifications
            (notification_type_id, source_event_id, deduplication_key, title, body, severity,
             entity_type, entity_id, action_key)
          VALUES (${notification.typeId}, ${notification.sourceEventId},
                  ${notification.deduplicationKey}, ${notification.title}, ${notification.body},
                  ${notification.severity}, ${notification.entityType}, ${notification.entityId},
                  ${notification.actionKey})
          ON CONFLICT (deduplication_key) DO NOTHING
          RETURNING id
        )
        SELECT id FROM inserted
        UNION ALL
        SELECT id FROM notifications.notifications
        WHERE deduplication_key = ${notification.deduplicationKey}
        LIMIT 1
      `);
      const notificationId = result.rows[0]?.id;
      if (notificationId === undefined) {
        // Only when a concurrent transaction holds the same key: retry once it has finished.
        throw new Error('Notification row not visible yet.');
      }
      if (recipientIds.length === 0) return { notificationId, recipientsAdded: 0 };
      const added = await tx.execute<{ id: number }>(sql`
        INSERT INTO notifications.notification_recipients (notification_id, user_id)
        SELECT ${notificationId}, recipient FROM unnest(${`{${recipientIds.join(',')}}`}::int[]) AS recipient
        ON CONFLICT (notification_id, user_id) DO NOTHING
        RETURNING id
      `);
      return { notificationId, recipientsAdded: added.rows.length };
    },
  };
}

type RecipientTarget = NotificationTypeWithTargets['targets'][number];

interface InboxRow extends Record<string, unknown> {
  id: number;
  type: string;
  severity: string;
  title: string;
  body: string;
  action_key: string | null;
  entity_type: string | null;
  entity_id: number | null;
  published_at: Date | string;
  read_at: Date | string | null;
}

const toInboxItem = (row: InboxRow): InboxItem => ({
  id: row.id,
  type: row.type,
  severity: severityOf(row.severity),
  title: row.title,
  body: row.body,
  actionKey: row.action_key,
  entityType: row.entity_type,
  entityId: row.entity_id,
  publishedAt: new Date(row.published_at),
  readAt: row.read_at === null ? null : new Date(row.read_at),
});

/** Visible inbox entries of one person: published, not expired. Always filtered by user. */
const visible = (userId: number) => sql`
  r.user_id = ${userId}
  AND n.published_at <= now()
  AND (n.expires_at IS NULL OR n.expires_at > now())
`;

/**
 * A person's inbox. Every statement filters by the session user's id, so an id from the request
 * can only ever address that person's own entries (IDOR-proof by construction).
 */
export function createPostgresInboxRepository(db: Database): InboxRepository {
  return {
    async list({ userId, page, pageSize, unreadOnly }) {
      const unread = unreadOnly ? sql`AND r.read_at IS NULL` : sql``;
      const [items, total] = await Promise.all([
        db.execute<InboxRow>(sql`
          SELECT n.id, t.code AS type, n.severity, n.title, n.body, n.action_key, n.entity_type,
                 n.entity_id, n.published_at, r.read_at
          FROM notifications.notification_recipients r
          JOIN notifications.notifications n ON n.id = r.notification_id
          JOIN notifications.notification_types t ON t.id = n.notification_type_id
          WHERE ${visible(userId)} ${unread}
          ORDER BY r.created_at DESC, r.id DESC
          LIMIT ${pageSize} OFFSET ${page * pageSize}
        `),
        db.execute<{ total: number }>(sql`
          SELECT count(*)::int AS total
          FROM notifications.notification_recipients r
          JOIN notifications.notifications n ON n.id = r.notification_id
          WHERE ${visible(userId)} ${unread}
        `),
      ]);
      return { items: items.rows.map(toInboxItem), total: total.rows[0]?.total ?? 0 };
    },

    async unreadCount(userId) {
      const result = await db.execute<{ total: number }>(sql`
        SELECT count(*)::int AS total
        FROM notifications.notification_recipients r
        JOIN notifications.notifications n ON n.id = r.notification_id
        WHERE ${visible(userId)} AND r.read_at IS NULL
      `);
      return result.rows[0]?.total ?? 0;
    },

    async setRead(userId, notificationId, read) {
      // Marking twice keeps the first read time; the row is matched only within the user's inbox.
      const result = await db.execute<{ id: number }>(sql`
        UPDATE notifications.notification_recipients r
        SET read_at = ${read ? sql`COALESCE(r.read_at, now())` : sql`NULL`}
        FROM notifications.notifications n
        WHERE n.id = r.notification_id AND r.notification_id = ${notificationId}
          AND ${visible(userId)}
        RETURNING r.id
      `);
      return result.rows.length > 0;
    },

    async markAllRead(userId) {
      const result = await db.execute<{ id: number }>(sql`
        UPDATE notifications.notification_recipients r
        SET read_at = now()
        FROM notifications.notifications n
        WHERE n.id = r.notification_id AND r.read_at IS NULL AND ${visible(userId)}
        RETURNING r.id
      `);
      return result.rows.length;
    },
  };
}
