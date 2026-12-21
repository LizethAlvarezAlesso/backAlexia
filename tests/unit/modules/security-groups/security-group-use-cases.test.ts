import { describe, expect, it, vi } from 'vitest';
import { ConflictError } from '../../../../src/shared/errors/index.ts';
import {
  createAuthorizeGroupAction,
  SECURITY_GROUPS_DELEGATE_PERMISSION,
  SECURITY_GROUPS_MANAGE_PERMISSION,
  SECURITY_GROUPS_READ_PERMISSION,
  type GroupAction,
} from '../../../../src/modules/security-groups/application/group-authorization.ts';
import type {
  GroupAuthorization,
  SecurityGroupRepository,
} from '../../../../src/modules/security-groups/application/ports/security-group-ports.ts';
import {
  createCreateCustomRole,
  createCreateGroup,
  createCreateMemberAccount,
  createAddMember,
  createGetCatalog,
  createGetCatalogOptions,
  createGetGroup,
  createGetMemberAccess,
  createGetMemberPermissions,
  createListAdmins,
  createListCustomRoles,
  createListGroupAudit,
  createListGroups,
  createListMembers,
  createListMembershipsOf,
  createRemoveAdmin,
  createRemoveMember,
  createUpdateGroup,
  GROUP_SORT_FIELDS,
  createRemoveMemberException,
  createSetAdmin,
  createSetCatalog,
  createSetMemberException,
  createSetMemberRoles,
  createUpdateCustomRole,
} from '../../../../src/modules/security-groups/application/security-group.use-cases.ts';
import type {
  GroupAdmin,
  GroupException,
  SecurityGroupSummary,
} from '../../../../src/modules/security-groups/domain/security-group.ts';

const NOW = new Date('2026-12-16T10:00:00.000Z');
const DATE = new Date('2026-12-01T00:00:00.000Z');
const GROUP = 3001;
const OTHER_GROUP = 3002;
const ACTOR = 3100;
const MEMBER = 3101;
const OUTSIDER = 3102;
const GLOBAL_ADMIN_MEMBER = 3103;
const OPS = [{ code: 'ops', name: 'Ops' }];
const CONTEXT = { actorUserId: ACTOR, requestId: null, ipAddress: null };

// Catalog of GROUP: permissions 3201 (ops.read), 3202 (ops.write); roles 3301 (global), 3302
// (custom, inactive). Outside it: permission 3203, admin permission 3204.
const group = (id: number, code: string, isActive = true): SecurityGroupSummary => ({
  id,
  code,
  name: code,
  description: null,
  isActive,
  createdAt: DATE,
  updatedAt: DATE,
  memberCount: 2,
  adminCount: 1,
});

