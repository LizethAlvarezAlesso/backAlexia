import { ConflictError, DomainError, ResourceNotFoundError } from '../../../shared/errors/index.ts';
import {
  normalizeAction,
  normalizePermissionText,
  permissionCode,
  type Permission,
  type PermissionSummary,
} from '../domain/permission.ts';
import type {
  ChangeContext,
  PermissionCatalogRepository,
  RoleMatrix,
  UserAccessRepository,
} from './ports/permission-ports.ts';

export const PERMISSION_LIST_MAX_PAGE_SIZE = 500;

const permissionNotFound = () =>
  new ResourceNotFoundError('PERMISSION_NOT_FOUND', 'The permission does not exist.');

export interface PermissionListQuery {
  readonly page: number;
  readonly pageSize: number;
  readonly search: string | null;
  readonly moduleId: number | null;
  readonly status: 'ACTIVE' | 'INACTIVE' | null;
}

export type ListPermissions = (
  query: PermissionListQuery,
) => Promise<{ readonly items: readonly PermissionSummary[]; readonly total: number }>;
export type GetRoleMatrix = () => Promise<RoleMatrix>;

export interface CreatePermissionInput {
  readonly moduleId: number;
  readonly action: string;
  readonly name: string;
  readonly description: string | null;
}
export interface UpdatePermissionInput {
  readonly name?: string;
  readonly description?: string | null;
  readonly isActive?: boolean;
}
export type CreatePermission = (
  input: CreatePermissionInput,
  context: ChangeContext,
) => Promise<Permission>;
export type UpdatePermission = (
  id: number,
  input: UpdatePermissionInput,
  context: ChangeContext,
) => Promise<Permission>;
export type DeletePermission = (id: number, context: ChangeContext) => Promise<void>;

/** Catalog order: by module code, `access` first, then by code. */
export function createListPermissions(deps: {
  readonly permissions: PermissionCatalogRepository;
}): ListPermissions {
  return async (query) => {
    const search = query.search?.trim().toLocaleLowerCase('es') ?? '';
    const pageSize = Math.min(Math.max(1, query.pageSize), PERMISSION_LIST_MAX_PAGE_SIZE);
    const page = Math.max(0, query.page);
    const matches = [...(await deps.permissions.listAll())]
      .filter((p) => query.moduleId === null || p.moduleId === query.moduleId)
      .filter((p) => query.status === null || p.isActive === (query.status === 'ACTIVE'))
      .filter(
        (p) =>
          search === '' ||
          [p.code, p.name, p.moduleName, p.description ?? ''].some((value) =>
            value.toLocaleLowerCase('es').includes(search),
          ),
      )
      .sort(
        (a, b) =>
          a.moduleCode.localeCompare(b.moduleCode) ||
          Number(b.action === 'access') - Number(a.action === 'access') ||
          a.code.localeCompare(b.code),
      );
    return { total: matches.length, items: matches.slice(page * pageSize, (page + 1) * pageSize) };
  };
}

export function createGetRoleMatrix(deps: {
  readonly access: UserAccessRepository;
}): GetRoleMatrix {
  return () => deps.access.roleMatrix();
}

/**
 * A new action on a module screen. The administrator role receives it at once, like it receives
 * the `access` permission of every new module: administrators keep holding everything.
 */
export function createCreatePermission(deps: {
  readonly permissions: PermissionCatalogRepository;
}): CreatePermission {
  return async (input, context) => {
    const action = normalizeAction(input.action);
    const text = normalizePermissionText(input);
    const module = await deps.permissions.findModule(input.moduleId);
    if (module === null) {
      throw new ResourceNotFoundError('MODULE_NOT_FOUND', 'The module does not exist.');
    }
    if (module.type !== 'PAGE') {
      throw new DomainError(
        'PERMISSION_MODULE_NOT_PAGE',
        'Permissions belong to modules with a screen, not to groups.',
      );
    }
    const code = permissionCode(module.code, action);
    const existing = await deps.permissions.listAll();
    if (existing.some((permission) => permission.code === code)) {
      throw new ConflictError('PERMISSION_ALREADY_EXISTS', 'The module already has that action.');
    }
    return deps.permissions.create({ moduleId: module.id, code, action, ...text }, context);
  };
}

export function createUpdatePermission(deps: {
  readonly permissions: PermissionCatalogRepository;
}): UpdatePermission {
  return async (id, input, context) => {
    const current = (await deps.permissions.listAll()).find((p) => p.id === id);
    if (current === undefined) throw permissionNotFound();
    const text = normalizePermissionText({
      name: input.name ?? current.name,
      description: input.description === undefined ? current.description : input.description,
    });
    const isActive = input.isActive ?? current.isActive;
    if (current.isSystem && isActive !== current.isActive) {
      throw new DomainError(
        'PERMISSION_IS_SYSTEM',
        'Platform permissions stay active; only name and description change.',
      );
    }
    const updated = await deps.permissions.update(id, { ...text, isActive }, context);
    if (updated === null) throw permissionNotFound();
    return updated;
  };
}

export function createDeletePermission(deps: {
  readonly permissions: PermissionCatalogRepository;
}): DeletePermission {
  return async (id, context) => {
    const current = (await deps.permissions.listAll()).find((p) => p.id === id);
    if (current === undefined) throw permissionNotFound();
    if (current.isSystem || current.action === 'access') {
      throw new DomainError(
        'PERMISSION_IS_SYSTEM',
        'Platform permissions and module access are not deleted by hand.',
      );
    }
    if (!(await deps.permissions.remove(id, context))) throw permissionNotFound();
  };
}
