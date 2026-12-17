import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../../src/app.ts';
import type { PermissionDependencies } from '../../../../src/bootstrap/container.ts';
import type { UserAccess } from '../../../../src/modules/permissions/application/user-access.use-cases.ts';
import { csrfTokenFor } from '../../../../src/modules/auth/presentation/session-cookies.ts';
import {
  buildTestApp,
  EMPTY_PERMISSIONS,
  SIGNED_OUT_AUTH,
} from '../../../helpers/build-test-app.ts';

const PRINCIPAL = {
  userId: 1,
  sessionId: 2,
  mustChangePassword: false,
};
const TOKEN = 'session-token-value';
const SIGNED_IN = { cookie: `__Host-session=${TOKEN}` };
const WRITE = { ...SIGNED_IN, 'x-xsrf-token': csrfTokenFor(TOKEN) };
const USER_ID = 3;
const PERMISSION_ID = 4;
const MODULE_ID = 5;
const DATE = new Date('2026-12-16T10:00:00.000Z');

const PERMISSION = {
  id: PERMISSION_ID,
  code: 'admin.users.export',
  name: 'Exportar',
  action: 'export',
  description: null,
  isActive: true,
  isSystem: false,
  moduleId: MODULE_ID,
  moduleCode: 'admin.users',
  moduleName: 'Usuarios',
  createdAt: DATE,
  updatedAt: DATE,
};
const ACCESS: UserAccess = {
  user: { id: USER_ID, displayName: 'Ana Ruiz', email: 'ana@example.com', status: 'ACTIVE' },
  editable: true,
  roles: [],
  permissions: [
    {
      id: PERMISSION_ID,
      code: 'admin.users.export',
      name: 'Exportar',
      action: 'export',
      moduleId: MODULE_ID,
      moduleCode: 'admin.users',
      moduleName: 'Usuarios',
      grantedByRoles: [],
      exception: {
        permissionId: PERMISSION_ID,
        effect: 'ALLOW',
        reason: 'Cierre',
        validFrom: DATE,
        validUntil: null,
      },
      effective: true,
      grantable: true,
    },
  ],
};

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(permissions: Partial<PermissionDependencies> = {}) {
  const authorizePermission = vi.fn(() => Promise.resolve());
  app = await buildTestApp({
    dependencies: {
      auth: {
        ...SIGNED_OUT_AUTH,
        authenticateSession: (token) => Promise.resolve(token === TOKEN ? PRINCIPAL : null),
        authorizePermission,
      },
      permissions: {
        ...EMPTY_PERMISSIONS,
        getUserAccess: () => Promise.resolve(ACCESS),
        ...permissions,
      },
    },
  });
  return { server: app, authorizePermission };
}

