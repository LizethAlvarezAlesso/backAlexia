import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../../src/app.ts';
import type { SecurityGroupDependencies } from '../../../../src/bootstrap/container.ts';
import { csrfTokenFor } from '../../../../src/modules/auth/presentation/session-cookies.ts';
import { AuthorizationError } from '../../../../src/shared/errors/index.ts';
import {
  buildTestApp,
  NO_SECURITY_GROUPS,
  SIGNED_OUT_AUTH,
} from '../../../helpers/build-test-app.ts';

const PRINCIPAL = { userId: 1, sessionId: 2, mustChangePassword: false };
const TOKEN = 'session-token-value';
const SIGNED_IN = { cookie: `__Host-session=${TOKEN}` };
const WRITE = { ...SIGNED_IN, 'x-xsrf-token': csrfTokenFor(TOKEN) };

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(securityGroups: Partial<SecurityGroupDependencies> = {}) {
  app = await buildTestApp({
    dependencies: {
      auth: {
        ...SIGNED_OUT_AUTH,
        authenticateSession: (token) => Promise.resolve(token === TOKEN ? PRINCIPAL : null),
      },
      securityGroups: { ...NO_SECURITY_GROUPS, ...securityGroups },
    },
  });
  return app;
}

describe('/api/v1/security-groups', () => {
  it('requires a session', async () => {
    const server = await start();
    const response = await server.inject({ method: 'GET', url: '/api/v1/security-groups' });
    expect(response.statusCode).toBe(401);
  });

  it('authorizes the action and the specific group before the handler runs', async () => {
    const authorizeGroupAction = vi.fn(() => Promise.reject(new AuthorizationError()));
    const setMemberRoles = vi.fn(() => Promise.resolve());
    const server = await start({ authorizeGroupAction, setMemberRoles });
    const response = await server.inject({
      method: 'PUT',
      url: '/api/v1/security-groups/7/members/9/roles',
      headers: WRITE,
      payload: { roleIds: [3] },
    });
    expect(response.statusCode).toBe(403);
    expect(authorizeGroupAction).toHaveBeenCalledWith(PRINCIPAL.userId, 'administer', 7);
    expect(setMemberRoles).not.toHaveBeenCalled();
  });

  it('maps each route to its action', async () => {
    const authorizeGroupAction = vi.fn(() => Promise.resolve());
    const server = await start({
      authorizeGroupAction,
      addMember: () => Promise.resolve(),
      createMemberAccount: () => Promise.resolve({ userId: 10 }),
      removeMember: () => Promise.resolve(),
      setAdmin: () => Promise.resolve(),
      setCatalog: () => Promise.resolve(),
    });
    const calls: [string, string, object | undefined, string, number | null][] = [
      ['GET', '/api/v1/security-groups', undefined, 'list', null],
      ['PUT', '/api/v1/security-groups/7/members/9', undefined, 'manage', 7],
      [
        'POST',
        '/api/v1/security-groups/7/members/new',
        {
          firstName: 'Ana',
          lastName: 'Ruiz',
          email: 'ana.ruiz@example.com',
          username: 'ana.ruiz',
          temporaryPassword: 'Temporal-2026!',
        },
        'administer',
        7,
      ],
      ['DELETE', '/api/v1/security-groups/7/members/9', undefined, 'administer', 7],
      ['PUT', '/api/v1/security-groups/7/admins/9', {}, 'delegate', 7],
      ['PUT', '/api/v1/security-groups/7/catalog', { roleIds: [], permissionIds: [] }, 'manage', 7],
    ];
    for (const [method, url, payload, action, groupId] of calls) {
      authorizeGroupAction.mockClear();
      const response = await server.inject({
        method: method as 'GET' | 'PUT' | 'POST' | 'DELETE',
        url,
        headers: WRITE,
        ...(payload === undefined ? {} : { payload }),
      });
      expect(response.statusCode).toBeLessThan(300);
      expect(authorizeGroupAction).toHaveBeenCalledWith(PRINCIPAL.userId, action, groupId);
    }
  });

  it('rejects codes the platform would not accept, and unknown fields', async () => {
    const createGroup = vi.fn(() => Promise.resolve(1));
    const server = await start({ authorizeGroupAction: () => Promise.resolve(), createGroup });
    for (const payload of [
      { code: 'Planta Norte', name: 'Planta' },
      { code: 'planta', name: 'Planta', scope: 'tenant-1' },
    ]) {
      const response = await server.inject({
        method: 'POST',
        url: '/api/v1/security-groups',
        headers: WRITE,
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
    expect(createGroup).not.toHaveBeenCalled();
  });
});

describe('every security-group route renders its contract', () => {
  const DATE = new Date('2026-12-16T10:00:00.000Z');
  const capabilities = {
    canManage: true,
    canDelegate: true,
    canAdminister: true,
    canSetDeny: true,
  };
  const group = {
    id: 7,
    code: 'planta_norte',
    name: 'Planta Norte',
    description: null,
    isActive: true,
    createdAt: DATE,
    updatedAt: DATE,
    memberCount: 1,
    adminCount: 1,
    administeredByMe: false,
    capabilities,
  };
  const person = { userId: 9, displayName: 'Ana Test', email: 'ana@example.com', status: 'ACTIVE' };
  const member = { ...person, username: 'ana', addedAt: DATE, roleIds: [3] };
  const permission = {
    id: 4,
    code: 'ops.read',
    name: 'Consultar',
    moduleCode: 'ops',
    moduleName: 'Operaciones',
    modulePath: [{ code: 'ops', name: 'Operaciones' }],
  };
  const role = {
    id: 5,
    code: 'planta_norte.supervisor',
    name: 'Supervisor',
    description: null,
    isActive: true,
    permissionIds: [4],
    userCount: 0,
  };

  it('answers each route with the schema the front reads', async () => {
    const server = await start({
      authorizeGroupAction: () => Promise.resolve(),
      listGroups: () => Promise.resolve({ items: [group], total: 1 }),
      getGroup: () => Promise.resolve(group),
      createGroup: () => Promise.resolve(7),
      updateGroup: () => Promise.resolve(),
      getCatalog: () =>
        Promise.resolve({
          roles: [
            {
              id: 3,
              code: 'lector',
              name: 'Lector',
              isActive: true,
              isCustom: false,
              permissionIds: [4],
            },
          ],
          permissions: [permission],
        }),
      getCatalogOptions: () =>
        Promise.resolve({
          roles: [{ id: 3, code: 'lector', name: 'Lector', isActive: true, permissionIds: [4] }],
          permissions: [permission],
        }),
      setCatalog: () => Promise.resolve(),
      listMembers: () => Promise.resolve({ items: [member], total: 1 }),
      addMember: () => Promise.resolve(),
      removeMember: () => Promise.resolve(),
      listAdmins: () =>
        Promise.resolve({ items: [{ ...person, validFrom: DATE, validUntil: null }], total: 1 }),
      setAdmin: () => Promise.resolve(),
      removeAdmin: () => Promise.resolve(),
      listCustomRoles: () => Promise.resolve([role]),
      createCustomRole: () => Promise.resolve(role),
      updateCustomRole: () => Promise.resolve(role),
      getMemberAccess: () =>
        Promise.resolve({
          member,
          roles: [{ roleId: 3, validFrom: DATE, validUntil: null }],
          exceptions: [
            {
              permissionId: 4,
              effect: 'ALLOW' as const,
              reason: 'Cobertura',
              validFrom: DATE,
              validUntil: DATE,
            },
          ],
        }),
      getMemberPermissions: () =>
        Promise.resolve([
          {
            permissionId: 4,
            effective: true,
            roleIds: [3],
            exception: null,
            grantedOutsideGroup: false,
            blockedOutsideGroup: false,
          },
        ]),
      setMemberRoles: () => Promise.resolve(),
      setMemberException: () => Promise.resolve(),
      removeMemberException: () => Promise.resolve(),
      listGroupAudit: () =>
        Promise.resolve({
          items: [
            {
              id: 1,
              action: 'security_group.created',
              actor: null,
              subject: null,
              createdAt: DATE,
            },
          ],
          total: 1,
        }),
      listMembershipsOf: () =>
        Promise.resolve([
          {
            groupId: 7,
            code: 'planta_norte',
            name: 'Planta Norte',
            isActive: true,
            isDelegatedAdministrator: false,
            roleCount: 1,
            addedAt: DATE,
          },
        ]),
    });
    const base = '/api/v1/security-groups';
    const requests: [string, string, object | undefined, number][] = [
      ['GET', `${base}?sort=memberCount&order=desc&status=ACTIVE`, undefined, 200],
      ['POST', base, { code: 'planta_norte', name: 'Planta Norte' }, 201],
      ['GET', `${base}/7`, undefined, 200],
      ['PATCH', `${base}/7`, { isActive: false }, 200],
      ['GET', `${base}/catalog-options`, undefined, 200],
      ['GET', `${base}/memberships/9`, undefined, 200],
      ['GET', `${base}/7/audit`, undefined, 200],
      ['GET', `${base}/7/catalog`, undefined, 200],
      ['PUT', `${base}/7/catalog`, { roleIds: [3], permissionIds: [4] }, 204],
      ['GET', `${base}/7/members?search=ana`, undefined, 200],
      ['PUT', `${base}/7/members/9`, undefined, 204],
      ['DELETE', `${base}/7/members/9`, undefined, 204],
      ['GET', `${base}/7/admins`, undefined, 200],
      ['PUT', `${base}/7/admins/9`, { validUntil: '2027-01-01T00:00:00.000Z' }, 204],
      ['DELETE', `${base}/7/admins/9`, undefined, 204],
      ['GET', `${base}/7/roles`, undefined, 200],
      [
        'POST',
        `${base}/7/roles`,
        { code: 'supervisor', name: 'Supervisor', permissionIds: [4] },
        201,
      ],
      ['PATCH', `${base}/7/roles/5`, { isActive: false }, 200],
      ['GET', `${base}/7/members/9/access`, undefined, 200],
      ['GET', `${base}/7/members/9/permissions`, undefined, 200],
      ['PUT', `${base}/7/members/9/roles`, { roleIds: [3] }, 204],
      [
        'PUT',
        `${base}/7/members/9/exceptions/4`,
        { effect: 'ALLOW', reason: 'Cobertura', validUntil: '2027-01-01T00:00:00.000Z' },
        204,
      ],
      ['DELETE', `${base}/7/members/9/exceptions/4`, undefined, 204],
    ];
    for (const [method, url, payload, status] of requests) {
      const response = await server.inject({
        method: method as 'GET',
        url,
        headers: WRITE,
        ...(payload === undefined ? {} : { payload }),
      });
      expect(`${method} ${url} ${String(response.statusCode)}`).toBe(
        `${method} ${url} ${String(status)}`,
      );
    }
  });
});
