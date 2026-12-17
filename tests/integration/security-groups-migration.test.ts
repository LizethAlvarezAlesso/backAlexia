import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/shared/database/migrator.ts';
import { buildTestConfig } from '../helpers/test-config.ts';
import { startTestDatabase } from '../helpers/test-database.ts';

/**
 * Migration 0002_security_groups against a real PostgreSQL, in the three situations it must
 * handle: a new installation, a database without groups that already holds data, and a database
 * where the group structure was applied by hand. A structure that differs must stop it.
 */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const APPLIED_BY_HAND = readFileSync(
  fileURLToPath(new URL('../fixtures/security-groups-applied-by-hand.sql', import.meta.url)),
  'utf8',
);
const silentLogger = pino({ level: 'silent' });
const temporaryFolders: string[] = [];

/** A copy of the migrations folder holding only the first `count` migrations. */
function migrationsUpTo(count: number): string {
  const folder = mkdtempSync(join(tmpdir(), 'alexia-migrations-'));
  temporaryFolders.push(folder);
  mkdirSync(join(folder, 'meta'));
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
  ) as {
    entries: { tag: string }[];
  };
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
  for (const entry of journal.entries) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  }
  return folder;
}

async function prepare(upTo?: number) {
  const database = await startTestDatabase();
  const config = buildTestConfig({ DATABASE_URL: database.url });
  const migrate = (folder = MIGRATIONS_FOLDER) =>
    runMigrations({ config: config.database, migrationsFolder: folder, logger: silentLogger });
  if (upTo !== undefined) await migrate(migrationsUpTo(upTo));
  const client = new pg.Client({ connectionString: database.url });
  await client.connect();
  return { database, client, migrate };
}

/** Catalog fingerprint of everything 0002 creates or adapts, to compare installations. */
async function fingerprint(client: pg.Client) {
  const constraints = await client.query<{ item: string }>(`
    SELECT conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) AS item
    FROM pg_constraint WHERE connamespace = 'iam'::regnamespace AND contype <> 'n' ORDER BY 1`);
  const columns = await client.query<{ item: string }>(`
    SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' '
           || coalesce(column_default, '') || ' ' || is_identity AS item
    FROM information_schema.columns WHERE table_schema = 'iam' ORDER BY 1`);
  const indexes = await client.query<{ item: string }>(
    `SELECT indexdef AS item FROM pg_indexes WHERE schemaname = 'iam' ORDER BY 1`,
  );
  const triggers = await client.query<{ item: string }>(`
    SELECT pg_get_triggerdef(oid) AS item FROM pg_trigger
    WHERE NOT tgisinternal AND tgrelid::regclass::text ~ '^(iam|auth)\\.' ORDER BY 1`);
  const functions = await client.query<{ item: string }>(`
    SELECT proname || ' ' || md5(regexp_replace(btrim(prosrc), '\\s+', ' ', 'g')) AS item
    FROM pg_proc WHERE pronamespace = 'iam'::regnamespace ORDER BY 1`);
  return [constraints, columns, indexes, triggers, functions].map((r) => r.rows.map((x) => x.item));
}

