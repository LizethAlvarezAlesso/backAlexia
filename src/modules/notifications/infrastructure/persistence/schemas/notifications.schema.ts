import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Notifications, phase 1 (IN_APP only): docs/architecture/notifications-proposal.md §3.2.
 * Created by drizzle/0007_notifications.sql. Not represented here, added in the custom section
 * of that migration because the tables belong to other modules' mappings:
 *  - foreign keys to auth.users (rules.created_by/updated_by, rule_recipients.user_id,
 *    recipients.user_id), iam.roles, iam.permissions, iam.security_groups and
 *    events.outbox_events (notifications.source_event_id, ON DELETE SET NULL);
 *  - the updated_at triggers (config.touch_updated_at()) and the trigger that keeps
 *    notification_types.code immutable;
 *  - the seed of types, rules, the `notifications` module and its permission.
 * Push (ADR-020), drizzle/0008_push_notifications.sql: devices and deliveries below; their foreign
 * keys to auth.users and auth.sessions and the updated_at triggers live in that migration.
 */
export const notificationsSchema = pgSchema('notifications');

const timestampTz = () => timestamp({ withTimezone: true });
const timestamps = {
  createdAt: timestampTz().notNull().defaultNow(),
  updatedAt: timestampTz().notNull().defaultNow(),
};
const IDENTIFIER = `'^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$'`;

export const notificationTypes = notificationsSchema.table(
  'notification_types',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    code: text().notNull(),
    name: text().notNull(),
    eventType: text().notNull(),
    category: text().notNull(),
    severity: text().notNull().default('INFO'),
    titleTemplate: text().notNull(),
    bodyTemplate: text().notNull(),
    actionKey: text(),
    isActive: boolean().notNull().default(true),
    isSystem: boolean().notNull().default(true),
    ...timestamps,
  },
  (table) => [
    unique('notification_types_code_key').on(table.code),
    check(
      'notification_types_code_check',
      sql`${table.code} ~ '^[A-Z][A-Z0-9_]*$' AND length(${table.code}) <= 100`,
    ),
    check(
      'notification_types_name_check',
      sql`btrim(${table.name}) <> '' AND length(${table.name}) <= 150`,
    ),
    check(
      'notification_types_event_type_check',
      sql`${table.eventType} ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$' AND length(${table.eventType}) <= 200`,
    ),
    check(
      'notification_types_category_check',
      sql`${table.category} IN ('SECURITY', 'ADMINISTRATION', 'SYSTEM')`,
    ),
    check(
      'notification_types_severity_check',
      sql`${table.severity} IN ('INFO', 'SUCCESS', 'WARNING', 'ERROR')`,
    ),
    check(
      'notification_types_templates_check',
      sql`btrim(${table.titleTemplate}) <> '' AND length(${table.titleTemplate}) <= 200
        AND btrim(${table.bodyTemplate}) <> '' AND length(${table.bodyTemplate}) <= 1000`,
    ),
    check(
      'notification_types_action_key_check',
      sql`${table.actionKey} IS NULL OR (${table.actionKey} ~ ${sql.raw(IDENTIFIER)} AND length(${table.actionKey}) <= 100)`,
    ),
    index('notification_types_event_type_idx')
      .on(table.eventType)
      .where(sql`${table.isActive}`),
  ],
);

export const notificationRules = notificationsSchema.table(
  'notification_rules',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    notificationTypeId: integer()
      .notNull()
      .references(() => notificationTypes.id),
    name: text().notNull(),
    isActive: boolean().notNull().default(true),
    createdBy: integer(),
    updatedBy: integer(),
    ...timestamps,
  },
  (table) => [
    check(
      'notification_rules_name_check',
      sql`btrim(${table.name}) <> '' AND length(${table.name}) <= 150`,
    ),
    index('notification_rules_type_idx')
      .on(table.notificationTypeId)
      .where(sql`${table.isActive}`),
  ],
);

