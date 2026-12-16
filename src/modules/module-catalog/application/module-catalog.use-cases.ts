import {
  ConflictError,
  DomainError,
  ResourceNotFoundError,
  ValidationError,
} from '../../../shared/errors/index.ts';
import {
  childCode,
  depthOf,
  isWithin,
  MAX_MODULE_DEPTH,
  normalizeModuleFields,
  RESERVED_TOP_LEVEL_SLUGS,
  routeFor,
  slugOf,
  type AppModule,
  type ModuleIcon,
  type ModuleType,
} from '../domain/app-module.ts';
import type {
  ChangeContext,
  ModuleCatalogRepository,
  PermissionCodesReader,
} from './ports/module-catalog-ports.ts';

export const MODULE_LIST_MAX_PAGE_SIZE = 100;
const SORT_ORDER_STEP = 10;

/** Siblings by `sortOrder`, then name; each parent is followed by its children (menu order). */
export function orderAsTree(modules: readonly AppModule[]): AppModule[] {
  const byParent = new Map<string | null, AppModule[]>();
  for (const module of modules) {
    const siblings = byParent.get(module.parentId) ?? [];
    siblings.push(module);
    byParent.set(module.parentId, siblings);
  }
  const ids = new Set(modules.map((module) => module.id));
  const ordered: AppModule[] = [];
  const visit = (parentId: string | null) => {
    const children = [...(byParent.get(parentId) ?? [])].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'es'),
    );
    for (const child of children) {
      ordered.push(child);
      visit(child.id);
    }
  };
  visit(null);
  // Rows whose parent is not in the list (should not happen) still appear, at the end.
  for (const module of modules) {
    if (module.parentId !== null && !ids.has(module.parentId)) ordered.push(module);
  }
  return ordered;
}

// ---------------------------------------------------------------------------------------------
// Listing (administration screen)

export interface ModuleListQuery {
  readonly page: number;
  readonly pageSize: number;
  readonly search: string | null;
  readonly type: ModuleType | null;
}

export interface ModuleListItem extends AppModule {
  readonly slug: string;
  readonly depth: number;
  readonly parentName: string | null;
  readonly childrenCount: number;
}

export type ListModules = (
  query: ModuleListQuery,
) => Promise<{ readonly items: readonly ModuleListItem[]; readonly total: number }>;

export type GetModule = (id: string) => Promise<ModuleListItem>;

/** The catalog in menu order, with the fields the administration screen derives. */
function describe(modules: readonly AppModule[]): ModuleListItem[] {
  const all = orderAsTree(modules);
  const byId = new Map(all.map((module) => [module.id, module]));
  return all.map((module) => ({
    ...module,
    slug: slugOf(module.code),
    depth: depthOf(module.code),
    parentName: module.parentId === null ? null : (byId.get(module.parentId)?.name ?? null),
    childrenCount: all.filter((candidate) => candidate.parentId === module.id).length,
  }));
}

export function createListModules(deps: {
  readonly modules: ModuleCatalogRepository;
}): ListModules {
  return async (query) => {
    const all = describe(await deps.modules.listAll());
    const search = query.search?.trim().toLocaleLowerCase('es') ?? '';
    const pageSize = Math.min(Math.max(1, query.pageSize), MODULE_LIST_MAX_PAGE_SIZE);
    const page = Math.max(0, query.page);

    const matches = all
      .filter((module) => query.type === null || module.type === query.type)
      .filter(
        (module) =>
          search === '' ||
          [module.name, module.code, module.route ?? ''].some((value) =>
            value.toLocaleLowerCase('es').includes(search),
          ),
      );

    return {
      total: matches.length,
      items: matches.slice(page * pageSize, (page + 1) * pageSize),
    };
  };
}

export function createGetModule(deps: { readonly modules: ModuleCatalogRepository }): GetModule {
  return async (id) => {
    const found = describe(await deps.modules.listAll()).find((module) => module.id === id);
    if (found === undefined) throw moduleNotFound();
    return found;
  };
}

// ---------------------------------------------------------------------------------------------
// Navigation (menu of the signed-in user)

export interface NavigationEntry {
  readonly id: string;
  readonly parentId: string | null;
  readonly code: string;
  readonly name: string;
  readonly type: ModuleType;
  readonly route: string | null;
  readonly icon: ModuleIcon | null;
}

