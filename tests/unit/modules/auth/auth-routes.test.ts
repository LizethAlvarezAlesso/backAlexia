import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../../src/app.ts';
import type { AuthDependencies } from '../../../../src/bootstrap/container.ts';
import { AuthenticationError, AuthorizationError } from '../../../../src/shared/errors/index.ts';
import { csrfTokenFor } from '../../../../src/modules/auth/presentation/session-cookies.ts';
import { buildTestApp, SIGNED_OUT_AUTH } from '../../../helpers/build-test-app.ts';

const USER = {
  id: 1,
  username: 'ana',
  email: 'ana@example.com',
  firstName: 'Ana',
  lastName: 'López',
  status: 'ACTIVE' as const,
  emailVerified: true,
};
const PRINCIPAL = {
  userId: USER.id,
  sessionId: 2,
  mustChangePassword: false,
};
const TOKEN = 'session-token-value';
const SESSION_COOKIE = `__Host-session=${TOKEN}`;

let app: App | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(auth: Partial<AuthDependencies> = {}) {
  app = await buildTestApp({ dependencies: { auth: { ...SIGNED_OUT_AUTH, ...auth } } });
  return app;
}

const signedIn: Partial<AuthDependencies> = {
  authenticateSession: (token) => Promise.resolve(token === TOKEN ? PRINCIPAL : null),
};

describe('POST /api/v1/auth/login', () => {
  const login = vi.fn<AuthDependencies['loginWithPassword']>(() =>
    Promise.resolve({
      sessionToken: TOKEN,
      expiresAt: new Date('2026-12-15T11:00:00.000Z'),
      user: USER,
      roles: ['Administrador'],
      permissions: ['admin.users.read'],
      mustChangePassword: false,
    }),
  );

  it('is public and sets the HttpOnly session cookie and the CSRF cookie', async () => {
    const server = await start({ loginWithPassword: login });
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { 'user-agent': 'vitest' },
      payload: { email: 'ana@example.com', password: 'secret password', rememberMe: true },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      user: {
        id: USER.id,
        username: 'ana',
        email: 'ana@example.com',
        firstName: 'Ana',
        lastName: 'López',
        emailVerified: true,
      },
      roles: ['Administrador'],
      permissions: ['admin.users.read'],
      mustChangePassword: false,
    });
    expect(login).toHaveBeenCalledWith({
      login: 'ana@example.com',
      password: 'secret password',
      ipAddress: '127.0.0.1',
      userAgent: 'vitest',
    });

    const cookies = response.cookies;
    const session = cookies.find((cookie) => cookie.name === '__Host-session');
    const csrf = cookies.find((cookie) => cookie.name === 'XSRF-TOKEN');
    expect(session).toMatchObject({ value: TOKEN, httpOnly: true, secure: true, path: '/' });
    expect(session?.sameSite).toBe('Lax');
    expect(session?.expires).toEqual(new Date('2026-12-15T11:00:00.000Z'));
    expect(csrf).toMatchObject({ value: csrfTokenFor(TOKEN), secure: true, path: '/' });
    expect(csrf?.httpOnly).toBeUndefined();
    expect(response.body).not.toContain(TOKEN);
  });

  it('uses a browser-session cookie without "remember me"', async () => {
    const server = await start({ loginWithPassword: login });
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'ana', password: 'secret password' },
    });
    expect(response.cookies.find((cookie) => cookie.name === '__Host-session')?.expires).toBe(
      undefined,
    );
  });

  it('rejects unknown fields and renders failures as Problem Details', async () => {
    const server = await start({
      loginWithPassword: () => Promise.reject(new AuthenticationError('INVALID_CREDENTIALS')),
    });
    const extra = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'a', password: 'b', role: 'admin' },
    });
    expect(extra.statusCode).toBe(400);

    const wrong = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'a', password: 'b' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.headers['content-type']).toContain('application/problem+json');
    expect(wrong.json()).toMatchObject({ code: 'INVALID_CREDENTIALS' });
  });
});

