import type {
  CatalogOptions,
  CustomRole,
  GroupAuditEntry,
  MemberPermissionState,
  UserGroupMembership,
  GroupAdmin,
  GroupCatalog,
  GroupMember,
  GroupPerson,
  MemberAccess,
  SecurityGroup,
  SecurityGroupSummary,
} from '../../domain/security-group.ts';

/** Who did it and from where: written to `audit.events` together with the change. */
export interface ChangeContext {
  readonly actorUserId: number;
  readonly requestId: string | null;
  readonly ipAddress: string | null;
}

/**
 * Authorization answers, all resolved by PostgreSQL (`iam.has_permission`,
 * `iam.can_manage_group`, `iam.is_global_administrator`). Implemented by the auth module's
 * reader; never cached.
 */
export interface GroupAuthorization {
  readonly hasPermission: (userId: number, permissionCode: string) => Promise<boolean>;
  readonly canManageGroup: (userId: number, groupId: number) => Promise<boolean>;
  readonly managesAnyGroup: (userId: number) => Promise<boolean>;
  readonly isGlobalAdministrator: (userId: number) => Promise<boolean>;
}

/** Data of a brand-new account created by a group's administration (temporary password). */
export interface NewMemberAccount {
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
  readonly username: string;
  readonly temporaryPassword: string;
}

/**
 * Creates the account (validation, password policy, hashing: the auth module) and makes it a
 * member of the group in the same transaction. Returns the new user id. Throws a ConflictError
 * with code `USER_ALREADY_EXISTS` when the email or username is taken.
 */
export type ProvisionMemberAccount = (
  account: NewMemberAccount,
  groupId: number,
  context: ChangeContext,
) => Promise<number>;

export interface NewGroup {
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
}

export interface GroupChanges {
  readonly name: string;
  readonly description: string | null;
  readonly isActive: boolean;
}

export interface NewCustomRole {
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly permissionIds: readonly number[];
}

export interface CustomRoleChanges {
  readonly name: string;
  readonly description: string | null;
  readonly isActive: boolean;
  readonly permissionIds: readonly number[];
}

export interface NewGroupException {
  readonly effect: 'ALLOW' | 'DENY';
  readonly reason: string;
  readonly validFrom: Date;
  readonly validUntil: Date | null;
}

/** A global role that could be put in a group catalog, as the use cases need to judge it. */
export interface RoleCandidate {
  readonly id: number;
  readonly isSystem: boolean;
  /** Null for a global role; otherwise the group that owns it. */
  readonly groupId: number | null;
}

export interface PermissionCandidate {
  readonly id: number;
  readonly code: string;
  readonly isActive: boolean;
}

/**
 * `iam.security_groups` and everything scoped to a group. Each mutation runs in one SERIALIZABLE
 * transaction that also writes its `audit.events` row; it touches only rows of that group.
 */
export interface SecurityGroupRepository {
  /** Every group with its counts. The table is small, so callers filter and page in memory. */
  listAll(): Promise<readonly SecurityGroupSummary[]>;
  /** Ids of the active groups the person administers now (`iam.can_manage_group`). */
  listManagedGroupIds(userId: number): Promise<readonly number[]>;
  findById(groupId: number): Promise<SecurityGroupSummary | null>;
  create(group: NewGroup, context: ChangeContext): Promise<SecurityGroup>;
  update(groupId: number, changes: GroupChanges, context: ChangeContext): Promise<void>;

  getCatalog(groupId: number): Promise<GroupCatalog>;
  /** Everything a catalog may hold, for the global catalog editor. */
  getCatalogOptions(): Promise<CatalogOptions>;
  findRoleCandidates(roleIds: readonly number[]): Promise<readonly RoleCandidate[]>;
  findPermissionCandidates(
    permissionIds: readonly number[],
  ): Promise<readonly PermissionCandidate[]>;
  /**
   * Replaces the global roles offered and the permissions of the catalog. The group's own custom
   * roles stay offered. What leaves the catalog leaves the group: assignments and exceptions in
   * the group, and the permission in its custom roles.
   */
  setCatalog(
    groupId: number,
    catalog: { readonly roleIds: readonly number[]; readonly permissionIds: readonly number[] },
    context: ChangeContext,
  ): Promise<void>;

  /** A person that exists and is not deleted. */
  findPerson(userId: number): Promise<GroupPerson | null>;
  listMembers(groupId: number): Promise<readonly GroupMember[]>;
  /** False if they already were a member. */
  addMember(groupId: number, userId: number, context: ChangeContext): Promise<boolean>;
  /** Removes the member and, by cascade, their assignments and exceptions in the group. */
  removeMember(groupId: number, userId: number, context: ChangeContext): Promise<boolean>;

  listAdmins(groupId: number): Promise<readonly GroupAdmin[]>;
  setAdmin(
    groupId: number,
    userId: number,
    validUntil: Date | null,
    context: ChangeContext,
  ): Promise<void>;
  removeAdmin(groupId: number, userId: number, context: ChangeContext): Promise<boolean>;

  listCustomRoles(groupId: number): Promise<readonly CustomRole[]>;
  /** One transaction: the role, its permissions and its place in the group catalog. */
  createCustomRole(groupId: number, role: NewCustomRole, context: ChangeContext): Promise<number>;
  updateCustomRole(
    groupId: number,
    roleId: number,
    changes: CustomRoleChanges,
    context: ChangeContext,
  ): Promise<boolean>;

  /** Null if the person is not a member of the group. */
  getMemberAccess(groupId: number, userId: number): Promise<MemberAccess | null>;
  /** Every catalog permission of the group, as it stands for the member. */
  getMemberPermissionStates(
    groupId: number,
    userId: number,
  ): Promise<readonly MemberPermissionState[]>;
  /** Newest first, paged in SQL (the trail grows without bound). */
  listAudit(
    groupId: number,
    page: { readonly offset: number; readonly limit: number },
  ): Promise<{ readonly items: readonly GroupAuditEntry[]; readonly total: number }>;
  /** Groups the person belongs to. */
  listMembershipsOf(userId: number): Promise<readonly UserGroupMembership[]>;
  replaceMemberRoles(
    groupId: number,
    userId: number,
    roleIds: readonly number[],
    context: ChangeContext,
  ): Promise<void>;
  setMemberException(
    groupId: number,
    userId: number,
    permissionId: number,
    exception: NewGroupException,
    context: ChangeContext,
  ): Promise<void>;
  removeMemberException(
    groupId: number,
    userId: number,
    permissionId: number,
    context: ChangeContext,
  ): Promise<boolean>;
}
