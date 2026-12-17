import { describe, expect, it, vi } from 'vitest';
import { createCreateUserWithPassword } from '../../../../src/modules/auth/application/create-user-with-password.use-case.ts';
import { createListUsers } from '../../../../src/modules/auth/application/list-users.use-case.ts';
import { createLoginWithPassword } from '../../../../src/modules/auth/application/login-with-password.use-case.ts';
import {
  createAuthorizePermission,
  createListNavigationPermissions,
  SECURITY_GROUPS_ACCESS_PERMISSION,
} from '../../../../src/modules/auth/application/authorization.use-cases.ts';
import type {
  AuthenticationEvent,
  EffectivePermissionReader,
  NewSession,
  NewUserWithPassword,
  PasswordHasher,
  PasswordLoginRecord,
  SessionRecord,
  SessionRepository,
  UserAccountRepository,
} from '../../../../src/modules/auth/application/ports/auth-ports.ts';
import {
  createAuthenticateSession,
  createGetCurrentUser,
  createLogout,
} from '../../../../src/modules/auth/application/session.use-cases.ts';
import { nextExpiry } from '../../../../src/modules/auth/application/session-policy.ts';
import type { UserAccount } from '../../../../src/modules/auth/domain/user-account.ts';

const SESSION_1 = 41;
const NOW = new Date('2026-12-15T10:00:00.000Z');
const clock = { now: () => NOW };
const timeouts = { idleTimeoutMinutes: 60, absoluteTimeoutHours: 12 };
const lockout = { maxFailedAttempts: 3, lockoutMinutes: 15 };

/** What PostgreSQL would answer for one person (iam.get_effective_permissions and friends). */
function permissionReader(
  codes: readonly string[],
  roleNames: readonly string[],
  options: { managesAnyGroup?: boolean; globalAdministrator?: boolean } = {},
): EffectivePermissionReader {
  return {
    listCodes: () => Promise.resolve(codes),
    hasPermission: (_userId, code) => Promise.resolve(codes.includes(code)),
    listRoleNames: () => Promise.resolve(roleNames),
    isGlobalAdministrator: () => Promise.resolve(options.globalAdministrator ?? false),
    canManageGroup: () => Promise.resolve(options.managesAnyGroup ?? false),
    managesAnyGroup: () => Promise.resolve(options.managesAnyGroup ?? false),
  };
}

const USER: UserAccount = {
  id: 1,
  username: 'ana',
  email: 'ana@example.com',
  firstName: 'Ana',
  lastName: 'López',
  status: 'ACTIVE',
  emailVerified: false,
};

/** Plain-text "hasher" so tests stay fast; the Argon2 adapter has its own test. */
const hasher: PasswordHasher = {
  hash: (password) => Promise.resolve(`hashed:${password}`),
  verify: (hash, password) => Promise.resolve(hash === `hashed:${password}`),
  needsRehash: (hash) => hash.startsWith('old:'),
};

function credential(overrides: Partial<NonNullable<PasswordLoginRecord['credential']>> = {}) {
  return {
    passwordHash: 'hashed:correct horse battery',
    failedAttempts: 0,
    lockedUntil: null,
    mustChangePassword: false,
    ...overrides,
  };
}

function fakeUsers(record: PasswordLoginRecord | null): UserAccountRepository {
  return {
    findForPasswordLogin: vi.fn(() => Promise.resolve(record)),
    findById: vi.fn(() => Promise.resolve(record?.user ?? null)),
    existsByEmailOrUsername: vi.fn(() => Promise.resolve(false)),
    createWithPassword: vi.fn((input: NewUserWithPassword) =>
      Promise.resolve({ ...USER, email: input.email, username: input.username }),
    ),
    recordFailedAttempt: vi.fn(() => Promise.resolve()),
    recordSuccessfulLogin: vi.fn(() => Promise.resolve()),
    updatePasswordHash: vi.fn(() => Promise.resolve()),
    findPasswordHash: vi.fn(() => Promise.resolve(record?.credential?.passwordHash ?? null)),
    changeOwnPassword: vi.fn(() => Promise.resolve()),
  };
}