describe('guarded routes', () => {
  it('deny by default: no cookie, unknown session', async () => {
    const server = await start(signedIn);

    const none = await server.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(none.statusCode).toBe(401);
    expect(none.json()).toMatchObject({ code: 'AUTHENTICATION_REQUIRED' });

    const stale = await server.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: '__Host-session=revoked' },
    });
    expect(stale.json()).toMatchObject({ code: 'SESSION_EXPIRED' });

    const unknownRoute = await server.inject({ method: 'GET', url: '/api/v1/does-not-exist' });
    // Unknown routes are answered by the root 404 handler; it reveals no data.
    expect(unknownRoute.statusCode).toBe(404);
  });

  it('GET /auth/me returns the session user and permissions', async () => {
    const server = await start({
      ...signedIn,
      getCurrentUser: () =>
        Promise.resolve({
          user: USER,
          roles: ['Administrador'],
          permissions: ['admin.users.read'],
        }),
    });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: SESSION_COOKIE },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      user: { id: USER.id },
      permissions: ['admin.users.read'],
    });
  });

  it('GET /auth/me is 401 when the user is gone or inactive', async () => {
    const server = await start(signedIn);
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: SESSION_COOKIE },
    });
    expect(response.statusCode).toBe(401);
  });

  it('POST /auth/logout requires the session-bound CSRF token', async () => {
    const logout = vi.fn(() => Promise.resolve());
    const server = await start({ ...signedIn, logout });

    const withoutToken = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: SESSION_COOKIE },
    });
    expect(withoutToken.statusCode).toBe(403);
    expect(withoutToken.json()).toMatchObject({ code: 'CSRF_TOKEN_INVALID' });

    const forged = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: SESSION_COOKIE, 'x-xsrf-token': csrfTokenFor('another-session') },
    });
    expect(forged.statusCode).toBe(403);
    expect(logout).not.toHaveBeenCalled();

    const valid = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: SESSION_COOKIE, 'x-xsrf-token': csrfTokenFor(TOKEN) },
    });
    expect(valid.statusCode).toBe(204);
    expect(logout).toHaveBeenCalledWith(PRINCIPAL, {
      ipAddress: '127.0.0.1',
      userAgent: 'lightMyRequest',
    });
    const cleared = valid.cookies.find((cookie) => cookie.name === '__Host-session');
    expect(cleared?.value).toBe('');
  });
});

describe('GET /api/v1/users', () => {
  const listUsers = vi.fn<AuthDependencies['listUsers']>(() =>
    Promise.resolve({
      total: 1,
      items: [
        {
          ...USER,
          lastLoginAt: null,
          createdAt: new Date('2026-12-15T08:00:00.000Z'),
          roles: ['Administrador'],
        },
      ],
    }),
  );

  it('checks the permission before listing', async () => {
    const server = await start({
      ...signedIn,
      listUsers,
      authorizePermission: () => Promise.reject(new AuthorizationError()),
    });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: SESSION_COOKIE },
    });
    expect(response.statusCode).toBe(403);
    expect(listUsers).not.toHaveBeenCalled();
  });

  it('records the denied attempt apart from the operation, without sensitive data', async () => {
    const record = vi.fn(() => Promise.resolve());
    const server = await start({
      ...signedIn,
      listUsers,
      authorizePermission: () => Promise.reject(new AuthorizationError()),
      accessDenials: { record },
    });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/users?search=secret',
      headers: { cookie: SESSION_COOKIE, 'x-request-id': '7b0f1c1e-3c55-4d7e-9a6b-1f2e3d4c5b6a' },
    });
    expect(response.statusCode).toBe(403);
    expect(record).toHaveBeenCalledWith({
      userId: PRINCIPAL.userId,
      code: 'ACCESS_DENIED',
      method: 'GET',
      route: '/api/v1/users',
      ipAddress: expect.any(String) as unknown,
      requestId: expect.any(String) as unknown,
    });
  });

  it('still answers 403 when the denial cannot be recorded', async () => {
    const server = await start({
      ...signedIn,
      listUsers,
      authorizePermission: () => Promise.reject(new AuthorizationError()),
      accessDenials: { record: () => Promise.reject(new Error('database down')) },
    });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: SESSION_COOKIE },
    });
    expect(response.statusCode).toBe(403);
  });

  it('does not record requests of signed-out people', async () => {
    const record = vi.fn(() => Promise.resolve());
    const server = await start({ listUsers, accessDenials: { record } });
    const response = await server.inject({ method: 'GET', url: '/api/v1/users' });
    expect(response.statusCode).toBe(401);
    expect(record).not.toHaveBeenCalled();
  });

  it('returns { items, total } with 0-based paging', async () => {
    const authorizePermission = vi.fn(() => Promise.resolve());
    const server = await start({ ...signedIn, listUsers, authorizePermission });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/users?page=1&pageSize=10&search=ana&status=ACTIVE&sort=lastLoginAt&order=desc',
      headers: { cookie: SESSION_COOKIE },
    });

    expect(response.statusCode).toBe(200);
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, 'admin.users.read');
    expect(listUsers).toHaveBeenCalledWith({
      page: 1,
      pageSize: 10,
      search: 'ana',
      status: 'ACTIVE',
      sort: { field: 'lastLoginAt', direction: 'desc' },
    });
    expect(response.json()).toEqual({
      total: 1,
      items: [
        {
          id: USER.id,
          username: 'ana',
          email: 'ana@example.com',
          firstName: 'Ana',
          lastName: 'López',
          status: 'ACTIVE',
          emailVerified: true,
          lastLoginAt: null,
          createdAt: '2026-12-15T08:00:00.000Z',
          roles: ['Administrador'],
        },
      ],
    });
  });
});
