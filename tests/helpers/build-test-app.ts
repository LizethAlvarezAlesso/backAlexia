import { buildApp, type App } from '../../src/app.ts';
import type {
  AppDependencies,
  AuthDependencies,
  ModuleCatalogDependencies,
  NotificationDependencies,
  PermissionDependencies,
  RoleDependencies,
  SecurityGroupDependencies,
} from '../../src/bootstrap/container.ts';
import { AuthorizationError } from '../../src/shared/errors/index.ts';
import type { UserAdministrationHandlers } from '../../src/modules/auth/index.ts';
import type { ReadinessReport } from '../../src/modules/health/index.ts';
import { buildTestConfig } from './test-config.ts';

export const READY: ReadinessReport = {
  ready: true,
  checks: [{ name: 'postgres', status: 'up', durationMs: 1 }],
};

/** Auth that rejects every session and every sign-in: tests override what they exercise. */
export const SIGNED_OUT_AUTH: AuthDependencies = {
  authenticateSession: () => Promise.resolve(null),
  loginWithPassword: () => Promise.reject(new Error('loginWithPassword not stubbed')),
  logout: () => Promise.resolve(),
  getCurrentUser: () => Promise.resolve(null),
  authorizePermission: () => Promise.reject(new Error('authorizePermission not stubbed')),
  listUsers: () => Promise.resolve({ items: [], total: 0 }),
  changeOwnPassword: () => Promise.reject(new Error('changeOwnPassword not stubbed')),
  accessDenials: { record: () => Promise.resolve() },
};

const notStubbed = (name: string) => () => Promise.reject(new Error(`${name} not stubbed`));

/** User administration: tests override what they exercise. */
export const NO_USER_ADMINISTRATION: UserAdministrationHandlers = {
  getUser: notStubbed('getUser'),
  createUser: notStubbed('createUser'),
  updateUser: notStubbed('updateUser'),
  setUserStatus: notStubbed('setUserStatus'),
  resetUserPassword: notStubbed('resetUserPassword'),
  revokeUserSessions: notStubbed('revokeUserSessions'),
  deleteUser: notStubbed('deleteUser'),
};

/** Module catalog with an empty menu: tests override what they exercise. */
export const EMPTY_MODULE_CATALOG: ModuleCatalogDependencies = {
  listModules: () => Promise.resolve({ items: [], total: 0 }),
  getModule: notStubbed('getModule'),
  createModule: notStubbed('createModule'),
  updateModule: notStubbed('updateModule'),
  deleteModule: notStubbed('deleteModule'),
  getNavigation: () => Promise.resolve([]),
};

/** Roles with an empty list: tests override what they exercise. */
export const EMPTY_ROLES: RoleDependencies = {
  listRoles: () => Promise.resolve({ items: [], total: 0 }),
  getRole: notStubbed('getRole'),
  listGrantablePermissions: () => Promise.resolve([]),
  createRole: notStubbed('createRole'),
  updateRole: notStubbed('updateRole'),
  deleteRole: notStubbed('deleteRole'),
};

/** Permissions with an empty catalog: tests override what they exercise. */
export const EMPTY_PERMISSIONS: PermissionDependencies = {
  listPermissions: () => Promise.resolve({ items: [], total: 0 }),
  createPermission: notStubbed('createPermission'),
  updatePermission: notStubbed('updatePermission'),
  deletePermission: notStubbed('deletePermission'),
  getRoleMatrix: () => Promise.resolve({ roles: [], grants: [] }),
  getUserAccess: notStubbed('getUserAccess'),
  setUserRoles: notStubbed('setUserRoles'),
  setUserException: notStubbed('setUserException'),
  removeUserException: notStubbed('removeUserException'),
};

/** Security groups: every request is denied unless a test overrides the authorization. */
export const NO_SECURITY_GROUPS: SecurityGroupDependencies = {
  authorizeGroupAction: () => Promise.reject(new AuthorizationError()),
  listGroups: () => Promise.resolve({ items: [], total: 0 }),
  getGroup: notStubbed('getGroup'),
  createGroup: notStubbed('createGroup'),
  updateGroup: notStubbed('updateGroup'),
  getCatalog: notStubbed('getCatalog'),
  getCatalogOptions: notStubbed('getCatalogOptions'),
  getMemberPermissions: notStubbed('getMemberPermissions'),
  listGroupAudit: () => Promise.resolve({ items: [], total: 0 }),
  listMembershipsOf: () => Promise.resolve([]),
  setCatalog: notStubbed('setCatalog'),
  listMembers: () => Promise.resolve({ items: [], total: 0 }),
  addMember: notStubbed('addMember'),
  createMemberAccount: notStubbed('createMemberAccount'),
  removeMember: notStubbed('removeMember'),
  listAdmins: () => Promise.resolve({ items: [], total: 0 }),
  setAdmin: notStubbed('setAdmin'),
  removeAdmin: notStubbed('removeAdmin'),
  listCustomRoles: () => Promise.resolve([]),
  createCustomRole: notStubbed('createCustomRole'),
  updateCustomRole: notStubbed('updateCustomRole'),
  getMemberAccess: notStubbed('getMemberAccess'),
  setMemberRoles: notStubbed('setMemberRoles'),
  setMemberException: notStubbed('setMemberException'),
  removeMemberException: notStubbed('removeMemberException'),
};

/** An empty inbox: tests override what they exercise. */
export const EMPTY_INBOX: NotificationDependencies = {
  listInbox: () => Promise.resolve({ items: [], total: 0 }),
  countUnread: () => Promise.resolve(0),
  setReadStatus: notStubbed('setReadStatus'),
  markAllRead: () => Promise.resolve(0),
  registerDevice: notStubbed('registerDevice'),
  unregisterDevice: notStubbed('unregisterDevice'),
};

export interface TestAppOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly dependencies?: Partial<AppDependencies>;
  /** Extra routes registered after the app is built, e.g. to trigger specific errors. */
  readonly extend?: (app: App) => void;
}

/** Builds the real application with fake dependencies. Remember to `await app.close()`. */
export async function buildTestApp(options: TestAppOptions = {}): Promise<App> {
  const app = await buildApp({
    config: buildTestConfig(options.env),
    dependencies: {
      checkReadiness: () => Promise.resolve(READY),
      auth: SIGNED_OUT_AUTH,
      moduleCatalog: EMPTY_MODULE_CATALOG,
      roles: EMPTY_ROLES,
      permissions: EMPTY_PERMISSIONS,
      securityGroups: NO_SECURITY_GROUPS,
      users: NO_USER_ADMINISTRATION,
      notifications: EMPTY_INBOX,
      ...options.dependencies,
    },
  });
  options.extend?.(app);
  await app.ready();
  return app;
}
