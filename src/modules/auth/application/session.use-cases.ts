import type { UserAccount } from '../domain/user-account.ts';
import { canSignIn } from '../domain/user-account.ts';
import type {
  AuthenticationEventRecorder,
  Clock,
  EffectivePermissionReader,
  SessionRepository,
  SessionTokens,
  UserAccountRepository,
} from './ports/auth-ports.ts';
import { ACTIVITY_WRITE_INTERVAL_MS, nextExpiry, type SessionTimeouts } from './session-policy.ts';

/** The authenticated caller of a request. */
export interface Principal {
  readonly userId: number;
  readonly sessionId: number;
  /** Until a new password is set, only /auth/me, /auth/logout and /auth/password work. */
  readonly mustChangePassword: boolean;
}

/** Resolves a session token to its principal, or null if the session is not usable. */
export type AuthenticateSession = (sessionToken: string) => Promise<Principal | null>;

export function createAuthenticateSession(deps: {
  readonly sessions: SessionRepository;
  readonly tokens: SessionTokens;
  readonly clock: Clock;
  readonly timeouts: SessionTimeouts;
}): AuthenticateSession {
  return async (sessionToken) => {
    const now = deps.clock.now();
    const session = await deps.sessions.findActiveByTokenHash(
      deps.tokens.digest(sessionToken),
      now,
    );
    if (session === null) return null;

    // Sliding expiry, written at most once per interval.
    if (now.getTime() - session.lastActivityAt.getTime() >= ACTIVITY_WRITE_INTERVAL_MS) {
      await deps.sessions.touch(session.id, now, nextExpiry(deps.timeouts, session.createdAt, now));
    }
    return {
      userId: session.userId,
      sessionId: session.id,
      mustChangePassword: session.mustChangePassword,
    };
  };
}

export interface CurrentUser {
  readonly user: UserAccount;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
}

export type GetCurrentUser = (principal: Principal) => Promise<CurrentUser | null>;

export function createGetCurrentUser(deps: {
  readonly users: UserAccountRepository;
  readonly permissions: EffectivePermissionReader;
}): GetCurrentUser {
  return async (principal) => {
    const user = await deps.users.findById(principal.userId);
    if (user === null || !canSignIn(user)) return null;
    const [roles, permissions] = await Promise.all([
      deps.permissions.listRoleNames(user.id),
      deps.permissions.listCodes(user.id),
    ]);
    return { user, roles, permissions };
  };
}

export type Logout = (
  principal: Principal,
  context: { readonly ipAddress: string | null; readonly userAgent: string | null },
) => Promise<void>;

export function createLogout(deps: {
  readonly sessions: SessionRepository;
  readonly events: AuthenticationEventRecorder;
  readonly clock: Clock;
}): Logout {
  return async (principal, context) => {
    await deps.sessions.revoke(principal.sessionId, deps.clock.now());
    await deps.events.record({
      type: 'LOGOUT',
      userId: principal.userId,
      sessionId: principal.sessionId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      failureReason: null,
    });
  };
}
