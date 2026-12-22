import type { TransactionScope } from '../../../../shared/domain/domain-event.ts';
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
  readonly findById: (userId: number) => Promise<UserAccount | null>;
  readonly existsByEmailOrUsername: (email: string, username: string) => Promise<boolean>;
  /** Creates the user and its credential atomically. */
  readonly createWithPassword: (input: NewUserWithPassword) => Promise<UserAccount>;
  readonly recordFailedAttempt: (userId: number, lockedUntil: Date | null) => Promise<void>;
  /** Resets the failure counter and stamps last_login_at. */
  readonly recordSuccessfulLogin: (userId: number, at: Date) => Promise<void>;
  readonly updatePasswordHash: (userId: number, passwordHash: string) => Promise<void>;
  readonly findPasswordHash: (userId: number) => Promise<string | null>;
  /** Stores the person's own new password and clears "must change password". */
  readonly changeOwnPassword: (userId: number, passwordHash: string, at: Date) => Promise<void>;
}

export interface SessionRecord {
  readonly id: number;
  readonly userId: number;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly lastActivityAt: Date;
  /** The credential requires a new password before using anything else. */
  readonly mustChangePassword: boolean;
}

export interface NewSession {
  readonly userId: number;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

export interface SessionRepository {
  readonly create: (input: NewSession) => Promise<SessionRecord>;
  /** Not revoked, not expired, and its user is ACTIVE. */
  readonly findActiveByTokenHash: (tokenHash: string, now: Date) => Promise<SessionRecord | null>;
  readonly touch: (sessionId: number, lastActivityAt: Date, expiresAt: Date) => Promise<void>;
  readonly revoke: (sessionId: number, at: Date) => Promise<void>;
  /** Closes every open session of the user except, optionally, one. */
  readonly revokeAllForUser: (
    userId: number,
    at: Date,
    exceptSessionId: number | null,
  ) => Promise<void>;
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
  'LOGIN_SUCCEEDED' | 'LOGIN_FAILED' | 'ACCOUNT_LOCKED' | 'LOGOUT' | 'PASSWORD_CHANGED';

export interface AuthenticationEvent {
  readonly type: AuthenticationEventType;
  readonly userId: number | null;
  readonly sessionId: number | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  /** Stable reason code; never a password, token or provider message. */
  readonly failureReason: string | null;
}

export interface AuthenticationEventRecorder {
  readonly record: (event: AuthenticationEvent) => Promise<void>;
}

/** Authorization as PostgreSQL resolves it (iam.has_permission and friends); never cached. */
export interface EffectivePermissionReader {
  /** Permission codes the user holds now: global and group grants, validity, active modules. */
  readonly listCodes: (userId: number) => Promise<readonly string[]>;
  /** One permission, evaluated by `iam.has_permission` (cheaper than listing all of them). */
  readonly hasPermission: (userId: number, permissionCode: string) => Promise<boolean>;
  /** Names of the active roles that count now (global, or inside an active group). */
  readonly listRoleNames: (userId: number) => Promise<readonly string[]>;
  /**
   * Holds the protected `administrator` role through a current global assignment (ACTIVE user,
   * active role). Holding admin.* permissions does not make someone a global administrator.
   */
  readonly isGlobalAdministrator: (userId: number) => Promise<boolean>;
  /** Current delegated administrator of that active group (`iam.can_manage_group`). */
  readonly canManageGroup: (userId: number, groupId: number) => Promise<boolean>;
  /** Current delegated administrator of at least one active group. */
  readonly managesAnyGroup: (userId: number) => Promise<boolean>;
}

/** A request an authenticated person was not allowed to make (HTTP 403). */
export interface AccessDenial {
  readonly userId: number;
  /** Stable error code (ACCESS_DENIED, USER_MORE_PRIVILEGED...), never a message. */
  readonly code: string;
  readonly method: string;
  /** Route template (/api/v1/users/:id), not the raw URL: no query strings. */
  readonly route: string;
  readonly ipAddress: string | null;
  readonly requestId: string | null;
}

/**
 * Writes the evidence of a denied attempt in its own statement (autocommit), outside any
 * transaction, so the rollback of the denied operation cannot erase it.
 */
export interface AccessDenialRecorder {
  readonly record: (denial: AccessDenial) => Promise<void>;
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
    userId: number,
  ) => Promise<{ readonly roleCode: string; readonly permissionCount: number }>;
}

/**
 * Who holds what, for features that must reach people by role, permission or group (e.g.
 * notification recipients). Read-only, ids only. Runs inside the caller's transaction.
 */
export interface AccessHolderDirectory {
  /** Of the given ids, those of ACTIVE users. */
  filterActiveUsers(userIds: readonly number[], scope: TransactionScope): Promise<number[]>;
  /** ACTIVE users with a current global assignment of the role (the role active). */
  activeUsersWithRole(roleId: number, scope: TransactionScope): Promise<number[]>;
  /** ACTIVE users for whom iam.has_permission answers true now. */
  activeUsersWithPermission(permissionId: number, scope: TransactionScope): Promise<number[]>;
  /** ACTIVE members of an ACTIVE security group. */
  activeMembersOfGroup(groupId: number, scope: TransactionScope): Promise<number[]>;
}