function setup(
  options: {
    actorIsGlobal?: boolean;
    exceptions?: GroupException[];
    granted?: string[];
    managed?: number[];
  } = {},
) {
  const groups = new Map([
    [GROUP, group(GROUP, 'planta_norte')],
    [OTHER_GROUP, group(OTHER_GROUP, 'planta_sur')],
  ]);
  const members = new Set([MEMBER, GLOBAL_ADMIN_MEMBER, ACTOR]);
  const repo = {
    listAll: () => Promise.resolve([...groups.values()]),
    listManagedGroupIds: () => Promise.resolve(options.managed ?? []),
    findById: (id: number) => Promise.resolve(groups.get(id) ?? null),
    create: vi.fn<SecurityGroupRepository['create']>((g) =>
      Promise.resolve({ ...group(3999, g.code) }),
    ),
    update: vi.fn<SecurityGroupRepository['update']>(() => Promise.resolve()),
    getCatalog: () =>
      Promise.resolve({
        roles: [
          {
            id: 3301,
            code: 'lector',
            name: 'Lector',
            isActive: true,
            isCustom: false,
            permissionIds: [3201],
          },
          {
            id: 3302,
            code: 'planta_norte.viejo',
            name: 'Viejo',
            isActive: false,
            isCustom: true,
            permissionIds: [],
          },
        ],
        permissions: [
          {
            id: 3201,
            code: 'ops.read',
            name: 'Consultar',
            moduleCode: 'ops',
            moduleName: 'Ops',
            modulePath: OPS,
          },
          {
            id: 3202,
            code: 'ops.write',
            name: 'Editar',
            moduleCode: 'ops',
            moduleName: 'Ops',
            modulePath: OPS,
          },
        ],
      }),
    findRoleCandidates: (ids: readonly number[]) =>
      Promise.resolve(
        [
          { id: 3301, isSystem: false, groupId: null },
          { id: 3302, isSystem: false, groupId: GROUP },
          { id: 3303, isSystem: true, groupId: null },
          { id: 3304, isSystem: false, groupId: OTHER_GROUP },
        ].filter((role) => ids.includes(role.id)),
      ),
    findPermissionCandidates: (ids: readonly number[]) =>
      Promise.resolve(
        [
          { id: 3201, code: 'ops.read', isActive: true },
          { id: 3202, code: 'ops.write', isActive: true },
          { id: 3203, code: 'ops.old', isActive: false },
          { id: 3204, code: 'admin.users.read', isActive: true },
        ].filter((permission) => ids.includes(permission.id)),
      ),
    setCatalog: vi.fn<SecurityGroupRepository['setCatalog']>(() => Promise.resolve()),
    findPerson: (id: number) =>
      Promise.resolve(
        id === OUTSIDER || members.has(id)
          ? { userId: id, displayName: 'Ana', email: 'a@example.com', status: 'ACTIVE' }
          : null,
      ),
    listMembers: () => Promise.resolve([]),
    addMember: vi.fn<SecurityGroupRepository['addMember']>(() => Promise.resolve(true)),
    removeMember: vi.fn<SecurityGroupRepository['removeMember']>(() => Promise.resolve(true)),
    listAdmins: (): Promise<readonly GroupAdmin[]> => Promise.resolve([]),
    setAdmin: vi.fn<SecurityGroupRepository['setAdmin']>(() => Promise.resolve()),
    removeAdmin: vi.fn<SecurityGroupRepository['removeAdmin']>(() => Promise.resolve(true)),
    listCustomRoles: () =>
      Promise.resolve([
        {
          id: 3302,
          code: 'planta_norte.viejo',
          name: 'Viejo',
          description: null,
          isActive: false,
          permissionIds: [],
          userCount: 0,
        },
        {
          id: 3305,
          code: 'planta_norte.nuevo',
          name: 'Nuevo',
          description: null,
          isActive: true,
          permissionIds: [3201],
          userCount: 0,
        },
      ]),
    createCustomRole: vi.fn<SecurityGroupRepository['createCustomRole']>(() =>
      Promise.resolve(3305),
    ),
    updateCustomRole: vi.fn<SecurityGroupRepository['updateCustomRole']>(() =>
      Promise.resolve(true),
    ),
    getMemberAccess: (groupId: number, userId: number) =>
      Promise.resolve(
        groupId === GROUP && members.has(userId)
          ? {
              member: {
                userId,
                displayName: 'Ana',
                email: 'a@example.com',
                status: 'ACTIVE',
                username: null,
                addedAt: DATE,
                roleIds: [],
              },
              roles: [],
              exceptions: options.exceptions ?? [],
            }
          : null,
      ),
    replaceMemberRoles: vi.fn<SecurityGroupRepository['replaceMemberRoles']>(() =>
      Promise.resolve(),
    ),
    setMemberException: vi.fn<SecurityGroupRepository['setMemberException']>(() =>
      Promise.resolve(),
    ),
    getCatalogOptions: () => Promise.resolve({ roles: [], permissions: [] }),
    getMemberPermissionStates: () => Promise.resolve([]),
    listAudit: () => Promise.resolve({ items: [], total: 0 }),
    listMembershipsOf: () => Promise.resolve([]),
    removeMemberException: vi.fn<SecurityGroupRepository['removeMemberException']>(() =>
      Promise.resolve(true),
    ),
  } satisfies SecurityGroupRepository;
  const authorization: GroupAuthorization = {
    hasPermission: (_userId, code) => Promise.resolve((options.granted ?? []).includes(code)),
    canManageGroup: (_userId, groupId) =>
      Promise.resolve((options.managed ?? []).includes(groupId)),
    managesAnyGroup: () => Promise.resolve((options.managed ?? []).length > 0),
    isGlobalAdministrator: (userId) =>
      Promise.resolve(
        userId === GLOBAL_ADMIN_MEMBER || (userId === ACTOR && (options.actorIsGlobal ?? false)),
      ),
  };
  return { groups: repo, authorization, now: () => NOW, repo };
}

