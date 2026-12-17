import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { ProblemDetailsSchema } from '../../../shared/http/problem-details.ts';
import { requirePrincipal, type AuthorizePermission } from '../../auth/index.ts';
import type { ChangeContext } from '../application/ports/role-ports.ts';
import {
  ROLE_LIST_MAX_PAGE_SIZE,
  type CreateRole,
  type DeleteRole,
  type GetRole,
  type ListGrantablePermissions,
  type ListRoles,
  type UpdateRole,
} from '../application/role.use-cases.ts';
import {
  ROLE_CODE_MAX_LENGTH,
  ROLE_DESCRIPTION_MAX_LENGTH,
  ROLE_NAME_MAX_LENGTH,
  ROLE_STATUSES,
  type RoleDetail,
  type RoleSummary,
} from '../domain/role.ts';
import { EntityId } from '../../../shared/http/entity-id.ts';

export const ROLES_READ_PERMISSION = 'admin.roles.read';
export const ROLES_MANAGE_PERMISSION = 'admin.roles.manage';

export interface RoleRoutesOptions {
  readonly listRoles: ListRoles;
  readonly getRole: GetRole;
  readonly listGrantablePermissions: ListGrantablePermissions;
  readonly createRole: CreateRole;
  readonly updateRole: UpdateRole;
  readonly deleteRole: DeleteRole;
  readonly authorizePermission: AuthorizePermission;
}

const PermissionIds = Type.Array(EntityId, { maxItems: 1000, uniqueItems: true });
const Name = Type.String({ minLength: 1, maxLength: ROLE_NAME_MAX_LENGTH });
const Description = Type.Union([
  Type.String({ maxLength: ROLE_DESCRIPTION_MAX_LENGTH }),
  Type.Null(),
]);

const RoleSummaryView = Type.Object(
  {
    id: EntityId,
    code: Type.String(),
    name: Type.String(),
    description: Type.Union([Type.String(), Type.Null()]),
    isSystem: Type.Boolean(),
    isActive: Type.Boolean(),
    permissionCount: Type.Integer({ minimum: 0 }),
    userCount: Type.Integer({ minimum: 0 }),
    createdAt: Type.String({ format: 'date-time' }),
    updatedAt: Type.String({ format: 'date-time' }),
  },
  { additionalProperties: false },
);

const RoleDetailView = Type.Object(
  { ...RoleSummaryView.properties, permissionIds: Type.Array(EntityId) },
  { additionalProperties: false },
);

const RoleListQuerystring = Type.Object(
  {
    page: Type.Integer({ minimum: 0, default: 0, description: '0-based page' }),
    pageSize: Type.Integer({ minimum: 1, maximum: ROLE_LIST_MAX_PAGE_SIZE, default: 20 }),
    search: Type.Optional(Type.String({ maxLength: 100 })),
    status: Type.Optional(Type.Enum([...ROLE_STATUSES])),
  },
  { additionalProperties: false },
);

const CreateRoleBody = Type.Object(
  {
    code: Type.String({
      minLength: 2,
      maxLength: ROLE_CODE_MAX_LENGTH,
      pattern: '^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$',
      description: 'Stable identifier, fixed at creation.',
    }),
    name: Name,
    description: Type.Optional(Description),
    isActive: Type.Optional(Type.Boolean({ default: true })),
    permissionIds: Type.Optional(PermissionIds),
  },
  { additionalProperties: false },
);

const UpdateRoleBody = Type.Object(
  {
    name: Type.Optional(Name),
    description: Type.Optional(Description),
    isActive: Type.Optional(Type.Boolean()),
    permissionIds: Type.Optional({ ...PermissionIds, description: 'The full new set.' }),
  },
  { additionalProperties: false, minProperties: 1 },
);

const PermissionView = Type.Object(
  {
    id: EntityId,
    code: Type.String(),
    name: Type.String(),
    action: Type.String(),
    moduleId: EntityId,
    moduleCode: Type.String(),
    moduleName: Type.String(),
    grantable: Type.Boolean({ description: 'Whether the caller holds it and may grant it.' }),
  },
  { additionalProperties: false },
);

const IdParams = Type.Object({ id: EntityId }, { additionalProperties: false });

const errors = { 400: ProblemDetailsSchema, 401: ProblemDetailsSchema, 403: ProblemDetailsSchema };
const writeErrors = {
  ...errors,
  404: ProblemDetailsSchema,
  409: ProblemDetailsSchema,
  422: ProblemDetailsSchema,
};

