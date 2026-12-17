import { and, eq, gt, isNull, ne, or, sql } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';
import type {
  AccessDenialRecorder,
  AdministratorRoleBootstrap,
  AuthenticationEventRecorder,
  EffectivePermissionReader,
  SessionRecord,
  SessionRepository,
  UserAccountRepository,
  UserDirectory,
} from '../../application/ports/auth-ports.ts';
import { USER_STATUSES, type UserAccount, type UserStatus } from '../../domain/user-account.ts';
import { authenticationEvents, credentials, sessions, users } from './schemas/auth.schema.ts';

type UserRow = typeof users.$inferSelect;
type SessionRow = typeof sessions.$inferSelect;

function toUserStatus(value: string): UserStatus {
  const status = USER_STATUSES.find((candidate) => candidate === value);
  // The table has a CHECK constraint, so anything else means the schema drifted.
  if (status === undefined) throw new Error(`Unknown user status in auth.users: ${value}`);
  return status;
}

function toUserAccount(row: UserRow): UserAccount {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    status: toUserStatus(row.status),
    emailVerified: row.emailVerifiedAt !== null,
  };
}

function toSessionRecord(row: SessionRow, mustChangePassword = false): SessionRecord {
  return {
    id: row.id,
    userId: row.userId,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    lastActivityAt: row.lastActivityAt,
    mustChangePassword,
  };
}

export function createDrizzleUserAccountRepository(db: Database): UserAccountRepository {
  return {
    async findForPasswordLogin(login) {
      const [row] = await db
        .select({ user: users, credential: credentials })
        .from(users)
        .leftJoin(credentials, eq(credentials.userId, users.id))
        .where(or(sql`lower(${users.email}) = ${login}`, sql`lower(${users.username}) = ${login}`))
        .limit(1);
      if (row === undefined) return null;
      return {
        user: toUserAccount(row.user),
        credential:
          row.credential === null
            ? null
            : {
                passwordHash: row.credential.passwordHash,
                failedAttempts: row.credential.failedAttempts,
                lockedUntil: row.credential.lockedUntil,
                mustChangePassword: row.credential.mustChangePassword,
              },
      };
    },

    async findById(userId) {
      const [row] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      return row === undefined ? null : toUserAccount(row);
    },

    async existsByEmailOrUsername(email, username) {
      const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(
          or(sql`lower(${users.email}) = ${email}`, sql`lower(${users.username}) = ${username}`),
        )
        .limit(1);
      return row !== undefined;
    },

    createWithPassword(input) {
      return db.transaction(async (tx) => {
        const [user] = await tx
          .insert(users)
          .values({
            username: input.username,
            email: input.email,
            firstName: input.firstName,
            lastName: input.lastName,
            status: input.status,
          })
          .returning();
        if (user === undefined) throw new Error('INSERT INTO auth.users returned no row');
        await tx.insert(credentials).values({
          userId: user.id,
          passwordHash: input.passwordHash,
          mustChangePassword: input.mustChangePassword,
        });
        return toUserAccount(user);
      });
    },

    async recordFailedAttempt(userId, lockedUntil) {
      await db
        .update(credentials)
        .set(
          lockedUntil === null
            ? { failedAttempts: sql`${credentials.failedAttempts} + 1` }
            : // The lock starts a new count, so one typo after it expires does not re-lock.
              { failedAttempts: 0, lockedUntil },
        )
        .where(eq(credentials.userId, userId));
    },

    async recordSuccessfulLogin(userId, at) {
      await db
        .update(credentials)
        .set({ failedAttempts: 0, lockedUntil: null })
        .where(eq(credentials.userId, userId));
      await db.update(users).set({ lastLoginAt: at }).where(eq(users.id, userId));
    },

    async updatePasswordHash(userId, passwordHash) {
      await db.update(credentials).set({ passwordHash }).where(eq(credentials.userId, userId));
    },

    async findPasswordHash(userId) {
      const [row] = await db
        .select({ passwordHash: credentials.passwordHash })
        .from(credentials)
        .where(eq(credentials.userId, userId))
        .limit(1);
      return row?.passwordHash ?? null;
    },

    async changeOwnPassword(userId, passwordHash, at) {
      await db
        .update(credentials)
        .set({
          passwordHash,
          mustChangePassword: false,
          passwordChangedAt: at,
          failedAttempts: 0,
          lockedUntil: null,
        })
        .where(eq(credentials.userId, userId));
    },
  };
}

