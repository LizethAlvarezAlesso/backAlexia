// Public interface of the security-groups module: optional delegated administration (ADR-015).
// Other code imports from here, never from its folders.
export type {
  CatalogOptions,
  GroupAuditEntry,
  GroupCapabilities,
  MemberPermissionState,
  UserGroupMembership,
  CustomRole,
  GroupAdmin,
  GroupCatalog,
  GroupMember,
  MemberAccess,
  SecurityGroup,
  SecurityGroupSummary,
} from './domain/security-group.ts';
export type {
  ChangeContext,
  GroupAuthorization,
  NewMemberAccount,
  ProvisionMemberAccount,
  SecurityGroupRepository,
} from './application/ports/security-group-ports.ts';

// Use cases (wired in src/bootstrap/container.ts).
export {
  createAuthorizeGroupAction,
  SECURITY_GROUPS_DELEGATE_PERMISSION,
  SECURITY_GROUPS_MANAGE_PERMISSION,
  SECURITY_GROUPS_READ_PERMISSION,
  type AuthorizeGroupAction,
  type GroupAction,
} from './application/group-authorization.ts';
export {
  createAddMember,
  createCreateCustomRole,
  createCreateMemberAccount,
  createCreateGroup,
  createGetCatalog,
  createGetCatalogOptions,
  createGetMemberPermissions,
  createListGroupAudit,
  createListMembershipsOf,
  createGetGroup,
  createGetMemberAccess,
  createListAdmins,
  createListCustomRoles,
  createListGroups,
  createListMembers,
  createRemoveAdmin,
  createRemoveMember,
  createRemoveMemberException,
  createSetAdmin,
  createSetCatalog,
  createSetMemberException,
  createSetMemberRoles,
  createUpdateCustomRole,
  createUpdateGroup,
} from './application/security-group.use-cases.ts';

// Adapters.
export { createPostgresSecurityGroupRepository } from './infrastructure/persistence/security-group.repository.ts';

// HTTP.
export {
  securityGroupRoutes,
  type SecurityGroupRoutesOptions,
} from './presentation/security-group.routes.ts';
