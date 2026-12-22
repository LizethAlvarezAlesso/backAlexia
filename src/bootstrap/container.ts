import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.ts';
import {
  createArgon2PasswordHasher,
  createCreateUserWithPassword,
  createPostgresAdministratorRoleBootstrap,
  createAuthenticateSession,
  createAuthorizePermission,
  createCryptoSessionTokens,
  createDrizzleAuthenticationEventRecorder,
  createDrizzleSessionRepository,
  createDrizzleUserAccountRepository,
  createGetCurrentUser,
  createListUsers,
  createLoginWithPassword,
  createLogout,
  createPostgresEffectivePermissionReader,
  createPostgresAccessDenialRecorder,
  createListNavigationPermissions,
  createPostgresUserDirectory,
  systemClock,
  type AuthenticateSession,
  type AuthorizePermission,
  type GetCurrentUser,
  type ListUsers,
  type LoginWithPassword,
  type Logout,
  createChangeOwnPassword,
  createCreateUser,
  createDeleteUser,
  createGetUser,
  createResetUserPassword,
  createRevokeUserSessions,
  createSetUserStatus,
  createUpdateUser,
  createPostgresUserAdministrationRepository,
  type ChangeOwnPassword,
  type AccessDenialRecorder,
  type UserAdministrationHandlers,
} from '../modules/auth/index.ts';
import {
  createCreateModule,
  createDeleteModule,
  createGetModule,
  createGetNavigation,
  createListModules,
  createPostgresModuleCatalogRepository,
  createUpdateModule,
  type CreateModule,
  type DeleteModule,
  type GetModule,
  type GetNavigation,
  type ListModules,
  type UpdateModule,
} from '../modules/module-catalog/index.ts';
import {
  createCreatePermission,
  createDeletePermission,
  createGetRoleMatrix,
  createGetUserAccess,
  createListPermissions,
  createPostgresPermissionCatalogRepository,
  createPostgresUserAccessRepository,
  createRemoveUserException,
  createSetUserException,
  createSetUserRoles,
  createUpdatePermission,
  type CreatePermission,
  type DeletePermission,
  type GetRoleMatrix,
  type GetUserAccess,
  type ListPermissions,
  type RemoveUserException,
  type SetUserException,
  type SetUserRoles,
  type UpdatePermission,
} from '../modules/permissions/index.ts';
import {
  createCreateRole,
  createDeleteRole,
  createGetRole,
  createListGrantablePermissions,
  createListRoles,
  createPostgresRoleRepository,
  createUpdateRole,
  type CreateRole,
  type DeleteRole,
  type GetRole,
  type ListGrantablePermissions,
  type ListRoles,
  type UpdateRole,
} from '../modules/roles/index.ts';
import {
  createCheckReadiness,
  createPostgresHealthCheck,
  type CheckReadiness,
} from '../modules/health/index.ts';
import {
  createAddMember,
  createCreateMemberAccount,
  createAuthorizeGroupAction,
  createCreateCustomRole,
  createCreateGroup,
  createGetCatalog,
  createGetCatalogOptions,
  createGetMemberPermissions,
  createListGroupAudit,
  createListMembershipsOf,
  createGetGroup,
  createGetMemberAccess,
  createListAdmins,
  createListCustomRoles,
  createListGroups,
  createListMembers,
  createPostgresSecurityGroupRepository,
  createRemoveAdmin,
  createRemoveMember,
  createRemoveMemberException,
  createSetAdmin,
  createSetCatalog,
  createSetMemberException,
  createSetMemberRoles,
  createUpdateCustomRole,
  createUpdateGroup,
  type SecurityGroupRoutesOptions,
} from '../modules/security-groups/index.ts';
import {
  createCountUnread,
  createListInbox,
  createMarkAllRead,
  createPostgresDeviceRepository,
  createPostgresInboxRepository,
  createRegisterDevice,
  createUnregisterDevice,
  type RegisterDevice,
  type UnregisterDevice,
  createSetReadStatus,
  type CountUnread,
  type ListInbox,
  type MarkAllRead,
  type SetReadStatus,
} from '../modules/notifications/index.ts';
import { createPostgresConnection, type Database } from '../shared/database/postgres.ts';
import type { DomainEventPublisher } from '../shared/domain/domain-event.ts';
import {
  createDomainEventPublisher,
  createPlatformSubscriptionRegistry,
} from './event-subscriptions.ts';

