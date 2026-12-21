import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.ts';
import {
  createAuthDependencies,
  createContainer,
  type Container,
} from '../../src/bootstrap/container.ts';
import { runMigrations } from '../../src/shared/database/migrator.ts';
import {
  createPostgresConnection,
  type PostgresConnection,
} from '../../src/shared/database/postgres.ts';
import { startTestDatabase, type TestDatabase } from '../helpers/test-database.ts';
import { buildTestConfig } from '../helpers/test-config.ts';

/**
 * Phase 2: the security-group API end to end against a real PostgreSQL. A global administrator
 * creates groups, catalogs and members and appoints a delegate; the delegate administers access
 * inside their group only, within the catalog, ALLOW only; nothing touches global access.
 */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const silentLogger = pino({ level: 'silent' });
const PASSWORD = 'integration test password';
const BASE = '/api/v1/security-groups';

let database: TestDatabase;
let connection: PostgresConnection;
let container: Container;
let app: App;
let db: pg.Pool;

type Session = { cookie: string; csrf: string };
const people = { admin: 0, ana: 0, beto: 0, carla: 0, dario: 0 };
const perms = { opsAccess: 0, opsRead: 0, opsWrite: 0, adminUsersRead: 0 };
let readerRole = 0;
let admin: Session;
let ana: Session; // delegated administrator of planta_norte
let north = 0;
let south = 0;
let supervisor = 0; // custom role of planta_norte

async function signIn(email: string): Promise<Session> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  const cookies = Object.fromEntries(response.cookies.map((cookie) => [cookie.name, cookie.value]));
  return {
    cookie: `__Host-session=${cookies['__Host-session'] ?? ''}`,
    csrf: cookies['XSRF-TOKEN'] ?? '',
  };
}

function call(
  as: Session,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
) {
  return app.inject({
    method,
    url: `${BASE}${url}`,
    headers:
      method === 'GET' ? { cookie: as.cookie } : { cookie: as.cookie, 'x-xsrf-token': as.csrf },
    ...(payload === undefined ? {} : { payload }),
  });
}
const codeOf = (response: { json: () => unknown }) => (response.json() as { code: string }).code;

async function one<T>(text: string, values: unknown[] = []): Promise<T> {
  return (await db.query(text, values)).rows[0] as T;
}
const effective = async (userId: number) =>
  (
    await db.query<{ code: string }>('SELECT code FROM iam.get_effective_permissions($1) AS code', [
      userId,
    ])
  ).rows.map((row) => row.code);

beforeAll(async () => {
  database = await startTestDatabase();
  const config = buildTestConfig({ DATABASE_URL: database.url });
  await runMigrations({
    config: config.database,
    migrationsFolder: MIGRATIONS_FOLDER,
    logger: silentLogger,
  });
  db = new pg.Pool({ connectionString: database.url, max: 2 });
  connection = createPostgresConnection({
    config: config.database,
    applicationName: 'integration-test',
    logger: silentLogger,
  });
  const { createUser, administratorRole } = createAuthDependencies(connection.db, config);
  for (const name of Object.keys(people) as (keyof typeof people)[]) {
    people[name] = (
      await createUser({
        status: 'ACTIVE',
        password: PASSWORD,
        mustChangePassword: false,
        email: `${name}@example.com`,
        username: name,
        firstName: name,
        lastName: 'Test',
      })
    ).id;
  }
  await administratorRole.grantAdministrator(people.admin);

  // A business module of the consuming system, granted to the administrator role as
  // POST /permissions would do.
  // Nested under a GROUP module, so the catalog has to report the hierarchy.
  const area = await one<{ id: number }>(
    `INSERT INTO config.modules (code, name, type, sort_order, is_visible)
     VALUES ('logistica', 'Logística', 'GROUP', 89, true) RETURNING id`,
  );
  const module = await one<{ id: number }>(
    `INSERT INTO config.modules (parent_id, code, name, type, route, sort_order, is_visible)
     VALUES ($1, 'ops', 'Operaciones', 'PAGE', '/ops', 90, true) RETURNING id`,
    [area.id],
  );
  for (const [key, action] of [
    ['opsAccess', 'access'],
    ['opsRead', 'read'],
    ['opsWrite', 'write'],
  ] as const) {
    perms[key] = (
      await one<{ id: number }>(
        `INSERT INTO iam.permissions (module_id, code, name, action)
         VALUES ($1, $2, $3, $3) RETURNING id`,
        [module.id, `ops.${action}`, action],
      )
    ).id;
  }
  await db.query(
    `INSERT INTO iam.role_permissions (role_id, permission_id)
     SELECT r.id, p.id FROM iam.roles r, iam.permissions p
     WHERE r.code = 'administrator' AND p.code LIKE 'ops.%'`,
  );
  perms.adminUsersRead = (
    await one<{ id: number }>(`SELECT id FROM iam.permissions WHERE code = 'admin.users.read'`)
  ).id;
  readerRole = (
    await one<{ id: number }>(
      `INSERT INTO iam.roles (code, name) VALUES ('lector', 'Lector') RETURNING id`,
    )
  ).id;
  await db.query('INSERT INTO iam.role_permissions (role_id, permission_id) VALUES ($1, $2)', [
    readerRole,
    perms.opsRead,
  ]);

  container = createContainer({ config, logger: silentLogger });
  app = await buildApp({ config, dependencies: container.dependencies });
  await app.ready();
  admin = await signIn('admin@example.com');
});

