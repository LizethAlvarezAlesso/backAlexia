import type { PermissionEntry, Role, RoleDetail, RoleSummary } from '../../domain/role.ts';

/** Who did it and from where: written to `audit.events` together with the change. */
export interface ChangeContext {
  readonly actorUserId: string;
  readonly requestId: string | null;
  readonly ipAddress: string | null;
}

export interface NewRole {
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly isActive: boolean;
  readonly permissionIds: readonly string[];
}

export interface RoleChanges {
  readonly name: string;
  readonly description: string | null;
  readonly isActive: boolean;
  /** The full new set; `null` leaves the permissions untouched. */
  readonly permissionIds: readonly string[] | null;
}

/**
 * `iam.roles` and `iam.role_permissions`. Each mutation runs in one transaction that also writes
 * its `audit.events` row.
 */
export interface RoleRepository {
  /** Every role with its counts. The table is small, so callers filter and page in memory. */
  readonly listAll: () => Promise<readonly RoleSummary[]>;
  readonly findById: (id: string) => Promise<RoleDetail | null>;
  /** Active permissions whose module and every ancestor are active, in catalog order. */
  readonly listPermissions: () => Promise<readonly PermissionEntry[]>;
  readonly create: (role: NewRole, context: ChangeContext) => Promise<Role>;
  readonly update: (
    id: string,
    changes: RoleChanges,
    context: ChangeContext,
  ) => Promise<Role | null>;
  /** False if it did not exist. */
  readonly remove: (id: string, context: ChangeContext) => Promise<boolean>;
}

/** Effective permission codes of a user, with the same rules as `iam.has_permission`. */
export type PermissionCodesReader = (userId: string) => Promise<readonly string[]>;
