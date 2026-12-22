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
 * Roles against a real PostgreSQL: permission sets, no privilege escalation, the effect on
 * effective permissions, protection of platform roles and roles in use, and the audit trail.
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
let viewerId: number;

interface RoleView {
  id: number;
  code: string;
  isSystem: boolean;
  permissionIds: number[];
  permissionCount: number;
  userCount: number;
}
interface PermissionView {
  id: number;
  code: string;
  grantable: boolean;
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

describe('roles', () => {
  let catalog: PermissionView[];
  let role: RoleView;
  const idOf = (code: string) => catalog.find((p) => p.code === code)?.id ?? 0;

  it('lists the administrator role and the grantable permission catalog', async () => {
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/roles',
      headers: { cookie: admin.cookie },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json<{ items: RoleView[] }>().items).toEqual([
      expect.objectContaining({ code: 'administrator', isSystem: true, userCount: 1 }),
    ]);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/roles/permission-catalog',
      headers: { cookie: admin.cookie },
    });
    catalog = response.json<{ items: PermissionView[] }>().items;
    // baseline 24 + 4 of admin.security_groups (0002) + 2 of ai_assistant (0005) + 1 (0007)
    expect(catalog).toHaveLength(31);
    expect(catalog.every((p) => p.grantable)).toBe(true);
  });

  it('creates a role with permissions that its holders then have', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/roles',
      headers: write(),
      payload: {
        code: 'soporte',
        name: 'Soporte',
        permissionIds: [idOf('admin.users.access'), idOf('admin.users.read')],
      },
    });
    expect(response.statusCode).toBe(201);
    role = response.json<RoleView>();
    expect(role).toMatchObject({ code: 'soporte', permissionCount: 2, isSystem: false });

    await sqlClient.query('INSERT INTO iam.user_roles (user_id, role_id) VALUES ($1, $2)', [
      viewerId,
      role.id,
    ]);
    const viewer = await signIn('viewer@example.com');
    const users = await app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: viewer.cookie },
    });
    expect(users.statusCode).toBe(200);
  });

  it('a holder of the role cannot grant what it does not have', async () => {
    // Give the viewer role management, but not audit.
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${role.id}`,
      headers: write(),
      payload: {
        permissionIds: [
          idOf('admin.users.access'),
          idOf('admin.users.read'),
          idOf('admin.roles.read'),
          idOf('admin.roles.manage'),
        ],
      },
    });
    const viewer = await signIn('viewer@example.com');
    const escalation = await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${role.id}`,
      headers: { cookie: viewer.cookie, 'x-xsrf-token': viewer.csrf },
      payload: { permissionIds: [...role.permissionIds, idOf('admin.audit.read')] },
    });
    expect(escalation.statusCode).toBe(403);
    expect(escalation.json()).toMatchObject({ code: 'PERMISSION_NOT_GRANTABLE' });
  });

  it('protects the administrator role and roles in use', async () => {
    const adminRole = await sqlClient.query<{ id: number }>(
      `SELECT id FROM iam.roles WHERE code = 'administrator'`,
    );
    const adminId = adminRole.rows[0]?.id ?? 0;
    const stripped = await app.inject({
      method: 'PATCH',
      url: `/api/v1/roles/${adminId}`,
      headers: write(),
      payload: { permissionIds: [] },
    });
    expect(stripped.statusCode).toBe(422);

    const inUse = await app.inject({
      method: 'DELETE',
      url: `/api/v1/roles/${role.id}`,
      headers: write(),
    });
    expect(inUse.statusCode).toBe(409);
  });

  it('deletes an unused role and audits every change', async () => {
    await sqlClient.query('DELETE FROM iam.user_roles WHERE role_id = $1', [role.id]);
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/roles/${role.id}`,
      headers: write(),
    });
    expect(removed.statusCode).toBe(204);

    const audit = await sqlClient.query<{ action: string }>(
      `SELECT action FROM audit.events WHERE entity_type = 'iam.role' ORDER BY created_at, action`,
    );
    expect(audit.rows.map((row) => row.action)).toEqual([
      'role.created',
      'role.updated',
      'role.deleted',
    ]);
  });
});
