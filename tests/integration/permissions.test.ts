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
 * Permissions against a real PostgreSQL: new actions reach administrators, roles given to a
 * person grant their permissions, DENY wins over roles, ALLOW adds to them, nobody edits their
 * own access, and everything is audited.
 */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const silentLogger = pino({ level: 'silent' });
const PASSWORD = 'integration test password';

let database: TestDatabase;
let connection: PostgresConnection;
let container: Container;
let app: App;
let sqlClient: pg.Pool;
let admin: { cookie: string; csrf: string };
let adminId: number;
let viewerId: number;

interface PermissionView {
  id: number;
  code: string;
}

async function signIn(email: string) {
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

const write = () => ({ cookie: admin.cookie, 'x-xsrf-token': admin.csrf });

async function viewerGet(url: string) {
  const viewer = await signIn('viewer@example.com');
  return app.inject({ method: 'GET', url, headers: { cookie: viewer.cookie } });
}

beforeAll(async () => {
  database = await startTestDatabase();
  const config = buildTestConfig({ DATABASE_URL: database.url });
  await runMigrations({
    config: config.database,
    migrationsFolder: MIGRATIONS_FOLDER,
    logger: silentLogger,
  });
  sqlClient = new pg.Pool({ connectionString: database.url, max: 2 });
  connection = createPostgresConnection({
    config: config.database,
    applicationName: 'integration-test',
    logger: silentLogger,
  });
  const { createUser, administratorRole } = createAuthDependencies(connection.db, config);
  const base = { status: 'ACTIVE' as const, password: PASSWORD, mustChangePassword: false };
  const adminUser = await createUser({
    ...base,
    email: 'admin@example.com',
    username: 'admin',
    firstName: 'Ada',
    lastName: 'Admin',
  });
  adminId = adminUser.id;
  await administratorRole.grantAdministrator(adminUser.id);
  const viewer = await createUser({
    ...base,
    email: 'viewer@example.com',
    username: 'viewer',
    firstName: 'Vera',
    lastName: 'Viewer',
  });
  viewerId = viewer.id;

  container = createContainer({ config, logger: silentLogger });
  app = await buildApp({ config, dependencies: container.dependencies });
  await app.ready();
  admin = await signIn('admin@example.com');
});

afterAll(async () => {
  await app.close();
  await container.dispose();
  await connection.close();
  await sqlClient.end();
  await database.stop();
});

describe('permissions', () => {
  let catalog: PermissionView[];
  let exportId: number;
  const idOf = (code: string) => catalog.find((p) => p.code === code)?.id ?? 0;

  it('adds an action to a module and administrators receive it', async () => {
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/permissions',
      headers: { cookie: admin.cookie },
    });
    catalog = list.json<{ items: PermissionView[] }>().items;
    const users = await sqlClient.query<{ id: number }>(
      `SELECT id FROM config.modules WHERE code = 'admin.users'`,
    );
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/permissions',
      headers: write(),
      payload: { moduleId: users.rows[0]?.id, action: 'export', name: 'Exportar' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ code: 'admin.users.export', isSystem: false });
    exportId = created.json<PermissionView>().id;

    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: admin.cookie },
    });
    expect(JSON.stringify(me.json())).toContain('admin.users.export');

    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/permissions',
      headers: write(),
      payload: { moduleId: users.rows[0]?.id, action: 'export', name: 'Otra vez' },
    });
    expect(again.statusCode).toBe(409);
  });

  it('gives a role to a person and they get its permissions', async () => {
    const role = await app.inject({
      method: 'POST',
      url: '/api/v1/roles',
      headers: write(),
      payload: {
        code: 'consulta',
        name: 'Consulta',
        permissionIds: [idOf('admin.users.access'), idOf('admin.users.read')],
      },
    });
    const roleId = role.json<{ id: number }>().id;
    expect((await viewerGet('/api/v1/users')).statusCode).toBe(403);

    const assigned = await app.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${viewerId}/roles`,
      headers: write(),
      payload: { roleIds: [roleId] },
    });
    expect(assigned.statusCode).toBe(200);
    const roles = assigned.json<{ roles: { code: string; assigned: boolean }[] }>().roles;
    expect(roles.find((r) => r.code === 'consulta')?.assigned).toBe(true);
    expect((await viewerGet('/api/v1/users')).statusCode).toBe(200);
  });

  it('DENY wins over the role, and removing it gives access back', async () => {
    const url = `/api/v1/permissions/users/${viewerId}/exceptions/${idOf('admin.users.read')}`;
    const denied = await app.inject({
      method: 'PUT',
      url,
      headers: write(),
      payload: { effect: 'DENY', reason: 'Revisión de accesos' },
    });
    expect(denied.statusCode).toBe(200);
    const read = denied
      .json<{ permissions: { code: string; effective: boolean; grantedByRoles: string[] }[] }>()
      .permissions.find((p) => p.code === 'admin.users.read');
    expect(read).toMatchObject({ effective: false, grantedByRoles: ['Consulta'] });
    expect((await viewerGet('/api/v1/users')).statusCode).toBe(403);

    const removed = await app.inject({ method: 'DELETE', url, headers: write() });
    expect(removed.statusCode).toBe(200);
    expect((await viewerGet('/api/v1/users')).statusCode).toBe(200);
  });

  it('ALLOW adds one permission without a role', async () => {
    expect((await viewerGet('/api/v1/permissions')).statusCode).toBe(403);
    const allowed = await app.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${viewerId}/exceptions/${idOf('admin.permissions.read')}`,
      headers: write(),
      payload: {
        effect: 'ALLOW',
        reason: 'Apoyo en auditoría',
        validUntil: '2099-01-01T00:00:00Z',
      },
    });
    expect(allowed.statusCode).toBe(200);
    expect((await viewerGet('/api/v1/permissions')).statusCode).toBe(200);
  });

  it('nobody edits their own access', async () => {
    const own = await app.inject({
      method: 'PUT',
      url: `/api/v1/permissions/users/${adminId}/roles`,
      headers: write(),
      payload: { roleIds: [] },
    });
    expect(own.statusCode).toBe(403);
    expect(own.json()).toMatchObject({ code: 'OWN_ACCESS_NOT_EDITABLE' });
  });

  it('deletes a custom permission everywhere and audits every change', async () => {
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/permissions/${exportId}`,
      headers: write(),
    });
    expect(removed.statusCode).toBe(204);
    const grants = await sqlClient.query(
      'SELECT 1 FROM iam.role_permissions WHERE permission_id = $1',
      [exportId],
    );
    expect(grants.rowCount).toBe(0);

    const audit = await sqlClient.query<{ action: string }>(
      `SELECT action FROM audit.events
       WHERE entity_type IN ('iam.permission', 'auth.user') ORDER BY created_at`,
    );
    expect(audit.rows.map((row) => row.action)).toEqual([
      'permission.created',
      'user.roles_changed',
      'user.permission_exception_set',
      'user.permission_exception_removed',
      'user.permission_exception_set',
      'permission.deleted',
    ]);
  });
});