export function createDrizzleSessionRepository(db: Database): SessionRepository {
  return {
    async create(input) {
      const [row] = await db
        .insert(sessions)
        .values({
          userId: input.userId,
          refreshTokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
        })
        .returning();
      if (row === undefined) throw new Error('INSERT INTO auth.sessions returned no row');
      return toSessionRecord(row);
    },

    async findActiveByTokenHash(tokenHash, now) {
      const [row] = await db
        .select({ session: sessions, mustChangePassword: credentials.mustChangePassword })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .leftJoin(credentials, eq(credentials.userId, sessions.userId))
        .where(
          and(
            eq(sessions.refreshTokenHash, tokenHash),
            isNull(sessions.revokedAt),
            gt(sessions.expiresAt, now),
            eq(users.status, 'ACTIVE'),
          ),
        )
        .limit(1);
      return row === undefined
        ? null
        : toSessionRecord(row.session, row.mustChangePassword === true);
    },

    async touch(sessionId, lastActivityAt, expiresAt) {
      await db
        .update(sessions)
        .set({ lastActivityAt, expiresAt })
        .where(eq(sessions.id, sessionId));
    },

    async revoke(sessionId, at) {
      await db
        .update(sessions)
        .set({ revokedAt: at })
        .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
    },

    async revokeAllForUser(userId, at, exceptSessionId) {
      await db
        .update(sessions)
        .set({ revokedAt: at })
        .where(
          and(
            eq(sessions.userId, userId),
            isNull(sessions.revokedAt),
            exceptSessionId === null ? undefined : ne(sessions.id, exceptSessionId),
          ),
        );
    },
  };
}

export function createDrizzleAuthenticationEventRecorder(
  db: Database,
): AuthenticationEventRecorder {
  return {
    async record(event) {
      await db.insert(authenticationEvents).values({
        eventType: event.type,
        userId: event.userId,
        sessionId: event.sessionId,
        ipAddress: event.ipAddress,
        userAgent: event.userAgent,
        failureReason: event.failureReason,
      });
    },
  };
}

/**
 * Authorization reads, all resolved by PostgreSQL (the single source of truth):
 *  - effective permissions: `iam.get_effective_permissions`, which asks `iam.has_permission`
 *    for every active permission (global and group grants, validity windows, active modules,
 *    DENY wins). No rule is repeated here.
 *  - global administrator: `iam.is_global_administrator`.
 *  - delegated administration: `iam.can_manage_group`.
 * Cost: one round trip per call; `get_effective_permissions` evaluates `has_permission` once
 * per active permission (a few index lookups each), so it grows with the catalog, not with users.
 * Nothing is cached: every request reads the current state.
 */
