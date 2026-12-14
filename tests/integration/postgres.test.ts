import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { createContainer } from '../../src/bootstrap/container.ts';
import type { AppConfig } from '../../src/config/env.ts';
import { runMigrations } from '../../src/shared/database/migrator.ts';
import { createPostgresConnection } from '../../src/shared/database/postgres.ts';
import { buildTestConfig } from '../helpers/test-config.ts';

/**
 * Real PostgreSQL (same major version as docker-compose.yml) started with Testcontainers.
 * Requires a running Docker engine.
 */
const POSTGRES_IMAGE = 'postgres:18-alpine';
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
const silentLogger = pino({ level: 'silent' });

let container: StartedPostgreSqlContainer;
let config: AppConfig;

beforeAll(async () => {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
  config = buildTestConfig({ DATABASE_URL: container.getConnectionUri() });
});

afterAll(async () => {
  await container.stop();
});

describe('PostgreSQL connection', () => {
  it('answers ping and closes idempotently', async () => {
    const connection = createPostgresConnection({
      config: config.database,
      applicationName: 'integration-test',
      logger: silentLogger,
    });

    await expect(connection.ping()).resolves.toBeUndefined();
    await connection.close();
    await expect(connection.close()).resolves.toBeUndefined();
  });

  it('applies the server-side statement timeout', async () => {
    const connection = createPostgresConnection({
      config: buildTestConfig({
        DATABASE_URL: container.getConnectionUri(),
        DATABASE_STATEMENT_TIMEOUT_MS: '200',
      }).database,
      applicationName: 'integration-test',
      logger: silentLogger,
    });
    try {
      await expect(connection.db.execute('SELECT pg_sleep(2)')).rejects.toThrow();
    } finally {
      await connection.close();
    }
  });
});

describe('readiness against a real database', () => {
  it('reports ready while PostgreSQL is reachable', async () => {
    const wired = createContainer({ config, logger: silentLogger });
    const app = await buildApp({ config, dependencies: wired.dependencies });
    try {
      const response = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ status: 'ready' });
    } finally {
      await app.close();
      await wired.dispose();
    }
  });

  it('reports not ready (503) when PostgreSQL is unreachable', async () => {
    const unreachable = buildTestConfig({
      DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none',
      DATABASE_CONNECTION_TIMEOUT_MS: '500',
    });
    const wired = createContainer({ config: unreachable, logger: silentLogger });
    const app = await buildApp({ config: unreachable, dependencies: wired.dependencies });
    try {
      const response = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ status: 'not_ready' });
    } finally {
      await app.close();
      await wired.dispose();
    }
  });
});

describe('migration runner', () => {
  it('creates the history table and is safe to run concurrently and repeatedly', async () => {
    const options = {
      config: config.database,
      migrationsFolder: MIGRATIONS_FOLDER,
      logger: silentLogger,
    };

    await Promise.all([runMigrations(options), runMigrations(options)]);
    await runMigrations(options);

    const connection = createPostgresConnection({
      config: config.database,
      applicationName: 'integration-test',
      logger: silentLogger,
    });
    try {
      const result = await connection.db.execute(
        "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists",
      );
      expect(result.rows[0]).toEqual({ exists: true });
    } finally {
      await connection.close();
    }
  });
});
