// Public interface of the permissions module: the permission catalog (module + action), the role
// matrix, and the access of each person (their roles and exceptions). Import only from here.
export type {
  AccessSubject,
  ExceptionEffect,
  Permission,
  PermissionException,
  PermissionSummary,
  RoleAssignment,
} from './domain/permission.ts';
export {
  EXCEPTION_EFFECTS,
  EXCEPTION_REASON_MAX_LENGTH,
  EXCEPTION_REASON_MIN_LENGTH,
} from './domain/permission.ts';
// Platform events (ADR-016): public contract for consumers.
export {
  USER_ROLES_CHANGED,
  USER_ROLES_CHANGED_VERSION,
  type UserRolesChangedPayload,
} from './domain/permission-events.ts';
export type {
  ChangeContext,
  PermissionCatalogRepository,
  PermissionCodesReader,
  UserAccessRepository,
} from './application/ports/permission-ports.ts';

// Use cases (wired in src/bootstrap/container.ts).
export {
  createCreatePermission,
  createDeletePermission,
  createGetRoleMatrix,
  createListPermissions,
  createUpdatePermission,
  type CreatePermission,
  type DeletePermission,
  type GetRoleMatrix,
  type ListPermissions,
  type UpdatePermission,
} from './application/permission-catalog.use-cases.ts';
export {
  createGetUserAccess,
  createRemoveUserException,
  createSetUserException,
  createSetUserRoles,
  type GetUserAccess,
  type RemoveUserException,
  type SetUserException,
  type SetUserRoles,
} from './application/user-access.use-cases.ts';

// Adapters.
export {
  createPostgresPermissionCatalogRepository,
  createPostgresUserAccessRepository,
} from './infrastructure/persistence/permission.repository.ts';

// HTTP.
export {
  permissionRoutes,
  PERMISSIONS_ASSIGN_PERMISSION,
  PERMISSIONS_MANAGE_PERMISSION,
  PERMISSIONS_READ_PERMISSION,
  ROLES_ASSIGN_PERMISSION,
  type PermissionRoutesOptions,
} from './presentation/permission.routes.ts';
