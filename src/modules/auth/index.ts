// Public interface of the auth module. Other code imports from here, never from its folders.
export type { UserAccount, UserStatus } from './domain/user-account.ts';
export { USER_STATUSES } from './domain/user-account.ts';
export type { Principal } from './application/session.use-cases.ts';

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
  USERS_READ_PERMISSION,
  type UsersRoutesOptions,
} from './presentation/users.routes.ts';
export {
  createAuthorizePermission,
  type AuthorizePermission,
} from './application/authorization.use-cases.ts';
export { createListUsers, type ListUsers } from './application/list-users.use-case.ts';
export {
  createPostgresAdministratorRoleBootstrap,
  createPostgresUserDirectory,
} from './infrastructure/persistence/auth.repositories.ts';
