import { z } from 'zod';
import { integerFromString } from './parsers.ts';

/**
 * TLS policy for PostgreSQL connections.
 * - disable: plain TCP (local Docker only).
 * - require: encrypted but the server certificate is NOT verified (never in staging/production).
 * - verify-full: encrypted and the certificate chain and host name are verified.
 */
export const DATABASE_SSL_MODES = ['disable', 'require', 'verify-full'] as const;
export type DatabaseSslMode = (typeof DATABASE_SSL_MODES)[number];

export interface DatabaseConfig {
  readonly url: string;
  readonly sslMode: DatabaseSslMode;
  readonly poolMin: number;
  readonly poolMax: number;
  readonly connectionTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly statementTimeoutMs: number;
}

const databaseUrl = z
  .string()
  .refine(
    (value) => /^postgres(ql)?:\/\//.test(value),
    'must be a postgres:// or postgresql:// connection string',
  )
  // node-postgres lets `sslmode` in the URL override the explicit TLS options, which would
  // silently bypass DATABASE_SSL_MODE. Keep a single source of truth.
  .refine(
    (value) => !/[?&]sslmode=/i.test(value),
    'must not contain "sslmode"; use DATABASE_SSL_MODE instead',
  );

export const databaseEnvSchema = z.object({
  DATABASE_URL: databaseUrl,
  DATABASE_SSL_MODE: z.enum(DATABASE_SSL_MODES).default('verify-full'),
  DATABASE_POOL_MIN: integerFromString({ min: 0, max: 100 }).default(0),
  DATABASE_POOL_MAX: integerFromString({ min: 1, max: 100 }).default(10),
  DATABASE_CONNECTION_TIMEOUT_MS: integerFromString({ min: 100, max: 60_000 }).default(10_000),
  DATABASE_IDLE_TIMEOUT_MS: integerFromString({ min: 1_000, max: 600_000 }).default(30_000),
  DATABASE_STATEMENT_TIMEOUT_MS: integerFromString({ min: 100, max: 600_000 }).default(30_000),
});

export type DatabaseEnv = z.infer<typeof databaseEnvSchema>;

export function toDatabaseConfig(env: DatabaseEnv): DatabaseConfig {
  return {
    url: env.DATABASE_URL,
    sslMode: env.DATABASE_SSL_MODE,
    poolMin: env.DATABASE_POOL_MIN,
    poolMax: env.DATABASE_POOL_MAX,
    connectionTimeoutMs: env.DATABASE_CONNECTION_TIMEOUT_MS,
    idleTimeoutMs: env.DATABASE_IDLE_TIMEOUT_MS,
    statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
  };
}