export type GetNavigation = (userId: string) => Promise<readonly NavigationEntry[]>;

/**
 * Pure: the modules a user sees. A page needs `<code>.access`; it and every ancestor must be
 * active and visible; a group shows only if something inside it does.
 */
export function selectNavigation(
  modules: readonly AppModule[],
  grantedCodes: ReadonlySet<string>,
): NavigationEntry[] {
  const ordered = orderAsTree(modules);
  const byId = new Map(ordered.map((module) => [module.id, module]));
  const isShown = (module: AppModule): boolean => {
    let current: AppModule | undefined = module;
    while (current !== undefined) {
      if (!current.isActive || !current.isVisible) return false;
      if (current.parentId === null) return true;
      current = byId.get(current.parentId);
    }
    return false; // An ancestor is missing: do not show an orphan.
  };

  const pages = ordered.filter(
    (module) =>
      module.type === 'PAGE' && grantedCodes.has(`${module.code}.access`) && isShown(module),
  );
  const keep = new Set(pages.map((page) => page.id));
  for (const page of pages) {
    for (let parentId = page.parentId; parentId !== null;) {
      keep.add(parentId);
      parentId = byId.get(parentId)?.parentId ?? null;
    }
  }

  return ordered
    .filter((module) => keep.has(module.id))
    .map(({ id, parentId, code, name, type, route, icon }) => ({
      id,
      parentId,
      code,
      name,
      type,
      route,
      icon,
    }));
}

export function createGetNavigation(deps: {
  readonly modules: ModuleCatalogRepository;
  readonly permissionCodes: PermissionCodesReader;
}): GetNavigation {
  return async (userId) => {
    const [modules, codes] = await Promise.all([
      deps.modules.listAll(),
      deps.permissionCodes(userId),
    ]);
    return selectNavigation(modules, new Set(codes));
  };
}

// ---------------------------------------------------------------------------------------------
// Create, update, delete

export interface CreateModuleInput {
  readonly name: string;
  readonly slug: string;
  readonly type: ModuleType;
  readonly parentId: string | null;
  readonly icon: ModuleIcon | null;
  readonly description: string | null;
  readonly sortOrder: number | null;
  readonly isVisible: boolean;
  readonly isActive: boolean;
}

export interface UpdateModuleInput {
  readonly name?: string;
  readonly slug?: string;
  readonly parentId?: string | null;
  readonly icon?: ModuleIcon | null;
  readonly description?: string | null;
  readonly sortOrder?: number;
  readonly isVisible?: boolean;
  readonly isActive?: boolean;
}

export type CreateModule = (input: CreateModuleInput, context: ChangeContext) => Promise<AppModule>;
export type UpdateModule = (
  id: string,
  input: UpdateModuleInput,
  context: ChangeContext,
) => Promise<AppModule>;
export type DeleteModule = (id: string, context: ChangeContext) => Promise<void>;

const moduleNotFound = () =>
  new ResourceNotFoundError('MODULE_NOT_FOUND', 'The module does not exist.');

const invalid = (field: string, message: string) =>
  new ValidationError('The module is not valid.', [{ field, message }]);

function resolveParent(all: readonly AppModule[], parentId: string | null): AppModule | null {
  if (parentId === null) return null;
  const parent = all.find((module) => module.id === parentId);
  if (parent?.type !== 'GROUP') throw invalid('parentId', 'The parent must be an existing group.');
  return parent;
}

function assertSlugAllowed(parent: AppModule | null, slug: string) {
  if (parent === null && RESERVED_TOP_LEVEL_SLUGS.includes(slug)) {
    throw invalid('slug', `"${slug}" is reserved at the top level.`);
  }
}

/** The code must be free, ignoring the subtree that is being renamed (it moves along). */
function assertCodeFree(all: readonly AppModule[], code: string, movingFrom: string | null) {
  const taken = all.some(
    (module) =>
      isWithin(module.code, code) && (movingFrom === null || !isWithin(module.code, movingFrom)),
  );
  if (taken) {
    throw new ConflictError('MODULE_ALREADY_EXISTS', 'Another module already uses that route.');
  }
}