describe('authorizeGroupAction', () => {
  const allowed = async (
    action: GroupAction,
    groupId: number | null,
    options: { granted?: string[]; managed?: number[] },
  ) => {
    const authorize = createAuthorizeGroupAction(setup(options));
    return authorize(ACTOR, action, groupId).then(
      () => true,
      () => false,
    );
  };

  it('a delegated administrator reads and administers only their own group', async () => {
    const delegate = { managed: [GROUP] };
    expect(await allowed('list', null, delegate)).toBe(true);
    expect(await allowed('read', GROUP, delegate)).toBe(true);
    expect(await allowed('administer', GROUP, delegate)).toBe(true);
    // Another group, even with a guessed id (IDOR/BOLA).
    expect(await allowed('read', OTHER_GROUP, delegate)).toBe(false);
    expect(await allowed('administer', OTHER_GROUP, delegate)).toBe(false);
    // Never global operations: members, catalog, groups, appointments.
    expect(await allowed('manage', GROUP, delegate)).toBe(false);
    expect(await allowed('delegate', GROUP, delegate)).toBe(false);
  });

  it('global permissions decide the global operations', async () => {
    expect(await allowed('list', null, { granted: [SECURITY_GROUPS_READ_PERMISSION] })).toBe(true);
    expect(await allowed('read', OTHER_GROUP, { granted: [SECURITY_GROUPS_READ_PERMISSION] })).toBe(
      true,
    );
    expect(await allowed('manage', GROUP, { granted: [SECURITY_GROUPS_READ_PERMISSION] })).toBe(
      false,
    );
    expect(await allowed('manage', GROUP, { granted: [SECURITY_GROUPS_MANAGE_PERMISSION] })).toBe(
      true,
    );
    expect(
      await allowed('administer', GROUP, { granted: [SECURITY_GROUPS_MANAGE_PERMISSION] }),
    ).toBe(true);
    expect(
      await allowed('delegate', GROUP, { granted: [SECURITY_GROUPS_DELEGATE_PERMISSION] }),
    ).toBe(true);
  });

  it('denies by default', async () => {
    for (const action of ['list', 'read', 'manage', 'delegate', 'administer'] as const) {
      expect(await allowed(action, GROUP, {})).toBe(false);
    }
  });
});

