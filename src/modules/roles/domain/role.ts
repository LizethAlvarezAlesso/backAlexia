import { ValidationError, type FieldViolation } from '../../../shared/errors/index.ts';

/** A named set of permissions (`iam.roles`). Code decides with permissions, never with roles. */
export interface Role {
  readonly id: number;
  /** Stable identifier, fixed at creation: `supervisor`, `ventas_consulta`. */
  readonly code: string;
  readonly name: string;
  readonly description: string | null;
  /** Shipped with the platform (e.g. `administrator`): only its name and description change. */
  readonly isSystem: boolean;
  readonly isActive: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface RoleSummary extends Role {
  readonly permissionCount: number;
  /** People with an assignment that has not expired (current or scheduled). */
  readonly userCount: number;
}

export interface RoleDetail extends RoleSummary {
  readonly permissionIds: readonly number[];
}

/** A permission that can be put in a role, with the module it belongs to. */
export interface PermissionEntry {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly action: string;
  readonly moduleId: number;
  readonly moduleCode: string;
  readonly moduleName: string;
}

export const ROLE_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
export type RoleStatus = (typeof ROLE_STATUSES)[number];

export const ROLE_CODE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
export const ROLE_CODE_MAX_LENGTH = 50;
export const ROLE_NAME_MAX_LENGTH = 80;
export const ROLE_DESCRIPTION_MAX_LENGTH = 300;

const invalid = (violations: readonly FieldViolation[]) =>
  new ValidationError('The role is not valid.', violations);

export function normalizeRoleCode(code: string): string {
  const value = code.trim();
  if (value.length < 2 || value.length > ROLE_CODE_MAX_LENGTH || !ROLE_CODE_PATTERN.test(value)) {
    throw invalid([
      {
        field: 'code',
        message: `Lowercase letters, digits and single underscores, 2 to ${ROLE_CODE_MAX_LENGTH} characters, starting with a letter.`,
      },
    ]);
  }
  return value;
}

export function normalizeRoleText(input: {
  readonly name: string;
  readonly description: string | null;
}): { name: string; description: string | null } {
  const name = input.name.trim();
  const description = input.description?.trim() ?? '';
  const violations: FieldViolation[] = [];
  if (name.length === 0 || name.length > ROLE_NAME_MAX_LENGTH) {
    violations.push({
      field: 'name',
      message: `Must have 1 to ${ROLE_NAME_MAX_LENGTH} characters.`,
    });
  }
  if (description.length > ROLE_DESCRIPTION_MAX_LENGTH) {
    violations.push({
      field: 'description',
      message: `Must have at most ${ROLE_DESCRIPTION_MAX_LENGTH} characters.`,
    });
  }
  if (violations.length > 0) throw invalid(violations);
  return { name, description: description.length > 0 ? description : null };
}
