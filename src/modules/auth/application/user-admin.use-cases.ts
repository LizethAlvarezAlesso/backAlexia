import {
  AuthorizationError,
  ConflictError,
  ResourceNotFoundError,
  ValidationError,
} from '../../../shared/errors/index.ts';
import {
  assertPasswordPolicy,
  DELETED_STATUS,
  normalizeUserFields,
  type ManageableStatus,
  type UserFields,
} from '../domain/user-account.ts';
import type { PasswordHasher } from './ports/auth-ports.ts';
import type {
  ChangeContext,
  PermissionCodesReader,
  UserAdministrationRepository,
  UserDetail,
} from './ports/user-admin-ports.ts';

interface Deps {
  readonly users: UserAdministrationRepository;
  readonly hasher: PasswordHasher;
  readonly permissionCodes: PermissionCodesReader;
  /** Holder of the protected administrator role through a current global assignment. */
  readonly isGlobalAdministrator: (userId: number) => Promise<boolean>;
}

const userNotFound = () => new ResourceNotFoundError('USER_NOT_FOUND', 'The user does not exist.');
const taken = () =>
  new ConflictError('USER_ALREADY_EXISTS', 'Another user already uses that email or username.');

/** A user that exists and is not deleted. Deleted users behave as if they did not exist. */
async function findLiving(deps: Deps, userId: number): Promise<UserDetail> {
  const user = await deps.users.findDetail(userId);
  if (user === null || user.status === DELETED_STATUS) throw userNotFound();
  return user;
}

/**
 * Checks before acting on someone else's account:
 *  - nobody suspends, deletes, resets or signs themselves out through administration;
 *  - nobody acts on a person who holds permissions they do not hold (no taking over an
 *    administrator from a lesser account);
 *  - only a global administrator acts on a global administrator: holding admin.users.* is
 *    authorization for the operation, not the protected role itself.
 */
async function assertCanManage(deps: Deps, actorUserId: number, target: UserDetail, self: boolean) {
  if (!self && actorUserId === target.id) {
    throw new AuthorizationError(
      'OWN_ACCOUNT_ACTION_FORBIDDEN',
      'Another administrator must do this to your account.',
    );
  }
  if (actorUserId === target.id) return;
  if (
    (await deps.users.hasAdministratorRole(target.id)) &&
    !(await deps.isGlobalAdministrator(actorUserId))
  ) {
    throw new AuthorizationError(
      'GLOBAL_ADMINISTRATOR_PROTECTED',
      'Only a global administrator can change a global administrator.',
    );
  }
  const [held, theirs] = await Promise.all([
    deps.permissionCodes(actorUserId),
    deps.users.grantedCodes(target.id),
  ]);
  const holds = new Set(held);
  if (theirs.some((code) => !holds.has(code))) {
    throw new AuthorizationError(
      'USER_MORE_PRIVILEGED',
      'That person has permissions you do not hold; ask someone with more access.',
    );
  }
}

/** The platform always keeps one active administrator. */
async function assertNotLastAdministrator(deps: Deps, target: UserDetail) {
  if (
    target.status === 'ACTIVE' &&
    (await deps.users.hasAdministratorRole(target.id)) &&
    (await deps.users.countOtherActiveAdministrators(target.id)) === 0
  ) {
    throw new ConflictError(
      'LAST_ADMINISTRATOR',
      'This is the last active administrator; give the role to someone else first.',
    );
  }
}

/** Same permission that `PUT /users/{id}/roles` requires (permissions module). */
export const ROLES_ASSIGN_PERMISSION_CODE = 'admin.roles.assign';

const invalidRoles = (message: string) =>
  new ValidationError('The roles are not valid.', [{ field: 'roleIds', message }]);

/**
 * Same rules as assigning roles later: the person creating the account may assign roles, and
 * each role exists, is active, and holds only permissions they hold themselves.
 */
async function checkInitialRoles(deps: Deps, actorUserId: number, roleIds: readonly number[]) {
  const requested = [...new Set(roleIds)];
  if (requested.length === 0) return requested;
  const held = new Set(await deps.permissionCodes(actorUserId));
  if (!held.has(ROLES_ASSIGN_PERMISSION_CODE)) {
    throw new AuthorizationError('ROLE_ASSIGNMENT_FORBIDDEN', 'You cannot assign roles.');
  }
  const roles = await deps.users.findRoles(requested);
  if (roles.length !== requested.length) throw invalidRoles('Some roles do not exist.');
  for (const role of roles) {
    if (!role.isActive) throw invalidRoles(`"${role.name}" is inactive.`);
    if (!role.permissionCodes.every((code) => held.has(code))) {
      throw new AuthorizationError(
        'ROLE_NOT_GRANTABLE',
        'You can only give roles whose permissions you hold yourself.',
      );
    }
  }
  return requested;
}

