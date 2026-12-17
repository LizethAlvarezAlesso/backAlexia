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
 * Phase 1 of delegated administration against a real PostgreSQL (migration 0002):
 *  - effective permissions resolved only by iam.has_permission (global and group grants);
 *  - the global access APIs touch global assignments only (group_id NULL, NULLS NOT DISTINCT);
 *  - database guards: assignment scope, immutable group code, last global administrator;
 *  - global administrator = current global assignment of the protected role, not admin.*;
 *  - denied attempts are recorded apart from the operation.
 * Group data is written with SQL: the group-management API is Phase 2.
 */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const silentLogger = pino({ level: 'silent' });
const PASSWORD = 'integration test password';

let database: TestDatabase;
let connection: PostgresConnection;
let container: Container;
let app: App;
let db: pg.Pool;

const ids = {
  admin: 0,
  ana: 0, // no groups at all
  beto: 0, // member of the operations group
  carla: 0, // delegated administrator of the operations group
  dario: 0, // holds every admin.* permission through a global role, but not the protected role
  adminRole: 0,
  readerRole: 0, // global custom role: ops.read
  usersManagerRole: 0, // global custom role: admin.users.*
  groupRole: 0, // custom role of the operations group: ops.access + ops.read
  ops: 0, // security group
  other: 0, // another security group
  opsAccess: 0,
  opsRead: 0,
  adminUsersRead: 0,
};
type Session = { cookie: string; csrf: string };
let admin: Session;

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
const write = (as: Session) => ({ cookie: as.cookie, 'x-xsrf-token': as.csrf });

async function one<T>(text: string, values: unknown[] = []): Promise<T> {
  const result = await db.query(text, values);
  return result.rows[0] as T;
}
const effective = async (userId: number) =>
  (
    await db.query<{ code: string }>('SELECT code FROM iam.get_effective_permissions($1) AS code', [
      userId,
    ])
  ).rows.map((row) => row.code);

function sqlStateOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}
async function expectSqlState(promise: Promise<unknown>, code: string) {
  const outcome = await promise.then(
    () => 'resolved',
    (error: unknown) => sqlStateOf(error),
  );
  expect(outcome).toBe(code);
}

