import type {
  AccessSubject,
  ExceptionEffect,
  Permission,
  PermissionException,
  PermissionSummary,
  RoleAssignment,
} from '../../domain/permission.ts';

/** Who did it and from where: written to `audit.events` together with the change. */
export interface ChangeContext {
  readonly actorUserId: number;
  readonly requestId: string | null;
  readonly ipAddress: string | null;
}

/** A module a permission can belong to. */
export interface PermissionModule {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly type: 'GROUP' | 'PAGE';
}

export interface NewPermission {
  readonly moduleId: number;
  readonly code: string;
  readonly action: string;
  readonly name: string;
  readonly description: string | null;
}

export interface PermissionChanges {
  readonly name: string;
  readonly description: string | null;
  readonly isActive: boolean;
}

export interface PermissionCatalogRepository {
  listAll(): Promise<readonly PermissionSummary[]>;
  findModule(id: number): Promise<PermissionModule | null>;
  /** Also grants the new permission to the administrator role, in the same transaction. */
  create(permission: NewPermission, context: ChangeContext): Promise<Permission>;
  update(
    id: number,
    changes: PermissionChanges,
    context: ChangeContext,
  ): Promise<Permission | null>;
  /** Removes it from every role and exception too. */
  remove(id: number, context: ChangeContext): Promise<boolean>;
}

/** Which roles include which permissions. */
export interface RoleMatrix {
  readonly roles: readonly {
    readonly id: number;
    readonly code: string;
    readonly name: string;
    readonly isSystem: boolean;
    readonly isActive: boolean;
  }[];
  readonly grants: readonly { readonly roleId: number; readonly permissionId: number }[];
}

export interface RoleOption {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly isActive: boolean;
  readonly isSystem: boolean;
  readonly permissionIds: readonly number[];
}

export interface NewException {
  readonly effect: ExceptionEffect;
  readonly reason: string;
  readonly validFrom: Date;
  readonly validUntil: Date | null;
}

/**
 * Global access of a person: assignments with group_id NULL and global roles only. Assignments
 * that belong to a security group are neither listed nor changed through this port.
 */
export interface UserAccessRepository {
  findSubject(userId: number): Promise<AccessSubject | null>;
  listAssignments(userId: number): Promise<readonly RoleAssignment[]>;
  listExceptions(userId: number): Promise<readonly PermissionException[]>;
  listRoles(): Promise<readonly RoleOption[]>;
  /** Permanent global administrators (iam.is_permanent_global_administrator) other than them. */
  countOtherGlobalAdministrators(exceptUserId: number): Promise<number>;
  roleMatrix(): Promise<RoleMatrix>;
  /** Replaces the current roles of the person; past and future dates are kept as they are. */
  replaceRoles(userId: number, roleIds: readonly number[], context: ChangeContext): Promise<void>;
  setException(
    userId: number,
    permissionId: number,
    exception: NewException,
    context: ChangeContext,
  ): Promise<void>;
  removeException(userId: number, permissionId: number, context: ChangeContext): Promise<boolean>;
}

/** Effective permission codes of a user, with the same rules as `iam.has_permission`. */
export type PermissionCodesReader = (userId: number) => Promise<readonly string[]>;