export function createPostgresEffectivePermissionReader(db: Database): EffectivePermissionReader {
  return {
    async listCodes(userId) {
      const result = await db.execute<{ code: string }>(
        sql`SELECT code FROM iam.get_effective_permissions(${userId}) AS code`,
      );
      return result.rows.map((row) => row.code);
    },

    async hasPermission(userId, permissionCode) {
      const result = await db.execute<{ granted: boolean }>(
        sql`SELECT iam.has_permission(${userId}, ${permissionCode}) AS granted`,
      );
      return result.rows[0]?.granted === true;
    },

    async isGlobalAdministrator(userId) {
      const result = await db.execute<{ granted: boolean }>(
        sql`SELECT iam.is_global_administrator(${userId}) AS granted`,
      );
      return result.rows[0]?.granted === true;
    },

    async canManageGroup(userId, groupId) {
      const result = await db.execute<{ granted: boolean }>(
        sql`SELECT iam.can_manage_group(${userId}, ${groupId}) AS granted`,
      );
      return result.rows[0]?.granted === true;
    },

    async managesAnyGroup(userId) {
      const result = await db.execute<{ granted: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM iam.group_admins ga
          WHERE ga.user_id = ${userId} AND iam.can_manage_group(${userId}, ga.group_id)
        ) AS granted
      `);
      return result.rows[0]?.granted === true;
    },

    async listRoleNames(userId) {
      const result = await db.execute<{ name: string }>(sql`
        SELECT DISTINCT r.name FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
        LEFT JOIN iam.security_groups g ON g.id = ur.group_id
        WHERE ur.user_id = ${userId} AND r.is_active AND ur.valid_from <= now()
          AND (ur.valid_until IS NULL OR ur.valid_until > now())
          -- Global assignments of global roles, or assignments inside an active group.
          AND ((ur.group_id IS NULL AND r.group_id IS NULL) OR g.is_active)
        ORDER BY r.name
      `);
      return result.rows.map((row) => row.name);
    },
  };
}

interface UserListRow extends Record<string, unknown> {
  id: number;
  username: string;
  email: string;
  first_name: string;
  last_name: string;
  status: string;
  email_verified_at: Date | null;
  last_login_at: Date | null;
  created_at: Date;
  roles: string[];
  total: number;
}

/** Escapes LIKE wildcards so a search for "50%" matches literally. */
function likePattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

export function createPostgresUserDirectory(db: Database): UserDirectory {
  return {
    async list(query) {
      const searchFilter =
        query.search === null
          ? sql`TRUE`
          : sql`(u.email ILIKE ${likePattern(query.search)}
              OR u.username ILIKE ${likePattern(query.search)}
              OR (u.first_name || ' ' || u.last_name) ILIKE ${likePattern(query.search)})`;
      // Deleted users (logical deletion) are never listed.
      const statusFilter =
        query.status === null ? sql`u.status <> 'DELETED'` : sql`u.status = ${query.status}`;
      const filter = sql`${searchFilter} AND ${statusFilter}`;
      // Whitelisted fragments only: the client picks a field name, never SQL.
      const direction = query.sort.direction === 'desc' ? sql`DESC` : sql`ASC`;
      const orderBy =
        query.sort.field === 'lastLoginAt'
          ? sql`u.last_login_at ${direction} NULLS LAST, u.id`
          : sql`lower(u.first_name) ${direction}, lower(u.last_name) ${direction}, u.id`;
      const result = await db.execute<UserListRow>(sql`
        SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.status,
               u.email_verified_at, u.last_login_at, u.created_at,
               COALESCE((
                 SELECT array_agg(r.name ORDER BY r.name)
                 FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
                 WHERE ur.user_id = u.id AND r.is_active AND ur.valid_from <= now()
                   AND (ur.valid_until IS NULL OR ur.valid_until > now())
               ), '{}') AS roles,
               count(*) OVER ()::int AS total
        FROM auth.users u
        WHERE ${filter}
        ORDER BY ${orderBy}
        LIMIT ${query.pageSize} OFFSET ${query.page * query.pageSize}
      `);
      const rows = result.rows;
      let total = rows[0]?.total ?? 0;
      if (rows.length === 0 && query.page > 0) {
        // Past the last page: the window function has no row to report the total on.
        const count = await db.execute<{ total: number }>(
          sql`SELECT count(*)::int AS total FROM auth.users u WHERE ${filter}`,
        );
        total = count.rows[0]?.total ?? 0;
      }
      return {
        total,
        items: rows.map((row) => ({
          id: row.id,
          username: row.username,
          email: row.email,
          firstName: row.first_name,
          lastName: row.last_name,
          status: toUserStatus(row.status),
          emailVerified: row.email_verified_at !== null,
          lastLoginAt: row.last_login_at === null ? null : new Date(row.last_login_at),
          createdAt: new Date(row.created_at),
          roles: row.roles,
        })),
      };
    },
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One autocommit INSERT per denial: no body, headers, tokens or query strings are stored. */
export function createPostgresAccessDenialRecorder(db: Database): AccessDenialRecorder {
  return {
    async record(denial) {
      const requestId =
        denial.requestId !== null && UUID_PATTERN.test(denial.requestId) ? denial.requestId : null;
      await db.execute(sql`
        INSERT INTO audit.events (actor_user_id, action, entity_type, metadata, ip_address,
                                  request_id)
        VALUES (${denial.userId}, 'authorization.denied', 'http.request',
                ${JSON.stringify({ code: denial.code, method: denial.method, route: denial.route })}::jsonb,
                ${denial.ipAddress}::inet, ${requestId}::uuid)
      `);
    },
  };
}

export const ADMINISTRATOR_ROLE_CODE = 'administrator';

export function createPostgresAdministratorRoleBootstrap(db: Database): AdministratorRoleBootstrap {
  return {
    grantAdministrator(userId) {
      return db.transaction(async (tx) => {
        const role = await tx.execute<{ id: number }>(sql`
          INSERT INTO iam.roles (code, name, description, is_system)
          VALUES (${ADMINISTRATOR_ROLE_CODE}, 'Administrador TI',
                  'Acceso total al cascarón administrativo.', true)
          -- Only the protected global role qualifies; it is reactivated if someone disabled it.
          ON CONFLICT (code) DO UPDATE SET is_active = true, updated_at = now()
            WHERE iam.roles.is_system AND iam.roles.group_id IS NULL
          RETURNING id
        `);
        const roleId = role.rows[0]?.id;
        if (roleId === undefined) {
          throw new Error(
            `The role code "${ADMINISTRATOR_ROLE_CODE}" is taken by a role that is not the protected global role`,
          );
        }
        await tx.execute(sql`
          INSERT INTO iam.role_permissions (role_id, permission_id)
          SELECT ${roleId}, p.id FROM iam.permissions p WHERE p.is_active
          ON CONFLICT DO NOTHING
        `);
        // Global (group_id NULL) and permanent: an expired or time-limited assignment is renewed.
        await tx.execute(sql`
          INSERT INTO iam.user_roles (user_id, role_id, group_id) VALUES (${userId}, ${roleId}, NULL)
          ON CONFLICT ON CONSTRAINT user_roles_scope_unique DO UPDATE
            SET valid_from = least(iam.user_roles.valid_from, now()), valid_until = NULL
        `);
        const count = await tx.execute<{ total: number }>(
          sql`SELECT count(*)::int AS total FROM iam.role_permissions WHERE role_id = ${roleId}`,
        );
        return { roleCode: ADMINISTRATOR_ROLE_CODE, permissionCount: count.rows[0]?.total ?? 0 };
      });
    },
  };
}
