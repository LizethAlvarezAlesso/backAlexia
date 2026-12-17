import { ValidationError, type FieldViolation } from '../../../shared/errors/index.ts';

/**
 * An optional security group (`iam.security_groups`): a named set of members with a catalog of
 * roles and permissions that its delegated administrators may grant inside it. Groups carry no
 * organizational meaning (no departments, companies or branches); a system may have none.
 */
export interface SecurityGroup {
  readonly id: number;
  /** Stable identifier, fixed at creation; prefixes the codes of the group's custom roles. */
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly isActive: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface SecurityGroupSummary extends SecurityGroup {
  readonly memberCount: number;
  /** Delegated administrators whose appointment has not expired. */
  readonly adminCount: number;
}

/**
 * What the caller may do with one group, decided by the backend (the screens only reflect it):
 *  - `canManage`: edit the group, its catalog and its members (global permission);
 *  - `canDelegate`: appoint and remove delegated administrators (global permission);
 *  - `canAdminister`: custom roles and member access (global permission or delegate of the group);
 *  - `canSetDeny`: set, change or lift a DENY (global administrators only).
 */
export interface GroupCapabilities {
  readonly canManage: boolean;
  readonly canDelegate: boolean;
  readonly canAdminister: boolean;
  readonly canSetDeny: boolean;
}

/** A person as the group screens show them: no credentials, no administration data. */
export interface GroupPerson {
  readonly userId: number;
  readonly displayName: string;
  readonly email: string;
  readonly status: string;
}

export interface GroupMember extends GroupPerson {
  readonly username: string | null;
  readonly addedAt: Date;
  /** Roles the member holds in this group now (never their global roles). */
  readonly roleIds: readonly number[];
}

/** A module and its ancestors, root first, so screens can draw the real hierarchy. */
export interface ModuleRef {
  readonly code: string;
  readonly name: string;
}

export interface GroupAdmin extends GroupPerson {
  readonly validFrom: Date;
  readonly validUntil: Date | null;
}

/** A permission the group may grant. Never an `admin.*` permission. */
export interface CatalogPermission {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly moduleCode: string;
  readonly moduleName: string;
  /** Ancestors of the permission's module, root first, ending with the module itself. */
  readonly modulePath: readonly ModuleRef[];
}

/** A role the group may grant: a global (non-protected) role or a custom role of the group. */
export interface CatalogRole {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly isActive: boolean;
  /** Custom role owned by this group (created through the group API). */
  readonly isCustom: boolean;
  readonly permissionIds: readonly number[];
}

export interface GroupCatalog {
  readonly roles: readonly CatalogRole[];
  readonly permissions: readonly CatalogPermission[];
}

/** What any group catalog may hold: global non-protected roles and non-admin permissions. */
export interface CatalogOptions {
  readonly roles: readonly {
    readonly id: number;
    readonly code: string;
    readonly name: string;
    readonly isActive: boolean;
    readonly permissionIds: readonly number[];
  }[];
  readonly permissions: readonly CatalogPermission[];
}

/**
 * How one catalog permission stands for a member. `effective` is `iam.has_permission`; the
 * rest explains it without exposing the member's access outside the group:
 *  - `roleIds`: roles of this group, held now, that include the permission;
 *  - `exception`: the member's current exception in this group;
 *  - `grantedOutsideGroup`: effective although this group does not grant it;
 *  - `blockedOutsideGroup`: this group grants it but it is not effective (a global denial or an
 *    inactive module).
 */
export interface MemberPermissionState {
  readonly permissionId: number;
  readonly effective: boolean;
  readonly roleIds: readonly number[];
  readonly exception: 'ALLOW' | 'DENY' | null;
  readonly grantedOutsideGroup: boolean;
  readonly blockedOutsideGroup: boolean;
}

/** One change recorded for the group (`audit.events`), without its raw values. */
export interface GroupAuditEntry {
  readonly id: number;
  readonly action: string;
  readonly actor: { readonly userId: number; readonly displayName: string } | null;
  /** The person the change was about, when there was one. */
  readonly subject: { readonly userId: number; readonly displayName: string } | null;
  readonly createdAt: Date;
}

/** A group a person belongs to, for the global user screens. */
export interface UserGroupMembership {
  readonly groupId: number;
  readonly code: string;
  readonly name: string;
  readonly isActive: boolean;
  readonly isDelegatedAdministrator: boolean;
  readonly roleCount: number;
  readonly addedAt: Date;
}

/** A custom role owned by one group (`iam.roles.group_id`). */
export interface CustomRole {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly isActive: boolean;
  readonly permissionIds: readonly number[];
  /** Members with an assignment of the role that has not expired. */
  readonly userCount: number;
}

export interface GroupRoleAssignment {
  readonly roleId: number;
  readonly validFrom: Date;
  readonly validUntil: Date | null;
}

export interface GroupException {
  readonly permissionId: number;
  readonly effect: 'ALLOW' | 'DENY';
  readonly reason: string;
  readonly validFrom: Date;
  readonly validUntil: Date | null;
}

/** What a member receives inside one group (never their global access). */
export interface MemberAccess {
  readonly member: GroupMember;
  readonly roles: readonly GroupRoleAssignment[];
  readonly exceptions: readonly GroupException[];
}

export const GROUP_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
export type GroupStatus = (typeof GROUP_STATUSES)[number];

/** Same shape as role codes, so `<group>.<role>` reads naturally: `planta_norte.supervisor`. */
export const CODE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
export const GROUP_CODE_MAX_LENGTH = 30;
export const CUSTOM_ROLE_SLUG_MAX_LENGTH = 40;
export const GROUP_NAME_MAX_LENGTH = 80;
export const GROUP_DESCRIPTION_MAX_LENGTH = 300;
/** Permissions under this prefix administer the platform: a group never grants them. */
export const ADMINISTRATION_PERMISSION_PREFIX = 'admin.';

const invalid = (message: string, violations: readonly FieldViolation[]) =>
  new ValidationError(message, violations);

function normalizeCode(value: string, field: string, maxLength: number, message: string): string {
  const code = value.trim();
  if (code.length < 2 || code.length > maxLength || !CODE_PATTERN.test(code)) {
    throw invalid(message, [
      {
        field,
        message: `Lowercase letters, digits and single underscores, 2 to ${String(maxLength)} characters, starting with a letter.`,
      },
    ]);
  }
  return code;
}

export const normalizeGroupCode = (code: string) =>
  normalizeCode(code, 'code', GROUP_CODE_MAX_LENGTH, 'The security group is not valid.');

/** Code of a custom role: the group code as prefix, so it cannot collide with other groups. */
export function customRoleCode(groupCode: string, slug: string): string {
  return `${groupCode}.${normalizeCode(slug, 'code', CUSTOM_ROLE_SLUG_MAX_LENGTH, 'The role is not valid.')}`;
}

export function normalizeNameAndDescription(
  input: { readonly name: string; readonly description: string | null },
  what: string,
): { name: string; description: string | null } {
  const name = input.name.trim();
  const description = input.description?.trim() ?? '';
  const violations: FieldViolation[] = [];
  if (name.length === 0 || name.length > GROUP_NAME_MAX_LENGTH) {
    violations.push({
      field: 'name',
      message: `Must have 1 to ${String(GROUP_NAME_MAX_LENGTH)} characters.`,
    });
  }
  if (description.length > GROUP_DESCRIPTION_MAX_LENGTH) {
    violations.push({
      field: 'description',
      message: `Must have at most ${String(GROUP_DESCRIPTION_MAX_LENGTH)} characters.`,
    });
  }
  if (violations.length > 0) throw invalid(`The ${what} is not valid.`, violations);
  return { name, description: description.length > 0 ? description : null };
}

export const isAdministrationPermission = (code: string) =>
  code.startsWith(ADMINISTRATION_PERMISSION_PREFIX);