/**
 * Composition root: the single place where concrete implementations are chosen and wired.
 * Modules receive what they need through explicit factory arguments (constructor injection);
 * there is no service locator and nothing business-related is hung on the Fastify instance.
 */

export interface AuthDependencies {
  readonly authenticateSession: AuthenticateSession;
  readonly loginWithPassword: LoginWithPassword;
  readonly logout: Logout;
  readonly getCurrentUser: GetCurrentUser;
  readonly authorizePermission: AuthorizePermission;
  readonly listUsers: ListUsers;
  readonly changeOwnPassword: ChangeOwnPassword;
  readonly accessDenials: AccessDenialRecorder;
}

export interface ModuleCatalogDependencies {
  readonly listModules: ListModules;
  readonly getModule: GetModule;
  readonly createModule: CreateModule;
  readonly updateModule: UpdateModule;
  readonly deleteModule: DeleteModule;
  readonly getNavigation: GetNavigation;
}

export interface RoleDependencies {
  readonly listRoles: ListRoles;
  readonly getRole: GetRole;
  readonly listGrantablePermissions: ListGrantablePermissions;
  readonly createRole: CreateRole;
  readonly updateRole: UpdateRole;
  readonly deleteRole: DeleteRole;
}

export interface PermissionDependencies {
  readonly listPermissions: ListPermissions;
  readonly createPermission: CreatePermission;
  readonly updatePermission: UpdatePermission;
  readonly deletePermission: DeletePermission;
  readonly getRoleMatrix: GetRoleMatrix;
  readonly getUserAccess: GetUserAccess;
  readonly setUserRoles: SetUserRoles;
  readonly setUserException: SetUserException;
  readonly removeUserException: RemoveUserException;
}

export interface NotificationDependencies {
  readonly listInbox: ListInbox;
  readonly countUnread: CountUnread;
  readonly setReadStatus: SetReadStatus;
  readonly markAllRead: MarkAllRead;
  readonly registerDevice: RegisterDevice;
  readonly unregisterDevice: UnregisterDevice;
}

/** Everything the HTTP application needs from the outside world, as ports. */
export interface AppDependencies {
  readonly checkReadiness: CheckReadiness;
  readonly auth: AuthDependencies;
  readonly moduleCatalog: ModuleCatalogDependencies;
  readonly roles: RoleDependencies;
  readonly permissions: PermissionDependencies;
  readonly users: UserAdministrationHandlers;
  readonly securityGroups: SecurityGroupDependencies;
  readonly notifications: NotificationDependencies;
}

/** Everything the security-group routes need (the routes' options). */
export type SecurityGroupDependencies = SecurityGroupRoutesOptions;

export interface Container {
  readonly dependencies: AppDependencies;
  /** Releases every resource the container created (pools, clients...). */
  dispose(): Promise<void>;
}

const READINESS_CHECK_TIMEOUT_MS = 3_000;

