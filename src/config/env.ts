import { z } from 'zod';
import { authEnvSchema, toAuthConfig, type AuthConfig } from './auth.ts';
import { databaseEnvSchema, toDatabaseConfig, type DatabaseConfig } from './database.ts';
import { booleanFromString, integerFromString } from './parsers.ts';
import { pushEnvSchema, toPushConfig, type PushConfig } from './push.ts';
import { securityEnvSchema, toSecurityConfig, type SecurityConfig } from './security.ts';
import {
  toEventsConfig,
  toWorkerConfig,
  workerEnvSchema,
  type EventsConfig,
  type WorkerConfig,
} from './worker.ts';

export const APP_ENVIRONMENTS = [
  'local',
  'development',
  'testing',
  'staging',
  'production',
] as const;
export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LOG_FORMATS = ['json', 'pretty'] as const;
export type LogFormat = (typeof LOG_FORMATS)[number];

/** Environments treated as production-grade: stricter defaults and validations apply. */
const HARDENED_ENVIRONMENTS: ReadonlySet<AppEnvironment> = new Set(['staging', 'production']);

export interface AppConfig {
  readonly app: {
    readonly name: string;
    readonly version: string;
    readonly environment: AppEnvironment;
  };
  readonly server: {
    readonly host: string;
    readonly port: number;
    /** false, true, or the number of trusted reverse-proxy hops (see Fastify `trustProxy`). */
    readonly trustProxy: boolean | number;
    readonly bodyLimitBytes: number;
    readonly shutdownTimeoutMs: number;
  };
  readonly api: {
    readonly v1Prefix: string;
    readonly docsEnabled: boolean;
  };
  readonly logging: {
    readonly level: LogLevel;
    readonly format: LogFormat;
  };
  readonly database: DatabaseConfig;
  readonly security: SecurityConfig;
  readonly auth: AuthConfig;
  readonly worker: WorkerConfig;
  readonly events: EventsConfig;
  readonly push: PushConfig;
}

export class ConfigurationError extends Error {
  override readonly name = 'ConfigurationError';
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.issues = issues;
  }
}

const trustProxy = z
  .string()
  .regex(/^(true|false|\d{1,2})$/, 'must be "true", "false" or a number of proxy hops')
  .transform((value): boolean | number =>
    value === 'true' ? true : value === 'false' ? false : Number(value),
  );

const coreEnvSchema = z.object({
  APP_NAME: z.string().min(1).default('enterprise-platform-api'),
  APP_VERSION: z.string().min(1).default('0.0.0'),
  APP_ENV: z.enum(APP_ENVIRONMENTS),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: integerFromString({ min: 1, max: 65_535 }).default(3000),
  TRUST_PROXY: trustProxy.default(false),
  BODY_LIMIT_BYTES: integerFromString({ min: 1_024, max: 50 * 1024 * 1024 }).default(1024 * 1024),
  SHUTDOWN_TIMEOUT_MS: integerFromString({ min: 1_000, max: 120_000 }).default(20_000),
  API_V1_PREFIX: z
    .string()
    .regex(/^\/[a-z0-9/-]*[a-z0-9]$/, 'must start with "/" and not end with "/"')
    .default('/api/v1'),
  API_DOCS_ENABLED: booleanFromString.optional(),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  LOG_FORMAT: z.enum(LOG_FORMATS).default('json'),
});

const envSchema = coreEnvSchema
  .extend(databaseEnvSchema.shape)
  .extend(securityEnvSchema.shape)
  .extend(authEnvSchema.shape)
  .extend(workerEnvSchema.shape)
  .extend(pushEnvSchema.shape)
  .superRefine((env, ctx) => {
    if (!HARDENED_ENVIRONMENTS.has(env.APP_ENV)) return;

    if (env.LOG_FORMAT !== 'json') {
      ctx.addIssue({
        code: 'custom',
        path: ['LOG_FORMAT'],
        message: `must be "json" when APP_ENV is ${env.APP_ENV}`,
      });
    }
    if (env.DATABASE_SSL_MODE !== 'verify-full') {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_SSL_MODE'],
        message: `must be "verify-full" when APP_ENV is ${env.APP_ENV}`,
      });
    }
    if (!env.SESSION_COOKIE_SECURE) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_COOKIE_SECURE'],
        message: `must be true when APP_ENV is ${env.APP_ENV}`,
      });
    }
    if (env.CORS_ALLOWED_ORIGINS.some((origin) => !origin.startsWith('https://'))) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ALLOWED_ORIGINS'],
        message: `only https origins are allowed when APP_ENV is ${env.APP_ENV}`,
      });
    }
  });

type Env = z.infer<typeof envSchema>;

/** Unset and empty variables are treated the same, so `FOO=` in a .env file means "use the default". */
function withoutEmptyValues(source: Readonly<Record<string, string | undefined>>) {
  return Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && entry[1].trim() !== '',
    ),
  );
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
}

function toAppConfig(env: Env): AppConfig {
  return {
    app: { name: env.APP_NAME, version: env.APP_VERSION, environment: env.APP_ENV },
    server: {
      host: env.HOST,
      port: env.PORT,
      trustProxy: env.TRUST_PROXY,
      bodyLimitBytes: env.BODY_LIMIT_BYTES,
      shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    },
    api: {
      v1Prefix: env.API_V1_PREFIX,
      // API docs are opt-in for staging/production and on by default elsewhere.
      docsEnabled: env.API_DOCS_ENABLED ?? !HARDENED_ENVIRONMENTS.has(env.APP_ENV),
    },
    logging: { level: env.LOG_LEVEL, format: env.LOG_FORMAT },
    database: toDatabaseConfig(env),
    security: toSecurityConfig(env),
    auth: toAuthConfig(env),
    worker: toWorkerConfig(env),
    events: toEventsConfig(env),
    push: toPushConfig(env),
  };
}

/**
 * Parses and validates the process environment into an immutable, typed configuration.
 * This is the only place allowed to read environment variables; the rest of the code receives
 * the resulting object. Error messages name the variable but never echo its value, since
 * values may be secrets.
 */
export function loadConfig(source: Readonly<Record<string, string | undefined>>): AppConfig {
  const result = envSchema.safeParse(withoutEmptyValues(source));
  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new ConfigurationError(issues);
  }
  return deepFreeze(toAppConfig(result.data));
}
