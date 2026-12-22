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
import type { AppConfig } from '../../src/config/env.ts';
import {
  BaselineRefusedError,
  registerBaseline,
  runMigrations,
} from '../../src/shared/database/migrator.ts';
import {
  createPostgresConnection,
  type PostgresConnection,
} from '../../src/shared/database/postgres.ts';
import { startTestDatabase, type TestDatabase } from '../helpers/test-database.ts';
import { buildTestConfig } from '../helpers/test-config.ts';

/**
 * End-to-end sign-in against a real PostgreSQL built from the baseline migration
 * (alexia_postgresql_core.sql): Argon2id credentials, sessions, CSRF, effective permissions,
 * the user list and the account lockout.
 */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const silentLogger = pino({ level: 'silent' });
const PASSWORD = 'integration test password';

let database: TestDatabase;
let config: AppConfig;
let connection: PostgresConnection;
let container: Container;
let app: App;
let adminId: number;
/** Raw SQL access for assertions on what is stored. */
let sqlClient: pg.Pool;

beforeAll(async () => {
  database = await startTestDatabase();
  config = buildTestConfig({ DATABASE_URL: database.url, LOGIN_MAX_FAILED_ATTEMPTS: '3' });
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
  const admin = await createUser({
    email: 'Admin@Example.com',
    username: 'admin',
    firstName: 'Ada',
    lastName: 'Admin',
    status: 'ACTIVE',
    password: PASSWORD,
    mustChangePassword: false,
  });
  adminId = admin.id;
  await administratorRole.grantAdministrator(admin.id);
  await createUser({
    email: 'viewer@example.com',
    username: 'viewer',
    firstName: 'Vera',
    lastName: 'Viewer',
    status: 'ACTIVE',
    password: PASSWORD,
    mustChangePassword: false,
  });

  container = createContainer({ config, logger: silentLogger });
  app = await buildApp({ config, dependencies: container.dependencies });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await container.dispose();
  await connection.close();
  await sqlClient.end();
  await database.stop();
});

async function signIn(email: string, password = PASSWORD) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password },
  });
  const cookies = Object.fromEntries(response.cookies.map((cookie) => [cookie.name, cookie.value]));
  return {
    response,
    cookie: `__Host-session=${cookies['__Host-session'] ?? ''}`,
    csrf: cookies['XSRF-TOKEN'] ?? '',
  };
}

describe('baseline migration', () => {
  it('created the core schema with its catalogue', async () => {
    const result = await sqlClient.query<{ modules: number; permissions: number }>(
      `SELECT (SELECT count(*)::int FROM config.modules) AS modules,
              (SELECT count(*)::int FROM iam.permissions) AS permissions`,
    );
    // 0000 baseline (8 modules, 24 permissions) + 0002 security groups (1 module, 4 permissions)
    // + 0005 Alexia AI (1 module, 2 permissions) + 0007 notifications (1 module, 1 permission).
    expect(result.rows[0]).toEqual({ modules: 11, permissions: 31 });
  });

  it('grants the Alexia AI permissions to the IT administrator role only (0005)', async () => {
    const result = await sqlClient.query<{ code: string; roles: string[]; visible: boolean }>(
      `SELECT p.code, m.is_visible AS visible,
              coalesce(array_agg(r.code ORDER BY r.code) FILTER (WHERE r.id IS NOT NULL), '{}') AS roles
         FROM iam.permissions p
         JOIN config.modules m ON m.id = p.module_id
    LEFT JOIN iam.role_permissions rp ON rp.permission_id = p.id
    LEFT JOIN iam.roles r ON r.id = rp.role_id
        WHERE m.code = 'ai_assistant'
     GROUP BY p.code, m.is_visible
     ORDER BY p.code`,
    );
    expect(result.rows).toEqual([
      { code: 'ai_assistant.access', visible: false, roles: ['administrator'] },
      { code: 'ai_assistant.chat', visible: false, roles: ['administrator'] },
    ]);
  });

  it('refuses to register a baseline over an existing history', async () => {
    await expect(
      registerBaseline({
        config: config.database,
        migrationsFolder: MIGRATIONS_FOLDER,
        logger: silentLogger,
        markerTable: 'auth.users',
      }),
    ).rejects.toBeInstanceOf(BaselineRefusedError);
  });
});

