import { buildApp, type App } from '../../src/app.ts';
import type {
  AppDependencies,
  AuthDependencies,
  ModuleCatalogDependencies,
  RoleDependencies,
} from '../../src/bootstrap/container.ts';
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
};

const notStubbed = (name: string) => () => Promise.reject(new Error(`${name} not stubbed`));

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
      ...options.dependencies,
    },
  });
  options.extend?.(app);
  await app.ready();
  return app;
}
