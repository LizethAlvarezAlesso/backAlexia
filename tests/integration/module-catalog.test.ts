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
 * The module catalog against a real PostgreSQL: derived routes, the access permission granted to
 * the administrator, cascading renames, the menu of each user and the audit trail.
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
let viewer: { cookie: string; csrf: string };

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

const write = (as: { cookie: string; csrf: string }) => ({
  cookie: as.cookie,
  'x-xsrf-token': as.csrf,
});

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
  await createUser({
    ...base,
    email: 'viewer@example.com',
    username: 'viewer',
    firstName: 'Vera',
    lastName: 'Viewer',
  });

  container = createContainer({ config, logger: silentLogger });
  app = await buildApp({ config, dependencies: container.dependencies });
  await app.ready();
  admin = await signIn('admin@example.com');
  viewer = await signIn('viewer@example.com');
});

afterAll(async () => {
  await app.close();
  await container.dispose();
  await connection.close();
  await sqlClient.end();
  await database.stop();
});

interface ModuleView {
  id: number;
  code: string;
  route: string | null;
  parentName: string | null;
}

async function createModule(payload: object): Promise<ModuleView> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/modules',
    headers: write(admin),
    payload,
  });
  expect(response.statusCode).toBe(201);
  return response.json<ModuleView>();
}

async function menuOf(as: { cookie: string }) {
  const response = await app.inject({
    method: 'GET',
    url: '/api/v1/navigation',
    headers: { cookie: as.cookie },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ items: { code: string; route: string | null }[] }>().items;
}

describe('module catalog', () => {
  let group: ModuleView;
  let page: ModuleView;

  it('lists the baseline catalog in menu order', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/modules?pageSize=100',
      headers: { cookie: admin.cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ items: ModuleView[]; total: number }>();
    // baseline 8 + admin.security_groups (0002) + ai_assistant (0005) + notifications (0007)
    expect(body.total).toBe(11);
    expect(body.items.slice(0, 3).map((item) => item.code)).toEqual([
      'dashboard',
      'admin',
      'admin.users',
    ]);
  });

  it('creates a group and a child page with a derived route and access permission', async () => {
    group = await createModule({ name: 'Configuración', slug: 'configuracion', type: 'GROUP' });
    page = await createModule({
      name: 'Roles',
      slug: 'roles',
      type: 'PAGE',
      parentId: group.id,
      icon: 'Badge',
    });
    expect(group).toMatchObject({ code: 'configuracion', route: null });
    expect(page).toMatchObject({
      code: 'configuracion.roles',
      route: '/configuracion/roles',
      parentName: 'Configuración',
    });

    const granted = await sqlClient.query<{ role: string }>(
      `SELECT r.code AS role FROM iam.permissions p
       JOIN iam.role_permissions rp ON rp.permission_id = p.id JOIN iam.roles r ON r.id = rp.role_id
       WHERE p.code = 'configuracion.roles.access'`,
    );
    expect(granted.rows).toEqual([{ role: 'administrator' }]);
  });

  it('shows the new page in the administrator menu only', async () => {
    const adminMenu = await menuOf(admin);
    expect(adminMenu.map((entry) => entry.code)).toEqual(
      expect.arrayContaining(['configuracion', 'configuracion.roles']),
    );
    expect(await menuOf(viewer)).toEqual([]);
  });

  it('refuses a duplicated route and requires the manage permission', async () => {
    const duplicated = await app.inject({
      method: 'POST',
      url: '/api/v1/modules',
      headers: write(admin),
      payload: { name: 'Otra', slug: 'roles', type: 'PAGE', parentId: group.id },
    });
    expect(duplicated.statusCode).toBe(409);

    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/v1/modules',
      headers: write(viewer),
      payload: { name: 'Nada', slug: 'nada', type: 'PAGE' },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('renaming the group rewrites routes and permission codes inside it', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/v1/modules/${group.id}`,
      headers: write(admin),
      payload: { slug: 'ajustes', name: 'Ajustes' },
    });
    expect(response.statusCode).toBe(200);

    const stored = await sqlClient.query<{ code: string; route: string | null }>(
      `SELECT code, route FROM config.modules WHERE id = ANY($1) ORDER BY code`,
      [[group.id, page.id]],
    );
    expect(stored.rows).toEqual([
      { code: 'ajustes', route: null },
      { code: 'ajustes.roles', route: '/ajustes/roles' },
    ]);
    const permission = await sqlClient.query(
      `SELECT 1 FROM iam.permissions WHERE code = 'ajustes.roles.access'`,
    );
    expect(permission.rowCount).toBe(1);
    expect((await menuOf(admin)).map((entry) => entry.route)).toContain('/ajustes/roles');
  });

  it('protects platform modules and non-empty groups', async () => {
    const system = await sqlClient.query<{ id: number }>(
      `SELECT id FROM config.modules WHERE code = 'admin.modules'`,
    );
    const systemId = system.rows[0]?.id ?? 0;
    const moved = await app.inject({
      method: 'PATCH',
      url: `/api/v1/modules/${systemId}`,
      headers: write(admin),
      payload: { slug: 'otro' },
    });
    expect(moved.statusCode).toBe(422);

    const nonEmpty = await app.inject({
      method: 'DELETE',
      url: `/api/v1/modules/${group.id}`,
      headers: write(admin),
    });
    expect(nonEmpty.statusCode).toBe(409);
  });

  it('deletes a page with its permissions, then its group, and audits every change', async () => {
    for (const id of [page.id, group.id]) {
      const response = await app.inject({
        method: 'DELETE',
        url: `/api/v1/modules/${id}`,
        headers: write(admin),
      });
      expect(response.statusCode).toBe(204);
    }
    const leftovers = await sqlClient.query(
      `SELECT 1 FROM iam.permissions WHERE code LIKE 'ajustes.%'`,
    );
    expect(leftovers.rowCount).toBe(0);

    const audit = await sqlClient.query<{ action: string }>(
      `SELECT action FROM audit.events WHERE entity_type = 'config.module' ORDER BY created_at, action`,
    );
    expect(audit.rows.map((row) => row.action)).toEqual([
      'module.created',
      'module.created',
      'module.updated',
      'module.deleted',
      'module.deleted',
    ]);
  });
});
