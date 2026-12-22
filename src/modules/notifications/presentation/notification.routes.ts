import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { EntityId } from '../../../shared/http/entity-id.ts';
import { ProblemDetailsSchema } from '../../../shared/http/problem-details.ts';
import { requirePrincipal, type AuthorizePermission } from '../../auth/index.ts';
import type {
  CountUnread,
  ListInbox,
  MarkAllRead,
  SetReadStatus,
} from '../application/inbox.use-cases.ts';
import type { RegisterDevice, UnregisterDevice } from '../application/device.use-cases.ts';
import { DEVICE_TOKEN_MAX_LENGTH, DEVICE_TOKEN_PATTERN, PUSH_PLATFORMS } from '../domain/push.ts';
import {
  INBOX_MAX_PAGE_SIZE,
  NOTIFICATION_SEVERITIES,
  type InboxItem,
} from '../domain/notification.ts';

/** Own inbox (bell). Granted to every global role by migration 0007; revocable with a DENY. */
export const NOTIFICATIONS_ACCESS_PERMISSION = 'notifications.access';

export const INBOX_STATUSES = ['ALL', 'UNREAD'] as const;

export interface NotificationRoutesOptions {
  readonly listInbox: ListInbox;
  readonly countUnread: CountUnread;
  readonly setReadStatus: SetReadStatus;
  readonly markAllRead: MarkAllRead;
  readonly registerDevice: RegisterDevice;
  readonly unregisterDevice: UnregisterDevice;
  readonly authorizePermission: AuthorizePermission;
}

const NullableString = Type.Union([Type.String(), Type.Null()]);

const NotificationView = Type.Object(
  {
    id: EntityId,
    type: Type.String({ description: 'Code of the notification type, e.g. ROLES_CHANGED.' }),
    severity: Type.Enum([...NOTIFICATION_SEVERITIES]),
    title: Type.String({ description: 'Plain text; never render it as HTML.' }),
    body: Type.String({ description: 'Plain text; never render it as HTML.' }),
    actionKey: Type.Union([Type.String(), Type.Null()], {
      description: 'Screen the frontend may open (mapped by the frontend; never a URL).',
    }),
    entityType: NullableString,
    entityId: Type.Union([EntityId, Type.Null()]),
    publishedAt: Type.String({ format: 'date-time' }),
    readAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  },
  { additionalProperties: false },
);

const InboxQuerystring = Type.Object(
  {
    page: Type.Integer({ minimum: 0, default: 0, description: '0-based page' }),
    pageSize: Type.Integer({ minimum: 1, maximum: INBOX_MAX_PAGE_SIZE, default: 20 }),
    status: Type.Enum([...INBOX_STATUSES], { default: 'ALL' }),
  },
  { additionalProperties: false },
);

const IdParams = Type.Object({ id: EntityId }, { additionalProperties: false });
const ReadStatusBody = Type.Object({ read: Type.Boolean() }, { additionalProperties: false });

const DeviceToken = Type.String({
  minLength: 1,
  maxLength: DEVICE_TOKEN_MAX_LENGTH,
  pattern: DEVICE_TOKEN_PATTERN,
  description: 'FCM registration token of this browser. Sent in the body, never in a URL.',
});
const RegisterDeviceBody = Type.Object(
  { token: DeviceToken, platform: Type.Enum([...PUSH_PLATFORMS]) },
  { additionalProperties: false },
);
const UnregisterDeviceBody = Type.Object({ token: DeviceToken }, { additionalProperties: false });

const errors = { 400: ProblemDetailsSchema, 401: ProblemDetailsSchema, 403: ProblemDetailsSchema };

const toView = (item: InboxItem) => ({
  id: item.id,
  type: item.type,
  severity: item.severity,
  title: item.title,
  body: item.body,
  actionKey: item.actionKey,
  entityType: item.entityType,
  entityId: item.entityId,
  publishedAt: item.publishedAt.toISOString(),
  readAt: item.readAt === null ? null : item.readAt.toISOString(),
});

/**
 * The signed-in person's inbox. The person always comes from the session: no route accepts a
 * user id, and another person's notification answers 404 like a missing one.
 */