const toSummaryView = (role: RoleSummary) => ({
  id: role.id,
  code: role.code,
  name: role.name,
  description: role.description,
  isSystem: role.isSystem,
  isActive: role.isActive,
  permissionCount: role.permissionCount,
  userCount: role.userCount,
  createdAt: role.createdAt.toISOString(),
  updatedAt: role.updatedAt.toISOString(),
});

const toDetailView = (role: RoleDetail) => ({
  ...toSummaryView(role),
  permissionIds: [...role.permissionIds],
});

function changeContext(request: FastifyRequest): ChangeContext {
  return {
    actorUserId: requirePrincipal(request).userId,
    requestId: request.id,
    ipAddress: request.ip,
  };
}

/** Role administration. Reading and managing are separate permissions. */
export const roleRoutes: FastifyPluginAsyncTypebox<RoleRoutesOptions> = async (app, options) => {
  const require = (permission: string) => async (request: FastifyRequest) => {
    await options.authorizePermission(requirePrincipal(request), permission);
  };

  app.get(
    '',
    {
      schema: {
        tags: ['roles'],
        summary: 'List roles',
        description: `Platform roles first, then by name. Requires "${ROLES_READ_PERMISSION}".`,
        querystring: RoleListQuerystring,
        response: {
          200: Type.Object(
            { items: Type.Array(RoleSummaryView), total: Type.Integer({ minimum: 0 }) },
            { additionalProperties: false },
          ),
          ...errors,
        },
      },
      preHandler: require(ROLES_READ_PERMISSION),
    },
    async (request) => {
      const result = await options.listRoles({
        page: request.query.page,
        pageSize: request.query.pageSize,
        search: request.query.search ?? null,
        status: request.query.status ?? null,
      });
      return { total: result.total, items: result.items.map(toSummaryView) };
    },
  );

  app.get(
    '/permission-catalog',
    {
      schema: {
        tags: ['roles'],
        summary: 'Permissions that can be put in a role',
        description: `Active permissions of active modules, in catalog order, flagged with whether the caller may grant them. Requires "${ROLES_READ_PERMISSION}".`,
        response: {
          200: Type.Object({ items: Type.Array(PermissionView) }, { additionalProperties: false }),
          ...errors,
        },
      },
      preHandler: require(ROLES_READ_PERMISSION),
    },
    async (request) => ({
      items: [...(await options.listGrantablePermissions(requirePrincipal(request).userId))],
    }),
  );

  app.get(
    '/:id',
    {
      schema: {
        tags: ['roles'],
        summary: 'Get a role with its permissions',
        description: `Requires "${ROLES_READ_PERMISSION}".`,
        params: IdParams,
        response: { 200: RoleDetailView, ...errors, 404: ProblemDetailsSchema },
      },
      preHandler: require(ROLES_READ_PERMISSION),
    },
    async (request) => toDetailView(await options.getRole(request.params.id)),
  );

  app.post(
    '',
    {
      schema: {
        tags: ['roles'],
        summary: 'Create a role',
        description: `Only permissions the caller holds can be granted. Requires "${ROLES_MANAGE_PERMISSION}".`,
        body: CreateRoleBody,
        response: { 201: RoleDetailView, ...writeErrors },
      },
      preHandler: require(ROLES_MANAGE_PERMISSION),
    },
    async (request, reply) => {
      const body = request.body;
      const created = await options.createRole(
        {
          code: body.code,
          name: body.name,
          description: body.description ?? null,
          isActive: body.isActive ?? true,
          permissionIds: body.permissionIds ?? [],
        },
        changeContext(request),
      );
      return reply.code(201).send(toDetailView(await options.getRole(created.id)));
    },
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['roles'],
        summary: 'Update a role',
        description: `The code never changes. Platform roles only accept name and description. Only permissions the caller holds can be added. Requires "${ROLES_MANAGE_PERMISSION}".`,
        params: IdParams,
        body: UpdateRoleBody,
        response: { 200: RoleDetailView, ...writeErrors },
      },
      preHandler: require(ROLES_MANAGE_PERMISSION),
    },
    async (request) => {
      const updated = await options.updateRole(
        request.params.id,
        request.body,
        changeContext(request),
      );
      return toDetailView(await options.getRole(updated.id));
    },
  );

  app.delete(
    '/:id',
    {
      schema: {
        tags: ['roles'],
        summary: 'Delete a role',
        description: `Only roles nobody has. Platform roles cannot be deleted. Requires "${ROLES_MANAGE_PERMISSION}".`,
        params: IdParams,
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: require(ROLES_MANAGE_PERMISSION),
    },
    async (request, reply) => {
      await options.deleteRole(request.params.id, changeContext(request));
      return reply.code(204).send(null);
    },
  );
};
