import { sql } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';
import { withTransactionScope } from '../../../../shared/database/transaction-scope.ts';
import type { DomainEventPublisher } from '../../../../shared/domain/domain-event.ts';
import {
  ASSIGNMENT_OUT_OF_SCOPE,
  inSerializableTransaction,
  LAST_GLOBAL_ADMINISTRATOR,
  pgErrorCode,
  type Transaction,
} from '../../../../shared/database/serializable.ts';
import { ConflictError, ValidationError } from '../../../../shared/errors/index.ts';
import type {
  ChangeContext,
  NewException,
  NewPermission,
  PermissionCatalogRepository,
  PermissionChanges,
  PermissionModule,
  RoleOption,
  UserAccessRepository,
} from '../../application/ports/permission-ports.ts';
import {
  USER_ROLES_CHANGED,
  USER_ROLES_CHANGED_VERSION,
  type UserRolesChangedPayload,
} from '../../domain/permission-events.ts';
import type {
  ExceptionEffect,
  Permission,
  PermissionException,
  PermissionSummary,
  RoleAssignment,
} from '../../domain/permission.ts';

/**
 * `iam.*` tables come from the baseline SQL and migration 0002; their Drizzle mapping
 * (auth/infrastructure/persistence/schemas/iam.schema.ts) only keeps the snapshot faithful.
 * Queries are parameterized `sql`.
 *
 * Scope: this repository manages GLOBAL access only. Every read and write of iam.user_roles /
 * iam.user_permissions filters `group_id IS NULL`, so assignments that belong to a security
 * group are never listed, replaced or removed from here. Global roles are those with
 * `group_id IS NULL`; custom roles of a group are never offered or granted globally.
 */

const ADMINISTRATOR_ROLE_CODE = 'administrator';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Executor = Database | Transaction;

const toDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));
const toNullableDate = (value: Date | string | null) => (value === null ? null : toDate(value));

/** Errors PostgreSQL raises when two changes cross; the client may simply retry. */
function translate(alreadyExists: string) {
  return (error: unknown): never => {
    const code = pgErrorCode(error);
    if (code === '23505') {
      throw new ConflictError(alreadyExists, 'It already exists.', { cause: error });
    }
    if (code === '23503' || code === '40001' || code === '40P01') {
      throw new ConflictError('ACCESS_CONCURRENT_CHANGE', 'It changed while saving. Try again.', {
        cause: error,
      });
    }
    // Database guards (migration 0002): the backend checks these first; reaching them means a
    // concurrent change, so the answer is the same the use case would give.
    if (code === LAST_GLOBAL_ADMINISTRATOR) {
      throw new ConflictError(
        'LAST_ADMINISTRATOR',
        'This is the last active administrator; give the role to someone else first.',
        { cause: error },
      );
    }
    if (code === ASSIGNMENT_OUT_OF_SCOPE) {
      throw new ValidationError('The assignment is outside its scope.', [], { cause: error });
    }
    throw error;
  };
}

const validRequestId = (context: ChangeContext) =>
  context.requestId !== null && UUID.test(context.requestId) ? context.requestId : null;

async function audit(
  tx: Transaction,
  context: ChangeContext,
  event: {
    action: string;
    entityType: string;
    entityId: number;
    oldValues: object | null;
    newValues: object | null;
  },
) {
  const requestId = validRequestId(context);
  const result = await tx.execute<{ id: number }>(sql`
    INSERT INTO audit.events (actor_user_id, action, entity_type, entity_id, old_values, new_values,
                              ip_address, request_id)
    VALUES (${context.actorUserId}, ${event.action}, ${event.entityType}, ${event.entityId},
            ${event.oldValues === null ? null : JSON.stringify(event.oldValues)}::jsonb,
            ${event.newValues === null ? null : JSON.stringify(event.newValues)}::jsonb,
            ${context.ipAddress}::inet, ${requestId}::uuid)
    RETURNING id
  `);
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error('The audit event was not stored.');
  // Keys the platform event published with the change (idempotency across retries).
  return id;
}

const idArray = (ids: readonly number[]) =>
  ids.length === 0
    ? sql`ARRAY[]::int[]`
    : sql`ARRAY[${sql.join(
        ids.map((id) => sql`${id}::int`),
        sql`, `,
      )}]`;

