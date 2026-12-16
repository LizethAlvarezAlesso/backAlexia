import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../../src/app.ts';
import type { ModuleCatalogDependencies } from '../../../../src/bootstrap/container.ts';
import { csrfTokenFor } from '../../../../src/modules/auth/presentation/session-cookies.ts';
import { AuthorizationError } from '../../../../src/shared/errors/index.ts';
import {
  buildTestApp,
  EMPTY_MODULE_CATALOG,
  SIGNED_OUT_AUTH,
} from '../../../helpers/build-test-app.ts';

const PRINCIPAL = {
  userId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
};
const TOKEN = 'session-token-value';
const SIGNED_IN = { cookie: `__Host-session=${TOKEN}` };
const WRITE_HEADERS = { ...SIGNED_IN, 'x-xsrf-token': csrfTokenFor(TOKEN) };
const MODULE_ID = '33333333-3333-4333-8333-333333333333';

const VIEW = {
  id: MODULE_ID,
  parentId: null,
  parentName: null,
  code: 'reportes',
  slug: 'reportes',
  name: 'Reportes',
  description: null,
  type: 'PAGE' as const,
  route: '/reportes',
  icon: 'Assessment' as const,
  sortOrder: 40,
  depth: 1,
  childrenCount: 0,
  isVisible: true,
  isActive: true,
  isSystem: false,
};

let app: App | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(
  moduleCatalog: Partial<ModuleCatalogDependencies> = {},
  authorizePermission = vi.fn(() => Promise.resolve()),
) {
  app = await buildTestApp({
    dependencies: {
      auth: {
        ...SIGNED_OUT_AUTH,
        authenticateSession: (token) => Promise.resolve(token === TOKEN ? PRINCIPAL : null),
        authorizePermission,
      },
      moduleCatalog: { ...EMPTY_MODULE_CATALOG, ...moduleCatalog },
    },
  });
  return { server: app, authorizePermission };
}

describe('GET /api/v1/navigation', () => {
  it('requires a session', async () => {
    const { server } = await start();
    const response = await server.inject({ method: 'GET', url: '/api/v1/navigation' });
    expect(response.statusCode).toBe(401);
  });

  it('returns the menu of the signed-in user', async () => {
    const getNavigation = vi.fn(() =>
      Promise.resolve([
        {
          id: MODULE_ID,
          parentId: null,
          code: 'dashboard',
          name: 'Inicio',
          type: 'PAGE' as const,
          route: '/dashboard',
          icon: 'Dashboard' as const,
        },
      ]),
    );
    const { server } = await start({ getNavigation });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/navigation',
      headers: SIGNED_IN,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [expect.objectContaining({ code: 'dashboard' })] });
    expect(getNavigation).toHaveBeenCalledWith(PRINCIPAL.userId);
  });
});

describe('/api/v1/modules', () => {
  it('lists with the read permission and passes the filters', async () => {
    const listModules = vi.fn(() => Promise.resolve({ items: [VIEW], total: 1 }));
    const { server, authorizePermission } = await start({ listModules });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/modules?page=1&pageSize=5&search=rep&type=PAGE',
      headers: SIGNED_IN,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [VIEW], total: 1 });
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.modules.read');
    expect(listModules).toHaveBeenCalledWith({ page: 1, pageSize: 5, search: 'rep', type: 'PAGE' });
  });

  it('answers 403 without the permission', async () => {
    const { server } = await start(
      {},
      vi.fn(() => Promise.reject(new AuthorizationError())),
    );
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/modules',
      headers: SIGNED_IN,
    });
    expect(response.statusCode).toBe(403);
  });

  it('creates with the manage permission, defaults and audit context', async () => {
    const createModule = vi.fn<ModuleCatalogDependencies['createModule']>(() =>
      Promise.resolve({ ...VIEW }),
    );
    const getModule = vi.fn(() => Promise.resolve(VIEW));
    const { server, authorizePermission } = await start({ createModule, getModule });
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/modules',
      headers: WRITE_HEADERS,
      payload: { name: 'Reportes', slug: 'reportes', type: 'PAGE', icon: 'Assessment' },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual(VIEW);
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.modules.manage');
    expect(createModule).toHaveBeenCalledWith(
      {
        name: 'Reportes',
        slug: 'reportes',
        type: 'PAGE',
        parentId: null,
        icon: 'Assessment',
        description: null,
        sortOrder: null,
        isVisible: true,
        isActive: true,
      },
      expect.objectContaining({ actorUserId: PRINCIPAL.userId }),
    );
  });

  it('rejects a write without the CSRF header', async () => {
    const { server } = await start();
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/modules',
      headers: SIGNED_IN,
      payload: { name: 'Reportes', slug: 'reportes', type: 'PAGE' },
    });
    expect(response.statusCode).toBe(403);
  });

  it('validates the body: unknown icons, bad slugs and extra fields', async () => {
    const { server } = await start();
    for (const payload of [
      { name: 'X', slug: 'x', type: 'PAGE', icon: 'Skull' },
      { name: 'X', slug: '../x', type: 'PAGE' },
      { name: 'X', slug: 'x', type: 'PAGE', route: '/x' },
      { name: 'X', slug: 'x', type: 'PAGE', isSystem: true },
    ]) {
      const response = await server.inject({
        method: 'POST',
        url: '/api/v1/modules',
        headers: WRITE_HEADERS,
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it('updates and deletes by id', async () => {
    const updateModule = vi.fn<ModuleCatalogDependencies['updateModule']>(() =>
      Promise.resolve({ ...VIEW }),
    );
    const deleteModule = vi.fn(() => Promise.resolve());
    const { server } = await start({
      updateModule,
      deleteModule,
      getModule: () => Promise.resolve(VIEW),
    });

    const patched = await server.inject({
      method: 'PATCH',
      url: `/api/v1/modules/${MODULE_ID}`,
      headers: WRITE_HEADERS,
      payload: { name: 'Informes' },
    });
    expect(patched.statusCode).toBe(200);
    expect(updateModule).toHaveBeenCalledWith(MODULE_ID, { name: 'Informes' }, expect.anything());

    const removed = await server.inject({
      method: 'DELETE',
      url: `/api/v1/modules/${MODULE_ID}`,
      headers: WRITE_HEADERS,
    });
    expect(removed.statusCode).toBe(204);
    expect(deleteModule).toHaveBeenCalledWith(MODULE_ID, expect.anything());

    const empty = await server.inject({
      method: 'PATCH',
      url: `/api/v1/modules/${MODULE_ID}`,
      headers: WRITE_HEADERS,
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
  });
});