/** Wires the auth module on top of PostgreSQL. Also used by the user:create command. */
export function createAuthDependencies(db: Database, config: AppConfig) {
  const users = createDrizzleUserAccountRepository(db);
  const sessions = createDrizzleSessionRepository(db);
  const permissions = createPostgresEffectivePermissionReader(db);
  const events = createDrizzleAuthenticationEventRecorder(db);
  const hasher = createArgon2PasswordHasher();
  const tokens = createCryptoSessionTokens();
  const timeouts = config.auth.session;

  const auth: AuthDependencies = {
    authenticateSession: createAuthenticateSession({
      sessions,
      tokens,
      clock: systemClock,
      timeouts,
    }),
    loginWithPassword: createLoginWithPassword({
      users,
      sessions,
      hasher,
      tokens,
      events,
      permissions,
      clock: systemClock,
      timeouts,
      lockout: config.auth.login,
    }),
    logout: createLogout({ sessions, events, clock: systemClock }),
    getCurrentUser: createGetCurrentUser({ users, permissions }),
    authorizePermission: createAuthorizePermission({ permissions }),
    listUsers: createListUsers({ directory: createPostgresUserDirectory(db) }),
    changeOwnPassword: createChangeOwnPassword({
      users,
      sessions,
      hasher,
      events,
      clock: systemClock,
    }),
    accessDenials: createPostgresAccessDenialRecorder(db),
  };
  const admin = {
    users: createPostgresUserAdministrationRepository(db),
    hasher,
    permissionCodes: (userId: number) => permissions.listCodes(userId),
    isGlobalAdministrator: (userId: number) => permissions.isGlobalAdministrator(userId),
  };
  const userAdministration: UserAdministrationHandlers = {
    getUser: createGetUser(admin),
    createUser: createCreateUser(admin),
    updateUser: createUpdateUser(admin),
    setUserStatus: createSetUserStatus(admin),
    resetUserPassword: createResetUserPassword(admin),
    revokeUserSessions: createRevokeUserSessions(admin),
    deleteUser: createDeleteUser(admin),
  };
  return {
    auth,
    userAdministration,
    createUser: createCreateUserWithPassword({ users, hasher }),
    administratorRole: createPostgresAdministratorRoleBootstrap(db),
  };
}

/** Wires the module catalog. Effective permissions come from the auth module's reader. */
export function createModuleCatalogDependencies(db: Database): ModuleCatalogDependencies {
  const modules = createPostgresModuleCatalogRepository(db);
  const navigationPermissions = createListNavigationPermissions({
    permissions: createPostgresEffectivePermissionReader(db),
  });
  return {
    listModules: createListModules({ modules }),
    getModule: createGetModule({ modules }),
    createModule: createCreateModule({ modules }),
    updateModule: createUpdateModule({ modules }),
    deleteModule: createDeleteModule({ modules }),
    getNavigation: createGetNavigation({
      modules,
      permissionCodes: navigationPermissions,
    }),
  };
}

/** Wires role administration. The caller's permissions come from the auth module's reader. */
/**
 * Wires security groups. Authorization answers (has_permission, can_manage_group,
 * is_global_administrator) come from the auth module's reader: one source of truth.
 */
export function createSecurityGroupDependencies(
  db: Database,
  userAdministration: Pick<UserAdministrationHandlers, 'createUser'>,
  events: DomainEventPublisher,
): SecurityGroupDependencies {
  const reader = createPostgresEffectivePermissionReader(db);
  const authorization = {
    hasPermission: (userId: number, code: string) => reader.hasPermission(userId, code),
    canManageGroup: (userId: number, groupId: number) => reader.canManageGroup(userId, groupId),
    managesAnyGroup: (userId: number) => reader.managesAnyGroup(userId),
    isGlobalAdministrator: (userId: number) => reader.isGlobalAdministrator(userId),
  };
  const deps = { groups: createPostgresSecurityGroupRepository(db, events), authorization };
  return {
    authorizeGroupAction: createAuthorizeGroupAction({ authorization }),
    listGroups: createListGroups(deps),
    getGroup: createGetGroup(deps),
    createGroup: createCreateGroup(deps),
    updateGroup: createUpdateGroup(deps),
    getCatalog: createGetCatalog(deps),
    getCatalogOptions: createGetCatalogOptions(deps),
    getMemberPermissions: createGetMemberPermissions(deps),
    listGroupAudit: createListGroupAudit(deps),
    listMembershipsOf: createListMembershipsOf(deps),
    setCatalog: createSetCatalog(deps),
    listMembers: createListMembers(deps),
    addMember: createAddMember(deps),
    // The auth module creates the account (policy, hashing) and the membership in one transaction.
    createMemberAccount: createCreateMemberAccount({
      ...deps,
      provisionAccount: async (account, groupId, context) =>
        (await userAdministration.createUser({ ...account, groupId }, context)).id,
    }),
    removeMember: createRemoveMember(deps),
    listAdmins: createListAdmins(deps),
    setAdmin: createSetAdmin(deps),
    removeAdmin: createRemoveAdmin(deps),
    listCustomRoles: createListCustomRoles(deps),
    createCustomRole: createCreateCustomRole(deps),
    updateCustomRole: createUpdateCustomRole(deps),
    getMemberAccess: createGetMemberAccess(deps),
    setMemberRoles: createSetMemberRoles(deps),
    setMemberException: createSetMemberException(deps),
    removeMemberException: createRemoveMemberException(deps),
  };
}