afterAll(async () => {
  await app.close();
  await container.dispose();
  await connection.close();
  await db.end();
  await database.stop();
});

describe('global administration of groups', () => {
  it('creates groups; the code is unique and fixed', async () => {
    const created = await call(admin, 'POST', '', {
      code: 'planta_norte',
      name: 'Planta Norte',
      description: 'Operación norte',
    });
    expect(created.statusCode).toBe(201);
    north = created.json<{ id: number }>().id;
    south = (await call(admin, 'POST', '', { code: 'planta_sur', name: 'Planta Sur' })).json<{
      id: number;
    }>().id;
    const duplicate = await call(admin, 'POST', '', { code: 'planta_norte', name: 'Otra' });
    expect(duplicate.statusCode).toBe(409);
    const renamed = await call(admin, 'PATCH', `/${String(north)}`, { code: 'otra' });
    expect(renamed.statusCode).toBe(400); // code is not an accepted field
  });

  it('defines the catalog: no admin.* permissions', async () => {
    const bad = await call(admin, 'PUT', `/${String(north)}/catalog`, {
      roleIds: [],
      permissionIds: [perms.adminUsersRead],
    });
    expect(bad.statusCode).toBe(400);
    const ok = await call(admin, 'PUT', `/${String(north)}/catalog`, {
      roleIds: [readerRole],
      permissionIds: [perms.opsRead, perms.opsWrite],
    });
    expect(ok.statusCode).toBe(204);
    const options = await call(admin, 'GET', '/catalog-options');
    expect(options.statusCode).toBe(200);
    const optionCodes = options
      .json<{ permissions: { code: string }[] }>()
      .permissions.map((p) => p.code);
    expect(optionCodes).toEqual(expect.arrayContaining(['ops.read', 'ops.write']));
    expect(optionCodes.some((code) => code.startsWith('admin.'))).toBe(false);
    const catalog = await call(admin, 'GET', `/${String(north)}/catalog`);
    expect(
      catalog.json<{ permissions: { modulePath: { code: string }[] }[] }>().permissions[0]
        ?.modulePath,
    ).toEqual([
      { code: 'logistica', name: 'Logística' },
      { code: 'ops', name: 'Operaciones' },
    ]);
    expect(
      catalog.json<{ permissions: { code: string }[] }>().permissions.map((p) => p.code),
    ).toEqual(['ops.read', 'ops.write']);
  });

  it('adds members and appoints a delegate who must be a member', async () => {
    for (const [group, person] of [
      [north, people.ana],
      [north, people.beto],
      [south, people.carla],
    ] as const) {
      expect(
        (await call(admin, 'PUT', `/${String(group)}/members/${String(person)}`)).statusCode,
      ).toBe(204);
    }
    const notMember = await call(
      admin,
      'PUT',
      `/${String(north)}/admins/${String(people.dario)}`,
      {},
    );
    expect(notMember.statusCode).toBe(422);
    expect(codeOf(notMember)).toBe('GROUP_ADMIN_NOT_MEMBER');
    const appointed = await call(
      admin,
      'PUT',
      `/${String(north)}/admins/${String(people.ana)}`,
      {},
    );
    expect(appointed.statusCode).toBe(204);
    ana = await signIn('ana@example.com');
    // The appointment gives no global permission.
    expect(await effective(people.ana)).toEqual([]);
  });
});

