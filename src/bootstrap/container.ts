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
  createPostgresUserDirectory,
  systemClock,
  type AuthenticateSession,
  type AuthorizePermission,
  type GetCurrentUser,
  type ListUsers,
  type LoginWithPassword,
  type Logout,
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
import { createPostgresConnection, type Database } from '../shared/database/postgres.ts';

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

/** Everything the HTTP application needs from the outside world, as ports. */
export interface AppDependencies {
  readonly checkReadiness: CheckReadiness;
  readonly auth: AuthDependencies;
  readonly moduleCatalog: ModuleCatalogDependencies;
  readonly roles: RoleDependencies;
}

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
  };
  return {
    auth,
    createUser: createCreateUserWithPassword({ users, hasher }),
    administratorRole: createPostgresAdministratorRoleBootstrap(db),
  };
}

/** Wires the module catalog. Effective permissions come from the auth module's reader. */
export function createModuleCatalogDependencies(db: Database): ModuleCatalogDependencies {
  const modules = createPostgresModuleCatalogRepository(db);
  const permissions = createPostgresEffectivePermissionReader(db);
  return {
    listModules: createListModules({ modules }),
    getModule: createGetModule({ modules }),
    createModule: createCreateModule({ modules }),
    updateModule: createUpdateModule({ modules }),
    deleteModule: createDeleteModule({ modules }),
    getNavigation: createGetNavigation({
      modules,
      permissionCodes: (userId) => permissions.listCodes(userId),
    }),
  };
}

/** Wires role administration. The caller's permissions come from the auth module's reader. */
export function createRoleDependencies(db: Database): RoleDependencies {
  const roles = createPostgresRoleRepository(db);
  const permissions = createPostgresEffectivePermissionReader(db);
  const permissionCodes = (userId: string) => permissions.listCodes(userId);
  return {
    listRoles: createListRoles({ roles }),
    getRole: createGetRole({ roles }),
    listGrantablePermissions: createListGrantablePermissions({ roles, permissionCodes }),
    createRole: createCreateRole({ roles, permissionCodes }),
    updateRole: createUpdateRole({ roles, permissionCodes }),
    deleteRole: createDeleteRole({ roles }),
  };
}

export function createContainer(options: { config: AppConfig; logger: Logger }): Container {
  const { config, logger } = options;

  const postgres = createPostgresConnection({
    config: config.database,
    applicationName: config.app.name,
    logger,
  });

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
      auth: createAuthDependencies(postgres.db, config).auth,
      moduleCatalog: createModuleCatalogDependencies(postgres.db),
      roles: createRoleDependencies(postgres.db),
    },
    dispose: () => postgres.close(),
  };
}