function fakeSessions(found: SessionRecord | null = null): SessionRepository {
  return {
    create: vi.fn((input: NewSession) =>
      Promise.resolve({
        id: SESSION_1,
        userId: input.userId,
        createdAt: NOW,
        expiresAt: input.expiresAt,
        lastActivityAt: NOW,
        mustChangePassword: false,
      }),
    ),
    findActiveByTokenHash: vi.fn(() => Promise.resolve(found)),
    touch: vi.fn(() => Promise.resolve()),
    revoke: vi.fn(() => Promise.resolve()),
    revokeAllForUser: vi.fn(() => Promise.resolve()),
  };
}

function setupLogin(record: PasswordLoginRecord | null) {
  const events: AuthenticationEvent[] = [];
  const users = fakeUsers(record);
  const sessions = fakeSessions();
  const login = createLoginWithPassword({
    users,
    sessions,
    hasher,
    tokens: { generate: () => 'raw-token', digest: (token) => `sha:${token}` },
    events: { record: (event) => Promise.resolve(void events.push(event)) },
    permissions: permissionReader(['admin.users.read'], ['Administrador']),
    clock,
    timeouts,
    lockout,
  });
  const attempt = (password: string, loginName = '  ANA@Example.com ') =>
    login({ login: loginName, password, ipAddress: '10.0.0.1', userAgent: 'vitest' });
  return { attempt, users, sessions, events };
}

