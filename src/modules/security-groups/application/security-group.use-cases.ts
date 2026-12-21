import {
  AuthorizationError,
  ConflictError,
  DomainError,
  ResourceNotFoundError,
  ValidationError,
  type FieldViolation,
} from '../../../shared/errors/index.ts';
import {
  EXCEPTION_REASON_MAX_LENGTH,
  EXCEPTION_REASON_MIN_LENGTH,
} from '../../permissions/index.ts';
import {
  type CatalogOptions,
  type GroupAuditEntry,
  type GroupCapabilities,
  type MemberPermissionState,
  type UserGroupMembership,
  customRoleCode,
  isAdministrationPermission,
  normalizeGroupCode,
  normalizeNameAndDescription,
  type CustomRole,
  type GroupAdmin,
  type GroupCatalog,
  type GroupMember,
  type GroupStatus,
  type MemberAccess,
  type SecurityGroupSummary,
} from '../domain/security-group.ts';
import {
  SECURITY_GROUPS_DELEGATE_PERMISSION,
  SECURITY_GROUPS_MANAGE_PERMISSION,
  SECURITY_GROUPS_READ_PERMISSION,
} from './group-authorization.ts';
import type {
  ChangeContext,
  GroupAuthorization,
  NewMemberAccount,
  ProvisionMemberAccount,
  SecurityGroupRepository,
} from './ports/security-group-ports.ts';

export const GROUP_LIST_MAX_PAGE_SIZE = 100;

interface Deps {
  readonly groups: SecurityGroupRepository;
  readonly authorization: GroupAuthorization;
  readonly now?: () => Date;
}

const groupNotFound = () =>
  new ResourceNotFoundError('SECURITY_GROUP_NOT_FOUND', 'The security group does not exist.');
const userNotFound = () => new ResourceNotFoundError('USER_NOT_FOUND', 'The user does not exist.');
const memberNotFound = () =>
  new ResourceNotFoundError('MEMBER_NOT_FOUND', 'The person is not a member of the group.');
const roleNotFound = () =>
  new ResourceNotFoundError('ROLE_NOT_FOUND', 'The group has no such custom role.');
const globalAdministratorOnly = (detail: string) =>
  new AuthorizationError('GLOBAL_ADMINISTRATOR_REQUIRED', detail);
const invalid = (message: string, violations: FieldViolation[]) =>
  new ValidationError(message, violations);

async function requireGroup(deps: Deps, groupId: number): Promise<SecurityGroupSummary> {
  const group = await deps.groups.findById(groupId);
  if (group === null) throw groupNotFound();
  return group;
}

interface Page {
  readonly page: number;
  readonly pageSize: number;
}
interface Paged<T> {
  readonly items: readonly T[];
  readonly total: number;
}
function paginate<T>(items: readonly T[], query: Page): Paged<T> {
  const pageSize = Math.min(Math.max(1, query.pageSize), GROUP_LIST_MAX_PAGE_SIZE);
  const page = Math.max(0, query.page);
  return { total: items.length, items: items.slice(page * pageSize, (page + 1) * pageSize) };
}
const matches = (search: string | null, values: readonly (string | null)[]) => {
  const term = search?.trim().toLocaleLowerCase('es') ?? '';
  return (
    term === '' || values.some((value) => (value ?? '').toLocaleLowerCase('es').includes(term))
  );
};
const unique = (ids: readonly number[]) => [...new Set(ids)];

// ---------------------------------------------------------------------------------------------
// Groups

export const GROUP_SORT_FIELDS = [
  'name',
  'code',
  'memberCount',
  'adminCount',
  'createdAt',
  'status',
] as const;
export type GroupSortField = (typeof GROUP_SORT_FIELDS)[number];
export const SORT_ORDERS = ['asc', 'desc'] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];

