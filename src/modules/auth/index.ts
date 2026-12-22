// Public interface of the auth module. Other code imports from here, never from its folders.
export type { UserAccount, UserStatus } from './domain/user-account.ts';
export {
  EMAIL_MAX_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  USER_NAME_MAX_LENGTH,
  USER_STATUSES,
} from './domain/user-account.ts';
export type { Principal } from './application/session.use-cases.ts';
export type {
  AccessDenial,
  AccessDenialRecorder,
  AccessHolderDirectory,
} from './application/ports/auth-ports.ts';

// Use cases (wired in src/bootstrap/container.ts).
export {
  createLoginWithPassword,
  type LoginWithPassword,
} from './application/login-with-password.use-case.ts';
export {
  createAuthenticateSession,
  createGetCurrentUser,
  createLogout,
  type AuthenticateSession,
  type GetCurrentUser,
  type Logout,
} from './application/session.use-cases.ts';
export {
  createCreateUserWithPassword,
  type CreateUserWithPassword,
} from './application/create-user-with-password.use-case.ts';

// Adapters.
export { createArgon2PasswordHasher } from './infrastructure/argon2.password-hasher.ts';
export { createCryptoSessionTokens, systemClock } from './infrastructure/crypto.session-tokens.ts';
export {
  createDrizzleAuthenticationEventRecorder,
  createDrizzleSessionRepository,
  createDrizzleUserAccountRepository,
  createPostgresEffectivePermissionReader,
  createPostgresAccessDenialRecorder,
} from './infrastructure/persistence/auth.repositories.ts';

// HTTP.
export {
  authGuardPlugin,
  requirePrincipal,
  type AuthGuardOptions,
} from './presentation/auth-guard.plugin.ts';
export { authRoutes, type AuthRoutesOptions } from './presentation/auth.routes.ts';
export {
  usersRoutes,
  USERS_CREATE_PERMISSION,
  USERS_DELETE_PERMISSION,
  USERS_READ_PERMISSION,
  USERS_REVOKE_SESSIONS_PERMISSION,
  USERS_SUSPEND_PERMISSION,
  USERS_UPDATE_PERMISSION,
  type UserAdministrationHandlers,
  type UsersRoutesOptions,
} from './presentation/users.routes.ts';
export {
  createChangeOwnPassword,
  type ChangeOwnPassword,
} from './application/change-password.use-case.ts';
export {
  createCreateUser,
  createDeleteUser,
  createGetUser,
  createResetUserPassword,
  createRevokeUserSessions,
  createSetUserStatus,
  createUpdateUser,
} from './application/user-admin.use-cases.ts';
export type { UserDetail } from './application/ports/user-admin-ports.ts';
export { createPostgresUserAdministrationRepository } from './infrastructure/persistence/user-admin.repository.ts';
export {
  createAuthorizePermission,
  createListNavigationPermissions,
  SECURITY_GROUPS_ACCESS_PERMISSION,
  type AuthorizePermission,
} from './application/authorization.use-cases.ts';
export { createListUsers, type ListUsers } from './application/list-users.use-case.ts';
export {
  createPostgresAdministratorRoleBootstrap,
  createPostgresUserDirectory,
} from './infrastructure/persistence/auth.repositories.ts';
export { createPostgresAccessHolderDirectory } from './infrastructure/persistence/access-holder-directory.ts';
export {
  createPostgresSessionActivity,
  type SessionActivityReader,
} from './infrastructure/persistence/session-activity.ts';
