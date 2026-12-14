import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.ts';
import {
  createCheckReadiness,
  createPostgresHealthCheck,
  type CheckReadiness,
} from '../modules/health/index.ts';
import { createPostgresConnection } from '../shared/database/postgres.ts';

/**
 * Composition root: the single place where concrete implementations are chosen and wired.
 * Modules receive what they need through explicit factory arguments (constructor injection);
 * there is no service locator and nothing business-related is hung on the Fastify instance.
 */

/** Everything the HTTP application needs from the outside world, as ports. */
export interface AppDependencies {
  readonly checkReadiness: CheckReadiness;
}

export interface Container {
  readonly dependencies: AppDependencies;
  /** Releases every resource the container created (pools, clients...). */
  dispose(): Promise<void>;
}

const READINESS_CHECK_TIMEOUT_MS = 3_000;

export function createContainer(options: { config: AppConfig; logger: Logger }): Container {
  const { config, logger } = options;

  const postgres = createPostgresConnection({
    config: config.database,
    applicationName: config.app.name,
    logger,
  });

  const checkReadiness = createCheckReadiness({
    checks: [createPostgresHealthCheck(postgres)],
    timeoutMs: READINESS_CHECK_TIMEOUT_MS,
    onCheckFailed: (check, error) => {
      logger.warn({ err: error, check }, 'Readiness check failed');
    },
  });

  return {
    dependencies: { checkReadiness },
    dispose: () => postgres.close(),
  };
}