describe('groups and catalog', () => {
  it('a delegate lists only the groups they administer; a reader lists every group', async () => {
    const query = { page: 0, pageSize: 20, search: null, status: null };
    const delegate = await createListGroups(setup({ managed: [GROUP] }))(ACTOR, query);
    expect(delegate.items.map((g) => [g.id, g.administeredByMe])).toEqual([[GROUP, true]]);
    const reader = await createListGroups(setup({ granted: [SECURITY_GROUPS_READ_PERMISSION] }))(
      ACTOR,
      query,
    );
    expect(reader.total).toBe(2);
  });

  it('reports what the caller may do with each group, and sorts on the server', async () => {
    const query = { page: 0, pageSize: 20, search: null, status: null };
    const delegate = await createListGroups(setup({ managed: [GROUP] }))(ACTOR, query);
    expect(delegate.items[0]?.capabilities).toEqual({
      canManage: false,
      canDelegate: false,
      canAdminister: true,
      canSetDeny: false,
    });
    const admin = setup({
      actorIsGlobal: true,
      granted: [SECURITY_GROUPS_READ_PERMISSION, 'admin.security_groups.manage'],
    });
    const detail = await createGetGroup(admin)(ACTOR, OTHER_GROUP);
    expect(detail.capabilities).toEqual({
      canManage: true,
      canDelegate: false,
      canAdminister: true,
      canSetDeny: true,
    });
    const sorted = await createListGroups(admin)(ACTOR, { ...query, sort: 'code', order: 'desc' });
    expect(sorted.items.map((g) => g.code)).toEqual(['planta_sur', 'planta_norte']);
  });

  it('validates the group code', async () => {
    const deps = setup();
    await expect(
      createCreateGroup(deps)({ code: 'Planta Norte', name: 'P', description: null }, CONTEXT),
    ).rejects.toMatchObject({ violations: [expect.objectContaining({ field: 'code' })] });
    await createCreateGroup(deps)({ code: 'planta_este', name: ' P ', description: '' }, CONTEXT);
    expect(deps.repo.create).toHaveBeenCalledWith(
      { code: 'planta_este', name: 'P', description: null },
      CONTEXT,
    );
  });

  it('a catalog never holds protected roles, roles of other groups or admin permissions', async () => {
    const set = createSetCatalog(setup());
    const cases: [number[], number[], string][] = [
      [[3303], [], 'roleIds'], // protected role
      [[3304], [], 'roleIds'], // custom role of another group
      [[9999], [], 'roleIds'], // missing
      [[], [3204], 'permissionIds'], // admin.*
      [[], [3203], 'permissionIds'], // inactive
    ];
    for (const [roleIds, permissionIds, field] of cases) {
      await expect(set(GROUP, { roleIds, permissionIds }, CONTEXT)).rejects.toMatchObject({
        violations: [expect.objectContaining({ field })],
      });
    }
    const deps = setup();
    await createSetCatalog(deps)(
      GROUP,
      { roleIds: [3301, 3302], permissionIds: [3201, 3202] },
      CONTEXT,
    );
    // The group's own custom role is always offered: only global roles are sent.
    expect(deps.repo.setCatalog).toHaveBeenCalledWith(
      GROUP,
      { roleIds: [3301], permissionIds: [3201, 3202] },
      CONTEXT,
    );
  });
});

describe('custom roles', () => {
  it('prefix the code with the group code and hold only catalog permissions', async () => {
    const deps = setup({ managed: [GROUP] });
    await expect(
      createCreateCustomRole(deps)(
        GROUP,
        { code: 'nuevo', name: 'Nuevo', description: null, permissionIds: [3203] },
        CONTEXT,
      ),
    ).rejects.toMatchObject({ violations: [expect.objectContaining({ field: 'permissionIds' })] });
    const created = await createCreateCustomRole(deps)(
      GROUP,
      { code: 'nuevo', name: 'Nuevo', description: null, permissionIds: [3201] },
      CONTEXT,
    );
    expect(deps.repo.createCustomRole).toHaveBeenCalledWith(
      GROUP,
      { code: 'planta_norte.nuevo', name: 'Nuevo', description: null, permissionIds: [3201] },
      CONTEXT,
    );
    expect(created.code).toBe('planta_norte.nuevo');
  });

  it('only roles owned by the group can be edited through it', async () => {
    await expect(
      createUpdateCustomRole(setup())(GROUP, 3301, { name: 'X' }, CONTEXT),
    ).rejects.toMatchObject({ code: 'ROLE_NOT_FOUND' });
  });
});

