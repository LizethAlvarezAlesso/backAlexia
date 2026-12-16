import { ConflictError, ValidationError } from '../../../shared/errors/index.ts';
import {
  assertPasswordPolicy,
  normalizeLogin,
  type UserAccount,
  type UserStatus,
} from '../domain/user-account.ts';
import type { PasswordHasher, UserAccountRepository } from './ports/auth-ports.ts';

export interface CreateUserWithPasswordInput {
  readonly username: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly status: UserStatus;
  readonly password: string;
  readonly mustChangePassword: boolean;
}

export type CreateUserWithPassword = (input: CreateUserWithPasswordInput) => Promise<UserAccount>;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_PATTERN = /^[a-z0-9._-]{3,64}$/;

/** Creates a user with an email/password credential (administrative bootstrap and, later, the API). */
export function createCreateUserWithPassword(deps: {
  readonly users: UserAccountRepository;
  readonly hasher: PasswordHasher;
}): CreateUserWithPassword {
  return async (input) => {
    const email = normalizeLogin(input.email);
    const username = normalizeLogin(input.username);
    const firstName = input.firstName.trim();
    const lastName = input.lastName.trim();

    const violations = [
      ...(EMAIL_PATTERN.test(email) ? [] : [{ field: 'email', message: 'invalid email' }]),
      ...(USERNAME_PATTERN.test(username)
        ? []
        : [{ field: 'username', message: '3-64 characters: a-z, 0-9, ".", "_" or "-"' }]),
      ...(firstName === '' ? [{ field: 'firstName', message: 'required' }] : []),
      ...(lastName === '' ? [{ field: 'lastName', message: 'required' }] : []),
    ];
    if (violations.length > 0) throw new ValidationError('The user data is not valid.', violations);
    assertPasswordPolicy(input.password);

    if (await deps.users.existsByEmailOrUsername(email, username)) {
      throw new ConflictError('USER_ALREADY_EXISTS', 'A user with that email or username exists.');
    }

    return deps.users.createWithPassword({
      username,
      email,
      firstName,
      lastName,
      status: input.status,
      passwordHash: await deps.hasher.hash(input.password),
      mustChangePassword: input.mustChangePassword,
    });
  };
}
