import { describe, expect, it, vi } from 'vitest';
import type {
  ChangeContext,
  ModuleCatalogRepository,
} from '../../../../src/modules/module-catalog/application/ports/module-catalog-ports.ts';
import {
  createCreateModule,
  createDeleteModule,
  createGetModule,
  createGetNavigation,
  createListModules,
  createUpdateModule,
  selectNavigation,
} from '../../../../src/modules/module-catalog/application/module-catalog.use-cases.ts';
import type { AppModule } from '../../../../src/modules/module-catalog/domain/app-module.ts';

const CONTEXT: ChangeContext = {
  actorUserId: '11111111-1111-4111-8111-111111111111',
  requestId: null,
  ipAddress: '127.0.0.1',
};

let sequence = 0;
function module(overrides: Partial<AppModule> & Pick<AppModule, 'code' | 'type'>): AppModule {
  sequence += 1;
  return {
    id: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    parentId: null,
    name: overrides.code,
    description: null,
    route: overrides.type === 'PAGE' ? `/${overrides.code.replaceAll('.', '/')}` : null,
    icon: null,
    sortOrder: 10,
    isVisible: true,
    isActive: true,
    isSystem: false,
    ...overrides,
  };
}

const dashboard = module({ code: 'dashboard', type: 'PAGE', sortOrder: 10, isSystem: true });
const admin = module({ code: 'admin', type: 'GROUP', sortOrder: 20, isSystem: true });
const adminUsers = module({
  code: 'admin.users',
  type: 'PAGE',
  parentId: admin.id,
  sortOrder: 10,
  isSystem: true,
});
const config = module({
  code: 'configuracion',
  name: 'Configuración',
  type: 'GROUP',
  sortOrder: 30,
});
const roles = module({
  code: 'configuracion.roles',
  name: 'Roles',
  type: 'PAGE',
  parentId: config.id,
});
const CATALOG = [roles, adminUsers, config, dashboard, admin];

function repository(all: readonly AppModule[] = CATALOG) {
  const create = vi.fn<ModuleCatalogRepository['create']>((data) =>
    Promise.resolve({ ...data, id: 'new-id', isSystem: false }),
  );
  const update = vi.fn<ModuleCatalogRepository['update']>((id) =>
    Promise.resolve(all.find((candidate) => candidate.id === id) ?? null),
  );
  const remove = vi.fn<ModuleCatalogRepository['remove']>(() => Promise.resolve(true));
  const modules: ModuleCatalogRepository = {
    listAll: () => Promise.resolve(all),
    create,
    update,
    remove,
  };
  return { modules, create, update, remove };
}

describe('listModules', () => {
  it('returns the catalog in menu order with derived fields', async () => {
    const list = createListModules(repository());
    const result = await list({ page: 0, pageSize: 20, search: null, type: null });

    expect(result.total).toBe(5);
    expect(result.items.map((item) => item.code)).toEqual([
      'dashboard',
      'admin',
      'admin.users',
      'configuracion',
      'configuracion.roles',
    ]);
    expect(result.items[4]).toMatchObject({
      slug: 'roles',
      depth: 2,
      parentName: 'Configuración',
      childrenCount: 0,
    });
    expect(result.items[3]).toMatchObject({ childrenCount: 1, parentName: null });
  });

  it('filters by type and text and pages the result', async () => {
    const list = createListModules(repository());
    const groups = await list({ page: 0, pageSize: 20, search: null, type: 'GROUP' });
    expect(groups.items.map((item) => item.code)).toEqual(['admin', 'configuracion']);

    const search = await list({ page: 0, pageSize: 1, search: '  CONFIG ', type: null });
    expect(search.total).toBe(2);
    expect(search.items.map((item) => item.code)).toEqual(['configuracion']);
  });

  it('getModule describes one module or fails with MODULE_NOT_FOUND', async () => {
    const get = createGetModule(repository());
    await expect(get(roles.id)).resolves.toMatchObject({
      slug: 'roles',
      parentName: 'Configuración',
    });
    await expect(get('missing')).rejects.toMatchObject({ code: 'MODULE_NOT_FOUND' });
  });
});

