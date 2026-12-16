import type { UserAccount, UserStatus } from '../../domain/user-account.ts';

/** What a password sign-in needs about a user. The hash never leaves the application layer. */
export interface PasswordLoginRecord {
  readonly user: UserAccount;
  readonly credential: {
    readonly passwordHash: string;
    readonly failedAttempts: number;
    readonly lockedUntil: Date | null;
    readonly mustChangePassword: boolean;
  } | null;
}

export interface NewUserWithPassword {
  readonly username: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly status: UserStatus;
  readonly passwordHash: string;
  readonly mustChangePassword: boolean;
}

export interface UserAccountRepository {
  /** Looks the user up by email or username, case-insensitively. */
  readonly findForPasswordLogin: (login: string) => Promise<PasswordLoginRecord | null>;
  readonly findById: (userId: string) => Promise<UserAccount | null>;
  readonly existsByEmailOrUsername: (email: string, username: string) => Promise<boolean>;
  /** Creates the user and its credential atomically. */
  readonly createWithPassword: (input: NewUserWithPassword) => Promise<UserAccount>;
  readonly recordFailedAttempt: (userId: string, lockedUntil: Date | null) => Promise<void>;
  /** Resets the failure counter and stamps last_login_at. */
  readonly recordSuccessfulLogin: (userId: string, at: Date) => Promise<void>;
  readonly updatePasswordHash: (userId: string, passwordHash: string) => Promise<void>;
}

export interface SessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly lastActivityAt: Date;
}

export interface NewSession {
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

export interface SessionRepository {
  readonly create: (input: NewSession) => Promise<SessionRecord>;
  /** Not revoked, not expired, and its user is ACTIVE. */
  readonly findActiveByTokenHash: (tokenHash: string, now: Date) => Promise<SessionRecord | null>;
  readonly touch: (sessionId: string, lastActivityAt: Date, expiresAt: Date) => Promise<void>;
  readonly revoke: (sessionId: string, at: Date) => Promise<void>;
}

export interface PasswordHasher {
  readonly hash: (password: string) => Promise<string>;
  readonly verify: (passwordHash: string, password: string) => Promise<boolean>;
  /** True when the hash uses outdated parameters and should be replaced after a sign-in. */
  readonly needsRehash: (passwordHash: string) => boolean;
}

export interface SessionTokens {
  /** A new opaque, unguessable token for the session cookie. */
  readonly generate: () => string;
  /** One-way digest stored in the database; the token itself is never stored. */
  readonly digest: (token: string) => string;
}

export type AuthenticationEventType =
  'LOGIN_SUCCEEDED' | 'LOGIN_FAILED' | 'ACCOUNT_LOCKED' | 'LOGOUT';

export interface AuthenticationEvent {
  readonly type: AuthenticationEventType;
  readonly userId: string | null;
  readonly sessionId: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  /** Stable reason code; never a password, token or provider message. */
  readonly failureReason: string | null;
}

export interface AuthenticationEventRecorder {
  readonly record: (event: AuthenticationEvent) => Promise<void>;
}

export interface EffectivePermissionReader {
  /** Permission codes the user holds now (roles, overrides, validity windows, active modules). */
  readonly listCodes: (userId: string) => Promise<readonly string[]>;
  /** Names of the active roles currently assigned to the user. */
  readonly listRoleNames: (userId: string) => Promise<readonly string[]>;
}

export interface Clock {
  readonly now: () => Date;
}

export interface UserListQuery {
  /** 0-based page (frontend contract, roadmap D3). */
  readonly page: number;
  readonly pageSize: number;
  /** Case-insensitive match on name, email or username. */
  readonly search: string | null;
  readonly status: UserStatus | null;
  readonly sort: { readonly field: UserListSortField; readonly direction: 'asc' | 'desc' };
}

export const USER_LIST_SORT_FIELDS = ['name', 'lastLoginAt'] as const;
export type UserListSortField = (typeof USER_LIST_SORT_FIELDS)[number];

export interface UserListItem extends UserAccount {
  readonly lastLoginAt: Date | null;
  readonly createdAt: Date;
  /** Names of the roles currently assigned (validity window applied). */
  readonly roles: readonly string[];
}

export interface UserDirectory {
  list(
    query: UserListQuery,
  ): Promise<{ readonly items: readonly UserListItem[]; readonly total: number }>;
}

export interface AdministratorRoleBootstrap {
  /**
   * Ensures the system administrator role exists with every active permission and assigns it to
   * the user. Only for the command line bootstrap, never exposed through the API.
   */
  readonly grantAdministrator: (
    userId: string,
  ) => Promise<{ readonly roleCode: string; readonly permissionCount: number }>;
}
