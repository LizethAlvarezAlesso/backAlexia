import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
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
