import { sql } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';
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
  GrantableRole,
  NewManagedUser,
  UserAdministrationRepository,
  UserDetail,
} from '../../application/ports/user-admin-ports.ts';
import { USER_STATUSES, type UserFields, type UserStatus } from '../../domain/user-account.ts';

const ADMINISTRATOR_ROLE_CODE = 'administrator';
const ENTITY_TYPE = 'auth.user';
/** Audit entity of security groups (the security-groups module reads its trail by it). */
const GROUP_ENTITY_TYPE = 'iam.security_group';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface DetailRow extends Record<string, unknown> {
  id: number;
  username: string;
  email: string;
  first_name: string;
  last_name: string;
  status: string;
  email_verified_at: Date | string | null;
  must_change_password: boolean | null;
  last_login_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  roles: string[];
  active_sessions: number;
}

const toDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));

function toStatus(value: string): UserStatus {
  const status = USER_STATUSES.find((candidate) => candidate === value);
  if (status === undefined) throw new Error(`Unknown user status in auth.users: ${value}`);
  return status;
}

function translate(error: unknown): never {
  const code = pgErrorCode(error);
  if (code === '23505') {
    throw new ConflictError(
      'USER_ALREADY_EXISTS',
      'Another user already uses that email or username.',
      { cause: error },
    );
  }
  if (code === '40001' || code === '40P01') {
    throw new ConflictError('USER_CONCURRENT_CHANGE', 'The user changed while saving. Try again.', {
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
    throw new ValidationError('The roles are not valid.', [], { cause: error });
  }
  throw error;
}

async function audit(
  tx: Transaction,
  context: ChangeContext,
  event: {
    action: string;
    entityId: number;
    oldValues: object | null;
    newValues: object | null;
    entityType?: string;
  },
) {
  const requestId =
    context.requestId !== null && UUID.test(context.requestId) ? context.requestId : null;
  await tx.execute(sql`
    INSERT INTO audit.events (actor_user_id, action, entity_type, entity_id, old_values, new_values,
                              ip_address, request_id)
    VALUES (${context.actorUserId}, ${event.action}, ${event.entityType ?? ENTITY_TYPE}, ${event.entityId},
            ${event.oldValues === null ? null : JSON.stringify(event.oldValues)}::jsonb,
            ${event.newValues === null ? null : JSON.stringify(event.newValues)}::jsonb,
            ${context.ipAddress}::inet, ${requestId}::uuid)
  `);
}

/** What the audit trail keeps about a person: never a password or a hash. */
async function snapshot(tx: Transaction, userId: number) {
  const result = await tx.execute<{
    username: string;
    email: string;
    first_name: string;
    last_name: string;
    status: string;
  }>(sql`
    SELECT username, email, first_name, last_name, status FROM auth.users
    WHERE id = ${userId} FOR UPDATE
  `);
  const row = result.rows[0];
  return row === undefined
    ? null
    : {
        username: row.username,
        email: row.email,
        firstName: row.first_name,
        lastName: row.last_name,
        status: row.status,
      };
}

const closeSessions = (tx: Transaction, userId: number) =>
  tx.execute(sql`
    UPDATE auth.sessions SET revoked_at = now()
    WHERE user_id = ${userId} AND revoked_at IS NULL
  `);

const bumpPermissionsVersion = (tx: Transaction, userId: number) =>
  tx.execute(
    sql`UPDATE auth.users SET permissions_version = permissions_version + 1 WHERE id = ${userId}`,
  );

export function createPostgresUserAdministrationRepository(
  db: Database,
): UserAdministrationRepository {
  const serializable = <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
    inSerializableTransaction(db, work).catch(translate);

  /** Runs a change on an existing user, auditing the before and after. */
  const change = (
    userId: number,
    context: ChangeContext,
    action: string,
    work: (tx: Transaction) => Promise<object | null>,
  ) =>
    serializable(async (tx) => {
      const before = await snapshot(tx, userId);
      if (before === null) return;
      const extra = await work(tx);
      const after = await snapshot(tx, userId);
      await audit(tx, context, {
        action,
        entityId: userId,
        oldValues: before,
        newValues: after === null ? null : { ...after, ...extra },
      });
    });

  return {
    async findDetail(userId) {
      const result = await db.execute<DetailRow>(sql`
        SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.status,
               u.email_verified_at, c.must_change_password, u.last_login_at, u.created_at,
               u.updated_at,
               COALESCE((
                 SELECT array_agg(r.name ORDER BY r.name)
                 FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
                 WHERE ur.user_id = u.id AND r.is_active AND ur.valid_from <= now()
                   AND (ur.valid_until IS NULL OR ur.valid_until > now())
               ), '{}') AS roles,
               (SELECT count(*)::int FROM auth.sessions s
                 WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > now())
                 AS active_sessions
        FROM auth.users u LEFT JOIN auth.credentials c ON c.user_id = u.id
        WHERE u.id = ${userId}
      `);
      const row = result.rows[0];
      if (row === undefined) return null;
      return {
        id: row.id,
        username: row.username,
        email: row.email,
        firstName: row.first_name,
        lastName: row.last_name,
        status: toStatus(row.status),
        emailVerified: row.email_verified_at !== null,
        mustChangePassword: row.must_change_password === true,
        lastLoginAt: row.last_login_at === null ? null : toDate(row.last_login_at),
        createdAt: toDate(row.created_at),
        updatedAt: toDate(row.updated_at),
        roles: row.roles,
        activeSessions: row.active_sessions,
      } satisfies UserDetail;
    },

    async isTaken(email, username, exceptUserId) {
      const result = await db.execute<{ found: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM auth.users
          WHERE (lower(email) = ${email} OR lower(username) = ${username})
            AND (${exceptUserId}::int IS NULL OR id <> ${exceptUserId}::int)
        ) AS found
      `);
      return result.rows[0]?.found === true;
    },

    async grantedCodes(userId) {
      const result = await db.execute<{ code: string }>(sql`
        WITH overrides AS (
          SELECT permission_id, effect FROM iam.user_permissions
          WHERE user_id = ${userId} AND valid_from <= now()
            AND (valid_until IS NULL OR valid_until > now())
        )
        SELECT DISTINCT p.code FROM iam.permissions p
        WHERE p.is_active
          AND p.id NOT IN (SELECT permission_id FROM overrides WHERE effect = 'DENY')
          AND (p.id IN (SELECT permission_id FROM overrides WHERE effect = 'ALLOW')
            OR p.id IN (
              SELECT rp.permission_id FROM iam.user_roles ur
              JOIN iam.roles r ON r.id = ur.role_id AND r.is_active
              JOIN iam.role_permissions rp ON rp.role_id = r.id
              WHERE ur.user_id = ${userId} AND ur.valid_from <= now()
                AND (ur.valid_until IS NULL OR ur.valid_until > now())))
      `);
      return result.rows.map((row) => row.code);
    },

    async countOtherActiveAdministrators(exceptUserId) {
      // Same rule as the database guard (keep_global_administrator): only administrators whose
      // global assignment never expires keep the platform administered.
      const result = await db.execute<{ total: number }>(sql`
        SELECT count(*)::int AS total FROM auth.users u
        WHERE u.id <> ${exceptUserId} AND iam.is_permanent_global_administrator(u.id)
      `);
      return result.rows[0]?.total ?? 0;
    },

    async hasAdministratorRole(userId) {
      const result = await db.execute<{ found: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
          WHERE ur.user_id = ${userId} AND ur.group_id IS NULL
            AND r.code = ${ADMINISTRATOR_ROLE_CODE} AND r.is_system AND r.group_id IS NULL
            AND ur.valid_from <= now() AND (ur.valid_until IS NULL OR ur.valid_until > now())
        ) AS found
      `);
      return result.rows[0]?.found === true;
    },

    async findRoles(roleIds) {
      const ids = roleIds.filter((id) => Number.isSafeInteger(id) && id > 0);
      if (ids.length === 0) return [];
      const result = await db.execute<{
        id: number;
        name: string;
        is_active: boolean;
        permission_codes: string[];
      }>(sql`
        SELECT r.id, r.name, r.is_active,
               coalesce(array_agg(p.code) FILTER (WHERE p.id IS NOT NULL), '{}') AS permission_codes
        FROM iam.roles r
        LEFT JOIN iam.role_permissions rp ON rp.role_id = r.id
        LEFT JOIN iam.permissions p ON p.id = rp.permission_id
        WHERE r.id = ANY(${`{${ids.join(',')}}`}::int[]) AND r.group_id IS NULL
        GROUP BY r.id
      `);
      return result.rows.map((row): GrantableRole => ({
        id: row.id,
        name: row.name,
        isActive: row.is_active,
        permissionCodes: row.permission_codes,
      }));
    },

    create: (user: NewManagedUser, context) =>
      serializable(async (tx) => {
        const inserted = await tx.execute<{ id: number }>(sql`
          INSERT INTO auth.users (username, email, first_name, last_name, status)
          VALUES (${user.username}, ${user.email}, ${user.firstName}, ${user.lastName}, 'ACTIVE')
          RETURNING id
        `);
        const id = inserted.rows[0]?.id;
        if (id === undefined) throw new Error('INSERT INTO auth.users returned no row');
        await tx.execute(sql`
          INSERT INTO auth.credentials (user_id, password_hash, must_change_password)
          VALUES (${id}, ${user.passwordHash}, true)
        `);
        await audit(tx, context, {
          action: 'user.created',
          entityId: id,
          oldValues: null,
          newValues: await snapshot(tx, id),
        });
        if (user.groupId !== null) {
          // Same row and audit event as adding a member: the account never exists without it.
          await tx.execute(sql`
            INSERT INTO iam.group_members (group_id, user_id, assigned_by)
            VALUES (${user.groupId}, ${id}, ${context.actorUserId})
          `);
          await audit(tx, context, {
            action: 'security_group.member_added',
            entityType: GROUP_ENTITY_TYPE,
            entityId: user.groupId,
            oldValues: null,
            newValues: { userId: id, accountCreated: true },
          });
        }
        if (user.roleIds.length > 0) {
          // Only active roles: one deactivated after the check makes the whole creation fail.
          const granted = await tx.execute<{ code: string }>(sql`
            WITH inserted AS (
              INSERT INTO iam.user_roles (user_id, role_id, group_id, assigned_by)
              SELECT ${id}, r.id, NULL, ${context.actorUserId} FROM iam.roles r
              WHERE r.id = ANY(${`{${user.roleIds.join(',')}}`}::int[]) AND r.is_active
                AND r.group_id IS NULL
              RETURNING role_id
            )
            SELECT r.code FROM inserted JOIN iam.roles r ON r.id = inserted.role_id
          `);
          if (granted.rows.length !== user.roleIds.length) {
            throw new ConflictError(
              'USER_CONCURRENT_CHANGE',
              'The roles changed while saving. Try again.',
            );
          }
          await audit(tx, context, {
            action: 'user.roles_changed',
            entityId: id,
            oldValues: { roles: [] },
            newValues: { roles: granted.rows.map((row) => row.code).sort() },
          });
        }
        return id;
      }),

    update: (userId, fields: UserFields, context) =>
      change(userId, context, 'user.updated', async (tx) => {
        await tx.execute(sql`
          UPDATE auth.users
          SET username = ${fields.username}, email = ${fields.email},
              first_name = ${fields.firstName}, last_name = ${fields.lastName},
              email_verified_at = CASE WHEN lower(email) = ${fields.email}
                                       THEN email_verified_at END
          WHERE id = ${userId}
        `);
        return null;
      }),

    setStatus: (userId, status, context) =>
      change(userId, context, 'user.status_changed', async (tx) => {
        await tx.execute(sql`UPDATE auth.users SET status = ${status} WHERE id = ${userId}`);
        if (status !== 'ACTIVE') await closeSessions(tx, userId);
        await bumpPermissionsVersion(tx, userId);
        return null;
      }),

    setTemporaryPassword: (userId, passwordHash, context) =>
      change(userId, context, 'user.password_reset', async (tx) => {
        await tx.execute(sql`
          INSERT INTO auth.credentials (user_id, password_hash, must_change_password)
          VALUES (${userId}, ${passwordHash}, true)
          ON CONFLICT (user_id) DO UPDATE
            SET password_hash = EXCLUDED.password_hash, must_change_password = true,
                failed_attempts = 0, locked_until = NULL, password_changed_at = now()
        `);
        await closeSessions(tx, userId);
        return { mustChangePassword: true };
      }),

    async revokeSessions(userId, context) {
      let closed = 0;
      await change(userId, context, 'user.sessions_revoked', async (tx) => {
        const result = await closeSessions(tx, userId);
        closed = result.rowCount ?? 0;
        return { sessionsRevoked: closed };
      });
      return closed;
    },

    markDeleted: (userId, context) =>
      change(userId, context, 'user.deleted', async (tx) => {
        await tx.execute(sql`UPDATE auth.users SET status = 'DELETED' WHERE id = ${userId}`);
        await closeSessions(tx, userId);
        // Assignments end today; scheduled ones that never started are dropped.
        await tx.execute(sql`
          DELETE FROM iam.user_roles WHERE user_id = ${userId} AND valid_from >= now()
        `);
        await tx.execute(sql`
          UPDATE iam.user_roles SET valid_until = now()
          WHERE user_id = ${userId} AND (valid_until IS NULL OR valid_until > now())
        `);
        await tx.execute(sql`
          DELETE FROM iam.user_permissions WHERE user_id = ${userId} AND valid_from >= now()
        `);
        await tx.execute(sql`
          UPDATE iam.user_permissions SET valid_until = now()
          WHERE user_id = ${userId} AND (valid_until IS NULL OR valid_until > now())
        `);
        await bumpPermissionsVersion(tx, userId);
        return null;
      }),
  };
}
