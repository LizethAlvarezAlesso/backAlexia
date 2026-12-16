import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import pg from 'pg';
import type { Logger } from 'pino';
import type { DatabaseConfig } from '../../config/database.ts';
import { buildPoolConfig } from './postgres.ts';

/** Shared with drizzle.config.ts: both tools must read the same history table. */
export const MIGRATIONS_TABLE = '__drizzle_migrations';
export const MIGRATIONS_SCHEMA = 'drizzle';

/** Arbitrary constant key for pg_advisory_lock: serialises concurrent migration runs. */
const MIGRATION_LOCK_KEY = 7_142_026_001;

export interface RunMigrationsOptions {
  readonly config: DatabaseConfig;
  readonly migrationsFolder: string;
  readonly logger: Pick<Logger, 'info'>;
}

/**
 * Applies pending, versioned migrations from `drizzle/`. Runs as its own process (a Container Apps
 * job, a CI step or `pnpm db:migrate`), never from the API replicas at startup.
 *
 * A session-level advisory lock on a dedicated connection makes concurrent runs wait for each
 * other instead of racing. `lock_timeout` keeps a migration from queueing behind long-running
 * production transactions while it blocks everyone else.
 */
export async function runMigrations(options: RunMigrationsOptions): Promise<void> {
  const client = new pg.Client({
    ...buildPoolConfig({ config: options.config, applicationName: 'migrations' }),
    statement_timeout: 15 * 60_000,
    idle_in_transaction_session_timeout: 15 * 60_000,
    lock_timeout: 10_000,
  });

  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    options.logger.info('Migration lock acquired; applying pending migrations');
    try {
      await migrate(drizzle({ client }), {
        migrationsFolder: options.migrationsFolder,
        migrationsTable: MIGRATIONS_TABLE,
        migrationsSchema: MIGRATIONS_SCHEMA,
      });
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
    options.logger.info('Migrations are up to date');
  } finally {
    await client.end();
  }
}

export class BaselineRefusedError extends Error {
  override readonly name = 'BaselineRefusedError';
}

/**
 * Registers the first migration (the baseline) as applied without running it, for a database
 * whose structure was created beforehand from the same SQL script. Refuses when the migration
 * history is not empty or when the baseline's tables are missing, so it can never hide a schema
 * that was not actually created.
 */
export async function registerBaseline(
  options: RunMigrationsOptions & { readonly markerTable: string },
): Promise<void> {
  const [baseline] = readMigrationFiles({ migrationsFolder: options.migrationsFolder });
  if (baseline === undefined) throw new BaselineRefusedError('There is no migration to register.');

  const client = new pg.Client(
    buildPoolConfig({ config: options.config, applicationName: 'migrations' }),
  );
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      const marker = await client.query<{ exists: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS exists',
        [options.markerTable],
      );
      if (marker.rows[0]?.exists !== true) {
        throw new BaselineRefusedError(
          `Table ${options.markerTable} does not exist: run "pnpm db:migrate" instead.`,
        );
      }

      await client.query(`CREATE SCHEMA IF NOT EXISTS "${MIGRATIONS_SCHEMA}"`);
      await client.query(
        `CREATE TABLE IF NOT EXISTS "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
      );
      const history = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}"`,
      );
      if ((history.rows[0]?.count ?? 0) > 0) {
        throw new BaselineRefusedError('The migration history is not empty; nothing to register.');
      }

      await client.query(
        `INSERT INTO "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" (hash, created_at) VALUES ($1, $2)`,
        [baseline.hash, baseline.folderMillis],
      );
      options.logger.info('Baseline migration registered as applied');
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
  } finally {
    await client.end();
  }
}
