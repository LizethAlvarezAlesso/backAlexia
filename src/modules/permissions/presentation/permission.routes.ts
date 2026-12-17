import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { ProblemDetailsSchema } from '../../../shared/http/problem-details.ts';
import { requirePrincipal, type AuthorizePermission } from '../../auth/index.ts';
import {
  PERMISSION_LIST_MAX_PAGE_SIZE,
  type CreatePermission,
  type DeletePermission,
  type GetRoleMatrix,
  type ListPermissions,
  type UpdatePermission,
} from '../application/permission-catalog.use-cases.ts';
import type { ChangeContext } from '../application/ports/permission-ports.ts';
import type {
  GetUserAccess,
  RemoveUserException,
  SetUserException,
  SetUserRoles,
  UserAccess,
} from '../application/user-access.use-cases.ts';
import {
  ACTION_MAX_LENGTH,
  EXCEPTION_EFFECTS,
  EXCEPTION_REASON_MAX_LENGTH,
  EXCEPTION_REASON_MIN_LENGTH,
  PERMISSION_DESCRIPTION_MAX_LENGTH,
  PERMISSION_NAME_MAX_LENGTH,
  type Permission,
  type PermissionSummary,
} from '../domain/permission.ts';
import { EntityId } from '../../../shared/http/entity-id.ts';

export const PERMISSIONS_READ_PERMISSION = 'admin.permissions.read';
export const PERMISSIONS_MANAGE_PERMISSION = 'admin.permissions.manage';
/** Per-person exceptions (ALLOW / DENY). */
export const PERMISSIONS_ASSIGN_PERMISSION = 'admin.permissions.assign';
/** Giving roles to people. */
export const ROLES_ASSIGN_PERMISSION = 'admin.roles.assign';

export interface PermissionRoutesOptions {
  readonly listPermissions: ListPermissions;
  readonly createPermission: CreatePermission;
  readonly updatePermission: UpdatePermission;
  readonly deletePermission: DeletePermission;
  readonly getRoleMatrix: GetRoleMatrix;
  readonly getUserAccess: GetUserAccess;
  readonly setUserRoles: SetUserRoles;
  readonly setUserException: SetUserException;
  readonly removeUserException: RemoveUserException;
  readonly authorizePermission: AuthorizePermission;
}

const DateTime = Type.String({ format: 'date-time' });
const NullableDateTime = Type.Union([DateTime, Type.Null()]);
const Name = Type.String({ minLength: 1, maxLength: PERMISSION_NAME_MAX_LENGTH });
const Description = Type.Union([
  Type.String({ maxLength: PERMISSION_DESCRIPTION_MAX_LENGTH }),
  Type.Null(),
]);

const PermissionView = Type.Object(
  {
    id: EntityId,
    code: Type.String({ description: '`<module code>.<action>`' }),
    name: Type.String(),
    action: Type.String(),
    description: Type.Union([Type.String(), Type.Null()]),
    isActive: Type.Boolean(),
    isSystem: Type.Boolean(),
    moduleId: EntityId,
    moduleCode: Type.String(),
    moduleName: Type.String(),
    createdAt: DateTime,
    updatedAt: DateTime,
  },
  { additionalProperties: false },
);

