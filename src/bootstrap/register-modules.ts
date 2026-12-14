import type { AppConfig } from '../config/env.ts';
import { healthPlugin } from '../modules/health/index.ts';
import type { App } from '../app.ts';
import type { AppDependencies } from './container.ts';

/**
 * Registers every feature module as an encapsulated Fastify plugin, in one place, so the
 * order and the URL layout of the API are visible at a glance.
 *
 * Business modules (identity, users, access-control, ...) are mounted under
 * `config.api.v1Prefix` from Phase 2 onwards.
 */
export async function registerModules(
  app: App,
  options: { config: AppConfig; dependencies: AppDependencies },
): Promise<void> {
  await app.register(healthPlugin, {
    prefix: '/health',
    checkReadiness: options.dependencies.checkReadiness,
  });
}
