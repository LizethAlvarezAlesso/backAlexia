// Public interface of the module-catalog module (config.modules: menu, routes, page permissions).
// Other code imports from here, never from its folders.
export type { AppModule, ModuleIcon, ModuleType } from './domain/app-module.ts';
export { MODULE_ICONS, MODULE_TYPES } from './domain/app-module.ts';
export type {
  ChangeContext,
  ModuleCatalogRepository,
  PermissionCodesReader,
} from './application/ports/module-catalog-ports.ts';

// Use cases (wired in src/bootstrap/container.ts).
export {
  createCreateModule,
  createDeleteModule,
  createGetModule,
  createGetNavigation,
  createListModules,
  createUpdateModule,
  type CreateModule,
  type DeleteModule,
  type GetModule,
  type GetNavigation,
  type ListModules,
  type UpdateModule,
} from './application/module-catalog.use-cases.ts';

// Adapters.
export { createPostgresModuleCatalogRepository } from './infrastructure/persistence/module-catalog.repository.ts';

// HTTP.
export {
  moduleCatalogRoutes,
  navigationRoutes,
  MODULES_MANAGE_PERMISSION,
  MODULES_READ_PERMISSION,
  type ModuleCatalogRoutesOptions,
  type NavigationRoutesOptions,
} from './presentation/module-catalog.routes.ts';
