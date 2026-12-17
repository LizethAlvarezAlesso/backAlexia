import { sql } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';
import {
  ASSIGNMENT_OUT_OF_SCOPE,
  inSerializableTransaction,
  LAST_GLOBAL_ADMINISTRATOR,
  pgErrorCode,
  type Transaction,
} from '../../../../shared/database/serializable.ts';
import { ConflictError } from '../../../../shared/errors/index.ts';
import type {
  ChangeContext,
  NewRole,
  RoleChanges,
  RoleRepository,
} from '../../application/ports/role-ports.ts';
import type { PermissionEntry, Role, RoleSummary } from '../../domain/role.ts';

/**
 * `iam.roles` comes from the baseline SQL and has no Drizzle table on purpose (a definition
 * would make `db:generate` create it again). Queries are parameterized `sql`.
 */

interface RoleRow extends Record<string, unknown> {
  id: number;
  code: string;
  name: string;
  description: string | null;
  is_system: boolean;
  is_active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RoleSummaryRow extends RoleRow {
  permission_count: number;
  user_count: number;
}

const ROLE_COLUMNS = sql.raw(
  'r.id, r.code, r.name, r.description, r.is_system, r.is_active, r.created_at, r.updated_at',
);
const COUNTS = sql`
  (SELECT count(*)::int FROM iam.role_permissions rp WHERE rp.role_id = r.id) AS permission_count,
  (SELECT count(*)::int FROM iam.user_roles ur
    WHERE ur.role_id = r.id AND (ur.valid_until IS NULL OR ur.valid_until > now())) AS user_count
`;
const ENTITY_TYPE = 'iam.role';
/**
 * This repository administers GLOBAL roles only. A custom role of a security group
 * (group_id NOT NULL) is invisible here: it cannot be listed, read, edited or deleted through
 * the global roles API (it reads as "not found").
 */
const GLOBAL_ROLE = sql.raw('r.group_id IS NULL');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const toDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));

