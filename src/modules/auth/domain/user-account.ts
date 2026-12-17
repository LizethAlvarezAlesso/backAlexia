import { ValidationError } from '../../../shared/errors/index.ts';

export const USER_STATUSES = ['PENDING', 'ACTIVE', 'SUSPENDED', 'INACTIVE', 'DELETED'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

/**
 * Logical deletion: the row stays (audit trail, foreign keys) but the person cannot sign in, is
 * not listed and cannot be changed. There is no physical DELETE of users.
 */
export const DELETED_STATUS = 'DELETED' satisfies UserStatus;
/** Statuses an administrator can set directly (DELETED only through deletion). */
export const MANAGEABLE_STATUSES = ['ACTIVE', 'SUSPENDED', 'INACTIVE'] as const;
export type ManageableStatus = (typeof MANAGEABLE_STATUSES)[number];
/** Statuses shown in the user list and accepted as its filter. */
export const LISTED_STATUSES = ['PENDING', 'ACTIVE', 'SUSPENDED', 'INACTIVE'] as const;

/** A platform user as the rest of the system sees it. Identity is `id`, never the email. */
export interface UserAccount {
  readonly id: number;
  readonly username: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly status: UserStatus;
  readonly emailVerified: boolean;
}

/** Only ACTIVE users may sign in or keep using a session. */
export function canSignIn(user: Pick<UserAccount, 'status'>): boolean {
  return user.status === 'ACTIVE';
}

/** Emails and usernames are compared case-insensitively (unique lower() indexes). */
export function normalizeLogin(value: string): string {
  return value.trim().toLowerCase();
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_PATTERN = /^[a-z0-9._-]{3,64}$/;
export const USER_NAME_MAX_LENGTH = 100;
export const EMAIL_MAX_LENGTH = 254;

export interface UserFields {
  readonly username: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
}

/** Trims and lower-cases what identifies a person and checks the shape of every field. */
export function normalizeUserFields(input: UserFields): UserFields {
  const email = normalizeLogin(input.email);
  const username = normalizeLogin(input.username);
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  const violations = [
    ...(EMAIL_PATTERN.test(email) && email.length <= EMAIL_MAX_LENGTH
      ? []
      : [{ field: 'email', message: 'invalid email' }]),
    ...(USERNAME_PATTERN.test(username)
      ? []
      : [{ field: 'username', message: '3-64 characters: a-z, 0-9, ".", "_" or "-"' }]),
    ...(firstName === '' || firstName.length > USER_NAME_MAX_LENGTH
      ? [{ field: 'firstName', message: 'required, at most 100 characters' }]
      : []),
    ...(lastName === '' || lastName.length > USER_NAME_MAX_LENGTH
      ? [{ field: 'lastName', message: 'required, at most 100 characters' }]
      : []),
  ];
  if (violations.length > 0) throw new ValidationError('The user data is not valid.', violations);
  return { email, username, firstName, lastName };
}

export const PASSWORD_MIN_LENGTH = 12;
/** Upper bound so a huge input cannot make hashing a denial-of-service vector. */
export const PASSWORD_MAX_LENGTH = 128;

/**
 * Password rules (NIST SP 800-63B): length matters, composition rules do not. Breached-password
 * screening can be added behind a port later.
 */
export function assertPasswordPolicy(password: string): void {
  const length = Array.from(password).length; // code points, not UTF-16 units
  if (length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH) {
    throw new ValidationError(
      `The password must have between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters.`,
      [{ field: 'password', message: 'length out of range' }],
      { code: 'PASSWORD_POLICY_VIOLATION' },
    );
  }
  if (password.trim() !== password || password.trim() === '') {
    throw new ValidationError(
      'The password must not start or end with spaces.',
      [{ field: 'password', message: 'leading or trailing spaces' }],
      { code: 'PASSWORD_POLICY_VIOLATION' },
    );
  }
}