describe('selectNavigation', () => {
  const granted = new Set(['dashboard.access', 'configuracion.roles.access']);

  it('shows granted pages and the groups that contain them', () => {
    const entries = selectNavigation(CATALOG, granted);
    expect(entries.map((entry) => entry.code)).toEqual([
      'dashboard',
      'configuracion',
      'configuracion.roles',
    ]);
    expect(entries[2]).toEqual({
      id: roles.id,
      parentId: config.id,
      code: 'configuracion.roles',
      name: 'Roles',
      type: 'PAGE',
      route: '/configuracion/roles',
      icon: null,
    });
  });

  it('hides pages under an inactive or hidden group', () => {
    expect(
      selectNavigation([{ ...config, isActive: false }, roles], granted).map((e) => e.code),
    ).toEqual([]);
    expect(
      selectNavigation([{ ...config, isVisible: false }, roles], granted).map((e) => e.code),
    ).toEqual([]);
  });

  it('hides orphans whose parent is missing', () => {
    expect(selectNavigation([roles], granted)).toEqual([]);
  });

  it('createGetNavigation reads the effective permissions of the user', async () => {
    const permissionCodes = vi.fn(() => Promise.resolve(['dashboard.access']));
    const getNavigation = createGetNavigation({ ...repository(), permissionCodes });
    const entries = await getNavigation('user-1');
    expect(permissionCodes).toHaveBeenCalledWith('user-1');
    expect(entries.map((entry) => entry.code)).toEqual(['dashboard']);
  });
});

describe('createModule', () => {
  const base = {
    name: ' Permisos especiales ',
    slug: 'permisos',
    type: 'PAGE' as const,
    parentId: config.id,
    icon: 'Key' as const,
    description: '  ',
    sortOrder: null,
    isVisible: true,
    isActive: true,
  };

  it('derives the code and route from the parent and the slug', async () => {
    const repo = repository();
    await createCreateModule(repo)(base, CONTEXT);
    expect(repo.create).toHaveBeenCalledWith(
      {
        parentId: config.id,
        code: 'configuracion.permisos',
        name: 'Permisos especiales',
        description: null,
        type: 'PAGE',
        route: '/configuracion/permisos',
        icon: 'Key',
        sortOrder: 20,
        isVisible: true,
        isActive: true,
      },
      CONTEXT,
    );
  });

  it('creates single pages and groups at the top level', async () => {
    const repo = repository();
    const create = createCreateModule(repo);
    await create({ ...base, parentId: null, slug: 'reportes' }, CONTEXT);
    await create({ ...base, parentId: null, slug: 'ventas', type: 'GROUP', sortOrder: 5 }, CONTEXT);

    expect(repo.create.mock.calls[0]?.[0]).toMatchObject({
      code: 'reportes',
      route: '/reportes',
      sortOrder: 40,
    });
    expect(repo.create.mock.calls[1]?.[0]).toMatchObject({
      code: 'ventas',
      route: null,
      type: 'GROUP',
      sortOrder: 5,
    });
  });

  it('rejects invalid fields, parents that are not groups and reserved slugs', async () => {
    const create = createCreateModule(repository());
    await expect(create({ ...base, slug: 'Mal Slug' }, CONTEXT)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      violations: [expect.objectContaining({ field: 'slug' })],
    });
    await expect(create({ ...base, parentId: roles.id }, CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'parentId' })],
    });
    await expect(create({ ...base, parentId: null, slug: 'auth' }, CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'slug' })],
    });
  });

  it('rejects a route that is already taken', async () => {
    const create = createCreateModule(repository());
    await expect(create({ ...base, slug: 'roles' }, CONTEXT)).rejects.toMatchObject({
      code: 'MODULE_ALREADY_EXISTS',
    });
  });

  it('limits nesting to three levels', async () => {
    const level2 = module({ code: 'configuracion.avanzado', type: 'GROUP', parentId: config.id });
    const level3 = module({
      code: 'configuracion.avanzado.mas',
      type: 'GROUP',
      parentId: level2.id,
    });
    const create = createCreateModule(repository([...CATALOG, level2, level3]));
    await expect(create({ ...base, parentId: level3.id }, CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'parentId' })],
    });
  });
});

