import { describe, expect, it, vi } from 'vitest';
import { createChangeOwnPassword } from '../../../../src/modules/auth/application/change-password.use-case.ts';
import type {
  PasswordHasher,
  SessionRepository,
  UserAccountRepository,
} from '../../../../src/modules/auth/application/ports/auth-ports.ts';
import type {
  ChangeContext,
  UserAdministrationRepository,
  UserDetail,
} from '../../../../src/modules/auth/application/ports/user-admin-ports.ts';
import {
  createCreateUser,
  createDeleteUser,
  createGetUser,
  createResetUserPassword,
  createRevokeUserSessions,
  createSetUserStatus,
  createUpdateUser,
} from '../../../../src/modules/auth/application/user-admin.use-cases.ts';

const ACTOR = 1;
const CLERK = 2;
const BOSS = 3;
const GONE = 4;
const PAUSED = 5;
const NEW_USER = 6;
const NOBODY = 99;
const ME = 7;
const THIS_SESSION = 70;
const [R_VIEWER, R_OLD, R_AUDIT, R_NOPE] = [101, 102, 103, 199];
const CONTEXT: ChangeContext = { actorUserId: ACTOR, requestId: null, ipAddress: null };
const DATE = new Date('2026-12-16T10:00:00.000Z');
const PASSWORD = 'temporal segura 2026';

const user = (id: number, name: string, overrides: Partial<UserDetail> = {}): UserDetail => ({
  id,
  username: name,
  email: `${name}@example.com`,
  firstName: 'Ana',
  lastName: 'Ruiz',
  status: 'ACTIVE',
  emailVerified: true,
  mustChangePassword: false,
  lastLoginAt: null,
  createdAt: DATE,
  updatedAt: DATE,
  roles: [],
  activeSessions: 1,
  ...overrides,
});

const hasher: PasswordHasher = {
  hash: (password) => Promise.resolve(`hashed:${password}`),
  verify: (hash, password) => Promise.resolve(hash === `hashed:${password}`),
  needsRehash: () => false,
};

const ROLES = [
  { id: R_VIEWER, name: 'Consulta', isActive: true, permissionCodes: ['admin.users.read'] },
  { id: R_OLD, name: 'Antiguo', isActive: false, permissionCodes: [] },
  { id: R_AUDIT, name: 'Auditor', isActive: true, permissionCodes: ['admin.audit.read'] },
];

function setup(
  options: {
    otherAdmins?: number;
    adminIds?: number[];
    actorCodes?: string[];
    /** Whether the actor is a global administrator (default: yes). */
    actorIsGlobalAdmin?: boolean;
  } = {},
) {
  const people = new Map<number, UserDetail>([
    [ACTOR, user(ACTOR, 'actor')],
    [CLERK, user(CLERK, 'clerk')],
    [BOSS, user(BOSS, 'boss')],
    [GONE, user(GONE, 'gone', { status: 'DELETED' })],
    [PAUSED, user(PAUSED, 'paused', { status: 'SUSPENDED' })],
  ]);
  const granted: Record<number, string[]> = {
    [CLERK]: ['admin.users.read'],
    [BOSS]: ['admin.users.read', 'admin.audit.read'],
  };
  const repo = {
    findDetail: (id: number) => Promise.resolve(people.get(id) ?? null),
    isTaken: vi.fn((email: string, _username: string, except: number | null) =>
      Promise.resolve([...people.values()].some((p) => p.email === email && p.id !== except)),
    ),
    grantedCodes: (id: number) => Promise.resolve(granted[id] ?? []),
    countOtherActiveAdministrators: () => Promise.resolve(options.otherAdmins ?? 1),
    hasAdministratorRole: (id: number) => Promise.resolve((options.adminIds ?? []).includes(id)),
    findRoles: (ids: readonly number[]) =>
      Promise.resolve(ROLES.filter((role) => ids.includes(role.id))),
    create: vi.fn<UserAdministrationRepository['create']>(() => {
      people.set(NEW_USER, user(NEW_USER, 'new', { mustChangePassword: true }));
      return Promise.resolve(NEW_USER);
    }),
    update: vi.fn<UserAdministrationRepository['update']>(() => Promise.resolve()),
    setStatus: vi.fn<UserAdministrationRepository['setStatus']>(() => Promise.resolve()),
    setTemporaryPassword: vi.fn<UserAdministrationRepository['setTemporaryPassword']>(() =>
      Promise.resolve(),
    ),
    revokeSessions: vi.fn<UserAdministrationRepository['revokeSessions']>(() => Promise.resolve(2)),
    markDeleted: vi.fn<UserAdministrationRepository['markDeleted']>(() => Promise.resolve()),
  } satisfies UserAdministrationRepository;
  /** The actor can read users and manage them, but not audit. */
  const permissionCodes = () =>
    Promise.resolve(options.actorCodes ?? ['admin.users.read', 'admin.users.update']);
  const isGlobalAdministrator = (id: number) =>
    Promise.resolve(
      id === ACTOR ? (options.actorIsGlobalAdmin ?? true) : (options.adminIds ?? []).includes(id),
    );
  return { users: repo, hasher, permissionCodes, isGlobalAdministrator, repo };
}