export interface GroupListQuery extends Page {
  readonly search: string | null;
  readonly status: GroupStatus | null;
  readonly sort?: GroupSortField;
  readonly order?: SortOrder;
}
export interface VisibleGroup extends SecurityGroupSummary {
  /** The caller is a current delegated administrator of the group. */
  readonly administeredByMe: boolean;
  readonly capabilities: GroupCapabilities;
}
export type GroupDetail = VisibleGroup;
export type ListGroups = (
  actorUserId: number,
  query: GroupListQuery,
) => Promise<Paged<VisibleGroup>>;
export type GetGroup = (actorUserId: number, groupId: number) => Promise<GroupDetail>;

/** The caller's global authority, asked once per request; delegation is per group. */
async function globalAuthority(deps: Deps, actorUserId: number) {
  const [manages, delegates, readsAll, isGlobal] = await Promise.all([
    deps.authorization.hasPermission(actorUserId, SECURITY_GROUPS_MANAGE_PERMISSION),
    deps.authorization.hasPermission(actorUserId, SECURITY_GROUPS_DELEGATE_PERMISSION),
    deps.authorization.hasPermission(actorUserId, SECURITY_GROUPS_READ_PERMISSION),
    deps.authorization.isGlobalAdministrator(actorUserId),
  ]);
  return {
    readsAll,
    capabilities: (administeredByMe: boolean): GroupCapabilities => ({
      canManage: manages,
      canDelegate: delegates,
      canAdminister: manages || administeredByMe,
      canSetDeny: isGlobal,
    }),
  };
}

const SORT_VALUE: Record<GroupSortField, (group: SecurityGroupSummary) => string | number> = {
  name: (group) => group.name,
  code: (group) => group.code,
  memberCount: (group) => group.memberCount,
  adminCount: (group) => group.adminCount,
  createdAt: (group) => group.createdAt.getTime(),
  status: (group) => (group.isActive ? 0 : 1),
};
function compareGroups(field: GroupSortField, order: SortOrder) {
  const value = SORT_VALUE[field];
  const direction = order === 'asc' ? 1 : -1;
  return (a: SecurityGroupSummary, b: SecurityGroupSummary) => {
    const left = value(a);
    const right = value(b);
    const result =
      typeof left === 'string' && typeof right === 'string'
        ? left.localeCompare(right, 'es')
        : Number(left) - Number(right);
    return result * direction || a.name.localeCompare(b.name, 'es') || a.id - b.id;
  };
}

/**
 * Holders of the read permission see every group; a delegated administrator sees only the
 * active groups they administer now. Filtering, sorting and paging happen here, never in the
 * browser.
 */
export function createListGroups(deps: Deps): ListGroups {
  return async (actorUserId, query) => {
    const [all, managed, authority] = await Promise.all([
      deps.groups.listAll(),
      deps.groups.listManagedGroupIds(actorUserId),
      globalAuthority(deps, actorUserId),
    ]);
    const mine = new Set(managed);
    const visible = all
      .filter((group) => authority.readsAll || mine.has(group.id))
      .filter((group) => query.status === null || group.isActive === (query.status === 'ACTIVE'))
      .filter((group) => matches(query.search, [group.code, group.name, group.description]))
      .sort(compareGroups(query.sort ?? 'name', query.order ?? 'asc'))
      .map((group) => ({
        ...group,
        administeredByMe: mine.has(group.id),
        capabilities: authority.capabilities(mine.has(group.id)),
      }));
    return paginate(visible, query);
  };
}

export function createGetGroup(deps: Deps): GetGroup {
  return async (actorUserId, groupId) => {
    const [group, managed, authority] = await Promise.all([
      requireGroup(deps, groupId),
      deps.authorization.canManageGroup(actorUserId, groupId),
      globalAuthority(deps, actorUserId),
    ]);
    return { ...group, administeredByMe: managed, capabilities: authority.capabilities(managed) };
  };
}

export interface CreateGroupInput {
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
}
export interface UpdateGroupInput {
  readonly name?: string;
  readonly description?: string | null;
  readonly isActive?: boolean;
}
export type CreateGroup = (input: CreateGroupInput, context: ChangeContext) => Promise<number>;
export type UpdateGroup = (
  groupId: number,
  input: UpdateGroupInput,
  context: ChangeContext,
) => Promise<void>;

