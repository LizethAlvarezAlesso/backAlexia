import { AuthorizationError } from '../../../shared/errors/index.ts';
import type { EffectivePermissionReader } from './ports/auth-ports.ts';
import type { Principal } from './session.use-cases.ts';

/** Throws unless the principal holds the permission now (read from PostgreSQL every time). */
export type AuthorizePermission = (principal: Principal, permissionCode: string) => Promise<void>;

export function createAuthorizePermission(deps: {
  readonly permissions: EffectivePermissionReader;
}): AuthorizePermission {
  return async (principal, permissionCode) => {
    const granted = await deps.permissions.listCodes(principal.userId);
    if (!granted.includes(permissionCode)) throw new AuthorizationError();
  };
}
