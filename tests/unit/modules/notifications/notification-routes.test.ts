import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../../../../src/app.ts';
import type { NotificationDependencies } from '../../../../src/bootstrap/container.ts';
import { csrfTokenFor } from '../../../../src/modules/auth/presentation/session-cookies.ts';
import { NOTIFICATIONS_ACCESS_PERMISSION } from '../../../../src/modules/notifications/index.ts';
import { AuthorizationError, ResourceNotFoundError } from '../../../../src/shared/errors/index.ts';
import { buildTestApp, EMPTY_INBOX, SIGNED_OUT_AUTH } from '../../../helpers/build-test-app.ts';

const USER_ID = 7;
const PRINCIPAL = { userId: USER_ID, sessionId: 2, mustChangePassword: false };
const TOKEN = 'session-token-value';
const SIGNED_IN = { cookie: `__Host-session=${TOKEN}` };
const WRITE = { ...SIGNED_IN, 'x-xsrf-token': csrfTokenFor(TOKEN) };
const DATE = new Date('2026-12-22T10:00:00.000Z');

const ITEM = {
  id: 11,
  type: 'ROLES_CHANGED',
  severity: 'INFO' as const,
  title: 'Tus roles cambiaron',
  body: 'Roles vigentes: Soporte.',
  actionKey: null,
  entityType: 'auth.user',
  entityId: USER_ID,
  publishedAt: DATE,
  readAt: null,
};

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(
  notifications: Partial<NotificationDependencies> = {},
  authorizePermission = vi.fn(() => Promise.resolve()),
) {
  app = await buildTestApp({
    dependencies: {
      auth: {
        ...SIGNED_OUT_AUTH,
        authenticateSession: (token) => Promise.resolve(token === TOKEN ? PRINCIPAL : null),
        authorizePermission,
      },
      notifications: { ...EMPTY_INBOX, ...notifications },
    },
  });
  return { server: app, authorizePermission };
}

describe('/api/v1/notifications', () => {
  it('requires a session', async () => {
    const { server } = await start();
    const response = await server.inject({ method: 'GET', url: '/api/v1/notifications' });
    expect(response.statusCode).toBe(401);
  });

  it('requires the inbox permission', async () => {
    const { server, authorizePermission } = await start(
      {},
      vi.fn(() => Promise.reject(new AuthorizationError())),
    );
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/notifications/unread-count',
      headers: SIGNED_IN,
    });
    expect(response.statusCode).toBe(403);
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, NOTIFICATIONS_ACCESS_PERMISSION);
  });

  it('lists the session user inbox, never another user, with the documented shape', async () => {
    const listInbox = vi.fn(() => Promise.resolve({ items: [ITEM], total: 1 }));
    const { server } = await start({ listInbox });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/notifications?page=1&pageSize=5&status=UNREAD',
      headers: SIGNED_IN,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      total: 1,
      items: [{ ...ITEM, publishedAt: DATE.toISOString() }],
    });
    expect(listInbox).toHaveBeenCalledWith({
      userId: USER_ID,
      page: 1,
      pageSize: 5,
      unreadOnly: true,
    });
  });

  it('defaults to the first page of everything and rejects unknown parameters', async () => {
    const listInbox = vi.fn(() => Promise.resolve({ items: [], total: 0 }));
    const { server } = await start({ listInbox });
    await server.inject({ method: 'GET', url: '/api/v1/notifications', headers: SIGNED_IN });
    expect(listInbox).toHaveBeenCalledWith({
      userId: USER_ID,
      page: 0,
      pageSize: 20,
      unreadOnly: false,
    });
    for (const query of ['pageSize=51', 'status=READ', 'userId=8']) {
      const response = await server.inject({
        method: 'GET',
        url: `/api/v1/notifications?${query}`,
        headers: SIGNED_IN,
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it('counts unread notifications', async () => {
    const countUnread = vi.fn(() => Promise.resolve(3));
    const { server } = await start({ countUnread });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/notifications/unread-count',
      headers: SIGNED_IN,
    });
    expect(response.json()).toEqual({ unread: 3 });
    expect(countUnread).toHaveBeenCalledWith(USER_ID);
  });

  it('marks one notification read or unread for the session user', async () => {
    const setReadStatus = vi.fn(() => Promise.resolve());
    const { server } = await start({ setReadStatus });
    const response = await server.inject({
      method: 'PUT',
      url: '/api/v1/notifications/11/read-status',
      headers: WRITE,
      payload: { read: false },
    });
    expect(response.statusCode).toBe(204);
    expect(setReadStatus).toHaveBeenCalledWith(USER_ID, 11, false);
  });

  it('answers 404 for a notification outside the inbox', async () => {
    const { server } = await start({
      setReadStatus: () =>
        Promise.reject(
          new ResourceNotFoundError('NOTIFICATION_NOT_FOUND', 'The notification was not found.'),
        ),
    });
    const response = await server.inject({
      method: 'PUT',
      url: '/api/v1/notifications/99/read-status',
      headers: WRITE,
      payload: { read: true },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'NOTIFICATION_NOT_FOUND' });
  });

  it('requires the CSRF token and a valid body to change the read state', async () => {
    const { server } = await start({ setReadStatus: vi.fn(() => Promise.resolve()) });
    const withoutCsrf = await server.inject({
      method: 'PUT',
      url: '/api/v1/notifications/11/read-status',
      headers: SIGNED_IN,
      payload: { read: true },
    });
    expect(withoutCsrf.statusCode).toBe(403);
    const badBody = await server.inject({
      method: 'PUT',
      url: '/api/v1/notifications/11/read-status',
      headers: WRITE,
      payload: { read: true, userId: 8 },
    });
    expect(badBody.statusCode).toBe(400);
  });

  it('marks everything read', async () => {
    const markAllRead = vi.fn(() => Promise.resolve(4));
    const { server } = await start({ markAllRead });
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/notifications/mark-all-read',
      headers: WRITE,
    });
    expect(response.statusCode).toBe(204);
    expect(markAllRead).toHaveBeenCalledWith(USER_ID);
  });
});

