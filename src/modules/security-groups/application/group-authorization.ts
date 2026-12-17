import { AuthorizationError } from '../../../shared/errors/index.ts';
import type { GroupAuthorization } from './ports/security-group-ports.ts';

export const SECURITY_GROUPS_READ_PERMISSION = 'admin.security_groups.read';
export const SECURITY_GROUPS_MANAGE_PERMISSION = 'admin.security_groups.manage';
export const SECURITY_GROUPS_DELEGATE_PERMISSION = 'admin.security_groups.delegate';

/**
 * What a request wants to do with security groups:
 *  - `list`: see the groups the caller may see (all of them, or the ones they administer);
 *  - `read`: see one group, its catalog, members, administrators, roles and member access;
 *  - `manage`: create and edit groups, their catalog and their members (global only);
 *  - `delegate`: appoint and remove delegated administrators (global only);
 *  - `administer`: custom roles and member access inside one group (global, or a delegated
 *    administrator of that group);
 *  - `inspect`: see a person's groups across the system (global read permission only).
 */
export type GroupAction = 'list' | 'read' | 'manage' | 'delegate' | 'administer' | 'inspect';

/**
 * Throws unless the caller may perform the action, on that group when one is given. Global
 * permissions come from `iam.has_permission`; delegation from `iam.can_manage_group`, which
 * also requires the group to be active and the appointment to be current. Visibility of the
 * module is not authority: every request is checked against the specific group (IDOR/BOLA).
 */
export type AuthorizeGroupAction = (
  actorUserId: number,
  action: GroupAction,
  groupId: number | null,
) => Promise<void>;

export function createAuthorizeGroupAction(deps: {
  readonly authorization: GroupAuthorization;
}): AuthorizeGroupAction {
  const { authorization } = deps;
  const holds = (userId: number, code: string) => authorization.hasPermission(userId, code);
  const delegated = (userId: number, groupId: number | null) =>
    groupId === null ? Promise.resolve(false) : authorization.canManageGroup(userId, groupId);

  return async (actorUserId, action, groupId) => {
    let allowed: boolean;
    switch (action) {
      case 'list':
        allowed =
          (await holds(actorUserId, SECURITY_GROUPS_READ_PERMISSION)) ||
          (await authorization.managesAnyGroup(actorUserId));
        break;
      case 'read':
        allowed =
          (await holds(actorUserId, SECURITY_GROUPS_READ_PERMISSION)) ||
          (await delegated(actorUserId, groupId));
        break;
      case 'inspect':
        allowed = await holds(actorUserId, SECURITY_GROUPS_READ_PERMISSION);
        break;
      case 'manage':
        allowed = await holds(actorUserId, SECURITY_GROUPS_MANAGE_PERMISSION);
        break;
      case 'delegate':
        allowed = await holds(actorUserId, SECURITY_GROUPS_DELEGATE_PERMISSION);
        break;
      case 'administer':
        allowed =
          (await holds(actorUserId, SECURITY_GROUPS_MANAGE_PERMISSION)) ||
          (await delegated(actorUserId, groupId));
        break;
    }
    if (!allowed) throw new AuthorizationError();
  };
}