export function createCreateGroup(deps: Deps): CreateGroup {
  return async (input, context) => {
    const code = normalizeGroupCode(input.code);
    const text = normalizeNameAndDescription(input, 'security group');
    return (await deps.groups.create({ code, ...text }, context)).id;
  };
}

/** The code never changes (it prefixes the codes of the group's custom roles). */
export function createUpdateGroup(deps: Deps): UpdateGroup {
  return async (groupId, input, context) => {
    const current = await requireGroup(deps, groupId);
    const text = normalizeNameAndDescription(
      {
        name: input.name ?? current.name,
        description: input.description === undefined ? current.description : input.description,
      },
      'security group',
    );
    await deps.groups.update(
      groupId,
      { ...text, isActive: input.isActive ?? current.isActive },
      context,
    );
  };
}

// ---------------------------------------------------------------------------------------------
// Catalog: what the group may grant

export type GetCatalog = (groupId: number) => Promise<GroupCatalog>;
export type SetCatalog = (
  groupId: number,
  catalog: { readonly roleIds: readonly number[]; readonly permissionIds: readonly number[] },
  context: ChangeContext,
) => Promise<void>;

export type GetCatalogOptions = () => Promise<CatalogOptions>;
export function createGetCatalogOptions(deps: Deps): GetCatalogOptions {
  return () => deps.groups.getCatalogOptions();
}

export function createGetCatalog(deps: Deps): GetCatalog {
  return async (groupId) => {
    await requireGroup(deps, groupId);
    return deps.groups.getCatalog(groupId);
  };
}

/**
 * Global roles offered and permissions of the catalog. A group never offers protected roles,
 * custom roles of another group, or `admin.*` permissions. Its own custom roles are always
 * offered and are ignored here.
 */
export function createSetCatalog(deps: Deps): SetCatalog {
  return async (groupId, catalog, context) => {
    await requireGroup(deps, groupId);
    const roleIds = unique(catalog.roleIds);
    const permissionIds = unique(catalog.permissionIds);
    const [roles, permissions] = await Promise.all([
      deps.groups.findRoleCandidates(roleIds),
      deps.groups.findPermissionCandidates(permissionIds),
    ]);
    const violations: FieldViolation[] = [];
    if (roles.length !== roleIds.length) {
      violations.push({ field: 'roleIds', message: 'Some roles do not exist.' });
    } else if (roles.some((role) => role.isSystem)) {
      violations.push({
        field: 'roleIds',
        message: 'Protected roles are never granted by a group.',
      });
    } else if (roles.some((role) => role.groupId !== null && role.groupId !== groupId)) {
      violations.push({ field: 'roleIds', message: 'Custom roles belong to their own group.' });
    }
    if (permissions.length !== permissionIds.length) {
      violations.push({ field: 'permissionIds', message: 'Some permissions do not exist.' });
    } else if (permissions.some((permission) => isAdministrationPermission(permission.code))) {
      violations.push({
        field: 'permissionIds',
        message: 'Administration permissions are never granted by a group.',
      });
    } else if (permissions.some((permission) => !permission.isActive)) {
      violations.push({ field: 'permissionIds', message: 'Some permissions are inactive.' });
    }
    if (violations.length > 0) throw invalid('The catalog is not valid.', violations);
    await deps.groups.setCatalog(
      groupId,
      {
        roleIds: roles.filter((role) => role.groupId === null).map((role) => role.id),
        permissionIds,
      },
      context,
    );
  };
}

// ---------------------------------------------------------------------------------------------
// Members (global administration only) and delegated administrators