// ---------------------------------------------------------------------------------------------
// Catalog

interface PermissionRow extends Record<string, unknown> {
  id: number;
  code: string;
  name: string;
  action: string;
  description: string | null;
  is_active: boolean;
  is_system: boolean;
  module_id: number;
  module_code: string;
  module_name: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const PERMISSION_COLUMNS = sql.raw(`
  p.id, p.code, p.name, p.action, p.description, p.is_active, p.is_system, p.module_id,
  m.code AS module_code, m.name AS module_name, p.created_at, p.updated_at
`);

const toPermission = (row: PermissionRow): Permission => ({
  id: row.id,
  code: row.code,
  name: row.name,
  action: row.action,
  description: row.description,
  isActive: row.is_active,
  isSystem: row.is_system,
  moduleId: row.module_id,
  moduleCode: row.module_code,
  moduleName: row.module_name,
  createdAt: toDate(row.created_at),
  updatedAt: toDate(row.updated_at),
});

async function selectPermission(
  tx: Transaction,
  id: number,
  lock: boolean,
): Promise<Permission | null> {
  const result = await tx.execute<PermissionRow>(sql`
    SELECT ${PERMISSION_COLUMNS}
    FROM iam.permissions p JOIN config.modules m ON m.id = p.module_id
    WHERE p.id = ${id} ${lock ? sql`FOR UPDATE OF p` : sql``}
  `);
  const row = result.rows[0];
  return row === undefined ? null : toPermission(row);
}

const permissionAudit = (permission: Permission) => ({
  code: permission.code,
  name: permission.name,
  description: permission.description,
  isActive: permission.isActive,
});

export function createPostgresPermissionCatalogRepository(
  db: Database,
): PermissionCatalogRepository {
  const serializable = <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
    inSerializableTransaction(db, work).catch(translate('PERMISSION_ALREADY_EXISTS'));

  return {
    async listAll() {
      const result = await db.execute<
        PermissionRow & { role_count: number; exception_count: number }
      >(sql`
        SELECT ${PERMISSION_COLUMNS},
          (SELECT count(*)::int FROM iam.role_permissions rp WHERE rp.permission_id = p.id)
            AS role_count,
          (SELECT count(*)::int FROM iam.user_permissions up
            WHERE up.permission_id = p.id AND (up.valid_until IS NULL OR up.valid_until > now()))
            AS exception_count
        FROM iam.permissions p JOIN config.modules m ON m.id = p.module_id
      `);
      return result.rows.map((row): PermissionSummary => ({
        ...toPermission(row),
        roleCount: row.role_count,
        exceptionCount: row.exception_count,
      }));
    },

    async findModule(id) {
      const result = await db.execute<PermissionModule & Record<string, unknown>>(
        sql`SELECT id, code, name, type FROM config.modules WHERE id = ${id}`,
      );
      return result.rows[0] ?? null;
    },

    create: (permission: NewPermission, context) =>
      serializable(async (tx) => {
        const inserted = await tx.execute<{ id: number }>(sql`
          INSERT INTO iam.permissions (module_id, code, name, action, description, is_system)
          VALUES (${permission.moduleId}, ${permission.code}, ${permission.name},
                  ${permission.action}, ${permission.description}, false)
          RETURNING id
        `);
        const id = inserted.rows[0]?.id;
        if (id === undefined) throw new Error('INSERT ... RETURNING returned no row');
        // Administrators hold every permission, including new ones.
        await tx.execute(sql`
          INSERT INTO iam.role_permissions (role_id, permission_id, assigned_by)
          SELECT r.id, ${id}, ${context.actorUserId}
          FROM iam.roles r
          WHERE r.code = ${ADMINISTRATOR_ROLE_CODE} AND r.is_system AND r.group_id IS NULL
        `);
        const created = await selectPermission(tx, id, false);
        if (created === null) throw new Error('Permission vanished inside its own transaction');
        await audit(tx, context, {
          action: 'permission.created',
          entityType: 'iam.permission',
          entityId: id,
          oldValues: null,
          newValues: permissionAudit(created),
        });
        return created;
      }),

    update: (id, changes: PermissionChanges, context) =>
      serializable(async (tx) => {
        const before = await selectPermission(tx, id, true);
        if (before === null) return null;
        await tx.execute(sql`
          UPDATE iam.permissions
          SET name = ${changes.name}, description = ${changes.description},
              is_active = ${changes.isActive}
          WHERE id = ${id}
        `);
        const after = await selectPermission(tx, id, false);
        if (after === null) throw new Error('Permission vanished inside its own transaction');
        await audit(tx, context, {
          action: 'permission.updated',
          entityType: 'iam.permission',
          entityId: id,
          oldValues: permissionAudit(before),
          newValues: permissionAudit(after),
        });
        return after;
      }),

    remove: (id, context) =>
      serializable(async (tx) => {
        const before = await selectPermission(tx, id, true);
        if (before === null) return false;
        // Security groups only reference permissions; the global API never removes their catalog
        // (nor, through it, the grants and exceptions given inside a group).
        const inGroups = await tx.execute(
          sql`SELECT 1 FROM iam.group_permissions WHERE permission_id = ${id} LIMIT 1`,
        );
        if (inGroups.rows.length > 0) {
          throw new ConflictError(
            'PERMISSION_IN_USE_BY_GROUP',
            'A security group includes this permission. Remove it from the group first.',
          );
        }
        const roles = await tx.execute<{ code: string }>(sql`
          DELETE FROM iam.role_permissions rp USING iam.roles r
          WHERE rp.permission_id = ${id} AND r.id = rp.role_id
          RETURNING r.code
        `);
        const exceptions = await tx.execute(
          sql`DELETE FROM iam.user_permissions WHERE permission_id = ${id} RETURNING user_id`,
        );
        await tx.execute(sql`DELETE FROM iam.permissions WHERE id = ${id}`);
        await audit(tx, context, {
          action: 'permission.deleted',
          entityType: 'iam.permission',
          entityId: id,
          oldValues: {
            ...permissionAudit(before),
            roles: roles.rows.map((row) => row.code).sort(),
            exceptionCount: exceptions.rows.length,
          },
          newValues: null,
        });
        return true;
      }),
  };
}

// ---------------------------------------------------------------------------------------------
// Access of one person

interface AssignmentRow extends Record<string, unknown> {
  role_id: number;
  code: string;
  name: string;
  is_active: boolean;
  is_system: boolean;
  valid_from: Date | string;
  valid_until: Date | string | null;
}

interface ExceptionRow extends Record<string, unknown> {
  permission_id: number;
  code: string;
  effect: ExceptionEffect;
  reason: string;
  valid_from: Date | string;
  valid_until: Date | string | null;
}

/** Assignments and exceptions that have not expired (current or scheduled). */
const NOT_EXPIRED = sql.raw('(valid_until IS NULL OR valid_until > now())');

/** Names of the current global roles, for the event payload (people read names, not codes). */
async function roleNamesOf(db: Executor, userId: number): Promise<string[]> {
  const result = await db.execute<{ name: string }>(sql`
    SELECT r.name FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
    WHERE ur.user_id = ${userId} AND ur.group_id IS NULL
      AND (ur.valid_until IS NULL OR ur.valid_until > now())
    ORDER BY lower(r.name), r.id
  `);
  return result.rows.map((row) => row.name);
}

async function roleCodesOf(db: Executor, userId: number): Promise<string[]> {
  const result = await db.execute<{ code: string }>(sql`
    SELECT r.code FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
    WHERE ur.user_id = ${userId} AND ur.group_id IS NULL
      AND (ur.valid_until IS NULL OR ur.valid_until > now())
    ORDER BY r.code
  `);
  return result.rows.map((row) => row.code);
}

async function exceptionOf(db: Executor, userId: number, permissionId: number) {
  const result = await db.execute<ExceptionRow>(sql`
    SELECT up.permission_id, p.code, up.effect, up.reason, up.valid_from, up.valid_until
    FROM iam.user_permissions up JOIN iam.permissions p ON p.id = up.permission_id
    WHERE up.user_id = ${userId} AND up.permission_id = ${permissionId} AND up.group_id IS NULL
    FOR UPDATE OF up
  `);
  const row = result.rows[0];
  return row === undefined
    ? null
    : {
        permission: row.code,
        effect: row.effect,
        reason: row.reason,
        validFrom: toDate(row.valid_from).toISOString(),
        validUntil: toNullableDate(row.valid_until)?.toISOString() ?? null,
      };
}

/** Changes to roles or exceptions raise the version, for anything that caches permissions. */
const bumpPermissionsVersion = (tx: Transaction, userId: number) =>
  tx.execute(
    sql`UPDATE auth.users SET permissions_version = permissions_version + 1 WHERE id = ${userId}`,
  );

/** `events` publishes the roles-changed event in the same transaction as the change (ADR-016). */
export function createPostgresUserAccessRepository(
  db: Database,
  events: DomainEventPublisher,
): UserAccessRepository {
  const serializable = <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
    inSerializableTransaction(db, work).catch(translate('ACCESS_CONCURRENT_CHANGE'));

  return {
    async findSubject(userId) {
      const result = await db.execute<{
        id: number;
        email: string;
        status: string;
        first_name: string;
        last_name: string;
      }>(sql`SELECT id, email, status, first_name, last_name FROM auth.users WHERE id = ${userId}`);
      const row = result.rows[0];
      return row === undefined
        ? null
        : {
            id: row.id,
            email: row.email,
            status: row.status,
            displayName: `${row.first_name} ${row.last_name}`.trim(),
          };
    },

    async listAssignments(userId) {
      const result = await db.execute<AssignmentRow>(sql`
        SELECT ur.role_id, r.code, r.name, r.is_active, r.is_system, ur.valid_from, ur.valid_until
        FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
        WHERE ur.user_id = ${userId} AND ur.group_id IS NULL AND ${NOT_EXPIRED}
        ORDER BY r.name
      `);
      return result.rows.map((row): RoleAssignment => ({
        roleId: row.role_id,
        code: row.code,
        name: row.name,
        isActive: row.is_active,
        isSystem: row.is_system,
        validFrom: toDate(row.valid_from),
        validUntil: toNullableDate(row.valid_until),
      }));
    },

    async listExceptions(userId) {
      const result = await db.execute<ExceptionRow>(sql`
        SELECT up.permission_id, p.code, up.effect, up.reason, up.valid_from, up.valid_until
        FROM iam.user_permissions up JOIN iam.permissions p ON p.id = up.permission_id
        WHERE up.user_id = ${userId} AND up.group_id IS NULL AND ${NOT_EXPIRED}
      `);
      return result.rows.map((row): PermissionException => ({
        permissionId: row.permission_id,
        effect: row.effect,
        reason: row.reason,
        validFrom: toDate(row.valid_from),
        validUntil: toNullableDate(row.valid_until),
      }));
    },

    async listRoles() {
      const result = await db.execute<{
        id: number;
        code: string;
        name: string;
        is_active: boolean;
        is_system: boolean;
        permission_ids: number[] | null;
      }>(sql`
        SELECT r.id, r.code, r.name, r.is_active, r.is_system,
          (SELECT array_agg(rp.permission_id) FROM iam.role_permissions rp WHERE rp.role_id = r.id)
            AS permission_ids
        FROM iam.roles r
        WHERE r.group_id IS NULL
        ORDER BY r.is_system DESC, r.name
      `);
      return result.rows.map((row): RoleOption => ({
        id: row.id,
        code: row.code,
        name: row.name,
        isActive: row.is_active,
        isSystem: row.is_system,
        permissionIds: row.permission_ids ?? [],
      }));
    },

    async countOtherGlobalAdministrators(exceptUserId) {
      // Same rule as the database guard (keep_global_administrator): only administrators whose
      // global assignment never expires keep the platform administered.
      const result = await db.execute<{ total: number }>(sql`
        SELECT count(*)::int AS total FROM auth.users u
        WHERE u.id <> ${exceptUserId} AND iam.is_permanent_global_administrator(u.id)
      `);
      return result.rows[0]?.total ?? 0;
    },

    async roleMatrix() {
      const roles = await db.execute<{
        id: number;
        code: string;
        name: string;
        is_system: boolean;
        is_active: boolean;
      }>(sql`
        SELECT id, code, name, is_system, is_active FROM iam.roles
        WHERE group_id IS NULL ORDER BY is_system DESC, name
      `);
      const grants = await db.execute<{ role_id: number; permission_id: number }>(
        sql`SELECT rp.role_id, rp.permission_id FROM iam.role_permissions rp
             JOIN iam.roles r ON r.id = rp.role_id WHERE r.group_id IS NULL`,
      );
      return {
        roles: roles.rows.map((row) => ({
          id: row.id,
          code: row.code,
          name: row.name,
          isSystem: row.is_system,
          isActive: row.is_active,
        })),
        grants: grants.rows.map((row) => ({
          roleId: row.role_id,
          permissionId: row.permission_id,
        })),
      };
    },

    replaceRoles: (userId, roleIds, context) =>
      serializable(async (tx) => {
        const before = await roleCodesOf(tx, userId);
        const keep = idArray(roleIds);
        await tx.execute(sql`
          DELETE FROM iam.user_roles
          WHERE user_id = ${userId} AND group_id IS NULL AND NOT (role_id = ANY(${keep}))
        `);
        if (roleIds.length > 0) {
          // New roles start now; an expired assignment of the same role starts again.
          await tx.execute(sql`
            INSERT INTO iam.user_roles (user_id, role_id, group_id, assigned_by)
            SELECT ${userId}, unnest(${keep}), NULL, ${context.actorUserId}
            -- NULLS NOT DISTINCT: the existing global row (group_id NULL) is the conflict target;
            -- rows of a group never collide with it.
            ON CONFLICT ON CONSTRAINT user_roles_scope_unique DO UPDATE
              SET valid_from = now(), valid_until = NULL, assigned_by = EXCLUDED.assigned_by
              WHERE iam.user_roles.valid_until IS NOT NULL AND iam.user_roles.valid_until <= now()
          `);
        }
        const after = await roleCodesOf(tx, userId);
        if (before.join() === after.join()) return;
        await bumpPermissionsVersion(tx, userId);
        const auditId = await audit(tx, context, {
          action: 'user.roles_changed',
          entityType: 'auth.user',
          entityId: userId,
          oldValues: { roles: before },
          newValues: { roles: after },
        });
        const payload: UserRolesChangedPayload = {
          subjectUserId: userId,
          roleNames: await roleNamesOf(tx, userId),
        };
        await withTransactionScope(tx, (scope) =>
          events.publish(scope, [
            {
              type: USER_ROLES_CHANGED,
              version: USER_ROLES_CHANGED_VERSION,
              aggregateType: 'auth.user',
              aggregateId: userId,
              idempotencyKey: `${USER_ROLES_CHANGED}:${auditId}`,
              payload: { ...payload },
              actorUserId: context.actorUserId,
              requestId: validRequestId(context),
            },
          ]),
        );
      }),

    setException: (userId, permissionId, exception: NewException, context) =>
      serializable(async (tx) => {
        const before = await exceptionOf(tx, userId, permissionId);
        await tx.execute(sql`
          INSERT INTO iam.user_permissions
            (user_id, permission_id, group_id, effect, reason, valid_from, valid_until, assigned_by)
          VALUES (${userId}, ${permissionId}, NULL, ${exception.effect}, ${exception.reason},
                  ${exception.validFrom.toISOString()}::timestamptz,
                  ${exception.validUntil?.toISOString() ?? null}::timestamptz,
                  ${context.actorUserId})
          ON CONFLICT ON CONSTRAINT user_permissions_scope_unique DO UPDATE
            SET effect = EXCLUDED.effect, reason = EXCLUDED.reason,
                valid_from = EXCLUDED.valid_from, valid_until = EXCLUDED.valid_until,
                assigned_by = EXCLUDED.assigned_by
        `);
        await bumpPermissionsVersion(tx, userId);
        await audit(tx, context, {
          action: 'user.permission_exception_set',
          entityType: 'auth.user',
          entityId: userId,
          oldValues: before,
          newValues: await exceptionOf(tx, userId, permissionId),
        });
      }),

    removeException: (userId, permissionId, context) =>
      serializable(async (tx) => {
        const before = await exceptionOf(tx, userId, permissionId);
        if (before === null) return false;
        await tx.execute(sql`
          DELETE FROM iam.user_permissions
          WHERE user_id = ${userId} AND permission_id = ${permissionId} AND group_id IS NULL
        `);
        await bumpPermissionsVersion(tx, userId);
        await audit(tx, context, {
          action: 'user.permission_exception_removed',
          entityType: 'auth.user',
          entityId: userId,
          oldValues: before,
          newValues: null,
        });
        return true;
      }),
  };
}
