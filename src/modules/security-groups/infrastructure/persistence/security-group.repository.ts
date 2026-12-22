import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';
import { withTransactionScope } from '../../../../shared/database/transaction-scope.ts';
import type { DomainEvent, DomainEventPublisher } from '../../../../shared/domain/domain-event.ts';
import {
  ASSIGNMENT_OUT_OF_SCOPE,
  inSerializableTransaction,
  pgErrorCode,
  SECURITY_GROUP_CODE_IMMUTABLE,
  type Transaction,
} from '../../../../shared/database/serializable.ts';
import { ConflictError, ValidationError } from '../../../../shared/errors/index.ts';
import type {
  ChangeContext,
  SecurityGroupRepository,
} from '../../application/ports/security-group-ports.ts';
import {
  SECURITY_GROUP_ADMIN_APPOINTED,
  SECURITY_GROUP_ADMIN_APPOINTED_VERSION,
  SECURITY_GROUP_MEMBER_ADDED,
  SECURITY_GROUP_MEMBER_ADDED_VERSION,
  type SecurityGroupAdminAppointedPayload,
  type SecurityGroupMemberAddedPayload,
} from '../../domain/security-group-events.ts';
import type {
  CatalogPermission,
  CustomRole,
  GroupException,
  GroupMember,
  SecurityGroupSummary,
} from '../../domain/security-group.ts';

/**
 * Security groups on PostgreSQL (tables of migration 0002, mapped for the snapshot in the auth
 * module's iam.schema.ts). Queries are parameterized `sql`. Every write:
 *  - runs SERIALIZABLE with bounded retries;
 *  - touches only rows of its group (`group_id = $group`), never global assignments;
 *  - writes its `audit.events` row in the same transaction (entity `iam.security_group`);
 *  - bumps `permissions_version` of the people whose access changed.
 * The database triggers stay the last line: protected roles, foreign custom roles and
 * permissions outside the catalog are rejected there too (AL002).
 */

const ENTITY_TYPE = 'iam.security_group';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const toDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));
const toNullableDate = (value: Date | string | null) => (value === null ? null : toDate(value));
const idArray = (ids: readonly number[]): SQL =>
  ids.length === 0
    ? sql`ARRAY[]::int[]`
    : sql`ARRAY[${sql.join(
        ids.map((id) => sql`${id}::int`),
        sql`, `,
      )}]`;
const NOT_EXPIRED = (alias: string) =>
  sql.raw(`(${alias}.valid_until IS NULL OR ${alias}.valid_until > now())`);

function translate(alreadyExists: string) {
  return (error: unknown): never => {
    const code = pgErrorCode(error);
    if (code === '23505') {
      throw new ConflictError(alreadyExists, 'Another record already uses that code.', {
        cause: error,
      });
    }
    if (code === '23503' || code === '40001' || code === '40P01') {
      throw new ConflictError(
        'SECURITY_GROUP_CONCURRENT_CHANGE',
        'The group changed while saving. Try again.',
        { cause: error },
      );
    }
    // Database guards (migration 0002): the use cases check first, so reaching them means a
    // concurrent change.
    if (code === ASSIGNMENT_OUT_OF_SCOPE) {
      throw new ValidationError('The change is outside the scope of the group.', [], {
        cause: error,
      });
    }
    if (code === SECURITY_GROUP_CODE_IMMUTABLE) {
      throw new ConflictError('SECURITY_GROUP_CODE_IMMUTABLE', 'The group code never changes.', {
        cause: error,
      });
    }
    throw error;
  };
}

const validRequestId = (context: ChangeContext) =>
  context.requestId !== null && UUID.test(context.requestId) ? context.requestId : null;

async function groupNameOf(tx: Transaction, groupId: number): Promise<string> {
  const result = await tx.execute<{ name: string }>(
    sql`SELECT name FROM iam.security_groups WHERE id = ${groupId}`,
  );
  return result.rows[0]?.name ?? '';
}

/** A platform event about a group, keyed by the audit event of the same change. */
function groupEvent(
  type: string,
  version: number,
  groupId: number,
  auditId: number,
  payload: object,
  context: ChangeContext,
): DomainEvent {
  return {
    type,
    version,
    aggregateType: ENTITY_TYPE,
    aggregateId: groupId,
    idempotencyKey: `${type}:${auditId}`,
    payload: { ...payload },
    actorUserId: context.actorUserId,
    requestId: validRequestId(context),
  };
}

