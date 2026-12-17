import { ConflictError } from '../../../shared/errors/index.ts';
import {
  assertPasswordPolicy,
  normalizeUserFields,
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

/** Creates a user with an email/password credential (administrative bootstrap and, later, the API). */
export function createCreateUserWithPassword(deps: {
  readonly users: UserAccountRepository;
  readonly hasher: PasswordHasher;
}): CreateUserWithPassword {
  return async (input) => {
    const { email, username, firstName, lastName } = normalizeUserFields(input);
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