describe('/api/v1/notifications/devices', () => {
  const TOKEN_VALUE = 'fcm:APA91b_token-value.1';

  it('registers this browser for the session user and session, with its User-Agent', async () => {
    const registerDevice = vi.fn(() => Promise.resolve());
    const { server, authorizePermission } = await start({ registerDevice });
    const response = await server.inject({
      method: 'PUT',
      url: '/api/v1/notifications/devices',
      headers: { ...WRITE, 'user-agent': 'curl/8.0' },
      payload: { token: TOKEN_VALUE, platform: 'WEB' },
    });
    expect(response.statusCode).toBe(204);
    expect(authorizePermission).toHaveBeenCalledWith(PRINCIPAL, NOTIFICATIONS_ACCESS_PERMISSION);
    expect(registerDevice).toHaveBeenCalledWith(
      { userId: USER_ID, sessionId: 2 },
      { token: TOKEN_VALUE, platform: 'WEB', userAgent: 'curl/8.0' },
    );
  });

  it('rejects malformed tokens, unknown platforms and extra fields', async () => {
    const { server } = await start({ registerDevice: vi.fn(() => Promise.resolve()) });
    for (const payload of [
      { token: 'has spaces', platform: 'WEB' },
      { token: TOKEN_VALUE, platform: 'IOS' },
      { token: TOKEN_VALUE, platform: 'WEB', userId: 8 },
      { token: 'x'.repeat(4097), platform: 'WEB' },
    ]) {
      const response = await server.inject({
        method: 'PUT',
        url: '/api/v1/notifications/devices',
        headers: WRITE,
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it('unregisters through the body (never the URL) and requires the CSRF token', async () => {
    const unregisterDevice = vi.fn(() => Promise.resolve());
    const { server } = await start({ unregisterDevice });
    const withoutCsrf = await server.inject({
      method: 'POST',
      url: '/api/v1/notifications/devices/unregister',
      headers: SIGNED_IN,
      payload: { token: TOKEN_VALUE },
    });
    expect(withoutCsrf.statusCode).toBe(403);
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/notifications/devices/unregister',
      headers: WRITE,
      payload: { token: TOKEN_VALUE },
    });
    expect(response.statusCode).toBe(204);
    expect(unregisterDevice).toHaveBeenCalledWith({ userId: USER_ID, sessionId: 2 }, TOKEN_VALUE);
  });
});
