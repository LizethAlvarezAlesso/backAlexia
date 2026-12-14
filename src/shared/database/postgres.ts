import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Logger } from 'pino';
import type { DatabaseConfig } from '../../config/database.ts';

export type Database = NodePgDatabase;

export interface PostgresConnection {
  /** Drizzle client backed by the shared pool. Inject it into repositories, never into handlers. */
  readonly db: Database;
  /** Cheap round-trip used by readiness checks. Rejects if PostgreSQL cannot answer. */
  ping(): Promise<void>;
  /** Waits for checked-out clients to be released and closes every connection. Idempotent. */
  close(): Promise<void>;
}

export interface PostgresConnectionOptions {
  readonly config: DatabaseConfig;
  readonly applicationName: string;
  readonly logger: Logger;
}

/** Translates the validated config into node-postgres pool options. Exported for unit tests. */
export function buildPoolConfig(options: {
  readonly config: DatabaseConfig;
  readonly applicationName: string;
}): pg.PoolConfig {
  const { config, applicationName } = options;
  return {
    connectionString: config.url,
    ssl:
      config.sslMode === 'disable'
        ? false
        : { rejectUnauthorized: config.sslMode === 'verify-full' },
    min: config.poolMin,
    max: config.poolMax,
    connectionTimeoutMillis: config.connectionTimeoutMs,
    idleTimeoutMillis: config.idleTimeoutMs,
    // Server-side guards: a runaway query or a transaction left open (for example while waiting
    // for an external provider, which is forbidden) cannot hold a connection forever.
    statement_timeout: config.statementTimeoutMs,
    idle_in_transaction_session_timeout: config.statementTimeoutMs,
    application_name: applicationName,
  };
}

/**
 * Creates the single PostgreSQL pool of the process. Size it with:
 *   replicas × processes per replica × DATABASE_POOL_MAX  <  server max_connections - reserve.
 */
export function createPostgresConnection(options: PostgresConnectionOptions): PostgresConnection {
  const pool = new pg.Pool(buildPoolConfig(options));
  const log = options.logger.child({ component: 'postgres' });

  // An idle client can lose its connection (failover, network). Without this listener the
  // 'error' event would crash the process; the pool discards the client on its own.
  pool.on('error', (error) => {
    log.error({ err: error }, 'Idle PostgreSQL client error');
  });

  let closing: Promise<void> | undefined;

  return {
    db: drizzle({ client: pool, casing: 'snake_case' }),
    async ping() {
      await pool.query('SELECT 1');
    },
    close() {
      closing ??= pool.end();
      return closing;
    },
  };
}
