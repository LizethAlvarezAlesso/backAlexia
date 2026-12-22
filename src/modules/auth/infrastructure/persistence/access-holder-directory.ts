import { sql } from 'drizzle-orm';
import { transactionOf } from '../../../../shared/database/transaction-scope.ts';
import type { AccessHolderDirectory } from '../../application/ports/auth-ports.ts';

const ids = (rows: readonly { id: number }[]) => rows.map((row) => row.id);

/**
 * Access holders on PostgreSQL, with the same rules as iam.has_permission: ACTIVE users, active
 * roles, current validity windows. Group-scoped role assignments are left out of "users with a
 * role" (they only count inside their group, ADR-015).
 */
export function createPostgresAccessHolderDirectory(): AccessHolderDirectory {
  return {
    async filterActiveUsers(userIds, scope) {
      if (userIds.length === 0) return [];
      const result = await transactionOf(scope).execute<{ id: number }>(sql`
        SELECT id FROM auth.users
        WHERE id = ANY(${`{${userIds.join(',')}}`}::int[]) AND status = 'ACTIVE'
        ORDER BY id
      `);
      return ids(result.rows);
    },

    async activeUsersWithRole(roleId, scope) {
      const result = await transactionOf(scope).execute<{ id: number }>(sql`
        SELECT DISTINCT u.id FROM iam.user_roles ur
        JOIN iam.roles r ON r.id = ur.role_id AND r.is_active AND r.group_id IS NULL
        JOIN auth.users u ON u.id = ur.user_id AND u.status = 'ACTIVE'
        WHERE ur.role_id = ${roleId} AND ur.group_id IS NULL
          AND ur.valid_from <= now() AND (ur.valid_until IS NULL OR ur.valid_until > now())
        ORDER BY u.id
      `);
      return ids(result.rows);
    },

    async activeUsersWithPermission(permissionId, scope) {
      // iam.has_permission is the single source of truth (overrides, groups, module activity).
      const result = await transactionOf(scope).execute<{ id: number }>(sql`
        SELECT u.id FROM auth.users u
        JOIN iam.permissions p ON p.id = ${permissionId}
        WHERE u.status = 'ACTIVE' AND iam.has_permission(u.id, p.code)
        ORDER BY u.id
      `);
      return ids(result.rows);
    },

    async activeMembersOfGroup(groupId, scope) {
      const result = await transactionOf(scope).execute<{ id: number }>(sql`
        SELECT u.id FROM iam.group_members m
        JOIN iam.security_groups g ON g.id = m.group_id AND g.is_active
        JOIN auth.users u ON u.id = m.user_id AND u.status = 'ACTIVE'
        WHERE m.group_id = ${groupId}
        ORDER BY u.id
      `);
      return ids(result.rows);
    },
  };
}