describe('password sign-in', () => {
  it('stores Argon2id hashes, never the password', async () => {
    const result = await sqlClient.query<{ password_hash: string }>(
      'SELECT password_hash FROM auth.credentials WHERE user_id = $1',
      [adminId],
    );
    expect(result.rows[0]?.password_hash).toMatch(/^\$argon2id\$/);
    expect(result.rows[0]?.password_hash).not.toContain(PASSWORD);
  });

  it('signs in case-insensitively, by email or username, and resolves permissions', async () => {
    const byEmail = await signIn('ADMIN@example.com');
    expect(byEmail.response.statusCode).toBe(200);
    expect(byEmail.response.json()).toMatchObject({
      user: { id: adminId, email: 'admin@example.com', firstName: 'Ada' },
      roles: ['Administrador TI'],
      mustChangePassword: false,
    });
    expect(byEmail.response.json<{ permissions: string[] }>().permissions).toContain(
      'admin.users.read',
    );

    const byUsername = await signIn('admin');
    expect(byUsername.response.statusCode).toBe(200);
  });

  it('keeps only the token digest and records the events', async () => {
    const { cookie } = await signIn('admin@example.com');
    const token = cookie.split('=')[1] ?? '';
    const stored = await sqlClient.query<{ found: number }>(
      'SELECT count(*)::int AS found FROM auth.sessions WHERE refresh_token_hash = $1',
      [token],
    );
    expect(stored.rows[0]?.found).toBe(0);

    const events = await sqlClient.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM audit.authentication_events
       WHERE user_id = $1 AND event_type = 'LOGIN_SUCCEEDED'`,
      [adminId],
    );
    expect(events.rows[0]?.total).toBeGreaterThan(0);
  });

  it('GET /me, GET /users and POST /logout with the session cookie', async () => {
    const { cookie, csrf } = await signIn('admin@example.com');

    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);

    const users = await app.inject({
      method: 'GET',
      url: '/api/v1/users?page=0&pageSize=1&search=v',
      headers: { cookie },
    });
    expect(users.statusCode).toBe(200);
    expect(users.json()).toMatchObject({
      total: 1,
      items: [{ username: 'viewer', status: 'ACTIVE', roles: [] }],
    });

    const all = await app.inject({ method: 'GET', url: '/api/v1/users', headers: { cookie } });
    expect(all.json()).toMatchObject({ total: 2 });
    expect(all.json<{ items: { roles: string[] }[] }>().items[0]?.roles).toEqual([
      'Administrador TI',
    ]);

    const beyond = await app.inject({
      method: 'GET',
      url: '/api/v1/users?page=5&pageSize=10',
      headers: { cookie },
    });
    expect(beyond.json()).toEqual({ items: [], total: 2 });

    const filtered = await app.inject({
      method: 'GET',
      url: '/api/v1/users?status=SUSPENDED',
      headers: { cookie },
    });
    expect(filtered.json()).toEqual({ items: [], total: 0 });

    const sorted = await app.inject({
      method: 'GET',
      url: '/api/v1/users?sort=name&order=desc',
      headers: { cookie },
    });
    expect(sorted.json<{ items: { username: string }[] }>().items.map((u) => u.username)).toEqual([
      'viewer',
      'admin',
    ]);

    const injected = await app.inject({
      method: 'GET',
      url: '/api/v1/users?sort=id;DROP TABLE auth.users',
      headers: { cookie },
    });
    expect(injected.statusCode).toBe(400);

    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie, 'x-xsrf-token': csrf },
    });
    expect(logout.statusCode).toBe(204);

    const after = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('denies the user list without the permission', async () => {
    const { cookie } = await signIn('viewer@example.com');
    const users = await app.inject({ method: 'GET', url: '/api/v1/users', headers: { cookie } });
    expect(users.statusCode).toBe(403);
  });

  it('locks the account after repeated failures', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const failed = await signIn('viewer@example.com', 'wrong password value');
      expect(failed.response.json()).toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }
    const locked = await signIn('viewer@example.com');
    expect(locked.response.statusCode).toBe(401);
    expect(locked.response.json()).toMatchObject({ code: 'ACCOUNT_LOCKED' });
  });

  it('closes sessions of users who are no longer active', async () => {
    const { cookie } = await signIn('admin@example.com');
    const client = new pg.Client({ connectionString: database.url });
    // Another global administrator first: the database never lets the last one be suspended.
    const viewer = await client
      .connect()
      .then(() =>
        client.query<{ id: number }>(
          `SELECT id FROM auth.users WHERE email = 'viewer@example.com'`,
        ),
      );
    const viewerId = viewer.rows[0]?.id;
    await client.query(
      `INSERT INTO iam.user_roles (user_id, role_id)
       SELECT $1, id FROM iam.roles WHERE code = 'administrator'`,
      [viewerId],
    );
    try {
      await client.query(`UPDATE auth.users SET status = 'SUSPENDED' WHERE id = $1`, [adminId]);
      const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } });
      expect(me.statusCode).toBe(401);
    } finally {
      await client.query(`UPDATE auth.users SET status = 'ACTIVE' WHERE id = $1`, [adminId]);
      await client.query(
        `DELETE FROM iam.user_roles WHERE user_id = $1
           AND role_id = (SELECT id FROM iam.roles WHERE code = 'administrator')`,
        [viewerId],
      );
      await client.end();
    }
  });
});
