import { ValidationError } from '../../../shared/errors/index.ts';

/**
 * A permission is one action on one module: `<module code>.<action>` (e.g. `admin.users.create`).
 * Effective access follows `iam.has_permission`: a current DENY exception wins; otherwise a current
 * ALLOW exception or an active role grants it; the module and all its ancestors must be active.
 */
export interface Permission {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly action: string;
  readonly description: string | null;
  readonly isActive: boolean;
  /** Comes with the platform: only its name and description change. */
  readonly isSystem: boolean;
  readonly moduleId: number;
  readonly moduleCode: string;
  readonly moduleName: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PermissionSummary extends Permission {
  /** Roles that include it. */
  readonly roleCount: number;
  /** People with an exception (ALLOW or DENY) that has not expired. */
  readonly exceptionCount: number;
}

/** Every module screen gets `access`; it is created with the module and never by hand. */
export const ACCESS_ACTION = 'access';
export const ACTION_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
export const ACTION_MAX_LENGTH = 40;
export const PERMISSION_NAME_MAX_LENGTH = 80;
export const PERMISSION_DESCRIPTION_MAX_LENGTH = 300;

export const permissionCode = (moduleCode: string, action: string) => `${moduleCode}.${action}`;

export function normalizeAction(value: string): string {
  const action = value.trim();
  if (
    action.length < 2 ||
    action.length > ACTION_MAX_LENGTH ||
    !ACTION_PATTERN.test(action) ||
    action === ACCESS_ACTION
  ) {
    throw new ValidationError('The permission is not valid.', [
      {
        field: 'action',
        message:
          action === ACCESS_ACTION
            ? '"access" is created with the module.'
            : `Use 2-${String(ACTION_MAX_LENGTH)} lowercase letters, digits and underscores, starting with a letter.`,
      },
    ]);
  }
  return action;
}

export function normalizePermissionText(input: {
  readonly name: string;
  readonly description: string | null;
}): { name: string; description: string | null } {
  const name = input.name.trim();
  const description = input.description?.trim() ?? '';
  const violations = [];
  if (name.length === 0 || name.length > PERMISSION_NAME_MAX_LENGTH) {
    violations.push({
      field: 'name',
      message: `Use 1-${String(PERMISSION_NAME_MAX_LENGTH)} characters.`,
    });
  }
  if (description.length > PERMISSION_DESCRIPTION_MAX_LENGTH) {
    violations.push({
      field: 'description',
      message: `Use at most ${String(PERMISSION_DESCRIPTION_MAX_LENGTH)} characters.`,
    });
  }
  if (violations.length > 0) throw new ValidationError('The permission is not valid.', violations);
  return { name, description: description === '' ? null : description };
}

// ---------------------------------------------------------------------------------------------
// Access of one person

export const EXCEPTION_EFFECTS = ['ALLOW', 'DENY'] as const;
export type ExceptionEffect = (typeof EXCEPTION_EFFECTS)[number];
export const EXCEPTION_REASON_MIN_LENGTH = 3;
export const EXCEPTION_REASON_MAX_LENGTH = 300;

/** A per-person exception (`iam.user_permissions`). */
export interface PermissionException {
  readonly permissionId: number;
  readonly effect: ExceptionEffect;
  readonly reason: string;
  readonly validFrom: Date;
  readonly validUntil: Date | null;
}

/** A role given to a person (`iam.user_roles`). */
export interface RoleAssignment {
  readonly roleId: number;
  readonly code: string;
  readonly name: string;
  readonly isActive: boolean;
  readonly isSystem: boolean;
  readonly validFrom: Date;
  readonly validUntil: Date | null;
}

export interface AccessSubject {
  readonly id: number;
  readonly displayName: string;
  readonly email: string;
  readonly status: string;
}

/** Whether a dated row applies now. */
export const isCurrent = (row: { validFrom: Date; validUntil: Date | null }, now: Date) =>
  row.validFrom <= now && (row.validUntil === null || row.validUntil > now);
