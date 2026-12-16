import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { ProblemDetailsSchema } from '../../../shared/http/problem-details.ts';
import type { AuthorizePermission } from '../application/authorization.use-cases.ts';
import { USER_LIST_MAX_PAGE_SIZE, type ListUsers } from '../application/list-users.use-case.ts';
import { requirePrincipal } from './auth-guard.plugin.ts';

export interface UsersRoutesOptions {
  readonly listUsers: ListUsers;
  readonly authorizePermission: AuthorizePermission;
}

export const USERS_READ_PERMISSION = 'admin.users.read';

const UserStatusSchema = Type.Union([
  Type.Literal('PENDING'),
  Type.Literal('ACTIVE'),
  Type.Literal('SUSPENDED'),
  Type.Literal('INACTIVE'),
]);

const UserListQuerystring = Type.Object(
  {
    page: Type.Integer({ minimum: 0, default: 0, description: '0-based page' }),
    pageSize: Type.Integer({ minimum: 1, maximum: USER_LIST_MAX_PAGE_SIZE, default: 20 }),
    search: Type.Optional(Type.String({ maxLength: 100 })),
    status: Type.Optional(UserStatusSchema),
    sort: Type.Union([Type.Literal('name'), Type.Literal('lastLoginAt')], { default: 'name' }),
    order: Type.Union([Type.Literal('asc'), Type.Literal('desc')], { default: 'asc' }),
  },
  { additionalProperties: false },
);

const UserListItem = Type.Object(
  {
    id: Type.String({ format: 'uuid' }),
    username: Type.String(),
    email: Type.String(),
    firstName: Type.String(),
    lastName: Type.String(),
    status: UserStatusSchema,
    emailVerified: Type.Boolean(),
    lastLoginAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
    createdAt: Type.String({ format: 'date-time' }),
    roles: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

const UserListResponse = Type.Object(
  { items: Type.Array(UserListItem), total: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

/** User administration endpoints. Each one checks its permission in preHandler. */
export const usersRoutes: FastifyPluginAsyncTypebox<UsersRoutesOptions> = async (app, options) => {
  app.get(
    '',
    {
      schema: {
        tags: ['users'],
        summary: 'List users',
        description: `Paginated, searchable list. Requires the "${USERS_READ_PERMISSION}" permission.`,
        querystring: UserListQuerystring,
        response: {
          200: UserListResponse,
          400: ProblemDetailsSchema,
          401: ProblemDetailsSchema,
          403: ProblemDetailsSchema,
        },
      },
      preHandler: async (request) => {
        await options.authorizePermission(requirePrincipal(request), USERS_READ_PERMISSION);
      },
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
};
