import { describe, expect, it, vi } from 'vitest';
import type {
  ChangeContext,
  RoleRepository,
} from '../../../../src/modules/roles/application/ports/role-ports.ts';
import {
  createCreateRole,
  createDeleteRole,
  createGetRole,
  createListGrantablePermissions,
  createListRoles,
  createUpdateRole,
} from '../../../../src/modules/roles/application/role.use-cases.ts';
import type { PermissionEntry, RoleDetail } from '../../../../src/modules/roles/domain/role.ts';

const MISSING = 9998;
const NOPE = 9999;
const NEW_ID = 9000;

const ACTOR = 1;
const CONTEXT: ChangeContext = { actorUserId: ACTOR, requestId: null, ipAddress: null };
const DATE = new Date('2026-12-15T10:00:00.000Z');

const permission = (id: number, code: string): PermissionEntry => ({
  id,
  code,
  name: code,
  action: code.slice(code.lastIndexOf('.') + 1),
  moduleId: 1,
  moduleCode: code.slice(0, code.lastIndexOf('.')),
  moduleName: 'Módulo',
});
const READ_USERS = permission(1001, 'admin.users.read');
const MANAGE_ROLES = permission(1002, 'admin.roles.manage');
const AUDIT = permission(1003, 'admin.audit.read');
const CATALOG = [READ_USERS, MANAGE_ROLES, AUDIT];

const role = (overrides: Partial<RoleDetail> & Pick<RoleDetail, 'id' | 'code'>): RoleDetail => ({
  name: overrides.code,
  description: null,
  isSystem: false,
  isActive: true,
  createdAt: DATE,
  updatedAt: DATE,
  permissionCount: overrides.permissionIds?.length ?? 0,
  userCount: 0,
  permissionIds: [],
  ...overrides,
});
const ADMIN = role({
  id: 1004,
  code: 'administrator',
  name: 'Administrador',
  isSystem: true,
  permissionIds: CATALOG.map((p) => p.id),
  userCount: 1,
});
const SUPPORT = role({
  id: 1005,
  code: 'soporte',
  name: 'Soporte',
  permissionIds: [1001],
});
const USED = role({ id: 1006, code: 'ventas', name: 'Ventas', userCount: 3 });
const ROLES = [SUPPORT, ADMIN, USED];

/** The actor holds everything but the audit permission. */
const permissionCodes = vi.fn(() => Promise.resolve(['admin.users.read', 'admin.roles.manage']));

function repository() {
  const create = vi.fn<RoleRepository['create']>((data) =>
    Promise.resolve({ ...role({ id: NEW_ID, code: data.code }), ...data }),
  );
  const update = vi.fn<RoleRepository['update']>((id) =>
    Promise.resolve(ROLES.find((candidate) => candidate.id === id) ?? null),
  );
  const remove = vi.fn<RoleRepository['remove']>(() => Promise.resolve(true));
  const roles: RoleRepository = {
    listAll: () => Promise.resolve(ROLES),
    findById: (id) => Promise.resolve(ROLES.find((candidate) => candidate.id === id) ?? null),
    listPermissions: () => Promise.resolve(CATALOG),
    create,
    update,
    remove,
  };
  return { roles, permissionCodes, create, update, remove };
}

describe('reading', () => {
  it('lists platform roles first, filters by text and status and pages', async () => {
    const list = createListRoles(repository());
    const all = await list({ page: 0, pageSize: 10, search: null, status: null });
    expect(all.items.map((r) => r.code)).toEqual(['administrator', 'soporte', 'ventas']);

    const search = await list({ page: 0, pageSize: 10, search: ' SOPOR ', status: null });
    expect(search.items.map((r) => r.code)).toEqual(['soporte']);

    const inactive = await list({ page: 0, pageSize: 10, search: null, status: 'INACTIVE' });
    expect(inactive.total).toBe(0);

    const paged = await list({ page: 1, pageSize: 2, search: null, status: 'ACTIVE' });
    expect(paged).toMatchObject({ total: 3, items: [{ code: 'ventas' }] });
  });

  it('gets a role or fails with ROLE_NOT_FOUND', async () => {
    const get = createGetRole(repository());
    await expect(get(1005)).resolves.toMatchObject({ code: 'soporte' });
    await expect(get(MISSING)).rejects.toMatchObject({ code: 'ROLE_NOT_FOUND' });
  });

  it('flags the permissions the caller may grant', async () => {
    const entries = await createListGrantablePermissions(repository())(ACTOR);
    expect(entries.map((e) => [e.code, e.grantable])).toEqual([
      ['admin.users.read', true],
      ['admin.roles.manage', true],
      ['admin.audit.read', false],
    ]);
  });
});

