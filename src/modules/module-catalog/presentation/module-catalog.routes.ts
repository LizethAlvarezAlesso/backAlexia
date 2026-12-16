import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { ProblemDetailsSchema } from '../../../shared/http/problem-details.ts';
import { requirePrincipal, type AuthorizePermission } from '../../auth/index.ts';
import type { ChangeContext } from '../application/ports/module-catalog-ports.ts';
import {
  MODULE_LIST_MAX_PAGE_SIZE,
  type CreateModule,
  type DeleteModule,
  type GetModule,
  type GetNavigation,
  type ListModules,
  type ModuleListItem,
  type UpdateModule,
} from '../application/module-catalog.use-cases.ts';
import {
  DESCRIPTION_MAX_LENGTH,
  MODULE_ICONS,
  MODULE_TYPES,
  NAME_MAX_LENGTH,
  SLUG_MAX_LENGTH,
} from '../domain/app-module.ts';

export const MODULES_READ_PERMISSION = 'admin.modules.read';
export const MODULES_MANAGE_PERMISSION = 'admin.modules.manage';

export interface ModuleCatalogRoutesOptions {
  readonly listModules: ListModules;
  readonly getModule: GetModule;
  readonly createModule: CreateModule;
  readonly updateModule: UpdateModule;
  readonly deleteModule: DeleteModule;
  readonly authorizePermission: AuthorizePermission;
}

export interface NavigationRoutesOptions {
  readonly getNavigation: GetNavigation;
}

const ModuleTypeSchema = Type.Enum([...MODULE_TYPES], {
  description: 'GROUP holds other modules and has no route; PAGE is a screen.',
});
const ModuleIconSchema = Type.Union([Type.Enum([...MODULE_ICONS]), Type.Null()]);
const NullableString = (maxLength: number) => Type.Union([Type.String({ maxLength }), Type.Null()]);
const NullableUuid = Type.Union([Type.String({ format: 'uuid' }), Type.Null()]);

const Slug = Type.String({
  minLength: 1,
  maxLength: SLUG_MAX_LENGTH,
  pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
  description:
    'Segment this module adds to the route: "roles" under "configuracion" → /configuracion/roles.',
});
const Name = Type.String({ minLength: 1, maxLength: NAME_MAX_LENGTH });
const SortOrder = Type.Integer({ minimum: 0, maximum: 100_000 });

const ModuleView = Type.Object(
  {
    id: Type.String({ format: 'uuid' }),
    parentId: NullableUuid,
    parentName: Type.Union([Type.String(), Type.Null()]),
    code: Type.String(),
    slug: Type.String(),
    name: Type.String(),
    description: Type.Union([Type.String(), Type.Null()]),
    type: ModuleTypeSchema,
    route: Type.Union([Type.String(), Type.Null()]),
    icon: ModuleIconSchema,
    sortOrder: Type.Integer(),
    depth: Type.Integer({ minimum: 1 }),
    childrenCount: Type.Integer({ minimum: 0 }),
    isVisible: Type.Boolean(),
    isActive: Type.Boolean(),
    isSystem: Type.Boolean(),
  },
  { additionalProperties: false },
);

const ModuleListQuerystring = Type.Object(
  {
    page: Type.Integer({ minimum: 0, default: 0, description: '0-based page' }),
    pageSize: Type.Integer({ minimum: 1, maximum: MODULE_LIST_MAX_PAGE_SIZE, default: 20 }),
    search: Type.Optional(Type.String({ maxLength: 100 })),
    type: Type.Optional(ModuleTypeSchema),
  },
  { additionalProperties: false },
);

const CreateModuleBody = Type.Object(
  {
    name: Name,
    slug: Slug,
    type: ModuleTypeSchema,
    parentId: Type.Optional(NullableUuid),
    icon: Type.Optional(ModuleIconSchema),
    description: Type.Optional(NullableString(DESCRIPTION_MAX_LENGTH)),
    sortOrder: Type.Optional(SortOrder),
    isVisible: Type.Optional(Type.Boolean({ default: true })),
    isActive: Type.Optional(Type.Boolean({ default: true })),
  },
  { additionalProperties: false },
);

