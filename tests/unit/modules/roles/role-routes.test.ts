import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../../src/app.ts';
import type { RoleDependencies } from '../../../../src/bootstrap/container.ts';
import { csrfTokenFor } from '../../../../src/modules/auth/presentation/session-cookies.ts';
import { AuthorizationError } from '../../../../src/shared/errors/index.ts';
import { buildTestApp, EMPTY_ROLES, SIGNED_OUT_AUTH } from '../../../helpers/build-test-app.ts';

const PRINCIPAL = {
  userId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
};
const TOKEN = 'session-token-value';
const SIGNED_IN = { cookie: `__Host-session=${TOKEN}` };
const WRITE = { ...SIGNED_IN, 'x-xsrf-token': csrfTokenFor(TOKEN) };
const ROLE_ID = '33333333-3333-4333-8333-333333333333';
const PERMISSION_ID = '44444444-4444-4444-8444-444444444444';
const DATE = new Date('2026-12-15T10:00:00.000Z');

const DETAIL = {
  id: ROLE_ID,
  code: 'soporte',
  name: 'Soporte',
  description: null,
  isSystem: false,
  isActive: true,
  createdAt: DATE,
  updatedAt: DATE,
  permissionCount: 1,
  userCount: 0,
  permissionIds: [PERMISSION_ID],
};
const VIEW = { ...DETAIL, createdAt: DATE.toISOString(), updatedAt: DATE.toISOString() };

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(
  roles: Partial<RoleDependencies> = {},
  authorizePermission = vi.fn(() => Promise.resolve()),
) {
  app = await buildTestApp({
    dependencies: {
      auth: {
        ...SIGNED_OUT_AUTH,
        authenticateSession: (token) => Promise.resolve(token === TOKEN ? PRINCIPAL : null),
        authorizePermission,
      },
      roles: { ...EMPTY_ROLES, ...roles },
    },
  });
  return { server: app, authorizePermission };
}

describe('/api/v1/roles', () => {
  it('requires a session', async () => {
    const { server } = await start();
    expect((await server.inject({ method: 'GET', url: '/api/v1/roles' })).statusCode).toBe(401);
  });

  it('lists with the read permission and passes the filters', async () => {
    const listRoles = vi.fn(() => Promise.resolve({ items: [DETAIL], total: 1 }));
    const { server, authorizePermission } = await start({ listRoles });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/roles?page=0&pageSize=5&search=sop&status=ACTIVE',
      headers: SIGNED_IN,
    });
    expect(response.statusCode).toBe(200);
    // The list does not carry permission ids (the response schema strips them).
    const body = response.json<{ items: Record<string, unknown>[]; total: number }>();
    expect(body.total).toBe(1);
    expect(body.items[0]).not.toHaveProperty('permissionIds');
    expect(response.json()).toMatchObject({ items: [{ code: 'soporte', userCount: 0 }] });
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.roles.read');
    expect(listRoles).toHaveBeenCalledWith({
      page: 0,
      pageSize: 5,
      search: 'sop',
      status: 'ACTIVE',
    });
  });

  it('answers 403 without the permission', async () => {
    const { server } = await start(
      {},
      vi.fn(() => Promise.reject(new AuthorizationError())),
    );
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/roles',
      headers: SIGNED_IN,
    });
    expect(response.statusCode).toBe(403);
  });

  it('returns one role and the permission catalog of the caller', async () => {
    const listGrantablePermissions = vi.fn(() =>
      Promise.resolve([
        {
          id: PERMISSION_ID,
          code: 'admin.users.read',
          name: 'Consultar',
          action: 'read',
          moduleId: ROLE_ID,
          moduleCode: 'admin.users',
          moduleName: 'Usuarios',
          grantable: true,
        },
      ]),
    );
    const { server } = await start({
      getRole: () => Promise.resolve(DETAIL),
      listGrantablePermissions,
    });
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/roles/${ROLE_ID}`,
      headers: SIGNED_IN,
    });
    expect(detail.json()).toEqual(VIEW);

    const catalog = await server.inject({
      method: 'GET',
      url: '/api/v1/roles/permission-catalog',
      headers: SIGNED_IN,
    });
    expect(catalog.statusCode).toBe(200);
    expect(listGrantablePermissions).toHaveBeenCalledWith(PRINCIPAL.userId);
  });

  it('creates with the manage permission and defaults', async () => {
    const createRole = vi.fn<RoleDependencies['createRole']>(() => Promise.resolve(DETAIL));
    const { server, authorizePermission } = await start({
      createRole,
      getRole: () => Promise.resolve(DETAIL),
    });
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/roles',
      headers: WRITE,
      payload: { code: 'soporte', name: 'Soporte' },
    });
    expect(response.statusCode).toBe(201);
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.roles.manage');
    expect(createRole).toHaveBeenCalledWith(
      { code: 'soporte', name: 'Soporte', description: null, isActive: true, permissionIds: [] },
      expect.objectContaining({ actorUserId: PRINCIPAL.userId }),
    );
  });

  it('validates bodies: bad codes, repeated ids, extra fields, empty patches', async () => {
    const { server } = await start();
    for (const payload of [
      { code: 'Soporte', name: 'x' },
      { code: 'soporte', name: 'x', permissionIds: [PERMISSION_ID, PERMISSION_ID] },
      { code: 'soporte', name: 'x', isSystem: true },
    ]) {
      const response = await server.inject({
        method: 'POST',
        url: '/api/v1/roles',
        headers: WRITE,
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
    const empty = await server.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${ROLE_ID}`,
      headers: WRITE,
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
  });

  it('updates and deletes by id', async () => {
    const updateRole = vi.fn<RoleDependencies['updateRole']>(() => Promise.resolve(DETAIL));
    const deleteRole = vi.fn(() => Promise.resolve());
    const { server } = await start({
      updateRole,
      deleteRole,
      getRole: () => Promise.resolve(DETAIL),
    });
    const patched = await server.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${ROLE_ID}`,
      headers: WRITE,
      payload: { permissionIds: [PERMISSION_ID] },
    });
    expect(patched.statusCode).toBe(200);
    expect(updateRole).toHaveBeenCalledWith(
      ROLE_ID,
      { permissionIds: [PERMISSION_ID] },
      expect.anything(),
    );

    const removed = await server.inject({
      method: 'DELETE',
      url: `/api/v1/roles/${ROLE_ID}`,
      headers: WRITE,
    });
    expect(removed.statusCode).toBe(204);
    expect(deleteRole).toHaveBeenCalledWith(ROLE_ID, expect.anything());
  });
});
