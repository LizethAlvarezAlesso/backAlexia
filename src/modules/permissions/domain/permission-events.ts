/**
 * Platform events published by the permissions module (ADR-016). Public contract: consumers
 * depend on the type and payload below, exported from the module's index.ts. Payload changes are
 * additive; anything else bumps the version.
 */

/** The global roles of a person were replaced. Aggregate `auth.user`, id = the person. */
export const USER_ROLES_CHANGED = 'iam.user_roles.changed';
export const USER_ROLES_CHANGED_VERSION = 1;

export interface UserRolesChangedPayload {
  /** The person whose roles changed (the event subject). */
  readonly subjectUserId: number;
  /** Names of the roles the person holds after the change, sorted. */
  readonly roleNames: readonly string[];
}