const UpdateModuleBody = Type.Object(
  {
    name: Type.Optional(Name),
    slug: Type.Optional(Slug),
    parentId: Type.Optional(NullableUuid),
    icon: Type.Optional(ModuleIconSchema),
    description: Type.Optional(NullableString(DESCRIPTION_MAX_LENGTH)),
    sortOrder: Type.Optional(SortOrder),
    isVisible: Type.Optional(Type.Boolean()),
    isActive: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
);

const ModuleIdParams = Type.Object(
  { id: Type.String({ format: 'uuid' }) },
  { additionalProperties: false },
);

const NavigationEntry = Type.Object(
  {
    id: Type.String({ format: 'uuid' }),
    parentId: NullableUuid,
    code: Type.String(),
    name: Type.String(),
    type: ModuleTypeSchema,
    route: Type.Union([Type.String(), Type.Null()]),
    icon: ModuleIconSchema,
  },
  { additionalProperties: false },
);

const errors = {
  400: ProblemDetailsSchema,
  401: ProblemDetailsSchema,
  403: ProblemDetailsSchema,
};

function changeContext(request: FastifyRequest): ChangeContext {
  return {
    actorUserId: requirePrincipal(request).userId,
    requestId: request.id,
    ipAddress: request.ip,
  };
}

const toView = (module: ModuleListItem) => ({
  id: module.id,
  parentId: module.parentId,
  parentName: module.parentName,
  code: module.code,
  slug: module.slug,
  name: module.name,
  description: module.description,
  type: module.type,
  route: module.route,
  icon: module.icon,
  sortOrder: module.sortOrder,
  depth: module.depth,
  childrenCount: module.childrenCount,
  isVisible: module.isVisible,
  isActive: module.isActive,
  isSystem: module.isSystem,
});

/** Administration of the module catalog. Reading and managing are separate permissions. */
export const moduleCatalogRoutes: FastifyPluginAsyncTypebox<ModuleCatalogRoutesOptions> = async (
  app,
  options,
) => {
  const require = (permission: string) => async (request: FastifyRequest) => {
    await options.authorizePermission(requirePrincipal(request), permission);
  };

  /** Re-reads the module so the response carries the same derived fields as the list. */
  const viewOf = async (id: string) => toView(await options.getModule(id));

  app.get(
    '',
    {
      schema: {
        tags: ['modules'],
        summary: 'List modules',
        description: `The catalog in menu order (each group followed by its children). Requires "${MODULES_READ_PERMISSION}".`,
        querystring: ModuleListQuerystring,
        response: {
          200: Type.Object(
            { items: Type.Array(ModuleView), total: Type.Integer({ minimum: 0 }) },
            { additionalProperties: false },
          ),
          ...errors,
        },
      },
      preHandler: require(MODULES_READ_PERMISSION),
    },
    async (request) => {
      const result = await options.listModules({
        page: request.query.page,
        pageSize: request.query.pageSize,
        search: request.query.search ?? null,
        type: request.query.type ?? null,
      });
      return { total: result.total, items: result.items.map(toView) };
    },
  );

  app.post(
    '',
    {
      schema: {
        tags: ['modules'],
        summary: 'Create a module',
        description: `The code and the route are derived from the parent and the slug. A page gets its "<code>.access" permission, granted to the administrator role. Requires "${MODULES_MANAGE_PERMISSION}".`,
        body: CreateModuleBody,
        response: { 201: ModuleView, ...errors, 409: ProblemDetailsSchema },
      },
      preHandler: require(MODULES_MANAGE_PERMISSION),
    },
    async (request, reply) => {
      const body = request.body;
      const created = await options.createModule(
        {
          name: body.name,
          slug: body.slug,
          type: body.type,
          parentId: body.parentId ?? null,
          icon: body.icon ?? null,
          description: body.description ?? null,
          sortOrder: body.sortOrder ?? null,
          isVisible: body.isVisible ?? true,
          isActive: body.isActive ?? true,
        },
        changeContext(request),
      );
      return reply.code(201).send(await viewOf(created.id));
    },
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['modules'],
        summary: 'Update a module',
        description: `Changing the slug or the parent rewrites the routes and permission codes of the module and everything inside it. Platform modules only accept name, description, icon and order. Requires "${MODULES_MANAGE_PERMISSION}".`,
        params: ModuleIdParams,
        body: UpdateModuleBody,
        response: {
          200: ModuleView,
          ...errors,
          404: ProblemDetailsSchema,
          409: ProblemDetailsSchema,
          422: ProblemDetailsSchema,
        },
      },
      preHandler: require(MODULES_MANAGE_PERMISSION),
    },
    async (request) => {
      const updated = await options.updateModule(
        request.params.id,
        request.body,
        changeContext(request),
      );
      return viewOf(updated.id);
    },
  );

  app.delete(
    '/:id',
    {
      schema: {
        tags: ['modules'],
        summary: 'Delete a module',
        description: `Also removes its permissions and their assignments. Groups must be empty; platform modules cannot be deleted. Requires "${MODULES_MANAGE_PERMISSION}".`,
        params: ModuleIdParams,
        response: {
          204: Type.Null(),
          ...errors,
          404: ProblemDetailsSchema,
          409: ProblemDetailsSchema,
          422: ProblemDetailsSchema,
        },
      },
      preHandler: require(MODULES_MANAGE_PERMISSION),
    },
    async (request, reply) => {
      await options.deleteModule(request.params.id, changeContext(request));
      return reply.code(204).send(null);
    },
  );
};

/** The menu of the signed-in user. Needs a session only: the list is already filtered. */
export const navigationRoutes: FastifyPluginAsyncTypebox<NavigationRoutesOptions> = async (
  app,
  options,
) => {
  app.get(
    '',
    {
      schema: {
        tags: ['modules'],
        summary: 'Menu of the current user',
        description:
          'Active, visible modules in menu order. A page appears when the user holds "<code>.access"; a group, when something inside it does.',
        response: {
          200: Type.Object({ items: Type.Array(NavigationEntry) }, { additionalProperties: false }),
          401: ProblemDetailsSchema,
        },
      },
    },
    async (request) => ({
      items: [...(await options.getNavigation(requirePrincipal(request).userId))],
    }),
  );
};
