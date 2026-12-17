import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';
import { users } from './auth.schema.ts';

/**
 * Drizzle mapping of the `iam` tables involved in access assignments and security groups. The
 * tables are created by drizzle/0000_core_baseline.sql and drizzle/0002_security_groups.sql;
 * keep these definitions in step with them. Repositories still use SQL; this mapping keeps the
 * Drizzle Kit snapshot faithful to PostgreSQL. ORM types never leave the infrastructure layer.
 *
 * Not represented here: triggers and functions (has_permission, can_manage_group,
 * get_effective_permissions, is_global_administrator and the scope checks), and the foreign key
 * iam.permissions.module_id -> config.modules(id), because config.modules is not mapped yet.
 */
export const iamSchema = pgSchema('iam');

const createdAt = timestamp({ withTimezone: true }).notNull().defaultNow();
const timestamps = {
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
};
const validity = {
  validFrom: timestamp({ withTimezone: true }).notNull().defaultNow(),
  validUntil: timestamp({ withTimezone: true }),
};

/** Optional groups for delegated administration; unrelated to any organisational structure. */
export const securityGroups = iamSchema.table('security_groups', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  /** Stable and immutable (trigger keep_code): it may prefix the codes of custom roles. */
  code: text().notNull().unique('security_groups_code_key'),
  name: text().notNull(),
  description: text(),
  isActive: boolean().notNull().default(true),
  createdBy: integer().references(() => users.id),
  ...timestamps,
});

export const roles = iamSchema.table(
  'roles',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    code: text().notNull().unique('roles_code_key'),
    name: text().notNull(),
    description: text(),
    isSystem: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
    createdBy: integer().references(() => users.id),
    ...timestamps,
    /** NULL: global role. Otherwise a custom role that exists only inside that group. */
    groupId: integer().references(() => securityGroups.id),
  },
  (table) => [index('roles_group_idx').on(table.groupId)],
);

export const permissions = iamSchema.table(
  'permissions',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    moduleId: integer().notNull(),
    code: text().notNull().unique('permissions_code_key'),
    name: text().notNull(),
    action: text().notNull(),
    description: text(),
    isActive: boolean().notNull().default(true),
    isSystem: boolean().notNull().default(false),
    ...timestamps,
  },
  (table) => [unique('permissions_module_id_action_key').on(table.moduleId, table.action)],
);

export const rolePermissions = iamSchema.table(
  'role_permissions',
  {
    roleId: integer().references(() => roles.id),
    permissionId: integer().references(() => permissions.id),
    assignedBy: integer().references(() => users.id),
    ...timestamps,
  },
  (table) => [primaryKey({ columns: [table.roleId, table.permissionId] })],
);

export const groupMembers = iamSchema.table(
  'group_members',
  {
    groupId: integer()
      .notNull()
      .references(() => securityGroups.id),
    userId: integer()
      .notNull()
      .references(() => users.id),
    assignedBy: integer().references(() => users.id),
    createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.userId] }),
    index('group_members_user_idx').on(table.userId),
  ],
);

export const groupAdmins = iamSchema.table(
  'group_admins',
  {
    groupId: integer().notNull(),
    userId: integer().notNull(),
    assignedBy: integer().references(() => users.id),
    ...validity,
    createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.userId] }),
    // Only members can be delegated administrators; leaving the group ends the delegation.
    foreignKey({
      columns: [table.groupId, table.userId],
      foreignColumns: [groupMembers.groupId, groupMembers.userId],
      name: 'group_admins_group_id_user_id_fkey',
    }).onDelete('cascade'),
    check(
      'group_admins_check',
      sql`${table.validUntil} IS NULL OR ${table.validUntil} > ${table.validFrom}`,
    ),
  ],
);

/** Global roles a group may hand out (catalog set by global administrators). */
export const groupRoles = iamSchema.table(
  'group_roles',
  {
    groupId: integer()
      .notNull()
      .references(() => securityGroups.id),
    roleId: integer()
      .notNull()
      .references(() => roles.id),
    assignedBy: integer().references(() => users.id),
    createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.roleId] }),
    index('group_roles_role_idx').on(table.roleId),
  ],
);

/** Upper bound of what any assignment inside the group can grant. */
export const groupPermissions = iamSchema.table(
  'group_permissions',
  {
    groupId: integer()
      .notNull()
      .references(() => securityGroups.id),
    permissionId: integer()
      .notNull()
      .references(() => permissions.id),
    assignedBy: integer().references(() => users.id),
    createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.permissionId] }),
    index('group_permissions_permission_idx').on(table.permissionId),
  ],
);

/**
 * Roles of a person. group_id NULL = global assignment. Uniqueness treats NULL as a value
 * (NULLS NOT DISTINCT): one global row per person and role, plus one per group.
 */
export const userRoles = iamSchema.table(
  'user_roles',
  {
    userId: integer()
      .notNull()
      .references(() => users.id),
    roleId: integer()
      .notNull()
      .references(() => roles.id),
    ...validity,
    assignedBy: integer().references(() => users.id),
    ...timestamps,
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    groupId: integer(),
  },
  (table) => [
    unique('user_roles_scope_unique')
      .on(table.userId, table.roleId, table.groupId)
      .nullsNotDistinct(),
    foreignKey({
      columns: [table.groupId, table.roleId],
      foreignColumns: [groupRoles.groupId, groupRoles.roleId],
      name: 'user_roles_group_id_role_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.groupId, table.userId],
      foreignColumns: [groupMembers.groupId, groupMembers.userId],
      name: 'user_roles_group_id_user_id_fkey',
    }).onDelete('cascade'),
    index('user_roles_role').on(table.roleId),
    index('user_roles_group_idx').on(table.groupId, table.roleId),
    check(
      'user_roles_check',
      sql`${table.validUntil} IS NULL OR ${table.validUntil} > ${table.validFrom}`,
    ),
  ],
);

/** ALLOW/DENY exceptions of a person; same scope and uniqueness rules as user_roles. */
export const userPermissions = iamSchema.table(
  'user_permissions',
  {
    userId: integer()
      .notNull()
      .references(() => users.id),
    permissionId: integer()
      .notNull()
      .references(() => permissions.id),
    effect: text().notNull(),
    reason: text().notNull(),
    ...validity,
    assignedBy: integer().references(() => users.id),
    ...timestamps,
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    groupId: integer(),
  },
  (table) => [
    unique('user_permissions_scope_unique')
      .on(table.userId, table.permissionId, table.groupId)
      .nullsNotDistinct(),
    foreignKey({
      columns: [table.groupId, table.permissionId],
      foreignColumns: [groupPermissions.groupId, groupPermissions.permissionId],
      name: 'user_permissions_group_id_permission_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.groupId, table.userId],
      foreignColumns: [groupMembers.groupId, groupMembers.userId],
      name: 'user_permissions_group_id_user_id_fkey',
    }).onDelete('cascade'),
    index('user_permissions_permission').on(table.permissionId),
    index('user_permissions_group_idx').on(table.groupId, table.permissionId),
    check('user_permissions_effect_check', sql`${table.effect} IN ('ALLOW', 'DENY')`),
    check(
      'user_permissions_check',
      sql`${table.validUntil} IS NULL OR ${table.validUntil} > ${table.validFrom}`,
    ),
  ],
);
