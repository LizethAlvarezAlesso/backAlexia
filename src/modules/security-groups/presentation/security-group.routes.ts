import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { EntityId } from '../../../shared/http/entity-id.ts';
import { ProblemDetailsSchema } from '../../../shared/http/problem-details.ts';
import {
  EMAIL_MAX_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  requirePrincipal,
  USER_NAME_MAX_LENGTH,
} from '../../auth/index.ts';
import {
  EXCEPTION_EFFECTS,
  EXCEPTION_REASON_MAX_LENGTH,
  EXCEPTION_REASON_MIN_LENGTH,
} from '../../permissions/index.ts';
import {
  SECURITY_GROUPS_DELEGATE_PERMISSION,
  SECURITY_GROUPS_MANAGE_PERMISSION,
  SECURITY_GROUPS_READ_PERMISSION,
  type AuthorizeGroupAction,
  type GroupAction,
} from '../application/group-authorization.ts';
import type { ChangeContext } from '../application/ports/security-group-ports.ts';
import {
  type CreateMemberAccount,
  GROUP_LIST_MAX_PAGE_SIZE,
  type ChangeMember,
  type CreateCustomRole,
  type CreateGroup,
  GROUP_SORT_FIELDS,
  SORT_ORDERS,
  type GetCatalog,
  type GetCatalogOptions,
  type GetGroup,
  type GetMemberAccess,
  type GetMemberPermissions,
  type ListGroupAudit,
  type ListMembershipsOf,
  type VisibleGroup,
  type ListAdmins,
  type ListCustomRoles,
  type ListGroups,
  type ListMembers,
  type RemoveMemberException,
  type SetAdmin,
  type SetCatalog,
  type SetMemberException,
  type SetMemberRoles,
  type UpdateCustomRole,
  type UpdateGroup,
} from '../application/security-group.use-cases.ts';
import {
  CUSTOM_ROLE_SLUG_MAX_LENGTH,
  GROUP_CODE_MAX_LENGTH,
  GROUP_DESCRIPTION_MAX_LENGTH,
  GROUP_NAME_MAX_LENGTH,
  GROUP_STATUSES,
  type CustomRole,
  type GroupAdmin,
  type GroupMember,
  type CatalogPermission,
} from '../domain/security-group.ts';

export interface SecurityGroupRoutesOptions {
  readonly authorizeGroupAction: AuthorizeGroupAction;
  readonly listGroups: ListGroups;
  readonly getGroup: GetGroup;
  readonly createGroup: CreateGroup;
  readonly updateGroup: UpdateGroup;
  readonly getCatalog: GetCatalog;
  readonly getCatalogOptions: GetCatalogOptions;
  readonly getMemberPermissions: GetMemberPermissions;
  readonly listGroupAudit: ListGroupAudit;
  readonly listMembershipsOf: ListMembershipsOf;
  readonly setCatalog: SetCatalog;
  readonly listMembers: ListMembers;
  readonly addMember: ChangeMember;
  readonly createMemberAccount: CreateMemberAccount;
  readonly removeMember: ChangeMember;
  readonly listAdmins: ListAdmins;
  readonly setAdmin: SetAdmin;
  readonly removeAdmin: ChangeMember;
  readonly listCustomRoles: ListCustomRoles;
  readonly createCustomRole: CreateCustomRole;
  readonly updateCustomRole: UpdateCustomRole;
  readonly getMemberAccess: GetMemberAccess;
  readonly setMemberRoles: SetMemberRoles;
  readonly setMemberException: SetMemberException;
  readonly removeMemberException: RemoveMemberException;
}

// ---------------------------------------------------------------------------------------------
// Schemas