describe('loginWithPassword', () => {
  it('opens a session, stores only the token digest and resets the failure counter', async () => {
    const { attempt, users, sessions, events } = setupLogin({
      user: USER,
      credential: credential(),
    });

    const result = await attempt('correct horse battery');

    expect(users.findForPasswordLogin).toHaveBeenCalledWith('ana@example.com');
    expect(result).toMatchObject({
      sessionToken: 'raw-token',
      user: USER,
      roles: ['Administrador'],
      permissions: ['admin.users.read'],
      mustChangePassword: false,
    });
    expect(sessions.create).toHaveBeenCalledWith({
      userId: USER.id,
      tokenHash: 'sha:raw-token',
      expiresAt: new Date('2026-12-15T11:00:00.000Z'),
      ipAddress: '10.0.0.1',
      userAgent: 'vitest',
    });
    expect(users.recordSuccessfulLogin).toHaveBeenCalledWith(USER.id, NOW);
    expect(events.map((event) => event.type)).toEqual(['LOGIN_SUCCEEDED']);
  });

  it('answers the same for an unknown user and for a wrong password', async () => {
    const unknown = setupLogin(null);
    const wrong = setupLogin({ user: USER, credential: credential() });

    await expect(unknown.attempt('whatever password')).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    await expect(wrong.attempt('wrong password!!')).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    expect(unknown.events[0]).toMatchObject({
      type: 'LOGIN_FAILED',
      failureReason: 'UNKNOWN_USER',
    });
    expect(wrong.users.recordFailedAttempt).toHaveBeenCalledWith(USER.id, null);
  });

  it('rejects users without a password credential (for example Microsoft-only accounts)', async () => {
    const { attempt, events } = setupLogin({ user: USER, credential: null });
    await expect(attempt('anything at all')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(events[0]?.failureReason).toBe('NO_PASSWORD_CREDENTIAL');
  });

  it('locks the account when the failure threshold is reached', async () => {
    const { attempt, users, events } = setupLogin({
      user: USER,
      credential: credential({ failedAttempts: 2 }),
    });

    await expect(attempt('wrong password!!')).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    expect(users.recordFailedAttempt).toHaveBeenCalledWith(
      USER.id,
      new Date('2026-12-15T10:15:00.000Z'),
    );
    expect(events[0]?.type).toBe('ACCOUNT_LOCKED');
  });

  it('refuses a locked account even with the right password', async () => {
    const { attempt, sessions } = setupLogin({
      user: USER,
      credential: credential({ lockedUntil: new Date('2026-12-15T10:05:00.000Z') }),
    });
    await expect(attempt('correct horse battery')).rejects.toMatchObject({
      code: 'ACCOUNT_LOCKED',
    });
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('reveals that an account is not active only after the password is proven', async () => {
    const suspended = { ...USER, status: 'SUSPENDED' as const };
    const { attempt } = setupLogin({ user: suspended, credential: credential() });

    await expect(attempt('wrong password!!')).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    await expect(attempt('correct horse battery')).rejects.toMatchObject({
      code: 'ACCOUNT_NOT_ACTIVE',
    });
  });

  it('upgrades outdated hashes after a successful sign-in', async () => {
    const { attempt, users } = setupLogin({
      user: USER,
      credential: credential({ passwordHash: 'old:x' }),
    });
    // "old:x" never verifies with the fake hasher, so make verification pass for this case.
    vi.spyOn(hasher, 'verify').mockResolvedValueOnce(true);

    await attempt('correct horse battery');
    expect(users.updatePasswordHash).toHaveBeenCalledWith(USER.id, 'hashed:correct horse battery');
  });
});

describe('session lifecycle', () => {
  const tokens = { generate: () => 'raw', digest: (token: string) => `sha:${token}` };
  const record: SessionRecord = {
    id: SESSION_1,
    userId: USER.id,
    createdAt: new Date('2026-12-15T09:00:00.000Z'),
    expiresAt: new Date('2026-12-15T10:30:00.000Z'),
    lastActivityAt: new Date('2026-12-15T09:30:00.000Z'),
    mustChangePassword: false,
  };

  it('resolves a token to its principal and slides the expiry', async () => {
    const sessions = fakeSessions(record);
    const authenticate = createAuthenticateSession({ sessions, tokens, clock, timeouts });

    await expect(authenticate('raw')).resolves.toEqual({
      userId: USER.id,
      sessionId: SESSION_1,
      mustChangePassword: false,
    });
    expect(sessions.findActiveByTokenHash).toHaveBeenCalledWith('sha:raw', NOW);
    expect(sessions.touch).toHaveBeenCalledWith(
      SESSION_1,
      NOW,
      new Date('2026-12-15T11:00:00.000Z'),
    );
  });

  it('does not write activity more than once a minute', async () => {
    const sessions = fakeSessions({ ...record, lastActivityAt: new Date(NOW.getTime() - 10_000) });
    await createAuthenticateSession({ sessions, tokens, clock, timeouts })('raw');
    expect(sessions.touch).not.toHaveBeenCalled();
  });

  it('returns null for an unknown, expired or revoked session', async () => {
    const authenticate = createAuthenticateSession({
      sessions: fakeSessions(null),
      tokens,
      clock,
      timeouts,
    });
    await expect(authenticate('raw')).resolves.toBeNull();
  });

  it('never extends a session past its absolute limit', () => {
    const createdAt = new Date('2026-12-14T23:00:00.000Z');
    expect(nextExpiry(timeouts, createdAt, NOW)).toEqual(new Date('2026-12-15T11:00:00.000Z'));
    expect(nextExpiry(timeouts, createdAt, new Date('2026-12-15T10:40:00.000Z'))).toEqual(
      new Date('2026-12-15T11:00:00.000Z'),
    );
  });

  it('logout revokes the session and records the event', async () => {
    const sessions = fakeSessions();
    const record = vi.fn(() => Promise.resolve());
    await createLogout({ sessions, events: { record }, clock })(
      { userId: USER.id, sessionId: SESSION_1, mustChangePassword: false },
      { ipAddress: null, userAgent: null },
    );
    expect(sessions.revoke).toHaveBeenCalledWith(SESSION_1, NOW);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ type: 'LOGOUT' }));
  });

  it('the current user is null once the account is no longer active', async () => {
    const permissions = permissionReader(['a'], ['Lector']);
    const principal = { userId: USER.id, sessionId: 77, mustChangePassword: false };

    const active = createGetCurrentUser({
      users: fakeUsers({ user: USER, credential: null }),
      permissions,
    });
    await expect(active(principal)).resolves.toEqual({
      user: USER,
      roles: ['Lector'],
      permissions: ['a'],
    });

    const suspended = createGetCurrentUser({
      users: fakeUsers({ user: { ...USER, status: 'SUSPENDED' }, credential: null }),
      permissions,
    });
    await expect(suspended(principal)).resolves.toBeNull();
  });
});

