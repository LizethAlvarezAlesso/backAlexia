import { ValidationError } from '../../../shared/errors/index.ts';

export const USER_STATUSES = ['PENDING', 'ACTIVE', 'SUSPENDED', 'INACTIVE'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

/** A platform user as the rest of the system sees it. Identity is `id`, never the email. */
export interface UserAccount {
  readonly id: string;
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
