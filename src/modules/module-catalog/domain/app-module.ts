import { ValidationError, type FieldViolation } from '../../../shared/errors/index.ts';

/**
 * A module of the application catalog (`config.modules`): what the menu shows and what
 * permissions hang from.
 *
 * - GROUP: a parent that only holds other modules. It has no route of its own.
 * - PAGE: a screen. Top-level ("single") or inside a GROUP ("child").
 *
 * The code and the route are derived from the hierarchy: a module's code is its parent's code
 * plus its slug (`configuracion.roles`), and a page's route is the code with slashes
 * (`/configuracion/roles`). They are never typed by hand, so they stay consistent when a
 * module is renamed or moved.
 */
export const MODULE_TYPES = ['GROUP', 'PAGE'] as const;
export type ModuleType = (typeof MODULE_TYPES)[number];

/** Icons the frontend can draw (Material Symbols names). Anything else is stored as no icon. */
export const MODULE_ICONS = [
  'AccountBalance',
  'Analytics',
  'Apps',
  'Assessment',
  'Assignment',
  'AttachMoney',
  'Badge',
  'BarChart',
  'Build',
  'Business',
  'CalendarMonth',
  'Category',
  'Chat',
  'Cloud',
  'Dashboard',
  'Description',
  'Event',
  'Extension',
  'Folder',
  'Group',
  'Help',
  'History',
  'Home',
  'Inventory',
  'Key',
  'LocalShipping',
  'Lock',
  'Mail',
  'Map',
  'Notifications',
  'People',
  'Person',
  'Public',
  'Receipt',
  'School',
  'Security',
  'Settings',
  'ShoppingCart',
  'Storage',
  'Store',
  'Task',
  'Tune',
  'ViewModule',
  'Work',
] as const;
export type ModuleIcon = (typeof MODULE_ICONS)[number];

export const isModuleIcon = (value: string): value is ModuleIcon =>
  (MODULE_ICONS as readonly string[]).includes(value);

export interface AppModule {
  readonly id: number;
  readonly parentId: number | null;
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  readonly type: ModuleType;
  readonly route: string | null;
  readonly icon: ModuleIcon | null;
  readonly sortOrder: number;
  readonly isVisible: boolean;
  readonly isActive: boolean;
  /** Shipped with the platform: the backend relies on its code, so it cannot be moved or removed. */
  readonly isSystem: boolean;
}

export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SLUG_MAX_LENGTH = 40;
export const NAME_MAX_LENGTH = 80;
export const DESCRIPTION_MAX_LENGTH = 300;
/** Levels of nesting the menu supports: group › group › page. */
export const MAX_MODULE_DEPTH = 3;
/** First path segments the frontend already uses for its own screens. */
export const RESERVED_TOP_LEVEL_SLUGS: readonly string[] = ['api', 'auth', 'health'];

const SEPARATOR = '.';

/** Last segment of the code: the part of the URL this module adds. */
export const slugOf = (code: string): string => code.slice(code.lastIndexOf(SEPARATOR) + 1);

export const depthOf = (code: string): number => code.split(SEPARATOR).length;

export const childCode = (parentCode: string | null, slug: string): string =>
  parentCode === null ? slug : `${parentCode}${SEPARATOR}${slug}`;

/** `configuracion.roles` → `/configuracion/roles`. Groups have no route. */
export const routeFor = (type: ModuleType, code: string): string | null =>
  type === 'GROUP' ? null : `/${code.split(SEPARATOR).join('/')}`;

/** Whether `code` is `ancestorCode` itself or lives somewhere below it. */
export const isWithin = (code: string, ancestorCode: string): boolean =>
  code === ancestorCode || code.startsWith(`${ancestorCode}${SEPARATOR}`);

export interface ModuleFields {
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
}

/** Trims and validates the free-text fields; throws a ValidationError listing every problem. */
export function normalizeModuleFields(input: ModuleFields): ModuleFields {
  const name = input.name.trim();
  const slug = input.slug.trim();
  const description = input.description?.trim() ?? '';
  const violations: FieldViolation[] = [];

  if (name.length === 0 || name.length > NAME_MAX_LENGTH) {
    violations.push({ field: 'name', message: `Must have 1 to ${NAME_MAX_LENGTH} characters.` });
  }
  if (slug.length > SLUG_MAX_LENGTH || !SLUG_PATTERN.test(slug)) {
    violations.push({
      field: 'slug',
      message: `Lowercase letters, digits and single hyphens, up to ${SLUG_MAX_LENGTH} characters.`,
    });
  }
  if (description.length > DESCRIPTION_MAX_LENGTH) {
    violations.push({
      field: 'description',
      message: `Must have at most ${DESCRIPTION_MAX_LENGTH} characters.`,
    });
  }
  if (violations.length > 0) throw new ValidationError('The module is not valid.', violations);

  return { name, slug, description: description.length > 0 ? description : null };
}