describe('authorizePermission', () => {
  it('allows only permissions the user holds now', async () => {
    const authorize = createAuthorizePermission({
      permissions: permissionReader(['admin.users.read'], ['Administrador']),
    });
    const principal = { userId: USER.id, sessionId: 77, mustChangePassword: false };
    await expect(authorize(principal, 'admin.users.read')).resolves.toBeUndefined();
    await expect(authorize(principal, 'admin.users.create')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
  });

  it('asks PostgreSQL for the single permission instead of listing all of them', async () => {
    const reader = permissionReader(['admin.users.read'], []);
    const listCodes = vi.spyOn(reader, 'listCodes');
    const hasPermission = vi.spyOn(reader, 'hasPermission');
    const authorize = createAuthorizePermission({ permissions: reader });
    await authorize(
      { userId: USER.id, sessionId: 77, mustChangePassword: false },
      'admin.users.read',
    );
    expect(hasPermission).toHaveBeenCalledWith(USER.id, 'admin.users.read');
    expect(listCodes).not.toHaveBeenCalled();
  });
});

describe('listNavigationPermissions', () => {
  it('shows the security-groups screen to a delegated administrator of an active group', async () => {
    const list = createListNavigationPermissions({
      permissions: permissionReader(['operadores.access'], [], { managesAnyGroup: true }),
    });
    await expect(list(USER.id)).resolves.toEqual([
      'operadores.access',
      SECURITY_GROUPS_ACCESS_PERMISSION,
    ]);
  });

  it('adds nothing for people who delegate nothing', async () => {
    const list = createListNavigationPermissions({
      permissions: permissionReader(['operadores.access'], []),
    });
    await expect(list(USER.id)).resolves.toEqual(['operadores.access']);
  });

  it('does not repeat the permission a global holder already has', async () => {
    const list = createListNavigationPermissions({
      permissions: permissionReader([SECURITY_GROUPS_ACCESS_PERMISSION], [], {
        managesAnyGroup: true,
      }),
    });
    await expect(list(USER.id)).resolves.toEqual([SECURITY_GROUPS_ACCESS_PERMISSION]);
  });
});

describe('createUserWithPassword', () => {
  const input = {
    email: ' Lizeth.Example@Example.com ',
    username: 'Lizeth.Example',
    firstName: ' Lizeth ',
    lastName: 'Example Example',
    status: 'ACTIVE' as const,
    password: 'a long enough pass',
    mustChangePassword: false,
  };

  it('normalises the identity and stores only the hash', async () => {
    const users = fakeUsers(null);
    await createCreateUserWithPassword({ users, hasher })(input);
    expect(users.createWithPassword).toHaveBeenCalledWith({
      email: 'lizeth.example@example.com',
      username: 'lizeth.example',
      firstName: 'Lizeth',
      lastName: 'Example Example',
      status: 'ACTIVE',
      passwordHash: 'hashed:a long enough pass',
      mustChangePassword: false,
    });
  });

  it('enforces the password policy', async () => {
    const create = createCreateUserWithPassword({ users: fakeUsers(null), hasher });
    await expect(create({ ...input, password: 'short' })).rejects.toMatchObject({
      code: 'PASSWORD_POLICY_VIOLATION',
    });
    await expect(create({ ...input, password: ' padded password ' })).rejects.toMatchObject({
      code: 'PASSWORD_POLICY_VIOLATION',
    });
  });

  it('validates the identity fields', async () => {
    const create = createCreateUserWithPassword({ users: fakeUsers(null), hasher });
    await expect(
      create({ ...input, email: 'not-an-email', username: 'x', firstName: ' ', lastName: '' }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      violations: [
        { field: 'email', message: 'invalid email' },
        { field: 'username', message: '3-64 characters: a-z, 0-9, ".", "_" or "-"' },
        { field: 'firstName', message: 'required, at most 100 characters' },
        { field: 'lastName', message: 'required, at most 100 characters' },
      ],
    });
  });

  it('refuses duplicates', async () => {
    const users = fakeUsers(null);
    vi.mocked(users.existsByEmailOrUsername).mockResolvedValue(true);
    await expect(createCreateUserWithPassword({ users, hasher })(input)).rejects.toMatchObject({
      code: 'USER_ALREADY_EXISTS',
    });
  });
});

describe('listUsers', () => {
  it('clamps paging and normalises the search', async () => {
    const list = vi.fn(() => Promise.resolve({ items: [], total: 0 }));
    const listUsers = createListUsers({ directory: { list } });

    const rest = { status: null, sort: { field: 'name', direction: 'asc' } } as const;
    await listUsers({ page: -1, pageSize: 1_000, search: '  ', ...rest });
    await listUsers({ page: 2, pageSize: 0, search: ' ana ', ...rest });

    expect(list).toHaveBeenNthCalledWith(1, { page: 0, pageSize: 100, search: null, ...rest });
    expect(list).toHaveBeenNthCalledWith(2, { page: 2, pageSize: 1, search: 'ana', ...rest });
  });
});
