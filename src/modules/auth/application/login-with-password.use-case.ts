import { AuthenticationError, AuthorizationError } from '../../../shared/errors/index.ts';
import {
  canSignIn,
  normalizeLogin,
  type UserAccount,
  DELETED_STATUS,
} from '../domain/user-account.ts';
import type {
  AuthenticationEventRecorder,
  Clock,
  EffectivePermissionReader,
  PasswordHasher,
  SessionRepository,
  SessionTokens,
  UserAccountRepository,
} from './ports/auth-ports.ts';
import { nextExpiry, type SessionTimeouts } from './session-policy.ts';

export interface LoginWithPasswordInput {
  readonly login: string;
  readonly password: string;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

export interface SignedInSession {
  /** Opaque token for the session cookie. Never log or return it in a body. */
  readonly sessionToken: string;
  readonly expiresAt: Date;
  readonly user: UserAccount;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly mustChangePassword: boolean;
}

export type LoginWithPassword = (input: LoginWithPasswordInput) => Promise<SignedInSession>;

export interface LoginWithPasswordDependencies {
  readonly users: UserAccountRepository;
  readonly sessions: SessionRepository;
  readonly hasher: PasswordHasher;
  readonly tokens: SessionTokens;
  readonly events: AuthenticationEventRecorder;
  readonly permissions: EffectivePermissionReader;
  readonly clock: Clock;
  readonly timeouts: SessionTimeouts;
  readonly lockout: { readonly maxFailedAttempts: number; readonly lockoutMinutes: number };
}

/** Same answer for an unknown user and a wrong password, so accounts cannot be enumerated. */
const invalidCredentials = () =>
  new AuthenticationError('INVALID_CREDENTIALS', 'The email or the password is not correct.');

/**
 * Password sign-in: verifies the credential (Argon2id), applies the lockout policy, opens a
 * server-side session and records the attempt. Accounts that are not ACTIVE are rejected only
 * after the password was proven, so their status is never revealed to a guesser.
 */
export function createLoginWithPassword(deps: LoginWithPasswordDependencies): LoginWithPassword {
  // Hash verified for unknown users, so both paths take about the same time.
  let decoyHash: Promise<string> | undefined;
  const decoy = () => (decoyHash ??= deps.hasher.hash('decoy-password-never-valid'));

  return async (input) => {
    const now = deps.clock.now();
    const context = { ipAddress: input.ipAddress, userAgent: input.userAgent, sessionId: null };
    const record = await deps.users.findForPasswordLogin(normalizeLogin(input.login));

    // A deleted account (logical deletion) answers exactly like one that never existed.
    if (record === null || record.credential === null || record.user.status === DELETED_STATUS) {
      await deps.hasher.verify(await decoy(), input.password);
      await deps.events.record({
        ...context,
        type: 'LOGIN_FAILED',
        userId: record?.user.id ?? null,
        failureReason:
          record === null
            ? 'UNKNOWN_USER'
            : record.user.status === DELETED_STATUS
              ? 'USER_DELETED'
              : 'NO_PASSWORD_CREDENTIAL',
      });
      throw invalidCredentials();
    }

    const { user, credential } = record;
    if (credential.lockedUntil !== null && credential.lockedUntil > now) {
      await deps.events.record({
        ...context,
        type: 'LOGIN_FAILED',
        userId: user.id,
        failureReason: 'ACCOUNT_LOCKED',
      });
      throw new AuthenticationError(
        'ACCOUNT_LOCKED',
        'Too many failed attempts. Try again in a few minutes.',
      );
    }

    if (!(await deps.hasher.verify(credential.passwordHash, input.password))) {
      const attempts = credential.failedAttempts + 1;
      const locks = attempts >= deps.lockout.maxFailedAttempts;
      const lockedUntil = locks
        ? new Date(now.getTime() + deps.lockout.lockoutMinutes * 60_000)
        : null;
      await deps.users.recordFailedAttempt(user.id, lockedUntil);
      await deps.events.record({
        ...context,
        type: locks ? 'ACCOUNT_LOCKED' : 'LOGIN_FAILED',
        userId: user.id,
        failureReason: 'WRONG_PASSWORD',
      });
      throw invalidCredentials();
    }

    if (!canSignIn(user)) {
      await deps.events.record({
        ...context,
        type: 'LOGIN_FAILED',
        userId: user.id,
        failureReason: `STATUS_${user.status}`,
      });
      throw new AuthorizationError('ACCOUNT_NOT_ACTIVE', 'This account is not active.');
    }

    if (deps.hasher.needsRehash(credential.passwordHash)) {
      await deps.users.updatePasswordHash(user.id, await deps.hasher.hash(input.password));
    }

    const sessionToken = deps.tokens.generate();
    const session = await deps.sessions.create({
      userId: user.id,
      tokenHash: deps.tokens.digest(sessionToken),
      expiresAt: nextExpiry(deps.timeouts, now, now),
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });
    await deps.users.recordSuccessfulLogin(user.id, now);
    await deps.events.record({
      ...context,
      type: 'LOGIN_SUCCEEDED',
      userId: user.id,
      sessionId: session.id,
      failureReason: null,
    });

    return {
      sessionToken,
      expiresAt: session.expiresAt,
      user,
      roles: await deps.permissions.listRoleNames(user.id),
      permissions: await deps.permissions.listCodes(user.id),
      mustChangePassword: credential.mustChangePassword,
    };
  };
}
