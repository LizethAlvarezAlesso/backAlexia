import { describe, expect, it, vi } from 'vitest';
import {
  createCreatePermission,
  createDeletePermission,
  createListPermissions,
  createUpdatePermission,
} from '../../../../src/modules/permissions/application/permission-catalog.use-cases.ts';
import type {
  ChangeContext,
  PermissionCatalogRepository,
  RoleOption,
  UserAccessRepository,
} from '../../../../src/modules/permissions/application/ports/permission-ports.ts';
import {
  createGetUserAccess,
  createRemoveUserException,
  createSetUserException,
  createSetUserRoles,
} from '../../../../src/modules/permissions/application/user-access.use-cases.ts';
import type {
  PermissionException,
  PermissionSummary,
  RoleAssignment,
} from '../../../../src/modules/permissions/domain/permission.ts';

const MISSING = 9998;
const NOPE = 9999;
const NEW_ID = 9000;

const ACTOR = 1;
const TARGET = 2;
const CONTEXT: ChangeContext = { actorUserId: ACTOR, requestId: null, ipAddress: null };
const NOW = new Date('2026-12-16T10:00:00.000Z');
const DATE = new Date('2026-12-01T00:00:00.000Z');

const permission = (
  id: number,
  code: string,
  extra: Partial<PermissionSummary> = {},
): PermissionSummary => ({
  id,
  code,
  name: code,
  action: code.slice(code.lastIndexOf('.') + 1),
  description: null,
  isActive: true,
  isSystem: true,
  moduleId: 1001,
  moduleCode: code.slice(0, code.lastIndexOf('.')),
  moduleName: 'Usuarios',
  createdAt: DATE,
  updatedAt: DATE,
  roleCount: 1,
  exceptionCount: 0,
  ...extra,
});
const ACCESS = permission(1002, 'admin.users.access');
const CREATE = permission(1003, 'admin.users.create');
const UPDATE = permission(1004, 'admin.users.update');
const EXPORT = permission(1005, 'admin.users.export', { isSystem: false });
const AUDIT = permission(1006, 'admin.audit.read', { moduleId: 1007 });
const CATALOG = [UPDATE, CREATE, ACCESS, EXPORT, AUDIT];

const ADMIN_ROLE: RoleOption = {
  id: 1008,
  code: 'administrator',
  name: 'Administrador',
  isActive: true,
  isSystem: true,
  permissionIds: CATALOG.map((p) => p.id),
};
const CLERK: RoleOption = {
  id: 1009,
  code: 'capturista',
  name: 'Capturista',
  isActive: true,
  isSystem: false,
  permissionIds: [1002, 1003],
};
const AUDITOR: RoleOption = {
  id: 1010,
  code: 'auditor',
  name: 'Auditor',
  isActive: true,
  isSystem: false,
  permissionIds: [1006],
};
const OLD: RoleOption = { ...CLERK, id: 1011, code: 'viejo', name: 'Viejo', isActive: false };

const assignment = (role: RoleOption): RoleAssignment => ({
  roleId: role.id,
  code: role.code,
  name: role.name,
  isActive: role.isActive,
  isSystem: role.isSystem,
  validFrom: DATE,
  validUntil: null,
});