describe('createRole', () => {
  const base = {
    code: 'supervisor',
    name: '  Supervisor  ',
    description: '',
    isActive: true,
    permissionIds: [1001, 1001],
  };

  it('stores a normalized role with the permissions it was given', async () => {
    const repo = repository();
    await createCreateRole(repo)(base, CONTEXT);
    expect(repo.create).toHaveBeenCalledWith(
      {
        code: 'supervisor',
        name: 'Supervisor',
        description: null,
        isActive: true,
        permissionIds: [1001],
      },
      CONTEXT,
    );
  });

  it('rejects bad codes, taken codes and unknown permissions', async () => {
    const create = createCreateRole(repository());
    await expect(create({ ...base, code: 'Super Visor' }, CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'code' })],
    });
    await expect(create({ ...base, code: 'soporte' }, CONTEXT)).rejects.toMatchObject({
      code: 'ROLE_ALREADY_EXISTS',
    });
    await expect(create({ ...base, permissionIds: [NOPE] }, CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'permissionIds' })],
    });
  });

  it('never grants a permission the caller does not hold', async () => {
    const repo = repository();
    await expect(
      createCreateRole(repo)({ ...base, permissionIds: [1003] }, CONTEXT),
    ).rejects.toMatchObject({ code: 'PERMISSION_NOT_GRANTABLE' });
    expect(repo.create).not.toHaveBeenCalled();
  });
});

describe('updateRole', () => {
  it('replaces the permission set', async () => {
    const repo = repository();
    await createUpdateRole(repo)(1005, { permissionIds: [1002] }, CONTEXT);
    expect(repo.update).toHaveBeenCalledWith(
      1005,
      { name: 'Soporte', description: null, isActive: true, permissionIds: [1002] },
      CONTEXT,
    );
  });

  it('leaves permissions untouched when the set did not change', async () => {
    const repo = repository();
    await createUpdateRole(repo)(1005, { name: 'Mesa de ayuda', permissionIds: [1001] }, CONTEXT);
    expect(repo.update.mock.calls[0]?.[1]).toMatchObject({
      name: 'Mesa de ayuda',
      permissionIds: null,
    });
  });

  it('may keep or remove permissions the caller lacks, but not add them', async () => {
    const audited = role({ id: 1007, code: 'auditor', permissionIds: [1003] });
    const repo = repository();
    repo.update.mockResolvedValue(audited);
    const roles = { ...repo.roles, findById: () => Promise.resolve(audited) };
    const update = createUpdateRole({ ...repo, roles });

    await update(1007, { permissionIds: [1003, 1001] }, CONTEXT);
    await update(1007, { permissionIds: [] }, CONTEXT);
    expect(repo.update.mock.calls.map((call) => call[1].permissionIds)).toEqual([[1003, 1001], []]);

    const plain = createUpdateRole(repo);
    await expect(plain(1005, { permissionIds: [1001, 1003] }, CONTEXT)).rejects.toMatchObject({
      code: 'PERMISSION_NOT_GRANTABLE',
    });
  });

  it('keeps permissions of inactive modules the screen cannot show', async () => {
    const hidden = role({ id: 1008, code: 'oculto', permissionIds: [1009] });
    const repo = repository();
    repo.update.mockResolvedValue(hidden);
    const update = createUpdateRole({
      ...repo,
      roles: { ...repo.roles, findById: () => Promise.resolve(hidden) },
    });
    await update(1008, { permissionIds: [1001] }, CONTEXT);
    expect(repo.update.mock.calls[0]?.[1].permissionIds).toEqual([1001, 1009]);
  });

  it('platform roles only change name and description', async () => {
    const repo = repository();
    const update = createUpdateRole(repo);
    await update(1004, { name: 'Administración total', isActive: true }, CONTEXT);
    expect(repo.update).toHaveBeenCalledOnce();
    await expect(update(1004, { isActive: false }, CONTEXT)).rejects.toMatchObject({
      code: 'ROLE_IS_SYSTEM',
    });
    await expect(update(1004, { permissionIds: [] }, CONTEXT)).rejects.toMatchObject({
      code: 'ROLE_IS_SYSTEM',
    });
  });

  it('fails with ROLE_NOT_FOUND for missing roles', async () => {
    const repo = repository();
    await expect(createUpdateRole(repo)(MISSING, { name: 'x' }, CONTEXT)).rejects.toMatchObject({
      code: 'ROLE_NOT_FOUND',
    });
    repo.update.mockResolvedValueOnce(null);
    await expect(createUpdateRole(repo)(1005, { name: 'x' }, CONTEXT)).rejects.toMatchObject({
      code: 'ROLE_NOT_FOUND',
    });
  });
});

describe('deleteRole', () => {
  it('deletes an unused role', async () => {
    const repo = repository();
    await createDeleteRole(repo)(1005, CONTEXT);
    expect(repo.remove).toHaveBeenCalledWith(1005, CONTEXT);
  });

  it('refuses platform roles, roles people have and missing roles', async () => {
    const repo = repository();
    const remove = createDeleteRole(repo);
    await expect(remove(1004, CONTEXT)).rejects.toMatchObject({ code: 'ROLE_IS_SYSTEM' });
    await expect(remove(1006, CONTEXT)).rejects.toMatchObject({ code: 'ROLE_IN_USE' });
    await expect(remove(MISSING, CONTEXT)).rejects.toMatchObject({ code: 'ROLE_NOT_FOUND' });
    repo.remove.mockResolvedValueOnce(false);
    await expect(remove(1005, CONTEXT)).rejects.toMatchObject({ code: 'ROLE_NOT_FOUND' });
  });
});
