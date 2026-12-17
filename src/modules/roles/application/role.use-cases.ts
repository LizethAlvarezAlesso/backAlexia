import {
  AuthorizationError,
  ConflictError,
  DomainError,
  ResourceNotFoundError,
  ValidationError,
} from '../../../shared/errors/index.ts';
import {
  normalizeRoleCode,
  normalizeRoleText,
  type PermissionEntry,
  type Role,
  type RoleDetail,
  type RoleStatus,
  type RoleSummary,
} from '../domain/role.ts';
import type { ChangeContext, PermissionCodesReader, RoleRepository } from './ports/role-ports.ts';

export const ROLE_LIST_MAX_PAGE_SIZE = 100;

const roleNotFound = () => new ResourceNotFoundError('ROLE_NOT_FOUND', 'The role does not exist.');

const systemRole = () =>
  new DomainError(
    'ROLE_IS_SYSTEM',
    'Platform roles keep their permissions and state; only name and description change.',
  );

// ---------------------------------------------------------------------------------------------
// Reading

export interface RoleListQuery {
  readonly page: number;
  readonly pageSize: number;
  readonly search: string | null;
  readonly status: RoleStatus | null;
}

export type ListRoles = (
  query: RoleListQuery,
) => Promise<{ readonly items: readonly RoleSummary[]; readonly total: number }>;
export type GetRole = (id: number) => Promise<RoleDetail>;

export interface GrantablePermission extends PermissionEntry {
  /** Whether the person asking holds it, and may therefore put it in a role. */
  readonly grantable: boolean;
}
export type ListGrantablePermissions = (
  actorUserId: number,
) => Promise<readonly GrantablePermission[]>;

export function createListRoles(deps: { readonly roles: RoleRepository }): ListRoles {
  return async (query) => {
    const search = query.search?.trim().toLocaleLowerCase('es') ?? '';
    const pageSize = Math.min(Math.max(1, query.pageSize), ROLE_LIST_MAX_PAGE_SIZE);
    const page = Math.max(0, query.page);
    const matches = [...(await deps.roles.listAll())]
      .filter((role) => query.status === null || role.isActive === (query.status === 'ACTIVE'))
      .filter(
        (role) =>
          search === '' ||
          [role.name, role.code, role.description ?? ''].some((value) =>
            value.toLocaleLowerCase('es').includes(search),
          ),
      )
      // Platform roles first, then by name.
      .sort(
        (a, b) => Number(b.isSystem) - Number(a.isSystem) || a.name.localeCompare(b.name, 'es'),
      );
    return { total: matches.length, items: matches.slice(page * pageSize, (page + 1) * pageSize) };
  };
}

export function createGetRole(deps: { readonly roles: RoleRepository }): GetRole {
  return async (id) => {
    const role = await deps.roles.findById(id);
    if (role === null) throw roleNotFound();
    return role;
  };
}

export function createListGrantablePermissions(deps: {
  readonly roles: RoleRepository;
  readonly permissionCodes: PermissionCodesReader;
}): ListGrantablePermissions {
  return async (actorUserId) => {
    const [catalog, held] = await Promise.all([
      deps.roles.listPermissions(),
      deps.permissionCodes(actorUserId),
    ]);
    const holds = new Set(held);
    return catalog.map((permission) => ({ ...permission, grantable: holds.has(permission.code) }));
  };
}

// ---------------------------------------------------------------------------------------------
// Writing

export interface CreateRoleInput {
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly isActive: boolean;
  readonly permissionIds: readonly number[];
}

export interface UpdateRoleInput {
  readonly name?: string;
  readonly description?: string | null;
  readonly isActive?: boolean;
  /** The full new set of permissions of the role. */
  readonly permissionIds?: readonly number[];
}

export type CreateRole = (input: CreateRoleInput, context: ChangeContext) => Promise<Role>;
export type UpdateRole = (
  id: number,
  input: UpdateRoleInput,
  context: ChangeContext,
) => Promise<Role>;
export type DeleteRole = (id: number, context: ChangeContext) => Promise<void>;