export const notificationRuleRecipients = notificationsSchema.table(
  'notification_rule_recipients',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    ruleId: integer()
      .notNull()
      .references(() => notificationRules.id, { onDelete: 'cascade' }),
    recipientKind: text().notNull(),
    userId: integer(),
    roleId: integer(),
    permissionId: integer(),
    securityGroupId: integer(),
    createdAt: timestampTz().notNull().defaultNow(),
  },
  (table) => [
    check(
      'notification_rule_recipients_kind_check',
      sql`${table.recipientKind} IN ('USER', 'ROLE', 'PERMISSION', 'SECURITY_GROUP', 'EVENT_SUBJECT', 'EVENT_ACTOR')`,
    ),
    // Exactly the column of the kind is set; EVENT_* kinds reference nothing.
    check(
      'notification_rule_recipients_target_check',
      sql`(${table.userId} IS NOT NULL) = (${table.recipientKind} = 'USER')
        AND (${table.roleId} IS NOT NULL) = (${table.recipientKind} = 'ROLE')
        AND (${table.permissionId} IS NOT NULL) = (${table.recipientKind} = 'PERMISSION')
        AND (${table.securityGroupId} IS NOT NULL) = (${table.recipientKind} = 'SECURITY_GROUP')`,
    ),
    uniqueIndex('notification_rule_recipients_user_key')
      .on(table.ruleId, table.userId)
      .where(sql`${table.userId} IS NOT NULL`),
    uniqueIndex('notification_rule_recipients_role_key')
      .on(table.ruleId, table.roleId)
      .where(sql`${table.roleId} IS NOT NULL`),
    uniqueIndex('notification_rule_recipients_permission_key')
      .on(table.ruleId, table.permissionId)
      .where(sql`${table.permissionId} IS NOT NULL`),
    uniqueIndex('notification_rule_recipients_group_key')
      .on(table.ruleId, table.securityGroupId)
      .where(sql`${table.securityGroupId} IS NOT NULL`),
    uniqueIndex('notification_rule_recipients_event_key')
      .on(table.ruleId, table.recipientKind)
      .where(sql`${table.recipientKind} IN ('EVENT_SUBJECT', 'EVENT_ACTOR')`),
    // Lookups from the referenced IAM rows (FK maintenance, "who notifies this role").
    index('notification_rule_recipients_user_idx')
      .on(table.userId)
      .where(sql`${table.userId} IS NOT NULL`),
    index('notification_rule_recipients_role_idx')
      .on(table.roleId)
      .where(sql`${table.roleId} IS NOT NULL`),
    index('notification_rule_recipients_permission_idx')
      .on(table.permissionId)
      .where(sql`${table.permissionId} IS NOT NULL`),
    index('notification_rule_recipients_group_idx')
      .on(table.securityGroupId)
      .where(sql`${table.securityGroupId} IS NOT NULL`),
  ],
);

export const notifications = notificationsSchema.table(
  'notifications',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    notificationTypeId: integer()
      .notNull()
      .references(() => notificationTypes.id),
    sourceEventId: integer(),
    deduplicationKey: text().notNull(),
    title: text().notNull(),
    body: text().notNull(),
    severity: text().notNull(),
    entityType: text(),
    entityId: integer(),
    actionKey: text(),
    publishedAt: timestampTz().notNull().defaultNow(),
    expiresAt: timestampTz(),
    createdAt: timestampTz().notNull().defaultNow(),
  },
  (table) => [
    unique('notifications_deduplication_key_key').on(table.deduplicationKey),
    check(
      'notifications_deduplication_key_check',
      sql`btrim(${table.deduplicationKey}) <> '' AND length(${table.deduplicationKey}) <= 200`,
    ),
    check(
      'notifications_text_check',
      sql`btrim(${table.title}) <> '' AND length(${table.title}) <= 200
        AND btrim(${table.body}) <> '' AND length(${table.body}) <= 1000`,
    ),
    check(
      'notifications_severity_check',
      sql`${table.severity} IN ('INFO', 'SUCCESS', 'WARNING', 'ERROR')`,
    ),
    check(
      'notifications_entity_check',
      sql`(${table.entityType} IS NULL) = (${table.entityId} IS NULL)
        AND (${table.entityType} IS NULL OR ${table.entityType} ~ ${sql.raw(IDENTIFIER)})
        AND (${table.entityId} IS NULL OR ${table.entityId} > 0)`,
    ),
    check(
      'notifications_action_key_check',
      sql`${table.actionKey} IS NULL OR ${table.actionKey} ~ ${sql.raw(IDENTIFIER)}`,
    ),
    check(
      'notifications_expires_at_check',
      sql`${table.expiresAt} IS NULL OR ${table.expiresAt} > ${table.publishedAt}`,
    ),
    index('notifications_type_idx').on(table.notificationTypeId),
    index('notifications_source_event_idx')
      .on(table.sourceEventId)
      .where(sql`${table.sourceEventId} IS NOT NULL`),
    index('notifications_published_at_idx').on(table.publishedAt),
  ],
);

