import {
  AuthorizationError,
  ConflictError,
  ResourceNotFoundError,
  ValidationError,
} from '../../../shared/errors/index.ts';
import {
  EXCEPTION_REASON_MAX_LENGTH,
  EXCEPTION_REASON_MIN_LENGTH,
  isCurrent,
  type AccessSubject,
  type ExceptionEffect,
  type PermissionException,
  type RoleAssignment,
} from '../domain/permission.ts';
import type {
  ChangeContext,
  PermissionCatalogRepository,
  PermissionCodesReader,
  UserAccessRepository,
} from './ports/permission-ports.ts';

/** The role that holds every permission (see `createCreatePermission`). */
export const ADMINISTRATOR_ROLE_CODE = 'administrator';

const userNotFound = () => new ResourceNotFoundError('USER_NOT_FOUND', 'The user does not exist.');

/** Nobody edits their own access: no self-granting and no locking oneself out. */
function refuseOwnAccess(actorUserId: number, userId: number) {
  if (actorUserId === userId) {
    throw new AuthorizationError(
      'OWN_ACCESS_NOT_EDITABLE',
      'Another administrator must change your roles and permissions.',
    );
  }
}

const notGrantable = () =>
  new AuthorizationError(
    'PERMISSION_NOT_GRANTABLE',
    'You can only grant or deny permissions you hold yourself.',
  );

interface Deps {
  readonly access: UserAccessRepository;
  readonly permissions: PermissionCatalogRepository;
  readonly permissionCodes: PermissionCodesReader;
  /** Current global holder of the protected administrator role (iam.is_global_administrator). */
  readonly isGlobalAdministrator: (userId: number) => Promise<boolean>;
  readonly now?: () => Date;
}

/** The person holds (or is scheduled to hold) the protected role through a global assignment. */
const holdsAdministratorRole = (assignments: readonly RoleAssignment[]) =>
  assignments.some((assignment) => assignment.code === ADMINISTRATOR_ROLE_CODE);

const globalAdministratorOnly = (detail: string) =>
  new AuthorizationError('GLOBAL_ADMINISTRATOR_REQUIRED', detail);

/**
 * Only a global administrator changes the access of a global administrator: holding admin.*
 * permissions (even all of them) authorizes the operation, not acting on the protected role.
 */
async function assertMayChangeAccessOf(
  deps: Deps,
  actorUserId: number,
  assignments: readonly RoleAssignment[],
) {
  if (holdsAdministratorRole(assignments) && !(await deps.isGlobalAdministrator(actorUserId))) {
    throw globalAdministratorOnly('Only a global administrator can change a global administrator.');
  }
}

// ---------------------------------------------------------------------------------------------
// Reading

export interface AccessPermissionView {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly action: string;
  readonly moduleId: number;
  readonly moduleCode: string;
  readonly moduleName: string;
  /** Names of the current, active roles of the person that include it. */
  readonly grantedByRoles: readonly string[];
  readonly exception: PermissionException | null;
  /** The final answer, as `iam.has_permission` gives it. */
  readonly effective: boolean;
  /** The person asking holds it and may grant or deny it. */
  readonly grantable: boolean;
}

export interface AccessRoleView {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly isActive: boolean;
  readonly isSystem: boolean;
  readonly assignment: RoleAssignment | null;
  /** The person asking holds every permission of the role. */
  readonly grantable: boolean;
}

export interface UserAccess {
  readonly user: AccessSubject;
  /** False when it is the person asking (see `refuseOwnAccess`). */
  readonly editable: boolean;
  readonly roles: readonly AccessRoleView[];
  readonly permissions: readonly AccessPermissionView[];
}

export type GetUserAccess = (actorUserId: number, userId: number) => Promise<UserAccess>;