interface PermissionDeps {
  readonly roles: RoleRepository;
  readonly permissionCodes: PermissionCodesReader;
}

/**
 * Checks the requested set and returns the one to store.
 *  - Every id must be an assignable permission (or one the role already has).
 *  - Nobody can grant a permission they do not hold (no privilege escalation): this applies to
 *    the permissions being added, not to the ones the role already had.
 *  - Permissions the role has but that are not assignable now (their module is inactive) are
 *    kept: the screen cannot show them, so it must not delete them by omission.
 */
async function resolvePermissions(
  deps: PermissionDeps,
  actorUserId: number,
  requested: readonly number[],
  current: readonly number[],
): Promise<number[]> {
  const [catalog, held] = await Promise.all([
    deps.roles.listPermissions(),
    deps.permissionCodes(actorUserId),
  ]);
  const byId = new Map(catalog.map((permission) => [permission.id, permission]));
  const currentIds = new Set(current);
  const requestedIds = new Set(requested);

  const unknown = [...requestedIds].filter((id) => !byId.has(id) && !currentIds.has(id));
  if (unknown.length > 0) {
    throw new ValidationError('The role is not valid.', [
      { field: 'permissionIds', message: 'Some permissions do not exist or cannot be assigned.' },
    ]);
  }

  const holds = new Set(held);
  const added = [...requestedIds].filter((id) => !currentIds.has(id));
  if (added.some((id) => !holds.has(byId.get(id)?.code ?? ''))) {
    throw new AuthorizationError(
      'PERMISSION_NOT_GRANTABLE',
      'You can only grant permissions you hold yourself.',
    );
  }

  const hidden = current.filter((id) => !byId.has(id));
  return [...new Set([...[...requestedIds].filter((id) => byId.has(id)), ...hidden])];
}

const sameSet = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && new Set([...a, ...b]).size === a.length;

export function createCreateRole(deps: PermissionDeps): CreateRole {
  return async (input, context) => {
    const code = normalizeRoleCode(input.code);
    const text = normalizeRoleText(input);
    const existing = await deps.roles.listAll();
    if (existing.some((role) => role.code === code)) {
      throw new ConflictError('ROLE_ALREADY_EXISTS', 'Another role already uses that code.');
    }
    const permissionIds = await resolvePermissions(
      deps,
      context.actorUserId,
      input.permissionIds,
      [],
    );
    return deps.roles.create({ code, ...text, isActive: input.isActive, permissionIds }, context);
  };
}

export function createUpdateRole(deps: PermissionDeps): UpdateRole {
  return async (id, input, context) => {
    const current = await deps.roles.findById(id);
    if (current === null) throw roleNotFound();

    const text = normalizeRoleText({
      name: input.name ?? current.name,
      description: input.description === undefined ? current.description : input.description,
    });
    const isActive = input.isActive ?? current.isActive;
    const changesPermissions =
      input.permissionIds !== undefined && !sameSet(input.permissionIds, current.permissionIds);

    if (current.isSystem && (isActive !== current.isActive || changesPermissions)) {
      throw systemRole();
    }

    const permissionIds = changesPermissions
      ? await resolvePermissions(
          deps,
          context.actorUserId,
          input.permissionIds ?? [],
          current.permissionIds,
        )
      : null;

    const updated = await deps.roles.update(id, { ...text, isActive, permissionIds }, context);
    if (updated === null) throw roleNotFound();
    return updated;
  };
}

export function createDeleteRole(deps: { readonly roles: RoleRepository }): DeleteRole {
  return async (id, context) => {
    const current = await deps.roles.findById(id);
    if (current === null) throw roleNotFound();
    if (current.isSystem)
      throw new DomainError('ROLE_IS_SYSTEM', 'Platform roles cannot be deleted.');
    if (current.userCount > 0) {
      throw new ConflictError(
        'ROLE_IN_USE',
        'People still have this role. Remove it from them or deactivate it instead.',
      );
    }
    if (!(await deps.roles.remove(id, context))) throw roleNotFound();
  };
}