export function createRoleDependencies(db: Database): RoleDependencies {
  const roles = createPostgresRoleRepository(db);
  const permissions = createPostgresEffectivePermissionReader(db);
  const permissionCodes = (userId: number) => permissions.listCodes(userId);
  return {
    listRoles: createListRoles({ roles }),
    getRole: createGetRole({ roles }),
    listGrantablePermissions: createListGrantablePermissions({ roles, permissionCodes }),
    createRole: createCreateRole({ roles, permissionCodes }),
    updateRole: createUpdateRole({ roles, permissionCodes }),
    deleteRole: createDeleteRole({ roles }),
  };
}

/** Wires the permission catalog and per-person access. */
export function createPermissionDependencies(
  db: Database,
  events: DomainEventPublisher,
): PermissionDependencies {
  const permissions = createPostgresPermissionCatalogRepository(db);
  const access = createPostgresUserAccessRepository(db, events);
  const reader = createPostgresEffectivePermissionReader(db);
  const permissionCodes = (userId: number) => reader.listCodes(userId);
  const isGlobalAdministrator = (userId: number) => reader.isGlobalAdministrator(userId);
  const deps = { permissions, access, permissionCodes, isGlobalAdministrator };
  return {
    listPermissions: createListPermissions({ permissions }),
    createPermission: createCreatePermission({ permissions }),
    updatePermission: createUpdatePermission({ permissions }),
    deletePermission: createDeletePermission({ permissions }),
    getRoleMatrix: createGetRoleMatrix({ access }),
    getUserAccess: createGetUserAccess(deps),
    setUserRoles: createSetUserRoles(deps),
    setUserException: createSetUserException(deps),
    removeUserException: createRemoveUserException(deps),
  };
}

/** Wires the personal inbox (notifications are produced by the worker, ADR-016/017). */
export function createNotificationDependencies(db: Database): NotificationDependencies {
  const inbox = createPostgresInboxRepository(db);
  const devices = createPostgresDeviceRepository(db);
  return {
    listInbox: createListInbox({ inbox }),
    countUnread: createCountUnread({ inbox }),
    setReadStatus: createSetReadStatus({ inbox }),
    markAllRead: createMarkAllRead({ inbox }),
    registerDevice: createRegisterDevice({ devices }),
    unregisterDevice: createUnregisterDevice({ devices }),
  };
}

export function createContainer(options: { config: AppConfig; logger: Logger }): Container {
  const { config, logger } = options;

  const postgres = createPostgresConnection({
    config: config.database,
    applicationName: config.app.name,
    logger,
  });

  const authDependencies = createAuthDependencies(postgres.db, config);
  // Producers write events into the outbox; the worker delivers them (ADR-016/017).
  const events = createDomainEventPublisher(createPlatformSubscriptionRegistry());
  const checkReadiness = createCheckReadiness({
    checks: [createPostgresHealthCheck(postgres)],
    timeoutMs: READINESS_CHECK_TIMEOUT_MS,
    onCheckFailed: (check, error) => {
      logger.warn({ err: error, check }, 'Readiness check failed');
    },
  });

  return {
    dependencies: {
      checkReadiness,
      auth: authDependencies.auth,
      users: authDependencies.userAdministration,
      moduleCatalog: createModuleCatalogDependencies(postgres.db),
      roles: createRoleDependencies(postgres.db),
      permissions: createPermissionDependencies(postgres.db, events),
      securityGroups: createSecurityGroupDependencies(
        postgres.db,
        authDependencies.userAdministration,
        events,
      ),
      notifications: createNotificationDependencies(postgres.db),
    },
    dispose: () => postgres.close(),
  };
}
