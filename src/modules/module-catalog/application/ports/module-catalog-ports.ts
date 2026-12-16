import type { AppModule, ModuleIcon, ModuleType } from '../../domain/app-module.ts';

/** Who did it and from where: written to `audit.events` together with the change. */
export interface ChangeContext {
  readonly actorUserId: string;
  readonly requestId: string | null;
  readonly ipAddress: string | null;
}

export interface NewAppModule {
  readonly parentId: string | null;
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly type: ModuleType;
  readonly route: string | null;
  readonly icon: ModuleIcon | null;
  readonly sortOrder: number;
  readonly isVisible: boolean;
  readonly isActive: boolean;
}

export interface AppModuleUpdate {
  readonly parentId: string | null;
  readonly name: string;
  readonly description: string | null;
  readonly icon: ModuleIcon | null;
  readonly sortOrder: number;
  readonly isVisible: boolean;
  readonly isActive: boolean;
  /**
   * Set when the slug or the parent changed: every code (and route, and permission code) that
   * starts with `from` is rewritten to start with `to`, for the module and all its descendants.
   */
  readonly codeChange: { readonly from: string; readonly to: string } | null;
}

/**
 * `config.modules` plus the rows that depend on it. Each mutation runs in one SERIALIZABLE
 * transaction (as the schema requires for hierarchy changes) and writes its audit event in it.
 */
export interface ModuleCatalogRepository {
  /** The whole catalog. It is small (tens of rows), so callers filter and page in memory. */
  readonly listAll: () => Promise<readonly AppModule[]>;
  /**
   * Inserts the module. A PAGE also gets its `<code>.access` permission, granted to the
   * `administrator` role when that role exists, so whoever manages modules can open it.
   */
  readonly create: (module: NewAppModule, context: ChangeContext) => Promise<AppModule>;
  readonly update: (
    id: string,
    changes: AppModuleUpdate,
    context: ChangeContext,
  ) => Promise<AppModule | null>;
  /** Removes the module, its permissions and their assignments. False if it did not exist. */
  readonly remove: (id: string, context: ChangeContext) => Promise<boolean>;
}

/** Effective permission codes of a user, with the same rules as `iam.has_permission`. */
export type PermissionCodesReader = (userId: string) => Promise<readonly string[]>;
