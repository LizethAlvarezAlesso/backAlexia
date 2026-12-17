import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { ProblemDetailsSchema } from '../../../shared/http/problem-details.ts';
import type { AuthorizePermission } from '../application/authorization.use-cases.ts';
import { USER_LIST_MAX_PAGE_SIZE, type ListUsers } from '../application/list-users.use-case.ts';
import type { ChangeContext, UserDetail } from '../application/ports/user-admin-ports.ts';
import type {
  CreateUser,
  DeleteUser,
  GetUser,
  ResetUserPassword,
  RevokeUserSessions,
  SetUserStatus,
  UpdateUser,
} from '../application/user-admin.use-cases.ts';
import { ROLES_ASSIGN_PERMISSION_CODE } from '../application/user-admin.use-cases.ts';
import {
  EMAIL_MAX_LENGTH,
  LISTED_STATUSES,
  MANAGEABLE_STATUSES,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  USER_NAME_MAX_LENGTH,
  USER_STATUSES,
} from '../domain/user-account.ts';
import { requirePrincipal } from './auth-guard.plugin.ts';
import { EntityId } from '../../../shared/http/entity-id.ts';

/** Permissions of the users module (`admin.users.<action>`). */
export const USERS_READ_PERMISSION = 'admin.users.read';
export const USERS_CREATE_PERMISSION = 'admin.users.create';
/** Also resets the password to a temporary one. */
export const USERS_UPDATE_PERMISSION = 'admin.users.update';
/** Suspend, deactivate and reactivate. */
export const USERS_SUSPEND_PERMISSION = 'admin.users.suspend';
export const USERS_REVOKE_SESSIONS_PERMISSION = 'admin.users.revoke_sessions';
/** Logical deletion (status DELETED). */
export const USERS_DELETE_PERMISSION = 'admin.users.delete';

export interface UserAdministrationHandlers {
  readonly getUser: GetUser;
  readonly createUser: CreateUser;
  readonly updateUser: UpdateUser;
  readonly setUserStatus: SetUserStatus;
  readonly resetUserPassword: ResetUserPassword;
  readonly revokeUserSessions: RevokeUserSessions;
  readonly deleteUser: DeleteUser;
}

export interface UsersRoutesOptions extends UserAdministrationHandlers {
  readonly listUsers: ListUsers;
  readonly authorizePermission: AuthorizePermission;
}