const PermissionSummaryView = Type.Object(
  {
    ...PermissionView.properties,
    roleCount: Type.Integer({ minimum: 0 }),
    exceptionCount: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ListQuerystring = Type.Object(
  {
    page: Type.Integer({ minimum: 0, default: 0, description: '0-based page' }),
    pageSize: Type.Integer({ minimum: 1, maximum: PERMISSION_LIST_MAX_PAGE_SIZE, default: 100 }),
    search: Type.Optional(Type.String({ maxLength: 100 })),
    moduleId: Type.Optional(EntityId),
    status: Type.Optional(Type.Enum(['ACTIVE', 'INACTIVE'])),
  },
  { additionalProperties: false },
);

const CreateBody = Type.Object(
  {
    moduleId: EntityId,
    action: Type.String({
      minLength: 2,
      maxLength: ACTION_MAX_LENGTH,
      pattern: '^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$',
      description: 'The code becomes `<module code>.<action>`. "access" comes with the module.',
    }),
    name: Name,
    description: Type.Optional(Description),
  },
  { additionalProperties: false },
);

const UpdateBody = Type.Object(
  {
    name: Type.Optional(Name),
    description: Type.Optional(Description),
    isActive: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
);

const RoleMatrixView = Type.Object(
  {
    roles: Type.Array(
      Type.Object(
        {
          id: EntityId,
          code: Type.String(),
          name: Type.String(),
          isSystem: Type.Boolean(),
          isActive: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
    ),
    grants: Type.Array(
      Type.Object({ roleId: EntityId, permissionId: EntityId }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

const ExceptionView = Type.Object(
  {
    effect: Type.Enum([...EXCEPTION_EFFECTS]),
    reason: Type.String(),
    validFrom: DateTime,
    validUntil: NullableDateTime,
  },
  { additionalProperties: false },
);

const UserAccessView = Type.Object(
  {
    user: Type.Object(
      { id: EntityId, displayName: Type.String(), email: Type.String(), status: Type.String() },
      { additionalProperties: false },
    ),
    editable: Type.Boolean({
      description: 'False for your own access, and for a global administrator unless you are one.',
    }),
    roles: Type.Array(
      Type.Object(
        {
          id: EntityId,
          code: Type.String(),
          name: Type.String(),
          isActive: Type.Boolean(),
          isSystem: Type.Boolean(),
          assigned: Type.Boolean({ description: 'Current or scheduled assignment.' }),
          validFrom: NullableDateTime,
          validUntil: NullableDateTime,
          grantable: Type.Boolean({ description: 'You hold every permission of the role.' }),
        },
        { additionalProperties: false },
      ),
    ),
    permissions: Type.Array(
      Type.Object(
        {
          id: EntityId,
          code: Type.String(),
          name: Type.String(),
          action: Type.String(),
          moduleId: EntityId,
          moduleCode: Type.String(),
          moduleName: Type.String(),
          grantedByRoles: Type.Array(Type.String()),
          exception: Type.Union([ExceptionView, Type.Null()]),
          effective: Type.Boolean(),
          grantable: Type.Boolean({ description: 'You hold it and may grant or deny it.' }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const UserParams = Type.Object({ userId: EntityId }, { additionalProperties: false });
const ExceptionParams = Type.Object(
  { userId: EntityId, permissionId: EntityId },
  { additionalProperties: false },
);
const IdParams = Type.Object({ id: EntityId }, { additionalProperties: false });

const SetRolesBody = Type.Object(
  { roleIds: Type.Array(EntityId, { maxItems: 200, uniqueItems: true }) },
  { additionalProperties: false },
);
const SetExceptionBody = Type.Object(
  {
    effect: Type.Enum([...EXCEPTION_EFFECTS]),
    reason: Type.String({
      minLength: EXCEPTION_REASON_MIN_LENGTH,
      maxLength: EXCEPTION_REASON_MAX_LENGTH,
    }),
    validUntil: Type.Optional(NullableDateTime),
  },
  { additionalProperties: false },
);

const errors = { 400: ProblemDetailsSchema, 401: ProblemDetailsSchema, 403: ProblemDetailsSchema };
const writeErrors = {
  ...errors,
  404: ProblemDetailsSchema,
  409: ProblemDetailsSchema,
  422: ProblemDetailsSchema,
};

const toPermissionView = (p: Permission) => ({
  id: p.id,
  code: p.code,
  name: p.name,
  action: p.action,
  description: p.description,
  isActive: p.isActive,
  isSystem: p.isSystem,
  moduleId: p.moduleId,
  moduleCode: p.moduleCode,
  moduleName: p.moduleName,
  createdAt: p.createdAt.toISOString(),
  updatedAt: p.updatedAt.toISOString(),
});

const toSummaryView = (p: PermissionSummary) => ({
  ...toPermissionView(p),
  roleCount: p.roleCount,
  exceptionCount: p.exceptionCount,
});

const iso = (value: Date | null | undefined) => value?.toISOString() ?? null;

const toAccessView = (access: UserAccess) => ({
  user: { ...access.user },
  editable: access.editable,
  roles: access.roles.map((role) => ({
    id: role.id,
    code: role.code,
    name: role.name,
    isActive: role.isActive,
    isSystem: role.isSystem,
    assigned: role.assignment !== null,
    validFrom: iso(role.assignment?.validFrom),
    validUntil: iso(role.assignment?.validUntil),
    grantable: role.grantable,
  })),
  permissions: access.permissions.map((p) => ({
    id: p.id,
    code: p.code,
    name: p.name,
    action: p.action,
    moduleId: p.moduleId,
    moduleCode: p.moduleCode,
    moduleName: p.moduleName,
    grantedByRoles: [...p.grantedByRoles],
    exception:
      p.exception === null
        ? null
        : {
            effect: p.exception.effect,
            reason: p.exception.reason,
            validFrom: p.exception.validFrom.toISOString(),
            validUntil: iso(p.exception.validUntil),
          },
    effective: p.effective,
    grantable: p.grantable,
  })),
});

function changeContext(request: FastifyRequest): ChangeContext {
  return {
    actorUserId: requirePrincipal(request).userId,
    requestId: request.id,
    ipAddress: request.ip,
  };
}

/**
 * Permission catalog (module + action), which roles hold what, and the access of each person:
 * their roles and their exceptions.
 */
export const permissionRoutes: FastifyPluginAsyncTypebox<PermissionRoutesOptions> = async (
  app,
  options,
) => {
  const require = (permission: string) => async (request: FastifyRequest) => {
    await options.authorizePermission(requirePrincipal(request), permission);
  };
  const accessOf = async (request: FastifyRequest, userId: number) =>
    toAccessView(await options.getUserAccess(requirePrincipal(request).userId, userId));

  app.get(
    '',
    {
      schema: {
        tags: ['permissions'],
        summary: 'List the permission catalog',
        description: `By module, "access" first. Requires "${PERMISSIONS_READ_PERMISSION}".`,
        querystring: ListQuerystring,
        response: {
          200: Type.Object(
            { items: Type.Array(PermissionSummaryView), total: Type.Integer({ minimum: 0 }) },
            { additionalProperties: false },
          ),
          ...errors,
        },
      },
      preHandler: require(PERMISSIONS_READ_PERMISSION),
    },
    async (request) => {
      const result = await options.listPermissions({
        page: request.query.page,
        pageSize: request.query.pageSize,
        search: request.query.search ?? null,
        moduleId: request.query.moduleId ?? null,
        status: request.query.status ?? null,
      });
      return { total: result.total, items: result.items.map(toSummaryView) };
    },
  );

  app.post(
    '',
    {
      schema: {
        tags: ['permissions'],
        summary: 'Add an action to a module',
        description: `The administrator role receives it at once. Requires "${PERMISSIONS_MANAGE_PERMISSION}".`,
        body: CreateBody,
        response: { 201: PermissionView, ...writeErrors },
      },
      preHandler: require(PERMISSIONS_MANAGE_PERMISSION),
    },
    async (request, reply) => {
      const created = await options.createPermission(
        {
          moduleId: request.body.moduleId,
          action: request.body.action,
          name: request.body.name,
          description: request.body.description ?? null,
        },
        changeContext(request),
      );
      return reply.code(201).send(toPermissionView(created));
    },
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['permissions'],
        summary: 'Update a permission',
        description: `Code and module never change; platform permissions stay active. Requires "${PERMISSIONS_MANAGE_PERMISSION}".`,
        params: IdParams,
        body: UpdateBody,
        response: { 200: PermissionView, ...writeErrors },
      },
      preHandler: require(PERMISSIONS_MANAGE_PERMISSION),
    },
    async (request) =>
      toPermissionView(
        await options.updatePermission(request.params.id, request.body, changeContext(request)),
      ),
  );

  app.delete(
    '/:id',
    {
      schema: {
        tags: ['permissions'],
        summary: 'Delete a permission',
        description: `Also removes it from every role and exception. Platform permissions and "access" cannot be deleted. Requires "${PERMISSIONS_MANAGE_PERMISSION}".`,
        params: IdParams,
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: require(PERMISSIONS_MANAGE_PERMISSION),
    },
    async (request, reply) => {
      await options.deletePermission(request.params.id, changeContext(request));
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/role-matrix',
    {
      schema: {
        tags: ['permissions'],
        summary: 'Which roles hold which permissions',
        description: `Change a role's permissions with PATCH /roles/{id}. Requires "${PERMISSIONS_READ_PERMISSION}".`,
        response: { 200: RoleMatrixView, ...errors },
      },
      preHandler: require(PERMISSIONS_READ_PERMISSION),
    },
    async () => {
      const matrix = await options.getRoleMatrix();
      return {
        roles: matrix.roles.map((role) => ({ ...role })),
        grants: matrix.grants.map((grant) => ({ ...grant })),
      };
    },
  );

  app.get(
    '/users/:userId',
    {
      schema: {
        tags: ['permissions'],
        summary: 'Access of one person',
        description: `Their roles, their exceptions and the resulting permissions. Requires "${PERMISSIONS_READ_PERMISSION}".`,
        params: UserParams,
        response: { 200: UserAccessView, ...errors, 404: ProblemDetailsSchema },
      },
      preHandler: require(PERMISSIONS_READ_PERMISSION),
    },
    async (request) => accessOf(request, request.params.userId),
  );

  app.put(
    '/users/:userId/roles',
    {
      schema: {
        tags: ['permissions'],
        summary: 'Set the roles of a person',
        description: `The full set. Only active roles whose permissions you hold; never your own; the last administrator keeps the role. Requires "${ROLES_ASSIGN_PERMISSION}".`,
        params: UserParams,
        body: SetRolesBody,
        response: { 200: UserAccessView, ...writeErrors },
      },
      preHandler: require(ROLES_ASSIGN_PERMISSION),
    },
    async (request) => {
      await options.setUserRoles(
        request.params.userId,
        request.body.roleIds,
        changeContext(request),
      );
      return accessOf(request, request.params.userId);
    },
  );

  app.put(
    '/users/:userId/exceptions/:permissionId',
    {
      schema: {
        tags: ['permissions'],
        summary: 'Grant or deny one permission to one person',
        description: `ALLOW grants it whatever the roles say; DENY blocks it and wins. Only permissions you hold; never your own. Requires "${PERMISSIONS_ASSIGN_PERMISSION}".`,
        params: ExceptionParams,
        body: SetExceptionBody,
        response: { 200: UserAccessView, ...writeErrors },
      },
      preHandler: require(PERMISSIONS_ASSIGN_PERMISSION),
    },
    async (request) => {
      const { validUntil } = request.body;
      await options.setUserException(
        request.params.userId,
        request.params.permissionId,
        {
          effect: request.body.effect,
          reason: request.body.reason,
          validUntil: validUntil === undefined || validUntil === null ? null : new Date(validUntil),
        },
        changeContext(request),
      );
      return accessOf(request, request.params.userId);
    },
  );

  app.delete(
    '/users/:userId/exceptions/:permissionId',
    {
      schema: {
        tags: ['permissions'],
        summary: 'Remove an exception',
        description: `The person goes back to what their roles give. Requires "${PERMISSIONS_ASSIGN_PERMISSION}".`,
        params: ExceptionParams,
        response: { 200: UserAccessView, ...writeErrors },
      },
      preHandler: require(PERMISSIONS_ASSIGN_PERMISSION),
    },
    async (request) => {
      await options.removeUserException(
        request.params.userId,
        request.params.permissionId,
        changeContext(request),
      );
      return accessOf(request, request.params.userId);
    },
  );
};
