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
 * User administration against a real PostgreSQL: create with a temporary password that must be
 * changed, edit, suspend, reset, and logical deletion (status DELETED, the row stays).
 */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const silentLogger = pino({ level: 'silent' });
const ADMIN_PASSWORD = 'integration test password';
const TEMPORARY = 'temporal segura 2026';
const OWN = 'mi clave nueva 2026';

let database: TestDatabase;
let connection: PostgresConnection;
let container: Container;
let app: App;
let sqlClient: pg.Pool;
let admin: { cookie: string; csrf: string };
let adminId: number;
let userId: number;

async function login(email: string, password: string) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password },
  });
}

function sessionOf(response: Awaited<ReturnType<typeof login>>) {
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
  const adminUser = await createUser({
    status: 'ACTIVE',
    password: ADMIN_PASSWORD,
    mustChangePassword: false,
    email: 'admin@example.com',
    username: 'admin',
    firstName: 'Ada',
    lastName: 'Admin',
  });
  adminId = adminUser.id;
  await administratorRole.grantAdministrator(adminUser.id);

  container = createContainer({ config, logger: silentLogger });
  app = await buildApp({ config, dependencies: container.dependencies });
  await app.ready();
  admin = sessionOf(await login('admin@example.com', ADMIN_PASSWORD));
});

afterAll(async () => {
  await app.close();
  await container.dispose();
  await connection.close();
  await sqlClient.end();
  await database.stop();
});

describe('users', () => {
  it('the migration adds DELETED and the delete permission held by administrators', async () => {
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: admin.cookie },
    });
    expect(me.json<{ permissions: string[] }>().permissions).toContain('admin.users.delete');
  });

  it('creates a user who must replace the temporary password first', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: write(),
      payload: {
        firstName: 'Luis',
        lastName: 'Pérez',
        email: 'Luis.Perez@example.com',
        username: 'lperez',
        temporaryPassword: TEMPORARY,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      email: 'luis.perez@example.com',
      status: 'ACTIVE',
      mustChangePassword: true,
      roles: [],
    });
    userId = created.json<{ id: number }>().id;

    const signIn = await login('lperez', TEMPORARY);
    expect(signIn.json()).toMatchObject({ mustChangePassword: true });
    const session = sessionOf(signIn);
    const blocked = await app.inject({
      method: 'GET',
      url: '/api/v1/navigation',
      headers: { cookie: session.cookie },
    });
    expect(blocked.json()).toMatchObject({ code: 'PASSWORD_CHANGE_REQUIRED' });

    const changed = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/password',
      headers: { cookie: session.cookie, 'x-xsrf-token': session.csrf },
      payload: { currentPassword: TEMPORARY, newPassword: OWN },
    });
    expect(changed.statusCode).toBe(204);
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: session.cookie },
    });
    expect(me.json()).toMatchObject({ mustChangePassword: false });
  });

  it('refuses a repeated email', async () => {
    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: write(),
      payload: {
        firstName: 'Otra',
        lastName: 'Persona',
        email: 'luis.perez@example.com',
        username: 'otra',
        temporaryPassword: TEMPORARY,
      },
    });
    expect(again.statusCode).toBe(409);
  });

  it('edits, suspends and reactivates', async () => {
    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/v1/users/${userId}`,
      headers: write(),
      payload: { firstName: 'Luis Alberto' },
    });
    expect(edited.json()).toMatchObject({ firstName: 'Luis Alberto' });

    const suspended = await app.inject({
      method: 'PUT',
      url: `/api/v1/users/${userId}/status`,
      headers: write(),
      payload: { status: 'SUSPENDED' },
    });
    expect(suspended.json()).toMatchObject({ status: 'SUSPENDED', activeSessions: 0 });
    const refused = await login('lperez', OWN);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'ACCOUNT_NOT_ACTIVE' });

    await app.inject({
      method: 'PUT',
      url: `/api/v1/users/${userId}/status`,
      headers: write(),
      payload: { status: 'ACTIVE' },
    });
    expect((await login('lperez', OWN)).statusCode).toBe(200);
  });

  it('resets the password to a temporary one and closes the sessions', async () => {
    const session = sessionOf(await login('lperez', OWN));
    const reset = await app.inject({
      method: 'PUT',
      url: `/api/v1/users/${userId}/password`,
      headers: write(),
      payload: { temporaryPassword: TEMPORARY },
    });
    expect(reset.json()).toMatchObject({ mustChangePassword: true, activeSessions: 0 });
    const old = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: session.cookie },
    });
    expect(old.statusCode).toBe(401);
  });

  it('never deletes or suspends your own account', async () => {
    const own = await app.inject({
      method: 'DELETE',
      url: `/api/v1/users/${adminId}`,
      headers: write(),
    });
    expect(own.statusCode).toBe(403);
    expect(own.json()).toMatchObject({ code: 'OWN_ACCOUNT_ACTION_FORBIDDEN' });
  });

  it('deletes logically: status DELETED, the row stays, the person disappears', async () => {
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/v1/users/${userId}`,
      headers: write(),
    });
    expect(removed.statusCode).toBe(204);

    const row = await sqlClient.query<{ status: string }>(
      'SELECT status FROM auth.users WHERE id = $1',
      [userId],
    );
    expect(row.rows).toEqual([{ status: 'DELETED' }]);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/users/${userId}`,
          headers: { cookie: admin.cookie },
        })
      ).statusCode,
    ).toBe(404);
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { cookie: admin.cookie },
    });
    expect(list.json<{ items: { id: number }[] }>().items.map((u) => u.id)).not.toContain(userId);
    // Like an account that never existed.
    const gone = await login('lperez', TEMPORARY);
    expect(gone.statusCode).toBe(401);
    expect(gone.json()).toMatchObject({ code: 'INVALID_CREDENTIALS' });

    const audit = await sqlClient.query<{ action: string }>(
      `SELECT action FROM audit.events WHERE entity_type = 'auth.user' AND entity_id = $1
       ORDER BY created_at`,
      [userId],
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      'user.created',
      'user.updated',
      'user.status_changed',
      'user.status_changed',
      'user.password_reset',
      'user.deleted',
    ]);
  });

  it('creates a user with roles in one step, or nothing when a role is not valid', async () => {
    const roles = await sqlClient.query<{ id: number; code: string }>(
      `INSERT INTO iam.roles (code, name, is_active) VALUES
         ('support', 'Soporte', true), ('retired', 'Retirado', false)
       RETURNING id, code`,
    );
    const idOf = (code: string) => roles.rows.find((row) => row.code === code)?.id ?? 0;
    const payload = (username: string, roleIds: number[]) => ({
      firstName: 'Rita',
      lastName: 'Rol',
      email: `${username}@example.com`,
      username,
      temporaryPassword: TEMPORARY,
      roleIds,
    });

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: write(),
      payload: payload('rrol', [idOf('support')]),
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ roles: ['Soporte'], mustChangePassword: true });
    const audited = await sqlClient.query<{ action: string }>(
      `SELECT action FROM audit.events WHERE entity_id = $1 ORDER BY created_at, action`,
      [created.json<{ id: number }>().id],
    );
    expect(audited.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining(['user.created', 'user.roles_changed']),
    );

    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: write(),
      payload: payload('rretirado', [idOf('retired')]),
    });
    expect(refused.statusCode).toBe(400);
    const leftover = await sqlClient.query(`SELECT 1 FROM auth.users WHERE username = 'rretirado'`);
    expect(leftover.rowCount).toBe(0);
  });
});