describe('members and their access in the group', () => {
  it('a delegate must already be a member, with a future end date', async () => {
    const deps = setup();
    await expect(createSetAdmin(deps)(GROUP, OUTSIDER, null, CONTEXT)).rejects.toMatchObject({
      code: 'GROUP_ADMIN_NOT_MEMBER',
    });
    await expect(createSetAdmin(deps)(GROUP, MEMBER, DATE, CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'validUntil' })],
    });
    await createSetAdmin(deps)(GROUP, MEMBER, null, CONTEXT);
    expect(deps.repo.setAdmin).toHaveBeenCalledWith(GROUP, MEMBER, null, CONTEXT);
  });

  it('roles: catalog only, active when added, never own access or a global administrator', async () => {
    const deps = setup({ managed: [GROUP] });
    const set = createSetMemberRoles(deps);
    await expect(set(GROUP, ACTOR, [3301], CONTEXT)).rejects.toMatchObject({
      code: 'OWN_ACCESS_NOT_EDITABLE',
    });
    await expect(set(GROUP, OUTSIDER, [3301], CONTEXT)).rejects.toMatchObject({
      code: 'MEMBER_NOT_FOUND',
    });
    await expect(set(GROUP, GLOBAL_ADMIN_MEMBER, [3301], CONTEXT)).rejects.toMatchObject({
      code: 'GLOBAL_ADMINISTRATOR_REQUIRED',
    });
    await expect(set(GROUP, MEMBER, [3304], CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'roleIds' })],
    });
    await expect(set(GROUP, MEMBER, [3302], CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ message: '"Viejo" is inactive.' })],
    });
    await set(GROUP, MEMBER, [3301], CONTEXT);
    expect(deps.repo.replaceMemberRoles).toHaveBeenCalledWith(GROUP, MEMBER, [3301], CONTEXT);

    // A global administrator may change a global administrator's group access.
    const admin = setup({ actorIsGlobal: true });
    await createSetMemberRoles(admin)(GROUP, GLOBAL_ADMIN_MEMBER, [3301], CONTEXT);
    expect(admin.repo.replaceMemberRoles).toHaveBeenCalled();
  });

  it('a delegate creates ALLOW only; DENY is set and lifted by global administrators', async () => {
    const deny: GroupException = {
      permissionId: 3202,
      effect: 'DENY',
      reason: 'Auditoría',
      validFrom: DATE,
      validUntil: null,
    };
    const delegate = setup({ managed: [GROUP], exceptions: [deny] });
    const input = (effect: 'ALLOW' | 'DENY') => ({ effect, reason: 'Motivo', validUntil: null });
    const set = createSetMemberException(delegate);
    await expect(set(GROUP, MEMBER, 3201, input('DENY'), CONTEXT)).rejects.toMatchObject({
      code: 'GLOBAL_ADMINISTRATOR_REQUIRED',
    });
    await expect(set(GROUP, MEMBER, 3202, input('ALLOW'), CONTEXT)).rejects.toMatchObject({
      code: 'GLOBAL_ADMINISTRATOR_REQUIRED',
    });
    await expect(
      createRemoveMemberException(delegate)(GROUP, MEMBER, 3202, CONTEXT),
    ).rejects.toMatchObject({ code: 'GLOBAL_ADMINISTRATOR_REQUIRED' });
    await expect(set(GROUP, MEMBER, 3203, input('ALLOW'), CONTEXT)).rejects.toMatchObject({
      code: 'PERMISSION_NOT_IN_CATALOG',
    });
    await expect(
      set(GROUP, MEMBER, 3201, { effect: 'ALLOW', reason: ' x ', validUntil: DATE }, CONTEXT),
    ).rejects.toMatchObject({
      violations: [
        expect.objectContaining({ field: 'reason' }),
        expect.objectContaining({ field: 'validUntil' }),
      ],
    });
    await set(GROUP, MEMBER, 3201, input('ALLOW'), CONTEXT);
    expect(delegate.repo.setMemberException).toHaveBeenCalledWith(
      GROUP,
      MEMBER,
      3201,
      { effect: 'ALLOW', reason: 'Motivo', validFrom: NOW, validUntil: null },
      CONTEXT,
    );

    const admin = setup({ actorIsGlobal: true, exceptions: [deny] });
    await createSetMemberException(admin)(GROUP, MEMBER, 3201, input('DENY'), CONTEXT);
    await createRemoveMemberException(admin)(GROUP, MEMBER, 3202, CONTEXT);
    expect(admin.repo.removeMemberException).toHaveBeenCalledWith(GROUP, MEMBER, 3202, CONTEXT);
  });
});

