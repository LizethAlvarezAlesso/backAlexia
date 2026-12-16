// Public interface of the roles module (iam.roles and the permissions each role grants).
// Other code imports from here, never from its folders.
export type { PermissionEntry, Role, RoleDetail, RoleStatus, RoleSummary } from './domain/role.ts';
export type {
  ChangeContext,
  PermissionCodesReader,
  RoleRepository,
} from './application/ports/role-ports.ts';

// Use cases (wired in src/bootstrap/container.ts).
export {
  createCreateRole,
  createDeleteRole,
  createGetRole,
  createListGrantablePermissions,
  createListRoles,
  createUpdateRole,
  type CreateRole,
  type DeleteRole,
  type GetRole,
  type ListGrantablePermissions,
  type ListRoles,
  type UpdateRole,
} from './application/role.use-cases.ts';

// Adapters.
export { createPostgresRoleRepository } from './infrastructure/persistence/role.repository.ts';

// HTTP.
export {
  roleRoutes,
  ROLES_MANAGE_PERMISSION,
  ROLES_READ_PERMISSION,
  type RoleRoutesOptions,
} from './presentation/role.routes.ts';