function toRole(row: RoleRow): Role {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    isSystem: row.is_system,
    isActive: row.is_active,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

const toSummary = (row: RoleSummaryRow): RoleSummary => ({
  ...toRole(row),
  permissionCount: row.permission_count,
  userCount: row.user_count,
});

function translate(error: unknown): never {
  const code = pgErrorCode(error);
  if (code === '23505') {
    throw new ConflictError('ROLE_ALREADY_EXISTS', 'Another role already uses that code.', {
      cause: error,
    });
  }
  if (code === '23503') {
    // A permission was deleted, or someone was given the role, while saving.
    throw new ConflictError('ROLE_CONCURRENT_CHANGE', 'The role changed while saving. Try again.', {
      cause: error,
    });
  }
  if (code === '40001' || code === '40P01') {
    throw new ConflictError('ROLE_CONCURRENT_CHANGE', 'The role changed while saving. Try again.', {
      cause: error,
    });
  }
  // Database guards (migration 0002), reached only by a concurrent change.
  if (code === LAST_GLOBAL_ADMINISTRATOR) {
    throw new ConflictError(
      'LAST_ADMINISTRATOR',
      'This is the last active administrator; give the role to someone else first.',
      { cause: error },
    );
  }
  if (code === ASSIGNMENT_OUT_OF_SCOPE) {
    throw new ConflictError('ROLE_CONCURRENT_CHANGE', 'The role changed while saving. Try again.', {
      cause: error,
    });
  }
  throw error;
}

async function audit(
  tx: Transaction,
  context: ChangeContext,
  event: { action: string; entityId: number; oldValues: object | null; newValues: object | null },
) {
  const requestId =
    context.requestId !== null && UUID.test(context.requestId) ? context.requestId : null;
  await tx.execute(sql`
    INSERT INTO audit.events (actor_user_id, action, entity_type, entity_id, old_values, new_values,
                              ip_address, request_id)
    VALUES (${context.actorUserId}, ${event.action}, ${ENTITY_TYPE}, ${event.entityId},
            ${event.oldValues === null ? null : JSON.stringify(event.oldValues)}::jsonb,
            ${event.newValues === null ? null : JSON.stringify(event.newValues)}::jsonb,
            ${context.ipAddress}::inet, ${requestId}::uuid)
  `);
}

async function permissionCodesOf(tx: Transaction, roleId: number): Promise<string[]> {
  const result = await tx.execute<{ code: string }>(sql`
    SELECT p.code FROM iam.role_permissions rp JOIN iam.permissions p ON p.id = rp.permission_id
    WHERE rp.role_id = ${roleId} ORDER BY p.code
  `);
  return result.rows.map((row) => row.code);
}

/** Audited view: the role and the codes of its permissions, nothing secret. */
const auditValues = (role: Role, permissions: readonly string[]) => ({
  code: role.code,
  name: role.name,
  description: role.description,
  isActive: role.isActive,
  permissions,
});

async function replacePermissions(
  tx: Transaction,
  roleId: number,
  permissionIds: readonly number[],
  actorUserId: number,
) {
  const ids = sql.join(
    permissionIds.map((id) => sql`${id}::int`),
    sql`, `,
  );
  const keep = permissionIds.length === 0 ? sql`ARRAY[]::int[]` : sql`ARRAY[${ids}]`;
  await tx.execute(sql`
    DELETE FROM iam.role_permissions
    WHERE role_id = ${roleId} AND NOT (permission_id = ANY(${keep}))
  `);
  if (permissionIds.length === 0) return;
  await tx.execute(sql`
    INSERT INTO iam.role_permissions (role_id, permission_id, assigned_by)
    SELECT ${roleId}, unnest(${keep}), ${actorUserId}
    ON CONFLICT DO NOTHING
  `);
}

async function selectRole(tx: Transaction, id: number): Promise<Role | null> {
  const result = await tx.execute<RoleRow>(
    sql`SELECT ${ROLE_COLUMNS} FROM iam.roles r WHERE r.id = ${id} AND ${GLOBAL_ROLE} FOR UPDATE`,
  );
  const row = result.rows[0];
  return row === undefined ? null : toRole(row);
}

export function createPostgresRoleRepository(db: Database): RoleRepository {
  const serializable = <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
    inSerializableTransaction(db, work).catch(translate);

  return {
    async listAll() {
      const result = await db.execute<RoleSummaryRow>(
        sql`SELECT ${ROLE_COLUMNS}, ${COUNTS} FROM iam.roles r WHERE ${GLOBAL_ROLE}`,
      );
      return result.rows.map(toSummary);
    },

    async findById(id) {
      const result = await db.execute<RoleSummaryRow & { permission_ids: number[] | null }>(sql`
        SELECT ${ROLE_COLUMNS}, ${COUNTS},
          (SELECT array_agg(rp.permission_id) FROM iam.role_permissions rp WHERE rp.role_id = r.id)
            AS permission_ids
        FROM iam.roles r WHERE r.id = ${id} AND ${GLOBAL_ROLE}
      `);
      const row = result.rows[0];
      return row === undefined
        ? null
        : { ...toSummary(row), permissionIds: row.permission_ids ?? [] };
    },

    async listPermissions() {
      const result = await db.execute<{
        id: number;
        code: string;
        name: string;
        action: string;
        module_id: number;
        module_code: string;
        module_name: string;
      }>(sql`
        WITH RECURSIVE chain AS (
          SELECT m.id AS module_id, m.parent_id, m.is_active FROM config.modules m
          UNION ALL
          SELECT c.module_id, p.parent_id, p.is_active
          FROM chain c JOIN config.modules p ON p.id = c.parent_id
        ), usable AS (
          SELECT module_id FROM chain GROUP BY module_id HAVING bool_and(is_active)
        )
        SELECT p.id, p.code, p.name, p.action, m.id AS module_id, m.code AS module_code,
               m.name AS module_name
        FROM iam.permissions p
        JOIN config.modules m ON m.id = p.module_id
        JOIN usable u ON u.module_id = m.id
        WHERE p.is_active
        ORDER BY m.code, (p.action = 'access') DESC, p.code
      `);
      return result.rows.map((row): PermissionEntry => ({
        id: row.id,
        code: row.code,
        name: row.name,
        action: row.action,
        moduleId: row.module_id,
        moduleCode: row.module_code,
        moduleName: row.module_name,
      }));
    },

    create: (role: NewRole, context) =>
      serializable(async (tx) => {
        const inserted = await tx.execute<RoleRow>(sql`
          INSERT INTO iam.roles (code, name, description, is_active, is_system, created_by)
          VALUES (${role.code}, ${role.name}, ${role.description}, ${role.isActive}, false,
                  ${context.actorUserId})
          RETURNING id, code, name, description, is_system, is_active, created_at, updated_at
        `);
        const row = inserted.rows[0];
        if (row === undefined) throw new Error('INSERT ... RETURNING returned no row');
        const created = toRole(row);
        await replacePermissions(tx, created.id, role.permissionIds, context.actorUserId);
        await audit(tx, context, {
          action: 'role.created',
          entityId: created.id,
          oldValues: null,
          newValues: auditValues(created, await permissionCodesOf(tx, created.id)),
        });
        return created;
      }),

    update: (id, changes: RoleChanges, context) =>
      serializable(async (tx) => {
        const before = await selectRole(tx, id);
        if (before === null) return null;
        const permissionsBefore = await permissionCodesOf(tx, id);

        await tx.execute(sql`
          UPDATE iam.roles
          SET name = ${changes.name}, description = ${changes.description},
              is_active = ${changes.isActive}
          WHERE id = ${id}
        `);
        if (changes.permissionIds !== null) {
          await replacePermissions(tx, id, changes.permissionIds, context.actorUserId);
        }

        const after = await selectRole(tx, id);
        if (after === null) throw new Error('Role vanished inside its own transaction');
        await audit(tx, context, {
          action: 'role.updated',
          entityId: id,
          oldValues: auditValues(before, permissionsBefore),
          newValues: auditValues(after, await permissionCodesOf(tx, id)),
        });
        return after;
      }),

    remove: (id, context) =>
      serializable(async (tx) => {
        const before = await selectRole(tx, id);
        if (before === null) return false;
        // Security groups only reference roles; the global API never removes their catalog.
        const offered = await tx.execute(
          sql`SELECT 1 FROM iam.group_roles WHERE role_id = ${id} LIMIT 1`,
        );
        if (offered.rows.length > 0) {
          throw new ConflictError(
            'ROLE_IN_USE_BY_GROUP',
            'A security group offers this role. Remove it from the group first.',
          );
        }
        const permissions = await permissionCodesOf(tx, id);
        await tx.execute(sql`DELETE FROM iam.role_permissions WHERE role_id = ${id}`);
        // Expired assignments only: current ones block the deletion (checked by the use case;
        // a new one made meanwhile fails here with a foreign-key error).
        await tx.execute(sql`
          DELETE FROM iam.user_roles
          WHERE role_id = ${id} AND valid_until IS NOT NULL AND valid_until <= now()
        `);
        await tx.execute(sql`DELETE FROM iam.roles WHERE id = ${id}`);
        await audit(tx, context, {
          action: 'role.deleted',
          entityId: id,
          oldValues: auditValues(before, permissions),
          newValues: null,
        });
        return true;
      }),
  };
}