function setup(
  options: {
    assignments?: RoleAssignment[];
    exceptions?: PermissionException[];
    otherAdmins?: number;
    /** Whether the actor is a global administrator (default: yes). */
    actorIsGlobalAdmin?: boolean;
  } = {},
) {
  const create = vi.fn<PermissionCatalogRepository['create']>((data) =>
    Promise.resolve(permission(NEW_ID, data.code, { isSystem: false })),
  );
  const update = vi.fn<PermissionCatalogRepository['update']>((id) =>
    Promise.resolve(CATALOG.find((p) => p.id === id) ?? null),
  );
  const remove = vi.fn<PermissionCatalogRepository['remove']>(() => Promise.resolve(true));
  const permissions: PermissionCatalogRepository = {
    listAll: () => Promise.resolve(CATALOG),
    findModule: (id) =>
      Promise.resolve(
        id === 1001
          ? { id, code: 'admin.users', name: 'Usuarios', type: 'PAGE' as const }
          : id === 1012
            ? { id, code: 'admin', name: 'Administración', type: 'GROUP' as const }
            : null,
      ),
    create,
    update,
    remove,
  };
  const access = {
    findSubject: (id: number) =>
      Promise.resolve(
        id === MISSING ? null : { id, displayName: 'Ana', email: 'a@x.com', status: 'ACTIVE' },
      ),
    listAssignments: () => Promise.resolve(options.assignments ?? [assignment(CLERK)]),
    listExceptions: () => Promise.resolve(options.exceptions ?? []),
    listRoles: () => Promise.resolve([ADMIN_ROLE, AUDITOR, CLERK, OLD]),
    countOtherGlobalAdministrators: () => Promise.resolve(options.otherAdmins ?? 1),
    roleMatrix: () => Promise.resolve({ roles: [], grants: [] }),
    replaceRoles: vi.fn<UserAccessRepository['replaceRoles']>(() => Promise.resolve()),
    setException: vi.fn<UserAccessRepository['setException']>(() => Promise.resolve()),
    removeException: vi.fn<UserAccessRepository['removeException']>(() => Promise.resolve(true)),
  } satisfies UserAccessRepository;
  /** The actor holds everything about users but not audit; the target holds what we say. */
  const permissionCodes = (userId: number) =>
    Promise.resolve(
      userId === ACTOR
        ? ['admin.users.access', 'admin.users.create', 'admin.users.update', 'admin.users.export']
        : ['admin.users.access', 'admin.users.create'],
    );
  const isGlobalAdministrator = (userId: number) =>
    Promise.resolve(userId === ACTOR && (options.actorIsGlobalAdmin ?? true));
  return {
    permissions,
    access,
    permissionCodes,
    isGlobalAdministrator,
    now: () => NOW,
    create,
    update,
    remove,
  };
}

describe('permission catalog', () => {
  it('orders by module with access first and filters', async () => {
    const list = createListPermissions(setup());
    const all = await list({ page: 0, pageSize: 50, search: null, moduleId: null, status: null });
    expect(all.items.map((p) => p.code)).toEqual([
      'admin.audit.read',
      'admin.users.access',
      'admin.users.create',
      'admin.users.export',
      'admin.users.update',
    ]);
    const users = await list({
      page: 0,
      pageSize: 50,
      search: 'EXP',
      moduleId: 1001,
      status: 'ACTIVE',
    });
    expect(users.items.map((p) => p.code)).toEqual(['admin.users.export']);
  });

  it('creates `<module>.<action>` on a screen module', async () => {
    const deps = setup();
    await createCreatePermission(deps)(
      { moduleId: 1001, action: 'import', name: ' Importar ', description: '' },
      CONTEXT,
    );
    expect(deps.create).toHaveBeenCalledWith(
      {
        moduleId: 1001,
        code: 'admin.users.import',
        action: 'import',
        name: 'Importar',
        description: null,
      },
      CONTEXT,
    );
  });

  it('rejects groups, unknown modules, "access", bad and repeated actions', async () => {
    const create = createCreatePermission(setup());
    const base = { moduleId: 1001, action: 'import', name: 'x', description: null };
    await expect(create({ ...base, moduleId: 1012 }, CONTEXT)).rejects.toMatchObject({
      code: 'PERMISSION_MODULE_NOT_PAGE',
    });
    await expect(create({ ...base, moduleId: NOPE }, CONTEXT)).rejects.toMatchObject({
      code: 'MODULE_NOT_FOUND',
    });
    for (const action of ['access', 'Nuevo-Usuario', 'x']) {
      await expect(create({ ...base, action }, CONTEXT)).rejects.toMatchObject({
        violations: [expect.objectContaining({ field: 'action' })],
      });
    }
    await expect(create({ ...base, action: 'create' }, CONTEXT)).rejects.toMatchObject({
      code: 'PERMISSION_ALREADY_EXISTS',
    });
  });

  it('keeps platform permissions active and undeletable', async () => {
    const deps = setup();
    await createUpdatePermission(deps)(1003, { name: 'Alta' }, CONTEXT);
    expect(deps.update).toHaveBeenCalledWith(
      1003,
      { name: 'Alta', description: null, isActive: true },
      CONTEXT,
    );
    await expect(
      createUpdatePermission(deps)(1003, { isActive: false }, CONTEXT),
    ).rejects.toMatchObject({ code: 'PERMISSION_IS_SYSTEM' });
    await expect(createDeletePermission(deps)(1003, CONTEXT)).rejects.toMatchObject({
      code: 'PERMISSION_IS_SYSTEM',
    });
    await createDeletePermission(deps)(1005, CONTEXT);
    expect(deps.remove).toHaveBeenCalledWith(1005, CONTEXT);
    await expect(createDeletePermission(deps)(NOPE, CONTEXT)).rejects.toMatchObject({
      code: 'PERMISSION_NOT_FOUND',
    });
  });
});

