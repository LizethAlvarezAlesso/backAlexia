import cookie from '@fastify/cookie';
import type { AppConfig } from '../config/env.ts';
import { authGuardPlugin, authRoutes, usersRoutes } from '../modules/auth/index.ts';
import { healthPlugin } from '../modules/health/index.ts';
import { moduleCatalogRoutes, navigationRoutes } from '../modules/module-catalog/index.ts';
import { notificationRoutes } from '../modules/notifications/index.ts';
import { permissionRoutes } from '../modules/permissions/index.ts';
import { roleRoutes } from '../modules/roles/index.ts';
import { securityGroupRoutes } from '../modules/security-groups/index.ts';
import type { App } from '../app.ts';
import type { AppDependencies } from './container.ts';

/**
 * Registers every feature module as an encapsulated Fastify plugin, in one place, so the
 * order and the URL layout of the API are visible at a glance.
 *
 * Everything under `config.api.v1Prefix` sits behind the auth guard (deny by default); a route
 * opts out with `config: { public: true }`.
 */
export async function registerModules(
  app: App,
  options: { config: AppConfig; dependencies: AppDependencies },
): Promise<void> {
  const { config, dependencies } = options;

  await app.register(healthPlugin, {
    prefix: '/health',
    checkReadiness: dependencies.checkReadiness,
  });

  await app.register(
    async (api) => {
      await api.register(cookie);
      await api.register(authGuardPlugin, {
        authenticateSession: dependencies.auth.authenticateSession,
        session: config.auth.session,
        accessDenials: dependencies.auth.accessDenials,
      });

      await api.register(authRoutes, {
        prefix: '/auth',
        loginWithPassword: dependencies.auth.loginWithPassword,
        logout: dependencies.auth.logout,
        getCurrentUser: dependencies.auth.getCurrentUser,
        changeOwnPassword: dependencies.auth.changeOwnPassword,
        session: config.auth.session,
      });
      await api.register(usersRoutes, {
        prefix: '/users',
        listUsers: dependencies.auth.listUsers,
        ...dependencies.users,
        authorizePermission: dependencies.auth.authorizePermission,
      });
      await api.register(moduleCatalogRoutes, {
        prefix: '/modules',
        ...dependencies.moduleCatalog,
        authorizePermission: dependencies.auth.authorizePermission,
      });
      await api.register(roleRoutes, {
        prefix: '/roles',
        ...dependencies.roles,
        authorizePermission: dependencies.auth.authorizePermission,
      });
      await api.register(permissionRoutes, {
        prefix: '/permissions',
        ...dependencies.permissions,
        authorizePermission: dependencies.auth.authorizePermission,
      });
      await api.register(securityGroupRoutes, {
        prefix: '/security-groups',
        ...dependencies.securityGroups,
      });
      await api.register(notificationRoutes, {
        prefix: '/notifications',
        ...dependencies.notifications,
        authorizePermission: dependencies.auth.authorizePermission,
      });
      await api.register(navigationRoutes, {
        prefix: '/navigation',
        getNavigation: dependencies.moduleCatalog.getNavigation,
      });
    },
    { prefix: config.api.v1Prefix },
  );
}
