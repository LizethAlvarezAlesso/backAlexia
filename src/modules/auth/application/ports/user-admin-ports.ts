import type { ManageableStatus, UserFields, UserStatus } from '../../domain/user-account.ts';

/** Who did it and from where: written to `audit.events` together with the change. */
export interface ChangeContext {
  readonly actorUserId: number;
  readonly requestId: string | null;
  readonly ipAddress: string | null;
}

export interface UserDetail {
  readonly id: number;
  readonly username: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly status: UserStatus;
  readonly emailVerified: boolean;
  readonly mustChangePassword: boolean;
  readonly lastLoginAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** Names of the current, active roles. */
  readonly roles: readonly string[];
  readonly activeSessions: number;
}

export interface NewManagedUser extends UserFields {
  readonly passwordHash: string;
  /** Roles given at creation, already checked by the use case. */
  readonly roleIds: readonly number[];
  /**
   * Security group the person joins in the same transaction (delegated administration, ADR-015).
   * Authorization over the group is the caller's job; `null` for a plain account.
   */
  readonly groupId: number | null;
}

/** A role as needed to decide whether someone may give it. */
export interface GrantableRole {
  readonly id: number;
  readonly name: string;
  readonly isActive: boolean;
  /** Codes of every permission in the role, active or not. */
  readonly permissionCodes: readonly string[];
}

export interface UserAdministrationRepository {
  findDetail(userId: number): Promise<UserDetail | null>;
  /** Another user (deleted ones included) already uses the email or username. */
  isTaken(email: string, username: string, exceptUserId: number | null): Promise<boolean>;
  /**
   * Permission codes the user's roles and exceptions grant, whatever their status, module state
   * or group state. A deliberate over-approximation (not the effective permissions): it only
   * protects people who may hold more than the actor from being managed by them.
   */
  grantedCodes(userId: number): Promise<readonly string[]>;
  /** Permanent global administrators (iam.is_permanent_global_administrator) other than them. */
  countOtherActiveAdministrators(exceptUserId: number): Promise<number>;
  /**
   * Current global assignment (group_id NULL) of the protected administrator role, whatever
   * the person's status: a suspended administrator stays protected.
   */
  hasAdministratorRole(userId: number): Promise<boolean>;
  /** The requested roles that exist; missing ids are simply absent. */
  findRoles(roleIds: readonly number[]): Promise<readonly GrantableRole[]>;

  /**
   * ACTIVE, with a temporary password that must be changed at the first sign-in, and its roles:
   * all in one transaction, so a failure leaves nothing behind.
   */
  create(user: NewManagedUser, context: ChangeContext): Promise<number>;
  update(userId: number, fields: UserFields, context: ChangeContext): Promise<void>;
  /** Leaving ACTIVE closes every session. */
  setStatus(userId: number, status: ManageableStatus, context: ChangeContext): Promise<void>;
  /** Temporary password: must change it, unlocked, every session closed. */
  setTemporaryPassword(userId: number, passwordHash: string, context: ChangeContext): Promise<void>;
  revokeSessions(userId: number, context: ChangeContext): Promise<number>;
  /**
   * Logical deletion: status DELETED, sessions closed, roles and exceptions ended (their dates
   * are closed, not erased). The row is kept.
   */
  markDeleted(userId: number, context: ChangeContext): Promise<void>;
}

/** Effective permission codes of a user, with the same rules as `iam.has_permission`. */
export type PermissionCodesReader = (userId: number) => Promise<readonly string[]>;