describe('a delegated administrator', () => {
  it('sees only their group and cannot do global operations', async () => {
    const list = await call(ana, 'GET', '');
    expect(list.statusCode).toBe(200);
    expect(list.json<{ items: { id: number; administeredByMe: boolean }[] }>().items).toEqual([
      expect.objectContaining({ id: north, administeredByMe: true }),
    ]);
    expect((await call(ana, 'GET', `/${String(south)}`)).statusCode).toBe(403);
    expect(
      (await call(ana, 'GET', `/${String(north)}`)).json<{ capabilities: object }>().capabilities,
    ).toEqual({ canManage: false, canDelegate: false, canAdminister: true, canSetDeny: false });
    expect((await call(ana, 'GET', '/catalog-options')).statusCode).toBe(403);
    expect((await call(ana, 'GET', `/memberships/${String(people.beto)}`)).statusCode).toBe(403);
    expect((await call(ana, 'GET', `/${String(south)}/audit`)).statusCode).toBe(403);
    expect((await call(ana, 'GET', `/${String(north)}/members`)).statusCode).toBe(200);
    // Members, catalog, appointments and the group itself belong to global administration.
    expect(
      (await call(ana, 'PUT', `/${String(north)}/members/${String(people.dario)}`)).statusCode,
    ).toBe(403);
    expect(
      (await call(ana, 'PUT', `/${String(north)}/catalog`, { roleIds: [], permissionIds: [] }))
        .statusCode,
    ).toBe(403);
    expect(
      (await call(ana, 'PUT', `/${String(north)}/admins/${String(people.beto)}`, {})).statusCode,
    ).toBe(403);
    expect((await call(ana, 'PATCH', `/${String(north)}`, { name: 'X' })).statusCode).toBe(403);
  });

  it('creates a custom role within the catalog, in one transaction', async () => {
    const outside = await call(ana, 'POST', `/${String(north)}/roles`, {
      code: 'supervisor',
      name: 'Supervisor',
      permissionIds: [perms.opsAccess],
    });
    expect(outside.statusCode).toBe(400);
    expect(
      (
        await one<{ total: number }>(
          `SELECT count(*)::int AS total FROM iam.roles WHERE group_id = $1`,
          [north],
        )
      ).total,
    ).toBe(0);

    const created = await call(ana, 'POST', `/${String(north)}/roles`, {
      code: 'supervisor',
      name: 'Supervisor',
      permissionIds: [perms.opsWrite],
    });
    expect(created.statusCode).toBe(201);
    const role = created.json<{ id: number; code: string }>();
    expect(role.code).toBe('planta_norte.supervisor');
    supervisor = role.id;
    const offered = await one<{ total: number }>(
      'SELECT count(*)::int AS total FROM iam.group_roles WHERE group_id = $1 AND role_id = $2',
      [north, supervisor],
    );
    expect(offered.total).toBe(1);
    // Invisible to the global role screens.
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/roles/${String(supervisor)}`,
          headers: { cookie: admin.cookie },
        })
      ).statusCode,
    ).toBe(404);
  });

  it('gives catalog roles to members, which grant access only through the group', async () => {
    const response = await call(
      ana,
      'PUT',
      `/${String(north)}/members/${String(people.beto)}/roles`,
      {
        roleIds: [supervisor, readerRole],
      },
    );
    expect(response.statusCode).toBe(204);
    expect(await effective(people.beto)).toEqual(['ops.read', 'ops.write']);
    const global = await one<{ total: number }>(
      'SELECT count(*)::int AS total FROM iam.user_roles WHERE user_id = $1 AND group_id IS NULL',
      [people.beto],
    );
    expect(global.total).toBe(0);
    // A role outside the catalog is refused.
    const adminRole = await one<{ id: number }>(
      `SELECT id FROM iam.roles WHERE code = 'administrator'`,
    );
    expect(
      (
        await call(ana, 'PUT', `/${String(north)}/members/${String(people.beto)}/roles`, {
          roleIds: [adminRole.id],
        })
      ).statusCode,
    ).toBe(400);
  });

  it('lists members with the roles they hold in the group', async () => {
    const members = await call(ana, 'GET', `/${String(north)}/members`);
    const beto = members
      .json<{ items: { userId: number; username: string | null; roleIds: number[] }[] }>()
      .items.find((m) => m.userId === people.beto);
    expect(beto).toMatchObject({ username: 'beto' });
    expect(beto?.roleIds.sort()).toEqual([readerRole, supervisor].sort());

    const memberships = await call(admin, 'GET', `/memberships/${String(people.ana)}`);
    expect(memberships.statusCode).toBe(200);
    expect(memberships.json<{ items: object[] }>().items).toEqual([
      expect.objectContaining({ groupId: north, isDelegatedAdministrator: true, roleCount: 0 }),
    ]);
  });

  it('creates ALLOW only; DENY belongs to global administrators', async () => {
    const url = (permissionId: number) =>
      `/${String(north)}/members/${String(people.beto)}/exceptions/${String(permissionId)}`;
    const deny = await call(ana, 'PUT', url(perms.opsWrite), { effect: 'DENY', reason: 'Bloqueo' });
    expect(deny.statusCode).toBe(403);
    expect(codeOf(deny)).toBe('GLOBAL_ADMINISTRATOR_REQUIRED');
    const allow = await call(ana, 'PUT', url(perms.opsRead), {
      effect: 'ALLOW',
      reason: 'Cobertura',
    });
    expect(allow.statusCode).toBe(204);

    const byAdmin = await call(admin, 'PUT', url(perms.opsWrite), {
      effect: 'DENY',
      reason: 'Bloqueo',
    });
    expect(byAdmin.statusCode).toBe(204);
    expect(await effective(people.beto)).toEqual(['ops.read']);
    expect((await call(ana, 'DELETE', url(perms.opsWrite))).statusCode).toBe(403);

    const access = await call(
      ana,
      'GET',
      `/${String(north)}/members/${String(people.beto)}/access`,
    );
    expect(access.statusCode).toBe(200);
    expect(
      access.json<{ exceptions: { effect: string }[] }>().exceptions.map((e) => e.effect),
    ).toEqual(['ALLOW', 'DENY']);

    const states = await call(
      ana,
      'GET',
      `/${String(north)}/members/${String(people.beto)}/permissions`,
    );
    expect(states.statusCode).toBe(200);
    const byId = new Map(
      states
        .json<{ items: { permissionId: number; effective: boolean; exception: string | null }[] }>()
        .items.map((state) => [state.permissionId, state]),
    );
    expect(byId.get(perms.opsRead)).toMatchObject({ effective: true, exception: 'ALLOW' });
    expect(byId.get(perms.opsWrite)).toMatchObject({
      effective: false,
      exception: 'DENY',
      blockedOutsideGroup: false,
    });
  });

  it('reports access granted or blocked outside the group without detailing it', async () => {
    // A global DENY on ops.read (set straight in SQL: the global screens have their own tests).
    await db.query(
      `INSERT INTO iam.user_permissions (user_id, permission_id, effect, reason)
       VALUES ($1, $2, 'DENY', 'Bloqueo global')`,
      [people.beto, perms.opsRead],
    );
    const states = async () =>
      new Map(
        (await call(admin, 'GET', `/${String(north)}/members/${String(people.beto)}/permissions`))
          .json<{
            items: {
              permissionId: number;
              effective: boolean;
              grantedOutsideGroup: boolean;
              blockedOutsideGroup: boolean;
            }[];
          }>()
          .items.map((state) => [state.permissionId, state]),
      );
    expect((await states()).get(perms.opsRead)).toMatchObject({
      effective: false,
      blockedOutsideGroup: true,
    });
    await db.query(
      `DELETE FROM iam.user_permissions WHERE user_id = $1 AND permission_id = $2 AND group_id IS NULL`,
      [people.beto, perms.opsRead],
    );
    // Ana holds ops.read through a global role, which the group does not grant her.
    await db.query(`INSERT INTO iam.user_roles (user_id, role_id) VALUES ($1, $2)`, [
      people.ana,
      readerRole,
    ]);
    const anaStates = (
      await call(admin, 'GET', `/${String(north)}/members/${String(people.ana)}/permissions`)
    ).json<{ items: { permissionId: number; grantedOutsideGroup: boolean }[] }>().items;
    expect(anaStates.find((s) => s.permissionId === perms.opsRead)?.grantedOutsideGroup).toBe(true);
    await db.query(
      `DELETE FROM iam.user_roles WHERE user_id = $1 AND group_id IS NULL AND role_id = $2`,
      [people.ana, readerRole],
    );
  });

  it('never changes their own access, people of other groups, or a global administrator', async () => {
    const own = await call(ana, 'PUT', `/${String(north)}/members/${String(people.ana)}/roles`, {
      roleIds: [readerRole],
    });
    expect(codeOf(own)).toBe('OWN_ACCESS_NOT_EDITABLE');
    const otherGroup = await call(
      ana,
      'PUT',
      `/${String(south)}/members/${String(people.carla)}/roles`,
      {
        roleIds: [],
      },
    );
    expect(otherGroup.statusCode).toBe(403);
    const notHere = await call(
      ana,
      'PUT',
      `/${String(north)}/members/${String(people.carla)}/roles`,
      {
        roleIds: [],
      },
    );
    expect(codeOf(notHere)).toBe('MEMBER_NOT_FOUND');

    expect(
      (await call(admin, 'PUT', `/${String(north)}/members/${String(people.admin)}`)).statusCode,
    ).toBe(204);
    const onAdmin = await call(
      ana,
      'PUT',
      `/${String(north)}/members/${String(people.admin)}/roles`,
      {
        roleIds: [readerRole],
      },
    );
    expect(codeOf(onAdmin)).toBe('GLOBAL_ADMINISTRATOR_REQUIRED');
  });
});

describe('what leaves the group', () => {
  it('a permission removed from the catalog leaves custom roles and exceptions', async () => {
    const response = await call(admin, 'PUT', `/${String(north)}/catalog`, {
      roleIds: [readerRole],
      permissionIds: [perms.opsRead],
    });
    expect(response.statusCode).toBe(204);
    const roles = await call(admin, 'GET', `/${String(north)}/roles`);
    expect(roles.json<{ items: { permissionIds: number[] }[] }>().items[0]?.permissionIds).toEqual(
      [],
    );
    const exceptions = await one<{ total: number }>(
      `SELECT count(*)::int AS total FROM iam.user_permissions WHERE group_id = $1 AND permission_id = $2`,
      [north, perms.opsWrite],
    );
    expect(exceptions.total).toBe(0);
    const event = await one<{ new_values: { removedExceptions: number } }>(
      `SELECT new_values FROM audit.events WHERE action = 'security_group.catalog_updated'
       ORDER BY id DESC LIMIT 1`,
    );
    expect(event.new_values.removedExceptions).toBe(1);
  });

  it('a delegate creates accounts in their group and removes ordinary members only', async () => {
    const account = {
      firstName: 'Nueva',
      lastName: 'Persona',
      email: 'nueva@example.com',
      username: 'nueva',
      temporaryPassword: 'Temporal-2026!',
    };
    expect((await call(ana, 'POST', `/${String(south)}/members/new`, account)).statusCode).toBe(
      403,
    );
    const created = await call(ana, 'POST', `/${String(north)}/members/new`, account);
    expect(created.statusCode).toBe(201);
    const { userId } = created.json<{ userId: number }>();
    const row = await one<{ must_change_password: boolean; is_member: boolean }>(
      `SELECT c.must_change_password,
              EXISTS (SELECT 1 FROM iam.group_members WHERE group_id = $1 AND user_id = $2) AS is_member
       FROM auth.credentials c WHERE c.user_id = $2`,
      [north, userId],
    );
    expect(row).toEqual({ must_change_password: true, is_member: true });
    expect(await effective(userId)).toEqual([]);
    const audited = await one<{ new_values: { userId: number; accountCreated: boolean } }>(
      `SELECT new_values FROM audit.events
       WHERE action = 'security_group.member_added' AND entity_id = $1
       ORDER BY id DESC LIMIT 1`,
      [north],
    );
    expect(audited.new_values).toEqual({ userId, accountCreated: true });

    // A taken email does not reveal the account to a delegate.
    const taken = await call(ana, 'POST', `/${String(north)}/members/new`, {
      ...account,
      email: 'carla@example.com',
      username: 'otra',
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json<{ code: string }>().code).toBe('MEMBER_ACCOUNT_NOT_CREATED');

    expect(
      (await call(ana, 'DELETE', `/${String(north)}/members/${String(people.ana)}`)).statusCode,
    ).toBe(403);
    expect(
      (await call(ana, 'DELETE', `/${String(north)}/members/${String(people.admin)}`)).statusCode,
    ).toBe(403);
    expect(
      (await call(ana, 'DELETE', `/${String(south)}/members/${String(people.carla)}`)).statusCode,
    ).toBe(403);
    expect(
      (await call(ana, 'DELETE', `/${String(north)}/members/${String(userId)}`)).statusCode,
    ).toBe(204);
  });

  it('removing a member removes their group access, recorded in the audit trail', async () => {
    const response = await call(
      admin,
      'DELETE',
      `/${String(north)}/members/${String(people.beto)}`,
    );
    expect(response.statusCode).toBe(204);
    expect(await effective(people.beto)).toEqual([]);
    const event = await one<{ old_values: { roles: string[] } }>(
      `SELECT old_values FROM audit.events WHERE action = 'security_group.member_removed'
       ORDER BY id DESC LIMIT 1`,
    );
    expect(event.old_values.roles).toEqual(['lector', 'planta_norte.supervisor']);
  });

  it('an inactive group takes the authority of its delegates away', async () => {
    expect((await call(admin, 'PATCH', `/${String(north)}`, { isActive: false })).statusCode).toBe(
      200,
    );
    expect((await call(ana, 'GET', '')).statusCode).toBe(403);
    expect((await call(ana, 'GET', `/${String(north)}`)).statusCode).toBe(403);
    expect((await call(admin, 'PATCH', `/${String(north)}`, { isActive: true })).statusCode).toBe(
      200,
    );
    expect((await call(ana, 'GET', `/${String(north)}`)).statusCode).toBe(200);
  });

  it('every change and every denied attempt is in the audit trail', async () => {
    const actions = (
      await db.query<{ action: string }>(
        `SELECT DISTINCT action FROM audit.events WHERE action LIKE 'security_group.%' ORDER BY action`,
      )
    ).rows.map((row) => row.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'security_group.admin_set',
        'security_group.catalog_updated',
        'security_group.created',
        'security_group.member_added',
        'security_group.member_exception_set',
        'security_group.member_removed',
        'security_group.member_roles_changed',
        'security_group.role_created',
        'security_group.updated',
      ]),
    );
    const trail = await call(ana, 'GET', `/${String(north)}/audit?pageSize=5`);
    expect(trail.statusCode).toBe(200);
    const page = trail.json<{
      total: number;
      items: { action: string; actor: { userId: number } | null }[];
    }>();
    expect(page.items).toHaveLength(5);
    expect(page.total).toBeGreaterThan(5);
    expect(page.items[0]?.action).toBe('security_group.updated');
    expect(page.items[0]?.actor?.userId).toBe(people.admin);
    const removal = (await call(admin, 'GET', `/${String(north)}/audit?pageSize=100`))
      .json<{ items: { action: string; subject: { userId: number } | null }[] }>()
      .items.find((entry) => entry.action === 'security_group.member_removed');
    expect(removal?.subject?.userId).toBe(people.beto);

    const denied = await one<{ total: number }>(
      `SELECT count(*)::int AS total FROM audit.events
       WHERE action = 'authorization.denied' AND actor_user_id = $1`,
      [people.ana],
    );
    expect(denied.total).toBeGreaterThanOrEqual(8);
  });
});