export function createGetUserAccess(deps: Deps): GetUserAccess {
  return async (actorUserId, userId) => {
    const user = await deps.access.findSubject(userId);
    if (user === null) throw userNotFound();
    const now = (deps.now ?? (() => new Date()))();
    const [assignments, exceptions, roles, catalog, effective, held, actorIsGlobal] =
      await Promise.all([
        deps.access.listAssignments(userId),
        deps.access.listExceptions(userId),
        deps.access.listRoles(),
        deps.permissions.listAll(),
        deps.permissionCodes(userId),
        deps.permissionCodes(actorUserId),
        deps.isGlobalAdministrator(actorUserId),
      ]);
    const holds = new Set(held);
    const effectiveCodes = new Set(effective);
    const byId = new Map(catalog.map((p) => [p.id, p]));
    const assignmentOf = new Map(assignments.map((a) => [a.roleId, a]));
    const exceptionOf = new Map(exceptions.map((e) => [e.permissionId, e]));
    const currentRoles = roles.filter((role) => {
      const assignment = assignmentOf.get(role.id);
      return role.isActive && assignment !== undefined && isCurrent(assignment, now);
    });

    return {
      user,
      editable: actorUserId !== userId && (actorIsGlobal || !holdsAdministratorRole(assignments)),
      roles: roles.map((role) => ({
        id: role.id,
        code: role.code,
        name: role.name,
        isActive: role.isActive,
        isSystem: role.isSystem,
        assignment: assignmentOf.get(role.id) ?? null,
        grantable:
          (role.code !== ADMINISTRATOR_ROLE_CODE || actorIsGlobal) &&
          role.permissionIds.every((id) => holds.has(byId.get(id)?.code ?? '')),
      })),
      permissions: catalog
        .filter((p) => p.isActive)
        .map((p) => ({
          id: p.id,
          code: p.code,
          name: p.name,
          action: p.action,
          moduleId: p.moduleId,
          moduleCode: p.moduleCode,
          moduleName: p.moduleName,
          grantedByRoles: currentRoles
            .filter((role) => role.permissionIds.includes(p.id))
            .map((role) => role.name),
          exception: exceptionOf.get(p.id) ?? null,
          effective: effectiveCodes.has(p.code),
          grantable: holds.has(p.code),
        })),
    };
  };
}

// ---------------------------------------------------------------------------------------------
// Roles of a person

export type SetUserRoles = (
  userId: number,
  roleIds: readonly number[],
  context: ChangeContext,
) => Promise<void>;

/**
 * Replaces the roles of a person. A role can be added only if it is active and the person asking
 * holds every permission in it. Removing the administrator role from the last active
 * administrator is refused, so the platform always keeps someone who can manage it.
 */
export function createSetUserRoles(deps: Deps): SetUserRoles {
  return async (userId, roleIds, context) => {
    refuseOwnAccess(context.actorUserId, userId);
    if ((await deps.access.findSubject(userId)) === null) throw userNotFound();

    const [roles, assignments, catalog, held] = await Promise.all([
      deps.access.listRoles(),
      deps.access.listAssignments(userId),
      deps.permissions.listAll(),
      deps.permissionCodes(context.actorUserId),
    ]);
    const byId = new Map(roles.map((role) => [role.id, role]));
    const requested = [...new Set(roleIds)];
    if (requested.some((id) => !byId.has(id))) {
      throw new ValidationError('The roles are not valid.', [
        { field: 'roleIds', message: 'Some roles do not exist.' },
      ]);
    }

    // The protected role: only a global administrator gives it, takes it, or changes the roles
    // of someone who holds it (no escalation through a role that holds every permission).
    const administrator = roles.find((role) => role.code === ADMINISTRATOR_ROLE_CODE);
    await assertMayChangeAccessOf(deps, context.actorUserId, assignments);
    if (
      administrator !== undefined &&
      requested.includes(administrator.id) &&
      !(await deps.isGlobalAdministrator(context.actorUserId))
    ) {
      throw globalAdministratorOnly('Only a global administrator can give the administrator role.');
    }

    const holds = new Set(held);
    const codeOf = new Map(catalog.map((p) => [p.id, p.code]));
    const assigned = new Set(assignments.map((a) => a.roleId));
    for (const id of requested.filter((roleId) => !assigned.has(roleId))) {
      const role = byId.get(id);
      if (role === undefined) continue;
      if (!role.isActive) {
        throw new ValidationError('The roles are not valid.', [
          { field: 'roleIds', message: `"${role.name}" is inactive.` },
        ]);
      }
      if (!role.permissionIds.every((pid) => holds.has(codeOf.get(pid) ?? ''))) {
        throw new AuthorizationError(
          'ROLE_NOT_GRANTABLE',
          'You can only give roles whose permissions you hold yourself.',
        );
      }
    }

    if (
      administrator !== undefined &&
      assigned.has(administrator.id) &&
      !requested.includes(administrator.id) &&
      (await deps.access.countOtherGlobalAdministrators(userId)) === 0
    ) {
      throw new ConflictError(
        'LAST_ADMINISTRATOR',
        'This is the last active administrator; give the role to someone else first.',
      );
    }

    await deps.access.replaceRoles(userId, requested, context);
  };
}