export type GetUser = (userId: number) => Promise<UserDetail>;
export type CreateUser = (
  input: UserFields & {
    readonly temporaryPassword: string;
    readonly roleIds?: readonly number[];
    /** Born as a member of this security group (the caller authorized the group). */
    readonly groupId?: number;
  },
  context: ChangeContext,
) => Promise<UserDetail>;
export type UpdateUser = (
  userId: number,
  changes: Partial<UserFields>,
  context: ChangeContext,
) => Promise<UserDetail>;
export type SetUserStatus = (
  userId: number,
  status: ManageableStatus,
  context: ChangeContext,
) => Promise<UserDetail>;
export type ResetUserPassword = (
  userId: number,
  temporaryPassword: string,
  context: ChangeContext,
) => Promise<UserDetail>;
export type RevokeUserSessions = (userId: number, context: ChangeContext) => Promise<number>;
export type DeleteUser = (userId: number, context: ChangeContext) => Promise<void>;

export function createGetUser(deps: Pick<Deps, 'users'>): GetUser {
  return (userId) => findLiving(deps as Deps, userId);
}

/**
 * New people start ACTIVE with a temporary password they must replace when they sign in, and
 * optionally with roles.
 */
export function createCreateUser(deps: Deps): CreateUser {
  return async (input, context) => {
    const fields = normalizeUserFields(input);
    assertPasswordPolicy(input.temporaryPassword);
    const roleIds = await checkInitialRoles(deps, context.actorUserId, input.roleIds ?? []);
    if (await deps.users.isTaken(fields.email, fields.username, null)) throw taken();
    const id = await deps.users.create(
      {
        ...fields,
        passwordHash: await deps.hasher.hash(input.temporaryPassword),
        roleIds,
        groupId: input.groupId ?? null,
      },
      context,
    );
    return findLiving(deps, id);
  };
}

/** Name, email and username. People may correct their own data; status has its own action. */
export function createUpdateUser(deps: Deps): UpdateUser {
  return async (userId, changes, context) => {
    const current = await findLiving(deps, userId);
    await assertCanManage(deps, context.actorUserId, current, true);
    const fields = normalizeUserFields({
      username: changes.username ?? current.username,
      email: changes.email ?? current.email,
      firstName: changes.firstName ?? current.firstName,
      lastName: changes.lastName ?? current.lastName,
    });
    if (await deps.users.isTaken(fields.email, fields.username, userId)) throw taken();
    await deps.users.update(userId, fields, context);
    return findLiving(deps, userId);
  };
}

export function createSetUserStatus(deps: Deps): SetUserStatus {
  return async (userId, status, context) => {
    const current = await findLiving(deps, userId);
    await assertCanManage(deps, context.actorUserId, current, false);
    if (status === current.status) return current;
    if (status !== 'ACTIVE') await assertNotLastAdministrator(deps, current);
    await deps.users.setStatus(userId, status, context);
    return findLiving(deps, userId);
  };
}

/** For a forgotten password: a new temporary one, to be changed at the next sign-in. */
export function createResetUserPassword(deps: Deps): ResetUserPassword {
  return async (userId, temporaryPassword, context) => {
    const current = await findLiving(deps, userId);
    await assertCanManage(deps, context.actorUserId, current, false);
    assertPasswordPolicy(temporaryPassword);
    await deps.users.setTemporaryPassword(
      userId,
      await deps.hasher.hash(temporaryPassword),
      context,
    );
    return findLiving(deps, userId);
  };
}

export function createRevokeUserSessions(deps: Deps): RevokeUserSessions {
  return async (userId, context) => {
    const current = await findLiving(deps, userId);
    await assertCanManage(deps, context.actorUserId, current, false);
    return deps.users.revokeSessions(userId, context);
  };
}

/** Logical deletion only: the user gets status DELETED and the row stays. */
export function createDeleteUser(deps: Deps): DeleteUser {
  return async (userId, context) => {
    const current = await findLiving(deps, userId);
    await assertCanManage(deps, context.actorUserId, current, false);
    await assertNotLastAdministrator(deps, current);
    await deps.users.markDeleted(userId, context);
  };
}
