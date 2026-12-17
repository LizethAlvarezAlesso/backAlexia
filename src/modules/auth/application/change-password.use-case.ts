import { ValidationError } from '../../../shared/errors/index.ts';
import { assertPasswordPolicy } from '../domain/user-account.ts';
import type {
  AuthenticationEventRecorder,
  Clock,
  PasswordHasher,
  SessionRepository,
  UserAccountRepository,
} from './ports/auth-ports.ts';
import type { Principal } from './session.use-cases.ts';

export interface ChangeOwnPasswordInput {
  readonly currentPassword: string;
  readonly newPassword: string;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

export type ChangeOwnPassword = (
  principal: Principal,
  input: ChangeOwnPasswordInput,
) => Promise<void>;

/**
 * The signed-in person replaces their password (also the way out of a temporary one). It asks for
 * the current password, so a forgotten open session is not enough to take the account, and it
 * closes every other session.
 */
export function createChangeOwnPassword(deps: {
  readonly users: UserAccountRepository;
  readonly sessions: SessionRepository;
  readonly hasher: PasswordHasher;
  readonly events: AuthenticationEventRecorder;
  readonly clock: Clock;
}): ChangeOwnPassword {
  return async (principal, input) => {
    const hash = await deps.users.findPasswordHash(principal.userId);
    if (hash === null || !(await deps.hasher.verify(hash, input.currentPassword))) {
      // 400, not 401: the session is fine, only the typed password is wrong.
      throw new ValidationError(
        'The current password is wrong.',
        [{ field: 'currentPassword', message: 'wrong password' }],
        { code: 'CURRENT_PASSWORD_INVALID' },
      );
    }
    assertPasswordPolicy(input.newPassword);
    if (input.newPassword === input.currentPassword) {
      throw new ValidationError(
        'The new password must be different.',
        [{ field: 'newPassword', message: 'same as the current one' }],
        { code: 'PASSWORD_POLICY_VIOLATION' },
      );
    }
    const now = deps.clock.now();
    await deps.users.changeOwnPassword(
      principal.userId,
      await deps.hasher.hash(input.newPassword),
      now,
    );
    await deps.sessions.revokeAllForUser(principal.userId, now, principal.sessionId);
    await deps.events.record({
      type: 'PASSWORD_CHANGED',
      userId: principal.userId,
      sessionId: principal.sessionId,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      failureReason: null,
    });
  };
}