describe('reading and creating', () => {
  it('treats deleted users as missing', async () => {
    const get = createGetUser(setup());
    await expect(get(CLERK)).resolves.toMatchObject({ id: CLERK });
    await expect(get(GONE)).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
    await expect(get(NOBODY)).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
  });

  it('creates a normalized user with a hashed temporary password', async () => {
    const deps = setup();
    const created = await createCreateUser(deps)(
      {
        firstName: ' Luis ',
        lastName: 'Pérez',
        email: ' Luis@Example.com ',
        username: 'LPerez',
        temporaryPassword: PASSWORD,
      },
      CONTEXT,
    );
    expect(created.mustChangePassword).toBe(true);
    expect(deps.repo.create).toHaveBeenCalledWith(
      {
        firstName: 'Luis',
        lastName: 'Pérez',
        email: 'luis@example.com',
        username: 'lperez',
        passwordHash: `hashed:${PASSWORD}`,
        roleIds: [],
        groupId: null,
      },
      CONTEXT,
    );
  });

  describe('with initial roles', () => {
    const input = (roleIds: number[]) => ({
      firstName: 'Luis',
      lastName: 'Pérez',
      email: 'luis@example.com',
      username: 'lperez',
      temporaryPassword: PASSWORD,
      roleIds,
    });
    const assigner = ['admin.users.read', 'admin.users.create', 'admin.roles.assign'];

    it('saves active roles the actor may give, without duplicates', async () => {
      const deps = setup({ actorCodes: assigner });
      await createCreateUser(deps)(input([R_VIEWER, R_VIEWER]), CONTEXT);
      expect(deps.repo.create).toHaveBeenCalledWith(
        expect.objectContaining({ roleIds: [R_VIEWER] }),
        CONTEXT,
      );
    });

    it('requires the role assignment permission', async () => {
      const deps = setup({ actorCodes: ['admin.users.create', 'admin.users.read'] });
      await expect(createCreateUser(deps)(input([R_VIEWER]), CONTEXT)).rejects.toMatchObject({
        code: 'ROLE_ASSIGNMENT_FORBIDDEN',
      });
      expect(deps.repo.create).not.toHaveBeenCalled();
    });

    it('refuses missing or inactive roles and roles with permissions the actor lacks', async () => {
      const deps = setup({ actorCodes: assigner });
      const create = createCreateUser(deps);
      await expect(create(input([R_NOPE]), CONTEXT)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      await expect(create(input([R_OLD]), CONTEXT)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      await expect(create(input([R_AUDIT]), CONTEXT)).rejects.toMatchObject({
        code: 'ROLE_NOT_GRANTABLE',
      });
      expect(deps.repo.create).not.toHaveBeenCalled();
    });
  });

  it('refuses short passwords and emails already used (deleted users included)', async () => {
    const create = createCreateUser(setup());
    const input = {
      firstName: 'A',
      lastName: 'B',
      email: 'a@b.com',
      username: 'ab_c',
      temporaryPassword: PASSWORD,
    };
    await expect(create({ ...input, temporaryPassword: 'corta' }, CONTEXT)).rejects.toMatchObject({
      code: 'PASSWORD_POLICY_VIOLATION',
    });
    await expect(create({ ...input, email: 'gone@example.com' }, CONTEXT)).rejects.toMatchObject({
      code: 'USER_ALREADY_EXISTS',
    });
  });
});

describe('changing someone', () => {
  it('updates fields, also your own, checking duplicates against others', async () => {
    const deps = setup();
    await createUpdateUser(deps)(CLERK, { firstName: 'Clara' }, CONTEXT);
    expect(deps.repo.update).toHaveBeenCalledWith(
      CLERK,
      { firstName: 'Clara', lastName: 'Ruiz', email: 'clerk@example.com', username: 'clerk' },
      CONTEXT,
    );
    await createUpdateUser(deps)(ACTOR, { lastName: 'Nueva' }, CONTEXT);
    await expect(
      createUpdateUser(deps)(CLERK, { email: 'boss@example.com' }, CONTEXT),
    ).rejects.toMatchObject({ code: 'USER_ALREADY_EXISTS' });
  });

  it('never acts on someone with permissions the actor lacks', async () => {
    const deps = setup();
    for (const run of [
      () => createUpdateUser(deps)(BOSS, { firstName: 'X' }, CONTEXT),
      () => createSetUserStatus(deps)(BOSS, 'SUSPENDED', CONTEXT),
      () => createResetUserPassword(deps)(BOSS, PASSWORD, CONTEXT),
      () => createDeleteUser(deps)(BOSS, CONTEXT),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: 'USER_MORE_PRIVILEGED' });
    }
  });

  it('never suspends, resets, signs out or deletes your own account', async () => {
    const deps = setup();
    for (const run of [
      () => createSetUserStatus(deps)(ACTOR, 'INACTIVE', CONTEXT),
      () => createResetUserPassword(deps)(ACTOR, PASSWORD, CONTEXT),
      () => createRevokeUserSessions(deps)(ACTOR, CONTEXT),
      () => createDeleteUser(deps)(ACTOR, CONTEXT),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: 'OWN_ACCOUNT_ACTION_FORBIDDEN' });
    }
  });

  it('changes status, resets passwords and closes sessions', async () => {
    const deps = setup();
    await createSetUserStatus(deps)(CLERK, 'SUSPENDED', CONTEXT);
    expect(deps.repo.setStatus).toHaveBeenCalledWith(CLERK, 'SUSPENDED', CONTEXT);
    await createSetUserStatus(deps)(PAUSED, 'ACTIVE', CONTEXT);
    expect(deps.repo.setStatus).toHaveBeenCalledWith(PAUSED, 'ACTIVE', CONTEXT);

    await createResetUserPassword(deps)(CLERK, PASSWORD, CONTEXT);
    expect(deps.repo.setTemporaryPassword).toHaveBeenCalledWith(
      CLERK,
      `hashed:${PASSWORD}`,
      CONTEXT,
    );
    await expect(createRevokeUserSessions(deps)(CLERK, CONTEXT)).resolves.toBe(2);
  });

  it('deletes logically and keeps the last administrator', async () => {
    const deps = setup();
    await createDeleteUser(deps)(CLERK, CONTEXT);
    expect(deps.repo.markDeleted).toHaveBeenCalledWith(CLERK, CONTEXT);
    await expect(createDeleteUser(deps)(GONE, CONTEXT)).rejects.toMatchObject({
      code: 'USER_NOT_FOUND',
    });

    const lonely = setup({ otherAdmins: 0, adminIds: [CLERK] });
    await expect(createDeleteUser(lonely)(CLERK, CONTEXT)).rejects.toMatchObject({
      code: 'LAST_ADMINISTRATOR',
    });
    await expect(createSetUserStatus(lonely)(CLERK, 'SUSPENDED', CONTEXT)).rejects.toMatchObject({
      code: 'LAST_ADMINISTRATOR',
    });
    expect(lonely.repo.markDeleted).not.toHaveBeenCalled();
  });

  it('only a global administrator acts on a global administrator, whatever admin.* they hold', async () => {
    // The actor holds every admin.users.* permission the target holds, but not the role.
    const delegate = setup({
      adminIds: [CLERK],
      actorIsGlobalAdmin: false,
      actorCodes: ['admin.users.read', 'admin.users.update', 'admin.users.delete'],
    });
    for (const attempt of [
      () => createDeleteUser(delegate)(CLERK, CONTEXT),
      () => createSetUserStatus(delegate)(CLERK, 'SUSPENDED', CONTEXT),
      () => createResetUserPassword(delegate)(CLERK, PASSWORD, CONTEXT),
      () => createRevokeUserSessions(delegate)(CLERK, CONTEXT),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'GLOBAL_ADMINISTRATOR_PROTECTED' });
    }
    expect(delegate.repo.markDeleted).not.toHaveBeenCalled();
    expect(delegate.repo.setStatus).not.toHaveBeenCalled();

    // A global administrator may, as long as another one remains.
    const admin = setup({ adminIds: [CLERK], otherAdmins: 1 });
    await createDeleteUser(admin)(CLERK, CONTEXT);
    expect(admin.repo.markDeleted).toHaveBeenCalledWith(CLERK, CONTEXT);
  });
});

