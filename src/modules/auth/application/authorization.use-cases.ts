import { AuthorizationError } from '../../../shared/errors/index.ts';
import type { EffectivePermissionReader } from './ports/auth-ports.ts';
import type { Principal } from './session.use-cases.ts';

/** Throws unless the principal holds the permission now (read from PostgreSQL every time). */
export type AuthorizePermission = (principal: Principal, permissionCode: string) => Promise<void>;

export function createAuthorizePermission(deps: {
  readonly permissions: EffectivePermissionReader;
}): AuthorizePermission {
  return async (principal, permissionCode) => {
    if (!(await deps.permissions.hasPermission(principal.userId, permissionCode))) {
      throw new AuthorizationError();
    }
  };
}

/** Access permission of the security-groups screen (migration 0002_security_groups). */
export const SECURITY_GROUPS_ACCESS_PERMISSION = 'admin.security_groups.access';

/** Permission codes that decide which screens the menu shows to a person. */
export type ListNavigationPermissions = (userId: number) => Promise<readonly string[]>;

/**
 * The effective permissions, plus access to the security-groups screen for a current delegated
 * administrator of an active group: admin.* permissions never come from a group, so without
 * this rule a delegated administrator could not reach the screen. It only decides what the menu
 * shows; it is not a permission and every operation still checks its own scope.
 */
export function createListNavigationPermissions(deps: {
  readonly permissions: EffectivePermissionReader;
}): ListNavigationPermissions {
  return async (userId) => {
    const [codes, delegated] = await Promise.all([
      deps.permissions.listCodes(userId),
      deps.permissions.managesAnyGroup(userId),
    ]);
    return delegated && !codes.includes(SECURITY_GROUPS_ACCESS_PERMISSION)
      ? [...codes, SECURITY_GROUPS_ACCESS_PERMISSION]
      : codes;
  };
}
