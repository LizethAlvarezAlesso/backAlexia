// Public interface of the health module. Other code imports from here, never from its folders.
export type { HealthCheck } from './application/ports/health-check.ts';
export {
  createCheckReadiness,
  type CheckReadiness,
  type ReadinessReport,
} from './application/check-readiness.use-case.ts';
export { createPostgresHealthCheck } from './infrastructure/postgres.health-check.ts';
export { healthPlugin, type HealthPluginOptions } from './presentation/health.plugin.ts';