describe('reads and simple changes', () => {
  it('404 for what does not exist, and delegates the rest to the repository', async () => {
    const deps = setup();
    await expect(createGetGroup(deps)(ACTOR, 9999)).rejects.toMatchObject({
      code: 'SECURITY_GROUP_NOT_FOUND',
    });
    await expect(createAddMember(deps)(GROUP, 9999, CONTEXT)).rejects.toMatchObject({
      code: 'USER_NOT_FOUND',
    });
    await createAddMember(deps)(GROUP, OUTSIDER, CONTEXT);
    expect(deps.repo.addMember).toHaveBeenCalledWith(GROUP, OUTSIDER, CONTEXT);

    deps.repo.removeMember.mockResolvedValueOnce(false);
    await expect(createRemoveMember(deps)(GROUP, OUTSIDER, CONTEXT)).rejects.toMatchObject({
      code: 'MEMBER_NOT_FOUND',
    });
    await createRemoveMember(deps)(GROUP, MEMBER, CONTEXT);
    deps.repo.removeAdmin.mockResolvedValueOnce(false);
    await expect(createRemoveAdmin(deps)(GROUP, MEMBER, CONTEXT)).rejects.toMatchObject({
      code: 'GROUP_ADMIN_NOT_FOUND',
    });
    await createRemoveAdmin(deps)(GROUP, MEMBER, CONTEXT);

    await expect(createGetMemberAccess(deps)(GROUP, OUTSIDER)).rejects.toMatchObject({
      code: 'MEMBER_NOT_FOUND',
    });
    expect((await createGetMemberAccess(deps)(GROUP, MEMBER)).member.userId).toBe(MEMBER);
    await expect(createGetMemberPermissions(deps)(GROUP, OUTSIDER)).rejects.toMatchObject({
      code: 'MEMBER_NOT_FOUND',
    });
    expect(await createGetMemberPermissions(deps)(GROUP, MEMBER)).toEqual([]);
    await expect(createListMembershipsOf(deps)(9999)).rejects.toMatchObject({
      code: 'USER_NOT_FOUND',
    });
    expect(await createListMembershipsOf(deps)(MEMBER)).toEqual([]);
    expect((await createGetCatalog(deps)(GROUP)).permissions).toHaveLength(2);
    expect(await createGetCatalogOptions(deps)()).toEqual({ roles: [], permissions: [] });
    expect(await createListCustomRoles(deps)(GROUP)).toHaveLength(2);
    const query = { page: 0, pageSize: 10, search: 'nadie' };
    expect((await createListMembers(deps)(GROUP, query)).total).toBe(0);
    expect((await createListAdmins(deps)(GROUP, query)).total).toBe(0);
  });

  it('pages the audit trail in the repository', async () => {
    const deps = setup();
    const listAudit = vi.spyOn(deps.groups, 'listAudit');
    await createListGroupAudit(deps)(GROUP, { page: 2, pageSize: 500 });
    expect(listAudit).toHaveBeenCalledWith(GROUP, { offset: 200, limit: 100 });
  });

  it('updates keep what was not sent', async () => {
    const deps = setup();
    await createUpdateGroup(deps)(GROUP, { isActive: false }, CONTEXT);
    expect(deps.repo.update).toHaveBeenCalledWith(
      GROUP,
      { name: 'planta_norte', description: null, isActive: false },
      CONTEXT,
    );
  });

  it('sorts by every field in both directions', async () => {
    const deps = setup({ granted: [SECURITY_GROUPS_READ_PERMISSION] });
    for (const sort of GROUP_SORT_FIELDS) {
      for (const order of ['asc', 'desc'] as const) {
        const result = await createListGroups(deps)(ACTOR, {
          page: 0,
          pageSize: 20,
          search: null,
          status: null,
          sort,
          order,
        });
        expect(result.total).toBe(2);
      }
    }
  });
});