describe('access of a person', () => {
  it('explains each permission: roles, exception, result and what the actor may change', async () => {
    const deny: PermissionException = {
      permissionId: 1003,
      effect: 'DENY',
      reason: 'Auditoría',
      validFrom: DATE,
      validUntil: null,
    };
    const view = await createGetUserAccess(setup({ exceptions: [deny] }))(ACTOR, TARGET);
    expect(view.editable).toBe(true);
    const create = view.permissions.find((p) => p.code === 'admin.users.create');
    expect(create).toMatchObject({
      grantedByRoles: ['Capturista'],
      exception: deny,
      grantable: true,
    });
    expect(view.permissions.find((p) => p.code === 'admin.audit.read')?.grantable).toBe(false);
    expect(view.roles.map((r) => [r.code, r.assignment !== null, r.grantable])).toEqual([
      ['administrator', false, false],
      ['auditor', false, false],
      ['capturista', true, true],
      ['viejo', false, true],
    ]);
    expect((await createGetUserAccess(setup())(ACTOR, ACTOR)).editable).toBe(false);
    await expect(createGetUserAccess(setup())(ACTOR, MISSING)).rejects.toMatchObject({
      code: 'USER_NOT_FOUND',
    });
  });

  it('sets roles the actor can give', async () => {
    const deps = setup({ assignments: [assignment(AUDITOR)] });
    // The auditor role stays (it was there), the clerk role is added.
    await createSetUserRoles(deps)(TARGET, [1010, 1009], CONTEXT);
    expect(deps.access.replaceRoles).toHaveBeenCalledWith(TARGET, [1010, 1009], CONTEXT);
  });

  it('refuses own access, unknown, inactive and ungrantable roles', async () => {
    const set = createSetUserRoles(setup());
    await expect(set(ACTOR, [], CONTEXT)).rejects.toMatchObject({
      code: 'OWN_ACCESS_NOT_EDITABLE',
    });
    await expect(set(MISSING, [], CONTEXT)).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
    await expect(set(TARGET, [NOPE], CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'roleIds' })],
    });
    await expect(set(TARGET, [1011], CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'roleIds' })],
    });
    await expect(set(TARGET, [1010], CONTEXT)).rejects.toMatchObject({
      code: 'ROLE_NOT_GRANTABLE',
    });
  });

  it('never removes the administrator role from the last administrator', async () => {
    const lonely = setup({ assignments: [assignment(ADMIN_ROLE)], otherAdmins: 0 });
    await expect(createSetUserRoles(lonely)(TARGET, [], CONTEXT)).rejects.toMatchObject({
      code: 'LAST_ADMINISTRATOR',
    });
    const shared = setup({ assignments: [assignment(ADMIN_ROLE)], otherAdmins: 1 });
    await createSetUserRoles(shared)(TARGET, [], CONTEXT);
    expect(shared.access.replaceRoles).toHaveBeenCalledWith(TARGET, [], CONTEXT);
  });

  it('sets an exception for a permission the actor holds', async () => {
    const deps = setup();
    const until = new Date('2027-01-01T00:00:00.000Z');
    await createSetUserException(deps)(
      TARGET,
      1004,
      { effect: 'ALLOW', reason: '  Cubre vacaciones  ', validUntil: until },
      CONTEXT,
    );
    expect(deps.access.setException).toHaveBeenCalledWith(
      TARGET,
      1004,
      { effect: 'ALLOW', reason: 'Cubre vacaciones', validFrom: NOW, validUntil: until },
      CONTEXT,
    );
  });

  it('refuses exceptions on own access, without holding it, with bad reason or past date', async () => {
    const set = createSetUserException(setup());
    const ok = { effect: 'DENY' as const, reason: 'Motivo', validUntil: null };
    await expect(set(ACTOR, 1004, ok, CONTEXT)).rejects.toMatchObject({
      code: 'OWN_ACCESS_NOT_EDITABLE',
    });
    await expect(set(TARGET, 1006, ok, CONTEXT)).rejects.toMatchObject({
      code: 'PERMISSION_NOT_GRANTABLE',
    });
    await expect(set(TARGET, NOPE, ok, CONTEXT)).rejects.toMatchObject({
      code: 'PERMISSION_NOT_FOUND',
    });
    await expect(
      set(TARGET, 1004, { ...ok, reason: ' x ', validUntil: DATE }, CONTEXT),
    ).rejects.toMatchObject({
      violations: [
        expect.objectContaining({ field: 'reason' }),
        expect.objectContaining({ field: 'validUntil' }),
      ],
    });
  });

  it('only a global administrator gives, takes or touches the administrator role', async () => {
    // The actor holds every permission of the role, yet is not a global administrator.
    const everything = setup({ actorIsGlobalAdmin: false });
    everything.permissionCodes = () => Promise.resolve(CATALOG.map((p) => p.code));

    await expect(
      createSetUserRoles(everything)(TARGET, [ADMIN_ROLE.id], CONTEXT),
    ).rejects.toMatchObject({
      code: 'GLOBAL_ADMINISTRATOR_REQUIRED',
    });

    const holder = setup({ assignments: [assignment(ADMIN_ROLE)], actorIsGlobalAdmin: false });
    holder.permissionCodes = () => Promise.resolve(CATALOG.map((p) => p.code));
    await expect(createSetUserRoles(holder)(TARGET, [], CONTEXT)).rejects.toMatchObject({
      code: 'GLOBAL_ADMINISTRATOR_REQUIRED',
    });
    await expect(
      createSetUserException(holder)(
        TARGET,
        1004,
        { effect: 'ALLOW', reason: 'Motivo', validUntil: null },
        CONTEXT,
      ),
    ).rejects.toMatchObject({ code: 'GLOBAL_ADMINISTRATOR_REQUIRED' });
    await expect(createRemoveUserException(holder)(TARGET, 1004, CONTEXT)).rejects.toMatchObject({
      code: 'GLOBAL_ADMINISTRATOR_REQUIRED',
    });
    expect(holder.access.replaceRoles).not.toHaveBeenCalled();
    expect(holder.access.setException).not.toHaveBeenCalled();

    const view = await createGetUserAccess(holder)(ACTOR, TARGET);
    expect(view.editable).toBe(false);
    expect(view.roles.find((role) => role.code === 'administrator')?.grantable).toBe(false);

    // A global administrator may.
    const admin = setup({ assignments: [assignment(ADMIN_ROLE)], otherAdmins: 1 });
    admin.permissionCodes = () => Promise.resolve(CATALOG.map((p) => p.code));
    await createSetUserRoles(admin)(TARGET, [ADMIN_ROLE.id, CLERK.id], CONTEXT);
    expect(admin.access.replaceRoles).toHaveBeenCalled();
  });

  it('only a global administrator sets, changes or lifts a DENY', async () => {
    const deny: PermissionException = {
      permissionId: 1004,
      effect: 'DENY',
      reason: 'Auditoría',
      validFrom: DATE,
      validUntil: null,
    };
    const delegate = setup({ exceptions: [deny], actorIsGlobalAdmin: false });
    const input = (effect: 'ALLOW' | 'DENY') => ({ effect, reason: 'Motivo', validUntil: null });
    await expect(
      createSetUserException(delegate)(TARGET, 1002, input('DENY'), CONTEXT),
    ).rejects.toMatchObject({ code: 'GLOBAL_ADMINISTRATOR_REQUIRED' });
    // Turning the existing DENY into an ALLOW lifts it.
    await expect(
      createSetUserException(delegate)(TARGET, 1004, input('ALLOW'), CONTEXT),
    ).rejects.toMatchObject({ code: 'GLOBAL_ADMINISTRATOR_REQUIRED' });
    await expect(createRemoveUserException(delegate)(TARGET, 1004, CONTEXT)).rejects.toMatchObject({
      code: 'GLOBAL_ADMINISTRATOR_REQUIRED',
    });
    expect(delegate.access.setException).not.toHaveBeenCalled();
    expect(delegate.access.removeException).not.toHaveBeenCalled();

    // ALLOW on a permission without a DENY stays open to whoever holds it.
    await createSetUserException(delegate)(TARGET, 1002, input('ALLOW'), CONTEXT);
    expect(delegate.access.setException).toHaveBeenCalled();

    // A global administrator manages denials.
    const admin = setup({ exceptions: [deny] });
    await createSetUserException(admin)(TARGET, 1002, input('DENY'), CONTEXT);
    await createRemoveUserException(admin)(TARGET, 1004, CONTEXT);
    expect(admin.access.removeException).toHaveBeenCalledWith(TARGET, 1004, CONTEXT);
  });

  it('removes an exception, or says there was none', async () => {
    const deps = setup();
    await createRemoveUserException(deps)(TARGET, 1004, CONTEXT);
    expect(deps.access.removeException).toHaveBeenCalledWith(TARGET, 1004, CONTEXT);
    deps.access.removeException.mockResolvedValueOnce(false);
    await expect(createRemoveUserException(deps)(TARGET, 1004, CONTEXT)).rejects.toMatchObject({
      code: 'EXCEPTION_NOT_FOUND',
    });
  });
});