export const notificationRoutes: FastifyPluginAsyncTypebox<NotificationRoutesOptions> = async (
  app,
  options,
) => {
  const requireAccess = async (request: FastifyRequest) => {
    await options.authorizePermission(requirePrincipal(request), NOTIFICATIONS_ACCESS_PERMISSION);
  };
  const userOf = (request: FastifyRequest) => requirePrincipal(request).userId;

  app.get(
    '',
    {
      schema: {
        tags: ['notifications'],
        summary: 'List my notifications',
        description: `Newest first; expired ones are left out. Requires "${NOTIFICATIONS_ACCESS_PERMISSION}".`,
        querystring: InboxQuerystring,
        response: {
          200: Type.Object(
            { items: Type.Array(NotificationView), total: Type.Integer({ minimum: 0 }) },
            { additionalProperties: false },
          ),
          ...errors,
        },
      },
      preHandler: requireAccess,
    },
    async (request) => {
      const page = await options.listInbox({
        userId: userOf(request),
        page: request.query.page,
        pageSize: request.query.pageSize,
        unreadOnly: request.query.status === 'UNREAD',
      });
      return { total: page.total, items: page.items.map(toView) };
    },
  );

  app.get(
    '/unread-count',
    {
      schema: {
        tags: ['notifications'],
        summary: 'Count my unread notifications',
        description: `Cheap enough to poll (TanStack Query refetchInterval). Requires "${NOTIFICATIONS_ACCESS_PERMISSION}".`,
        response: {
          200: Type.Object(
            { unread: Type.Integer({ minimum: 0 }) },
            { additionalProperties: false },
          ),
          ...errors,
        },
      },
      preHandler: requireAccess,
    },
    async (request) => ({ unread: await options.countUnread(userOf(request)) }),
  );

  app.put(
    '/:id/read-status',
    {
      schema: {
        tags: ['notifications'],
        summary: 'Mark one of my notifications as read or unread',
        description: `Idempotent: marking as read twice keeps the first read time. Another person's notification answers 404. Requires "${NOTIFICATIONS_ACCESS_PERMISSION}".`,
        params: IdParams,
        body: ReadStatusBody,
        response: { 204: Type.Null(), ...errors, 404: ProblemDetailsSchema },
      },
      preHandler: requireAccess,
    },
    async (request, reply) => {
      await options.setReadStatus(userOf(request), request.params.id, request.body.read);
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/mark-all-read',
    {
      schema: {
        tags: ['notifications'],
        summary: 'Mark all my notifications as read',
        description: `Requires "${NOTIFICATIONS_ACCESS_PERMISSION}".`,
        response: { 204: Type.Null(), ...errors },
      },
      preHandler: requireAccess,
    },
    async (request, reply) => {
      await options.markAllRead(userOf(request));
      return reply.code(204).send(null);
    },
  );

  // Push (ADR-020): the device belongs to the session user and to this session.
  const ownerOf = (request: FastifyRequest) => {
    const { userId, sessionId } = requirePrincipal(request);
    return { userId, sessionId };
  };

  app.put(
    '/devices',
    {
      schema: {
        tags: ['notifications'],
        summary: 'Register this browser for push notifications',
        description: `Idempotent; refreshes the token. The device receives push only while this session is open. Requires "${NOTIFICATIONS_ACCESS_PERMISSION}".`,
        body: RegisterDeviceBody,
        response: { 204: Type.Null(), ...errors },
      },
      preHandler: requireAccess,
    },
    async (request, reply) => {
      await options.registerDevice(ownerOf(request), {
        token: request.body.token,
        platform: request.body.platform,
        userAgent: request.headers['user-agent'],
      });
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/devices/unregister',
    {
      schema: {
        tags: ['notifications'],
        summary: 'Stop push notifications on this browser',
        description: `Answers 204 whether or not the token was registered by the caller. Requires "${NOTIFICATIONS_ACCESS_PERMISSION}".`,
        body: UnregisterDeviceBody,
        response: { 204: Type.Null(), ...errors },
      },
      preHandler: requireAccess,
    },
    async (request, reply) => {
      await options.unregisterDevice(ownerOf(request), request.body.token);
      return reply.code(204).send(null);
    },
  );
};