const DateTime = Type.String({ format: 'date-time' });
const UserStatusSchema = Type.Enum([...USER_STATUSES]);
const Username = Type.String({ minLength: 3, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$' });
const Email = Type.String({ minLength: 3, maxLength: EMAIL_MAX_LENGTH, format: 'email' });
const PersonName = Type.String({ minLength: 1, maxLength: USER_NAME_MAX_LENGTH });
const Password = Type.String({
  minLength: PASSWORD_MIN_LENGTH,
  maxLength: PASSWORD_MAX_LENGTH * 4,
  description: `Temporary: the person must replace it at their first sign-in. ${PASSWORD_MIN_LENGTH}+ characters.`,
});

const UserListQuerystring = Type.Object(
  {
    page: Type.Integer({ minimum: 0, default: 0, description: '0-based page' }),
    pageSize: Type.Integer({ minimum: 1, maximum: USER_LIST_MAX_PAGE_SIZE, default: 20 }),
    search: Type.Optional(Type.String({ maxLength: 100 })),
    status: Type.Optional(Type.Enum([...LISTED_STATUSES])),
    sort: Type.Union([Type.Literal('name'), Type.Literal('lastLoginAt')], { default: 'name' }),
    order: Type.Union([Type.Literal('asc'), Type.Literal('desc')], { default: 'asc' }),
  },
  { additionalProperties: false },
);

const UserListItem = Type.Object(
  {
    id: EntityId,
    username: Type.String(),
    email: Type.String(),
    firstName: Type.String(),
    lastName: Type.String(),
    status: UserStatusSchema,
    emailVerified: Type.Boolean(),
    lastLoginAt: Type.Union([DateTime, Type.Null()]),
    createdAt: DateTime,
    roles: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

const UserListResponse = Type.Object(
  { items: Type.Array(UserListItem), total: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

const UserDetailView = Type.Object(
  {
    ...UserListItem.properties,
    mustChangePassword: Type.Boolean(),
    updatedAt: DateTime,
    activeSessions: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const IdParams = Type.Object({ id: EntityId }, { additionalProperties: false });

const CreateBody = Type.Object(
  {
    firstName: PersonName,
    lastName: PersonName,
    email: Email,
    username: Username,
    temporaryPassword: Password,
    roleIds: Type.Optional(Type.Array(EntityId, { maxItems: 20, uniqueItems: true })),
  },
  { additionalProperties: false },
);
const UpdateBody = Type.Object(
  {
    firstName: Type.Optional(PersonName),
    lastName: Type.Optional(PersonName),
    email: Type.Optional(Email),
    username: Type.Optional(Username),
  },
  { additionalProperties: false, minProperties: 1 },
);
const StatusBody = Type.Object(
  { status: Type.Enum([...MANAGEABLE_STATUSES]) },
  { additionalProperties: false },
);
const PasswordBody = Type.Object({ temporaryPassword: Password }, { additionalProperties: false });

const errors = { 400: ProblemDetailsSchema, 401: ProblemDetailsSchema, 403: ProblemDetailsSchema };
const writeErrors = { ...errors, 404: ProblemDetailsSchema, 409: ProblemDetailsSchema };

const toDetailView = (user: UserDetail) => ({
  id: user.id,
  username: user.username,
  email: user.email,
  firstName: user.firstName,
  lastName: user.lastName,
  status: user.status,
  emailVerified: user.emailVerified,
  lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
  createdAt: user.createdAt.toISOString(),
  roles: [...user.roles],
  mustChangePassword: user.mustChangePassword,
  updatedAt: user.updatedAt.toISOString(),
  activeSessions: user.activeSessions,
});

function changeContext(request: FastifyRequest): ChangeContext {
  return {
    actorUserId: requirePrincipal(request).userId,
    requestId: request.id,
    ipAddress: request.ip,
  };
}

/**
 * User administration. Each endpoint checks its own permission in preHandler; the use cases add
 * the rules about the specific person (not yourself, not someone with more access, not the last
 * administrator). Deletion is logical: the user gets status DELETED.
 */
export const usersRoutes: FastifyPluginAsyncTypebox<UsersRoutesOptions> = async (app, options) => {
  const require = (permission: string) => async (request: FastifyRequest) => {
    await options.authorizePermission(requirePrincipal(request), permission);
  };

  app.get(
    '',
    {
      schema: {
        tags: ['users'],
        summary: 'List users',
        description: `Paginated, searchable list; deleted users are never listed. Requires "${USERS_READ_PERMISSION}".`,
        querystring: UserListQuerystring,
        response: { 200: UserListResponse, ...errors },
      },
      preHandler: require(USERS_READ_PERMISSION),
    },
    async (request) => {
      const result = await options.listUsers({
        page: request.query.page,
        pageSize: request.query.pageSize,
        search: request.query.search ?? null,
        status: request.query.status ?? null,
        sort: { field: request.query.sort, direction: request.query.order },
      });
      return {
        total: result.total,
        items: result.items.map((user) => ({
          id: user.id,
          username: user.username,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          status: user.status,
          emailVerified: user.emailVerified,
          lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
          createdAt: user.createdAt.toISOString(),
          roles: [...user.roles],
        })),
      };
    },
  );

  app.get(
    '/:id',
    {
      schema: {
        tags: ['users'],
        summary: 'Get a user',
        description: `404 for deleted users. Requires "${USERS_READ_PERMISSION}".`,
        params: IdParams,
        response: { 200: UserDetailView, ...errors, 404: ProblemDetailsSchema },
      },
      preHandler: require(USERS_READ_PERMISSION),
    },
    async (request) => toDetailView(await options.getUser(request.params.id)),
  );

  app.post(
    '',
    {
      schema: {
        tags: ['users'],
        summary: 'Create a user',
        description: `Starts ACTIVE, with a temporary password to replace at the first sign-in. Optional \`roleIds\`: active roles whose permissions you hold, which also requires "${ROLES_ASSIGN_PERMISSION_CODE}"; the user and roles are saved together or not at all. Requires "${USERS_CREATE_PERMISSION}".`,
        body: CreateBody,
        response: { 201: UserDetailView, ...writeErrors },
      },
      preHandler: require(USERS_CREATE_PERMISSION),
    },
    async (request, reply) =>
      reply
        .code(201)
        .send(toDetailView(await options.createUser(request.body, changeContext(request)))),
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['users'],
        summary: 'Update a user',
        description: `Name, email and username. Changing the email clears its verification. Requires "${USERS_UPDATE_PERMISSION}".`,
        params: IdParams,
        body: UpdateBody,
        response: { 200: UserDetailView, ...writeErrors },
      },
      preHandler: require(USERS_UPDATE_PERMISSION),
    },
    async (request) =>
      toDetailView(
        await options.updateUser(request.params.id, request.body, changeContext(request)),
      ),
  );

  app.put(
    '/:id/status',
    {
      schema: {
        tags: ['users'],
        summary: 'Suspend, deactivate or reactivate a user',
        description: `Leaving ACTIVE closes every session. Never your own account; the last administrator stays active. Requires "${USERS_SUSPEND_PERMISSION}".`,
        params: IdParams,
        body: StatusBody,
        response: { 200: UserDetailView, ...writeErrors },
      },
      preHandler: require(USERS_SUSPEND_PERMISSION),
    },
    async (request) =>
      toDetailView(
        await options.setUserStatus(request.params.id, request.body.status, changeContext(request)),
      ),
  );

  app.put(
    '/:id/password',
    {
      schema: {
        tags: ['users'],
        summary: 'Set a temporary password',
        description: `The person must replace it at the next sign-in; their sessions are closed and the account unlocked. Never your own (use POST /auth/password). Requires "${USERS_UPDATE_PERMISSION}".`,
        params: IdParams,
        body: PasswordBody,
        response: { 200: UserDetailView, ...writeErrors },
      },
      preHandler: require(USERS_UPDATE_PERMISSION),
    },
    async (request) =>
      toDetailView(
        await options.resetUserPassword(
          request.params.id,
          request.body.temporaryPassword,
          changeContext(request),
        ),
      ),
  );

  app.post(
    '/:id/revoke-sessions',
    {
      schema: {
        tags: ['users'],
        summary: 'Close every session of a user',
        description: `Requires "${USERS_REVOKE_SESSIONS_PERMISSION}".`,
        params: IdParams,
        response: {
          200: Type.Object(
            { revoked: Type.Integer({ minimum: 0 }) },
            { additionalProperties: false },
          ),
          ...writeErrors,
        },
      },
      preHandler: require(USERS_REVOKE_SESSIONS_PERMISSION),
    },
    async (request) => ({
      revoked: await options.revokeUserSessions(request.params.id, changeContext(request)),
    }),
  );

  app.delete(
    '/:id',
    {
      schema: {
        tags: ['users'],
        summary: 'Delete a user (logical)',
        description: `Sets status DELETED: the record stays, sessions close, roles and exceptions end. Never your own account or the last administrator. Requires "${USERS_DELETE_PERMISSION}".`,
        params: IdParams,
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: require(USERS_DELETE_PERMISSION),
    },
    async (request, reply) => {
      await options.deleteUser(request.params.id, changeContext(request));
      return reply.code(204).send(null);
    },
  );
};