// ---------------------------------------------------------------------------------------------
// Exceptions of a person

export interface SetExceptionInput {
  readonly effect: ExceptionEffect;
  readonly reason: string;
  readonly validUntil: Date | null;
}
export type SetUserException = (
  userId: number,
  permissionId: number,
  input: SetExceptionInput,
  context: ChangeContext,
) => Promise<void>;
export type RemoveUserException = (
  userId: number,
  permissionId: number,
  context: ChangeContext,
) => Promise<void>;

async function checkException(
  deps: Deps,
  userId: number,
  permissionId: number,
  context: ChangeContext,
) {
  refuseOwnAccess(context.actorUserId, userId);
  if ((await deps.access.findSubject(userId)) === null) throw userNotFound();
  await assertMayChangeAccessOf(
    deps,
    context.actorUserId,
    await deps.access.listAssignments(userId),
  );
  const permission = (await deps.permissions.listAll()).find((p) => p.id === permissionId);
  if (permission === undefined) {
    throw new ResourceNotFoundError('PERMISSION_NOT_FOUND', 'The permission does not exist.');
  }
  // Both ALLOW and DENY (and undoing them) change access to this permission.
  if (!(await deps.permissionCodes(context.actorUserId)).includes(permission.code)) {
    throw notGrantable();
  }
  return permission;
}

/**
 * A global DENY overrides every grant, global or from a group, so only global administrators
 * create it, turn an exception into one, or lift it. `effect` is the new effect (null: removal).
 */
async function assertMayManageDeny(
  deps: Deps,
  actorUserId: number,
  userId: number,
  permissionId: number,
  effect: ExceptionEffect | null,
) {
  const current = (await deps.access.listExceptions(userId)).find(
    (exception) => exception.permissionId === permissionId,
  );
  const touchesDeny = effect === 'DENY' || current?.effect === 'DENY';
  if (touchesDeny && !(await deps.isGlobalAdministrator(actorUserId))) {
    throw globalAdministratorOnly('Only a global administrator can set or lift a denial.');
  }
}

/** Grants (ALLOW) or blocks (DENY) one permission for one person, over what their roles say. */
export function createSetUserException(deps: Deps): SetUserException {
  return async (userId, permissionId, input, context) => {
    const permission = await checkException(deps, userId, permissionId, context);
    await assertMayManageDeny(deps, context.actorUserId, userId, permissionId, input.effect);
    const now = (deps.now ?? (() => new Date()))();
    const reason = input.reason.trim();
    const violations = [];
    if (
      reason.length < EXCEPTION_REASON_MIN_LENGTH ||
      reason.length > EXCEPTION_REASON_MAX_LENGTH
    ) {
      violations.push({
        field: 'reason',
        message: `Explain it in ${String(EXCEPTION_REASON_MIN_LENGTH)}-${String(EXCEPTION_REASON_MAX_LENGTH)} characters.`,
      });
    }
    if (input.validUntil !== null && input.validUntil <= now) {
      violations.push({ field: 'validUntil', message: 'Use a future date.' });
    }
    if (input.effect === 'ALLOW' && !permission.isActive) {
      violations.push({ field: 'permissionId', message: 'The permission is inactive.' });
    }
    if (violations.length > 0) throw new ValidationError('The exception is not valid.', violations);

    await deps.access.setException(
      userId,
      permissionId,
      { effect: input.effect, reason, validFrom: now, validUntil: input.validUntil },
      context,
    );
  };
}

export function createRemoveUserException(deps: Deps): RemoveUserException {
  return async (userId, permissionId, context) => {
    await checkException(deps, userId, permissionId, context);
    await assertMayManageDeny(deps, context.actorUserId, userId, permissionId, null);
    if (!(await deps.access.removeException(userId, permissionId, context))) {
      throw new ResourceNotFoundError(
        'EXCEPTION_NOT_FOUND',
        'The person has no exception for that permission.',
      );
    }
  };
}