describe('changing your own password', () => {
  const principal = { userId: ME, sessionId: THIS_SESSION, mustChangePassword: true };
  const context = { ipAddress: null, userAgent: null };

  function deps(currentHash: string | null) {
    const users = {
      findPasswordHash: vi.fn(() => Promise.resolve(currentHash)),
      changeOwnPassword: vi.fn(() => Promise.resolve()),
    };
    const sessions = { revokeAllForUser: vi.fn(() => Promise.resolve()) };
    const record = vi.fn(() => Promise.resolve());
    return {
      users,
      sessions,
      record,
      change: createChangeOwnPassword({
        users: users as unknown as UserAccountRepository,
        sessions: sessions as unknown as SessionRepository,
        hasher,
        events: { record },
        clock: { now: () => DATE },
      }),
    };
  }

  it('replaces it, clears the temporary flag and closes the other sessions', async () => {
    const { change, users, sessions, record } = deps(`hashed:${PASSWORD}`);
    await change(principal, {
      ...context,
      currentPassword: PASSWORD,
      newPassword: 'mi clave nueva 2026',
    });
    expect(users.changeOwnPassword).toHaveBeenCalledWith(ME, 'hashed:mi clave nueva 2026', DATE);
    expect(sessions.revokeAllForUser).toHaveBeenCalledWith(ME, DATE, THIS_SESSION);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ type: 'PASSWORD_CHANGED' }));
  });

  it('asks for the right current password and a different, valid new one', async () => {
    const { change, users } = deps(`hashed:${PASSWORD}`);
    await expect(
      change(principal, {
        ...context,
        currentPassword: 'otra',
        newPassword: 'mi clave nueva 2026',
      }),
    ).rejects.toMatchObject({ code: 'CURRENT_PASSWORD_INVALID' });
    await expect(
      change(principal, { ...context, currentPassword: PASSWORD, newPassword: PASSWORD }),
    ).rejects.toMatchObject({ code: 'PASSWORD_POLICY_VIOLATION' });
    await expect(
      change(principal, { ...context, currentPassword: PASSWORD, newPassword: 'corta' }),
    ).rejects.toMatchObject({ code: 'PASSWORD_POLICY_VIOLATION' });
    expect(users.changeOwnPassword).not.toHaveBeenCalled();
  });
});