export const notificationRecipients = notificationsSchema.table(
  'notification_recipients',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    notificationId: integer()
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    userId: integer().notNull(),
    readAt: timestampTz(),
    ...timestamps,
  },
  (table) => [
    unique('notification_recipients_notification_id_user_id_key').on(
      table.notificationId,
      table.userId,
    ),
    // Inbox page: newest first.
    index('notification_recipients_inbox_idx').on(
      table.userId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    // Unread counter.
    index('notification_recipients_unread_idx')
      .on(table.userId)
      .where(sql`${table.readAt} IS NULL`),
  ],
);

/** A browser registered by a person for push (ADR-020). The token is personal: never logged. */
export const notificationDevices = notificationsSchema.table(
  'notification_devices',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    userId: integer().notNull(),
    /** Session that registered the device: push stops when it ends (logout, revocation, expiry). */
    sessionId: integer(),
    token: text().notNull(),
    platform: text().notNull().default('WEB'),
    label: text(),
    lastSeenAt: timestampTz().notNull().defaultNow(),
    revokedAt: timestampTz(),
    ...timestamps,
  },
  (table) => [
    unique('notification_devices_token_key').on(table.token),
    check(
      'notification_devices_token_check',
      sql`btrim(${table.token}) <> '' AND length(${table.token}) <= 4096`,
    ),
    check('notification_devices_platform_check', sql`${table.platform} IN ('WEB')`),
    check(
      'notification_devices_label_check',
      sql`${table.label} IS NULL OR length(${table.label}) <= 100`,
    ),
    index('notification_devices_active_user_idx')
      .on(table.userId)
      .where(sql`${table.revokedAt} IS NULL`),
    index('notification_devices_session_idx')
      .on(table.sessionId)
      .where(sql`${table.sessionId} IS NOT NULL`),
  ],
);

/** One push attempt line per notification and device: its own outbox stage (ADR-020). */
export const notificationDeliveries = notificationsSchema.table(
  'notification_deliveries',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    notificationId: integer()
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    deviceId: integer()
      .notNull()
      .references(() => notificationDevices.id, { onDelete: 'cascade' }),
    status: text().notNull().default('PENDING'),
    attempts: integer().notNull().default(0),
    availableAt: timestampTz().notNull().defaultNow(),
    lockedUntil: timestampTz(),
    lockToken: uuid(),
    lastErrorCode: text(),
    sentAt: timestampTz(),
    ...timestamps,
  },
  (table) => [
    unique('notification_deliveries_notification_id_device_id_key').on(
      table.notificationId,
      table.deviceId,
    ),
    check(
      'notification_deliveries_status_check',
      sql`${table.status} IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'DISCARDED')`,
    ),
    check('notification_deliveries_attempts_check', sql`${table.attempts} >= 0`),
    check(
      'notification_deliveries_lock_check',
      sql`(${table.status} = 'PROCESSING') = (${table.lockedUntil} IS NOT NULL AND ${table.lockToken} IS NOT NULL)`,
    ),
    check(
      'notification_deliveries_sent_check',
      sql`(${table.status} = 'SENT') = (${table.sentAt} IS NOT NULL)`,
    ),
    check(
      'notification_deliveries_error_code_check',
      sql`${table.lastErrorCode} IS NULL OR ${table.lastErrorCode} ~ '^[A-Z][A-Z0-9_]{0,63}$'`,
    ),
    index('notification_deliveries_due_idx')
      .on(table.availableAt, table.id)
      .where(sql`${table.status} = 'PENDING'`),
    index('notification_deliveries_lease_idx')
      .on(table.lockedUntil)
      .where(sql`${table.status} = 'PROCESSING'`),
    index('notification_deliveries_device_idx').on(table.deviceId),
  ],
);