describe('/api/v1/permissions', () => {
  it('requires a session', async () => {
    const { server } = await start();
    const response = await server.inject({ method: 'GET', url: '/api/v1/permissions' });
    expect(response.statusCode).toBe(401);
  });

  it('lists the catalog and the role matrix with the read permission', async () => {
    const { server, authorizePermission } = await start({
      listPermissions: () =>
        Promise.resolve({ items: [{ ...PERMISSION, roleCount: 1, exceptionCount: 0 }], total: 1 }),
    });
    const list = await server.inject({
      method: 'GET',
      url: `/api/v1/permissions?moduleId=${MODULE_ID}`,
      headers: SIGNED_IN,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ total: 1, items: [{ code: 'admin.users.export' }] });
    const matrix = await server.inject({
      method: 'GET',
      url: '/api/v1/permissions/role-matrix',
      headers: SIGNED_IN,
    });
    expect(matrix.json()).toEqual({ roles: [], grants: [] });
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.permissions.read');
  });

  it('creates, updates and deletes with the manage permission', async () => {
    const createPermission = vi.fn<PermissionDependencies['createPermission']>(() =>
      Promise.resolve(PERMISSION),
    );
    const { server, authorizePermission } = await start({
      createPermission,
      updatePermission: () => Promise.resolve(PERMISSION),
      deletePermission: () => Promise.resolve(),
    });
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/permissions',
      headers: WRITE,
      payload: { moduleId: MODULE_ID, action: 'export', name: 'Exportar' },
    });
    expect(created.statusCode).toBe(201);
    expect(createPermission).toHaveBeenCalledWith(
      { moduleId: MODULE_ID, action: 'export', name: 'Exportar', description: null },
      expect.objectContaining({ actorUserId: PRINCIPAL.userId }),
    );
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.permissions.manage');

    const updated = await server.inject({
      method: 'PATCH',
      url: `/api/v1/permissions/${PERMISSION_ID}`,
      headers: WRITE,
      payload: { isActive: false },
    });
    expect(updated.statusCode).toBe(200);
    const removed = await server.inject({
      method: 'DELETE',
      url: `/api/v1/permissions/${PERMISSION_ID}`,
      headers: WRITE,
    });
    expect(removed.statusCode).toBe(204);
  });

  it('rejects an invalid action, extra fields and empty patches', async () => {
    const { server } = await start();
    for (const payload of [
      { moduleId: MODULE_ID, action: 'Nuevo-Usuario', name: 'x' },
      { moduleId: MODULE_ID, action: 'export', name: 'x', code: 'admin.x' },
    ]) {
      const response = await server.inject({
        method: 'POST',
        url: '/api/v1/permissions',
        headers: WRITE,
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
    const empty = await server.inject({
      method: 'PATCH',
      url: `/api/v1/permissions/${PERMISSION_ID}`,
      headers: WRITE,
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
  });

  it('reads and changes the access of a person with the right permissions', async () => {
    const setUserRoles = vi.fn<PermissionDependencies['setUserRoles']>(() => Promise.resolve());
    const setUserException = vi.fn<PermissionDependencies['setUserException']>(() =>
      Promise.resolve(),
    );
    const removeUserException = vi.fn<PermissionDependencies['removeUserException']>(() =>
      Promise.resolve(),
    );
    const { server, authorizePermission } = await start({
      setUserRoles,
      setUserException,
      removeUserException,
    });

    const view = await server.inject({
      method: 'GET',
      url: `/api/v1/permissions/users/${USER_ID}`,
      headers: SIGNED_IN,
    });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({
      permissions: [{ exception: { effect: 'ALLOW', validFrom: DATE.toISOString() } }],
    });

    const roles = await server.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${USER_ID}/roles`,
      headers: WRITE,
      payload: { roleIds: [] },
    });
    expect(roles.statusCode).toBe(200);
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.roles.assign');

    const exception = await server.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${USER_ID}/exceptions/${PERMISSION_ID}`,
      headers: WRITE,
      payload: { effect: 'DENY', reason: 'Baja temporal', validUntil: '2027-01-01T00:00:00Z' },
    });
    expect(exception.statusCode).toBe(200);
    expect(setUserException).toHaveBeenCalledWith(
      USER_ID,
      PERMISSION_ID,
      { effect: 'DENY', reason: 'Baja temporal', validUntil: new Date('2027-01-01T00:00:00Z') },
      expect.anything(),
    );
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.permissions.assign');

    const removed = await server.inject({
      method: 'DELETE',
      url: `/api/v1/permissions/users/${USER_ID}/exceptions/${PERMISSION_ID}`,
      headers: WRITE,
    });
    expect(removed.statusCode).toBe(200);
    expect(removeUserException).toHaveBeenCalledWith(USER_ID, PERMISSION_ID, expect.anything());

    const bad = await server.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${USER_ID}/exceptions/${PERMISSION_ID}`,
      headers: WRITE,
      payload: { effect: 'MAYBE', reason: 'x' },
    });
    expect(bad.statusCode).toBe(400);
  });
});