const CODE_PATTERN = '^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$';
const Name = Type.String({ minLength: 1, maxLength: GROUP_NAME_MAX_LENGTH });
const Description = Type.Union([
  Type.String({ maxLength: GROUP_DESCRIPTION_MAX_LENGTH }),
  Type.Null(),
]);
const DateTime = Type.String({ format: 'date-time' });
const NullableDateTime = Type.Union([DateTime, Type.Null()]);
const Ids = Type.Array(EntityId, { maxItems: 1000, uniqueItems: true });
const page = {
  page: Type.Integer({ minimum: 0, default: 0, description: '0-based page' }),
  pageSize: Type.Integer({ minimum: 1, maximum: GROUP_LIST_MAX_PAGE_SIZE, default: 20 }),
  search: Type.Optional(Type.String({ maxLength: 100 })),
};

const GroupView = Type.Object(
  {
    id: EntityId,
    code: Type.String(),
    name: Type.String(),
    description: Type.Union([Type.String(), Type.Null()]),
    isActive: Type.Boolean(),
    memberCount: Type.Integer({ minimum: 0 }),
    adminCount: Type.Integer({ minimum: 0 }),
    createdAt: DateTime,
    updatedAt: DateTime,
  },
  { additionalProperties: false },
);
const CapabilitiesView = Type.Object(
  {
    canManage: Type.Boolean({ description: 'Edit the group, its catalog and its members.' }),
    canDelegate: Type.Boolean({ description: 'Appoint and remove delegated administrators.' }),
    canAdminister: Type.Boolean({ description: 'Custom roles and member access.' }),
    canSetDeny: Type.Boolean({ description: 'Set, change or lift a DENY exception.' }),
  },
  {
    additionalProperties: false,
    description: 'What the caller may do with this group. The server checks every request anyway.',
  },
);
const VisibleGroupView = Type.Object(
  {
    ...GroupView.properties,
    administeredByMe: Type.Boolean({
      description: 'The caller is a current delegated administrator of the group.',
    }),
    capabilities: CapabilitiesView,
  },
  { additionalProperties: false },
);
const ModuleRefView = Type.Object(
  { code: Type.String(), name: Type.String() },
  { additionalProperties: false },
);
const CatalogPermissionView = Type.Object(
  {
    id: EntityId,
    code: Type.String(),
    name: Type.String(),
    moduleCode: Type.String(),
    moduleName: Type.String(),
    modulePath: Type.Array(ModuleRefView, {
      description: "The permission's module and its ancestors, root first.",
    }),
  },
  { additionalProperties: false },
);
const PersonProperties = {
  userId: EntityId,
  displayName: Type.String(),
  email: Type.String(),
  status: Type.String(),
};
const MemberView = Type.Object(
  {
    ...PersonProperties,
    username: Type.Union([Type.String(), Type.Null()]),
    addedAt: DateTime,
    roleIds: Type.Array(EntityId, { description: 'Roles held in this group now.' }),
  },
  { additionalProperties: false },
);
const AdminView = Type.Object(
  { ...PersonProperties, validFrom: DateTime, validUntil: NullableDateTime },
  { additionalProperties: false },
);
const CatalogView = Type.Object(
  {
    roles: Type.Array(
      Type.Object(
        {
          id: EntityId,
          code: Type.String(),
          name: Type.String(),
          isActive: Type.Boolean(),
          isCustom: Type.Boolean({ description: 'Custom role owned by this group.' }),
          permissionIds: Type.Array(EntityId),
        },
        { additionalProperties: false },
      ),
    ),
    permissions: Type.Array(CatalogPermissionView),
  },
  { additionalProperties: false },
);
const CatalogOptionsView = Type.Object(
  {
    roles: Type.Array(
      Type.Object(
        {
          id: EntityId,
          code: Type.String(),
          name: Type.String(),
          isActive: Type.Boolean(),
          permissionIds: Type.Array(EntityId),
        },
        { additionalProperties: false },
      ),
    ),
    permissions: Type.Array(CatalogPermissionView),
  },
  { additionalProperties: false },
);
const PermissionStateView = Type.Object(
  {
    permissionId: EntityId,
    effective: Type.Boolean({ description: 'Answer of iam.has_permission for the member.' }),
    roleIds: Type.Array(EntityId, { description: 'Roles of this group that grant it now.' }),
    exception: Type.Union([Type.Enum([...EXCEPTION_EFFECTS]), Type.Null()]),
    grantedOutsideGroup: Type.Boolean({
      description: 'Effective although this group does not grant it.',
    }),
    blockedOutsideGroup: Type.Boolean({
      description: 'This group grants it, but a global denial or an inactive module blocks it.',
    }),
  },
  { additionalProperties: false },
);
const PersonRefView = Type.Union([
  Type.Object({ userId: EntityId, displayName: Type.String() }, { additionalProperties: false }),
  Type.Null(),
]);
const AuditEntryView = Type.Object(
  {
    id: EntityId,
    action: Type.String(),
    actor: PersonRefView,
    subject: PersonRefView,
    createdAt: DateTime,
  },
  { additionalProperties: false },
);
const MembershipView = Type.Object(
  {
    groupId: EntityId,
    code: Type.String(),
    name: Type.String(),
    isActive: Type.Boolean(),
    isDelegatedAdministrator: Type.Boolean(),
    roleCount: Type.Integer({ minimum: 0 }),
    addedAt: DateTime,
  },
  { additionalProperties: false },
);
const UserParams = Type.Object({ userId: EntityId }, { additionalProperties: false });
const CustomRoleView = Type.Object(
  {
    id: EntityId,
    code: Type.String(),
    name: Type.String(),
    description: Type.Union([Type.String(), Type.Null()]),
    isActive: Type.Boolean(),
    permissionIds: Type.Array(EntityId),
    userCount: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
const MemberAccessView = Type.Object(
  {
    member: MemberView,
    roles: Type.Array(
      Type.Object(
        { roleId: EntityId, validFrom: DateTime, validUntil: NullableDateTime },
        { additionalProperties: false },
      ),
    ),
    exceptions: Type.Array(
      Type.Object(
        {
          permissionId: EntityId,
          effect: Type.Enum([...EXCEPTION_EFFECTS]),
          reason: Type.String(),
          validFrom: DateTime,
          validUntil: NullableDateTime,
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const GroupParams = Type.Object({ groupId: EntityId }, { additionalProperties: false });
const MemberParams = Type.Object(
  { groupId: EntityId, userId: EntityId },
  { additionalProperties: false },
);
const NewMemberAccountBody = Type.Object(
  {
    firstName: Type.String({ minLength: 1, maxLength: USER_NAME_MAX_LENGTH }),
    lastName: Type.String({ minLength: 1, maxLength: USER_NAME_MAX_LENGTH }),
    email: Type.String({ minLength: 3, maxLength: EMAIL_MAX_LENGTH, format: 'email' }),
    username: Type.String({ minLength: 3, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$' }),
    temporaryPassword: Type.String({
      minLength: PASSWORD_MIN_LENGTH,
      maxLength: PASSWORD_MAX_LENGTH * 4,
      description: `Temporary: the person must replace it at their first sign-in. ${PASSWORD_MIN_LENGTH}+ characters.`,
    }),
  },
  { additionalProperties: false },
);
const CreatedMember = Type.Object({ userId: EntityId }, { additionalProperties: false });
const RoleParams = Type.Object(
  { groupId: EntityId, roleId: EntityId },
  { additionalProperties: false },
);
const ExceptionParams = Type.Object(
  { groupId: EntityId, userId: EntityId, permissionId: EntityId },
  { additionalProperties: false },
);

const errors = {
  400: ProblemDetailsSchema,
  401: ProblemDetailsSchema,
  403: ProblemDetailsSchema,
  404: ProblemDetailsSchema,
};
const writeErrors = { ...errors, 409: ProblemDetailsSchema, 422: ProblemDetailsSchema };
const listOf = <T extends Parameters<typeof Type.Array>[0]>(item: T) =>
  Type.Object(
    { items: Type.Array(item), total: Type.Integer({ minimum: 0 }) },
    { additionalProperties: false },
  );

// ---------------------------------------------------------------------------------------------
// Views

const toGroupView = (group: VisibleGroup) => ({
  id: group.id,
  code: group.code,
  name: group.name,
  description: group.description,
  isActive: group.isActive,
  memberCount: group.memberCount,
  adminCount: group.adminCount,
  createdAt: group.createdAt.toISOString(),
  updatedAt: group.updatedAt.toISOString(),
  administeredByMe: group.administeredByMe,
  capabilities: group.capabilities,
});
const toPermissionView = (permission: CatalogPermission) => ({
  ...permission,
  modulePath: permission.modulePath.map((ref) => ({ code: ref.code, name: ref.name })),
});
const toMemberView = (member: GroupMember) => ({
  userId: member.userId,
  displayName: member.displayName,
  email: member.email,
  status: member.status,
  username: member.username,
  addedAt: member.addedAt.toISOString(),
  roleIds: [...member.roleIds],
});
const toAdminView = (admin: GroupAdmin) => ({
  userId: admin.userId,
  displayName: admin.displayName,
  email: admin.email,
  status: admin.status,
  validFrom: admin.validFrom.toISOString(),
  validUntil: admin.validUntil?.toISOString() ?? null,
});
const toCustomRoleView = (role: CustomRole) => ({
  ...role,
  permissionIds: [...role.permissionIds],
});

function changeContext(request: FastifyRequest): ChangeContext {
  return {
    actorUserId: requirePrincipal(request).userId,
    requestId: request.id,
    ipAddress: request.ip,
  };
}

const RULES = {
  list: `Requires "${SECURITY_GROUPS_READ_PERMISSION}" (every group) or being a delegated administrator (their groups).`,
  read: `Requires "${SECURITY_GROUPS_READ_PERMISSION}" or being a delegated administrator of the group.`,
  manage: `Requires "${SECURITY_GROUPS_MANAGE_PERMISSION}".`,
  delegate: `Requires "${SECURITY_GROUPS_DELEGATE_PERMISSION}".`,
  administer: `Requires "${SECURITY_GROUPS_MANAGE_PERMISSION}" or being a delegated administrator of the group.`,
  inspect: `Requires "${SECURITY_GROUPS_READ_PERMISSION}".`,
} satisfies Record<GroupAction, string>;

/**
 * Security groups: optional delegated administration (ADR-015). Every route authorizes the
 * action AND the specific group in preHandler; business rules (catalog limits, DENY reserved to
 * global administrators, protection of global administrators) live in the use cases.
 */
export const securityGroupRoutes: FastifyPluginAsyncTypebox<SecurityGroupRoutesOptions> = async (
  app,
  options,
) => {
  const authorize =
    (action: GroupAction) =>
    async (request: FastifyRequest): Promise<void> => {
      const params = request.params as { groupId?: number } | undefined;
      await options.authorizeGroupAction(
        requirePrincipal(request).userId,
        action,
        params?.groupId ?? null,
      );
    };
  const tags = ['security-groups'];

  // ---- Groups ---------------------------------------------------------------------------------

  app.get(
    '',
    {
      schema: {
        tags,
        summary: 'List the security groups the caller may see',
        description: RULES.list,
        querystring: Type.Object(
          {
            ...page,
            status: Type.Optional(Type.Enum([...GROUP_STATUSES])),
            sort: Type.Optional(Type.Enum([...GROUP_SORT_FIELDS])),
            order: Type.Optional(Type.Enum([...SORT_ORDERS])),
          },
          { additionalProperties: false },
        ),
        response: { 200: listOf(VisibleGroupView), ...errors },
      },
      preHandler: authorize('list'),
    },
    async (request) => {
      const result = await options.listGroups(requirePrincipal(request).userId, {
        page: request.query.page,
        pageSize: request.query.pageSize,
        search: request.query.search ?? null,
        status: request.query.status ?? null,
        ...(request.query.sort === undefined ? {} : { sort: request.query.sort }),
        ...(request.query.order === undefined ? {} : { order: request.query.order }),
      });
      return { total: result.total, items: result.items.map(toGroupView) };
    },
  );

  app.post(
    '',
    {
      schema: {
        tags,
        summary: 'Create a security group',
        description: `The code is fixed at creation and prefixes the codes of the group's custom roles. ${RULES.manage}`,
        body: Type.Object(
          {
            code: Type.String({
              minLength: 2,
              maxLength: GROUP_CODE_MAX_LENGTH,
              pattern: CODE_PATTERN,
            }),
            name: Name,
            description: Type.Optional(Description),
          },
          { additionalProperties: false },
        ),
        response: { 201: VisibleGroupView, ...writeErrors },
      },
      preHandler: authorize('manage'),
    },
    async (request, reply) => {
      const id = await options.createGroup(
        {
          code: request.body.code,
          name: request.body.name,
          description: request.body.description ?? null,
        },
        changeContext(request),
      );
      return reply
        .code(201)
        .send(toGroupView(await options.getGroup(requirePrincipal(request).userId, id)));
    },
  );

  app.get(
    '/:groupId',
    {
      schema: {
        tags,
        summary: 'Get a security group',
        description: RULES.read,
        params: GroupParams,
        response: { 200: VisibleGroupView, ...errors },
      },
      preHandler: authorize('read'),
    },
    async (request) =>
      toGroupView(await options.getGroup(requirePrincipal(request).userId, request.params.groupId)),
  );

  app.patch(
    '/:groupId',
    {
      schema: {
        tags,
        summary: 'Update or (de)activate a security group',
        description: `The code never changes. An inactive group grants nothing and its delegated administrators lose their authority until it is reactivated. ${RULES.manage}`,
        params: GroupParams,
        body: Type.Object(
          {
            name: Type.Optional(Name),
            description: Type.Optional(Description),
            isActive: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false, minProperties: 1 },
        ),
        response: { 200: VisibleGroupView, ...writeErrors },
      },
      preHandler: authorize('manage'),
    },
    async (request) => {
      await options.updateGroup(request.params.groupId, request.body, changeContext(request));
      return toGroupView(
        await options.getGroup(requirePrincipal(request).userId, request.params.groupId),
      );
    },
  );

  app.get(
    '/catalog-options',
    {
      schema: {
        tags,
        summary: 'Everything a group catalog may hold',
        description: `Global, non-protected roles and active non-administration permissions, with the module hierarchy. ${RULES.manage}`,
        response: { 200: CatalogOptionsView, ...errors },
      },
      preHandler: authorize('manage'),
    },
    async () => {
      const options_ = await options.getCatalogOptions();
      return {
        roles: options_.roles.map((role) => ({ ...role, permissionIds: [...role.permissionIds] })),
        permissions: options_.permissions.map(toPermissionView),
      };
    },
  );

  app.get(
    '/memberships/:userId',
    {
      schema: {
        tags,
        summary: 'Groups a person belongs to',
        description: `For the global user screens. ${RULES.inspect}`,
        params: UserParams,
        response: {
          200: Type.Object({ items: Type.Array(MembershipView) }, { additionalProperties: false }),
          ...errors,
        },
      },
      preHandler: authorize('inspect'),
    },
    async (request) => ({
      items: (await options.listMembershipsOf(request.params.userId)).map((membership) => ({
        ...membership,
        addedAt: membership.addedAt.toISOString(),
      })),
    }),
  );

  app.get(
    '/:groupId/audit',
    {
      schema: {
        tags,
        summary: 'Changes recorded for the group, newest first',
        description: RULES.read,
        params: GroupParams,
        querystring: Type.Object(
          { page: page.page, pageSize: page.pageSize },
          { additionalProperties: false },
        ),
        response: { 200: listOf(AuditEntryView), ...errors },
      },
      preHandler: authorize('read'),
    },
    async (request) => {
      const result = await options.listGroupAudit(request.params.groupId, {
        page: request.query.page,
        pageSize: request.query.pageSize,
      });
      return {
        total: result.total,
        items: result.items.map((entry) => ({
          ...entry,
          createdAt: entry.createdAt.toISOString(),
        })),
      };
    },
  );

  // ---- Catalog -------------------------------------------------------------------------------

  app.get(
    '/:groupId/catalog',
    {
      schema: {
        tags,
        summary: 'Roles and permissions the group may grant',
        description: RULES.read,
        params: GroupParams,
        response: { 200: CatalogView, ...errors },
      },
      preHandler: authorize('read'),
    },
    async (request) => {
      const catalog = await options.getCatalog(request.params.groupId);
      return {
        roles: catalog.roles.map((role) => ({ ...role, permissionIds: [...role.permissionIds] })),
        permissions: catalog.permissions.map(toPermissionView),
      };
    },
  );

  app.put(
    '/:groupId/catalog',
    {
      schema: {
        tags,
        summary: 'Replace the catalog of the group',
        description: `Global, non-protected roles and non-administration permissions only; the group's custom roles always stay offered. What leaves the catalog leaves the group (assignments, exceptions, custom-role permissions). ${RULES.manage}`,
        params: GroupParams,
        body: Type.Object({ roleIds: Ids, permissionIds: Ids }, { additionalProperties: false }),
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: authorize('manage'),
    },
    async (request, reply) => {
      await options.setCatalog(request.params.groupId, request.body, changeContext(request));
      return reply.code(204).send(null);
    },
  );

  // ---- Members --------------------------------------------------------------------------------

  app.get(
    '/:groupId/members',
    {
      schema: {
        tags,
        summary: 'Members of the group',
        description: RULES.read,
        params: GroupParams,
        querystring: Type.Object(page, { additionalProperties: false }),
        response: { 200: listOf(MemberView), ...errors },
      },
      preHandler: authorize('read'),
    },
    async (request) => {
      const result = await options.listMembers(request.params.groupId, {
        page: request.query.page,
        pageSize: request.query.pageSize,
        search: request.query.search ?? null,
      });
      return { total: result.total, items: result.items.map(toMemberView) };
    },
  );

  app.put(
    '/:groupId/members/:userId',
    {
      schema: {
        tags,
        summary: 'Add a member (idempotent)',
        description: `Only global administration adds members. ${RULES.manage}`,
        params: MemberParams,
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: authorize('manage'),
    },
    async (request, reply) => {
      await options.addMember(
        request.params.groupId,
        request.params.userId,
        changeContext(request),
      );
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/:groupId/members/new',
    {
      schema: {
        tags,
        summary: 'Create an account that joins the group',
        description: `Creates a new, active account with a temporary password (changed at first sign-in) and makes it a member of the group in one transaction. It gets no roles: access is assigned afterwards from the group catalog. A delegated administrator never browses the user directory: a taken email or username answers 409 MEMBER_ACCOUNT_NOT_CREATED. ${RULES.administer}`,
        params: GroupParams,
        body: NewMemberAccountBody,
        response: { 201: CreatedMember, ...writeErrors },
      },
      preHandler: authorize('administer'),
    },
    async (request, reply) => {
      const created = await options.createMemberAccount(
        request.params.groupId,
        request.body,
        changeContext(request),
      );
      return reply.code(201).send(created);
    },
  );

  app.delete(
    '/:groupId/members/:userId',
    {
      schema: {
        tags,
        summary: 'Remove a member',
        description: `Their roles, exceptions and appointment in this group are removed with them (recorded in the audit trail); global access and the account are untouched. A delegated administrator removes ordinary members only (not themselves, another delegated administrator or a global administrator). ${RULES.administer}`,
        params: MemberParams,
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: authorize('administer'),
    },
    async (request, reply) => {
      await options.removeMember(
        request.params.groupId,
        request.params.userId,
        changeContext(request),
      );
      return reply.code(204).send(null);
    },
  );

  // ---- Delegated administrators ----------------------------------------------------------------

  app.get(
    '/:groupId/admins',
    {
      schema: {
        tags,
        summary: 'Delegated administrators of the group',
        description: `Current and scheduled appointments. ${RULES.read}`,
        params: GroupParams,
        querystring: Type.Object(page, { additionalProperties: false }),
        response: { 200: listOf(AdminView), ...errors },
      },
      preHandler: authorize('read'),
    },
    async (request) => {
      const result = await options.listAdmins(request.params.groupId, {
        page: request.query.page,
        pageSize: request.query.pageSize,
        search: request.query.search ?? null,
      });
      return { total: result.total, items: result.items.map(toAdminView) };
    },
  );

  app.put(
    '/:groupId/admins/:userId',
    {
      schema: {
        tags,
        summary: 'Appoint (or renew) a delegated administrator',
        description: `The person must be a member. It grants authority inside this group only, never a global permission. ${RULES.delegate}`,
        params: MemberParams,
        body: Type.Object(
          { validUntil: Type.Optional(NullableDateTime) },
          { additionalProperties: false },
        ),
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: authorize('delegate'),
    },
    async (request, reply) => {
      const { validUntil } = request.body;
      await options.setAdmin(
        request.params.groupId,
        request.params.userId,
        validUntil === undefined || validUntil === null ? null : new Date(validUntil),
        changeContext(request),
      );
      return reply.code(204).send(null);
    },
  );

  app.delete(
    '/:groupId/admins/:userId',
    {
      schema: {
        tags,
        summary: 'Remove a delegated administrator',
        description: RULES.delegate,
        params: MemberParams,
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: authorize('delegate'),
    },
    async (request, reply) => {
      await options.removeAdmin(
        request.params.groupId,
        request.params.userId,
        changeContext(request),
      );
      return reply.code(204).send(null);
    },
  );

  // ---- Custom roles ------------------------------------------------------------------------------

  app.get(
    '/:groupId/roles',
    {
      schema: {
        tags,
        summary: 'Custom roles of the group',
        description: RULES.read,
        params: GroupParams,
        response: {
          200: Type.Object({ items: Type.Array(CustomRoleView) }, { additionalProperties: false }),
          ...errors,
        },
      },
      preHandler: authorize('read'),
    },
    async (request) => ({
      items: (await options.listCustomRoles(request.params.groupId)).map(toCustomRoleView),
    }),
  );

  app.post(
    '/:groupId/roles',
    {
      schema: {
        tags,
        summary: 'Create a custom role of the group',
        description: `Its code becomes "<group code>.<code>". Permissions of the group catalog only. The role, its permissions and its place in the catalog are created in one transaction. ${RULES.administer}`,
        params: GroupParams,
        body: Type.Object(
          {
            code: Type.String({
              minLength: 2,
              maxLength: CUSTOM_ROLE_SLUG_MAX_LENGTH,
              pattern: CODE_PATTERN,
            }),
            name: Name,
            description: Type.Optional(Description),
            permissionIds: Type.Optional(Ids),
          },
          { additionalProperties: false },
        ),
        response: { 201: CustomRoleView, ...writeErrors },
      },
      preHandler: authorize('administer'),
    },
    async (request, reply) => {
      const created = await options.createCustomRole(
        request.params.groupId,
        {
          code: request.body.code,
          name: request.body.name,
          description: request.body.description ?? null,
          permissionIds: request.body.permissionIds ?? [],
        },
        changeContext(request),
      );
      return reply.code(201).send(toCustomRoleView(created));
    },
  );

  app.patch(
    '/:groupId/roles/:roleId',
    {
      schema: {
        tags,
        summary: 'Update or (de)activate a custom role of the group',
        description: `The code never changes; roles are deactivated, not deleted. ${RULES.administer}`,
        params: RoleParams,
        body: Type.Object(
          {
            name: Type.Optional(Name),
            description: Type.Optional(Description),
            isActive: Type.Optional(Type.Boolean()),
            permissionIds: Type.Optional({ ...Ids, description: 'The full new set.' }),
          },
          { additionalProperties: false, minProperties: 1 },
        ),
        response: { 200: CustomRoleView, ...writeErrors },
      },
      preHandler: authorize('administer'),
    },
    async (request) =>
      toCustomRoleView(
        await options.updateCustomRole(
          request.params.groupId,
          request.params.roleId,
          request.body,
          changeContext(request),
        ),
      ),
  );

  // ---- Access of a member inside the group ------------------------------------------------------

  app.get(
    '/:groupId/members/:userId/access',
    {
      schema: {
        tags,
        summary: 'Roles and exceptions of a member inside the group',
        description: `Only what the group grants; never the person's global access. ${RULES.read}`,
        params: MemberParams,
        response: { 200: MemberAccessView, ...errors },
      },
      preHandler: authorize('read'),
    },
    async (request) => {
      const access = await options.getMemberAccess(request.params.groupId, request.params.userId);
      return {
        member: toMemberView(access.member),
        roles: access.roles.map((role) => ({
          roleId: role.roleId,
          validFrom: role.validFrom.toISOString(),
          validUntil: role.validUntil?.toISOString() ?? null,
        })),
        exceptions: access.exceptions.map((exception) => ({
          permissionId: exception.permissionId,
          effect: exception.effect,
          reason: exception.reason,
          validFrom: exception.validFrom.toISOString(),
          validUntil: exception.validUntil?.toISOString() ?? null,
        })),
      };
    },
  );

  app.get(
    '/:groupId/members/:userId/permissions',
    {
      schema: {
        tags,
        summary: 'How each catalog permission stands for a member',
        description: `Effective answer computed by PostgreSQL, explained by what this group grants. Access outside the group is reported only as "granted" or "blocked", never in detail. ${RULES.read}`,
        params: MemberParams,
        response: {
          200: Type.Object(
            { items: Type.Array(PermissionStateView) },
            { additionalProperties: false },
          ),
          ...errors,
        },
      },
      preHandler: authorize('read'),
    },
    async (request) => ({
      items: (
        await options.getMemberPermissions(request.params.groupId, request.params.userId)
      ).map((state) => ({ ...state, roleIds: [...state.roleIds] })),
    }),
  );

  app.put(
    '/:groupId/members/:userId/roles',
    {
      schema: {
        tags,
        summary: "Replace a member's roles inside the group",
        description: `Roles of the group catalog only. Nobody changes their own access; only a global administrator changes a global administrator. ${RULES.administer}`,
        params: MemberParams,
        body: Type.Object({ roleIds: Ids }, { additionalProperties: false }),
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: authorize('administer'),
    },
    async (request, reply) => {
      await options.setMemberRoles(
        request.params.groupId,
        request.params.userId,
        request.body.roleIds,
        changeContext(request),
      );
      return reply.code(204).send(null);
    },
  );

  app.put(
    '/:groupId/members/:userId/exceptions/:permissionId',
    {
      schema: {
        tags,
        summary: 'Set an exception for a member inside the group',
        description: `Permissions of the group catalog only. Delegated administrators create ALLOW only; only a global administrator sets, changes or lifts a DENY. ${RULES.administer}`,
        params: ExceptionParams,
        body: Type.Object(
          {
            effect: Type.Enum([...EXCEPTION_EFFECTS]),
            reason: Type.String({
              minLength: EXCEPTION_REASON_MIN_LENGTH,
              maxLength: EXCEPTION_REASON_MAX_LENGTH,
            }),
            validUntil: Type.Optional(NullableDateTime),
          },
          { additionalProperties: false },
        ),
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: authorize('administer'),
    },
    async (request, reply) => {
      const { validUntil } = request.body;
      await options.setMemberException(
        request.params.groupId,
        request.params.userId,
        request.params.permissionId,
        {
          effect: request.body.effect,
          reason: request.body.reason,
          validUntil: validUntil === undefined || validUntil === null ? null : new Date(validUntil),
        },
        changeContext(request),
      );
      return reply.code(204).send(null);
    },
  );

  app.delete(
    '/:groupId/members/:userId/exceptions/:permissionId',
    {
      schema: {
        tags,
        summary: 'Remove an exception of a member inside the group',
        description: `Lifting a DENY requires a global administrator. ${RULES.administer}`,
        params: ExceptionParams,
        response: { 204: Type.Null(), ...writeErrors },
      },
      preHandler: authorize('administer'),
    },
    async (request, reply) => {
      await options.removeMemberException(
        request.params.groupId,
        request.params.userId,
        request.params.permissionId,
        changeContext(request),
      );
      return reply.code(204).send(null);
    },
  );
};
