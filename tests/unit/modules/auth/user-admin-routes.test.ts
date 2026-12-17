import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../../src/app.ts';
import type { UserAdministrationHandlers, UserDetail } from '../../../../src/modules/auth/index.ts';
import { csrfTokenFor } from '../../../../src/modules/auth/presentation/session-cookies.ts';
import {
  buildTestApp,
  NO_USER_ADMINISTRATION,
  SIGNED_OUT_AUTH,
} from '../../../helpers/build-test-app.ts';

const TOKEN = 'session-token-value';
const SIGNED_IN = { cookie: `__Host-session=${TOKEN}` };
const WRITE = { ...SIGNED_IN, 'x-xsrf-token': csrfTokenFor(TOKEN) };
const USER_ID = 3;
const DATE = new Date('2026-12-16T10:00:00.000Z');
const PRINCIPAL = {
  userId: 1,
  sessionId: 2,
  mustChangePassword: false,
};

const DETAIL: UserDetail = {
  id: USER_ID,
  username: 'lperez',
  email: 'luis@example.com',
  firstName: 'Luis',
  lastName: 'Pérez',
  status: 'ACTIVE',
  emailVerified: false,
  mustChangePassword: true,
  lastLoginAt: null,
  createdAt: DATE,
  updatedAt: DATE,
  roles: [],
  activeSessions: 0,
};

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(
  users: Partial<UserAdministrationHandlers> = {},
  principal = PRINCIPAL,
  changeOwnPassword = vi.fn(() => Promise.resolve()),
) {
  const authorizePermission = vi.fn(() => Promise.resolve());
  app = await buildTestApp({
    dependencies: {
      auth: {
        ...SIGNED_OUT_AUTH,
        authenticateSession: (token) => Promise.resolve(token === TOKEN ? principal : null),
        authorizePermission,
        getCurrentUser: () => Promise.resolve({ user: { ...DETAIL }, roles: [], permissions: [] }),
        changeOwnPassword,
      },
      users: { ...NO_USER_ADMINISTRATION, getUser: () => Promise.resolve(DETAIL), ...users },
    },
  });
  return { server: app, authorizePermission, changeOwnPassword };
}

describe('/api/v1/users administration', () => {
  it('reads one user with the read permission', async () => {
    const { server, authorizePermission } = await start();
    const response = await server.inject({
      method: 'GET',
      url: `/api/v1/users/${USER_ID}`,
      headers: SIGNED_IN,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ username: 'lperez', mustChangePassword: true });
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.users.read');
  });

  it('maps each action to its own permission', async () => {
    const { server, authorizePermission } = await start({
      createUser: () => Promise.resolve(DETAIL),
      updateUser: () => Promise.resolve(DETAIL),
      setUserStatus: () => Promise.resolve(DETAIL),
      resetUserPassword: () => Promise.resolve(DETAIL),
      revokeUserSessions: () => Promise.resolve(3),
      deleteUser: () => Promise.resolve(),
    });
    const calls: [string, string, object | undefined, number, string][] = [
      [
        'POST',
        '/api/v1/users',
        {
          firstName: 'Luis',
          lastName: 'Pérez',
          email: 'luis@example.com',
          username: 'lperez',
          temporaryPassword: 'temporal segura 2026',
        },
        201,
        'admin.users.create',
      ],
      ['PATCH', `/api/v1/users/${USER_ID}`, { firstName: 'Luis' }, 200, 'admin.users.update'],
      [
        'PUT',
        `/api/v1/users/${USER_ID}/status`,
        { status: 'SUSPENDED' },
        200,
        'admin.users.suspend',
      ],
      [
        'PUT',
        `/api/v1/users/${USER_ID}/password`,
        { temporaryPassword: 'temporal segura 2026' },
        200,
        'admin.users.update',
      ],
      [
        'POST',
        `/api/v1/users/${USER_ID}/revoke-sessions`,
        undefined,
        200,
        'admin.users.revoke_sessions',
      ],
      ['DELETE', `/api/v1/users/${USER_ID}`, undefined, 204, 'admin.users.delete'],
    ];
    for (const [method, url, payload, status, permission] of calls) {
      const response = await server.inject({
        method: method as 'POST',
        url,
        headers: WRITE,
        ...(payload === undefined ? {} : { payload }),
      });
      expect(response.statusCode, `${method} ${url}`).toBe(status);
      expect(authorizePermission).toHaveBeenLastCalledWith(PRINCIPAL, permission);
    }
  });

  it('rejects DELETED as a settable status, extra fields and short temporary passwords', async () => {
    const { server } = await start();
    for (const [url, method, payload] of [
      [`/api/v1/users/${USER_ID}/status`, 'PUT', { status: 'DELETED' }],
      [`/api/v1/users/${USER_ID}`, 'PATCH', { status: 'ACTIVE' }],
      [`/api/v1/users/${USER_ID}/password`, 'PUT', { temporaryPassword: 'corta' }],
    ] as const) {
      const response = await server.inject({ method, url, headers: WRITE, payload });
      expect(response.statusCode, url).toBe(400);
    }
  });
});

describe('temporary passwords', () => {
  const pending = { ...PRINCIPAL, mustChangePassword: true };

  it('blocks everything but /auth/me, /auth/logout and /auth/password', async () => {
    const { server, changeOwnPassword } = await start({}, pending);
    const blocked = await server.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: SIGNED_IN,
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({ code: 'PASSWORD_CHANGE_REQUIRED' });

    const me = await server.inject({ method: 'GET', url: '/api/v1/auth/me', headers: SIGNED_IN });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ mustChangePassword: true });

    const changed = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/password',
      headers: WRITE,
      payload: { currentPassword: 'temporal segura 2026', newPassword: 'mi clave nueva 2026' },
    });
    expect(changed.statusCode).toBe(204);
    expect(changeOwnPassword).toHaveBeenCalledWith(
      pending,
      expect.objectContaining({ newPassword: 'mi clave nueva 2026' }),
    );
  });
});