beforeAll(async () => {
  database = await startTestDatabase();
  const config = buildTestConfig({ DATABASE_URL: database.url });
  await runMigrations({
    config: config.database,
    migrationsFolder: MIGRATIONS_FOLDER,
    logger: silentLogger,
  });
  db = new pg.Pool({ connectionString: database.url, max: 4 });
  connection = createPostgresConnection({
    config: config.database,
    applicationName: 'integration-test',
    logger: silentLogger,
  });
  const { createUser, administratorRole } = createAuthDependencies(connection.db, config);
  const base = { status: 'ACTIVE' as const, password: PASSWORD, mustChangePassword: false };
  const person = async (name: string) =>
    (
      await createUser({
        ...base,
        email: `${name}@example.com`,
        username: name,
        firstName: name,
        lastName: 'Test',
      })
    ).id;
  ids.admin = await person('admin');
  await administratorRole.grantAdministrator(ids.admin);
  ids.ana = await person('ana');
  ids.beto = await person('beto');
  ids.carla = await person('carla');
  ids.dario = await person('dario');

  // A business module of the consuming system (any name works: nothing depends on it).
  const ops = await one<{ id: number }>(
    `INSERT INTO config.modules (code, name, type, route, sort_order, is_visible)
     VALUES ('ops', 'Operaciones', 'PAGE', '/ops', 90, true) RETURNING id`,
  );
  ids.opsAccess = (
    await one<{ id: number }>(
      `INSERT INTO iam.permissions (module_id, code, name, action)
       VALUES ($1, 'ops.access', 'Acceder', 'access') RETURNING id`,
      [ops.id],
    )
  ).id;
  ids.opsRead = (
    await one<{ id: number }>(
      `INSERT INTO iam.permissions (module_id, code, name, action)
       VALUES ($1, 'ops.read', 'Consultar', 'read') RETURNING id`,
      [ops.id],
    )
  ).id;
  ids.adminUsersRead = (
    await one<{ id: number }>(`SELECT id FROM iam.permissions WHERE code = 'admin.users.read'`)
  ).id;
  ids.adminRole = (
    await one<{ id: number }>(`SELECT id FROM iam.roles WHERE code = 'administrator'`)
  ).id;
  // As POST /permissions would do: the administrator role holds every permission.
  await db.query(
    'INSERT INTO iam.role_permissions (role_id, permission_id) VALUES ($1, $2), ($1, $3)',
    [ids.adminRole, ids.opsAccess, ids.opsRead],
  );

  ids.readerRole = (
    await one<{ id: number }>(
      `INSERT INTO iam.roles (code, name) VALUES ('reader', 'Lector') RETURNING id`,
    )
  ).id;
  await db.query('INSERT INTO iam.role_permissions (role_id, permission_id) VALUES ($1, $2)', [
    ids.readerRole,
    ids.opsRead,
  ]);
  ids.usersManagerRole = (
    await one<{ id: number }>(
      `INSERT INTO iam.roles (code, name) VALUES ('users-manager', 'Gestor de usuarios') RETURNING id`,
    )
  ).id;
  await db.query(
    `INSERT INTO iam.role_permissions (role_id, permission_id)
     SELECT $1, id FROM iam.permissions WHERE code LIKE 'admin.%'`,
    [ids.usersManagerRole],
  );

  // Security groups, their catalogs, a custom role, a member and a delegated administrator.
  ids.ops = (
    await one<{ id: number }>(
      `INSERT INTO iam.security_groups (code, name) VALUES ('OPS', 'Operación') RETURNING id`,
    )
  ).id;
  ids.other = (
    await one<{ id: number }>(
      `INSERT INTO iam.security_groups (code, name) VALUES ('OTHER', 'Otro') RETURNING id`,
    )
  ).id;
  await db.query(
    'INSERT INTO iam.group_permissions (group_id, permission_id) VALUES ($1, $2), ($1, $3)',
    [ids.ops, ids.opsAccess, ids.opsRead],
  );
  ids.groupRole = (
    await one<{ id: number }>(
      `INSERT INTO iam.roles (code, name, group_id) VALUES ('OPS.operator', 'Operador', $1)
       RETURNING id`,
      [ids.ops],
    )
  ).id;
  await db.query(
    'INSERT INTO iam.role_permissions (role_id, permission_id) VALUES ($1, $2), ($1, $3)',
    [ids.groupRole, ids.opsAccess, ids.opsRead],
  );
  await db.query('INSERT INTO iam.group_roles (group_id, role_id) VALUES ($1, $2)', [
    ids.ops,
    ids.groupRole,
  ]);
  await db.query('INSERT INTO iam.group_members (group_id, user_id) VALUES ($1, $2), ($1, $3)', [
    ids.ops,
    ids.beto,
    ids.carla,
  ]);
  await db.query('INSERT INTO iam.user_roles (user_id, role_id, group_id) VALUES ($1, $2, $3)', [
    ids.beto,
    ids.groupRole,
    ids.ops,
  ]);
  await db.query('INSERT INTO iam.group_admins (group_id, user_id) VALUES ($1, $2)', [
    ids.ops,
    ids.carla,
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

describe('effective permissions (iam.get_effective_permissions)', () => {
  it('grants the group role to a member of an active group, and shows it on /auth/me', async () => {
    expect(await effective(ids.beto)).toEqual(['ops.access', 'ops.read']);
    const session = await signIn('beto@example.com');
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: session.cookie },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json<{ permissions: string[]; roles: string[] }>()).toMatchObject({
      permissions: ['ops.access', 'ops.read'],
      roles: ['Operador'],
    });
  });

  it('leaves people without groups exactly as before', async () => {
    expect(await effective(ids.ana)).toEqual([]);
    await db.query('INSERT INTO iam.user_roles (user_id, role_id) VALUES ($1, $2)', [
      ids.ana,
      ids.readerRole,
    ]);
    expect(await effective(ids.ana)).toEqual(['ops.read']);
  });

  it('an inactive group grants nothing, and gives it back when reactivated', async () => {
    await db.query('UPDATE iam.security_groups SET is_active = false WHERE id = $1', [ids.ops]);
    expect(await effective(ids.beto)).toEqual([]);
    await db.query('UPDATE iam.security_groups SET is_active = true WHERE id = $1', [ids.ops]);
    expect(await effective(ids.beto)).toEqual(['ops.access', 'ops.read']);
  });

  it('a permission outside the group catalog is not granted through the group', async () => {
    await db.query('DELETE FROM iam.group_permissions WHERE group_id = $1 AND permission_id = $2', [
      ids.ops,
      ids.opsRead,
    ]);
    expect(await effective(ids.beto)).toEqual(['ops.access']);
    await db.query('INSERT INTO iam.group_permissions (group_id, permission_id) VALUES ($1, $2)', [
      ids.ops,
      ids.opsRead,
    ]);
  });

  it('a group never grants admin.* permissions, even through an ALLOW exception', async () => {
    await db.query('INSERT INTO iam.group_permissions (group_id, permission_id) VALUES ($1, $2)', [
      ids.ops,
      ids.adminUsersRead,
    ]);
    await db.query(
      `INSERT INTO iam.user_permissions (user_id, permission_id, group_id, effect, reason)
       VALUES ($1, $2, $3, 'ALLOW', 'integration test')`,
      [ids.beto, ids.adminUsersRead, ids.ops],
    );
    expect(await effective(ids.beto)).not.toContain('admin.users.read');
    // Nor can a custom role of the group hold one (database guard).
    await expectSqlState(
      db.query('INSERT INTO iam.role_permissions (role_id, permission_id) VALUES ($1, $2)', [
        ids.groupRole,
        ids.adminUsersRead,
      ]),
      'AL002',
    );
    await db.query('DELETE FROM iam.user_permissions WHERE user_id = $1 AND group_id = $2', [
      ids.beto,
      ids.ops,
    ]);
    await db.query('DELETE FROM iam.group_permissions WHERE group_id = $1 AND permission_id = $2', [
      ids.ops,
      ids.adminUsersRead,
    ]);
  });

  it('a global DENY wins over a group grant', async () => {
    await db.query(
      `INSERT INTO iam.user_permissions (user_id, permission_id, effect, reason)
       VALUES ($1, $2, 'DENY', 'integration test')`,
      [ids.beto, ids.opsRead],
    );
    expect(await effective(ids.beto)).toEqual(['ops.access']);
    await db.query('DELETE FROM iam.user_permissions WHERE user_id = $1 AND group_id IS NULL', [
      ids.beto,
    ]);
  });
});

describe('global access APIs only touch global assignments', () => {
  const groupRows = async (table: 'user_roles' | 'user_permissions', userId: number) =>
    (
      await one<{ total: number }>(
        `SELECT count(*)::int AS total FROM iam.${table} WHERE user_id = $1 AND group_id IS NOT NULL`,
        [userId],
      )
    ).total;

  it('replacing global roles keeps the group assignments', async () => {
    const put = (roleIds: number[]) =>
      app.inject({
        method: 'PUT',
        url: `/api/v1/permissions/users/${ids.beto}/roles`,
        headers: write(admin),
        payload: { roleIds },
      });
    expect((await put([ids.readerRole])).statusCode).toBeLessThan(300);
    expect((await put([ids.readerRole])).statusCode).toBeLessThan(300); // idempotent upsert
    expect(await groupRows('user_roles', ids.beto)).toBe(1);

    const access = await app.inject({
      method: 'GET',
      url: `/api/v1/permissions/users/${ids.beto}`,
      headers: { cookie: admin.cookie },
    });
    expect(access.statusCode).toBe(200);
    const body = access.json<{ roles: { id: number; assigned: boolean }[] }>();
    // Global roles only: the group role is neither offered nor shown as assigned.
    expect(body.roles.filter((role) => role.assigned).map((role) => role.id)).toEqual([
      ids.readerRole,
    ]);
    expect(body.roles.map((role) => role.id)).not.toContain(ids.groupRole);

    expect((await put([])).statusCode).toBeLessThan(300);
    expect(await groupRows('user_roles', ids.beto)).toBe(1);
    expect(await effective(ids.beto)).toEqual(['ops.access', 'ops.read']);
  });

  it('a group role cannot be assigned globally through the API', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${ids.ana}/roles`,
      headers: write(admin),
      payload: { roleIds: [ids.groupRole] },
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.statusCode).toBeLessThan(500);
  });

  it('global exceptions are upserted and removed without touching group exceptions', async () => {
    await db.query(
      `INSERT INTO iam.user_permissions (user_id, permission_id, group_id, effect, reason)
       VALUES ($1, $2, $3, 'ALLOW', 'group exception')`,
      [ids.beto, ids.opsRead, ids.ops],
    );
    const url = `/api/v1/permissions/users/${ids.beto}/exceptions/${ids.opsRead}`;
    for (const effect of ['DENY', 'DENY', 'ALLOW']) {
      const response = await app.inject({
        method: 'PUT',
        url,
        headers: write(admin),
        payload: { effect, reason: 'Prueba de integración' },
      });
      expect(response.statusCode).toBeLessThan(300);
    }
    const global = await one<{ total: number; effect: string }>(
      `SELECT count(*)::int AS total, max(effect) AS effect FROM iam.user_permissions
       WHERE user_id = $1 AND permission_id = $2 AND group_id IS NULL`,
      [ids.beto, ids.opsRead],
    );
    expect(global).toEqual({ total: 1, effect: 'ALLOW' });
    expect(await groupRows('user_permissions', ids.beto)).toBe(1);

    const removed = await app.inject({ method: 'DELETE', url, headers: write(admin) });
    expect(removed.statusCode).toBeLessThan(300);
    expect(await groupRows('user_permissions', ids.beto)).toBe(1);
    await db.query('DELETE FROM iam.user_permissions WHERE user_id = $1', [ids.beto]);
  });

  it('NULLS NOT DISTINCT: a second global row for the same pair is rejected', async () => {
    await expectSqlState(
      db.query('INSERT INTO iam.user_roles (user_id, role_id) VALUES ($1, $2)', [
        ids.ana,
        ids.readerRole,
      ]),
      '23505',
    );
  });

  it('the global role screens do not show custom roles of a group', async () => {
    const roles = await app.inject({
      method: 'GET',
      url: '/api/v1/roles',
      headers: { cookie: admin.cookie },
    });
    const codes = roles.json<{ items: { code: string }[] }>().items.map((role) => role.code);
    expect(codes).toContain('reader');
    expect(codes).not.toContain('OPS.operator');
    const hidden = await app.inject({
      method: 'GET',
      url: `/api/v1/roles/${ids.groupRole}`,
      headers: { cookie: admin.cookie },
    });
    expect(hidden.statusCode).toBe(404);
    const matrix = await app.inject({
      method: 'GET',
      url: '/api/v1/permissions/role-matrix',
      headers: { cookie: admin.cookie },
    });
    expect(JSON.stringify(matrix.json())).not.toContain('OPS.operator');
  });
});

describe('database guards (defense in depth)', () => {
  it('rejects assignments outside their scope', async () => {
    // A group role assigned globally.
    await expectSqlState(
      db.query('INSERT INTO iam.user_roles (user_id, role_id) VALUES ($1, $2)', [
        ids.ana,
        ids.groupRole,
      ]),
      'AL002',
    );
    // The protected role offered or assigned inside a group.
    await expectSqlState(
      db.query('INSERT INTO iam.group_roles (group_id, role_id) VALUES ($1, $2)', [
        ids.ops,
        ids.adminRole,
      ]),
      'AL002',
    );
    // A custom role of one group offered in another.
    await expectSqlState(
      db.query('INSERT INTO iam.group_roles (group_id, role_id) VALUES ($1, $2)', [
        ids.other,
        ids.groupRole,
      ]),
      'AL002',
    );
    // A custom role moved to another group.
    await expectSqlState(
      db.query('UPDATE iam.roles SET group_id = $1 WHERE id = $2', [ids.other, ids.groupRole]),
      'AL002',
    );
    // A custom role holding a permission outside its group's catalog.
    await expectSqlState(
      db.query('INSERT INTO iam.role_permissions (role_id, permission_id) VALUES ($1, $2)', [
        ids.groupRole,
        ids.adminUsersRead,
      ]),
      'AL002',
    );
  });

  it('rejects group assignments to people who are not members (foreign key)', async () => {
    await expectSqlState(
      db.query('INSERT INTO iam.user_roles (user_id, role_id, group_id) VALUES ($1, $2, $3)', [
        ids.ana,
        ids.groupRole,
        ids.ops,
      ]),
      '23503',
    );
  });

  it('keeps the code of a security group', async () => {
    await expectSqlState(
      db.query(`UPDATE iam.security_groups SET code = 'RENAMED' WHERE id = $1`, [ids.ops]),
      'AL003',
    );
  });
});

describe('global administrator', () => {
  it('holding admin.* is not being a global administrator', async () => {
    await db.query('INSERT INTO iam.user_roles (user_id, role_id) VALUES ($1, $2)', [
      ids.dario,
      ids.usersManagerRole,
    ]);
    expect(await effective(ids.dario)).toContain('admin.users.update');
    const check = await one<{ dario: boolean; admin: boolean }>(
      `SELECT iam.is_global_administrator($1) AS dario, iam.is_global_administrator($2) AS admin`,
      [ids.dario, ids.admin],
    );
    expect(check).toEqual({ dario: false, admin: true });
  });

  it('only a global administrator acts on a global administrator; the denial is recorded', async () => {
    const dario = await signIn('dario@example.com');
    const response = await app.inject({
      method: 'PUT',
      url: `/api/v1/users/${ids.admin}/status`,
      headers: write(dario),
      payload: { status: 'SUSPENDED' },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe('GLOBAL_ADMINISTRATOR_PROTECTED');
    const evidence = await one<{ total: number; metadata: Record<string, string> }>(
      `SELECT count(*) OVER ()::int AS total, metadata FROM audit.events
       WHERE action = 'authorization.denied' AND actor_user_id = $1`,
      [ids.dario],
    );
    expect(evidence.total).toBe(1);
    expect(evidence.metadata).toEqual({
      code: 'GLOBAL_ADMINISTRATOR_PROTECTED',
      method: 'PUT',
      route: '/api/v1/users/:id/status',
    });
    const status = await one<{ status: string }>('SELECT status FROM auth.users WHERE id = $1', [
      ids.admin,
    ]);
    expect(status.status).toBe('ACTIVE');
  });

  it('a delegated group administrator gets no global administration permission', async () => {
    const check = await one<{ manages: boolean; global: boolean }>(
      `SELECT iam.can_manage_group($1, $2) AS manages, iam.is_global_administrator($1) AS global`,
      [ids.carla, ids.ops],
    );
    expect(check).toEqual({ manages: true, global: false });
    expect(await effective(ids.carla)).toEqual([]);
  });
});

describe('no escalation through the access screens', () => {
  let dario: Session;
  const exceptionUrl = (userId: number, permissionId: number) =>
    `/api/v1/permissions/users/${String(userId)}/exceptions/${String(permissionId)}`;

  beforeAll(async () => {
    dario = await signIn('dario@example.com');
  });

  it('holding every admin.* permission does not let anyone give the protected role', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${String(ids.ana)}/roles`,
      headers: write(dario),
      payload: { roleIds: [ids.adminRole, ids.readerRole] },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe('GLOBAL_ADMINISTRATOR_REQUIRED');
    expect(
      (await one<{ ok: boolean }>('SELECT iam.is_global_administrator($1) AS ok', [ids.ana])).ok,
    ).toBe(false);
  });

  it('nor change the roles or exceptions of a global administrator', async () => {
    const roles = await app.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${String(ids.admin)}/roles`,
      headers: write(dario),
      payload: { roleIds: [] },
    });
    expect(roles.statusCode).toBe(403);
    const exception = await app.inject({
      method: 'PUT',
      url: exceptionUrl(ids.admin, ids.adminUsersRead),
      headers: write(dario),
      payload: { effect: 'DENY', reason: 'Intento de bloqueo' },
    });
    expect(exception.statusCode).toBe(403);
    expect(exception.json<{ code: string }>().code).toBe('GLOBAL_ADMINISTRATOR_REQUIRED');
    const view = await app.inject({
      method: 'GET',
      url: `/api/v1/permissions/users/${String(ids.admin)}`,
      headers: { cookie: dario.cookie },
    });
    expect(view.json<{ editable: boolean }>().editable).toBe(false);
  });

  it('only global administrators set or lift a global DENY', async () => {
    // Permissions Darío holds himself, so only the DENY rule can stop him.
    const rolesRead = (
      await one<{ id: number }>(`SELECT id FROM iam.permissions WHERE code = 'admin.roles.read'`)
    ).id;
    const deny = { effect: 'DENY', reason: 'Bloqueo temporal' };
    const byDario = await app.inject({
      method: 'PUT',
      url: exceptionUrl(ids.ana, ids.adminUsersRead),
      headers: write(dario),
      payload: deny,
    });
    expect(byDario.statusCode).toBe(403);
    expect(byDario.json<{ code: string }>().code).toBe('GLOBAL_ADMINISTRATOR_REQUIRED');

    const byAdmin = await app.inject({
      method: 'PUT',
      url: exceptionUrl(ids.ana, ids.adminUsersRead),
      headers: write(admin),
      payload: deny,
    });
    expect(byAdmin.statusCode).toBeLessThan(300);
    const lift = await app.inject({
      method: 'DELETE',
      url: exceptionUrl(ids.ana, ids.adminUsersRead),
      headers: write(dario),
    });
    expect(lift.statusCode).toBe(403);
    const kept = await one<{ effect: string }>(
      'SELECT effect FROM iam.user_permissions WHERE user_id = $1 AND permission_id = $2',
      [ids.ana, ids.adminUsersRead],
    );
    expect(kept.effect).toBe('DENY');

    // ALLOW stays open to whoever holds the permission.
    const allow = await app.inject({
      method: 'PUT',
      url: exceptionUrl(ids.ana, rolesRead),
      headers: write(dario),
      payload: { effect: 'ALLOW', reason: 'Cubre vacaciones' },
    });
    expect(allow.statusCode).toBeLessThan(300);
    await db.query('DELETE FROM iam.user_permissions WHERE user_id = $1', [ids.ana]);
  });

  it('the global APIs do not delete what a security group uses', async () => {
    // A global role nobody holds, offered by a group.
    const unused = (
      await one<{ id: number }>(
        `INSERT INTO iam.roles (code, name) VALUES ('unused', 'Sin uso') RETURNING id`,
      )
    ).id;
    await db.query('INSERT INTO iam.group_roles (group_id, role_id) VALUES ($1, $2)', [
      ids.ops,
      unused,
    ]);
    const role = await app.inject({
      method: 'DELETE',
      url: `/api/v1/roles/${String(unused)}`,
      headers: write(admin),
    });
    expect(role.statusCode).toBe(409);
    expect(role.json<{ code: string }>().code).toBe('ROLE_IN_USE_BY_GROUP');
    await db.query('DELETE FROM iam.group_roles WHERE group_id = $1 AND role_id = $2', [
      ids.ops,
      unused,
    ]);

    const permission = await app.inject({
      method: 'DELETE',
      url: `/api/v1/permissions/${String(ids.opsRead)}`,
      headers: write(admin),
    });
    expect(permission.statusCode).toBe(409);
    expect(permission.json<{ code: string }>().code).toBe('PERMISSION_IN_USE_BY_GROUP');
  });
});

describe('navigation of delegated administrators', () => {
  async function menuOf(email: string) {
    const session = await signIn(email);
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/navigation',
      headers: { cookie: session.cookie },
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ items: { code: string }[] }>().items.map((item) => item.code);
  }

  it('shows the security-groups screen to a delegate of an active group only', async () => {
    // Hidden until the screen exists (Phase 2); made visible here to exercise the rule.
    await db.query(
      `UPDATE config.modules SET is_visible = true WHERE code = 'admin.security_groups'`,
    );
    expect(await menuOf('carla@example.com')).toContain('admin.security_groups');
    expect(await menuOf('ana@example.com')).not.toContain('admin.security_groups');
    expect(await menuOf('admin@example.com')).toContain('admin.security_groups');

    await db.query('UPDATE iam.security_groups SET is_active = false WHERE id = $1', [ids.ops]);
    expect(await menuOf('carla@example.com')).not.toContain('admin.security_groups');
    await db.query('UPDATE iam.security_groups SET is_active = true WHERE id = $1', [ids.ops]);
    await db.query(
      `UPDATE config.modules SET is_visible = false WHERE code = 'admin.security_groups'`,
    );
  });
});

describe('last global administrator', () => {
  const adminAssignment = 'user_id = $1 AND role_id = $2 AND group_id IS NULL';

  it('nobody changes their own access through the API', async () => {
    const response = await app.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${ids.admin}/roles`,
      headers: write(admin),
      payload: { roleIds: [] },
    });
    expect(response.statusCode).toBe(403);
  });

  it('the database refuses it by every path: delete, expiry, suspension, role change', async () => {
    // One at a time: each must fail on its own.
    const attempts = [
      () =>
        db.query(`DELETE FROM iam.user_roles WHERE ${adminAssignment}`, [ids.admin, ids.adminRole]),
      () =>
        db.query(
          `UPDATE iam.user_roles SET valid_until = now() + interval '1 day' WHERE ${adminAssignment}`,
          [ids.admin, ids.adminRole],
        ),
      () => db.query(`UPDATE auth.users SET status = 'SUSPENDED' WHERE id = $1`, [ids.admin]),
      () => db.query('UPDATE iam.roles SET is_active = false WHERE id = $1', [ids.adminRole]),
    ];
    for (const attempt of attempts) await expectSqlState(attempt(), 'AL001');
    expect(
      (await one<{ ok: boolean }>('SELECT iam.is_global_administrator($1) AS ok', [ids.admin])).ok,
    ).toBe(true);
  });

  /**
   * Two transactions remove one global administrator each (an assignment and a suspension).
   * The second takes its snapshot before the first commits; its statement waits for the first
   * (advisory lock taken before any row is touched), then its commit must be refused: AL001 when
   * it reads fresh data, 40001 when its snapshot is stale (the API retries and then gets AL001).
   */
  async function raceTwoRemovals(firstLevel: string, secondLevel: string) {
    await db.query(`UPDATE auth.users SET status = 'ACTIVE' WHERE id = ANY($1)`, [
      [ids.admin, ids.dario],
    ]);
    await db.query(
      `INSERT INTO iam.user_roles (user_id, role_id, group_id)
       SELECT unnest($1::int[]), $2, NULL
       ON CONFLICT ON CONSTRAINT user_roles_scope_unique DO NOTHING`,
      [[ids.admin, ids.dario], ids.adminRole],
    );
    const first = await db.connect();
    const second = await db.connect();
    const commit = (client: pg.PoolClient) =>
      client.query('COMMIT').then(
        () => 'committed',
        async (error: unknown) => {
          await client.query('ROLLBACK');
          return sqlStateOf(error);
        },
      );
    try {
      await first.query(`BEGIN ISOLATION LEVEL ${firstLevel}`);
      await second.query(`BEGIN ISOLATION LEVEL ${secondLevel}`);
      await second.query('SELECT 1 FROM auth.users LIMIT 1'); // the second takes its snapshot
      await first.query(`DELETE FROM iam.user_roles WHERE ${adminAssignment}`, [
        ids.dario,
        ids.adminRole,
      ]);
      // Not awaited: it waits for the first transaction.
      const suspension = second
        .query(`UPDATE auth.users SET status = 'SUSPENDED' WHERE id = $1`, [ids.admin])
        .then(
          () => null,
          (error: unknown) => sqlStateOf(error),
        );
      const firstOutcome = await commit(first);
      const statementError = await suspension;
      const secondOutcome =
        statementError === null
          ? await commit(second)
          : await second.query('ROLLBACK').then(() => statementError);
      return [firstOutcome, secondOutcome];
    } finally {
      first.release();
      second.release();
    }
  }

  it.each([
    ['READ COMMITTED', 'READ COMMITTED'],
    // Regression: a SERIALIZABLE transaction (the API) used to approve its change with a snapshot
    // older than a concurrent commit (a script), leaving no administrator at all.
    ['READ COMMITTED', 'SERIALIZABLE'],
    ['SERIALIZABLE', 'SERIALIZABLE'],
    ['REPEATABLE READ', 'READ COMMITTED'],
  ])('concurrent removals (%s, then %s): one administrator always remains', async (one1, two) => {
    const [firstOutcome, secondOutcome] = await raceTwoRemovals(one1, two);
    expect(firstOutcome).toBe('committed');
    expect(['AL001', '40001']).toContain(secondOutcome);
    const remaining = await one<{ total: number }>(
      'SELECT count(*)::int AS total FROM auth.users u WHERE iam.is_global_administrator(u.id)',
    );
    expect(remaining.total).toBe(1);
  });
});