describe('updateModule', () => {
  it('moves a module and asks to rewrite its codes', async () => {
    const repo = repository();
    await createUpdateModule(repo)(roles.id, { parentId: null, slug: 'perfiles' }, CONTEXT);
    expect(repo.update).toHaveBeenCalledWith(
      roles.id,
      expect.objectContaining({
        parentId: null,
        codeChange: { from: 'configuracion.roles', to: 'perfiles' },
      }),
      CONTEXT,
    );
  });

  it('renaming a group carries its children along', async () => {
    const repo = repository();
    await createUpdateModule(repo)(config.id, { slug: 'ajustes', name: 'Ajustes' }, CONTEXT);
    expect(repo.update.mock.calls[0]?.[1]).toMatchObject({
      name: 'Ajustes',
      codeChange: { from: 'configuracion', to: 'ajustes' },
    });
  });

  it('keeps the code when only the name or icon change', async () => {
    const repo = repository();
    await createUpdateModule(repo)(roles.id, { name: 'Roles y perfiles', icon: 'Badge' }, CONTEXT);
    expect(repo.update.mock.calls[0]?.[1]).toMatchObject({
      name: 'Roles y perfiles',
      icon: 'Badge',
      codeChange: null,
    });
  });

  it('only lets platform modules change name, description, icon and order', async () => {
    const repo = repository();
    const update = createUpdateModule(repo);
    await update(adminUsers.id, { name: 'Personas', sortOrder: 5, slug: 'users' }, CONTEXT);
    expect(repo.update).toHaveBeenCalledOnce();

    await expect(update(adminUsers.id, { slug: 'personas' }, CONTEXT)).rejects.toMatchObject({
      code: 'MODULE_IS_SYSTEM',
    });
    await expect(update(adminUsers.id, { isActive: false }, CONTEXT)).rejects.toMatchObject({
      code: 'MODULE_IS_SYSTEM',
    });
  });

  it('rejects placing a group inside itself and missing modules', async () => {
    const child = module({ code: 'configuracion.sub', type: 'GROUP', parentId: config.id });
    const update = createUpdateModule(repository([...CATALOG, child]));
    await expect(update(config.id, { parentId: child.id }, CONTEXT)).rejects.toMatchObject({
      violations: [expect.objectContaining({ field: 'parentId' })],
    });
    await expect(update('missing', { name: 'x' }, CONTEXT)).rejects.toMatchObject({
      code: 'MODULE_NOT_FOUND',
    });
  });

  it('rejects moving onto a route that is taken', async () => {
    const update = createUpdateModule(repository());
    await expect(
      update(roles.id, { parentId: null, slug: 'dashboard' }, CONTEXT),
    ).rejects.toMatchObject({ code: 'MODULE_ALREADY_EXISTS' });
  });

  it('fails with MODULE_NOT_FOUND when the row vanished meanwhile', async () => {
    const repo = repository();
    repo.update.mockResolvedValueOnce(null);
    await expect(createUpdateModule(repo)(roles.id, { name: 'x' }, CONTEXT)).rejects.toMatchObject({
      code: 'MODULE_NOT_FOUND',
    });
  });
});

describe('deleteModule', () => {
  it('deletes a module of the catalog', async () => {
    const repo = repository();
    await createDeleteModule(repo)(roles.id, CONTEXT);
    expect(repo.remove).toHaveBeenCalledWith(roles.id, CONTEXT);
  });

  it('refuses platform modules, groups with children and missing modules', async () => {
    const repo = repository();
    const remove = createDeleteModule(repo);
    await expect(remove(dashboard.id, CONTEXT)).rejects.toMatchObject({ code: 'MODULE_IS_SYSTEM' });
    await expect(remove(config.id, CONTEXT)).rejects.toMatchObject({ code: 'MODULE_HAS_CHILDREN' });
    await expect(remove('missing', CONTEXT)).rejects.toMatchObject({ code: 'MODULE_NOT_FOUND' });
    repo.remove.mockResolvedValueOnce(false);
    await expect(remove(roles.id, CONTEXT)).rejects.toMatchObject({ code: 'MODULE_NOT_FOUND' });
    expect(repo.remove).toHaveBeenCalledOnce();
  });
});