export function createCreateModule(deps: {
  readonly modules: ModuleCatalogRepository;
}): CreateModule {
  return async (input, context) => {
    const fields = normalizeModuleFields(input);
    const all = await deps.modules.listAll();
    const parent = resolveParent(all, input.parentId);
    assertSlugAllowed(parent, fields.slug);

    const code = childCode(parent?.code ?? null, fields.slug);
    if (depthOf(code) > MAX_MODULE_DEPTH) {
      throw invalid('parentId', `Modules can be nested at most ${MAX_MODULE_DEPTH} levels.`);
    }
    assertCodeFree(all, code, null);

    const siblings = all.filter((module) => module.parentId === input.parentId);
    const sortOrder =
      input.sortOrder ??
      siblings.reduce((max, module) => Math.max(max, module.sortOrder), 0) + SORT_ORDER_STEP;

    return deps.modules.create(
      {
        parentId: parent?.id ?? null,
        code,
        name: fields.name,
        description: fields.description,
        type: input.type,
        route: routeFor(input.type, code),
        icon: input.icon,
        sortOrder,
        isVisible: input.isVisible,
        isActive: input.isActive,
      },
      context,
    );
  };
}

export function createUpdateModule(deps: {
  readonly modules: ModuleCatalogRepository;
}): UpdateModule {
  return async (id, input, context) => {
    const all = await deps.modules.listAll();
    const current = all.find((module) => module.id === id);
    if (current === undefined) throw moduleNotFound();

    const fields = normalizeModuleFields({
      name: input.name ?? current.name,
      slug: input.slug ?? slugOf(current.code),
      description: input.description === undefined ? current.description : input.description,
    });
    const parentId = input.parentId === undefined ? current.parentId : input.parentId;
    const isVisible = input.isVisible ?? current.isVisible;
    const isActive = input.isActive ?? current.isActive;

    const moves =
      parentId !== current.parentId ||
      fields.slug !== slugOf(current.code) ||
      isVisible !== current.isVisible ||
      isActive !== current.isActive;
    if (current.isSystem && moves) {
      throw new DomainError(
        'MODULE_IS_SYSTEM',
        'Platform modules keep their route and state; only name, description, icon and order change.',
      );
    }

    const parent = resolveParent(all, parentId);
    if (parent !== null && isWithin(parent.code, current.code)) {
      throw invalid('parentId', 'A module cannot be placed inside itself.');
    }
    assertSlugAllowed(parent, fields.slug);

    const code = childCode(parent?.code ?? null, fields.slug);
    let codeChange: { from: string; to: string } | null = null;
    if (code !== current.code) {
      const deepest = all
        .filter((module) => isWithin(module.code, current.code))
        .reduce((max, module) => Math.max(max, depthOf(module.code)), depthOf(current.code));
      if (depthOf(code) + deepest - depthOf(current.code) > MAX_MODULE_DEPTH) {
        throw invalid('parentId', `Modules can be nested at most ${MAX_MODULE_DEPTH} levels.`);
      }
      assertCodeFree(all, code, current.code);
      codeChange = { from: current.code, to: code };
    }

    const updated = await deps.modules.update(
      id,
      {
        parentId,
        name: fields.name,
        description: fields.description,
        icon: input.icon === undefined ? current.icon : input.icon,
        sortOrder: input.sortOrder ?? current.sortOrder,
        isVisible,
        isActive,
        codeChange,
      },
      context,
    );
    if (updated === null) throw moduleNotFound();
    return updated;
  };
}

export function createDeleteModule(deps: {
  readonly modules: ModuleCatalogRepository;
}): DeleteModule {
  return async (id, context) => {
    const all = await deps.modules.listAll();
    const current = all.find((module) => module.id === id);
    if (current === undefined) throw moduleNotFound();
    if (current.isSystem) {
      throw new DomainError('MODULE_IS_SYSTEM', 'Platform modules cannot be deleted.');
    }
    if (all.some((module) => module.parentId === id)) {
      throw new ConflictError(
        'MODULE_HAS_CHILDREN',
        'Move or delete the modules inside this group first.',
      );
    }
    if (!(await deps.modules.remove(id, context))) throw moduleNotFound();
  };
}