export interface PersonQuery extends Page {
  readonly search: string | null;
}
export type ListMembers = (groupId: number, query: PersonQuery) => Promise<Paged<GroupMember>>;
export type ListAdmins = (groupId: number, query: PersonQuery) => Promise<Paged<GroupAdmin>>;
export type ChangeMember = (
  groupId: number,
  userId: number,
  context: ChangeContext,
) => Promise<void>;
export type SetAdmin = (
  groupId: number,
  userId: number,
  validUntil: Date | null,
  context: ChangeContext,
) => Promise<void>;

export function createListMembers(deps: Deps): ListMembers {
  return async (groupId, query) => {
    await requireGroup(deps, groupId);
    const members = (await deps.groups.listMembers(groupId)).filter((member) =>
      matches(query.search, [member.displayName, member.email, member.username]),
    );
    return paginate(members, query);
  };
}

export type CreateMemberAccount = (
  groupId: number,
  account: NewMemberAccount,
  context: ChangeContext,
) => Promise<{ userId: number }>;

/**
 * A new account born as a member of the group (global administration or a delegated
 * administrator of the group; the route authorizes `administer`). Delegates never browse the
 * user directory: if the email or username is taken they get a generic answer, so they cannot
 * learn which accounts exist in other areas.
 */
export function createCreateMemberAccount(
  deps: Deps & { readonly provisionAccount: ProvisionMemberAccount },
): CreateMemberAccount {
  return async (groupId, account, context) => {
    await requireGroup(deps, groupId);
    try {
      return { userId: await deps.provisionAccount(account, groupId, context) };
    } catch (error) {
      if (
        error instanceof ConflictError &&
        error.code === 'USER_ALREADY_EXISTS' &&
        !(await deps.authorization.hasPermission(
          context.actorUserId,
          SECURITY_GROUPS_MANAGE_PERMISSION,
        ))
      ) {
        throw new ConflictError(
          'MEMBER_ACCOUNT_NOT_CREATED',
          'The account could not be created. Ask IT for help.',
        );
      }
      throw error;
    }
  };
}

export function createAddMember(deps: Deps): ChangeMember {
  return async (groupId, userId, context) => {
    await requireGroup(deps, groupId);
    if ((await deps.groups.findPerson(userId)) === null) throw userNotFound();
    await deps.groups.addMember(groupId, userId, context);
  };
}

/**
 * Their roles and exceptions in the group go with them (recorded in the audit event). Global
 * administration removes anyone; a delegated administrator (the route authorizes `administer`)
 * removes ordinary members only: not themselves, not another delegated administrator of the
 * group, not a global administrator.
 */
export function createRemoveMember(deps: Deps): ChangeMember {
  return async (groupId, userId, context) => {
    await requireGroup(deps, groupId);
    const actor = context.actorUserId;
    if (!(await deps.authorization.hasPermission(actor, SECURITY_GROUPS_MANAGE_PERMISSION))) {
      if (userId === actor) {
        throw new AuthorizationError(
          'DELEGATE_CANNOT_REMOVE_SELF',
          'A delegated administrator cannot remove themselves from the group.',
        );
      }
      if ((await deps.groups.listAdmins(groupId)).some((admin) => admin.userId === userId)) {
        throw new AuthorizationError(
          'DELEGATE_CANNOT_REMOVE_ADMINISTRATOR',
          'Only global administration removes a delegated administrator from the group.',
        );
      }
      if (await deps.authorization.isGlobalAdministrator(userId)) {
        throw globalAdministratorOnly('Only global administration removes a global administrator.');
      }
    }
    if (!(await deps.groups.removeMember(groupId, userId, context))) throw memberNotFound();
  };
}

export function createListAdmins(deps: Deps): ListAdmins {
  return async (groupId, query) => {
    await requireGroup(deps, groupId);
    const admins = (await deps.groups.listAdmins(groupId)).filter((admin) =>
      matches(query.search, [admin.displayName, admin.email]),
    );
    return paginate(admins, query);
  };
}

/**
 * Appointing someone gives no global permission: only authority inside this group. A delegated
 * administrator must be a member (removing the member removes the appointment too).
 */