describe('delegated member administration (ADR-015 amendment)', () => {
  const account = {
    firstName: 'Donovan',
    lastName: 'Ríos',
    email: 'donovan@example.com',
    username: 'donovan',
    temporaryPassword: 'Temporal-2026!',
  };

  it('creates the account in the group through the auth module', async () => {
    const provisionAccount = vi.fn(() => Promise.resolve(4200));
    const deps = setup({ managed: [GROUP] });
    await expect(
      createCreateMemberAccount({ ...deps, provisionAccount })(GROUP, account, CONTEXT),
    ).resolves.toEqual({ userId: 4200 });
    expect(provisionAccount).toHaveBeenCalledWith(account, GROUP, CONTEXT);
    await expect(
      createCreateMemberAccount({ ...deps, provisionAccount })(9999, account, CONTEXT),
    ).rejects.toMatchObject({ code: 'SECURITY_GROUP_NOT_FOUND' });
  });

  it('a taken email is generic for a delegate and specific for global administration', async () => {
    const provisionAccount = () =>
      Promise.reject(new ConflictError('USER_ALREADY_EXISTS', 'taken'));
    await expect(
      createCreateMemberAccount({ ...setup({ managed: [GROUP] }), provisionAccount })(
        GROUP,
        account,
        CONTEXT,
      ),
    ).rejects.toMatchObject({ code: 'MEMBER_ACCOUNT_NOT_CREATED' });
    await expect(
      createCreateMemberAccount({
        ...setup({ granted: [SECURITY_GROUPS_MANAGE_PERMISSION] }),
        provisionAccount,
      })(GROUP, account, CONTEXT),
    ).rejects.toMatchObject({ code: 'USER_ALREADY_EXISTS' });
  });

  it('a delegate removes ordinary members only', async () => {
    const deps = setup({ managed: [GROUP] });
    deps.groups.listAdmins = () =>
      Promise.resolve([
        {
          userId: OUTSIDER,
          displayName: 'Otra',
          email: 'otra@example.com',
          status: 'ACTIVE',
          validFrom: DATE,
          validUntil: null,
        },
      ]);
    const remove = createRemoveMember(deps);
    await expect(remove(GROUP, ACTOR, CONTEXT)).rejects.toMatchObject({
      code: 'DELEGATE_CANNOT_REMOVE_SELF',
    });
    await expect(remove(GROUP, OUTSIDER, CONTEXT)).rejects.toMatchObject({
      code: 'DELEGATE_CANNOT_REMOVE_ADMINISTRATOR',
    });
    await expect(remove(GROUP, GLOBAL_ADMIN_MEMBER, CONTEXT)).rejects.toMatchObject({
      code: 'GLOBAL_ADMINISTRATOR_REQUIRED',
    });
    expect(deps.repo.removeMember).not.toHaveBeenCalled();
    await remove(GROUP, MEMBER, CONTEXT);
    expect(deps.repo.removeMember).toHaveBeenCalledWith(GROUP, MEMBER, CONTEXT);
  });

  it('global administration removes anyone', async () => {
    const deps = setup({ granted: [SECURITY_GROUPS_MANAGE_PERMISSION] });
    await createRemoveMember(deps)(GROUP, GLOBAL_ADMIN_MEMBER, CONTEXT);
    expect(deps.repo.removeMember).toHaveBeenCalledWith(GROUP, GLOBAL_ADMIN_MEMBER, CONTEXT);
  });
});
