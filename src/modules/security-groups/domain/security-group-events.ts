/**
 * Platform events published by the security-groups module (ADR-016). Public contract: consumers
 * depend on the types and payloads below, exported from the module's index.ts. Payload changes
 * are additive; anything else bumps the version. Aggregate `iam.security_group`, id = the group.
 */

/** A person was added to a security group. */
export const SECURITY_GROUP_MEMBER_ADDED = 'iam.security_group_member.added';
export const SECURITY_GROUP_MEMBER_ADDED_VERSION = 1;

export interface SecurityGroupMemberAddedPayload {
  /** The person who joined (the event subject). */
  readonly subjectUserId: number;
  readonly groupId: number;
  readonly groupName: string;
}

/** A member was appointed delegated administrator of a group. */
export const SECURITY_GROUP_ADMIN_APPOINTED = 'iam.security_group_admin.appointed';
export const SECURITY_GROUP_ADMIN_APPOINTED_VERSION = 1;

export interface SecurityGroupAdminAppointedPayload {
  /** The appointed person (the event subject). */
  readonly subjectUserId: number;
  readonly groupId: number;
  readonly groupName: string;
  /** End of the appointment (ISO 8601), or null when it does not expire. */
  readonly validUntil: string | null;
}