function sqlStateOf(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

const tableExists = async (client: pg.Client, name: string) =>
  (await client.query<{ found: string | null }>(`SELECT to_regclass($1)::text AS found`, [name]))
    .rows[0]?.found !== null;

afterAll(() => {
  for (const folder of temporaryFolders) rmSync(folder, { recursive: true, force: true });
});

describe('migration 0002_security_groups', () => {
  let fresh: string[][];

  it('creates the whole model on a new installation and a second run changes nothing', async () => {
    const { database, client, migrate } = await prepare();
    try {
      await migrate();
      fresh = await fingerprint(client);
      for (const table of [
        'security_groups',
        'group_members',
        'group_admins',
        'group_roles',
        'group_permissions',
      ]) {
        expect(await tableExists(client, `iam.${table}`), table).toBe(true);
      }
      // Applying the same SQL again (as if it ran on an already migrated database) is a no-op.
      const sql = readFileSync(join(MIGRATIONS_FOLDER, '0002_security_groups.sql'), 'utf8');
      await client.query('BEGIN');
      for (const statement of sql.split('--> statement-breakpoint')) {
        if (statement.trim() !== '') await client.query(statement);
      }
      await client.query('COMMIT');
      expect(await fingerprint(client)).toEqual(fresh);
      const permissions = await client.query<{ code: string }>(
        `SELECT code FROM iam.permissions WHERE code LIKE 'admin.security_groups.%' ORDER BY code`,
      );
      expect(permissions.rows.map((row) => row.code)).toEqual([
        'admin.security_groups.access',
        'admin.security_groups.delegate',
        'admin.security_groups.manage',
        'admin.security_groups.read',
      ]);
      const module = await client.query<{ is_visible: boolean }>(
        `SELECT is_visible FROM config.modules WHERE code = 'admin.security_groups'`,
      );
      // 0002 seeds it hidden; 0003 shows it once the Phase 3 screen exists.
      expect(module.rows[0]?.is_visible).toBe(true);
    } finally {
      await client.end();
      await database.stop();
    }
  });

  it('upgrades a database without groups keeping its users and global assignments', async () => {
    const { database, client, migrate } = await prepare(2);
    try {
      await client.query(`
        INSERT INTO auth.users (username, email, first_name, last_name, status)
        VALUES ('ana', 'ana@example.com', 'Ana', 'Ruiz', 'ACTIVE'),
               ('luis', 'luis@example.com', 'Luis', 'Paz', 'ACTIVE');
        INSERT INTO iam.roles (code, name, is_system) VALUES ('administrator', 'Administrador', true),
                                                             ('consulta', 'Consulta', false);
        INSERT INTO iam.user_roles (user_id, role_id)
        SELECT u.id, r.id FROM auth.users u, iam.roles r
        WHERE (u.username, r.code) IN (('ana', 'administrator'), ('luis', 'consulta'));
        INSERT INTO iam.user_permissions (user_id, permission_id, effect, reason)
        SELECT u.id, p.id, 'DENY', 'legacy' FROM auth.users u, iam.permissions p
        WHERE u.username = 'luis' AND p.code = 'admin.users.read';`);
      await migrate();

      const roles = await client.query<{
        username: string;
        code: string;
        id: number;
        group_id: number | null;
      }>(`
        SELECT u.username, r.code, ur.id, ur.group_id FROM iam.user_roles ur
        JOIN auth.users u ON u.id = ur.user_id JOIN iam.roles r ON r.id = ur.role_id ORDER BY u.username`);
      expect(roles.rows.map(({ username, code, group_id }) => [username, code, group_id])).toEqual([
        ['ana', 'administrator', null],
        ['luis', 'consulta', null],
      ]);
      expect(roles.rows.every((row) => Number.isInteger(row.id))).toBe(true);
      const exceptions = await client.query<{ effect: string; group_id: number | null }>(
        `SELECT effect, group_id FROM iam.user_permissions`,
      );
      expect(exceptions.rows).toEqual([{ effect: 'DENY', group_id: null }]);
      // The administrator role receives the new permissions.
      const granted = await client.query<{ total: number }>(`
        SELECT count(*)::int AS total FROM iam.role_permissions rp
        JOIN iam.roles r ON r.id = rp.role_id JOIN iam.permissions p ON p.id = rp.permission_id
        WHERE r.code = 'administrator' AND p.code LIKE 'admin.security_groups.%'`);
      expect(granted.rows[0]?.total).toBe(4);
      // Same final model as a new installation.
      expect(await fingerprint(client)).toEqual(fresh);
      // NULLS NOT DISTINCT: a second global row for the same person and role is refused.
      await expect(
        client.query(
          `INSERT INTO iam.user_roles (user_id, role_id) SELECT user_id, role_id FROM iam.user_roles LIMIT 1`,
        ),
      ).rejects.toMatchObject({ code: '23505' });
    } finally {
      await client.end();
      await database.stop();
    }
  });

  it('recognises a structure applied by hand and only adds what is missing', async () => {
    const { database, client, migrate } = await prepare(2);
    try {
      await client.query(APPLIED_BY_HAND);
      await migrate();
      expect(await fingerprint(client)).toEqual(fresh);
    } finally {
      await client.end();
      await database.stop();
    }
  });

  it('stops without changing anything when an object differs from the expected model', async () => {
    const { database, client, migrate } = await prepare(2);
    try {
      // Same name, weaker definition: NULL group ids would no longer collide.
      await client.query(
        APPLIED_BY_HAND.replace(
          'UNIQUE NULLS NOT DISTINCT (user_id, role_id, group_id)',
          'UNIQUE (user_id, role_id, group_id)',
        ),
      );
      const error = await migrate().then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(sqlStateOf(error)).toBe('AL900');
      const applied = await client.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM drizzle.__drizzle_migrations`,
      );
      expect(applied.rows[0]?.total).toBe(2);
      const module = await client.query(
        `SELECT 1 FROM config.modules WHERE code = 'admin.security_groups'`,
      );
      expect(module.rowCount).toBe(0);
      expect(await tableExists(client, 'iam.security_groups')).toBe(true);
    } finally {
      await client.end();
      await database.stop();
    }
  });
});