async function audit(
  tx: Transaction,
  context: ChangeContext,
  event: { action: string; groupId: number; oldValues: object | null; newValues: object | null },
) {
  const requestId = validRequestId(context);
  const result = await tx.execute<{ id: number }>(sql`
    INSERT INTO audit.events (actor_user_id, action, entity_type, entity_id, old_values, new_values,
                              ip_address, request_id)
    VALUES (${context.actorUserId}, ${event.action}, ${ENTITY_TYPE}, ${event.groupId},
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

const bumpPermissionsVersion = (tx: Transaction, userIds: SQL) =>
  tx.execute(sql`
    UPDATE auth.users SET permissions_version = permissions_version + 1 WHERE id IN (${userIds})
  `);
const membersOf = (groupId: number) =>
  sql`SELECT user_id FROM iam.group_members WHERE group_id = ${groupId}`;

interface GroupRow extends Record<string, unknown> {
  id: number;
  code: string;
  name: string;
  description: string | null;
  is_active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
  member_count: number;
  admin_count: number;
}
const GROUP_SELECT = sql`
  SELECT g.id, g.code, g.name, g.description, g.is_active, g.created_at, g.updated_at,
    (SELECT count(*)::int FROM iam.group_members m WHERE m.group_id = g.id) AS member_count,
    (SELECT count(*)::int FROM iam.group_admins a
      WHERE a.group_id = g.id AND (a.valid_until IS NULL OR a.valid_until > now())) AS admin_count
  FROM iam.security_groups g
`;
const toGroup = (row: GroupRow): SecurityGroupSummary => ({
  id: row.id,
  code: row.code,
  name: row.name,
  description: row.description,
  isActive: row.is_active,
  createdAt: toDate(row.created_at),
  updatedAt: toDate(row.updated_at),
  memberCount: row.member_count,
  adminCount: row.admin_count,
});

interface PersonRow extends Record<string, unknown> {
  user_id: number;
  display_name: string;
  email: string;
  status: string;
}
const PERSON_COLUMNS = sql.raw(
  `u.id AS user_id, u.first_name || ' ' || u.last_name AS display_name, u.email, u.status`,
);

interface MemberRow extends PersonRow {
  username: string | null;
  added_at: Date | string;
  role_ids: number[];
}
/** A member with their current roles in the group (alias `m` = iam.group_members). */
const MEMBER_SELECT = sql`
  SELECT ${PERSON_COLUMNS}, u.username, m.created_at AS added_at,
    coalesce((SELECT array_agg(ur.role_id ORDER BY ur.role_id) FROM iam.user_roles ur
               WHERE ur.user_id = u.id AND ur.group_id = m.group_id
                 AND (ur.valid_until IS NULL OR ur.valid_until > now())), '{}') AS role_ids
  FROM iam.group_members m JOIN auth.users u ON u.id = m.user_id
`;
const toMember = (row: MemberRow): GroupMember => ({
  userId: row.user_id,
  displayName: row.display_name,
  email: row.email,
  status: row.status,
  username: row.username,
  addedAt: toDate(row.added_at),
  roleIds: row.role_ids,
});

interface PermissionRow extends Record<string, unknown> {
  id: number;
  code: string;
  name: string;
  module_code: string;
  module_name: string;
  module_path: { code: string; name: string }[] | null;
}
/**
 * A permission with its module and the module's ancestors, root first (alias `p` =
 * iam.permissions, `m` = its config.modules row). Depth is bounded against bad data.
 */
const PERMISSION_COLUMNS = sql.raw(`
  p.id, p.code, p.name, m.code AS module_code, m.name AS module_name,
  (WITH RECURSIVE up (id, parent_id, code, name, depth) AS (
     SELECT x.id, x.parent_id, x.code, x.name, 0 FROM config.modules x WHERE x.id = p.module_id
     UNION ALL
     SELECT x.id, x.parent_id, x.code, x.name, up.depth + 1
     FROM config.modules x JOIN up ON x.id = up.parent_id WHERE up.depth < 16)
   SELECT json_agg(json_build_object('code', up.code, 'name', up.name) ORDER BY up.depth DESC)
   FROM up) AS module_path`);
const toPermission = (row: PermissionRow): CatalogPermission => ({
  id: row.id,
  code: row.code,
  name: row.name,
  moduleCode: row.module_code,
  moduleName: row.module_name,
  modulePath: row.module_path ?? [{ code: row.module_code, name: row.module_name }],
});
const MODULE_ORDER = sql.raw('m.sort_order, m.name, p.code');

async function catalogCodes(tx: Transaction, groupId: number) {
  const result = await tx.execute<{ roles: string[] | null; permissions: string[] | null }>(sql`
    SELECT
      (SELECT array_agg(r.code ORDER BY r.code) FROM iam.group_roles gr
         JOIN iam.roles r ON r.id = gr.role_id WHERE gr.group_id = ${groupId}) AS roles,
      (SELECT array_agg(p.code ORDER BY p.code) FROM iam.group_permissions gp
         JOIN iam.permissions p ON p.id = gp.permission_id WHERE gp.group_id = ${groupId})
        AS permissions
  `);
  const row = result.rows[0];
  return { roles: row?.roles ?? [], permissions: row?.permissions ?? [] };
}

async function memberRoleCodes(tx: Transaction, groupId: number, userId: number) {
  const result = await tx.execute<{ code: string }>(sql`
    SELECT r.code FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
    WHERE ur.user_id = ${userId} AND ur.group_id = ${groupId} AND ${NOT_EXPIRED('ur')}
    ORDER BY r.code
  `);
  return result.rows.map((row) => row.code);
}

async function memberException(
  tx: Transaction,
  groupId: number,
  userId: number,
  permissionId: number,
) {
  const result = await tx.execute<{ code: string; effect: string; reason: string }>(sql`
    SELECT p.code, up.effect, up.reason
    FROM iam.user_permissions up JOIN iam.permissions p ON p.id = up.permission_id
    WHERE up.user_id = ${userId} AND up.group_id = ${groupId} AND up.permission_id = ${permissionId}
    FOR UPDATE OF up
  `);
  return result.rows[0] ?? null;
}

async function customRoleState(tx: Transaction, roleId: number) {
  const result = await tx.execute<{
    code: string;
    name: string;
    description: string | null;
    is_active: boolean;
    permissions: string[] | null;
  }>(sql`
    SELECT r.code, r.name, r.description, r.is_active,
      (SELECT array_agg(p.code ORDER BY p.code) FROM iam.role_permissions rp
         JOIN iam.permissions p ON p.id = rp.permission_id WHERE rp.role_id = r.id) AS permissions
    FROM iam.roles r WHERE r.id = ${roleId}
  `);
  const row = result.rows[0];
  return row === undefined
    ? null
    : {
        code: row.code,
        name: row.name,
        description: row.description,
        isActive: row.is_active,
        permissions: row.permissions ?? [],
      };
}

/**
 * `events` publishes member and delegated-administrator events in the same transaction as the
 * change (ADR-016).
 */
export function createPostgresSecurityGroupRepository(
  db: Database,
  events: DomainEventPublisher,
): SecurityGroupRepository {
  const publish = (tx: Transaction, event: DomainEvent) =>
    withTransactionScope(tx, (scope) => events.publish(scope, [event]));
  const serializable =
    (alreadyExists = 'SECURITY_GROUP_ALREADY_EXISTS') =>
    <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
      inSerializableTransaction(db, work).catch(translate(alreadyExists));
  const write = serializable();

  return {
    async listAll() {
      const result = await db.execute<GroupRow>(GROUP_SELECT);
      return result.rows.map(toGroup);
    },

    async listManagedGroupIds(userId) {
      const result = await db.execute<{ group_id: number }>(sql`
        SELECT ga.group_id FROM iam.group_admins ga
        WHERE ga.user_id = ${userId} AND iam.can_manage_group(${userId}, ga.group_id)
      `);
      return result.rows.map((row) => row.group_id);
    },

    async findById(groupId) {
      const result = await db.execute<GroupRow>(sql`${GROUP_SELECT} WHERE g.id = ${groupId}`);
      const row = result.rows[0];
      return row === undefined ? null : toGroup(row);
    },

    create: (group, context) =>
      write(async (tx) => {
        const inserted = await tx.execute<GroupRow>(sql`
          INSERT INTO iam.security_groups (code, name, description, created_by)
          VALUES (${group.code}, ${group.name}, ${group.description}, ${context.actorUserId})
          RETURNING id, code, name, description, is_active, created_at, updated_at,
                    0 AS member_count, 0 AS admin_count
        `);
        const row = inserted.rows[0];
        if (row === undefined) throw new Error('INSERT ... RETURNING returned no row');
        await audit(tx, context, {
          action: 'security_group.created',
          groupId: row.id,
          oldValues: null,
          newValues: { code: group.code, name: group.name, description: group.description },
        });
        return toGroup(row);
      }),

    update: (groupId, changes, context) =>
      write(async (tx) => {
        const before = await tx.execute<{
          name: string;
          description: string | null;
          is_active: boolean;
        }>(sql`
          SELECT name, description, is_active FROM iam.security_groups
          WHERE id = ${groupId} FOR UPDATE
        `);
        const old = before.rows[0];
        if (old === undefined) return;
        await tx.execute(sql`
          UPDATE iam.security_groups
          SET name = ${changes.name}, description = ${changes.description},
              is_active = ${changes.isActive}
          WHERE id = ${groupId}
        `);
        if (old.is_active !== changes.isActive) {
          // Activating or deactivating turns every grant of the group on or off.
          await bumpPermissionsVersion(tx, membersOf(groupId));
        }
        await audit(tx, context, {
          action: 'security_group.updated',
          groupId,
          oldValues: { name: old.name, description: old.description, isActive: old.is_active },
          newValues: changes,
        });
      }),

    async getCatalog(groupId) {
      const [roles, permissions] = await Promise.all([
        db.execute<{
          id: number;
          code: string;
          name: string;
          is_active: boolean;
          is_custom: boolean;
          permission_ids: number[];
        }>(sql`
          SELECT r.id, r.code, r.name, r.is_active, r.group_id IS NOT NULL AS is_custom,
            coalesce(array_agg(rp.permission_id ORDER BY rp.permission_id)
              FILTER (WHERE rp.permission_id IS NOT NULL), '{}') AS permission_ids
          FROM iam.group_roles gr
          JOIN iam.roles r ON r.id = gr.role_id
          LEFT JOIN iam.role_permissions rp ON rp.role_id = r.id
          WHERE gr.group_id = ${groupId}
          GROUP BY r.id
          ORDER BY r.name
        `),
        db.execute<PermissionRow>(sql`
          SELECT ${PERMISSION_COLUMNS}
          FROM iam.group_permissions gp
          JOIN iam.permissions p ON p.id = gp.permission_id
          JOIN config.modules m ON m.id = p.module_id
          WHERE gp.group_id = ${groupId}
          ORDER BY ${MODULE_ORDER}
        `),
      ]);
      return {
        roles: roles.rows.map((row) => ({
          id: row.id,
          code: row.code,
          name: row.name,
          isActive: row.is_active,
          isCustom: row.is_custom,
          permissionIds: row.permission_ids,
        })),
        permissions: permissions.rows.map(toPermission),
      };
    },

    async getCatalogOptions() {
      const [roles, permissions] = await Promise.all([
        db.execute<{
          id: number;
          code: string;
          name: string;
          is_active: boolean;
          permission_ids: number[];
        }>(sql`
          SELECT r.id, r.code, r.name, r.is_active,
            coalesce(array_agg(rp.permission_id ORDER BY rp.permission_id)
              FILTER (WHERE rp.permission_id IS NOT NULL), '{}') AS permission_ids
          FROM iam.roles r
          LEFT JOIN iam.role_permissions rp ON rp.role_id = r.id
          WHERE r.group_id IS NULL AND NOT r.is_system
          GROUP BY r.id
          ORDER BY r.name
        `),
        db.execute<PermissionRow>(sql`
          SELECT ${PERMISSION_COLUMNS}
          FROM iam.permissions p JOIN config.modules m ON m.id = p.module_id
          WHERE p.is_active AND p.code NOT LIKE 'admin.%'
          ORDER BY ${MODULE_ORDER}
        `),
      ]);
      return {
        roles: roles.rows.map((row) => ({
          id: row.id,
          code: row.code,
          name: row.name,
          isActive: row.is_active,
          permissionIds: row.permission_ids,
        })),
        permissions: permissions.rows.map(toPermission),
      };
    },

    async findRoleCandidates(roleIds) {
      if (roleIds.length === 0) return [];
      const result = await db.execute<{ id: number; is_system: boolean; group_id: number | null }>(
        sql`SELECT id, is_system, group_id FROM iam.roles WHERE id = ANY(${idArray(roleIds)})`,
      );
      return result.rows.map((row) => ({
        id: row.id,
        isSystem: row.is_system,
        groupId: row.group_id,
      }));
    },

    async findPermissionCandidates(permissionIds) {
      if (permissionIds.length === 0) return [];
      const result = await db.execute<{ id: number; code: string; is_active: boolean }>(sql`
        SELECT id, code, is_active FROM iam.permissions WHERE id = ANY(${idArray(permissionIds)})
      `);
      return result.rows.map((row) => ({ id: row.id, code: row.code, isActive: row.is_active }));
    },

    setCatalog: (groupId, catalog, context) =>
      write(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM iam.security_groups WHERE id = ${groupId} FOR UPDATE`);
        const before = await catalogCodes(tx, groupId);
        const keepPermissions = idArray(catalog.permissionIds);
        const keepRoles = idArray(catalog.roleIds);

        // What leaves the catalog leaves the group: count it for the audit trail first.
        const lost = await tx.execute<{ assignments: number; exceptions: number }>(sql`
          SELECT
            (SELECT count(*)::int FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
              WHERE ur.group_id = ${groupId} AND r.group_id IS NULL
                AND NOT (ur.role_id = ANY(${keepRoles}))) AS assignments,
            (SELECT count(*)::int FROM iam.user_permissions up
              WHERE up.group_id = ${groupId}
                AND NOT (up.permission_id = ANY(${keepPermissions}))) AS exceptions
        `);
        // Custom roles of the group lose the permissions that leave the catalog.
        await tx.execute(sql`
          DELETE FROM iam.role_permissions rp USING iam.roles r
          WHERE rp.role_id = r.id AND r.group_id = ${groupId}
            AND NOT (rp.permission_id = ANY(${keepPermissions}))
        `);
        // Cascades to the group's exceptions on those permissions.
        await tx.execute(sql`
          DELETE FROM iam.group_permissions
          WHERE group_id = ${groupId} AND NOT (permission_id = ANY(${keepPermissions}))
        `);
        await tx.execute(sql`
          INSERT INTO iam.group_permissions (group_id, permission_id, assigned_by)
          SELECT ${groupId}, unnest(${keepPermissions}), ${context.actorUserId}
          ON CONFLICT DO NOTHING
        `);
        // Global roles only: the group's own custom roles always stay offered. Cascades to the
        // assignments of the removed roles in the group.
        await tx.execute(sql`
          DELETE FROM iam.group_roles gr USING iam.roles r
          WHERE gr.role_id = r.id AND gr.group_id = ${groupId} AND r.group_id IS NULL
            AND NOT (gr.role_id = ANY(${keepRoles}))
        `);
        await tx.execute(sql`
          INSERT INTO iam.group_roles (group_id, role_id, assigned_by)
          SELECT ${groupId}, unnest(${keepRoles}), ${context.actorUserId}
          ON CONFLICT DO NOTHING
        `);
        const after = await catalogCodes(tx, groupId);
        if (JSON.stringify(before) === JSON.stringify(after)) return;
        await bumpPermissionsVersion(tx, membersOf(groupId));
        await audit(tx, context, {
          action: 'security_group.catalog_updated',
          groupId,
          oldValues: before,
          newValues: {
            ...after,
            removedAssignments: lost.rows[0]?.assignments ?? 0,
            removedExceptions: lost.rows[0]?.exceptions ?? 0,
          },
        });
      }),

    async findPerson(userId) {
      const result = await db.execute<PersonRow>(sql`
        SELECT ${PERSON_COLUMNS} FROM auth.users u
        WHERE u.id = ${userId} AND u.status <> 'DELETED'
      `);
      const row = result.rows[0];
      return row === undefined
        ? null
        : {
            userId: row.user_id,
            displayName: row.display_name,
            email: row.email,
            status: row.status,
          };
    },

    async listMembers(groupId) {
      const result = await db.execute<MemberRow>(sql`
        ${MEMBER_SELECT}
        WHERE m.group_id = ${groupId} AND u.status <> 'DELETED'
        ORDER BY lower(u.first_name), lower(u.last_name), u.id
      `);
      return result.rows.map(toMember);
    },

    addMember: (groupId, userId, context) =>
      write(async (tx) => {
        const inserted = await tx.execute(sql`
          INSERT INTO iam.group_members (group_id, user_id, assigned_by)
          VALUES (${groupId}, ${userId}, ${context.actorUserId})
          ON CONFLICT DO NOTHING
          RETURNING user_id
        `);
        if (inserted.rows.length === 0) return false;
        const auditId = await audit(tx, context, {
          action: 'security_group.member_added',
          groupId,
          oldValues: null,
          newValues: { userId },
        });
        const payload: SecurityGroupMemberAddedPayload = {
          subjectUserId: userId,
          groupId,
          groupName: await groupNameOf(tx, groupId),
        };
        await publish(
          tx,
          groupEvent(
            SECURITY_GROUP_MEMBER_ADDED,
            SECURITY_GROUP_MEMBER_ADDED_VERSION,
            groupId,
            auditId,
            payload,
            context,
          ),
        );
        return true;
      }),

    removeMember: (groupId, userId, context) =>
      write(async (tx) => {
        const roles = await memberRoleCodes(tx, groupId, userId);
        const exceptions = await tx.execute<{ code: string; effect: string }>(sql`
          SELECT p.code, up.effect FROM iam.user_permissions up
          JOIN iam.permissions p ON p.id = up.permission_id
          WHERE up.user_id = ${userId} AND up.group_id = ${groupId}
          ORDER BY p.code
        `);
        const admin = await tx.execute(sql`
          SELECT 1 FROM iam.group_admins WHERE group_id = ${groupId} AND user_id = ${userId}
        `);
        // Cascades: their roles, exceptions and appointment in this group (nothing global).
        const removed = await tx.execute(sql`
          DELETE FROM iam.group_members WHERE group_id = ${groupId} AND user_id = ${userId}
          RETURNING user_id
        `);
        if (removed.rows.length === 0) return false;
        await bumpPermissionsVersion(tx, sql`SELECT ${userId}::int`);
        await audit(tx, context, {
          action: 'security_group.member_removed',
          groupId,
          oldValues: {
            userId,
            roles,
            exceptions: exceptions.rows,
            wasGroupAdmin: admin.rows.length > 0,
          },
          newValues: null,
        });
        return true;
      }),

    async listAdmins(groupId) {
      const result = await db.execute<
        PersonRow & { valid_from: Date | string; valid_until: Date | string | null }
      >(sql`
        SELECT ${PERSON_COLUMNS}, a.valid_from, a.valid_until
        FROM iam.group_admins a JOIN auth.users u ON u.id = a.user_id
        WHERE a.group_id = ${groupId} AND ${NOT_EXPIRED('a')} AND u.status <> 'DELETED'
        ORDER BY lower(u.first_name), lower(u.last_name), u.id
      `);
      return result.rows.map((row) => ({
        userId: row.user_id,
        displayName: row.display_name,
        email: row.email,
        status: row.status,
        validFrom: toDate(row.valid_from),
        validUntil: toNullableDate(row.valid_until),
      }));
    },

    setAdmin: (groupId, userId, validUntil, context) =>
      write(async (tx) => {
        const before = await tx.execute<{ valid_until: Date | string | null; active: boolean }>(sql`
          SELECT valid_until, (valid_until IS NULL OR valid_until > now()) AS active
          FROM iam.group_admins
          WHERE group_id = ${groupId} AND user_id = ${userId} FOR UPDATE
        `);
        await tx.execute(sql`
          INSERT INTO iam.group_admins (group_id, user_id, assigned_by, valid_until)
          VALUES (${groupId}, ${userId}, ${context.actorUserId},
                  ${validUntil?.toISOString() ?? null}::timestamptz)
          ON CONFLICT (group_id, user_id) DO UPDATE
            SET valid_from = least(iam.group_admins.valid_from, now()),
                valid_until = EXCLUDED.valid_until, assigned_by = EXCLUDED.assigned_by
        `);
        const old = before.rows[0];
        const auditId = await audit(tx, context, {
          action: 'security_group.admin_set',
          groupId,
          oldValues:
            old === undefined
              ? null
              : { userId, validUntil: toNullableDate(old.valid_until)?.toISOString() ?? null },
          newValues: { userId, validUntil: validUntil?.toISOString() ?? null },
        });
        // Only a new appointment is news; changing the end date of a current one is not.
        if (old?.active === true) return;
        const payload: SecurityGroupAdminAppointedPayload = {
          subjectUserId: userId,
          groupId,
          groupName: await groupNameOf(tx, groupId),
          validUntil: validUntil?.toISOString() ?? null,
        };
        await publish(
          tx,
          groupEvent(
            SECURITY_GROUP_ADMIN_APPOINTED,
            SECURITY_GROUP_ADMIN_APPOINTED_VERSION,
            groupId,
            auditId,
            payload,
            context,
          ),
        );
      }),

    removeAdmin: (groupId, userId, context) =>
      write(async (tx) => {
        const removed = await tx.execute(sql`
          DELETE FROM iam.group_admins WHERE group_id = ${groupId} AND user_id = ${userId}
          RETURNING user_id
        `);
        if (removed.rows.length === 0) return false;
        await audit(tx, context, {
          action: 'security_group.admin_removed',
          groupId,
          oldValues: { userId },
          newValues: null,
        });
        return true;
      }),

    async listCustomRoles(groupId) {
      const result = await db.execute<{
        id: number;
        code: string;
        name: string;
        description: string | null;
        is_active: boolean;
        permission_ids: number[] | null;
        user_count: number;
      }>(sql`
        SELECT r.id, r.code, r.name, r.description, r.is_active,
          (SELECT array_agg(rp.permission_id ORDER BY rp.permission_id)
             FROM iam.role_permissions rp WHERE rp.role_id = r.id) AS permission_ids,
          (SELECT count(*)::int FROM iam.user_roles ur
             WHERE ur.role_id = r.id AND ur.group_id = ${groupId} AND ${NOT_EXPIRED('ur')})
            AS user_count
        FROM iam.roles r
        WHERE r.group_id = ${groupId}
        ORDER BY r.name
      `);
      return result.rows.map((row): CustomRole => ({
        id: row.id,
        code: row.code,
        name: row.name,
        description: row.description,
        isActive: row.is_active,
        permissionIds: row.permission_ids ?? [],
        userCount: row.user_count,
      }));
    },

    createCustomRole: (groupId, role, context) =>
      serializable('ROLE_ALREADY_EXISTS')(async (tx) => {
        const inserted = await tx.execute<{ id: number }>(sql`
          INSERT INTO iam.roles (code, name, description, group_id, is_system, created_by)
          VALUES (${role.code}, ${role.name}, ${role.description}, ${groupId}, false,
                  ${context.actorUserId})
          RETURNING id
        `);
        const id = inserted.rows[0]?.id;
        if (id === undefined) throw new Error('INSERT ... RETURNING returned no row');
        // Offered by its group from the start; its permissions must be in the catalog (AL002).
        await tx.execute(sql`
          INSERT INTO iam.group_roles (group_id, role_id, assigned_by)
          VALUES (${groupId}, ${id}, ${context.actorUserId})
        `);
        if (role.permissionIds.length > 0) {
          await tx.execute(sql`
            INSERT INTO iam.role_permissions (role_id, permission_id, assigned_by)
            SELECT ${id}, unnest(${idArray(role.permissionIds)}), ${context.actorUserId}
          `);
        }
        await audit(tx, context, {
          action: 'security_group.role_created',
          groupId,
          oldValues: null,
          newValues: { roleId: id, ...(await customRoleState(tx, id)) },
        });
        return id;
      }),

    updateCustomRole: (groupId, roleId, changes, context) =>
      write(async (tx) => {
        const owned = await tx.execute(sql`
          SELECT 1 FROM iam.roles WHERE id = ${roleId} AND group_id = ${groupId} FOR UPDATE
        `);
        if (owned.rows.length === 0) return false;
        const before = await customRoleState(tx, roleId);
        await tx.execute(sql`
          UPDATE iam.roles
          SET name = ${changes.name}, description = ${changes.description},
              is_active = ${changes.isActive}, updated_at = now()
          WHERE id = ${roleId}
        `);
        const keep = idArray(changes.permissionIds);
        await tx.execute(sql`
          DELETE FROM iam.role_permissions
          WHERE role_id = ${roleId} AND NOT (permission_id = ANY(${keep}))
        `);
        if (changes.permissionIds.length > 0) {
          await tx.execute(sql`
            INSERT INTO iam.role_permissions (role_id, permission_id, assigned_by)
            SELECT ${roleId}, unnest(${keep}), ${context.actorUserId}
            ON CONFLICT DO NOTHING
          `);
        }
        const after = await customRoleState(tx, roleId);
        if (JSON.stringify(before) === JSON.stringify(after)) return true;
        await bumpPermissionsVersion(
          tx,
          sql`SELECT user_id FROM iam.user_roles WHERE role_id = ${roleId}`,
        );
        await audit(tx, context, {
          action: 'security_group.role_updated',
          groupId,
          oldValues: { roleId, ...before },
          newValues: { roleId, ...after },
        });
        return true;
      }),

    async getMemberAccess(groupId, userId) {
      const member = await db.execute<MemberRow>(sql`
        ${MEMBER_SELECT}
        WHERE m.group_id = ${groupId} AND m.user_id = ${userId} AND u.status <> 'DELETED'
      `);
      const row = member.rows[0];
      if (row === undefined) return null;
      const [roles, exceptions] = await Promise.all([
        db.execute<{
          role_id: number;
          valid_from: Date | string;
          valid_until: Date | string | null;
        }>(sql`
          SELECT ur.role_id, ur.valid_from, ur.valid_until FROM iam.user_roles ur
          WHERE ur.user_id = ${userId} AND ur.group_id = ${groupId} AND ${NOT_EXPIRED('ur')}
          ORDER BY ur.role_id
        `),
        db.execute<{
          permission_id: number;
          effect: 'ALLOW' | 'DENY';
          reason: string;
          valid_from: Date | string;
          valid_until: Date | string | null;
        }>(sql`
          SELECT up.permission_id, up.effect, up.reason, up.valid_from, up.valid_until
          FROM iam.user_permissions up
          WHERE up.user_id = ${userId} AND up.group_id = ${groupId} AND ${NOT_EXPIRED('up')}
          ORDER BY up.permission_id
        `),
      ]);
      return {
        member: toMember(row),
        roles: roles.rows.map((r) => ({
          roleId: r.role_id,
          validFrom: toDate(r.valid_from),
          validUntil: toNullableDate(r.valid_until),
        })),
        exceptions: exceptions.rows.map((e): GroupException => ({
          permissionId: e.permission_id,
          effect: e.effect,
          reason: e.reason,
          validFrom: toDate(e.valid_from),
          validUntil: toNullableDate(e.valid_until),
        })),
      };
    },

    async getMemberPermissionStates(groupId, userId) {
      const result = await db.execute<{
        permission_id: number;
        effective: boolean;
        role_ids: number[];
        exception: 'ALLOW' | 'DENY' | null;
        group_active: boolean;
      }>(sql`
        WITH held AS (
          SELECT ur.role_id, rp.permission_id
          FROM iam.user_roles ur
          JOIN iam.roles r ON r.id = ur.role_id AND r.is_active
          JOIN iam.role_permissions rp ON rp.role_id = r.id
          WHERE ur.user_id = ${userId} AND ur.group_id = ${groupId}
            AND ur.valid_from <= now() AND (ur.valid_until IS NULL OR ur.valid_until > now())
        ), current_exception AS (
          SELECT up.permission_id, up.effect
          FROM iam.user_permissions up
          WHERE up.user_id = ${userId} AND up.group_id = ${groupId}
            AND up.valid_from <= now() AND (up.valid_until IS NULL OR up.valid_until > now())
        )
        SELECT p.id AS permission_id,
          iam.has_permission(${userId}, p.code) AS effective,
          coalesce((SELECT array_agg(DISTINCT h.role_id ORDER BY h.role_id) FROM held h
                     WHERE h.permission_id = p.id), '{}') AS role_ids,
          (SELECT ce.effect FROM current_exception ce WHERE ce.permission_id = p.id) AS exception,
          g.is_active AS group_active
        FROM iam.group_permissions gp
        JOIN iam.permissions p ON p.id = gp.permission_id
        JOIN iam.security_groups g ON g.id = gp.group_id
        WHERE gp.group_id = ${groupId}
        ORDER BY p.id
      `);
      return result.rows.map((row) => {
        // What this group grants, by its own rows (the effective answer stays PostgreSQL's).
        const groupGrants =
          row.group_active &&
          row.exception !== 'DENY' &&
          (row.role_ids.length > 0 || row.exception === 'ALLOW');
        return {
          permissionId: row.permission_id,
          effective: row.effective,
          roleIds: row.role_ids,
          exception: row.exception,
          grantedOutsideGroup: row.effective && !groupGrants,
          blockedOutsideGroup: !row.effective && groupGrants,
        };
      });
    },

    async listAudit(groupId, page) {
      const userIdOf = (column: string) =>
        sql.raw(
          `CASE WHEN jsonb_typeof(e.${column}->'userId') = 'number' THEN (e.${column}->>'userId')::int END`,
        );
      const [rows, total] = await Promise.all([
        db.execute<{
          id: number;
          action: string;
          created_at: Date | string;
          actor_id: number | null;
          actor_name: string | null;
          subject_id: number | null;
          subject_name: string | null;
        }>(sql`
          SELECT e.id, e.action, e.created_at,
            a.id AS actor_id, a.first_name || ' ' || a.last_name AS actor_name,
            s.id AS subject_id, s.first_name || ' ' || s.last_name AS subject_name
          FROM audit.events e
          LEFT JOIN auth.users a ON a.id = e.actor_user_id
          LEFT JOIN auth.users s ON s.id = coalesce(${userIdOf('new_values')}, ${userIdOf('old_values')})
          WHERE e.entity_type = ${ENTITY_TYPE} AND e.entity_id = ${groupId}
          ORDER BY e.id DESC
          OFFSET ${page.offset} LIMIT ${page.limit}
        `),
        db.execute<{ total: number }>(sql`
          SELECT count(*)::int AS total FROM audit.events
          WHERE entity_type = ${ENTITY_TYPE} AND entity_id = ${groupId}
        `),
      ]);
      return {
        total: total.rows[0]?.total ?? 0,
        items: rows.rows.map((row) => ({
          id: row.id,
          action: row.action,
          createdAt: toDate(row.created_at),
          actor:
            row.actor_id === null
              ? null
              : { userId: row.actor_id, displayName: row.actor_name ?? '' },
          subject:
            row.subject_id === null
              ? null
              : { userId: row.subject_id, displayName: row.subject_name ?? '' },
        })),
      };
    },

    async listMembershipsOf(userId) {
      const result = await db.execute<{
        group_id: number;
        code: string;
        name: string;
        is_active: boolean;
        is_admin: boolean;
        role_count: number;
        added_at: Date | string;
      }>(sql`
        SELECT g.id AS group_id, g.code, g.name, g.is_active, m.created_at AS added_at,
          EXISTS (SELECT 1 FROM iam.group_admins a
                  WHERE a.group_id = g.id AND a.user_id = m.user_id AND a.valid_from <= now()
                    AND (a.valid_until IS NULL OR a.valid_until > now())) AS is_admin,
          (SELECT count(*)::int FROM iam.user_roles ur
            WHERE ur.user_id = m.user_id AND ur.group_id = g.id
              AND (ur.valid_until IS NULL OR ur.valid_until > now())) AS role_count
        FROM iam.group_members m JOIN iam.security_groups g ON g.id = m.group_id
        WHERE m.user_id = ${userId}
        ORDER BY g.name, g.id
      `);
      return result.rows.map((row) => ({
        groupId: row.group_id,
        code: row.code,
        name: row.name,
        isActive: row.is_active,
        isDelegatedAdministrator: row.is_admin,
        roleCount: row.role_count,
        addedAt: toDate(row.added_at),
      }));
    },

    replaceMemberRoles: (groupId, userId, roleIds, context) =>
      write(async (tx) => {
        const before = await memberRoleCodes(tx, groupId, userId);
        const keep = idArray(roleIds);
        // This group's rows only: global assignments and other groups are never touched.
        await tx.execute(sql`
          DELETE FROM iam.user_roles
          WHERE user_id = ${userId} AND group_id = ${groupId} AND NOT (role_id = ANY(${keep}))
        `);
        if (roleIds.length > 0) {
          await tx.execute(sql`
            INSERT INTO iam.user_roles (user_id, role_id, group_id, assigned_by)
            SELECT ${userId}, unnest(${keep}), ${groupId}, ${context.actorUserId}
            ON CONFLICT ON CONSTRAINT user_roles_scope_unique DO UPDATE
              SET valid_from = now(), valid_until = NULL, assigned_by = EXCLUDED.assigned_by
              WHERE iam.user_roles.valid_until IS NOT NULL AND iam.user_roles.valid_until <= now()
          `);
        }
        const after = await memberRoleCodes(tx, groupId, userId);
        if (before.join() === after.join()) return;
        await bumpPermissionsVersion(tx, sql`SELECT ${userId}::int`);
        await audit(tx, context, {
          action: 'security_group.member_roles_changed',
          groupId,
          oldValues: { userId, roles: before },
          newValues: { userId, roles: after },
        });
      }),

    setMemberException: (groupId, userId, permissionId, exception, context) =>
      write(async (tx) => {
        const before = await memberException(tx, groupId, userId, permissionId);
        await tx.execute(sql`
          INSERT INTO iam.user_permissions
            (user_id, permission_id, group_id, effect, reason, valid_from, valid_until, assigned_by)
          VALUES (${userId}, ${permissionId}, ${groupId}, ${exception.effect}, ${exception.reason},
                  ${exception.validFrom.toISOString()}::timestamptz,
                  ${exception.validUntil?.toISOString() ?? null}::timestamptz,
                  ${context.actorUserId})
          ON CONFLICT ON CONSTRAINT user_permissions_scope_unique DO UPDATE
            SET effect = EXCLUDED.effect, reason = EXCLUDED.reason,
                valid_from = EXCLUDED.valid_from, valid_until = EXCLUDED.valid_until,
                assigned_by = EXCLUDED.assigned_by
        `);
        await bumpPermissionsVersion(tx, sql`SELECT ${userId}::int`);
        await audit(tx, context, {
          action: 'security_group.member_exception_set',
          groupId,
          oldValues: before === null ? null : { userId, ...before },
          newValues: {
            userId,
            permissionId,
            effect: exception.effect,
            reason: exception.reason,
            validUntil: exception.validUntil?.toISOString() ?? null,
          },
        });
      }),

    removeMemberException: (groupId, userId, permissionId, context) =>
      write(async (tx) => {
        const before = await memberException(tx, groupId, userId, permissionId);
        if (before === null) return false;
        await tx.execute(sql`
          DELETE FROM iam.user_permissions
          WHERE user_id = ${userId} AND group_id = ${groupId} AND permission_id = ${permissionId}
        `);
        await bumpPermissionsVersion(tx, sql`SELECT ${userId}::int`);
        await audit(tx, context, {
          action: 'security_group.member_exception_removed',
          groupId,
          oldValues: { userId, ...before },
          newValues: null,
        });
        return true;
      }),
  };
}
