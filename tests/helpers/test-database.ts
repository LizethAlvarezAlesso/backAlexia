import { PostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';

export interface TestDatabase {
  readonly url: string;
  stop(): Promise<void>;
}

const POSTGRES_IMAGE = 'postgres:18-alpine';
const CORE_SCHEMAS = ['notifications', 'events', 'auth', 'iam', 'config', 'audit', 'drizzle'];

/**
 * A disposable PostgreSQL for integration tests:
 *  - with TEST_DATABASE_URL, an existing database whose name ends in "_test" (for machines without
 *    Docker; create it with scripts/create-local-database.sql -v db=<name>_test). Its core schemas
 *    are dropped first, so it must never hold data worth keeping;
 *  - otherwise a Testcontainers PostgreSQL (needs a Docker engine).
 */
export async function startTestDatabase(): Promise<TestDatabase> {
  // Test-only switch, not application configuration.
  const external = process.env['TEST_DATABASE_URL'];
  if (external === undefined || external === '') {
    const container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
    return {
      url: container.getConnectionUri(),
      stop: async () => {
        await container.stop();
      },
    };
  }

  const name = decodeURIComponent(new URL(external).pathname.slice(1));
  if (!name.endsWith('_test')) {
    throw new Error('TEST_DATABASE_URL must point to a database whose name ends in "_test".');
  }
  const client = new pg.Client({ connectionString: external });
  await client.connect();
  try {
    for (const schema of CORE_SCHEMAS) {
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  } finally {
    await client.end();
  }
  return { url: external, stop: () => Promise.resolve() };
}