export function createSetAdmin(deps: Deps): SetAdmin {
  return async (groupId, userId, validUntil, context) => {
    await requireGroup(deps, groupId);
    if ((await deps.groups.findPerson(userId)) === null) throw userNotFound();
    if ((await deps.groups.getMemberAccess(groupId, userId)) === null) {
      throw new DomainError(
        'GROUP_ADMIN_NOT_MEMBER',
        'Add the person to the group before appointing them.',
      );
    }
    const now = (deps.now ?? (() => new Date()))();
    if (validUntil !== null && validUntil <= now) {
      throw invalid('The appointment is not valid.', [
        { field: 'validUntil', message: 'Use a future date.' },
      ]);
    }
    await deps.groups.setAdmin(groupId, userId, validUntil, context);
  };
}

export function createRemoveAdmin(deps: Deps): ChangeMember {
  return async (groupId, userId, context) => {
    await requireGroup(deps, groupId);
    if (!(await deps.groups.removeAdmin(groupId, userId, context))) {
      throw new ResourceNotFoundError(
        'GROUP_ADMIN_NOT_FOUND',
        'The person does not administer the group.',
      );
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Custom roles of a group

export interface CreateCustomRoleInput {
  /** The part after the group code: `supervisor` becomes `<group code>.supervisor`. */
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly permissionIds: readonly number[];
}
export interface UpdateCustomRoleInput {
  readonly name?: string;
  readonly description?: string | null;
  readonly isActive?: boolean;
  readonly permissionIds?: readonly number[];
}
export type ListCustomRoles = (groupId: number) => Promise<readonly CustomRole[]>;
export type CreateCustomRole = (
  groupId: number,
  input: CreateCustomRoleInput,
  context: ChangeContext,
) => Promise<CustomRole>;
export type UpdateCustomRole = (
  groupId: number,
  roleId: number,
  input: UpdateCustomRoleInput,
  context: ChangeContext,
) => Promise<CustomRole>;

/** Only permissions of the group catalog (never `admin.*`, which a catalog cannot hold). */
async function checkCatalogPermissions(deps: Deps, groupId: number, ids: readonly number[]) {
  const catalog = new Set((await deps.groups.getCatalog(groupId)).permissions.map((p) => p.id));
  const permissionIds = unique(ids);
  if (permissionIds.some((id) => !catalog.has(id))) {
    throw invalid('The role is not valid.', [
      { field: 'permissionIds', message: 'Only permissions of the group catalog.' },
    ]);
  }
  return permissionIds;
}

async function findCustomRole(deps: Deps, groupId: number, roleId: number) {
  return (await deps.groups.listCustomRoles(groupId)).find((role) => role.id === roleId) ?? null;
}

export function createListCustomRoles(deps: Deps): ListCustomRoles {
  return async (groupId) => {
    await requireGroup(deps, groupId);
    return deps.groups.listCustomRoles(groupId);
  };
}

/** The role, its permissions and its place in the group catalog are created together. */
export function createCreateCustomRole(deps: Deps): CreateCustomRole {
  return async (groupId, input, context) => {
    const group = await requireGroup(deps, groupId);
    const code = customRoleCode(group.code, input.code);
    const text = normalizeNameAndDescription(input, 'role');
    const permissionIds = await checkCatalogPermissions(deps, groupId, input.permissionIds);
    const id = await deps.groups.createCustomRole(
      groupId,
      { code, ...text, permissionIds },
      context,
    );
    const created = await findCustomRole(deps, groupId, id);
    if (created === null) throw new Error('Custom role vanished after its creation');
    return created;
  };
}

export function createUpdateCustomRole(deps: Deps): UpdateCustomRole {
  return async (groupId, roleId, input, context) => {
    await requireGroup(deps, groupId);
    const current = await findCustomRole(deps, groupId, roleId);
    if (current === null) throw roleNotFound();
    const text = normalizeNameAndDescription(
      {
        name: input.name ?? current.name,
        description: input.description === undefined ? current.description : input.description,
      },
      'role',
    );
    const permissionIds =
      input.permissionIds === undefined
        ? current.permissionIds
        : await checkCatalogPermissions(deps, groupId, input.permissionIds);
    const updated = await deps.groups.updateCustomRole(
      groupId,
      roleId,
      { ...text, isActive: input.isActive ?? current.isActive, permissionIds },
      context,
    );
    if (!updated) throw roleNotFound();
    const after = await findCustomRole(deps, groupId, roleId);
    if (after === null) throw roleNotFound();
    return after;
  };
}

// ---------------------------------------------------------------------------------------------
// Access of a member inside the group

export type GetMemberAccess = (groupId: number, userId: number) => Promise<MemberAccess>;
export type SetMemberRoles = (
  groupId: number,
  userId: number,
  roleIds: readonly number[],
  context: ChangeContext,
) => Promise<void>;
export interface SetMemberExceptionInput {
  readonly effect: 'ALLOW' | 'DENY';
  readonly reason: string;
  readonly validUntil: Date | null;
}
export type SetMemberException = (
  groupId: number,
  userId: number,
  permissionId: number,
  input: SetMemberExceptionInput,
  context: ChangeContext,
) => Promise<void>;
export type RemoveMemberException = (
  groupId: number,
  userId: number,
  permissionId: number,
  context: ChangeContext,
) => Promise<void>;

export type GetMemberPermissions = (
  groupId: number,
  userId: number,
) => Promise<readonly MemberPermissionState[]>;

/** Computed by PostgreSQL (`iam.has_permission`); the screens never rebuild the rule. */
export function createGetMemberPermissions(deps: Deps): GetMemberPermissions {
  return async (groupId, userId) => {
    await requireGroup(deps, groupId);
    if ((await deps.groups.getMemberAccess(groupId, userId)) === null) throw memberNotFound();
    return deps.groups.getMemberPermissionStates(groupId, userId);
  };
}

export type ListGroupAudit = (groupId: number, query: Page) => Promise<Paged<GroupAuditEntry>>;
export function createListGroupAudit(deps: Deps): ListGroupAudit {
  return async (groupId, query) => {
    await requireGroup(deps, groupId);
    const limit = Math.min(Math.max(1, query.pageSize), GROUP_LIST_MAX_PAGE_SIZE);
    return deps.groups.listAudit(groupId, { offset: Math.max(0, query.page) * limit, limit });
  };
}

export type ListMembershipsOf = (userId: number) => Promise<readonly UserGroupMembership[]>;
export function createListMembershipsOf(deps: Deps): ListMembershipsOf {
  return async (userId) => {
    if ((await deps.groups.findPerson(userId)) === null) throw userNotFound();
    return deps.groups.listMembershipsOf(userId);
  };
}

export function createGetMemberAccess(deps: Deps): GetMemberAccess {
  return async (groupId, userId) => {
    await requireGroup(deps, groupId);
    const access = await deps.groups.getMemberAccess(groupId, userId);
    if (access === null) throw memberNotFound();
    return access;
  };
}

/**
 * Checks before changing what a member receives in the group:
 *  - nobody changes their own access;
 *  - the person is a member of the group;
 *  - only a global administrator changes the access of a global administrator.
 */
async function checkMemberChange(
  deps: Deps,
  groupId: number,
  userId: number,
  context: ChangeContext,
): Promise<{ access: MemberAccess; actorIsGlobal: boolean }> {
  if (context.actorUserId === userId) {
    throw new AuthorizationError(
      'OWN_ACCESS_NOT_EDITABLE',
      'Another administrator must change your roles and permissions.',
    );
  }
  await requireGroup(deps, groupId);
  const access = await deps.groups.getMemberAccess(groupId, userId);
  if (access === null) throw memberNotFound();
  const [actorIsGlobal, targetIsGlobal] = await Promise.all([
    deps.authorization.isGlobalAdministrator(context.actorUserId),
    deps.authorization.isGlobalAdministrator(userId),
  ]);
  if (targetIsGlobal && !actorIsGlobal) {
    throw globalAdministratorOnly('Only a global administrator can change a global administrator.');
  }
  return { access, actorIsGlobal };
}

/** Roles of the group catalog only; a role being added must be active. */
export function createSetMemberRoles(deps: Deps): SetMemberRoles {
  return async (groupId, userId, roleIds, context) => {
    const { access } = await checkMemberChange(deps, groupId, userId, context);
    const catalog = new Map((await deps.groups.getCatalog(groupId)).roles.map((r) => [r.id, r]));
    const requested = unique(roleIds);
    const assigned = new Set(access.roles.map((role) => role.roleId));
    const violations: FieldViolation[] = [];
    if (requested.some((id) => !catalog.has(id))) {
      violations.push({ field: 'roleIds', message: 'Only roles of the group catalog.' });
    } else {
      const inactive = requested
        .filter((id) => !assigned.has(id))
        .map((id) => catalog.get(id))
        .find((role) => role !== undefined && !role.isActive);
      if (inactive !== undefined) {
        violations.push({ field: 'roleIds', message: `"${inactive.name}" is inactive.` });
      }
    }
    if (violations.length > 0) throw invalid('The roles are not valid.', violations);
    await deps.groups.replaceMemberRoles(groupId, userId, requested, context);
  };
}

/**
 * ALLOW or DENY one catalog permission for a member, inside the group. A DENY overrides grants,
 * so only global administrators create, turn into or lift one; delegates create ALLOW only.
 */
export function createSetMemberException(deps: Deps): SetMemberException {
  return async (groupId, userId, permissionId, input, context) => {
    const { access, actorIsGlobal } = await checkMemberChange(deps, groupId, userId, context);
    const current = access.exceptions.find((e) => e.permissionId === permissionId);
    if ((input.effect === 'DENY' || current?.effect === 'DENY') && !actorIsGlobal) {
      throw globalAdministratorOnly('Only a global administrator can set or lift a denial.');
    }
    const catalog = (await deps.groups.getCatalog(groupId)).permissions;
    if (!catalog.some((permission) => permission.id === permissionId)) {
      throw new ResourceNotFoundError(
        'PERMISSION_NOT_IN_CATALOG',
        'The permission is not in the group catalog.',
      );
    }
    const now = (deps.now ?? (() => new Date()))();
    const reason = input.reason.trim();
    const violations: FieldViolation[] = [];
    if (
      reason.length < EXCEPTION_REASON_MIN_LENGTH ||
      reason.length > EXCEPTION_REASON_MAX_LENGTH
    ) {
      violations.push({
        field: 'reason',
        message: `Explain it in ${String(EXCEPTION_REASON_MIN_LENGTH)}-${String(EXCEPTION_REASON_MAX_LENGTH)} characters.`,
      });
    }
    if (input.validUntil !== null && input.validUntil <= now) {
      violations.push({ field: 'validUntil', message: 'Use a future date.' });
    }
    if (violations.length > 0) throw invalid('The exception is not valid.', violations);
    await deps.groups.setMemberException(
      groupId,
      userId,
      permissionId,
      { effect: input.effect, reason, validFrom: now, validUntil: input.validUntil },
      context,
    );
  };
}

export function createRemoveMemberException(deps: Deps): RemoveMemberException {
  return async (groupId, userId, permissionId, context) => {
    const { access, actorIsGlobal } = await checkMemberChange(deps, groupId, userId, context);
    const current = access.exceptions.find((e) => e.permissionId === permissionId);
    if (current === undefined) {
      throw new ResourceNotFoundError(
        'EXCEPTION_NOT_FOUND',
        'The member has no exception for that permission in the group.',
      );
    }
    if (current.effect === 'DENY' && !actorIsGlobal) {
      throw globalAdministratorOnly('Only a global administrator can set or lift a denial.');
    }
    await deps.groups.removeMemberException(groupId, userId, permissionId, context);
  };
}
